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

// A background comment can separate the original ask from its reply or steering.
export function commentEditPrompt(history: Message[], reply: Message): string {
  const linked = history.find(item => item.role === "user" && item.replyId === reply.id);
  const ask = linked ?? history[firstAsk(history, history.indexOf(reply))];
  return ask?.role === "user" && !ask.personal && (!ask.replyId || ask.replyId === reply.id) ? ask.text : "";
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
  // The envelope contains escaped JSON, not the raw message bytes.
  const bytes = (value: string) => utf8.encode(JSON.stringify(value)).length - 2;
  function excerpt(text: string, budget: number): string {
    // Only inspect the two ends, in code points, even for a multi-megabyte turn.
    const start = [...text.slice(0, budget)], end = [...text.slice(-budget)];
    const take = (count: number) => start.slice(0, Math.ceil(count / 2)).join("") +
      "\n…\n" + end.slice(end.length - Math.floor(count / 2)).join("");
    let lo = 0, hi = Math.min(text.length, budget);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (bytes(take(mid)) <= budget) lo = mid;
      else hi = mid - 1;
    }
    return take(lo);
  }
  function add(index: number | undefined, clip = false, limit = remaining) {
    if (index === undefined || selected.has(index) || remaining < 1) return;
    const { role, text, agent, status, sourcePath, sourceAttached, changes, editRecord, attachments } = history[index]!;
    const names = attachments?.map(file => file.name).filter(Boolean);
    const metadata = {
      sourcePath: sourceAttached ? sourcePath : undefined,
      changes: changes?.map(({ kind, path, oldPath }) => ({ kind, path, oldPath })),
      edit: editRecord && { status: editRecord.status, reverted: editRecord.reverted },
      attachments: names?.length ? names : undefined
    };
    const pack = (body: string, truncated?: true, compact = false) => JSON.stringify({
      index, role, text: body, agent, status, ...(!compact && metadata), truncated
    });
    // UTF-16 length is a lower bound on the serialized UTF-8 size.
    let row = text.length > limit ? "" : pack(text);
    let size = row ? utf8.encode(row).length + (selected.size ? 1 : 0) : limit + 1;
    if (size > limit) {
      if (!clip) return;
      // Oversized lists of changes or attachments must not displace the actual dialogue.
      const compact = utf8.encode(pack("", true)).length > limit / 2;
      const overhead = utf8.encode(pack("", true, compact)).length + (selected.size ? 1 : 0);
      const budget = limit - overhead;
      if (budget < 8) return;
      row = pack(text.length <= budget && bytes(text) <= budget ? text : excerpt(text, Math.min(budget, 3600)), true, compact);
      size = utf8.encode(row).length + (selected.size ? 1 : 0);
      if (size > limit) return;
    }
    remaining -= size;
    selected.set(index, row);
  }
  // Pack the smaller recent turn first, reserving space if both are large.
  const textSize = (i: number) => bytes(history[i]!.text.slice(0, LIMIT));
  const recent = indices.slice(-2).sort((a, b) => textSize(a) - textSize(b));
  if (recent.length === 2) add(recent[0], true, Math.floor(remaining / 2));
  add(recent.at(-1), true);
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
