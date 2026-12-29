import { tr } from "../i18n";
import { insertionAnchor, makeAnchor, resolveAnchor } from "./anchorEngine";
import { blockText, currentBlock, mapBlock, writtenRanges } from "./inlineBlock";
import type { DocExecutor, NoteAccess } from "./comments";
import { lineDiff } from "./lineDiff";
import { editPending, finishSteering, liveAction, liveWaiting, movePending, promoteSteer, type QueuedAction, type QueueTurn } from "./queuedTurn";
import { restorable, savedAnchor, savedAttachments, savedQueued, savedRange, savedRows, savedRuntime, snapshotQueued, type QueueJournal, type SavedInlineQueue } from "./queueStore";
import { Observable } from "./observable";
import { rangesOverlap, type TextChange } from "./positionMap";
import { PresenceBoard } from "./presence";
import { NoteGate } from "./noteGate";
import { conflictRegions, resolvePrefer, threeWayMerge } from "./threeWayMerge";
import { errorText, incompleteAgentResult, message, uid, type Attachment, type CommentEditRecord, type LiveChatSegment, type Message, type Range, type TextAnchor } from "./types";
import { AGENT_DISPLAY, AGENT_ORDER, isAgentKind, mentionedAgent, mentionedAnyAgent, syncScopeChoice, type AgentKind, type RuntimeChoice, type RuntimeScope } from "../runtime/runtimeSelection";
import { choiceEquals, supportsSteer } from "../runtime/chatRuntimeBind";
import { applyNativeSession, conversationContext, resumableNativeSession } from "./nativeSession";

function composeRange(at: number | Range): Range {
  const from = Math.max(0, typeof at === "number" ? at : at.from);
  return { from, to: typeof at === "number" ? from : Math.max(from, at.to) };
}

type EditorText = { sliceString(from: number, to: number): string };

function inlineAnchor(source: string | EditorText, range: Range): TextAnchor {
  // CM6 maps on every transaction. Read only the selection and enough UTF-16
  // units for both 64-code-point contexts instead of copying the whole note.
  const start = typeof source === "string" ? 0 : Math.max(0, range.from - 128);
  const text = typeof source === "string" ? source : source.sliceString(start, range.to + 128);
  const from = range.from - start;
  const anchor = makeAnchor(text, { from, to: range.to - start }) ?? insertionAnchor(text, from);
  anchor.offsetHint += start;
  return anchor;
}

function afterWrite(session: InlineSession, before: string, after: string, focus: Range): Range[] {
  const { range, changed } = writtenRanges(before, after, focus);
  session.range = range;
  session.anchor = inlineAnchor(after, range);
  return changed;
}

export type InlinePhase = "compose" | "running" | "writing" | "done" | "conflict" | "stopped" | "error";

export type InlineFollowUp = {
  attachments?: Attachment[];
  id: string;
  text: string;
  runtime: RuntimeChoice;
  correction?: boolean;
};

export type InlineSession = RuntimeScope & {
  runningRuntime?: RuntimeChoice;
  id: string;
  notePath: string;
  /** Exact selection or caret in the note. The widget and presence mark only use its start. */
  range: Range;
  anchor?: TextAnchor;
  /** True when the insertion point was deleted; avoid rewriting at doc start. */
  approximate: boolean;
  phase: InlinePhase;
  prompt: string;
  /** Unsent follow-up, independent of the submitted prompt and the writeback draft. */
  inputDraft?: string;
  /** The input can be virtualized, so the session owns its temporary images. */
  media?: { hasInput(): boolean; take(files: Attachment[]): void; release(files?: Attachment[]): void; dispose(): void };
  /** Last submitted prompt while the user is composing a continuation. */
  previousPrompt?: string;
  /** Survives CM6 unmounting an offscreen editor while a queue item is being edited. */
  editingDraft?: { id: string; text: string };
  runtime: RuntimeChoice;
  startedAt: number;
  /** Reset on every actual send/dispatch — used for live elapsed, not compose time. */
  turnStartedAt?: number;
  liveText: string;
  segments?: LiveChatSegment[];
  retrying?: boolean;
  error?: string;
  editRecord?: CommentEditRecord;
  /** Expandable agent transcript kept for this session (not a permanent comment). */
  messages: Message[];
  expanded: boolean;
  /** Soft conflict draft: keep user text + proposed for recovery. */
  draft?: { base: string; current: string; proposed: string; block: Range; readOnly?: boolean; reviewedAt?: number };
  /** Hide the teal chrome while keeping the session for hover undo / resume. */
  quiet?: boolean;
  runtimeSession?: string;
  runtimeAgent?: AgentKind;
  runtimeSessions?: Partial<Record<AgentKind, { id: string; count: number; protocol?: number }>>;
  sessionProtocol?: number;
};

export type InlineAppliedNotice = {
  sessionId: string;
  notePath: string;
  edit: CommentEditRecord;
  range: Range;
  /** Ranges of the agent write in the post-apply document. */
  changed: Range[];
};

/** Durable recovery payload for conflict / interrupted writeback (task-boundary I/O only). */
export type InlineDraftStore = {
  save: (id: string, draft: {
    notePath: string; base: string; current: string; proposed: string; prompt: string; range: Range; at: number; wholeNote?: boolean;
    agent?: AgentKind; runtime?: RuntimeChoice; replyText?: string;
  }) => Promise<void>;
  remove: (id: string) => Promise<void>;
};

type ActiveRun = QueueTurn & {
  session: InlineSession;
  writing: boolean;
  forgotten?: boolean;
  directInput?: { text: string; edited: boolean };
};

function editRecord(
  base: string, proposed: string, status: CommentEditRecord["status"],
  before = base, after = proposed
): CommentEditRecord {
  const diffLines = before === after ? [] : lineDiff(before, after);
  return {
    base,
    proposed: status === "applied" ? undefined : proposed,
    status,
    autoMerged: false,
    reverted: false,
    addedLines: diffLines.reduce((n, item) => n + (item.kind === "add" ? item.lines.length : 0), 0),
    removedLines: diffLines.reduce((n, item) => n + (item.kind === "remove" ? item.lines.length : 0), 0),
    diffLines: diffLines.map(item => item.kind === "equal" && item.lines.length > 5
      ? { ...item, lines: [...item.lines.slice(0, 2), "…\n", ...item.lines.slice(-2)] } : item),
    beforeApply: before === base ? undefined : before,
    appliedText: status === "applied" ? after : undefined
  };
}

export class InlineAgent extends Observable {
  onFinished?: (session: InlineSession) => void;
  get busy() { return this.active.size > 0; }
  readonly sessions = new Map<string, InlineSession>();
  readonly queues = new Map<string, InlineFollowUp[]>();
  private readonly active = new Map<string, ActiveRun>();
  private readonly writes: NoteGate;
  private closed = false;
  private readonly dropTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly notes: NoteAccess,
    private readonly execute: DocExecutor,
    private readonly presence: PresenceBoard,
    private readonly report: (error: unknown) => void,
    private readonly runtimeOf: () => RuntimeChoice,
    private readonly onApplied?: (notice: InlineAppliedNotice) => void,
    private readonly agents: () => AgentKind[] = () => AGENT_ORDER,
    private readonly choiceFor: (agent: import("../runtime/runtimeSelection").AgentKind) => RuntimeChoice = agent => ({ agent, model: "", thinking: "" }),
    private readonly drafts?: InlineDraftStore
  ) { super(); this.writes = notes.gate ?? new NoteGate(); }

  private journal?: QueueJournal;
  private cleanupMedia?: (path: string) => Promise<void>;

  async persistQueue(journal: QueueJournal, cleanup: (path: string) => Promise<void>): Promise<void> {
    if (this.journal || this.closed) return;
    const rows = await journal.load();
    const release = (path: string) => { void cleanup(path).catch(this.report); };
    const merged: Record<string, unknown>[] = [];
    for (const row of rows) {
      const same = merged.find(entry => entry.id === row.id && entry.notePath === row.notePath);
      if (same) same.items = [...savedRows(same.items), ...savedRows(row.items)];
      else merged.push({ ...row });
    }
    for (const row of merged) {
      const items = savedRows(row.items).flatMap(value => savedQueued(value) ?? [])
        .map(item => item.runtime ? item : { ...item, uncertain: true as const });
      const messages = savedRows(row.messages).flatMap((entry): Message[] => {
        if (typeof entry.id !== "string" || typeof entry.text !== "string" || (entry.role !== "user" && entry.role !== "assistant")) return [];
        const attachments = savedAttachments(entry.attachments);
        return [{
          id: entry.id, role: entry.role, text: entry.text, at: typeof entry.at === "number" ? entry.at : Date.now(),
          ...(attachments.length ? { attachments } : {}),
          ...(typeof entry.replyId === "string" ? { replyId: entry.replyId } : {}),
          ...(isAgentKind(entry.agent) ? { agent: entry.agent } : {}),
          ...(entry.role === "assistant" ? { status: entry.status === "done" || entry.status === "error" ? entry.status : "stopped" as const } : {}),
          ...(typeof entry.durationMs === "number" ? { durationMs: entry.durationMs } : {})
        }];
      });
      const { id, notePath } = row;
      const range = savedRange(row.range), runtime = savedRuntime(row.runtime);
      const drop = () => {
        for (const entry of [...items, ...messages]) for (const file of entry.attachments ?? []) release(file.path);
      };
      if (typeof id !== "string" || !id || typeof notePath !== "string" || !notePath || !range || !runtime) { drop(); continue; }
      const existing = this.sessions.get(id);
      if (this.queues.has(id) || (existing && (existing.notePath !== notePath || !existing.draft))) continue;
      let source: string;
      try { source = await this.notes.read(notePath); }
      catch (error) {
        if (this.closed) return;
        let missing = (error as { code?: unknown } | null)?.code === "ENOENT";
        if (this.notes.exists) {
          try { missing = !(await this.notes.exists(notePath)); }
          catch { missing = false; }
        }
        if (this.closed) return;
        if (missing) drop();
        else journal.defer(row, error);
        continue;
      }
      if (this.closed) return;
      const pending = restorable(items, messages, release)
        .map(({ id: key, text, attachments, runtime: choice }) => ({ id: key, text, runtime: choice!, ...(attachments.length ? { attachments } : {}) }));
      if (!pending.length) {
        for (const entry of messages) for (const file of entry.attachments ?? []) release(file.path);
        continue;
      }
      const anchor = savedAnchor(row.anchor);
      const resolved = anchor && resolveAnchor(anchor, source).range;
      const session: InlineSession = existing ?? {
        id, notePath, range: resolved ? { ...resolved } : range, anchor, approximate: row.approximate === true,
        phase: "stopped", prompt: typeof row.prompt === "string" ? row.prompt : "", runtime,
        startedAt: typeof row.startedAt === "number" ? row.startedAt : Date.now(),
        liveText: messages.at(-1)?.role === "assistant" ? messages.at(-1)!.text : "", messages, expanded: false
      };
      if (existing) {
        const last = messages.at(-1);
        if (last?.role === "assistant" && existing.editRecord) last.editRecord = existing.editRecord;
        if (messages.length) session.messages = messages;
      }
      const choices = row.runtimeChoices && typeof row.runtimeChoices === "object" ? row.runtimeChoices as Record<string, unknown> : {};
      session.runtimeChoices = { ...session.runtimeChoices };
      for (const agent of AGENT_ORDER) {
        const choice = choices[agent] ? savedRuntime({ ...(choices[agent] as object), agent }) : undefined;
        if (choice) session.runtimeChoices[agent] = { model: choice.model, thinking: choice.thinking };
      }
      syncScopeChoice(session, session.runtime);
      const natives = row.runtimeSessions && typeof row.runtimeSessions === "object" ? row.runtimeSessions as Record<string, { id?: unknown; count?: unknown; protocol?: unknown } | undefined> : {};
      for (const agent of AGENT_ORDER) {
        const native = natives[agent];
        if (typeof native?.id !== "string" || !Number.isSafeInteger(native.count)) continue;
        (session.runtimeSessions ??= {})[agent] = { id: native.id, count: native.count as number,
          ...(typeof native.protocol === "number" ? { protocol: native.protocol } : {}) };
      }
      if (typeof row.runtimeSession === "string") session.runtimeSession = row.runtimeSession;
      if (isAgentKind(row.runtimeAgent)) session.runtimeAgent = row.runtimeAgent;
      if (typeof row.sessionProtocol === "number") session.sessionProtocol = row.sessionProtocol;
      this.sessions.set(id, session);
      this.queues.set(id, pending);
    }
    if (this.closed) return;
    this.journal = journal;
    this.cleanupMedia = cleanup;
    this.saveQueue();
    this.publish();
  }

  private saveQueue(): void {
    const journal = this.journal;
    if (!journal || this.closed) return;
    const rows: SavedInlineQueue[] = [], ids: string[] = [];
    for (const [id, queue] of this.queues) {
      const session = this.sessions.get(id);
      if (!session || !queue.length) continue;
      const { notePath, range, anchor, approximate, prompt, runtime, runtimeChoices, runtimeChoice, startedAt,
        runtimeSession, runtimeAgent, runtimeSessions, sessionProtocol } = session;
      rows.push({
        id, notePath, range: { ...range }, anchor, approximate, prompt, runtime: { ...runtime }, runtimeChoices, runtimeChoice, startedAt,
        runtimeSession, runtimeAgent, runtimeSessions, sessionProtocol,
        messages: session.messages.map(({ id: key, role, text, at, attachments, replyId, agent, status, durationMs }) => ({
          id: key, role, text, at, attachments, replyId, agent, durationMs,
          status: role === "assistant" ? status ?? "stopped" : undefined
        })),
        items: queue.map(item => snapshotQueued(item, journal.uncertain))
      });
      ids.push(...queue.map(item => item.id));
    }
    journal.save(rows, ids);
  }

  private releaseFiles(session: InlineSession | undefined, files?: Attachment[]): void {
    if (!files?.length) return;
    if (session?.media) session.media.release(files);
    else if (this.cleanupMedia) for (const file of files) void this.cleanupMedia(file.path).catch(this.report);
  }

  moveQueued(id: string, key: string, target: string): void {
    const queue = this.queues.get(id);
    if (this.closed || !queue || !this.sessions.has(id)) return;
    const moved = movePending(queue, key, target, this.active.get(id));
    if (!moved) return;
    this.queues.set(id, moved);
    this.saveQueue();
    this.publish();
  }

  list(notePath?: string): InlineSession[] {
    const all = [...this.sessions.values()].sort((a, b) => a.startedAt - b.startedAt);
    return notePath ? all.filter(item => item.notePath === notePath) : all;
  }

  /** Sessions that still paint a teal block (excludes quiet receipts). */
  visible(notePath?: string): InlineSession[] {
    return this.list(notePath).filter(item => !item.quiet);
  }

  beginCompose(notePath: string, range: Range, prompt = "", source?: string): InlineSession {
    const session: InlineSession = {
      id: uid(), notePath, range: composeRange(range), approximate: false,
      phase: "compose", prompt, runtime: this.runtimeOf(), runtimeChoices: {},
      startedAt: Date.now(), liveText: "", messages: [], expanded: false
    };
    syncScopeChoice(session, session.runtime);
    if (source !== undefined) session.anchor = inlineAnchor(source, session.range);
    this.sessions.set(session.id, session);
    this.syncPresence(session);
    this.publish();
    return session;
  }

  /** Unsent compose text, follow-up, images, conflict draft, or queued turns. */
  holdsDraft(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    return !!session.draft || this.hasUnsent(session);
  }

  private hasUnsent(session: InlineSession): boolean {
    return !!((session.phase === "compose" && session.prompt.trim()) || session.inputDraft ||
      session.media?.hasInput() || session.editingDraft || this.queues.has(session.id));
  }

  /** Quiet compose / conflict / follow-up that should stay reopenable at the original spot. */
  resumeHint(session: InlineSession): boolean {
    if (!session.quiet) return false;
    // Applied writes already reopen from the slash receipt.
    if (session.editRecord?.status === "applied" && !session.editRecord.reverted) return false;
    return this.holdsDraft(session.id);
  }

  /**
   * Open a single teal compose block at `at`, or reuse the one already there.
   * Protects non-empty drafts and in-flight runs — never stacks a second block.
   */
  openCompose(notePath: string, at: number | Range, prompt = "", source?: string): InlineSession {
    const range = composeRange(at);
    const hit = this.list(notePath).find(item => item.range.from === range.from);
    if (!hit) return this.beginCompose(notePath, range, prompt, source);
    if (typeof at !== "number" && !this.active.has(hit.id) && !hit.draft && !this.queues.has(hit.id)) {
      hit.range = range;
      hit.anchor = source === undefined ? undefined : inlineAnchor(source, range);
      hit.approximate = false;
    }
    if (hit.quiet) this.resumeCompose(hit.id);
    else this.publish();
    return hit;
  }

  updateCompose(id: string, prompt: string, range?: Range): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.phase === "compose") session.prompt = prompt;
    else {
      const pending = this.active.get(id)?.directInput;
      if (pending && session.inputDraft !== prompt) pending.edited = true;
      session.inputDraft = prompt || undefined;
      // The editor already owns the input. Do not repaint the stream on every keystroke.
      if (session.phase === "running" || session.phase === "writing" || session.draft) return;
    }
    if (range) {
      session.range = composeRange(range);
      delete session.anchor;
      session.approximate = false;
      this.publish();
      return;
    }
    // Compose keystrokes stay in the session; the textarea already owns the text.
    if (session.phase === "compose") return;
    this.publish();
  }

  private choice(session: InlineSession, agent: AgentKind): RuntimeChoice {
    if (session.runtime.agent === agent) return session.runtime;
    const remembered = session.runtimeChoices?.[agent];
    return remembered ? { agent, ...remembered } : this.choiceFor(agent);
  }

  /** Session-local agent/model/thinking. User picker persistence is handled separately. */
  setRuntime(id: string, change: Partial<RuntimeChoice>): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (change.agent && change.agent !== session.runtime.agent) {
      const { agent, model, thinking } = session.runtime;
      (session.runtimeChoices ??= {})[agent] = { model, thinking };
      const fallback = this.choice(session, change.agent);
      session.runtime = {
        agent: change.agent,
        model: change.model ?? fallback.model,
        thinking: change.thinking ?? fallback.thinking
      };
    } else {
      session.runtime = { ...session.runtime, ...change };
    }
    syncScopeChoice(session, session.runtime);
    if (this.queues.has(id)) this.saveQueue();
    this.syncPresence(session);
    this.publish();
  }

  /** Soft-hide the block; session stays for hover undo until drop. */
  quiet(id: string): void {
    const session = this.sessions.get(id);
    if (!session || session.phase === "running" || session.phase === "writing") return;
    if (session.media?.hasInput() || session.inputDraft || session.editingDraft || session.draft || this.queues.has(id)) return;
    session.quiet = true;
    this.presence.remove(id);
    this.publish();
  }

  queueOf(id: string): InlineFollowUp[] {
    return this.queues.get(id) ?? [];
  }

  cancelCompose(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.phase === "compose" && session.previousPrompt !== undefined) {
      session.inputDraft = session.prompt || undefined;
      session.prompt = session.previousPrompt;
      delete session.previousPrompt;
      session.phase = "done";
      if (session.inputDraft || session.media?.hasInput()) {
        session.quiet = true;
        this.publish();
      } else this.scheduleQuiet(id);
      return;
    }
    if (session.phase === "compose") {
      // Empty close still discards. Typed text or images only collapse.
      if (session.prompt.trim() || session.media?.hasInput()) {
        session.quiet = true;
        this.presence.remove(id);
        this.publish();
        return;
      }
      this.drop(id);
      return;
    }
    if (session.phase === "stopped" || session.phase === "error" || session.phase === "done") {
      this.drop(id);
    }
  }

  setExpanded(id: string, expanded: boolean): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (expanded && session.quiet) session.quiet = false;
    session.expanded = expanded;
    this.publish();
  }

  mapNote(notePath: string, changes: TextChange[], doc?: EditorText): void {
    if (!changes.length) return;
    for (const session of this.sessions.values()) {
      if (session.notePath !== notePath) continue;
      session.range = mapBlock(session.range, changes);
      session.anchor = doc ? inlineAnchor(doc, session.range) : undefined;
    }
    // Presence ranges are mapped once by presenceExtension; syncPresence would double-shift them.
    this.publish();
  }

  renameNote(oldPath: string, newPath: string): void {
    for (const session of this.sessions.values()) {
      if (session.notePath === oldPath || session.notePath.startsWith(oldPath + "/")) {
        session.notePath = newPath + session.notePath.slice(oldPath.length);
      }
    }
    for (const row of this.journal?.deferred ?? []) {
      const path = row.notePath;
      if (typeof path === "string" && (path === oldPath || path.startsWith(oldPath + "/"))) row.notePath = newPath + path.slice(oldPath.length);
    }
    this.presence.renameNote(oldPath, newPath);
    this.saveQueue();
    this.publish();
  }

  overlapsWorking(notePath: string, range: Range, exceptId?: string): boolean {
    return this.list(notePath).some(item =>
      item.id !== exceptId && (item.phase === "running" || item.phase === "writing") && rangesOverlap(item.range, range));
  }

  conflictSummary(id: string): ReturnType<typeof conflictRegions> {
    const draft = this.sessions.get(id)?.draft;
    if (!draft) return [];
    return conflictRegions(draft.base, draft.current, draft.proposed);
  }

  async send(id: string, text: string, runtime?: RuntimeChoice, queue = false, attachments?: Attachment[]): Promise<void> {
    const session = this.sessions.get(id);
    if (!session || this.closed || (!text.trim() && !attachments?.length)) return;
    if (this.active.get(id)?.directInput?.text === text.trim()) throw new Error(tr("这条补充说明正在发送。", "These instructions are already being sent."));
    // Per-message @Agent routing — does not mutate the session selector or settings.
    const any = mentionedAnyAgent(text, AGENT_ORDER);
    if (any && !this.agents().includes(any)) {
      throw new Error(AGENT_DISPLAY[any] + tr(" 已停用，请改选其他 Agent 或在设置中启用。", " is disabled. Choose another agent or enable it in settings."));
    }
    const mentioned = mentionedAgent(text, this.agents());
    const turn = { ...(runtime ?? (mentioned ? this.choice(session, mentioned) : session.runtime)) };
    const pending = this.active.has(id) || (!session.draft && this.queues.has(id));
    if (pending && !queue) throw new Error(tr("Agent 正在处理回复或仍有待发送消息，请稍后再试。", "The agent is busy or messages are queued. Try again shortly."));
    // Transfer ownership before publishing or unmounting. Failed validation keeps the draft.
    if (attachments?.length) session.media?.take(attachments);
    if (session.inputDraft?.trim() === text.trim()) delete session.inputDraft;
    if (pending) {
      this.queues.set(id, [...this.queues.get(id) ?? [], { id: uid(), text, runtime: turn, attachments }]);
      this.saveQueue();
      this.publish();
      return;
    }
    session.prompt = text;
    session.messages.push(message("user", text, attachments));
    const work = this.dispatch(session, turn);
    if (queue) void work.catch(this.report);
    else await work;
  }

  canSteer(id: string, text: string): boolean {
    const active = this.active.get(id);
    if (!active?.canSteer || active.promoting || active.writing || active.abort.signal.aborted) return false;
    const { session } = active;
    const mentioned = mentionedAnyAgent(text);
    if (mentioned && !this.agents().includes(mentioned)) return false;
    return !!session.runningRuntime && choiceEquals(session.runningRuntime, mentioned ? this.choice(session, mentioned) : session.runtime);
  }

  async steer(id: string, text: string): Promise<void> {
    const active = this.active.get(id);
    const session = active?.session;
    if (!text.trim() || !active || !session?.runningRuntime || !this.canSteer(id, text))
      throw new Error(tr("当前无法补充说明，请作为新消息发送。", "Can’t add instructions right now. Send this as a new message."));
    if (active.steering.send) {
      const input = { text: text.trim(), edited: false };
      active.directInput = input;
      // Reuse the queue receipt gate so the turn cannot finish before this message lands.
      try {
        await promoteSteer(active, { id: uid(), text }, () => this.steerTurn(active, text), () => {
          if (!input.edited && session.inputDraft?.trim() === input.text) delete session.inputDraft;
        }, () => this.publish());
      } finally {
        delete active.directInput;
      }
      return;
    }
    if (session.runningRuntime.agent !== "claude") throw new Error(tr("当前暂无法补充说明，请稍后重试或加入队列。", "Can’t add instructions right now. Try again later or queue the message."));
    if (session.inputDraft?.trim() === text.trim()) delete session.inputDraft;
    const item = { id: uid(), text, runtime: session.runningRuntime, correction: true };
    this.queues.set(id, [item, ...this.queues.get(id) ?? []]);
    this.saveQueue();
    active.restartKey = item.id;
    active.abort.abort();
    this.publish();
  }

  private async steerTurn(active: ActiveRun, text: string): Promise<void> {
    const { session } = active;
    const reply = session.messages.at(-1)!;
    await active.steering.send!(text);
    session.messages.splice(session.messages.indexOf(reply), 0, { ...message("user", text), replyId: reply.id });
  }

  queuedAction(id: string, key: string | InlineFollowUp): QueuedAction {
    const item = typeof key === "string" ? this.queues.get(id)?.find(entry => entry.id === key) : key;
    const session = this.sessions.get(id);
    if (!item || !session || this.closed) return;
    const active = this.active.get(id);
    if (active) return liveAction(active, session.runningRuntime, item);
    if (!item.correction && !session.draft && ["compose", "stopped", "error", "done"].includes(session.phase)) return "send";
  }

  editQueued(id: string, key: string, text: string, attachments?: Attachment[]): void {
    const item = this.closed ? undefined : this.queues.get(id)?.find(entry => entry.id === key);
    const dropped = editPending(item, text, this.active.get(id), attachments);
    this.releaseFiles(this.sessions.get(id), dropped);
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
        ? journal.attempt(item.id, () => this.saveQueue()).then(() => this.steerTurn(active, item.text))
        : this.steerTurn(active, item.text), () => {
        const rest = this.queues.get(id)?.filter(entry => entry !== item);
        if (rest?.length) this.queues.set(id, rest);
        else this.queues.delete(id);
        this.saveQueue();
      }, () => this.publish());
    }
    this.queues.set(id, [item, ...queue.filter(entry => entry !== item)]);
    this.saveQueue();
    if (action === "send") {
      const session = this.sessions.get(id)!;
      session.quiet = false;
      void this.next(session).catch(this.report);
      return;
    }
    item.correction = true;
    active!.restartKey = key;
    active!.abort.abort();
    this.publish();
  }

  stop(id: string): void {
    const first = this.queues.get(id)?.[0];
    if (first?.correction && first.id === this.active.get(id)?.restartKey) delete first.correction;
    else if (first?.correction) this.cancelQueued(id, first.id);
    this.active.get(id)?.abort.abort();
  }

  cancelQueued(id: string, key: string): void {
    if (this.active.get(id)?.promoting?.key === key) return;
    const queue = this.queues.get(id);
    if (!queue) return;
    const session = this.sessions.get(id), files = queue.find(item => item.id === key)?.attachments;
    if (session?.media) session.media.release(files);
    else this.releaseFiles(session, files);
    this.queues.set(id, queue.filter(item => item.id !== key));
    if (!(this.queues.get(id)?.length)) this.queues.delete(id);
    this.saveQueue();
    this.publish();
  }

  /** Mark the conflict draft as reviewed (for stale-check after the user looked at it). */
  markConflictReviewed(id: string): void {
    const draft = this.sessions.get(id)?.draft;
    if (draft) draft.reviewedAt = Date.now();
  }

  async resolveConflict(id: string, action: "overwrite" | "keep", displayedCurrent?: string): Promise<void> {
    const session = this.sessions.get(id);
    const draft = session?.draft;
    if (!session || session.phase !== "conflict" || !draft) return;
    const reply = session.messages.at(-1);
    const setEdit = (edit: CommentEditRecord) => {
      session.editRecord = edit;
      // A restored draft has no transcript. Otherwise keep the outcome shared for undo and handoff.
      if (reply?.role === "assistant") reply.editRecord = edit;
    };
    if (action === "keep") {
      const range = currentBlock(draft.base, draft.current, draft.block, true);
      if (range) {
        session.range = range;
        session.anchor = inlineAnchor(draft.current, range);
      }
      session.phase = "done";
      session.error = undefined;
      setEdit(editRecord(draft.base, draft.proposed, "kept", draft.current, draft.current));
      delete session.draft;
      void this.clearDraft(session.id);
      this.syncPresence(session);
      this.publish();
      return;
    }
    if (displayedCurrent !== undefined && displayedCurrent !== draft.current) {
      throw new Error(tr("预览有更新，请查看最新内容后再采用 AI 版本。", "The preview changed. Review it again before accepting the AI version."));
    }
    const block = draft.block;
    const text = blockText(draft.base, draft.proposed, block);
    if (draft.readOnly) throw new Error(session.error ?? tr("旧草稿只读，请保留当前版本。", "This older draft is read-only. Keep the current version."));
    let focus = block;
    let next = draft.current;
    let latest: string | undefined;
    const stale = new Error(tr("正文在查看之后有更新，已刷新预览，请重新确认后再采用 AI 版本。", "The note changed since your review. Check the refreshed preview before accepting the AI version."));
    await this.writes.run(session.notePath, async () => {
      await this.notes.update(session.notePath, current => {
        // A second click queued before a refresh cannot confirm the new preview.
        if (session.draft !== draft || this.sessions.get(id) !== session) throw stale;
        if (current !== draft.current) {
          latest = current;
          throw stale;
        }
        const range = currentBlock(draft.base, current, block, true);
        if (!range && writtenRanges(draft.base, draft.proposed, block).touched)
          throw new Error(tr("无法安全定位写作块，请保留当前版本并重新选择正文。", "Could not safely locate the passage. Keep the current version and select the text again."));
        focus = range ?? session.range;
        if (text === undefined) {
          next = resolvePrefer(draft.base, current, draft.proposed, "theirs").text;
        } else {
          if (!range) throw new Error(tr("无法安全定位写作块，请保留当前版本并重新选择正文。", "Could not safely locate the passage. Keep the current version and select the text again."));
          const replacement = resolvePrefer(draft.base.slice(block.from, block.to),
            current.slice(range.from, range.to), text, "theirs").text;
          next = current.slice(0, range.from) + replacement + current.slice(range.to);
        }
        return next;
      }).catch(async error => {
        if (error === stale && latest !== undefined && session.draft === draft && this.sessions.get(id) === session) {
          session.draft = { base: draft.base, current: latest, proposed: draft.proposed, block };
          setEdit(editRecord(draft.base, draft.proposed, "conflict", latest));
          this.publish();
          await this.persistDraft(session);
        }
        throw error;
      });
      if (!(await this.noteMatches(session.notePath, next))) throw new Error(tr("未能写入正文，请重试。", "Could not write to the note. Try again."));
    });
    const changed = afterWrite(session, draft.current, next, focus);
    session.phase = "done";
    session.error = undefined;
    const applied = {
      ...editRecord(draft.base, draft.proposed, "applied", draft.current, next),
      autoMerged: true
    };
    setEdit(applied);
    delete session.draft;
    void this.clearDraft(session.id);
    this.syncPresence(session);
    this.publish();
    this.scheduleQuiet(session.id);
    this.onApplied?.({
      sessionId: session.id, notePath: session.notePath, edit: applied, range: session.range,
      changed
    });
  }

  async undo(id: string, edit = this.sessions.get(id)?.editRecord): Promise<void> {
    const session = this.sessions.get(id);
    if (!session || !edit || edit.status !== "applied" || edit.reverted) return;
    const before = edit.beforeApply ?? edit.base;
    const applied = edit.appliedText;
    if (applied == null || before === applied) return;
    await this.writes.run(session.notePath, () => this.notes.update(session.notePath, current => {
      if (this.sessions.get(id) !== session) throw new Error(tr("原写作会话已关闭，未撤销。", "The writing session is closed. Nothing was undone."));
      const inverse = threeWayMerge(applied, current, before);
      if (inverse.kind === "conflict") throw new Error(tr("这段正文此后已被修改，未撤销。", "This passage has changed since the edit. Nothing was undone."));
      return inverse.text;
    }));
    edit.reverted = true;
    this.publish();
  }

  dismiss(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.phase === "running" || session.phase === "writing") return;
    // Closing the process view must not invalidate the applied block's actions.
    if (session.phase === "done" && session.editRecord?.status === "applied" &&
      !session.editRecord.reverted && !this.holdsDraft(id)) {
      session.quiet = true;
      session.expanded = false;
      this.presence.remove(id);
      this.publish();
      return;
    }
    // The resume chip's discard action is explicit. Closing a visible panel must
    // never throw away an unsent follow-up, even if the last turn conflicted.
    if (this.resumeHint(session) || (session.draft && !this.hasUnsent(session))) {
      delete session.draft;
      this.drop(id);
      return;
    }
    if (this.holdsDraft(id) || session.phase === "compose") {
      session.quiet = true;
      session.expanded = false;
      this.presence.remove(id);
      this.publish();
      return;
    }
    this.drop(id);
  }

  /** Continue in this session without resending the previous instruction. */
  resumeCompose(id: string): void {
    const session = this.sessions.get(id);
    if (!session || this.active.has(id)) return;
    if (session.draft || (session.quiet && this.queues.has(id))) {
      session.quiet = false;
      this.publish();
      return;
    }
    if (session.phase === "compose") {
      if (!session.quiet) return;
      session.quiet = false;
      this.publish();
      return;
    }
    if (this.queues.has(id)) return;
    clearTimeout(this.dropTimers.get(id));
    this.dropTimers.delete(id);
    if (session.phase === "done" && session.editRecord?.status === "applied" && !session.editRecord.reverted) {
      session.previousPrompt = session.prompt;
    }
    session.prompt = session.inputDraft ?? "";
    delete session.inputDraft;
    session.phase = "compose";
    session.quiet = false;
    session.expanded = false;
    this.syncPresence(session);
    this.publish();
  }

  /**
   * After a successful write, hide the teal chrome immediately (no receipt bar).
   * Keep the quiet session around for hover undo / continue — drop on a long TTL.
   */
  scheduleQuiet(id: string, hideMs = 0, dropMs = 30 * 60 * 1000): void {
    clearTimeout(this.dropTimers.get(id));
    this.dropTimers.delete(id);
    const current = this.sessions.get(id);
    if (this.queues.has(id) || current?.media?.hasInput() || current?.inputDraft || current?.editingDraft) return;
    const armDrop = () => {
      const drop = setTimeout(() => {
        this.dropTimers.delete(id);
        const still = this.sessions.get(id);
        if (still?.phase === "done" && still.quiet && !still.media?.hasInput() && !still.inputDraft && !still.editingDraft && !this.queues.has(id)) this.drop(id);
      }, Math.max(0, dropMs - hideMs));
      this.dropTimers.set(id, drop);
    };
    if (hideMs <= 0) {
      const session = this.sessions.get(id);
      if (session?.phase === "done") this.quiet(id);
      armDrop();
      return;
    }
    const hide = setTimeout(() => {
      const session = this.sessions.get(id);
      if (session?.phase === "done") this.quiet(id);
      armDrop();
    }, hideMs);
    this.dropTimers.set(id, hide);
  }

  dispose(): void {
    const kept = new Set(this.journal ? this.queues.keys() : []);
    if (this.journal) {
      this.saveQueue();
      this.journal.seal();
    }
    this.closed = true;
    for (const session of this.sessions.values()) {
      if (!kept.has(session.id)) { this.releaseMedia(session); continue; }
      session.media?.dispose();
      delete session.media;
    }
    this.queues.clear();
    for (const run of this.active.values()) run.abort.abort();
    for (const timer of this.dropTimers.values()) clearTimeout(timer);
    this.dropTimers.clear();
    this.sessions.clear();
  }

  /** Rehydrate a conflict draft saved at a previous task boundary (plugin reload / dismiss). */
  restorePersisted(id: string, saved: {
    notePath: string; base: string; current: string; proposed: string; prompt: string; range: Range; wholeNote?: boolean;
    agent?: AgentKind; runtime?: RuntimeChoice; replyText?: string;
  }): InlineSession | undefined {
    if (this.closed || this.sessions.has(id)) return this.sessions.get(id);
    const block = { ...saved.range };
    const invalid = !saved.wholeNote && blockText(saved.base, saved.proposed, block) === undefined;
    const range = currentBlock(saved.base, saved.current, block, true) ?? block;
    const runtime = saved.runtime ?? (saved.agent ? this.choiceFor(saved.agent) : this.runtimeOf());
    const messages: Message[] = [];
    if (saved.replyText) {
      const reply = message("assistant", saved.replyText);
      reply.agent = runtime.agent;
      reply.status = "done";
      messages.push(reply);
    }
    const session: InlineSession = {
      id, notePath: saved.notePath, range, approximate: false,
      anchor: inlineAnchor(saved.current, range),
      phase: "conflict", prompt: saved.prompt, runtime,
      error: invalid ? tr("旧草稿已保留，可以继续讨论。", "The older draft was saved. You can continue the discussion.") : undefined,
      startedAt: Date.now(), liveText: saved.replyText ?? "", messages, expanded: true,
      draft: { base: saved.base, current: saved.current, proposed: saved.proposed, block, readOnly: invalid },
      editRecord: editRecord(saved.base, saved.proposed, "conflict", saved.current, saved.proposed)
    };
    syncScopeChoice(session, runtime);
    this.sessions.set(id, session);
    this.publish();
    return session;
  }

  forgetNote(notePath: string): void {
    const match = (path: string) => path === notePath || path.startsWith(notePath + "/");
    for (const session of [...this.sessions.values()]) {
      if (!match(session.notePath)) continue;
      const active = this.active.get(session.id);
      if (active) active.forgotten = true;
      this.stop(session.id);
      this.drop(session.id);
      void this.clearDraft(session.id);
    }
    if (this.journal?.deferred.length) {
      for (const path of this.journal.forgetDeferred(row => typeof row.notePath === "string" && match(row.notePath)))
        void this.cleanupMedia?.(path).catch(this.report);
      this.saveQueue();
    }
  }

  canResumeQueue(id: string): boolean {
    const session = this.sessions.get(id);
    return !this.closed && this.queues.has(id) && !!session && !this.active.has(id) &&
      session.phase !== "running" && session.phase !== "writing";
  }

  resumeQueue(id: string): void {
    if (!this.canResumeQueue(id)) return;
    const session = this.sessions.get(id)!;
    session.quiet = false;
    void this.next(session).catch(this.report);
  }

  private releaseMedia(session: InlineSession) {
    if (!session.media) {
      if (this.cleanupMedia) {
        const files = new Map([...this.queueOf(session.id), ...session.messages].flatMap(item => item.attachments ?? []).map(file => [file.path, file]));
        this.releaseFiles(session, [...files.values()]);
      }
      return;
    }
    for (const item of this.queueOf(session.id)) session.media.release(item.attachments);
    const sent = new Set(session.messages.flatMap(item => item.attachments ?? []));
    session.media.release([...sent]);
    session.media.dispose();
    delete session.media;
  }

  private drop(id: string): void {
    clearTimeout(this.dropTimers.get(id));
    this.dropTimers.delete(id);
    const session = this.sessions.get(id);
    if (session) this.releaseMedia(session);
    if (this.queues.delete(id)) this.saveQueue();
    // Keep durable conflict drafts after chrome dismiss — only clear terminal non-conflict state.
    if (session && !session.draft) void this.clearDraft(id);
    this.sessions.delete(id);
    this.presence.remove(id);
    this.publish();
  }

  private async dispatch(session: InlineSession, runtime: RuntimeChoice, correction = false, durable?: QueueJournal): Promise<void> {
    const keepPaused = !!session.draft && this.queues.has(session.id);
    const canSteer = supportsSteer(runtime.agent, resumableNativeSession(session, runtime.agent));
    const active: ActiveRun = { session, canSteer, abort: new AbortController(), steering: {}, writing: false };
    this.active.set(session.id, active);
    clearTimeout(this.dropTimers.get(session.id));
    this.dropTimers.delete(session.id);
    session.quiet = false;
    delete session.previousPrompt;
    session.editRecord = undefined;
    session.liveText = "";
    session.segments = undefined;
    session.phase = "running";
    session.runningRuntime = runtime;
    session.error = undefined;
    session.retrying = undefined;
    session.turnStartedAt = Date.now();
    // Collapsed by default so streaming progress does not push the user's caret down.
    session.expanded = false;
    this.syncPresence(session);
    this.publish();
    try {
      await this.run(session, active, runtime, correction, durable);
    } finally {
      const head = this.queues.get(session.id)?.[0];
      if (session.draft && head && head.id === active.restartKey) delete head.correction;
      this.active.delete(session.id);
      delete session.runningRuntime;
      if (head) this.saveQueue();
      if (!this.closed && this.sessions.has(session.id)) this.onFinished?.(session);
      this.publish();
    }
    const last = session.messages.at(-1);
    const head = this.queues.get(session.id)?.[0];
    // Never advance the queue on a conflict/incomplete draft — only corrections may re-run.
    const phaseAfter = this.sessions.get(session.id)?.phase;
    const failed = this.queues.get(session.id)?.some(item => active.failedKeys?.has(item.id));
    const advance = !keepPaused && !failed && !active.abort.signal.aborted && last?.status === "done" &&
      last.editRecord?.status !== "conflict" && phaseAfter === "done";
    if (head && !this.closed && !session.draft && (head.correction || advance)) {
      await this.next(session);
    }
  }

  private async next(session: InlineSession): Promise<void> {
    const queue = this.queues.get(session.id)!;
    const head = queue.shift()!;
    if (!queue.length) this.queues.delete(session.id);
    const durable = this.journal?.holds(head.id) ? this.journal : undefined;
    session.prompt = head.text;
    const ask = message("user", head.text, head.attachments);
    if (durable) ask.id = head.id;
    session.messages.push(ask);
    this.saveQueue();
    await this.dispatch(session, head.runtime, !!head.correction, durable);
  }

  private async run(session: InlineSession, active: ActiveRun, runtime: RuntimeChoice, correction: boolean, durable?: QueueJournal): Promise<void> {
    const ask = session.messages.at(-1);
    const reply = message("assistant", "");
    reply.agent = runtime.agent;
    session.messages.at(-1)!.replyId = reply.id;
    session.messages.push(reply);
    // Align reply.at with the turn clock so durationMs matches the progress row.
    reply.at = session.turnStartedAt ?? reply.at;
    this.publish();
    try {
      if (durable) await durable.flush();
      const [path, base, title] = await this.writes.run(session.notePath, () => {
        const path = session.notePath;
        return Promise.all([path, this.notes.read(path), this.notes.readTitle(path)]);
      });
      if (this.closed || active.abort.signal.aborted) throw new DOMException(tr("已停止", "Stopped"), "AbortError");
      const prompt = ask?.text ?? session.prompt;
      const mapped = session.draft && currentBlock(session.draft.base, base, session.draft.block, true);
      if (mapped) {
        session.range = mapped;
        session.anchor = inlineAnchor(base, mapped);
      } else if (session.anchor) {
        const resolved = resolveAnchor(session.anchor, base).range;
        const { prefix, suffix, quote } = session.anchor;
        if (!resolved || (!quote && (prefix || suffix) &&
            !(prefix && base.endsWith(prefix, resolved.from)) && !(suffix && base.startsWith(suffix, resolved.to)))) {
          throw new Error(tr("原选区已改变或无法定位，请重新选择正文后再发送。", "The selection changed or could not be located. Select the text again before sending."));
        }
        if (resolved.from !== session.range.from || resolved.to !== session.range.to) {
          session.range = resolved;
          this.syncPresence(session);
          this.publish();
        }
      }
      // mapNote replaces session.range; keep this exact snapshot for all write paths.
      const block = session.range;
      if (blockText(base, base, block) === undefined) throw new Error(tr("无法定位写作块，请重新选择正文。", "Could not locate the passage. Select the text again."));
      const anchor = inlineAnchor(base, block);
      session.anchor = anchor;
      const thread = {
        id: session.id,
        anchor: structuredClone(anchor),
        messages: session.messages.slice(0, -1).map(item => ({
          id: item.id, role: item.role, text: item.text, at: item.at, agent: item.agent, status: item.status, attachments: item.attachments
        }))
      };
      const waiting = liveWaiting(reply, () => this.publish());
      const result = await this.execute({
        note: { path, title }, base, thread, block: { ...block },
        draft: session.draft && { body: session.draft.proposed },
        request: {
          onWaiting: waiting.update,
          steering: active.steering,
          // User prompt only — location lives in scratch context.json / history tools.
          prompt,
          signal: active.abort.signal, runtime, images: ask?.attachments?.map(file => file.path) ?? [],
          ...conversationContext(session, runtime.agent),
          sessionId: resumableNativeSession(session, runtime.agent)
        },
        onLive: update => {
          if (this.sessions.get(session.id) !== session) return;
          Object.assign(reply, update);
          session.liveText = update.text;
          session.segments = update.segments;
          session.retrying = update.retrying;
          this.publish();
        }
      }).finally(() => { waiting.close(); return finishSteering(active); });
      if (active.forgotten) return;
      // Never drop staged edits just because the teal chrome was dismissed mid-run.
      if (this.sessions.get(session.id) !== session) this.sessions.set(session.id, session);
      const proposed = result.proposed ?? base;
      const text = blockText(base, proposed, block);
      const aborted = active.abort.signal.aborted;
      applyNativeSession(session, runtime.agent, {
        ...result, status: aborted ? "stopped" : result.status
      }, session.messages.length);
      Object.assign(reply, {
        text: result.text, status: aborted ? "stopped" : result.status,
        segments: result.segments, error: result.error, durationMs: Date.now() - reply.at, retrying: undefined
      });
      session.liveText = reply.text;
      session.segments = reply.segments;
      session.retrying = undefined;
      const hasDelta = proposed !== base;
      // Only a clean completion may auto-merge. Stop / error / length / abort keep a draft.
      const mayApply = !aborted && !incompleteAgentResult(reply.status, reply.error) && hasDelta;
      if (mayApply) {
        active.writing = true;
        session.phase = "writing";
        this.syncPresence(session);
        this.publish();
        try {
          const { edit, changed } = await this.writes.run(session.notePath, () => this.apply(session, base, proposed, block, text, active.abort.signal));
          if (active.forgotten) return;
          reply.editRecord = session.editRecord = edit;
          if (reply.editRecord.status === "conflict") {
            session.phase = "conflict";
            session.draft = { block, base, current: reply.editRecord.beforeApply ?? base, proposed };
            await this.persistDraft(session);
          } else if (reply.editRecord.status === "applied" && reply.editRecord.appliedText != null
              && reply.editRecord.appliedText !== (reply.editRecord.beforeApply ?? reply.editRecord.base)) {
            session.phase = "done";
            delete session.draft;
            await this.clearDraft(session.id);
            this.scheduleQuiet(session.id);
            this.onApplied?.({
              sessionId: session.id, notePath: session.notePath,
              edit: reply.editRecord, range: session.range,
              changed
            });
          } else {
            // Claimed apply without a real body delta — keep recoverable draft, never toast success.
            session.phase = "conflict";
            session.draft = { block, base, current: reply.editRecord.beforeApply ?? base, proposed };
            session.error = tr("未能写入正文，已保留可恢复草稿。", "Could not write to the note. A recoverable draft was saved.");
            reply.editRecord = editRecord(base, proposed, "conflict", session.draft.current, proposed);
            session.editRecord = reply.editRecord;
            await this.persistDraft(session);
          }
        } catch (error) {
          if (active.forgotten) return;
          // Abort or apply failure with a staged delta: never silently drop the draft.
          session.phase = "conflict";
          session.draft = { block, base, current: base, proposed };
          session.error = active.abort.signal.aborted
            ? tr("已停止，未写入正文；已保留可恢复草稿。", "Stopped. The note was unchanged and a recoverable draft was saved.")
            : errorText(error);
          reply.status = active.abort.signal.aborted ? "stopped" : reply.status === "done" ? "error" : reply.status;
          reply.error = session.error;
          reply.editRecord = editRecord(base, proposed, "conflict");
          session.editRecord = reply.editRecord;
          await this.persistDraft(session);
        }
      } else if (hasDelta) {
        // Incomplete / stopped / truncated output: park as recoverable draft, do not write.
        session.phase = "conflict";
        session.draft = { block, base, current: base, proposed };
        const reason = aborted || reply.status === "stopped"
          ? tr("已停止，未写入正文；已保留可恢复草稿。", "Stopped. The note was unchanged and a recoverable draft was saved.")
          : tr("生成未完成，未写入正文；已保留可恢复草稿。", "Generation incomplete. The note was unchanged and a recoverable draft was saved.");
        session.error = reply.error ? reason + "（" + reply.error + "）" : reason;
        reply.editRecord = editRecord(base, proposed, "conflict");
        session.editRecord = reply.editRecord;
        if (reply.status === "done") reply.status = "error";
        reply.error = session.error;
        await this.persistDraft(session);
      } else if (session.draft) {
        if (reply.status === "done") {
          session.phase = "done";
          session.error = undefined;
          delete session.draft;
          await this.clearDraft(session.id);
        } else {
          session.phase = "conflict";
          session.error = reply.error;
        }
      } else if (reply.status === "done") {
        session.phase = "done";
        session.error = undefined;
        await this.clearDraft(session.id);
      } else {
        session.phase = reply.status === "stopped" ? "stopped" : "error";
        if (reply.status === "error") session.error = reply.error;
      }
    } catch (failure) {
      reply.status = active.abort.signal.aborted ? "stopped" : "error";
      session.phase = session.draft ? "conflict" : reply.status;
      if (reply.status === "error") {
        reply.error = errorText(failure);
        session.error = reply.error;
      }
    }
    this.syncPresence(session);
    this.publish();
    // Keep stop/error/done chrome until the user dismisses or continues — never auto-evaporate the prompt.
  }

  private persistDraft(session: InlineSession): Promise<void> {
    const draft = session.draft;
    if (!draft || !this.drafts) return Promise.resolve();
    const reply = [...session.messages].reverse().find(item => item.role === "assistant");
    return this.drafts.save(session.id, {
      notePath: session.notePath, base: draft.base, current: draft.current, proposed: draft.proposed,
      prompt: session.prompt, range: draft.block, at: Date.now(), wholeNote: true,
      agent: session.runtime.agent, runtime: { ...session.runtime }, replyText: reply?.text || session.liveText
    }).catch(this.report);
  }

  private clearDraft(id: string): Promise<void> {
    return this.drafts?.remove(id).catch(this.report) ?? Promise.resolve();
  }

  private async noteMatches(path: string, expected: string): Promise<boolean> {
    if (this.notes.confirmPersisted) return this.notes.confirmPersisted(path, expected);
    return (await this.notes.read(path)) === expected;
  }

  private async apply(session: InlineSession, base: string, proposed: string, block: Range, text: string | undefined, signal?: AbortSignal): Promise<{ edit: CommentEditRecord; changed: Range[] }> {
    let decision: { current: string; next: string; focus: Range } | undefined;
    const conflict = new Error(tr("正文有冲突。", "Conflicting edits in this note."));
    const pending = (current: string) => ({ edit: editRecord(base, proposed, "conflict", current), changed: [] });

    try {
      await this.notes.update(session.notePath, current => {
        if (signal?.aborted) throw new DOMException(tr("已停止", "Stopped"), "AbortError");
        const range = currentBlock(base, current, block, text === undefined);
        decision = { current, next: current, focus: range ?? session.range };
        if (text === undefined) {
          if (!range && writtenRanges(base, proposed, block).touched) throw conflict;
          const merge = threeWayMerge(base, current, proposed);
          if (merge.kind === "conflict") throw conflict;
          decision.next = merge.text;
        } else {
          if (!range || (session.range !== block && (session.range.from !== range.from || session.range.to !== range.to))) throw conflict;
          decision.next = current.slice(0, range.from) + text + current.slice(range.to);
        }
        return decision.next;
      });
    } catch (failure) {
      if (failure === conflict && decision) return pending(decision.current);
      throw failure;
    }
    if (!decision) return pending(base);
    // Task-boundary persistence: editor or disk must still carry the merge; never
    // treat a stale disk read as success, and never overwrite newer user input.
    if (!(await this.noteMatches(session.notePath, decision.next))) {
      const current = await this.notes.read(session.notePath).catch(() => decision!.current);
      return pending(current);
    }
    return {
      edit: { ...editRecord(base, proposed, "applied", decision.current, decision.next), autoMerged: decision.current !== base },
      changed: afterWrite(session, decision.current, decision.next, decision.focus)
    };
  }

  private syncPresence(session: InlineSession): void {
    // Keep a zero-width collaborator mark while working so off-screen hints can jump back.
    if (session.phase === "running" || session.phase === "writing") {
      const { agent } = session.runningRuntime ?? session.runtime;
      this.presence.upsert({
        id: session.id,
        agent,
        source: "slash",
        notePath: session.notePath,
        range: { from: session.range.from, to: session.range.from },
        approximate: session.approximate,
        label: AGENT_DISPLAY[agent] + tr(" · AI 写作", " · AI writing"),
        phase: session.phase === "writing" ? "writing" : "working",
        taskId: session.id,
        startedAt: session.turnStartedAt ?? session.startedAt
      });
      return;
    }
    this.presence.remove(session.id);
  }
}
