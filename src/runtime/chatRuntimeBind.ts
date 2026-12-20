import type { ChatSession } from "../core/types";
import type { AgentKind, RuntimeChoice } from "./runtimeSelection";

export function supportsSteer(agent: AgentKind, sessionId?: string): boolean {
  return agent !== "agy" && agent !== "opencode" && !sessionId?.startsWith("acp:");
}

export function choiceEquals(a: RuntimeChoice, b: RuntimeChoice): boolean {
  return a.agent === b.agent && a.model === b.model && a.thinking === b.thinking;
}

/** Resolve the next-message selector for a session without reading the live runner agent. */
export function resolveSessionRuntimeChoice(
  session: ChatSession | undefined,
  options: {
    enabled: Partial<Record<AgentKind, boolean>>;
    entryChoice: RuntimeChoice;
    choiceFor: (agent: AgentKind) => RuntimeChoice;
  }
): RuntimeChoice {
  if (!session) return options.entryChoice;
  const stored = session.runtimeChoice;
  if (stored && options.enabled[stored.agent] !== false) return { ...stored };
  if (session.runtimeAgent && options.enabled[session.runtimeAgent] !== false) {
    const remembered = session.runtimeChoices?.[session.runtimeAgent];
    if (remembered) return { agent: session.runtimeAgent, ...remembered };
    return options.choiceFor(session.runtimeAgent);
  }
  return options.entryChoice;
}

/** Bind chatRuntime to session identity — only re-apply when the open session changes. */
export class ChatRuntimeBinder {
  private boundId?: string;
  applying = false;
  constructor(
    private readonly readSession: () => ChatSession | undefined,
    private readonly resolve: (session: ChatSession | undefined) => RuntimeChoice,
    private readonly apply: (choice: RuntimeChoice) => void,
    private readonly current: () => RuntimeChoice
  ) {}
  /** Call on every chat.publish; no-ops while the same session stays open. */
  sync(): void {
    if (this.applying) return;
    const session = this.readSession();
    const id = session?.id;
    if (id === this.boundId) return;
    this.boundId = id;
    const next = this.resolve(session);
    if (choiceEquals(this.current(), next)) return;
    this.applying = true;
    try { this.apply(next); }
    finally { this.applying = false; }
  }
  /** Force rebind (e.g. after newChat already applied entry defaults). */
  bind(id: string | undefined): void {
    this.boundId = id;
  }
  get sessionId(): string | undefined {
    return this.boundId;
  }
}
