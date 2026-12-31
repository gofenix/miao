import { tr } from "../i18n";
import { anchorAfterAgentEdit, makeAnchor, resolveAnchor } from "./anchorEngine";
import { firstAsk } from "./handoff";
import { lineDiff } from "./lineDiff";
import { applyNativeSession, changeHistory, conversationContext, resumableNativeSession } from "./nativeSession";
import { proposedTitle } from "./noteTitle";
import { editPending, finishSteering, liveAction, liveWaiting, movePending, promoteSteer, type QueuedAction, type QueueTurn } from "./queuedTurn";
import { restorable, savedQueued, savedRows, snapshotQueued, type QueueJournal, type SavedCommentQueue } from "./queueStore";
import { Observable } from "./observable";
import { NoteGate } from "./noteGate";
import { draftAddressed, resolvePrefer, threeWayMerge } from "./threeWayMerge";
import { agentStatus, errorText, incompleteAgentResult, message, uid, type Attachment, type CommentEditRecord, type CommentThread, type Message, type NoteComments, type NoteContext, type Range, type Reaction, type TitleChange, type TextAnchor } from "./types";
import type { TurnRequest, TurnResult } from "../runtime/runTurn";
import { supportsSteer } from "../runtime/chatRuntimeBind";
import { mentionedAgent, syncScopeChoice, type AgentKind, type RuntimeChoice, type RuntimeDefaults } from "../runtime/runtimeSelection";
import type { CommentAction } from "../runtime/turnActions";
export type DocJob = {
  note: NoteContext; base: string; thread: CommentThread; request: TurnRequest;
  /** Exact focus in the inline note snapshot, independent of the places edited. */
  block?: Range;
  draft?: { body: string; title?: string };
  onLive: (result: Pick<TurnResult, "segments" | "text"> & { retrying?: boolean; [agentStatus]?: string }) => void;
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
  gate?: NoteGate;
  read(path: string): Promise<string>;
  /** Confirms whether a note still exists after a failed read. */
  exists?(path: string): boolean | Promise<boolean>;
  update(path: string, transform: (current: string) => string): Promise<void>;
  readTitle(path: string): Promise<string>;
  renameTitle(path: string, before: string, after: string): Promise<string>;
  /**
   * Task-boundary persistence check after a plugin write.
   * Must not overwrite the open editor with stale disk, and must fail if the
   * user typed past `expected` while we were flushing.
   */
  confirmPersisted?(path: string, expected: string): Promise<boolean>;
}
type FollowUp = { id: string; text: string; attachments: Attachment[]; runtime: RuntimeChoice; correction?: boolean };
type ActiveComment = QueueTurn & { runtime: RuntimeChoice; note: NoteState; writing: boolean };
type SelectionDraft = { anchor: TextAnchor; key: string };
type NoteState = { path: string; threads: CommentThread[]; loaded: boolean; deleted: boolean; railOverride?: boolean; historyOpen?: boolean; draft?: SelectionDraft; savedDrafts?: SelectionDraft[]; resolveUndo?: { id: string; quote: string }; rebindId?: string };
export const mentionsPi = (text: string): boolean => mentionedAgent(text, ["pi"]) === "pi";
function locateCommentRange(body: string, action: CommentAction): { from: number; to: number } {
  const { from, to, quote } = action;
  if (from != null || to != null) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from! < 0 || to! > body.length || from! >= to!)
      throw new Error("Invalid passage range.");
    if (/[\uDC00-\uDFFF]/.test(body.charAt(from!)) || /[\uDC00-\uDFFF]/.test(body.charAt(to!)))
      throw new Error("Invalid passage range.");
    if (quote != null && body.slice(from, to) !== quote) throw new Error("The range does not match the quoted text.");
    return { from: from!, to: to! };
  }
  if (typeof quote !== "string" || !quote) throw new Error("Specify a range, a quote, or a thread to reply to.");
  const first = body.indexOf(quote);
  if (first < 0) throw new Error("The quoted text has changed or was deleted.");
  if (body.indexOf(quote, first + 1) >= 0) throw new Error("The quote matches multiple passages. Specify from/to.");
  return { from: first, to: first + quote.length };
}
export function anchorHeading(anchor: TextAnchor): string {
  if (anchor.target === "document") return tr("全文", "Entire note");
  if (anchor.target === "title") return anchor.updatedQuote || anchor.quote || tr("标题", "Title");
  return (anchor.status === "updatedByAgent" ? anchor.updatedQuote : anchor.quote) || tr("评论", "Comment");
}
export function commentPermalink(notePath: string, id: string): string {
  return "obsidian://miao-comment?path=" + encodeURIComponent(notePath) + "&id=" + encodeURIComponent(id);
}
export function parseCommentPermalink(value: string): { path: string; id: string } | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (url.protocol !== "obsidian:" || url.hostname !== "miao-comment") return;
  const path = url.searchParams.get("path"), id = url.searchParams.get("id");
  if (!path || !id) return;
  return { path, id };
}
export function hasCommentConflict(thread: CommentThread): boolean {
  return thread.messages.some(message => message.editRecord?.status === "conflict");
}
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
  /** Bumped only on intentional rail focus so packed scroll can re-run for the same id. */
  railReveal = 0;
  get draft() { return this.currentNote?.draft; }
  get parkedDrafts() { return this.currentNote?.savedDrafts ?? []; }
  get resolveUndo() { return this.currentNote?.resolveUndo; }
  get rebindArmed() { return this.currentNote?.rebindId; }
  private readonly edits = new Set<string>();
  private readonly writes: NoteGate;
  readonly active = new Map<string, ActiveComment>();
  readonly queues = new Map<string, FollowUp[]>();
  private journal?: QueueJournal;
  private readonly queueOwners = new Map<string, NoteState>();
  async persistQueue(journal: QueueJournal): Promise<void> {
    if (this.journal || this.closed) return;
    const rows = await journal.load();
    const release = (path: string) => { void this.cleanup(path).catch(this.report); };
    const merged: Record<string, unknown>[] = [];
    for (const row of rows) {
      const same = merged.find(entry => entry.path === row.path && entry.threadId === row.threadId);
      if (same) same.items = [...savedRows(same.items), ...savedRows(row.items)];
      else merged.push({ ...row });
    }
    for (const row of merged) {
      const items = savedRows(row.items).flatMap(value => savedQueued(value) ?? []);
      const { path, threadId } = row;
      if (typeof path !== "string" || !path || typeof threadId !== "string" || !threadId) continue;
      try {
        await this.load(path);
        const state = this.states.get(path);
        if (!state?.loaded && !state?.deleted) throw new Error("Comments unavailable: " + path);
      } catch (error) {
        if (this.closed) return;
        journal.defer(row, error);
        continue;
      }
      if (this.closed) return;
      const note = this.states.get(path);
      const thread = note && !note.deleted ? note.threads.find(entry => entry.id === threadId) : undefined;
      if (this.queues.has(threadId)) continue;
      if (!note || !thread || thread.deleted || thread.resolvedAt != null) {
        for (const item of items) for (const file of item.attachments) release(file.path);
        continue;
      }
      const pending = restorable(items.map(item => item.runtime ? item : { ...item, uncertain: true as const }), thread.messages, release)
        .map(({ id, text, attachments, runtime }) => ({ id, text, attachments, runtime: runtime! }));
      if (!pending.length) continue;
      this.queues.set(threadId, pending);
      this.queueOwners.set(threadId, note);
    }
    if (this.closed) return;
    this.journal = journal;
    this.saveQueue();
    this.publish();
  }
  private saveQueue(): void {
    const journal = this.journal;
    if (!journal || this.closed) return;
    const rows: SavedCommentQueue[] = [], ids: string[] = [];
    for (const [threadId, queue] of this.queues) {
      const note = this.queueOwners.get(threadId) ?? this.active.get(threadId)?.note ??
        [...this.states.values()].find(state => state.threads.some(thread => thread.id === threadId));
      if (!note || note.deleted || !queue.length) continue;
      this.queueOwners.set(threadId, note);
      rows.push({ path: note.path, threadId, items: queue.map(item => snapshotQueued(item, journal.uncertain)) });
      ids.push(...queue.map(item => item.id));
    }
    for (const id of this.queueOwners.keys()) if (!this.queues.has(id)) this.queueOwners.delete(id);
    journal.save(rows, ids);
  }
  private ownsQueue(id: string): boolean {
    const owner = this.queueOwners.get(id);
    return !owner || owner === this.currentNote;
  }
  moveQueued(id: string, key: string, target: string): void {
    const queue = this.queues.get(id);
    if (this.closed || !queue || !this.ownsQueue(id) || !this.threads.some(t => t.id === id)) return;
    const moved = movePending(queue, key, target, this.active.get(id));
    if (!moved) return;
    this.queues.set(id, moved);
    this.saveQueue();
    this.publish();
  }
  private discardQueue(id: string): void {
    for (const item of this.queues.get(id) ?? []) this.cancelQueued(id, item.id);
    this.queues.delete(id);
    this.saveQueue();
  }
  queuedAction(id: string, key: string): QueuedAction {
    const item = this.queues.get(id)?.find(entry => entry.id === key);
    const thread = this.threads.find(entry => entry.id === id);
    if (!item || this.closed || !thread || thread.resolvedAt != null || this.edits.has(id) || !this.ownsQueue(id)) return;
    const active = this.active.get(id);
    if (!active) return item.correction ? undefined : "send";
    return liveAction(active, active.runtime, item);
  }
  editQueued(id: string, key: string, text: string, attachments?: Attachment[]): void {
    const item = !this.closed && this.ownsQueue(id) && this.threads.some(t => t.id === id) ? this.queues.get(id)?.find(entry => entry.id === key) : undefined;
    const dropped = editPending(item, text, this.active.get(id), attachments);
    for (const file of dropped) void this.cleanup(file.path).catch(this.report);
    this.saveQueue();
    this.publish();
  }
  async promoteQueued(id: string, key: string): Promise<void> {
    const action = this.queuedAction(id, key);
    if (!action || action === "busy") return;
    const queue = this.queues.get(id)!;
    const item = queue.find(entry => entry.id === key)!;
    const active = this.active.get(id);
    if (action === "steer" && active) {
      const journal = this.journal;
      return promoteSteer(active, item, () => journal
        ? journal.attempt(item.id, () => this.saveQueue()).then(() => this.steer(id, item.text))
        : this.steer(id, item.text), () => {
        const rest = this.queues.get(id)?.filter(entry => entry !== item);
        if (rest?.length) this.queues.set(id, rest);
        else this.queues.delete(id);
        this.saveQueue();
      }, () => this.publish());
    }
    this.queues.set(id, [item, ...queue.filter(entry => entry !== item)]);
    this.saveQueue();
    if (action === "send") return this.sendQueueHead(id);
    item.correction = true;
    active!.restartKey = key;
    active!.abort.abort();
    this.publish();
  }
  cancelQueued(id: string, key: string): void {
    if (!this.closed && this.active.get(id)?.promoting?.key === key) return;
    const queue = this.queues.get(id);
    const item = queue?.find(entry => entry.id === key);
    if (!item || !queue) return;
    this.queues.set(id, queue.filter(entry => entry !== item));
    if (queue.length === 1) this.queues.delete(id);
    for (const file of item.attachments) void this.cleanup(file.path).catch(this.report);
    this.saveQueue();
    this.publish();
  }
  rememberRuntime(thread: CommentThread, choice: RuntimeChoice): void {
    const note = this.currentNote;
    if (!note || !this.live(note, thread)) return;
    thread.runtimeChoice = { ...choice };
    syncScopeChoice(thread, thread.runtimeChoice);
    void this.saveThread(note).catch(this.report);
  }
  async steer(id: string, text: string): Promise<void> {
    const active = this.active.get(id);
    const thread = active?.note.threads.find(t => t.id === id);
    if (!active?.canSteer || !thread || active.writing || active.abort.signal.aborted)
      throw new Error(tr("当前回复已结束或正在写入，请作为新消息发送。", "The reply is complete or being applied. Send this as a new message."));
    if (active.steering.send) {
      const reply = thread.messages.at(-1)!;
      await active.steering.send(text);
      if (!this.live(active.note, thread)) return;
      const supplement = { ...message("user", text), replyId: reply.id };
      active.steering.latestMessageId = supplement.id;
      thread.messages.splice(thread.messages.indexOf(reply), 0, supplement);
      this.publish();
      await this.saveThread(active.note).catch(this.report);
      return;
    }
    if (active.runtime.agent !== "claude") throw new Error(tr("当前暂无法补充说明，请稍后重试或加入队列。", "Can’t add instructions right now. Try again later or queue the message."));
    const item = { id: uid(), text, attachments: [], runtime: active.runtime, correction: true };
    this.queues.set(id, [item, ...this.queues.get(id) ?? []]);
    this.queueOwners.set(id, active.note);
    this.saveQueue();
    active.abort.abort();
    this.publish();
  }
  canResumeQueue(id: string): boolean {
    const thread = this.threads.find(item => item.id === id);
    return !this.closed && this.queues.has(id) && this.ownsQueue(id) && !!thread && thread.resolvedAt == null && !this.active.has(id) && !this.edits.has(id);
  }
  resumeQueue(id: string): void {
    if (this.canResumeQueue(id)) this.sendQueueHead(id);
  }
  private sendQueueHead(id: string): void {
    void this.next(this.currentNote!, this.threads.find(item => item.id === id)!).catch(this.report);
  }
  private async next(note: NoteState, thread: CommentThread): Promise<void> {
    const owner = this.queueOwners.get(thread.id);
    if (owner && owner !== note) return;
    const queue = this.queues.get(thread.id);
    const item = queue?.shift();
    if (!queue?.length) this.queues.delete(thread.id);
    if (!item) return;
    const durable = this.journal?.holds(item.id) ? this.journal : undefined;
    this.saveQueue();
    const ask = message("user", item.text, item.attachments);
    if (durable) ask.id = item.id;
    thread.messages.push(ask);
    await this.dispatch(note, thread, item.runtime, !!item.correction, false, durable);
  }
  private readonly states = new Map<string, NoteState>();
  private readonly pending = new Map<NoteState, Promise<void>>();
  private closed = false;
  constructor(private readonly store: CommentRepository, private readonly notes: NoteAccess, private readonly execute: DocExecutor,
    private readonly cleanup: (path: string) => Promise<void>, private readonly report: (failure: unknown) => void,
    private readonly releaseDraft?: (key: string) => void, private readonly hasDraftContent?: (key: string) => boolean,
    private readonly onReply?: (path: string, id: string, reply: CommentThread["messages"][number]) => void,
    private readonly onApplied?: (path: string, thread: CommentThread, reply: CommentThread["messages"][number]) => void) { super(); this.writes = notes.gate ?? new NoteGate(); }
  onThreadClosed?: (id: string) => void;
  async isOpen(path: string, id: string) {
    await this.load(path);
    const note = this.states.get(path);
    return !!note && !note.deleted && note.threads.some(t => t.id === id && !t.deleted && t.resolvedAt == null);
  }
  get threads(): CommentThread[] { return this.path ? this.states.get(this.path)?.threads ?? [] : []; }
  // Only the complete Markdown source can establish that a quote disappeared.
  // Keep this reversible so undoing a deletion restores the discussion.
  private source?: string;
  private resolutions = new WeakMap<TextAnchor, ReturnType<typeof resolveAnchor>>();
  private missing = new WeakSet<CommentThread>();
  resolveBody(anchor: TextAnchor, source: string, mapped?: Range) {
    if (source !== this.source) {
      this.source = source;
      this.resolutions = new WeakMap();
    }
    let result = this.resolutions.get(anchor);
    if (!result) {
      // A live editor can track the original occurrence even among repeated
      // quotes. Reuse it only when both contexts and the preferred quote survived.
      const quote = anchor.updatedQuote || anchor.quote;
      if (mapped && quote && mapped.to - mapped.from === quote.length && source.startsWith(quote, mapped.from) &&
          source.endsWith(anchor.prefix, mapped.from) && source.startsWith(anchor.suffix, mapped.to)) {
        result = { status: quote === anchor.quote ? "anchored" : "updatedByAgent", range: mapped };
      } else result = resolveAnchor(anchor, source);
      this.resolutions.set(anchor, result);
    }
    return result;
  }
  isHistorical(thread: CommentThread): boolean {
    return thread.resolvedAt != null;
  }
  isOrphaned(thread: CommentThread): boolean {
    return this.missing.has(thread);
  }
  updateSource(source: string): void {
    let changed = false;
    for (const thread of this.threads) {
      const { id, anchor } = thread;
      const missing = anchor.target !== "document" && anchor.target !== "title" &&
        !this.active.has(id) && !this.queues.has(id) && !this.edits.has(id) &&
        this.resolveBody(anchor, source).status === "orphaned" && !hasCommentConflict(thread);
      if (missing === this.missing.has(thread)) continue;
      if (missing) this.missing.add(thread);
      else this.missing.delete(thread);
      changed = true;
    }
    if (changed) this.publish();
  }
  get ready(): boolean { return !!this.path && this.states.get(this.path)?.loaded === true; }
  async open(path?: string): Promise<void> {
    if (this.path !== path) { this.selected = undefined; this.path = path; this.publish(); }
    if (path) await this.load(path);
    this.publish();
  }
  private anchorTimers = new Map<NoteState, ReturnType<typeof setTimeout>>();
  anchorsChanged(): void {
    const note = this.currentNote;
    if (!note) return;
    clearTimeout(this.anchorTimers.get(note));
    this.anchorTimers.set(note, setTimeout(() => {
      this.anchorTimers.delete(note);
      void this.saveThread(note).catch(this.report);
    }, 500));
  }
  // Threads are mutable. Memoized cards need a new revision on model updates, not scroll.
  viewRevision = 0;
  protected override publish(): void {
    this.viewRevision++;
    super.publish();
  }
  contentRevision = 0;
  get railOverride() { return this.currentNote?.railOverride; }
  contentsEdited(): void {
    const note = this.currentNote;
    if (!note?.threads.length && !note?.draft && !note?.savedDrafts?.length) return;
    this.contentRevision++;
    this.publish();
  }
  select(id?: string): void {
    this.selected = id;
    this.publish();
  }
  closeDraft(): void {
    const note = this.currentNote;
    if (note?.draft) {
      this.releaseDraft?.(note.draft.key);
      note.draft = undefined;
      this.publish();
    }
  }
  discardParked(key: string): void {
    const note = this.currentNote;
    if (!note?.savedDrafts?.length) return;
    const index = note.savedDrafts.findIndex(item => item.key === key);
    if (index < 0) return;
    const [removed] = note.savedDrafts.splice(index, 1);
    if (removed) this.releaseDraft?.(removed.key);
    this.publish();
  }
  dismissDraft(): void {
    const note = this.currentNote;
    const draft = note?.draft;
    if (!note || !draft) return;
    if (this.hasDraftContent?.(draft.key) === false) this.releaseDraft?.(draft.key);
    else if (!note.savedDrafts?.some(item => item.key === draft.key)) (note.savedDrafts ??= []).push(draft);
    note.draft = undefined;
    this.publish();
  }
  restoreParked(key: string): void {
    const note = this.currentNote;
    if (!note) return;
    if (note.draft?.key === key) { note.railOverride = true; this.selected = undefined; this.publish(); return; }
    const saved = note.savedDrafts ?? [];
    const index = saved.findIndex(item => item.key === key);
    if (index < 0) return;
    const [restored] = saved.splice(index, 1);
    if (note.draft) {
      if (this.hasDraftContent?.(note.draft.key) === false) this.releaseDraft?.(note.draft.key);
      else saved.push(note.draft);
    }
    note.savedDrafts = saved;
    note.draft = restored;
    note.railOverride = true;
    note.historyOpen = false;
    this.selected = undefined;
    this.publish();
  }
  private get currentNote(): NoteState | undefined { return this.path ? this.states.get(this.path) : undefined; }
  private get hasOpenComments(): boolean {
    return !!(this.draft || this.parkedDrafts.length || this.threads.some(thread => !this.isHistorical(thread)));
  }
  railExpanded(wide: boolean): boolean {
    if (this.hasOpenComments) return this.currentNote?.railOverride ?? wide;
    // History-only notes open the same rail, but only on request.
    return !!this.currentNote?.historyOpen && this.threads.length > 0;
  }
  setRailExpanded(expanded: boolean): void {
    const note = this.currentNote;
    if (!note) return;
    const historyOpen = expanded && !this.hasOpenComments;
    if (note.railOverride === expanded && !!note.historyOpen === historyOpen) return;
    note.railOverride = expanded;
    note.historyOpen = historyOpen;
    this.publish();
  }
  selectInRail(id: string): void {
    if (this.currentNote) { this.currentNote.railOverride = true; this.currentNote.historyOpen = false; }
    this.railReveal++;
    this.select(id);
  }
  /** Re-scroll the rail without changing selection (draft jump / same-card re-click). */
  nudgeRailReveal(): void {
    this.railReveal++;
    this.publish();
  }
  startDraft(anchor: TextAnchor): void {
    const note = this.currentNote;
    if (!note) return;
    note.railOverride = true;
    note.historyOpen = false;
    this.railReveal++;
    this.selected = undefined;
    const matches = (draft: SelectionDraft) => draft.anchor.target === anchor.target &&
      draft.anchor.offsetHint === anchor.offsetHint && draft.anchor.quote === anchor.quote;
    if (!note.draft || !matches(note.draft)) {
      if (note.draft) {
        if (this.hasDraftContent?.(note.draft.key) !== false) (note.savedDrafts ??= []).push(note.draft);
        else this.releaseDraft?.(note.draft.key);
      }
      const index = note.savedDrafts?.findIndex(matches) ?? -1;
      note.draft = index >= 0 ? note.savedDrafts!.splice(index, 1)[0] : { anchor, key: uid() };
    }
    this.publish();
  }
  stop(id: string): void {
    const first = this.queues.get(id)?.[0];
    if (first?.correction && first.id === this.active.get(id)?.restartKey) delete first.correction;
    else if (first?.correction) this.cancelQueued(id, first.id);
    this.active.get(id)?.abort.abort();
  }
  dispose(): void {
    if (this.journal) {
      this.saveQueue();
      this.journal.seal();
      this.queues.clear();
    }
    this.closed = true;
    for (const id of this.queues.keys()) this.discardQueue(id);
    for (const entry of this.active.values()) entry.abort.abort();
    for (const [note, timer] of this.anchorTimers) {
      clearTimeout(timer);
      void this.saveThread(note).catch(this.report);
    }
    this.anchorTimers.clear();
  }
  async send(
    text: string,
    attachments: Attachment[],
    id?: string,
    runtime?: RuntimeChoice,
    queue = false,
    options?: { oneShot?: boolean; selector?: RuntimeChoice; choices?: RuntimeDefaults }
  ): Promise<void> {
    const path = this.path;
    if (!path || this.closed || (!text.trim() && !attachments.length)) return;
    const draft = this.draft;
    const note = this.states.get(path);
    if (!note?.loaded || note.deleted) throw new Error(tr("评论仍在加载，请稍后发送。", "Comments are still loading. Try again shortly."));
    if (id && this.edits.has(id)) throw new Error(tr("正在应用正文修改，请稍后再试。", "Applying edits. Try again shortly."));
    let thread = id ? note.threads.find(item => item.id === id) : undefined;
    if (thread?.resolvedAt != null) throw new Error(tr("请先重新打开这条评论。", "Reopen the comment first."));
    if (thread && this.active.has(thread.id)) {
      if (!queue || !runtime) throw new Error(tr("Agent 正在处理回复或仍有待发送消息，请稍后再试。", "The agent is busy or messages are queued. Try again shortly."));
      this.queues.set(thread.id, [...this.queues.get(thread.id) ?? [], {
        id: uid(), text, attachments, runtime: { ...runtime }
      }]);
      this.queueOwners.set(thread.id, note);
      this.saveQueue();
      thread.personal = false;
      this.rememberRuntime(thread, options?.selector ?? runtime);
      this.publish();
      return;
    }
    if (!thread) {
      if (!draft || id) throw new Error(tr("评论草稿已关闭，请重新选择文本。", "The comment draft was closed. Select the text again."));
      thread = { id: uid(), anchor: draft.anchor, messages: [], runtimeChoices: options?.choices };
      note.threads.push(thread);
      this.selected = thread.id;
      this.closeDraft();
    }
    const entry = message("user", text, attachments);
    thread.messages.push(entry);
    if (!runtime) {
      entry.personal = true;
      thread.personal = true;
      this.publish();
      await this.saveThread(note).catch(this.report);
      return;
    }
    thread.runtimeChoice = { ...(options?.selector ?? runtime) };
    syncScopeChoice(thread, thread.runtimeChoice);
    thread.personal = false;
    const work = this.dispatch(note, thread, { ...runtime }, false, this.queues.has(thread.id));
    if (queue) void work.catch(this.report);
    else await work;
  }
  private async dispatch(
    note: NoteState,
    thread: CommentThread,
    runtime: RuntimeChoice,
    correction = false,
    keepPaused = false,
    durable?: QueueJournal
  ): Promise<void> {
    const canSteer = supportsSteer(runtime.agent, resumableNativeSession(thread, runtime.agent));
    // Another agent can append a comment while the initial save is pending.
    const user = thread.messages.at(-1)!;
    let last: Message | undefined;
    const active: ActiveComment = { note, runtime, canSteer, abort: new AbortController(), steering: {}, writing: false };
    this.active.set(thread.id, active);
    this.publish();
    try {
      await this.saveThread(note).catch(this.report);
      if (durable) await durable.flush();
      if (this.live(note, thread)) last = await this.run(note, thread, active, runtime, correction, user);
    } finally {
      this.active.delete(thread.id);
      this.publish();
    }
    const head = this.queues.get(thread.id)?.[0];
    const failed = this.queues.get(thread.id)?.some(item => active.failedKeys?.has(item.id));
    // A successful one-off reply must not implicitly resume a queue paused by an older conflict.
    const advance = !keepPaused && !failed && !active.abort.signal.aborted && last?.status === "done";
    if (head && this.live(note, thread) && (head.correction || advance)) {
      await this.next(note, thread);
    }
  }
  async rename(oldPath: string, newPath: string): Promise<void> {
    const rename = (path: string) => path === oldPath || path.startsWith(oldPath + "/") ? newPath + path.slice(oldPath.length) : path;
    const saving = this.store.rename(oldPath, newPath);
    for (const row of this.journal?.deferred ?? []) if (typeof row.path === "string") row.path = rename(row.path);
    for (const [path, state] of this.states) {
      const next = rename(path);
      if (next === path) continue;
      this.states.delete(path);
      state.path = next;
      this.states.set(next, state);
    }
    if (this.path) this.path = rename(this.path);
    this.saveQueue();
    this.publish();
    await saving;
  }
  async delete(path: string): Promise<void> {
    const matches = (file: string) => file === path || file.startsWith(path + "/");
    const removed: string[] = [];
    if (this.journal?.deferred.length) {
      removed.push(...this.journal.forgetDeferred(row => typeof row.path === "string" && matches(row.path)));
      this.saveQueue();
    }
    for (const [file, state] of this.states) {
      if (matches(file)) {
        state.deleted = true;
        this.states.delete(file);
        for (const thread of state.threads) {
          this.discardQueue(thread.id);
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
    this.discardQueue(id);
    this.stop(id);
    this.onThreadClosed?.(id);
    note.threads = note.threads.filter(item => item !== thread);
    if (this.selected === id) this.selected = undefined;
    if (note.resolveUndo?.id === id) note.resolveUndo = undefined;
    if (note.rebindId === id) note.rebindId = undefined;
    this.publish();
    await this.saveThread(note);
    const files = new Set(thread.messages.flatMap(item => item.attachments?.map(file => file.path) ?? []));
    await Promise.all([...files].map(path => this.cleanup(path)));
  }
  async setResolved(id: string, resolved: boolean, deleted = false): Promise<void> {
    const note = this.path ? this.states.get(this.path) : undefined;
    const thread = note?.threads.find(item => item.id === id);
    if (!note || !thread || !this.live(note, thread)) return;
    if (this.active.has(id) || this.edits.has(id) || this.queues.has(id)) throw new Error(tr("这条评论还有操作在进行，请稍后再试。", "This comment is busy. Try again shortly."));
    thread.resolvedAt = resolved ? Date.now() : undefined;
    if (resolved) this.onThreadClosed?.(id);
    thread.deleted = resolved && deleted || undefined;
    if (resolved && note.rebindId === id) note.rebindId = undefined;
    if (resolved) note.resolveUndo = { id, quote: anchorHeading(thread.anchor) };
    else if (note.resolveUndo?.id === id) note.resolveUndo = undefined;
    if (!resolved) this.selectInRail(id);
    else {
      if (this.selected === id) this.selected = undefined;
      this.publish();
    }
    await this.saveThread(note);
  }
  async undoResolve(): Promise<void> {
    const id = this.currentNote?.resolveUndo?.id;
    if (id) await this.setResolved(id, false);
  }
  armRebind(id: string): void {
    const note = this.currentNote;
    const thread = note?.threads.find(item => item.id === id && item.resolvedAt == null);
    if (!note || !thread || !this.live(note, thread)) return;
    if (this.active.has(id) || this.edits.has(id)) throw new Error(tr("这条评论还有操作在进行，请稍后再试。", "This comment is busy. Try again shortly."));
    note.rebindId = id;
    this.selectInRail(id);
  }
  cancelRebind(): void {
    const note = this.currentNote;
    if (!note?.rebindId) return;
    note.rebindId = undefined;
    this.publish();
  }
  async rebind(id: string, anchor: TextAnchor): Promise<void> {
    const note = this.currentNote;
    const thread = note?.threads.find(item => item.id === id);
    if (!note || !thread || thread.resolvedAt != null || !this.live(note, thread)) return;
    if (this.active.has(id) || this.edits.has(id)) throw new Error(tr("这条评论还有操作在进行，请稍后再试。", "This comment is busy. Try again shortly."));
    thread.anchor = anchor;
    this.missing.delete(thread);
    if (note.rebindId === id) note.rebindId = undefined;
    this.selectInRail(id);
    await this.saveThread(note);
  }
  private threadMessage(id: string, messageId: string) {
    const note = this.path ? this.states.get(this.path) : undefined;
    const thread = note?.threads.find(item => item.id === id);
    const entry = thread?.messages.find(item => item.id === messageId);
    return { note, thread, entry };
  }
  async editMessage(id: string, messageId: string, text: string): Promise<void> {
    const { note, thread, entry } = this.threadMessage(id, messageId);
    if (!note || !thread || !entry || !this.live(note, thread)) return;
    if (entry.role !== "user") throw new Error(tr("只能编辑自己的评论。", "You can only edit your own comments."));
    if (thread.resolvedAt != null) throw new Error(tr("请先重新打开这条评论。", "Reopen the comment first."));
    if (this.active.has(id) || this.edits.has(id)) throw new Error(tr("这条评论还有操作在进行，请稍后再试。", "This comment is busy. Try again shortly."));
    const next = text.trim();
    if (!next && !entry.attachments?.length) throw new Error(tr("评论不能为空。", "Comments cannot be empty."));
    if (next === entry.text) return;
    changeHistory(thread, thread.messages.indexOf(entry), false);
    entry.text = next;
    entry.editedAt = Date.now();
    this.publish();
    await this.saveThread(note);
  }
  async removeMessage(id: string, messageId: string): Promise<void> {
    const { note, thread, entry } = this.threadMessage(id, messageId);
    if (!note || !thread || !entry || !this.live(note, thread)) return;
    if (entry.editRecord) throw new Error(tr("此回复关联了 Agent 的修改记录，无法单独删除。", "This reply is linked to an agent edit and cannot be deleted separately."));
    if (this.active.has(id) || this.edits.has(id)) throw new Error(tr("这条评论还有操作在进行，请稍后再试。", "This comment is busy. Try again shortly."));
    if (thread.messages.length === 1) return this.setResolved(id, true, true);
    const files = entry.attachments?.map(file => file.path) ?? [];
    const removedIndex = thread.messages.indexOf(entry);
    changeHistory(thread, removedIndex, true);
    if (entry.role === "assistant" && thread.messages[removedIndex - 1]?.role === "user") {
      for (let i = firstAsk(thread.messages, removedIndex); i < removedIndex; i++) {
        const ask = thread.messages[i]!;
        if (!ask.personal) ask.replyId ??= entry.id;
      }
    }
    // In legacy threads deleting the ask must not pair its reply with an
    // earlier unmarked personal note. Keep real steering follow-ups intact.
    const previous = thread.messages[removedIndex - 1];
    if (entry.role === "user" && previous?.role === "user" && !previous.personal && !previous.replyId) {
      let reply = removedIndex + 1;
      while (thread.messages[reply]?.role === "user") reply++;
      if (thread.messages[reply] && (entry.personal || firstAsk(thread.messages, reply) === removedIndex)) previous.personal = true;
    }
    thread.messages.splice(removedIndex, 1);
    this.publish();
    await this.saveThread(note);
    await Promise.all(files.map(path => this.cleanup(path)));
  }
  async toggleReaction(id: string, messageId: string, emoji: string): Promise<void> {
    const { note, thread, entry } = this.threadMessage(id, messageId);
    if (!note || !thread || !entry || !emoji || !this.live(note, thread)) return;
    const reactions: Reaction[] = entry.reactions ?? [];
    const existing = reactions.find(item => item.emoji === emoji);
    entry.reactions = existing ? reactions.filter(item => item !== existing) : [...reactions, { emoji, at: Date.now() }];
    if (!entry.reactions.length) delete entry.reactions;
    this.publish();
    await this.saveThread(note);
  }
  async resolveEdit(id: string, messageId: string, action: "retry" | "overwrite" | "keep" | "undo", reviewedText?: string): Promise<void> {
    const note = this.path ? this.states.get(this.path) : undefined;
    const thread = note?.threads.find(item => item.id === id);
    const reply = thread?.messages.find(item => item.id === messageId);
    const edit = reply?.editRecord;
    if (!note || !thread || !reply || !edit || !this.live(note, thread)) return;
    if (action === "undo" ? !canUndoEdit(edit) : edit.status !== "conflict") return;
    if (this.active.has(id) || this.edits.has(id)) throw new Error(tr("这条评论还有操作在进行，请稍后再试。", "This comment is busy. Try again shortly."));
    this.edits.add(id);
    try {
      if (action === "keep") edit.status = "kept";
      else if (action === "undo") {
        await this.writes.run(note.path, () => this.undo(note, thread, edit));
      } else {
        if (edit.proposed == null) return;
        const next = await this.writes.run(note.path, () => this.apply(note, thread, edit.base, edit.proposed!, edit.title,
          undefined, action === "overwrite" ? reviewedText : undefined, action === "overwrite"));
        if (!next) return;
        if (next.status === "conflict") throw new Error(tr("正文仍存在冲突，未覆盖当前内容。", "The conflict remains. Your text was kept."));
        reply.editRecord = next;
        if (canUndoEdit(next)) this.onApplied?.(note.path, thread, reply);
      }
      await this.saveThread(note);
    } finally {
      this.edits.delete(id);
      this.publish();
    }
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
    const stopped = () => new DOMException(tr("已停止或笔记已移动", "Stopped or note moved"), "AbortError");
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
          throw new Error(errorText(failure) + tr(` 标题仍为「${title.after}」，无法自动回退。`, ` Could not revert the title from “${title.after}”. `) + errorText(rollback));
        }
      }
      throw failure;
    }
  }
  private async undo(note: NoteState, thread: CommentThread, edit: CommentEditRecord): Promise<void> {
    const before = edit.beforeApply ?? edit.base, applied = edit.appliedText;
    const body = applied != null && before !== applied ? (current: string) => {
      const inverse = threeWayMerge(applied, current, before);
      if (inverse.kind === "conflict") throw new Error(tr("这段正文此后已被修改，未撤销。", "This passage has changed since the edit. Nothing was undone."));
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
    const conflict = new Error(tr("正文有冲突。", "Conflicting edits in this note."));
    const body = base === proposed ? undefined : (current: string) => {
      if (overwrite && reviewedText !== current) throw new Error(tr("正文在查看之后有更新，请确认最新内容后再试。", "The note changed since your review. Check the latest version and try again."));
      if (overwrite) {
        // Only take AI on conflict hunks; keep non-overlapping human edits (never whole-doc replace).
        const resolved = resolvePrefer(base, current, proposed, "theirs");
        decision = { current, next: resolved.text, merged: resolved.autoMerged };
        return resolved.text;
      }
      const result = threeWayMerge(base, current, proposed);
      if (result.kind === "conflict") throw conflict;
      decision = { current, next: result.text, merged: result.autoMerged };
      return result.text;
    };
    try { await this.writeEdit(note, () => this.live(note, thread) && !signal?.aborted, body, title); }
    catch (failure) {
      if (failure === conflict) return record(base, proposed, "conflict", decision?.current ?? base, proposed, title);
      throw failure;
    }
    if (!this.live(note, thread)) return;
    if (!decision && !title) return record(base, proposed, "conflict", base, proposed, title);
    const { current, next, merged } = decision ?? { current: base, next: base, merged: false };
    if (decision && next !== current) {
      const matched = this.notes.confirmPersisted
        ? await this.notes.confirmPersisted(note.path, next)
        : (await this.notes.read(note.path)) === next;
      if (!matched) {
        const disk = await this.notes.read(note.path).catch(() => current);
        return record(base, proposed, "conflict", disk, proposed, title);
      }
    }
    const anchorBefore = thread.anchor;
    if (anchorBefore.target === "title") {
      if (title) thread.anchor = anchorAfterAgentEdit(anchorBefore, title.before, title.after);
    } else thread.anchor = anchorAfterAgentEdit(anchorBefore, current, next);
    return { ...record(base, proposed, "applied", current, next, title), proposed: undefined, beforeApply: current === base ? undefined : current, appliedText: next, autoMerged: merged, anchorBefore };
  }
  read(path: string): Promise<string> { return this.notes.read(path); }
  /** Tool-written comments never start another agent turn. */
  async leaveAgentComment(path: string, agent: AgentKind, action: CommentAction, currentThreadId?: string,
    valid: () => boolean = () => true, background = false) {
    if (!valid()) throw new Error("The note moved or the turn ended.");
    if (this.closed) throw new Error("The plugin is closed.");
    const text = typeof action.text === "string" ? action.text.trim() : "";
    if (!text) throw new Error("Comments cannot be empty.");
    if (text.length > 4000) throw new Error("The comment is too long.");
    const extra = Object.keys(action).filter(key => !["text", "from", "to", "quote", "threadId"].includes(key));
    if (extra.length) throw new Error("Invalid comment arguments.");
    await this.load(path);
    if (this.closed || !valid()) throw new Error("The note moved or the turn ended.");
    const note = this.states.get(path);
    if (!note || note.deleted) throw new Error("Comments for this note were not found.");
    const targeting = action.from != null || action.to != null || action.quote != null;
    const threadId = action.threadId ?? (!targeting ? currentThreadId : undefined);
    if (action.threadId && targeting) throw new Error("Omit the passage when replying to an existing thread.");
    if (threadId) {
      if (typeof threadId !== "string" || !threadId) throw new Error("Invalid thread ID.");
      const thread = note.threads.find(item => item.id === threadId);
      if (!thread || thread.deleted) throw new Error("Comment not found.");
      if (thread.resolvedAt != null) throw new Error("Reopen the comment first.");
      const reply = { ...message("assistant", text), agent, status: "done" as const, background: background ? true as const : undefined };
      const last = thread.messages.at(-1);
      if (last?.role === "assistant" && !last.status) {
        thread.messages.splice(thread.messages.length - 1, 0, background ? { ...reply, backgroundDuring: last.id } : reply);
      }
      else thread.messages.push(reply);
      thread.personal = false;
      thread.runtimeAgent ??= agent;
      if (this.path === path) this.publish();
      await this.saveThread(note);
      return { note: path, threadId: thread.id, messageId: reply.id };
    }
    const body = await this.notes.read(path);
    if (this.closed || note.deleted || note.path !== path || !valid()) throw new Error("The note moved or the turn ended.");
    const range = locateCommentRange(body, action);
    const anchor = makeAnchor(body, range);
    if (!anchor) throw new Error("Could not locate the quoted passage.");
    const reply = { ...message("assistant", text), agent, status: "done" as const };
    const thread: CommentThread = {
      id: uid(), anchor, messages: [reply], runtimeAgent: agent, personal: false
    };
    note.threads.push(thread);
    if (this.path === path) this.publish();
    await this.saveThread(note);
    return { note: path, threadId: thread.id, messageId: reply.id };
  }
  private async run(note: NoteState, thread: CommentThread, active: ActiveComment, runtime: RuntimeChoice, correction: boolean, user: Message): Promise<Message> {
    const { abort, steering } = active;
    const reply = message("assistant", "");
    reply.agent = runtime.agent;
    user.replyId = reply.id;
    thread.messages.push(reply);
    this.publish();
    try {
      const [path, base, beforeTitle] = await this.writes.run(note.path, () => {
        const path = note.path;
        return Promise.all([path, this.notes.read(path), this.notes.readTitle(path)]);
      });
      if (!this.live(note, thread) || abort.signal.aborted) throw new DOMException(tr("已停止", "Stopped"), "AbortError");
      let draft: CommentEditRecord | undefined;
      for (let i = thread.messages.length - 2; i >= 0; i--) {
        const edit = thread.messages[i]?.editRecord;
        if (edit?.status === "conflict") { draft = edit; break; }
      }
      // History excludes the current ask/reply pair, not an intervening agent comment.
      const context = thread.messages.at(-2) === user ? thread : {
        ...thread, messages: [...thread.messages.filter(item => item !== user && item !== reply && item.backgroundDuring !== reply.id), user, reply]
      };
      const waiting = liveWaiting(reply, () => this.publish());
      const result = await this.execute({
        note: { path, title: beforeTitle }, base,
        draft: draft && { body: draft.proposed ?? draft.base, title: draft.title?.after },
        thread: { id: thread.id, anchor: structuredClone(thread.anchor), messages: thread.messages.slice(0, -1).map(item => ({
          id: item.id, role: item.role, text: item.text, at: item.at, agent: item.agent, status: item.status, editRecord: item.editRecord, attachments: item.attachments,
          personal: item.personal, reactions: item.reactions
        })) },
        request: {
          onWaiting: waiting.update,
          steering,
          prompt: user.text,
          followSource: () => active.steering.latestMessageId ?? user.id,
          ...conversationContext(context, runtime.agent, true),
          sessionId: resumableNativeSession(thread, runtime.agent),
          signal: abort.signal, runtime,
          images: user.attachments?.map(item => item.path) ?? []
        },
        onLive: update => { if (this.live(note, thread)) { Object.assign(reply, update); this.publish(); } }
      }).finally(() => { waiting.close(); return finishSteering(active); });
      // Even if the rail selection moved away, keep writeback — staged edits must not vanish with the UI.
      active.writing = true;
      const status = abort.signal.aborted || result.status === "stopped" ? "stopped"
        : incompleteAgentResult(result.status, result.error) ? "error" : "done";
      applyNativeSession(thread, runtime.agent, { ...result, status }, thread.messages.length);
      Object.assign(reply, { text: result.text, status, segments: result.segments, error: result.error, durationMs: Date.now() - reply.at });
      const nextTitle = result.proposedTitle == null ? undefined : proposedTitle(result.proposedTitle, beforeTitle);
      const title = nextTitle == null ? undefined : { before: beforeTitle, after: nextTitle };
      const proposed = result.proposed ?? base;
      if (this.live(note, thread) && (proposed !== base || title)) {
        if (status === "done") {
          try { reply.editRecord = await this.writes.run(note.path, () => this.apply(note, thread, base, proposed, title, abort.signal)); }
          catch (error) {
            if (abort.signal.aborted) reply.status = "stopped";
            reply.error = errorText(error);
          }
        }
        reply.editRecord ??= record(base, proposed, "conflict", base, proposed, title);
        if (canUndoEdit(reply.editRecord)) {
          // A reply may have edited something else. Retire only a draft actually included in the write.
          if (draft && (!draft.title || draft.title.after === title?.after)) {
            const after = reply.editRecord.appliedText ?? base;
            if (draftAddressed(draft.base, draft.proposed ?? draft.base, reply.editRecord.beforeApply ?? base, after)) draft.status = "kept";
          }
          this.onApplied?.(note.path, thread, reply);
        }
      }
    } catch (failure) {
      reply.status = abort.signal.aborted ? "stopped" : "error";
      if (reply.status === "error") reply.error = errorText(failure);
    }
    if (this.live(note, thread)) {
      await this.saveThread(note);
      if (this.live(note, thread) && (reply.status !== "stopped" || reply.editRecord)) this.onReply?.(note.path, thread.id, reply);
    }
    return reply;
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
