import { tr } from "../i18n";
import { moveChatReferences } from "./chatStore";
import { retryNote } from "./chatNote";
import { supportsSteer } from "../runtime/chatRuntimeBind";
import { readFile } from "node:fs/promises";
import { VaultTurnEdits, preflightVaultEdit, undoVaultEdit, verifiedEdit, type VaultUndoAccess } from "./vaultUndo";
import { syncScopeChoice, type RuntimeChoice, type RuntimeDefaults } from "../runtime/runtimeSelection";
import { editPending, finishSteering, liveAction, liveBlockReason, liveWaiting, movePending, promoteSteer, type QueuedAction, type QueueTurn } from "./queuedTurn";
import { restorable, savedNote, savedQueued, snapshotQueued, type QueueJournal, type SavedChatQueued } from "./queueStore";
import { Observable } from "./observable";
import { type HistorySource } from "./noteHistory";
import { applyNativeSession, conversationContext, resumableNativeSession } from "./nativeSession";
import { noteTitle } from "./noteTitle";
import { threeWayMerge } from "./threeWayMerge";
import { chatEntry, agentStatus, errorText, message, uid, type Attachment, type ChatEntry, type ChatSession, type Message, type FileChange, type NoteContext, type QueuedFollowUp } from "./types";
import { runTurn, type TurnExecutor, type TurnRequest } from "../runtime/runTurn";
import type { HistoryBinding } from "../runtime/historyBinding";
export interface ChatRepository {
  list(): Promise<ChatEntry[]>;
  get(id: string): Promise<ChatSession | undefined>;
  save(session: ChatSession): Promise<void>;
  renameNote?(moved: (path: string) => string): Promise<void>;
  delete(id: string): Promise<string[]>;
}
type QueueItem = QueuedFollowUp & { chatId: string; correction?: boolean; sendOnce?: boolean };
type ActiveChat = QueueTurn & { item: QueueItem; chatId: string; at: number; changes: Map<string, FileChange> };
export type NoteEditInfo = {
  notePath: string;
  engine: RuntimeChoice["agent"];
  prompt: string;
  before: string;
  after: string;
  source?: HistorySource;
};
// Only the outbound user turn gets the binding. The transcript stays verbatim.
function boundPrompt({ location, snapshot }: HistoryBinding, text: string): string {
  const path = location.note.replace(/[\r\n\u2028\u2029]+/g, " ");
  const { from, to } = location.anchor ?? {};
  let lines = "";
  if (from != null && to != null && from >= 0 && from < to && to <= snapshot.length) {
    let first = 1, last = 1;
    // Count LF once for CRLF. The final selected character is at to - 1.
    for (let i = snapshot.indexOf("\n"); i >= 0 && i < to - 1; i = snapshot.indexOf("\n", i + 1)) {
      if (i < from) first++;
      last++;
    }
    lines = ` · L${first}-L${last}`;
  }
  return `[Obsidian · Current note: ${path}${lines}]\n\n${text}`;
}

export class VaultChat extends Observable {
  onEditsChanged?: (chatId: string, reply: Message) => void;
  onFinished?: (session: ChatSession, reply: Message) => void;
  onDeleted?: (id: string) => void;
  entries: ChatEntry[] = [];
  session?: ChatSession;
  queue: QueueItem[] = [];
  active?: ActiveChat;
  readonly paused = new Set<string>();
  attachNote = true;
  undoing?: string;
  revealRequest?: { chatId: string; messageId: string; seq: number };
  private revealSeq = 0;
  requestReveal(chatId: string, messageId: string): void {
    this.revealRequest = { chatId, messageId, seq: ++this.revealSeq };
    this.publish();
  }
  consumeReveal(seq: number): void {
    if (this.revealRequest?.seq === seq) this.revealRequest = undefined;
  }
  private closed = false;
  private generation = 0;
  private renameVersion = 0;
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
  private journal?: QueueJournal;
  private restoringMoves?: Array<(path: string) => string>;
  /** Restore pending turns from a previous run, paused, and keep later changes durable. */
  async persistQueue(journal: QueueJournal): Promise<void> {
    if (this.journal || this.restoringMoves || this.closed) return;
    this.restoringMoves = [];
    try { await this.restoreQueue(journal, this.restoringMoves); }
    finally { this.restoringMoves = undefined; }
  }
  private async restoreQueue(journal: QueueJournal, moves: Array<(path: string) => string>): Promise<void> {
    const rows = await journal.load();
    const saved = rows.flatMap(row => {
      const item = savedQueued(row);
      if (!item || typeof row.chatId !== "string" || !row.chatId) return [];
      const note = savedNote(row.note);
      return [{ ...item, chatId: row.chatId, ...(note ? { note } : {}),
        ...(typeof row.sourcePath === "string" && row.sourcePath ? { sourcePath: row.sourcePath } : {}) } satisfies SavedChatQueued];
    });
    const release = (path: string) => { void this.cleanup(path).catch(this.report); };
    const restored = new Set<SavedChatQueued>();
    for (const chatId of new Set(saved.map(item => item.chatId))) {
      const items = saved.filter(item => item.chatId === chatId);
      let session: ChatSession | undefined;
      try {
        session = this.sessions.get(chatId) ?? await this.peek(chatId);
        if (session && (session.id !== chatId || !Array.isArray(session.messages))) throw new Error("Invalid chat: " + chatId);
      } catch (error) {
        if (this.closed) return;
        journal.deferred.push(...rows.filter(row => row.chatId === chatId));
        this.report(error);
        continue;
      }
      if (this.closed) return;
      if (!session || this.deleting.has(chatId)) {
        for (const item of items) for (const file of item.attachments) release(file.path);
        continue;
      }
      const live = this.sessions.get(chatId) ?? session;
      this.sessions.set(chatId, live);
      for (const item of restorable(items, live.messages, release)) restored.add(item);
    }
    if (this.closed) return;
    const known = new Set(this.queue.map(item => item.id));
    const items: QueueItem[] = saved.filter(item => restored.has(item) && !known.has(item.id)).map(item => ({ ...item }));
    for (const moved of moves) this.moveQueuedPaths(items, journal.deferred, moved);
    for (const item of items) this.paused.add(item.chatId);
    this.queue = [...items, ...this.queue];
    this.journal = journal;
    this.saveQueue();
    this.publish();
  }
  private saveQueue(): void {
    const journal = this.journal;
    if (!journal || this.closed) return;
    journal.save(this.queue.map(item => ({
      ...snapshotQueued(item, journal.uncertain), chatId: item.chatId,
      ...(item.note ? { note: retryNote(item.note) } : {}),
      ...(item.sourcePath ? { sourcePath: item.sourcePath } : {})
    })), this.queue.map(item => item.id));
  }
  moveQueued(key: string, target: string): void {
    const chatId = this.session?.id;
    if (this.closed || !chatId || this.deleting.has(chatId)) return;
    const own = this.queue.filter(item => item.chatId === chatId);
    const moved = movePending(own, key, target, this.active);
    if (!moved) return;
    let index = 0;
    this.queue = this.queue.map(item => item.chatId === chatId ? moved[index++]! : item);
    this.saveQueue();
    this.publish();
  }
  async select(id: string): Promise<void> {
    if (this.deleting.has(id)) return;
    const generation = ++this.generation;
    const session = this.sessions.get(id) ?? await this.peek(id);
    if (generation !== this.generation || !session || this.closed) return;
    this.session = this.sessions.get(id) ?? session;
    this.sessions.set(id, this.session);
    this.publish();
  }
  /** Read a stored session without opening it or changing the current UI selection. */
  async peek(id: string): Promise<ChatSession | undefined> {
    // A read queued before a rename may still resolve with the old paths.
    let version: number, session: ChatSession | undefined;
    do {
      version = this.renameVersion;
      session = this.sessions.get(id) ?? await this.store.get(id);
    } while (version !== this.renameVersion);
    return session;
  }
  async followReply(id: string, agent: RuntimeChoice["agent"], path: string, text: string, valid: () => boolean) {
    const loaded = await this.peek(id);
    const session = this.sessions.get(id) ?? loaded;
    if (!session || this.closed || this.deleting.has(id) || !this.entries.some(e => e.id === id) || !valid())
      throw new Error(tr("原对话已关闭或删除。", "The original chat was closed or deleted."));
    this.sessions.set(id, session);
    const reply = { ...message("assistant", text), agent, background: true as const, sourcePath: path, status: "done" as const };
    const last = session.messages.at(-1);
    if (last?.role === "assistant" && !last.status) session.messages.splice(-1, 0, { ...reply, backgroundDuring: last.id });
    else session.messages.push(reply);
    session.updatedAt = reply.at;
    this.touch(session);
    await this.store.save(session);
    return reply.id;
  }
  newChat(runtimeChoice?: RuntimeChoice, runtimeChoices?: RuntimeDefaults, persist = true): void {
    this.generation++;
    const session: ChatSession = { id: uid(), title: tr("新对话", "New chat"), updatedAt: Date.now(), messages: [], runtimeChoice: runtimeChoice && { ...runtimeChoice }, runtimeChoices };
    if (session.runtimeChoice) syncScopeChoice(session, session.runtimeChoice);
    this.sessions.set(session.id, session);
    this.session = session;
    this.touch(session);
    if (persist) void this.store.save(session).catch(this.report);
  }
  renameCurrent(title: string): void {
    const session = this.session;
    const next = title.replace(/^\s*>\s*/, "").trim().slice(0, 32);
    if (!session || !next || session.title === next) return;
    session.title = next;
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
    syncScopeChoice(session, session.runtimeChoice);
    void this.store.save(session).catch(this.report);
  }
  async deleteCurrent(): Promise<void> {
    const id = this.session?.id;
    if (!id || this.active?.chatId === id || this.undoing || this.deleting.has(id)) return;
    this.deleting.add(id);
    this.generation++;
    this.queue.filter(item => item.chatId === id).forEach(item => this.cancelQueued(item.id));
    if (this.journal?.deferred.some(row => row.chatId === id)) {
      for (const path of this.journal.forgetDeferred(row => row.chatId === id)) void this.cleanup(path).catch(this.report);
      this.saveQueue();
    }
    let removed: string[];
    try { removed = await this.store.delete(id); }
    finally { this.deleting.delete(id); }
    this.paused.delete(id);
    this.sessions.delete(id);
    this.onDeleted?.(id);
    this.entries = this.entries.filter(entry => entry.id !== id);
    if (this.session?.id === id) {
      this.session = undefined;
      if (this.entries[0]) await this.select(this.entries[0].id);
    }
    this.publish();
    await Promise.all(removed.map(this.cleanup));
  }
  send(text: string, attachments: Attachment[], note?: NoteContext, runtime?: RuntimeChoice, selector = runtime, choices?: RuntimeDefaults, attach = this.attachNote): void {
    if (this.closed || (!text.trim() && !attachments.length)) return;
    if (!this.session) this.newChat(selector, choices);
    else if (!this.session.runtimeChoice && selector) this.rememberRuntime(selector);
    if (this.deleting.has(this.session!.id)) throw new Error(tr("正在删除当前对话，请切换到其他对话。", "This chat is being deleted. Switch to another chat."));
    this.queue = [...this.queue, { id: uid(), chatId: this.session!.id, sendOnce: this.paused.has(this.session!.id), text: text.trim(), attachments,
      note: attach && note ? { ...note } : undefined, sourcePath: note?.path, runtime: runtime && { ...runtime } }];
    this.publish();
    this.drain();
    this.saveQueue();
  }
  // A live text-only steer cannot replace the running turn's editor context.
  matchesActiveNote(next?: NoteContext): boolean {
    const before = this.active?.item.note;
    return before?.path === next?.path && before?.location?.digest === next?.location?.digest &&
      before?.location?.from === next?.location?.from && before?.location?.to === next?.location?.to && before?.editor?.snapshot === next?.editor?.snapshot &&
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
  queuedReason(key: string): string {
    const item = this.queue.find(entry => entry.id === key);
    if (!item) return tr("这条已经不在队列里", "This message is no longer queued");
    const action = this.queuedAction(key);
    if (action === "steer") return tr("现在插话补充", "Add instructions now");
    if (action === "restart") return tr("先停下，改说这条", "Stop and send this instead");
    if (action === "send") return this.paused.has(item.chatId) ? tr("优先发送这条并继续队列", "Send this first and resume the queue") : tr("立即发送", "Send now");
    if (action === "busy") return tr("正在发送，请稍候", "Sending… Please wait");
    const active = this.active;
    if (!active) return this.paused.has(item.chatId) ? tr("后续消息已暂停", "Queue paused") : tr("可以发送", "Ready to send");
    if (active.chatId !== item.chatId) return tr("另一段对话还在回复", "Another chat is still generating a reply");
    if (liveAction(active, active.item.runtime, item) === "steer" && !this.matchesActiveNote(item.note))
      return tr("附带笔记或选区变了，需等当前回复结束", "The attached note or selection changed. Wait for this reply to finish");
    return liveBlockReason(active, active.item.runtime, item);
  }
  editQueued(key: string, text: string, attachments?: Attachment[]): void {
    const item = this.closed ? undefined : this.queue.find(entry => entry.id === key && entry.chatId === this.session?.id);
    const dropped = editPending(item, text, this.active, attachments);
    for (const file of dropped) void this.cleanup(file.path).catch(this.report);
    this.saveQueue();
    this.publish();
  }
  async promoteQueued(key: string): Promise<void> {
    const action = this.queuedAction(key);
    if (!action || action === "busy") return;
    const item = this.queue.find(entry => entry.id === key)!;
    const active = this.active;
    if (action === "steer" && active) {
      const journal = this.journal;
      return promoteSteer(active, item, () => journal
        ? journal.attempt(item.id, () => this.saveQueue()).then(() => this.steer(item.text))
        : this.steer(item.text), () => {
        this.queue = this.queue.filter(entry => entry !== item);
        if (!this.queue.some(entry => entry.chatId === item.chatId)) this.paused.delete(item.chatId);
        this.saveQueue();
      }, () => this.publish());
    }
    this.queue = [item, ...this.queue.filter(entry => entry !== item)];
    this.saveQueue();
    if (action === "send") return this.resumeQueue(item.chatId);
    item.correction = true;
    item.sendOnce = true;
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
    this.saveQueue();
    this.publish();
  }
  async undoFiles(messageId: string, chatId?: string): Promise<void> {
    const session = chatId ? this.sessions.get(chatId) : this.session, files = this.files;
    const reply = session?.messages.find(item => item.id === messageId);
    const pending = reply?.fileUndo?.filter(item => verifiedEdit(item) && !item.reverted);
    if (!session || !files || !pending?.length || this.active || this.undoing || this.closed || this.deleting.has(session.id)) return;
    this.undoing = messageId;
    this.publish();
    try {
      // Validate the entire batch first. The actual writes recheck under each note lock.
      if (pending.length > 1) for (const edit of pending) {
        if (this.closed) return;
        try { await preflightVaultEdit(files, edit); }
        catch (error) { throw new Error(tr("本次未撤销任何文件。", "No files were reverted. ") + `${edit.path} · ${errorText(error)}`); }
      }
      for (const [index, edit] of pending.entries()) {
        if (this.closed) break;
        try { await undoVaultEdit(files, edit); edit.reverted = true; }
        catch (error) {
          if (index) await this.store.save(session);
          throw new Error(tr(`本次已撤销 ${index}/${pending.length} 个文件，剩余 ${pending.length - index} 个可重试。`,
            `Reverted ${index}/${pending.length} files. Retry the remaining ${pending.length - index}. `) + `${edit.path} · ${errorText(error)}`);
        }
      }
      await this.store.save(session);
    } finally {
      this.undoing = undefined;
      if (reply) this.onEditsChanged?.(session.id, reply);
      this.publish();
      this.drain();
    }
  }
  async steer(text: string): Promise<void> {
    const active = this.active, session = this.session;
    const reply = session?.messages.at(-1);
    if (!session || !active?.canSteer || active.chatId !== session.id || reply?.role !== "assistant" || reply.status || active.abort.signal.aborted)
      throw new Error(tr("当前回复已结束，请作为新消息发送。", "The reply is complete. Send this as a new message."));
    if (active.item.runtime?.agent === "claude") {
      const item = active.item;
      this.queue = [{ ...item, id: uid(), text, attachments: [], correction: true, sendOnce: true }, ...this.queue];
      this.saveQueue();
      active.abort.abort();
    } else {
      if (!active.steering.send) throw new Error(tr("当前暂无法补充说明，请稍后重试或加入队列。", "Can’t add instructions right now. Try again later or queue the message."));
      await active.steering.send(text);
      const supplement = { ...message("user", text), replyId: reply.id, retryNote: retryNote(active.item.note) };
      active.steering.latestMessageId = supplement.id;
      session.messages.splice(session.messages.indexOf(reply), 0, supplement);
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
    for (const item of this.queue) if (item.chatId === active.chatId) {
      this.paused.add(active.chatId);
      delete item.sendOnce;
    }
    active.abort.abort();
    this.publish();
  }
  dispose(): void {
    if (this.journal) {
      this.saveQueue();
      this.journal.seal();
      this.closed = true;
      this.queue = [];
      this.stop();
      return;
    }
    this.closed = true; this.queue.forEach(entry => this.cancelQueued(entry.id)); this.stop();
  }
  renameNote(from: string, to: string): void {
    const moved = (path: string) => path === from || path.startsWith(from + "/") ? to + path.slice(from.length) : path;
    this.restoringMoves?.push(moved);
    this.moveQueuedPaths(this.active ? [...this.queue, this.active.item] : this.queue, this.journal?.deferred ?? [], moved);
    this.renameVersion++;
    for (const session of this.sessions.values()) moveChatReferences(session, moved);
    void this.store.renameNote?.(moved).catch(this.report);
    this.saveQueue();
    this.publish();
  }
  private moveQueuedPaths(items: QueueItem[], deferred: Record<string, unknown>[], moved: (path: string) => string): void {
    for (const row of deferred) {
      if (typeof row.sourcePath === "string") row.sourcePath = moved(row.sourcePath);
      const note = savedNote(row.note);
      if (note && moved(note.path) !== note.path) row.note = { ...note, path: moved(note.path), title: noteTitle(moved(note.path)) };
    }
    for (const item of items) {
      if (item.sourcePath) item.sourcePath = moved(item.sourcePath);
      if (item.note && moved(item.note.path) !== item.note.path) {
        item.note.path = moved(item.note.path);
        item.note.title = noteTitle(item.note.path);
      }
    }
  }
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
    const { id } = session;
    this.entries = [chatEntry(session), ...this.entries.filter(entry => entry.id !== id)].sort((a, b) => b.updatedAt - a.updatedAt);
    this.publish();
  }
  private drain(): void {
    if (this.active || this.undoing || this.closed) return;
    const item = this.queue.find(entry => entry.sendOnce || !this.paused.has(entry.chatId));
    if (!item) return;
    const durable = this.journal?.holds(item.id) ? this.journal : undefined;
    this.queue = this.queue.filter(entry => entry !== item);
    if (!this.queue.some(entry => entry.chatId === item.chatId)) this.paused.delete(item.chatId);
    this.saveQueue();
    const session = this.sessions.get(item.chatId);
    if (!session) { void Promise.all(item.attachments.map(file => this.cleanup(file.path))).catch(this.report); this.drain(); return; }
    const active: ActiveChat = { canSteer: false, steering: {}, item, chatId: item.chatId, at: Date.now(), abort: new AbortController(), changes: new Map<string, FileChange>() };
    this.active = active;
    void this.run(session, item, active, durable).catch(this.report).finally(() => {
      if (this.queue.some(entry => active.failedKeys?.has(entry.id))) this.paused.add(active.chatId);
      this.active = undefined;
      this.publish();
      this.drain();
    });
  }
  private async run(session: ChatSession, item: QueueItem, active: ActiveChat, durable?: QueueJournal): Promise<void> {
    if (!session.messages.length) {
      const seed = (item.text || (item.note ? item.note.title + tr(" · 图片", " · Image") : item.attachments[0]?.name) || tr("新对话", "New chat")).replace(/^\s*>\s*/, "");
      session.title = Array.from(seed).slice(0, 32).join("");
    }
    const reply = message("assistant", "");
    reply.agent = item.runtime?.agent ?? "pi";
    const ask = message("user", item.text, item.attachments);
    if (durable) ask.id = item.id;
    ask.retryNote = retryNote(item.note);
    session.messages.push(ask);
    session.updatedAt = Date.now();
    this.touch(session);
    const preSave = this.store.save(session).catch(this.report);
    ask.replyId = reply.id;
    reply.sourcePath = item.sourcePath;
    session.messages.push(reply);
    this.publish();
    // Fresh pre-write baselines each turn (never reuse a prior turn's cache).
    // Pure Q&A: snapshot still runs, but main.ts ranks open/recent files and
    // caps per-file size so large vaults stay bounded without shrinking undo.
    let baseline: Map<string, string | undefined> | undefined;
    let binding: HistoryBinding | undefined;
    try {
      try {
        active.abort.signal.throwIfAborted();
        if (durable) {
          try { await durable.flush(); }
          catch (error) {
            for (const next of this.queue) if (next.chatId === session.id) { this.paused.add(session.id); delete next.sendOnce; }
            throw error;
          }
          active.abort.signal.throwIfAborted();
        }
        if (this.files || this.bindHistory) {
          [baseline, binding] = await Promise.all([
            Promise.resolve().then(() => this.files?.snapshot()).catch(error => { this.report(error); return undefined; }),
            this.bindHistory?.(item.note)
          ]);
        }
        if (binding && item.note) {
          const { note: path, anchor } = binding.location;
          // A vault-wide undo scan can precede a queued writer or skip an unsaved
          // buffer. Recheck this one path through the same safe disk access.
          if (baseline && this.files && baseline.get(path) !== binding.snapshot) {
            const disk = await this.files.disk(path).catch(() => null);
            baseline.set(path, disk === binding.snapshot ? disk : undefined);
          }
          if (path !== item.note.path) throw new Error(tr("笔记已移动，请重新发送。", "The note moved. Send again."));
          reply.sourceAttached = true;
          if (anchor?.from != null && anchor.to != null) {
            item.note.editor = { snapshot: binding.snapshot, anchor: { from: anchor.from, to: anchor.to, target: "body" } };
            delete item.note.location;
            ask.retryNote = retryNote(item.note);
          }
        }
        active.abort.signal.throwIfAborted();
      } catch (error) {
        const stopped = active.abort.signal.aborted;
        reply.status = stopped ? "stopped" : "error";
        if (!stopped) reply.error = errorText(error);
        this.touch(session);
        await preSave;
        await this.store.save(session);
        return;
      }
      const tracked = baseline && this.files ? new VaultTurnEdits(baseline, this.files) : undefined;
      active.canSteer = supportsSteer(reply.agent, resumableNativeSession(session, reply.agent));
      this.publish();
      const execute: TurnExecutor = (request, observer) => this.execute(request, {
        session: observer.session,
        event: event => { tracked?.push(event); observer.event(event); }
      });
      const waiting = liveWaiting(reply, () => this.publish());
      const turn: TurnRequest = {
        chatId: session.id,
        followSource: () => active.steering.latestMessageId ?? ask.id,
        onWaiting: waiting.update,
        steering: active.steering,
        prompt: binding && item.note ? boundPrompt(binding, item.text) : item.text,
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
        (segments, prose, retrying, label) => { reply[agentStatus] = label; reply.retrying = retrying; reply.segments = segments; reply.text = prose; this.publish(); }).finally(() => { waiting.close(); return finishSteering(active); });
      // Persist a trusted native ID even when this turn was stopped or errored after attach.
      applyNativeSession(session, reply.agent,
        active.abort.signal.aborted ? { ...result, status: "stopped" } : result, session.messages.length);
      if (result.sessionLost) for (const next of this.queue) if (next.chatId === session.id) {
        this.paused.add(session.id);
        delete next.sendOnce;
      }
      // Apply history-tool restore only on a completed turn — never on error/stopped/abort.
      let restoreApplied: { before: string; after: string } | undefined;
      if (result.status === "done" && !active.abort.signal.aborted && binding?.liveBody && item.note && this.files) {
        try {
          const { snapshot } = binding;
          const proposed = await readFile(binding.location.files.body, "utf8");
          if (proposed !== snapshot) {
            await this.files.update(item.note.path, current => {
              // Re-check abort under the shared noteGate lock before mutating.
              if (active.abort.signal.aborted) return current;
              const merge = threeWayMerge(snapshot, current, proposed);
              if (merge.kind === "conflict") throw new Error(tr("恢复与后来编辑冲突，未写入。", "Restore conflicts with later edits. The note was unchanged."));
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
          reply.notice = errorText(error);
          this.report(error);
        }
      }
      let fileUndo = await tracked?.finish();
      if (restoreApplied && item.note && this.files && !fileUndo?.some(edit => edit.path === item.note?.path)) {
        const path = item.note.path;
        if (await this.files.disk(path).catch(() => null) === restoreApplied.after) {
          (fileUndo ??= []).push({ path, ...restoreApplied });
        }
      }
      const changes = new Map(active.changes);
      for (const item of fileUndo ?? []) changes.set(item.path, { path: item.path, kind: item.before === null ? "create" : "modify" });
      Object.assign(reply, { text: result.text, segments: result.segments, status: active.abort.signal.aborted ? "stopped" : result.status, error: result.error,
        durationMs: Date.now() - reply.at, changes: [...changes.values()], fileUndo });
      if (fileUndo?.length) this.onEditsChanged?.(session.id, reply);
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
      if (!this.closed && (reply.status === "done" || reply.status === "error")) this.onFinished?.(session, reply);
    }
  }
}
