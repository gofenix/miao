import { anchorAfterAgentEdit } from "./anchorEngine";
import { minimalEdit } from "./lineDiff";
import { Observable } from "./observable";
import { threeWayMerge } from "./threeWayMerge";
import { errorText, message, uid, type Attachment, type CommentThread, type NoteComments, type NoteContext, type TextAnchor } from "./types";
import type { TurnRequest, TurnResult } from "../runtime/runTurn";
export type DocJob = {
  note: NoteContext; base: string; thread: CommentThread; request: TurnRequest;
  onLive: (result: Pick<TurnResult, "segments" | "text">) => void;
};
export type DocResult = TurnResult & { proposed?: string };
export type DocExecutor = (job: DocJob) => Promise<DocResult>;
export interface CommentRepository {
  get(path: string): Promise<NoteComments | undefined>;
  save(path: string, threads: CommentThread[]): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  delete(path: string): Promise<string[]>;
}
export interface NoteAccess {
  read(path: string): Promise<string>;
  replace(path: string, expected: string, edit: ReturnType<typeof minimalEdit>): boolean;
}
type NoteState = { path: string; threads: CommentThread[]; loaded: boolean; deleted: boolean };
export const mentionsPi = (text: string): boolean => /(?:^|[^\p{L}\p{N}_@])@pi(?![\p{L}\p{N}_])/iu.test(text);
export class Comments extends Observable {
  path?: string;
  selected?: string;
  draft?: { anchor: TextAnchor; ask: boolean; key: string };
  readonly active = new Map<string, { note: NoteState; abort: AbortController }>();
  private readonly states = new Map<string, NoteState>();
  private readonly pending = new Map<NoteState, Promise<void>>();
  private closed = false;
  constructor(private readonly store: CommentRepository, private readonly notes: NoteAccess, private readonly execute: DocExecutor,
    private readonly cleanup: (path: string) => Promise<void>, private readonly report: (failure: unknown) => void) { super(); }
  get threads(): CommentThread[] { return this.path ? this.states.get(this.path)?.threads ?? [] : []; }
  get ready(): boolean { return !!this.path && this.states.get(this.path)?.loaded === true; }
  async open(path?: string): Promise<void> {
    if (this.path !== path) { this.selected = undefined; this.draft = undefined; this.path = path; this.publish(); }
    if (path) await this.load(path);
    this.publish();
  }
  contentsEdited(): void { this.publish(); }
  select(id?: string): void { this.selected = id; this.draft = undefined; this.publish(); }
  startDraft(anchor: TextAnchor, ask: boolean): void { this.selected = undefined; this.draft = { anchor, ask, key: uid() }; this.publish(); }
  stop(id: string): void { this.active.get(id)?.abort.abort(); }
  dispose(): void { this.closed = true; for (const entry of this.active.values()) entry.abort.abort(); }
  async send(text: string, attachments: Attachment[], id?: string): Promise<void> {
    const path = this.path;
    if (!path || this.closed || (!text.trim() && !attachments.length)) return;
    const draft = this.draft;
    const note = this.states.get(path);
    if (!note?.loaded || note.deleted) throw new Error("评论仍在加载，请稍后发送。");
    if (id && this.active.has(id)) throw new Error("Pi 正在回复这条评论。");
    let thread = id ? note.threads.find(item => item.id === id) : undefined;
    if (!thread) {
      if (!draft || id) throw new Error("原选区已关闭，请重新选择。");
      thread = { id: uid(), anchor: draft.anchor, messages: [] };
      note.threads.push(thread);
      this.select(thread.id);
    }
    thread.messages.push(message("user", text, attachments));
    this.publish();
    const invoked = mentionsPi(text);
    if (!invoked) { await this.saveThread(note, thread).catch(this.report); return; }
    const abort = new AbortController();
    this.active.set(thread.id, { note, abort });
    this.publish();
    try {
      await this.saveThread(note, thread).catch(this.report);
      if (!note.deleted && !this.closed) await this.run(note, thread, abort);
    } finally { this.active.delete(thread.id); this.publish(); }
  }
  async rename(oldPath: string, newPath: string): Promise<void> {
    const rename = (path: string) => path === oldPath || path.startsWith(oldPath + "/") ? newPath + path.slice(oldPath.length) : path;
    const saving = this.store.rename(oldPath, newPath);
    for (const [path, state] of this.states) {
      const next = rename(path);
      if (next === path) continue;
      this.states.delete(path);
      state.path = next;
      this.states.set(next, state);
    }
    if (this.path) this.path = rename(this.path);
    this.publish();
    await saving;
  }
  async delete(path: string): Promise<void> {
    const matches = (file: string) => file === path || file.startsWith(path + "/");
    const removed: string[] = [];
    for (const [file, state] of this.states) {
      if (matches(file)) {
        state.deleted = true;
        this.states.delete(file);
        for (const thread of state.threads) {
          this.stop(thread.id);
          for (const item of thread.messages) for (const attachment of item.attachments ?? []) removed.push(attachment.path);
        }
      }
    }
    const deleting = this.store.delete(path);
    if (this.path && matches(this.path)) await this.open(undefined);
    const stored = await deleting;
    await Promise.all([...new Set([...removed, ...stored])].map(this.cleanup));
  }
  async disposition(id: string, action: "apply" | "overwrite" | "keep", reviewedText?: string, reviewedProposal?: CommentThread["proposal"]): Promise<void> {
    const path = this.path;
    const note = path ? this.states.get(path) : undefined;
    const thread = note?.threads.find(item => item.id === id);
    const proposal = thread?.proposal;
    if (!note || !thread || !proposal || !path || note.deleted) return;
    if (reviewedProposal && proposal !== reviewedProposal) throw new Error("提案已被替换，请重新打开 Diff。");
    if (this.active.has(id)) throw new Error("请等 Pi 回复完成后再审阅。");
    if (action !== "keep") {
      const current = await this.notes.read(path);
      if (thread.proposal !== proposal || note.deleted || note.path !== path) throw new Error("笔记或提案已改变，请重新审阅。");
      if (action === "overwrite" && reviewedText !== current) throw new Error("正文在审阅期间有更新，请重新打开 Diff。");
      const result = threeWayMerge(proposal.base, current, proposal.proposed);
      if (action === "apply" && result.kind === "conflict") throw new Error("正文有冲突，请打开 Diff 审阅。");
      const next = action === "overwrite" ? proposal.proposed : result.kind === "clean" ? result.text : current;
      if (next !== current && !this.notes.replace(path, current, minimalEdit(current, next))) {
        throw new Error("请在编辑模式打开对应笔记后应用，以保留撤销。");
      }
      thread.anchor = anchorAfterAgentEdit(thread.anchor, current, next);
    }
    thread.proposal = undefined;
    this.publish();
    await this.saveThread(note, thread);
  }
  read(path: string): Promise<string> { return this.notes.read(path); }
  private async run(note: NoteState, thread: CommentThread, abort: AbortController): Promise<void> {
    const user = thread.messages.at(-1)!;
    const reply = message("assistant", "");
    thread.messages.push(reply);
    this.publish();
    try {
      const path = note.path;
      const base = await this.notes.read(path);
      const result = await this.execute({
        note: { path, title: path.split("/").at(-1)?.replace(/\.md$/i, "") ?? path }, base,
        thread: { ...structuredClone(thread), messages: structuredClone(thread.messages.slice(0, -1)) },
        request: { prompt: user.text || "请查看附件。", sessionId: thread.runtimeSession, signal: abort.signal,
          images: user.attachments?.map(item => item.path) ?? [], instructions: "" },
        onLive: update => { Object.assign(reply, update); this.publish(); }
      });
      if (note.deleted) return;
      thread.runtimeSession = result.sessionId;
      if (result.proposed != null && result.proposed !== base && result.status === "done") thread.proposal = { base, proposed: result.proposed };
      Object.assign(reply, { text: result.text, status: result.status, segments: result.segments, error: result.error });
    } catch (failure) {
      reply.status = abort.signal.aborted ? "stopped" : "error";
      if (reply.status === "error") reply.error = errorText(failure);
    }
    if (!note.deleted) await this.saveThread(note, thread);
  }
  private saveThread(note: NoteState, thread: CommentThread): Promise<void> {
    if (note.deleted) return Promise.resolve();
    return this.store.save(note.path, note.threads.map(item => {
      if (item.id === thread.id && item.messages.at(-1)?.status) return item;
      return { ...item, messages: item.messages.filter(entry => entry.role === "user" || entry.status) };
    }));
  }
  private async load(path: string): Promise<void> {
    let state = this.states.get(path);
    if (state?.loaded) return;
    if (!state) { state = { path, threads: [], loaded: false, deleted: false }; this.states.set(path, state); }
    const existing = this.pending.get(state);
    if (existing) return existing;
    const snapshot = state;
    const loading = (async () => {
      const saved = await this.store.get(path);
      if (!snapshot.deleted) { snapshot.threads = saved?.threads ?? []; snapshot.loaded = true; }
    })().finally(() => this.pending.delete(snapshot));
    this.pending.set(snapshot, loading);
    return loading;
  }
}
