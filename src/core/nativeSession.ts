import { buildHandoff } from "./handoff";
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

function delivered(result: { status?: Message["status"]; text?: string }): boolean {
  return result.status === "done" || (result.status === "stopped" && !!result.text?.trim());
}

// A legacy single-engine record has no cursor. Ignore the in-flight turn.
function lastDelivered(messages: Message[], agent: AgentKind): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]!;
    if (item.role === "assistant" && item.agent === agent && !item.background && delivered(item)) return i + 1;
  }
  return 0;
}

function deliveryCursor(record: NativeSessionRecord, history: Message[], agent: AgentKind): number {
  const binding = record.runtimeSessions?.[agent];
  const count = binding?.protocol === SESSION_PROTOCOL && binding.id ? binding.count : undefined;
  // Older migrations could point at another engine's reply.
  const end = count ? history[count - 1] : undefined;
  return count === 0 || (count !== undefined && Number.isInteger(count) && end?.role === "assistant"
    && end.agent === agent && !end.background && delivered(end)) ? count : lastDelivered(history, agent);
}

function invalidate(record: NativeSessionRecord, agent: AgentKind) {
  delete record.runtimeSessions?.[agent];
  if ((record.runtimeAgent ?? "pi") === agent) {
    record.runtimeSession = undefined;
    record.sessionProtocol = undefined;
  }
}

export function changeHistory(record: NativeSessionRecord & { messages: Message[] }, index: number, removed: boolean) {
  const agents = new Set(Object.keys(record.runtimeSessions ?? {}) as AgentKind[]);
  if (record.runtimeSession) agents.add(record.runtimeAgent ?? "pi");
  for (const agent of agents) {
    const binding = record.runtimeSessions?.[agent];
    const count = deliveryCursor(record, record.messages, agent);
    if (index >= count) continue;
    if (!record.messages[index]!.personal) invalidate(record, agent);
    else if (removed && binding) binding.count = count - 1;
  }
}

export function conversationContext(record: NativeSessionRecord & { messages: Message[] }, agent: AgentKind, includePersonal = false):
  Pick<TurnRequest, "history" | "handoff"> {
  const history = record.messages.slice(0, -2);
  const start = resumableNativeSession(record, agent) ? deliveryCursor(record, history, agent) : 0;
  // A read-only check can finish while a native reply is streaming. It is
  // inserted before that reply in the UI, but was never sent to the CLI.
  let cursor = start;
  const last = history[start - 1];
  if (last?.role === "assistant" && !last.background) {
    for (let i = start - 2; i >= 0; i--) {
      const item = history[i]!;
      if (item.backgroundDuring === last.id) cursor = i;
      else if (item.replyId !== last.id) break;
    }
  }
  if (cursor === history.length) return { history };
  // No confirmed delivery (including a new ID with no output): rebuild once from visible history.
  const handoff = buildHandoff(history, agent, cursor || undefined, !start, includePersonal);
  return handoff ? { history, handoff } : { history };
}

/**
 * Keep a trusted native ID across stop/error. Drop it only when resume never attached.
 * Scratch/fallback turns that return no ID leave the prior stable binding untouched.
 */
export function applyNativeSession(
  record: NativeSessionRecord,
  agent: AgentKind,
  result: Partial<Pick<TurnResult, "sessionId" | "sessionLost" | "status" | "text">>,
  count: number
): void {
  const sessions = record.runtimeSessions ??= {};
  // Preserve a single-engine binding from older records before switching engines.
  const prior = record.runtimeAgent ?? "pi";
  if (record.runtimeSession && record.sessionProtocol === SESSION_PROTOCOL && !sessions[prior])
    sessions[prior] = { id: record.runtimeSession, count: lastDelivered(record.messages?.slice(0, -2) ?? [], prior), protocol: SESSION_PROTOCOL };
  record.runtimeAgent = agent;
  if (result.sessionLost) invalidate(record, agent);
  else if (result.sessionId) {
    const old = sessions[agent];
    const previous = old?.id === result.sessionId && old.protocol === SESSION_PROTOCOL ? old.count : 0;
    const received = delivered(result);
    sessions[agent] = { id: result.sessionId, count: received ? count : previous, protocol: SESSION_PROTOCOL };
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
