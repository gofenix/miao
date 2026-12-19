import { SESSION_PROTOCOL } from "./noteHistory";
import type { AgentKind } from "../runtime/runtimeSelection";
import type { TurnResult } from "../runtime/runTurn";

export type NativeSessionRecord = {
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

/**
 * Keep a trusted native ID across stop/error. Drop it only when resume never attached.
 * Scratch/fallback turns that return no ID leave the prior stable binding untouched.
 */
export function applyNativeSession(
  record: NativeSessionRecord,
  agent: AgentKind,
  result: Pick<TurnResult, "sessionId" | "sessionLost">,
  count: number
): void {
  const sessions = record.runtimeSessions ??= {};
  // Preserve a single-engine binding from older records before switching engines.
  const prior = record.runtimeAgent ?? "pi";
  if (record.runtimeSession && record.sessionProtocol === SESSION_PROTOCOL && !sessions[prior])
    sessions[prior] = { id: record.runtimeSession, count, protocol: SESSION_PROTOCOL };
  record.runtimeAgent = agent;
  if (result.sessionLost) delete sessions[agent];
  else if (result.sessionId) sessions[agent] = { id: result.sessionId, count, protocol: SESSION_PROTOCOL };
  const kept = sessions[agent];
  if (kept?.id && kept.protocol === SESSION_PROTOCOL) {
    record.runtimeSession = kept.id;
    record.sessionProtocol = SESSION_PROTOCOL;
  } else {
    record.runtimeSession = undefined;
    record.sessionProtocol = undefined;
  }
}
