import type { AgentKind } from "../runtime/runtimeSelection";
import type { Message } from "./types";

const LIMIT = 8192;
const utf8 = new TextEncoder();

// Steering inserts follow-ups before a reply that already exists. Older
// consecutive user messages may be private annotations, so stop at the ask.
export function firstAsk(history: Message[], replyIndex: number, start = 0): number {
  let first = replyIndex - 1;
  if (history[first]?.replyId) {
    while (first > start && history[first - 1]!.replyId === history[replyIndex]!.id && !history[first - 1]!.personal) first--;
    return first;
  }
  while (first > start && history[first]!.at > history[replyIndex]!.at &&
    history[first - 1]!.role === "user" && !history[first - 1]!.personal) first--;
  return first;
}

// Index the original history snapshot, so the tool and the handoff always agree.
// A missing cursor means the destination has no usable session of its own.
export function buildHandoff(history: Message[], agent: AgentKind, cursor?: number, rebuild = false): string | undefined {
  const indices: number[] = [];
  let foreign = false, latestEdit: number | undefined;
  for (let i = cursor ?? 0; i < history.length; i++) {
    const reply = history[i]!;
    if (reply.role === "user") {
      if (!reply.replyId) continue;
      // A deleted answer leaves its sent questions independent of the following turn.
      const first = i;
      while (history[i + 1]?.replyId === reply.replyId) i++;
      if (history[i + 1]?.id !== reply.replyId) {
        for (let j = first; j <= i; j++) if (!history[j]!.personal) indices.push(j);
        foreign = true;
      }
      continue;
    }
    if (reply.status === "error" && !reply.text.trim() && !reply.changes?.length && !reply.editRecord) continue;
    if (reply.background && !reply.personal) {
      indices.push(i);
      foreign = true;
      continue;
    }
    const ask = history[i - 1];
    // Agent-started comments have no preceding user ask. Keep them in the
    // visible handoff so another engine can continue the same discussion.
    if (!ask || ask.role !== "user" || (ask.replyId && ask.replyId !== reply.id)) {
      if (reply.personal) continue;
      if (reply.agent === agent && cursor !== undefined) continue;
      if (reply.agent && reply.agent !== agent) foreign = true;
      indices.push(i);
      continue;
    }
    if (i === (cursor ?? 0) || ask.personal) continue;
    if (reply.agent === agent && cursor !== undefined) continue;
    if (reply.agent && reply.agent !== agent) foreign = true;
    const first = firstAsk(history, i, cursor);
    for (let j = first; j <= i; j++) indices.push(j);
    if (reply.sourceAttached || reply.changes?.length || reply.editRecord) latestEdit = i;
  }
  if (!indices.length || (!foreign && !rebuild)) return;

  const selected = new Map<number, string>();
  let remaining = LIMIT - utf8.encode(JSON.stringify({ omitted: indices.length, messages: [] })).length;
  function add(index: number | undefined) {
    if (index === undefined || selected.has(index) || remaining < 1) return;
    const { role, text, agent, status, sourcePath, sourceAttached, changes, editRecord } = history[index]!;
    if (text.length > remaining) return;
    const row = JSON.stringify({ index, role, text, agent, status, sourcePath: sourceAttached ? sourcePath : undefined,
      changes: changes?.map(({ kind, path, oldPath }) => ({ kind, path, oldPath })),
      edit: editRecord && { status: editRecord.status, reverted: editRecord.reverted } });
    const size = utf8.encode(row).length + (selected.size ? 1 : 0);
    if (size > remaining) return;
    remaining -= size;
    selected.set(index, row);
  }
  add(indices.at(-2));
  add(indices.at(-1));
  add(indices[0]);
  add(latestEdit);
  for (let i = indices.length - 1; i >= 0; i--) add(indices[i]);
  const rows = [...selected].sort(([a], [b]) => a - b).map(([, row]) => row);
  return `{"omitted":${indices.length - rows.length},"messages":[${rows.join(",")}]}`;
}

export function promptWithHandoff(request: { handoff?: string; prompt: string }, tool = "miao_conversation_history"): string {
  if (!request.handoff) return request.prompt;
  return "【对话历史】\n" + request.handoff + "\n【历史查询工具】" + tool + "\n\n【本轮请求】\n" + request.prompt;
}
