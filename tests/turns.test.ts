import { afterEach, expect, it, vi } from "vitest";
import { LiveChatTimeline } from "../src/runtime/liveChatTimeline";
import { runTurn, type TurnExecutor, type TurnRequest } from "../src/runtime/runTurn";
import { VaultChat } from "../src/core/vaultChatRunner";
import { Comments, mentionsPi, type CommentRepository, type DocExecutor } from "../src/core/comments";
import { makeAnchor } from "../src/core/anchorEngine";
import { message, type ChatSession, type CommentThread } from "../src/core/types";
const request = (sessionId?: string): TurnRequest => ({ prompt: "current question", signal: new AbortController().signal, images: [], instructions: "", sessionId });
afterEach(() => { vi.useRealTimers(); });
it("throttles timeline and keeps tool steps between prose segments", () => {
  vi.useFakeTimers();
  const publish = vi.fn();
  const live = new LiveChatTimeline(publish);
  live.push({ type: "text", delta: "first" });
  live.push({ type: "tool-start", id: "r", name: "read", summary: "a.md" });
  live.push({ type: "tool-start", id: "w", name: "edit", summary: "b.md" });
  live.push({ type: "text", delta: "second" });
  live.push({ type: "tool-end", id: "r", failed: false, summary: "done" });
  vi.advanceTimersByTime(49);
  expect(publish).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish.mock.lastCall).toEqual([
    [{ type: "text", text: "first" }, { type: "tools", steps: [
      { id: "r", name: "read", input: "a.md", failed: false, output: "done", durationMs: undefined },
      { id: "w", name: "edit", input: "b.md" }
    ] }, { type: "text", text: "second" }], "firstsecond"
  ]);
});
it("retries a failed resume once with transcript and keeps new session id", async () => {
  const execute = vi.fn<TurnExecutor>(async (input, observer) => {
    if (input.sessionId) throw new Error("session not found");
    observer.session("new-sid");
    observer.event({ type: "text", delta: "answer" });
  });
  const result = await runTurn(execute, request("old"), [message("user", "earlier request")], vi.fn());
  expect(execute).toHaveBeenCalledTimes(2);
  expect(execute.mock.calls[1]?.[0]).toMatchObject({ sessionId: undefined, prompt: expect.stringContaining("User: earlier request") });
  expect(result).toMatchObject({ status: "done", sessionId: "new-sid", text: "answer" });
});
it("does not replay a resumed turn that already touched tools or a stopped turn", async () => {
  const execute = vi.fn<TurnExecutor>(async (_input, observer) => {
    observer.event({ type: "tool-start", id: "write", name: "write", summary: "note" });
    throw new Error("provider disconnected");
  });
  expect(await runTurn(execute, request("old"), [], () => {})).toMatchObject({ status: "error", error: "provider disconnected" });
  expect(execute).toHaveBeenCalledTimes(1);
  const stopped = vi.fn<TurnExecutor>(async () => { throw new DOMException("stop", "AbortError"); });
  const req = request("old");
  const abort = new AbortController();
  abort.abort();
  expect(await runTurn(stopped, { ...req, signal: abort.signal }, [], () => {})).toMatchObject({ status: "stopped" });
  expect(stopped).toHaveBeenCalledTimes(1);
});
it("queues rather than steering, supports single-item cancel, and ties changes to the active chat", async () => {
  const rows = new Map<string, ChatSession>();
  let release: (() => void) | undefined;
  const turns: TurnRequest[] = [];
  const execute: TurnExecutor = async (input, observer) => {
    turns.push(input);
    if (turns.length === 1) await new Promise<void>(resolve => { release = resolve; });
    observer.session("sid");
    observer.event({ type: "text", delta: "response" });
  };
  const clean = vi.fn(async () => {});
  const chat = new VaultChat({
    list: async () => [], get: async id => rows.get(id),
    save: async session => { rows.set(session.id, structuredClone(session)); },
    delete: async () => []
  }, execute, clean, vi.fn());
  chat.newChat();
  chat.send("first", []);
  chat.toggleAttachNote();
  chat.send("drop", [{ path: "attachments/aa.png", name: "a" }]);
  chat.send("next", [], { path: "note.md", title: "note" });
  chat.cancelQueued(chat.queue[0]!.id);
  await vi.waitFor(() => expect(turns.length).toBe(1));
  chat.fileChanged({ kind: "create", path: "new.md" });
  chat.fileChanged({ kind: "modify", path: "new.md" });
  release?.();
  await vi.waitFor(() => { expect(turns.length).toBe(2); expect(chat.active).toBeUndefined(); });
  expect(clean).toHaveBeenCalledWith("attachments/aa.png");
  expect(turns[1]).toMatchObject({ sessionId: "sid", prompt: expect.stringContaining("note.md") });
  expect(chat.session?.messages[1]?.changes).toEqual([{ kind: "create", path: "new.md" }]);
  expect(chat.session?.messages.filter(item => item.role === "user").map(item => item.text)).toEqual(["first", "next"]);
});
const initial = "head\nold\ntail\n";
function mockComments() {
  let current = initial;
  let stored: CommentThread[] = [];
  let writes = 0;
  const repo: CommentRepository = {
    get: async () => ({ id: "note", threads: stored }),
    save: async (_path, threads) => { stored = structuredClone(threads); },
    rename: async () => {}, delete: async () => []
  };
  const answer = (base: string) => ({ status: "done" as const, text: "done", segments: [], sessionId: "pi", proposed: base.replace("old", "new") });
  const run = vi.fn<DocExecutor>(async ({ base }) => answer(base));
  const update = vi.fn(async (_path: string, edit: (value: string) => string) => {
    const next = edit(current);
    if (next !== current) writes++;
    current = next;
  });
  const cleanup = vi.fn(async () => {});
  const comments = new Comments(repo, { read: async () => current, update }, run, cleanup, vi.fn());
  const draft = () => comments.startDraft(makeAnchor(current, { from: 5, to: 8 })!);
  return { comments, draft, run, answer, update, cleanup, current: () => current, writes: () => writes,
    edit: (value: string) => { current = value; }, saved: () => stored };
}
it("preserves a draft when clearing editor activation and still lets the draft be closed explicitly", async () => {
  const { comments, draft } = mockComments();
  await comments.open("note.md");
  draft();
  const pending = comments.draft;
  expect(pending).toBeDefined();
  comments.select(undefined, { preserveDraft: true });
  expect(comments.draft).toBe(pending);
  comments.select(undefined);
  expect(comments.draft).toBeUndefined();
});
it("recognizes real mentions and keeps unaddressed personal comments local", async () => {
  expect([mentionsPi("@Pi go"), mentionsPi("请 @pi 看看"), mentionsPi("(@PI)")]).toEqual([true, true, true]);
  expect([mentionsPi("x@pi"), mentionsPi("@Pine"), mentionsPi("@@Pi")]).toEqual([false, false, false]);
  const { comments, draft, run, saved } = mockComments();
  await comments.open("note.md");
  draft();
  await comments.send("comment only", []);
  expect(run).not.toHaveBeenCalled();
  expect(saved()[0]?.messages[0]?.text).toBe("comment only");
  await comments.send("请改写", [], comments.selected, { agent: "pi", model: "model-a", thinking: "high" });
  expect(run.mock.calls[0]?.[0].request.runtime).toEqual({ agent: "pi", model: "model-a", thinking: "high" });
});
it("applies without a decision, auto-merges the latest text and safely undoes only the agent's edit", async () => {
  const { comments, draft, run, answer, current, edit, saved, writes } = mockComments();
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => { edit("HEAD\nold\ntail\n"); return answer(base); });
  await comments.send("@Pi rewrite", []);
  const thread = comments.threads[0]!, reply = thread.messages.at(-1)!;
  expect(current()).toBe("HEAD\nnew\ntail\n");
  expect(writes()).toBe(1);
  expect(saved()[0]?.anchor).toMatchObject({ updatedQuote: "new", status: "updatedByAgent" });
  expect(saved()[0]?.messages[1]?.editRecord).toMatchObject({
    base: initial, beforeApply: "HEAD\nold\ntail\n", appliedText: current(), status: "applied", reverted: false, autoMerged: true,
    addedLines: 1, removedLines: 1, diffLines: expect.arrayContaining([{ kind: "remove", lines: ["old\n"] }, { kind: "add", lines: ["new\n"] }])
  });
  edit("HEAD\nnew\nTAIL\n");
  await comments.resolveEdit(thread.id, reply.id, "undo");
  expect(current()).toBe("HEAD\nold\nTAIL\n");
  expect(saved()[0]?.messages[1]?.editRecord?.reverted).toBe(true);
  expect(saved()[0]?.anchor.status).toBe("anchored");
});
it("applies to the originating note after the user switches to a different note", async () => {
  const { comments, draft, run, answer, update, current } = mockComments();
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => { await comments.open("another.md"); return answer(base); });
  await comments.send("@Pi rewrite", []);
  expect(update).toHaveBeenCalledWith("note.md", expect.any(Function));
  expect(current()).toBe("head\nnew\ntail\n");
});
it("does not write into concurrent conflicts, rejects stale overwrite, and supports retry", async () => {
  const { comments, draft, run, answer, current, edit, writes, saved } = mockComments();
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => { edit("head\nmanual\ntail\n"); return answer(base); });
  await comments.send("@Pi rewrite", []);
  const thread = comments.threads[0]!, reply = thread.messages.at(-1)!;
  expect(reply.editRecord).toMatchObject({ status: "conflict", proposed: "head\nnew\ntail\n" });
  await expect(comments.resolveEdit(thread.id, reply.id, "retry")).rejects.toThrow("冲突");
  await expect(comments.resolveEdit(thread.id, reply.id, "overwrite", initial)).rejects.toThrow("有更新");
  expect(writes()).toBe(0);
  expect(current()).toContain("manual");
  edit(initial);
  await comments.resolveEdit(thread.id, reply.id, "retry");
  expect(saved()[0]?.messages[1]?.editRecord?.status).toBe("applied");
  expect(current()).toBe("head\nnew\ntail\n");
  edit("head\nmanual again\ntail\n");
  await expect(comments.resolveEdit(thread.id, reply.id, "undo")).rejects.toThrow("未撤销");
  expect(current()).toContain("manual again");
});
it.each(["overwrite", "keep"] as const)("handles an explicit conflict decision: %s", async action => {
  const { comments, draft, run, answer, current, edit, writes, saved } = mockComments();
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => { edit("head\nmanual\ntail\n"); return answer(base); });
  await comments.send("@Pi rewrite", []);
  const thread = comments.threads[0]!, reply = thread.messages.at(-1)!;
  await comments.resolveEdit(thread.id, reply.id, action, current());
  expect(current()).toContain(action === "keep" ? "manual" : "new");
  expect(writes()).toBe(action === "keep" ? 0 : 1);
  expect(saved()[0]?.messages[1]?.editRecord?.status).toBe(action === "keep" ? "kept" : "applied");
});
it("removes the thread, selection, persisted attachments, and prevents a late Pi completion from writing", async () => {
  const { comments, draft, run, answer, current, cleanup, saved } = mockComments();
  await comments.open("note.md");
  draft();
  let release!: () => void;
  run.mockImplementationOnce(async ({ base }) => { await new Promise<void>(resolve => { release = resolve; }); return answer(base); });
  const sending = comments.send("@Pi rewrite", [{ path: "attachments/a.png", name: "a" }]);
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  const id = comments.selected!;
  const signal = run.mock.calls[0]![0].request.signal;
  await comments.remove(id);
  expect(signal.aborted).toBe(true);
  expect(comments.selected).toBeUndefined();
  expect(comments.threads).toEqual([]);
  expect(cleanup).toHaveBeenCalledWith("attachments/a.png");
  release();
  await sending;
  expect(comments.active.has(id)).toBe(false);
  expect(saved()).toEqual([]);
  expect(current()).toBe(initial);
});
