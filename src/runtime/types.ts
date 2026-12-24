import type { AgentKind } from "./runtimeSelection";
export type { AgentKind } from "./runtimeSelection";
export type RuntimeEvent =
  | { type: "text" | "thinking"; delta: string }
  | { type: "tool-start"; id: string; name: string; server?: string; summary: string; target?: string; mutation?: { content: string } | { edits: { oldText: string; newText: string }[] } }
  | { type: "tool-end"; id: string; summary: string; failed: boolean; durationMs?: number }
  | { type: "file-change"; target: string; mutation: { content: string } | { patch: string } }
  | { type: "status"; label: string }
  | { type: "retry" }
  | { type: "completed" }
  | { type: "error"; message: string };
export type Steering = { latestMessageId?: string; used?: boolean; send?: (text: string) => Promise<void> };
export type RuntimeRequest = {
  fullAccess?: boolean;
  onWaiting?: (waiting: boolean) => void;
  steering?: Steering;
  scratch?: boolean; binary: string; cwd: string; prompt: string; handoff?: string; sessionId?: string; sessionDir?: string;
  model?: string; thinking?: string; instructions?: string; images?: string[];
  /** Human-facing partner name used in runtime error copy. */
  partner?: string;
  /** Ephemeral per-turn MCP config (Claude). Never writes user global config. */
  mcpConfigFile?: string;
  /** Ephemeral Pi extension that registers the history MCP server. */
  piExtension?: string;
  signal?: AbortSignal; env?: NodeJS.ProcessEnv;
};
export type RuntimeObserver = { event(event: RuntimeEvent): void; session(id: string): void };
export interface RuntimeConnection {
  readonly kind: AgentKind;
  readonly acceptsSteering: boolean;
  run(request: RuntimeRequest, observer: RuntimeObserver): Promise<void>;
  stopAll(): void;
}
