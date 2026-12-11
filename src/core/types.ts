import type { LineChange } from "./lineDiff";
import type { AgentKind, RuntimeChoice } from "../runtime/runtimeSelection";
export type Range = { from: number; to: number };
export type AnchorStatus = "anchored" | "updatedByAgent" | "ambiguous" | "orphaned";
export type AnchorTarget = "body" | "title";
export type TextAnchor = { quote: string; prefix: string; suffix: string; offsetHint: number; status: AnchorStatus; updatedQuote?: string; target?: AnchorTarget };
export type Shape = "minimized" | "collapsed" | "expanded" | "docked";
export type Attachment = { path: string; name: string };
export type ToolStep = { id: string; name: string; input: string; target?: string; output?: string; failed?: boolean; durationMs?: number };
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
export type Message = {
  id: string; role: "user" | "assistant"; text: string; at: number;
  attachments?: Attachment[]; segments?: LiveChatSegment[]; changes?: FileChange[];
  agent?: AgentKind; sourcePath?: string; durationMs?: number; editRecord?: CommentEditRecord; fileUndo?: FileUndo[];
  status?: "done" | "stopped" | "error"; error?: string;
};
export type ChatSession = { id: string; title: string; updatedAt: number; runtimeSession?: string; runtimeAgent?: AgentKind; messages: Message[] };
export type ChatEntry = Pick<ChatSession, "id" | "title" | "updatedAt">;
export type CommentThread = {
  id: string; anchor: TextAnchor; messages: Message[]; runtimeSession?: string; runtimeAgent?: AgentKind;
  resolvedAt?: number;
  proposal?: { base: string; proposed: string };
};
export type NoteComments = { id: string; threads: CommentThread[] };
export type NoteContext = { path: string; title: string; metadata?: unknown };
export type QueuedFollowUp = { id: string; text: string; attachments: Attachment[]; note?: NoteContext; sourcePath?: string; runtime?: RuntimeChoice };
export function uid(): string { return globalThis.crypto.randomUUID(); }
export function message(role: Message["role"], text: string, attachments?: Attachment[]): Message {
  return { id: uid(), role, text, at: Date.now(), attachments };
}
export function errorText(error: unknown): string {
  // Avoid rendering terminal escape codes or credential-shaped text in an Obsidian pane.
  return (error instanceof Error ? error.message : String(error))
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(?:Bearer\s+|api[_ -]?key\s*[:=]\s*)[^\s,"]+/gi, "[redacted]")
    .slice(0, 1200);
}
