import { supportsSteer } from "../runtime/chatRuntimeBind";
import { readFile } from "node:fs/promises";
import { VaultTurnEdits, undoVaultEdit, type VaultUndoAccess } from "./vaultUndo";
import type { RuntimeChoice, RuntimeDefaults } from "../runtime/runtimeSelection";
import { editPending, finishSteering, liveAction, promoteSteer, type QueuedAction, type QueueTurn } from "./queuedTurn";
import { Observable } from "./observable";
import { type HistorySource } from "./noteHistory";
import { applyNativeSession, conversationContext, resumableNativeSession } from "./nativeSession";
import { threeWayMerge } from "./threeWayMerge";
import { errorText, message, uid, type Attachment, type ChatEntry, type ChatSession, type FileChange, type NoteContext, type QueuedFollowUp } from "./types";
import { runTurn, type TurnExecutor, type TurnRequest } from "../runtime/runTurn";
import type { HistoryBinding } from "../runtime/historyBinding";
export interface ChatRepository {
  list(): Promise<ChatEntry[]>;
  get(id: string): Promise<ChatSession | undefined>;
  save(session: ChatSession): Promise<void>;
  delete(id: string): Promise<string[]>;
}
type QueueItem = QueuedFollowUp & { chatId: string; correction?: boolean };
type ActiveChat = QueueTurn & { item: QueueItem; chatId: string; at: number; changes: Map<string, FileChange> };
export type NoteEditInfo = {
  notePath: string;
  engine: RuntimeChoice["agent"];
  prompt: string;
  before: string;
  after: string;
  source?: HistorySource;
};
export class VaultChat extends Observable {
  entries: ChatEntry[] = [];
  session?: ChatSession;
  queue: QueueItem[] = [];
  active?: ActiveChat;
  readonly paused = new Set<string>();
  attachNote = true;
  undoing?: string;
  private closed = false;
  private generation = 0;
  private readonly deleting = new Set<string>();
  private readonly sessions = new Map<string, ChatSession>();
  constructor(private readonly store: ChatRepository, private readonly execute: TurnExecutor,
    private readonly cleanup: (path: string) => Promise<void>, private readonly report: (error: unknown) => void,
    private readonly files?: VaultUndoAccess,
    private readonly bindHistory?: (note: NoteContext | undefined) => Promise<HistoryBinding | undefined>,
    private readonly onNoteEdit?: (info: NoteEditInfo) => void) { super(); }
  async init(): Promise<void> {
    const entries = await this.store.list();
    if (this.closed) return;
    const seen = new Set(this.entries.map(entry => entry.id));
    this.entries = [...this.entries, ...entries.filter(entry => !seen.has(entry.id))].sort((a, b) => b.updatedAt - a.updatedAt);
    if (this.entries[0] && !this.session) await this.select(this.entries[0].id);
    this.publish();
  }
  async select(id: string): Promise<void> {
    if (this.deleting.has(id)) return;
    const generation = ++this.generation;
    const session = this.sessions.get(id) ?? await this.store.get(id);
    if (generation !== this.generation || !session || this.closed) return;
    this.sessions.set(id, session);
    this.session = session;
    this.publish();
  }
  newChat(runtimeChoice?: RuntimeChoice, runtimeChoices?: RuntimeDefaults): void {
    this.generation++;
    const session: ChatSession = { id: uid(), title: "新对话", updatedAt: Date.now(), messages: [], runtimeChoice: runtimeChoice && { ...runtimeChoice }, runtimeChoices };
    this.sessions.set(session.id, session);
    this.session = session;
    this.touch(session);
    void this.store.save(session).catch(this.report);
  }
  toggleAttachNote(): void { this.attachNote = !this.attachNote; this.publish(); }
  /** Persist next-message runtime for the open session without a hot-path publish. */
  rememberRuntime(choice: RuntimeChoice): void {
    const session = this.session;
    if (!session || this.closed) return;
    const prev = session.runtimeChoice;
    if (prev && prev.agent === choice.agent && prev.model === choice.model && prev.thinking === choice.thinking) return;
    session.runtimeChoice = { agent: choice.agent, model: choice.model, thinking: choice.thinking };
    void this.store.save(session).catch(this.report);
  }
  async deleteCurrent(): Promise<void> {
    const id = this.session?.id;
    if (!id || this.active?.chatId === id || this.undoing || this.deleting.has(id)) return;
    this.deleting.add(id);
    this.generation++;
    this.queue.filter(item => item.chatId === id).forEach(item => this.cancelQueued(item.id));
    let removed: string[];
    try { removed = await this.store.delete(id); }
    finally { this.deleting.delete(id); }
    this.paused.delete(id);
    this.sessions.delete(id);
    this.entries = this.entries.filter(entry => entry.id !== id);
    if (this.session?.id === id) {
      this.session = undefined;
      if (this.entries[0]) await this.select(this.entries[0].id);
    }
    this.publish();
    await Promise.all(removed.map(this.cleanup));
  }
  send(text: string, attachments: Attachment[], note?: NoteContext, runtime?: RuntimeChoice, selector = runtime, choices?: RuntimeDefaults): void {
    if (this.closed || (!text.trim() && !attachments.length)) return;
    if (!this.session) this.newChat(selector, choices);
    else if (!this.session.runtimeChoice && selector) this.rememberRuntime(selector);
    if (this.deleting.has(this.session!.id)) throw new Error("正在删除当前对话，请切换到其他对话。");
    this.queue = [...this.queue, { id: uid(), chatId: this.session!.id, text: text.trim(), attachments,
      note: this.attachNote ? note : undefined, sourcePath: note?.path, runtime: runtime && { ...runtime } }];
    this.publish();
    this.drain();
  }
  // A live text-only steer cannot replace the running turn's editor context.
  matchesActiveNote(next?: NoteContext): boolean {
    const before = this.active?.item.note;
    return before?.path === next?.path && before?.editor?.snapshot === next?.editor?.snapshot &&
      before?.editor?.anchor.from === next?.editor?.anchor.from && before?.editor?.anchor.to === next?.editor?.anchor.to;
  }
  queuedAction(key: string): QueuedAction {
    const item = this.queue.find(entry => entry.id === key);
    if (!item || this.closed || item.chatId !== this.session?.id || this.deleting.has(item.chatId)) return;
    const active = this.active;
    if (active?.chatId !== item.chatId) return this.paused.has(item.chatId) && !this.undoing && !item.correction ? "send" : undefined;
    const action = liveAction(active, active.item.runtime, item);
    if (action === "steer" && !this.matchesActiveNote(item.note)) return;
    return action;
  }
  editQueued(key: string, text: string): void {
    const item = this.queue.find(entry => entry.id === key && entry.chatId === this.session?.id);
    editPending(item, text, this.active);
    this.publish();
  }
  async promoteQueued(key: string): Promise<void> {
    const action = this.queuedAction(key);
    if (!action || action === "busy") return;
    const item = this.queue.find(entry => entry.id === key)!;
    const active = this.active;
    if (action === "steer" && active) {
      return promoteSteer(active, item, () => this.steer(item.text), () => {
        this.queue = this.queue.filter(entry => entry !== item);
        if (!this.queue.some(entry => entry.chatId === item.chatId)) this.paused.delete(item.chatId);
      }, () => this.publish());
    }
    this.queue = [item, ...this.queue.filter(entry => entry !== item)];
    if (action === "send") return this.resumeQueue(item.chatId);
    item.correction = true;
    active!.restartKey = key;
    active!.abort.abort();
    this.publish();
  }
  cancelQueued(id: string): void {
    if (!this.closed && this.active?.promoting?.key === id) return;
    const item = this.queue.find(entry => entry.id === id);
    if (!item) return;
    this.queue = this.queue.filter(entry => entry.id !== id);
    if (!this.queue.some(entry => entry.chatId === item.chatId)) this.paused.delete(item.chatId);
    void Promise.all(item.attachments.map(file => this.cleanup(file.path))).catch(this.report);
    this.publish();
  }
  async undoFiles(messageId: string): Promise<void> {
    const session = this.session, files = this.files;
    const reply = session?.messages.find(item => item.id === messageId);
    if (!session || !files || !reply?.fileUndo?.some(item => !item.reverted) || this.active || this.undoing || this.closed || this.deleting.has(session.id)) return;
    this.undoing = messageId;
    this.publish();
    const failures: string[] = [];
    try {
      for (const edit of reply.fileUndo) {
        if (this.closed) break;
        if (edit.reverted) continue;
        try { await undoVaultEdit(files, edit); edit.reverted = true; }
        catch (error) { failures.push(edit.path + " · " + errorText(error)); }
      }
      await this.store.save(session);
      if (failures.length) throw new Error(failures.join("\n"));
    } finally {
      this.undoing = undefined;
      this.publish();
      this.drain();
    }
  }
  async steer(text: string): Promise<void> {
    const active = this.active, session = this.session;
    const reply = session?.messages.at(-1);
    if (!session || !active?.canSteer || active.chatId !== session.id || reply?.role !== "assistant" || reply.status || active.abort.signal.aborted)
      throw new Error("当前回复已结束，请作为新消息发送。");
    if (active.item.runtime?.agent === "claude") {
      const item = active.item;
      this.queue = [{ ...item, id: uid(), text, attachments: [], correction: true }, ...this.queue];
      active.abort.abort();
    } else {
      if (!active.steering.send) throw new Error("当前暂无法补充说明，请稍后重试或加入队列。");
      await active.steering.send(text);
      session.messages.splice(session.messages.indexOf(reply), 0, message("user", text));
    }
    this.publish();
  }
  resumeQueue(id: string): void {
    this.paused.delete(id);
    this.publish();
    this.drain();
  }
  stop(): void {
    const active = this.active;
    if (!active) return;
    const correction = this.queue.find(item => item.chatId === active.chatId && item.correction);
    if (correction && correction.id === active.restartKey) delete correction.correction;
    else if (correction) this.cancelQueued(correction.id);
    if (this.queue.some(item => item.chatId === active.chatId)) this.paused.add(active.chatId);
    active.abort.abort();
    this.publish();
  }
  dispose(): void { this.closed = true; this.queue.forEach(entry => this.cancelQueued(entry.id)); this.stop(); }
  fileChanged(change: FileChange): void {
    const active = this.active;
    if (!active) return;
    const previous = active.changes.get(change.path);
    if (change.kind === "modify" && previous && previous.kind !== "modify") return;
    if (change.kind === "rename" && change.oldPath) {
      const origin = active.changes.get(change.oldPath);
      active.changes.delete(change.oldPath);
      if (origin?.kind === "create") { active.changes.set(change.path, { kind: "create", path: change.path }); return; }
      if (origin?.oldPath) change = { ...change, oldPath: origin.oldPath };
    }
    active.changes.set(change.path, change);
  }
  private touch(session: ChatSession): void {
    const { id, title, updatedAt } = session;
    this.entries = [{ id, title, updatedAt }, ...this.entries.filter(entry => entry.id !== id)].sort((a, b) => b.updatedAt - a.updatedAt);
    this.publish();
  }
  private drain(): void {
    if (this.active || this.undoing || this.closed) return;
    const item = this.queue.find(entry => !this.paused.has(entry.chatId));
    if (!item) return;
    this.queue = this.queue.filter(entry => entry !== item);
    const session = this.sessions.get(item.chatId);
    if (!session) { void Promise.all(item.attachments.map(file => this.cleanup(file.path))).catch(this.report); this.drain(); return; }
    const agent = item.runtime?.agent ?? "pi";
    const active: ActiveChat = { canSteer: supportsSteer(agent, resumableNativeSession(session, agent)), steering: {}, item, chatId: item.chatId, at: Date.now(), abort: new AbortController(), changes: new Map<string, FileChange>() };
    this.active = active;
    void this.run(session, item, active).catch(this.report).finally(() => {
      if (this.queue.some(entry => active.failedKeys?.has(entry.id))) this.paused.add(active.chatId);
      this.active = undefined;
      this.publish();
      this.drain();
    });
  }
  private async run(session: ChatSession, item: QueueItem, active: ActiveChat): Promise<void> {
    if (!session.messages.length) session.title = Array.from(item.text || item.attachments[0]?.name || "新对话").slice(0, 32).join("");
    const reply = message("assistant", "");
    reply.agent = item.runtime?.agent ?? "pi";
    reply.sourcePath = item.sourcePath;
    session.messages.push(message("user", item.text, item.attachments));
    session.updatedAt = Date.now();
    this.touch(session);
    await this.store.save(session).catch(this.report);
    session.messages.push(reply);
    this.publish();
    // Fresh pre-write baselines each turn (never reuse a prior turn's cache).
    // Pure Q&A: snapshot still runs, but main.ts ranks open/recent files and
    // caps per-file size so large vaults stay bounded without shrinking undo.
    let tracked: VaultTurnEdits | undefined;
    if (this.files) {
      try { tracked = new VaultTurnEdits(await this.files.snapshot(), this.files); }
      catch (error) { this.report(error); }
    }
    // Fresh binding per turn/note — never reuse a prior note's temp location/MCP files.
    const binding = await this.bindHistory?.(item.note).catch(error => { this.report(error); return undefined; });
    try {
      const execute: TurnExecutor = (request, observer) => this.execute(request, {
        session: observer.session,
        event: event => { tracked?.push(event); observer.event(event); }
      });
      const turn: TurnRequest = {
        steering: active.steering,
        prompt: item.text,
        images: item.attachments.map(image => image.path),
        ...conversationContext(session, reply.agent),
        sessionId: resumableNativeSession(session, reply.agent),
        runtime: item.runtime,
        signal: active.abort.signal,
        mcpConfigFile: binding?.mcpConfigFile,
        piExtension: binding?.piExtension,
        env: binding?.env
      };
      const result = await runTurn(execute, turn,
        (segments, prose, retrying) => { reply.retrying = retrying; reply.segments = segments; reply.text = prose; this.publish(); }).finally(() => finishSteering(active));
      // Persist a trusted native ID even when this turn was stopped or errored after attach.
      applyNativeSession(session, reply.agent,
        active.abort.signal.aborted ? { ...result, status: "stopped" } : result, session.messages.length);
      // Apply history-tool restore only on a completed turn — never on error/stopped/abort.
      let restoreApplied: { before: string; after: string } | undefined;
      if (result.status === "done" && !active.abort.signal.aborted && binding?.liveBody && item.note && this.files) {
        try {
          const proposed = await readFile(binding.location.files.body, "utf8");
          if (proposed !== binding.snapshot) {
            await this.files.update(item.note.path, current => {
              // Re-check abort under the shared noteGate lock before mutating.
              if (active.abort.signal.aborted) return current;
              const merge = threeWayMerge(binding.snapshot, current, proposed);
              if (merge.kind === "conflict") throw new Error("恢复与后来编辑冲突，未写入。");
              if (merge.text === current) return current;
              restoreApplied = { before: current, after: merge.text };
              return merge.text;
            });
            // Record only after a confirmed write; conflict/failure/stop leave restoreApplied unset or aborted.
            if (restoreApplied && !active.abort.signal.aborted) {
              this.onNoteEdit?.({
                notePath: item.note.path,
                engine: reply.agent,
                prompt: "restore",
                before: restoreApplied.before,
                after: restoreApplied.after,
                source: "restore"
              });
            } else {
              restoreApplied = undefined;
            }
          }
        } catch (error) {
          restoreApplied = undefined;
          this.report(error);
        }
      }
      const fileUndo = await tracked?.finish();
      const changes = new Map(active.changes);
      for (const item of fileUndo ?? []) changes.set(item.path, { path: item.path, kind: item.before === null ? "create" : "modify" });
      Object.assign(reply, { text: result.text, segments: result.segments, status: active.abort.signal.aborted ? "stopped" : result.status, error: result.error,
        durationMs: Date.now() - reply.at, changes: [...changes.values()], fileUndo });
      if (this.onNoteEdit) {
        for (const edit of fileUndo ?? []) {
          if (!/\.md$/i.test(edit.path)) continue;
          const attached = edit.path === item.note?.path;
          // Same restore already recorded via onNoteEdit(source: restore) — do not double-count.
          if (attached && restoreApplied && edit.before === restoreApplied.before && edit.after === restoreApplied.after) continue;
          this.onNoteEdit({
            notePath: edit.path, engine: reply.agent, prompt: attached ? item.text : "",
            before: edit.before ?? "", after: edit.after, source: "chat"
          });
        }
      }
      session.updatedAt = Date.now();
      this.touch(session);
      await this.store.save(session);
    } finally {
      await binding?.dispose().catch(this.report);
    }
  }
}
