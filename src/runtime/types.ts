import type { AgentKind } from "./runtimeSelection";
export type { AgentKind } from "./runtimeSelection";
export type RuntimeEvent =
  | { type: "text" | "thinking"; delta: string }
  | { type: "tool-start"; id: string; name: string; summary: string; target?: string; mutation?: { content: string } | { edits: { oldText: string; newText: string }[] } }
  | { type: "tool-end"; id: string; summary: string; failed: boolean; durationMs?: number }
  | { type: "completed" }
  | { type: "error"; message: string };
export type RuntimeRequest = {
  binary: string; cwd: string; prompt: string; sessionId?: string; sessionDir?: string;
  model?: string; thinking?: string; instructions?: string; images?: string[]; restrictTools?: boolean;
  signal?: AbortSignal; env?: NodeJS.ProcessEnv;
};
export type RuntimeObserver = { event(event: RuntimeEvent): void; session(id: string): void };
export interface RuntimeConnection {
  readonly kind: AgentKind;
  readonly acceptsSteering: boolean;
  run(request: RuntimeRequest, observer: RuntimeObserver): Promise<void>;
  stopAll(): void;
}
