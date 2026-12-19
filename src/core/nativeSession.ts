import type { Message } from "./types";
import { SESSION_PROTOCOL } from "./noteHistory";
import type { AgentKind } from "../runtime/runtimeSelection";
import type { TurnRequest, TurnResult } from "../runtime/runTurn";

export type NativeSessionRecord = {
  messages?: Message[];
  runtimeSessions?: Partial<Record<AgentKind, { id: string; count: number; protocol?: number }>>;
  runtimeSession?: string;
  runtimeAgent?: AgentKind;
  sessionProtocol?: number;
};

/** Resume only a previously persisted binding for this agent and protocol. Never scan CLI history. */
export function resumableNativeSession(record: NativeSessionRecord, agent: AgentKind): string | undefined {
  const mapped = record.runtimeSessions?.[agent];
  if (mapped?.id && mapped.protocol === SESSION_PROTOCOL) return mapped.id;
  if (record.sessionProtocol === SESSION_PROTOCOL && record.runtimeSession && (record.runtimeAgent ?? "pi") === agent)
    return record.runtimeSession;
  return undefined;
}

// A legacy single-engine record has no cursor. Ignore the in-flight turn and
// never infer delivery from an interrupted or failed assistant message.
function lastDelivered(messages: Message[], agent: AgentKind): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]!;
    if (item.role === "assistant" && item.agent === agent && item.status === "done") return i + 1;
  }
  return 0;
}

// Keep the transcript available to the per-turn history tool. Only the last
// missing foreign turn can nominate a native session to supply a summary.
export function conversationContext(record: NativeSessionRecord & { messages: Message[] }, agent: AgentKind):
  Pick<TurnRequest, "history" | "handoffFrom"> {
  const history = record.messages.slice(0, -2);
  let start = 0;
  if (resumableNativeSession(record, agent)) {
    const mapped = record.runtimeSessions?.[agent];
    const count = mapped?.protocol === SESSION_PROTOCOL && mapped.id ? mapped.count : undefined;
    // Older migrations could point at another engine's reply.
    const end = count ? history[count - 1] : undefined;
    start = count === 0 || (count !== undefined && Number.isInteger(count) && end?.role === "assistant"
      && end.agent === agent && end.status === "done") ? count : lastDelivered(history, agent);
  }
  for (let i = history.length - 1; i >= start; i--) {
    const item = history[i]!;
    if (item.role !== "assistant" || !item.agent || item.agent === agent) continue;
    const sessionId = resumableNativeSession(record, item.agent);
    if (sessionId) return { history, handoffFrom: { agent: item.agent, sessionId } };
    break;
  }
  return { history };
}

/**
 * Keep a trusted native ID across stop/error. Drop it only when resume never attached.
 * Scratch/fallback turns that return no ID leave the prior stable binding untouched.
 */
export function applyNativeSession(
  record: NativeSessionRecord,
  agent: AgentKind,
  result: Partial<Pick<TurnResult, "sessionId" | "sessionLost" | "status">>,
  count: number
): void {
  const sessions = record.runtimeSessions ??= {};
  // Preserve a single-engine binding from older records before switching engines.
  const prior = record.runtimeAgent ?? "pi";
  if (record.runtimeSession && record.sessionProtocol === SESSION_PROTOCOL && !sessions[prior])
    sessions[prior] = { id: record.runtimeSession, count: lastDelivered(record.messages?.slice(0, -2) ?? [], prior), protocol: SESSION_PROTOCOL };
  record.runtimeAgent = agent;
  if (result.sessionLost) delete sessions[agent];
  else if (result.sessionId) {
    const old = sessions[agent];
    const previous = old?.id === result.sessionId && old.protocol === SESSION_PROTOCOL ? old.count : 0;
    sessions[agent] = { id: result.sessionId, count: result.status === "done" ? count : previous, protocol: SESSION_PROTOCOL };
  }
  const kept = sessions[agent];
  if (kept?.id && kept.protocol === SESSION_PROTOCOL) {
    record.runtimeSession = kept.id;
    record.sessionProtocol = SESSION_PROTOCOL;
  } else {
    record.runtimeSession = undefined;
    record.sessionProtocol = undefined;
  }
}
