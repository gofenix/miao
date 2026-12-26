import type { LineChange } from "./lineDiff";
import type { AgentKind, RuntimeChoice, RuntimeScope } from "../runtime/runtimeSelection";
export type Range = { from: number; to: number };
export type AnchorStatus = "anchored" | "updatedByAgent" | "ambiguous" | "orphaned";
export type AnchorTarget = "body" | "title" | "document";
export type TextAnchor = { quote: string; prefix: string; suffix: string; offsetHint: number; status: AnchorStatus; updatedQuote?: string; target?: AnchorTarget };
export type Shape = "minimized" | "collapsed" | "expanded" | "docked";
export type Attachment = { path: string; name: string };
export type ToolStep = { id: string; name: string; server?: string; input: string; target?: string; output?: string; failed?: boolean; durationMs?: number };
export type LiveChatSegment =
  | { type: "text" | "thinking"; text: string }
  | { type: "tools"; steps: ToolStep[] };
export type FileChange = { kind: "create" | "modify" | "delete" | "rename"; path: string; oldPath?: string };
export type TitleChange = { before: string; after: string };
export type CommentEditRecord = {
  base: string; proposed?: string; appliedText?: string; beforeApply?: string; anchorBefore?: TextAnchor;
  title?: TitleChange;
  autoMerged: boolean; addedLines: number; removedLines: number; diffLines: LineChange[];
  reverted: boolean; status: "applied" | "conflict" | "kept";
};
export type FileUndo = { path: string; before: string | null; after: string; reverted?: boolean };
export type Reaction = { emoji: string; at: number };
// Survives UI spreads, but JSON and structuredClone omit symbol keys.
export const waitingForResponse = Symbol("waitingForResponse");
export const agentStatus = Symbol("agentStatus");
export type Message = {
  [waitingForResponse]?: true;
  [agentStatus]?: string;
  /** Local annotation excluded from handoffs, conversation queries and attachment staging. */
  personal?: true;
  /** Links the ask and accepted steering messages to their original reply. */
  replyId?: string;
  /** sourcePath alone is just the local renderer's link base. */
  sourceAttached?: true;
  /** null records an intentionally unattached request. Never persist the editor buffer. */
  retryNote?: Pick<NoteContext, "path" | "title" | "location"> | null;
  /** Sent by a separate read-only check, outside the interactive CLI session. */
  background?: true;
  backgroundDuring?: string;
  id: string; role: "user" | "assistant"; text: string; at: number; editedAt?: number; retrying?: boolean; reactions?: Reaction[];
  attachments?: Attachment[]; segments?: LiveChatSegment[]; changes?: FileChange[];
  agent?: AgentKind; sourcePath?: string; durationMs?: number; editRecord?: CommentEditRecord; fileUndo?: FileUndo[];
  status?: "done" | "stopped" | "error"; error?: string;
  /** Persistent card hint, such as a history restore conflict. */
  notice?: string;
};
export type ChatSession = RuntimeScope & {
  id: string; title: string; updatedAt: number; messages: Message[];
  /** Next-message selector for this chat — independent of the last runner `runtimeAgent`. */
  runtimeChoice?: RuntimeChoice;
  runtimeSession?: string; runtimeAgent?: AgentKind;
  runtimeSessions?: Partial<Record<AgentKind, { id: string; count: number; protocol?: number }>>;
  sessionProtocol?: number;
};
export type ChatEntry = Pick<ChatSession, "id" | "title" | "updatedAt"> & { empty?: boolean; thumbnail?: string };
export function chatEntry({ id, title, updatedAt, messages }: ChatSession): ChatEntry {
  return { id, title, updatedAt, empty: !messages.length, thumbnail: messages[0]?.attachments?.[0]?.path };
}
export type CommentThread = RuntimeScope & {
  runtimeChoice?: RuntimeChoice; personal?: boolean;
  id: string; anchor: TextAnchor; messages: Message[]; runtimeSession?: string; runtimeAgent?: AgentKind;
  /** Per-engine native IDs so switching agents and switching back can resume. */
  runtimeSessions?: Partial<Record<AgentKind, { id: string; count: number; protocol?: number }>>;
  /** Only resume native sessions recorded under the current SESSION_PROTOCOL. */
  sessionProtocol?: number;
  resolvedAt?: number; deleted?: boolean;
  proposal?: { base: string; proposed: string };
};
export type NoteComments = { id: string; threads: CommentThread[] };
export type NoteContext = {
  path: string; title: string;
  location?: Range & { digest: string };
  /** Kept on the pending turn only. Offsets refer to this exact editor buffer. */
  editor?: { anchor: Range & { target: "body" }; snapshot: string };
};
export type QueuedFollowUp = { id: string; text: string; attachments: Attachment[]; note?: NoteContext; sourcePath?: string; runtime?: RuntimeChoice };
export function uid(): string { return globalThis.crypto.randomUUID(); }
export function message(role: Message["role"], text: string, attachments?: Attachment[]): Message {
  return { id: uid(), role, text, at: Date.now(), attachments };
}
/** Structured runtime failure flags. Prefer these over parsing English error text. */
export type RuntimeFailure = Error & { truncated?: true; sessionMissing?: true };

export function runtimeFailure(message: string, flags?: { truncated?: true; sessionMissing?: true }): RuntimeFailure {
  return Object.assign(new Error(message), flags);
}

export function isSessionMissing(failure: unknown): boolean {
  return failure instanceof Error && (failure as RuntimeFailure).sessionMissing === true;
}

export function isTruncatedResult(failure: unknown): boolean {
  return failure instanceof Error && (failure as RuntimeFailure).truncated === true;
}

/** Incomplete / truncated agent output must never auto-merge into the note. */
export function incompleteAgentResult(status: string | undefined, error?: string, failure?: unknown): boolean {
  if (status !== "done") return true;
  if (isTruncatedResult(failure)) return true;
  const text = error ?? "";
  // Support both locales, including errors persisted before a language switch.
  return /输出被截断|reached the output limit/i.test(text)
    || /stopReason.*length/i.test(text)
    || /\bpi turn ended with length\b/i.test(text)
    || /\bwith length\b/i.test(text);
}

export function errorText(error: unknown): string {
  // Avoid rendering terminal escape codes or credential-shaped text in an Obsidian pane.
  return (error instanceof Error ? error.message : String(error))
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(?:Bearer\s+|api[_ -]?key\s*[:=]\s*)[^\s,"]+/gi, "[redacted]")
    .slice(0, 1200);
}
