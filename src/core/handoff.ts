import type { AgentKind } from "../runtime/runtimeSelection";
import type { Message } from "./types";

const LIMIT = 8192;
const utf8 = new TextEncoder();

// Steering inserts follow-ups before a reply that already exists. Older
// consecutive user messages may be private annotations, so stop at the ask.
export function firstAsk(history: Message[], replyIndex: number, start = 0, includePersonal = false): number {
  let first = replyIndex - 1;
  if (history[first]?.replyId) {
    while (first > start && history[first - 1]!.replyId === history[replyIndex]!.id && (includePersonal || !history[first - 1]!.personal)) first--;
    return first;
  }
  while (first > start && history[first]!.at > history[replyIndex]!.at &&
    history[first - 1]!.role === "user" && (includePersonal || !history[first - 1]!.personal)) first--;
  return first;
}

// Index the original history snapshot, so the tool and the handoff always agree.
// A missing cursor means the destination has no usable session of its own.
export function buildHandoff(history: Message[], agent: AgentKind, cursor?: number, rebuild = false, includePersonal = false): string | undefined {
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
        for (let j = first; j <= i; j++) if (includePersonal || !history[j]!.personal) indices.push(j);
        foreign = true;
      }
      continue;
    }
    if (reply.status === "error" && !reply.text.trim() && !reply.changes?.length && !reply.editRecord) continue;
    if (reply.background && (includePersonal || !reply.personal)) {
      indices.push(i);
      foreign = true;
      continue;
    }
    const ask = history[i - 1];
    // Agent-started comments have no preceding user ask. Keep them in the
    // visible handoff so another engine can continue the same discussion.
    if (!ask || ask.role !== "user" || (ask.replyId && ask.replyId !== reply.id)) {
      if (reply.personal && !includePersonal) continue;
      if (reply.agent === agent && cursor !== undefined) continue;
      if (reply.agent && reply.agent !== agent) foreign = true;
      indices.push(i);
      continue;
    }
    if (i === (cursor ?? 0) || (ask.personal && !includePersonal)) continue;
    if (reply.agent === agent && cursor !== undefined) continue;
    if (reply.agent && reply.agent !== agent) foreign = true;
    let first = firstAsk(history, i, cursor, includePersonal);
    if (includePersonal) {
      while (first > (cursor ?? 0) && history[first - 1]?.role === "user" && history[first - 1]?.personal) first--;
    }
    for (let j = first; j <= i; j++) if (includePersonal || !history[j]!.personal) indices.push(j);
    if (reply.sourceAttached || reply.changes?.length || reply.editRecord) latestEdit = i;
  }
  if (!indices.length || (!foreign && !rebuild)) return;

  const selected = new Map<number, string>();
  let remaining = LIMIT - utf8.encode(JSON.stringify({ omitted: indices.length, messages: [] })).length;
  function excerpt(text: string, budget: number): string {
    if (utf8.encode(text).length <= budget) return text;
    const chars = [...text];
    let head = "", tail = "";
    let used = utf8.encode("\n…\n").length;
    let i = 0, j = chars.length - 1;
    while (i <= j) {
      const next = i <= j ? chars[i]! : "";
      const size = utf8.encode(next).length;
      if (used + size > budget) break;
      head += next; used += size; i++;
      if (i > j) break;
      const last = chars[j]!;
      const tailSize = utf8.encode(last).length;
      if (used + tailSize > budget) break;
      tail = last + tail; used += tailSize; j--;
    }
    return head + "\n…\n" + tail;
  }
  function add(index: number | undefined, clip = false) {
    if (index === undefined || selected.has(index) || remaining < 1) return;
    const { role, text, agent, status, sourcePath, sourceAttached, changes, editRecord, attachments } = history[index]!;
    const names = attachments?.map(file => file.name).filter(Boolean);
    const pack = (body: string, truncated?: true) => JSON.stringify({
      index, role, text: body, agent, status, sourcePath: sourceAttached ? sourcePath : undefined,
      changes: changes?.map(({ kind, path, oldPath }) => ({ kind, path, oldPath })),
      edit: editRecord && { status: editRecord.status, reverted: editRecord.reverted },
      attachments: names?.length ? names : undefined,
      truncated
    });
    let row = pack(text);
    let size = utf8.encode(row).length + (selected.size ? 1 : 0);
    if (size > remaining) {
      if (!clip) return;
      const overhead = utf8.encode(pack("", true)).length + (selected.size ? 1 : 0);
      const budget = Math.min(remaining, 3600) - overhead;
      if (budget < 8) return;
      row = pack(excerpt(text, budget), true);
      size = utf8.encode(row).length + (selected.size ? 1 : 0);
      if (size > remaining) return;
    }
    remaining -= size;
    selected.set(index, row);
  }
  add(indices.at(-2), true);
  add(indices.at(-1), true);
  add(indices[0]);
  add(latestEdit);
  for (let i = indices.length - 1; i >= 0; i--) add(indices[i]);
  const rows = [...selected].sort(([a], [b]) => a - b).map(([, row]) => row);
  return `{"omitted":${indices.length - rows.length},"messages":[${rows.join(",")}]}`;
}

export function promptWithHandoff(request: { handoff?: string; prompt: string }, tool = "miao_conversation_history"): string {
  if (!request.handoff) return request.prompt;
  return "[Conversation history]\n" + request.handoff + "\n[History tool] " + tool + "\n\n[Current request]\n" + request.prompt;
}
