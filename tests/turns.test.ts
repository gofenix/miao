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
function mockComments() {
  let current = "head\nold\ntail\n";
  let stored: CommentThread[] = [];
  const repo: CommentRepository = {
    get: async () => ({ id: "note", threads: stored }),
    save: async (_path, threads) => { stored = structuredClone(threads); },
    rename: async () => {}, delete: async () => []
  };
  const run = vi.fn<DocExecutor>(async ({ base }) => ({ status: "done", text: "done", segments: [], sessionId: "pi", proposed: base.replace("old", "new") }));
  const replace = vi.fn((_path, expected: string, edit: { from: number; to: number; text: string }) => {
    if (expected !== current) return false;
    current = current.slice(0, edit.from) + edit.text + current.slice(edit.to);
    return true;
  });
  const comments = new Comments(repo, { read: async () => current, replace }, run, async () => {}, vi.fn());
  return { comments, run, replace, current: () => current, edit: (value: string) => { current = value; }, saved: () => stored };
}
it("recognizes @Pi as a true mention and leaves plain comments local", async () => {
  expect([mentionsPi("@Pi go"), mentionsPi("请 @pi 看看"), mentionsPi("(@PI)")]).toEqual([true, true, true]);
  expect([mentionsPi("x@pi"), mentionsPi("@Pine"), mentionsPi("@@Pi")]).toEqual([false, false, false]);
  const { comments, current, run, saved } = mockComments();
  await comments.open("note.md");
  comments.startDraft(makeAnchor(current(), { from: 5, to: 8 })!, false);
  await comments.send("comment only", []);
  expect(run).not.toHaveBeenCalled();
  expect(saved()[0]?.messages[0]?.text).toBe("comment only");
});
it("merges against the latest buffer, preserves unrelated edits, and saves the updated anchor", async () => {
  const { comments, current, replace, edit, saved } = mockComments();
  await comments.open("note.md");
  comments.startDraft(makeAnchor(current(), { from: 5, to: 8 })!, true);
  await comments.send("@Pi rewrite", []);
  const thread = comments.threads[0]!;
  expect(thread.proposal).toEqual({ base: "head\nold\ntail\n", proposed: "head\nnew\ntail\n" });
  edit("HEAD\nold\ntail\n");
  await comments.disposition(thread.id, "apply");
  expect(current()).toBe("HEAD\nnew\ntail\n");
  expect(replace).toHaveBeenCalledWith("note.md", "HEAD\nold\ntail\n", { from: 5, to: 8, text: "new" });
  expect(saved()[0]?.anchor).toMatchObject({ updatedQuote: "new", status: "updatedByAgent" });
  expect(saved()[0]?.proposal).toBeUndefined();
});
it("refuses silent conflict or stale overwrite, and allows keeping current", async () => {
  const { comments, current, replace, edit } = mockComments();
  await comments.open("note.md");
  comments.startDraft(makeAnchor(current(), { from: 5, to: 8 })!, true);
  await comments.send("@Pi rewrite", []);
  const id = comments.threads[0]!.id;
  const before = current();
  edit("head\nmanual\ntail\n");
  await expect(comments.disposition(id, "apply")).rejects.toThrow("冲突");
  await expect(comments.disposition(id, "overwrite", before)).rejects.toThrow("有更新");
  expect(replace).not.toHaveBeenCalled();
  await comments.disposition(id, "keep");
  expect(current()).toContain("manual");
  expect(comments.threads[0]?.proposal).toBeUndefined();
});


it("does not apply a proposal replaced after the Diff opened", async () => {
  const { comments, current, replace } = mockComments();
  await comments.open("note.md");
  comments.startDraft(makeAnchor(current(), { from: 5, to: 8 })!, true);
  await comments.send("@Pi rewrite", []);
  const thread = comments.threads[0]!;
  const reviewed = thread.proposal;
  thread.proposal = { base: current(), proposed: current().replace("old", "different") };
  await expect(comments.disposition(thread.id, "apply", current(), reviewed)).rejects.toThrow("提案已被替换");
  expect(replace).not.toHaveBeenCalled();
});
