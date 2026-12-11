import { anchorAfterAgentEdit } from "./anchorEngine";
import { lineDiff } from "./lineDiff";
import { proposedTitle } from "./noteTitle";
import { Observable } from "./observable";
import { Serial } from "./storage";
import { threeWayMerge } from "./threeWayMerge";
import { errorText, message, uid, type Attachment, type CommentEditRecord, type CommentThread, type NoteComments, type NoteContext, type TitleChange, type TextAnchor } from "./types";
import type { TurnRequest, TurnResult } from "../runtime/runTurn";
import { mentionedAgent, type RuntimeChoice } from "../runtime/runtimeSelection";
export type DocJob = {
  note: NoteContext; base: string; thread: CommentThread; request: TurnRequest;
  onLive: (result: Pick<TurnResult, "segments" | "text">) => void;
};
export type DocResult = TurnResult & { proposed?: string; proposedTitle?: string };
export type DocExecutor = (job: DocJob) => Promise<DocResult>;
export interface CommentRepository {
  get(path: string): Promise<NoteComments | undefined>;
  save(path: string, threads: CommentThread[]): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  delete(path: string): Promise<string[]>;
}
export interface NoteAccess {
  read(path: string): Promise<string>;
  update(path: string, transform: (current: string) => string): Promise<void>;
  readTitle(path: string): Promise<string>;
  renameTitle(path: string, before: string, after: string): Promise<string>;
}
type NoteState = { path: string; threads: CommentThread[]; loaded: boolean; deleted: boolean; railOverride?: boolean };
export const mentionsPi = (text: string): boolean => mentionedAgent(text, ["pi"]) === "pi";
export function canUndoEdit(edit: CommentEditRecord): boolean {
  return edit.status === "applied" && !edit.reverted && (!!edit.title ||
    (edit.appliedText != null && (edit.beforeApply ?? edit.base) !== edit.appliedText));
}
function record(base: string, proposed: string, status: CommentEditRecord["status"], before = base, after = proposed, title?: TitleChange): CommentEditRecord {
  const diffLines = before === after ? [] : lineDiff(before, after);
  return { base, proposed, status, title, autoMerged: false, reverted: false,
    addedLines: diffLines.reduce((n, item) => n + (item.kind === "add" ? item.lines.length : 0), 0),
    removedLines: diffLines.reduce((n, item) => n + (item.kind === "remove" ? item.lines.length : 0), 0),
    diffLines: diffLines.map(item => item.kind === "equal" && item.lines.length > 5
      ? { ...item, lines: [...item.lines.slice(0, 2), "…\n", ...item.lines.slice(-2)] } : item) };
}
export class Comments extends Observable {
  path?: string;
  selected?: string;
  draft?: { anchor: TextAnchor; key: string };
  private readonly edits = new Set<string>();
  private readonly writes = new Serial();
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
  select(id?: string, { preserveDraft = false } = {}): void {
    this.selected = id;
    if (!preserveDraft) this.draft = undefined;
    this.publish();
  }
  private get currentNote(): NoteState | undefined { return this.path ? this.states.get(this.path) : undefined; }
  railExpanded(wide: boolean): boolean {
    return !!(this.draft || this.threads.some(thread => thread.resolvedAt == null)) &&
      (this.currentNote?.railOverride ?? wide);
  }
  setRailExpanded(expanded: boolean): void {
    const note = this.currentNote;
    if (!note || note.railOverride === expanded) return;
    note.railOverride = expanded;
    this.publish();
  }
  selectInRail(id: string): void {
    if (this.currentNote) this.currentNote.railOverride = true;
    if (this.selected !== id || this.draft) this.select(id);
    else this.publish();
  }
  startDraft(anchor: TextAnchor): void {
    if (this.currentNote) this.currentNote.railOverride = true;
    this.selected = undefined;
    this.draft = { anchor, key: uid() };
    this.publish();
  }
  stop(id: string): void { this.active.get(id)?.abort.abort(); }
  dispose(): void { this.closed = true; for (const entry of this.active.values()) entry.abort.abort(); }
  async send(text: string, attachments: Attachment[], id?: string, runtime?: RuntimeChoice): Promise<void> {
    const path = this.path;
    if (!path || this.closed || (!text.trim() && !attachments.length)) return;
    const draft = this.draft;
    const note = this.states.get(path);
    if (!note?.loaded || note.deleted) throw new Error("评论仍在加载，请稍后发送。");
    if (id && (this.active.has(id) || this.edits.has(id))) throw new Error("Pi 正在回复这条评论。");
    let thread = id ? note.threads.find(item => item.id === id) : undefined;
    if (thread?.resolvedAt != null) throw new Error("请先重新打开这条评论。");
    if (!thread) {
      if (!draft || id) throw new Error("原选区已关闭，请重新选择。");
      thread = { id: uid(), anchor: draft.anchor, messages: [] };
      note.threads.push(thread);
      this.select(thread.id);
    }
    thread.messages.push(message("user", text, attachments));
    this.publish();
    runtime ??= mentionsPi(text) ? { agent: "pi", model: "", thinking: "" } : undefined;
    if (!runtime) { await this.saveThread(note).catch(this.report); return; }
    const abort = new AbortController();
    this.active.set(thread.id, { note, abort });
    this.publish();
    try {
      await this.saveThread(note).catch(this.report);
      if (!note.deleted && !this.closed) await this.run(note, thread, abort, runtime);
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
    await Promise.all([...new Set([...removed, ...stored])].map(path => this.cleanup(path)));
  }
  async remove(id: string): Promise<void> {
    const note = this.path ? this.states.get(this.path) : undefined;
    const thread = note?.threads.find(item => item.id === id);
    if (!note || !thread || note.deleted) return;
    this.stop(id);
    note.threads = note.threads.filter(item => item !== thread);
    if (this.selected === id) this.selected = undefined;
    this.publish();
    await this.saveThread(note);
    const files = new Set(thread.messages.flatMap(item => item.attachments?.map(file => file.path) ?? []));
    await Promise.all([...files].map(path => this.cleanup(path)));
  }
  async setResolved(id: string, resolved: boolean): Promise<void> {
    const note = this.path ? this.states.get(this.path) : undefined;
    const thread = note?.threads.find(item => item.id === id);
    if (!note || !thread || !this.live(note, thread)) return;
    if (this.active.has(id) || this.edits.has(id)) throw new Error("这条评论还有操作在进行。");
    thread.resolvedAt = resolved ? Date.now() : undefined;
    if (!resolved) this.selectInRail(id);
    else {
      if (this.selected === id) this.selected = undefined;
      this.publish();
    }
    await this.saveThread(note);
  }
  async resolveEdit(id: string, messageId: string, action: "retry" | "overwrite" | "keep" | "undo", reviewedText?: string): Promise<void> {
    const note = this.path ? this.states.get(this.path) : undefined;
    const thread = note?.threads.find(item => item.id === id);
    const reply = thread?.messages.find(item => item.id === messageId);
    const edit = reply?.editRecord;
    if (!note || !thread || !reply || !edit || !this.live(note, thread)) return;
    if (action === "undo" ? !canUndoEdit(edit) : edit.status !== "conflict") return;
    if (this.active.has(id) || this.edits.has(id)) throw new Error("这条评论还有操作在进行。");
    this.edits.add(id);
    try {
      if (action === "keep") edit.status = "kept";
      else if (action === "undo") {
        await this.writes.run(() => this.undo(note, thread, edit));
      } else {
        if (edit.proposed == null) return;
        const next = await this.writes.run(() => this.apply(note, thread, edit.base, edit.proposed!, edit.title,
          undefined, action === "overwrite" ? reviewedText : undefined, action === "overwrite"));
        if (!next) return;
        if (next.status === "conflict") throw new Error("正文仍有冲突，未覆盖当前内容。");
        reply.editRecord = next;
      }
      this.publish();
      await this.saveThread(note);
    } finally { this.edits.delete(id); }
  }
  private live(note: NoteState, thread: CommentThread): boolean {
    return !this.closed && !note.deleted && note.threads.includes(thread);
  }
  private async moveTitle(note: NoteState, path: string, { before, after }: TitleChange): Promise<string> {
    const next = await this.notes.renameTitle(path, before, after);
    // The desktop vault event normally moves threads synchronously. Other
    // NoteAccess implementations hand the new path back for migration here.
    if (note.path === path && !note.deleted) await this.rename(path, next);
    return next;
  }
  private async writeEdit(note: NoteState, valid: () => boolean, transform?: (text: string) => string, title?: TitleChange): Promise<void> {
    const before = note.path;
    const stopped = () => new DOMException("已停止或笔记已移动", "AbortError");
    if (!valid()) throw stopped();
    // Before renaming, check that the body can be written. Recheck at the
    // actual write because the rename can take time and can update backlinks.
    if (title && transform) transform(await this.notes.read(before));
    if (!valid() || note.path !== before) throw stopped();
    const path = title ? await this.moveTitle(note, before, title) : before;
    try {
      if (!valid() || note.path !== path) throw stopped();
      if (transform) await this.notes.update(path, current => {
        if (!valid() || note.path !== path) throw stopped();
        return transform(current);
      });
    } catch (failure) {
      if (title && !note.deleted && note.path === path) {
        try { await this.moveTitle(note, path, { before: title.after, after: title.before }); }
        catch (rollback) {
          throw new Error(errorText(failure) + " 标题仍为「" + title.after + "」，无法自动回退。" + errorText(rollback));
        }
      }
      throw failure;
    }
  }
  private async undo(note: NoteState, thread: CommentThread, edit: CommentEditRecord): Promise<void> {
    const before = edit.beforeApply ?? edit.base, applied = edit.appliedText;
    const body = applied != null && before !== applied ? (current: string) => {
      const inverse = threeWayMerge(applied, current, before);
      if (inverse.kind === "conflict") throw new Error("这段正文后来又改过，未撤销。");
      return inverse.text;
    } : undefined;
    const title = edit.title && { before: edit.title.after, after: edit.title.before };
    await this.writeEdit(note, () => this.live(note, thread), body, title);
    if (!this.live(note, thread)) return;
    thread.anchor = edit.anchorBefore ?? thread.anchor;
    edit.reverted = true;
  }
  private async apply(note: NoteState, thread: CommentThread, base: string, proposed: string, title?: TitleChange, signal?: AbortSignal,
    reviewedText?: string, overwrite = false): Promise<CommentEditRecord | undefined> {
    // The transform runs inside the editor or Vault.process, on the latest text at write time.
    let decision: { current: string; next: string; merged: boolean } | undefined;
    const conflict = new Error("正文有冲突。");
    const body = base === proposed ? undefined : (current: string) => {
      if (overwrite && reviewedText !== current) throw new Error("正文在查看之后有更新，请确认最新内容后再试。");
      const result = threeWayMerge(base, current, proposed);
      if (!overwrite && result.kind === "conflict") throw conflict;
      const next = overwrite ? proposed : result.kind === "clean" ? result.text : current;
      decision = { current, next, merged: !overwrite && result.kind === "clean" && result.autoMerged };
      return next;
    };
    try { await this.writeEdit(note, () => this.live(note, thread) && !signal?.aborted, body, title); }
    catch (failure) {
      if (failure === conflict) return record(base, proposed, "conflict", base, proposed, title);
      throw failure;
    }
    if (!this.live(note, thread)) return;
    if (!decision && !title) return;
    const { current, next, merged } = decision ?? { current: base, next: base, merged: false };
    const anchorBefore = thread.anchor;
    if (anchorBefore.target === "title") {
      if (title) thread.anchor = anchorAfterAgentEdit(anchorBefore, title.before, title.after);
    } else thread.anchor = anchorAfterAgentEdit(anchorBefore, current, next);
    return { ...record(base, proposed, "applied", current, next, title), proposed: undefined, beforeApply: current === base ? undefined : current, appliedText: next, autoMerged: merged, anchorBefore };
  }
  read(path: string): Promise<string> { return this.notes.read(path); }
  private async run(note: NoteState, thread: CommentThread, abort: AbortController, runtime: RuntimeChoice): Promise<void> {
    const user = thread.messages.at(-1)!;
    const reply = message("assistant", "");
    reply.agent = runtime.agent;
    thread.messages.push(reply);
    this.publish();
    try {
      const path = note.path;
      const [base, beforeTitle] = await Promise.all([this.notes.read(path), this.notes.readTitle(path)]);
      if (!this.live(note, thread) || abort.signal.aborted) throw new DOMException("已停止", "AbortError");
      const result = await this.execute({
        note: { path, title: beforeTitle }, base,
        thread: { id: thread.id, anchor: structuredClone(thread.anchor), messages: thread.messages.slice(0, -1).map(item => ({
          id: item.id, role: item.role, text: item.text, at: item.at, agent: item.agent, attachments: item.attachments
        })) },
        request: { prompt: user.text || "请查看附件。", sessionId: (thread.runtimeAgent ?? "pi") === runtime.agent ? thread.runtimeSession : undefined, signal: abort.signal, runtime,
          images: user.attachments?.map(item => item.path) ?? [], instructions: "" },
        onLive: update => { if (this.live(note, thread)) { Object.assign(reply, update); this.publish(); } }
      });
      if (!this.live(note, thread)) return;
      thread.runtimeSession = result.sessionId;
      thread.runtimeAgent = runtime.agent;
      Object.assign(reply, { text: result.text, status: abort.signal.aborted ? "stopped" : result.status, segments: result.segments, error: result.error, durationMs: Date.now() - reply.at });
      if (reply.status === "done") {
        const nextTitle = result.proposedTitle == null ? undefined : proposedTitle(result.proposedTitle, beforeTitle);
        const title = nextTitle == null ? undefined : { before: beforeTitle, after: nextTitle };
        const proposed = result.proposed ?? base;
        if (proposed !== base || title) {
          try { reply.editRecord = await this.writes.run(() => this.apply(note, thread, base, proposed, title, abort.signal)); }
          catch (error) {
            if (abort.signal.aborted) reply.status = "stopped";
            else reply.editRecord = record(base, proposed, "conflict", base, proposed, title);
            reply.error = errorText(error);
          }
        }
      }
    } catch (failure) {
      reply.status = abort.signal.aborted ? "stopped" : "error";
      if (reply.status === "error") reply.error = errorText(failure);
    }
    if (this.live(note, thread)) await this.saveThread(note);
  }
  private saveThread(note: NoteState): Promise<void> {
    if (note.deleted) return Promise.resolve();
    return this.store.save(note.path, note.threads.map(item => ({
      ...item, messages: item.messages.filter(entry => entry.role === "user" || entry.status)
    })));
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
      if (!snapshot.deleted) {
        snapshot.threads = saved?.threads ?? [];
        for (const thread of snapshot.threads) {
          if (!thread.proposal) continue;
          const reply = [...thread.messages].reverse().find(item => item.role === "assistant");
          if (reply) reply.editRecord ??= record(thread.proposal.base, thread.proposal.proposed, "conflict");
          delete thread.proposal;
        }
        snapshot.loaded = true;
      }
    })().finally(() => this.pending.delete(snapshot));
    this.pending.set(snapshot, loading);
    return loading;
  }
}
