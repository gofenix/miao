import { VaultTurnEdits, undoVaultEdit, type VaultUndoAccess } from "./vaultUndo";
import type { RuntimeChoice } from "../runtime/runtimeSelection";
import { Observable } from "./observable";
import { errorText, message, uid, type Attachment, type ChatEntry, type ChatSession, type FileChange, type NoteContext, type QueuedFollowUp } from "./types";
import { runTurn, type TurnExecutor } from "../runtime/runTurn";
export interface ChatRepository {
  list(): Promise<ChatEntry[]>;
  get(id: string): Promise<ChatSession | undefined>;
  save(session: ChatSession): Promise<void>;
  delete(id: string): Promise<string[]>;
}
type QueueItem = QueuedFollowUp & { chatId: string };
type ActiveChat = { chatId: string; at: number; abort: AbortController; changes: Map<string, FileChange> };
export class VaultChat extends Observable {
  entries: ChatEntry[] = [];
  session?: ChatSession;
  queue: QueueItem[] = [];
  active?: ActiveChat;
  attachNote = false;
  undoing?: string;
  private closed = false;
  private generation = 0;
  private readonly deleting = new Set<string>();
  private readonly sessions = new Map<string, ChatSession>();
  constructor(private readonly store: ChatRepository, private readonly execute: TurnExecutor,
    private readonly cleanup: (path: string) => Promise<void>, private readonly report: (error: unknown) => void, private readonly files?: VaultUndoAccess) { super(); }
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
  newChat(): void {
    this.generation++;
    const session = { id: uid(), title: "新对话", updatedAt: Date.now(), messages: [] };
    this.sessions.set(session.id, session);
    this.session = session;
    this.touch(session);
    void this.store.save(session).catch(this.report);
  }
  toggleAttachNote(): void { this.attachNote = !this.attachNote; this.publish(); }
  async deleteCurrent(): Promise<void> {
    const id = this.session?.id;
    if (!id || this.active?.chatId === id || this.undoing || this.deleting.has(id)) return;
    this.deleting.add(id);
    this.generation++;
    this.queue.filter(item => item.chatId === id).forEach(item => this.cancelQueued(item.id));
    let removed: string[];
    try { removed = await this.store.delete(id); }
    finally { this.deleting.delete(id); }
    this.sessions.delete(id);
    this.entries = this.entries.filter(entry => entry.id !== id);
    if (this.session?.id === id) {
      this.session = undefined;
      if (this.entries[0]) await this.select(this.entries[0].id);
    }
    this.publish();
    await Promise.all(removed.map(this.cleanup));
  }
  send(text: string, attachments: Attachment[], note?: NoteContext, runtime?: RuntimeChoice): void {
    if (this.closed || (!text.trim() && !attachments.length)) return;
    if (!this.session) this.newChat();
    if (this.deleting.has(this.session!.id)) throw new Error("正在删除此会话，请选择另一条会话。");
    this.queue = [...this.queue, { id: uid(), chatId: this.session!.id, text: text.trim(), attachments,
      note: this.attachNote ? note : undefined, sourcePath: note?.path, runtime }];
    this.publish();
    this.drain();
  }
  cancelQueued(id: string): void {
    const item = this.queue.find(entry => entry.id === id);
    if (!item) return;
    this.queue = this.queue.filter(entry => entry.id !== id);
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
  stop(): void { this.active?.abort.abort(); }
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
    const item = this.queue[0];
    if (!item) return;
    this.queue = this.queue.slice(1);
    const session = this.sessions.get(item.chatId);
    if (!session) { void Promise.all(item.attachments.map(file => this.cleanup(file.path))).catch(this.report); this.drain(); return; }
    const active = { chatId: item.chatId, at: Date.now(), abort: new AbortController(), changes: new Map<string, FileChange>() };
    this.active = active;
    void this.run(session, item, active).catch(this.report).finally(() => {
      this.active = undefined;
      this.publish();
      this.drain();
    });
  }
  private async run(session: ChatSession, item: QueueItem, active: ActiveChat): Promise<void> {
    const history = [...session.messages];
    if (!history.length) session.title = Array.from(item.text || item.attachments[0]?.name || "新对话").slice(0, 32).join("");
    const reply = message("assistant", "");
    reply.agent = item.runtime?.agent ?? "pi";
    reply.sourcePath = item.sourcePath;
    session.messages.push(message("user", item.text, item.attachments));
    session.updatedAt = Date.now();
    this.touch(session);
    await this.store.save(session).catch(this.report);
    session.messages.push(reply);
    const note = item.note ? "\n\nCurrent note metadata (reference only):\n" + JSON.stringify(item.note) : "";
    this.publish();
    let tracked: VaultTurnEdits | undefined;
    if (this.files) {
      try { tracked = new VaultTurnEdits(await this.files.snapshot(), this.files); }
      catch (error) { this.report(error); }
    }
    const execute: TurnExecutor = (request, observer) => this.execute(request, {
      session: observer.session,
      event: event => { tracked?.push(event); observer.event(event); }
    });
    const result = await runTurn(execute, {
      prompt: (item.text || "请查看附件。") + note, images: item.attachments.map(image => image.path),
      sessionId: (session.runtimeAgent ?? "pi") === reply.agent ? session.runtimeSession : undefined, runtime: item.runtime,
      signal: active.abort.signal, instructions: "You are in an Obsidian desktop vault. The working directory is the vault root. Do not modify plugin data."
    }, history, (segments, prose) => { reply.segments = segments; reply.text = prose; this.publish(); });
    session.runtimeSession = result.sessionId;
    session.runtimeAgent = reply.agent;
    const fileUndo = await tracked?.finish();
    const changes = new Map(active.changes);
    for (const item of fileUndo ?? []) changes.set(item.path, { path: item.path, kind: item.before === null ? "create" : "modify" });
    Object.assign(reply, { text: result.text, segments: result.segments, status: result.status, error: result.error,
      durationMs: Date.now() - reply.at, changes: [...changes.values()], fileUndo });
    session.updatedAt = Date.now();
    this.touch(session);
    await this.store.save(session);
  }
}
