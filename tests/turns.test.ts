import { afterEach, expect, it, vi } from "vitest";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { SESSION_PROTOCOL } from "../src/core/noteHistory";
import { LiveChatTimeline } from "../src/runtime/liveChatTimeline";
import { runTurn, type TurnExecutor, type TurnRequest } from "../src/runtime/runTurn";
import { VaultChat } from "../src/core/vaultChatRunner";
import { canUndoEdit, Comments, mentionsPi, type CommentRepository, type DocExecutor } from "../src/core/comments";
import { makeAnchor } from "../src/core/anchorEngine";
import { noteTitle, titleRenamePath } from "../src/core/noteTitle";
import { waitingForResponse, message, type ChatSession, type CommentThread } from "../src/core/types";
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
it("reports a failed resume without opening a new session or replaying the turn", async () => {
  const execute = vi.fn<TurnExecutor>(async (input, observer) => {
    if (input.sessionId) throw new Error("session not found");
    observer.session("new-sid");
    observer.event({ type: "text", delta: "answer" });
  });
  const result = await runTurn(execute, request("old"), vi.fn());
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[0]?.[0]).toMatchObject({ sessionId: "old", prompt: "current question" });
  expect(result).toMatchObject({ status: "error", sessionLost: true, sessionId: undefined });
  expect(result.error).toContain("无法继续上次原生会话");
  expect(result.error).toContain("未自动开启新会话");
});
it("does not replay a resumed turn that already touched tools or a stopped turn", async () => {
  const execute = vi.fn<TurnExecutor>(async (_input, observer) => {
    observer.event({ type: "tool-start", id: "write", name: "write", summary: "note" });
    throw new Error("provider disconnected");
  });
  const failed = await runTurn(execute, request("old"), () => {});
  expect(failed).toMatchObject({ status: "error" });
  expect(failed.error).toContain("provider disconnected");
  expect(execute).toHaveBeenCalledTimes(1);
  const stopped = vi.fn<TurnExecutor>(async () => { throw new DOMException("stop", "AbortError"); });
  const req = request("old");
  const abort = new AbortController();
  abort.abort();
  expect(await runTurn(stopped, { ...req, signal: abort.signal }, () => {})).toMatchObject({ status: "stopped" });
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
  expect(chat.attachNote).toBe(true);
  chat.newChat();
  chat.send("first", [], { path: "first.md", title: "first" });
  chat.toggleAttachNote();
  expect(chat.attachNote).toBe(false);
  chat.send("drop", [{ path: "attachments/aa.png", name: "a" }], { path: "excluded.md", title: "excluded" });
  expect(chat.queue[0]?.note).toBeUndefined();
  chat.toggleAttachNote();
  chat.send("next", [], { path: "note.md", title: "note" });
  chat.cancelQueued(chat.queue[0]!.id);
  await vi.waitFor(() => expect(turns.length).toBe(1));
  expect(turns[0]?.prompt).toBe("first");
  const first = chat.session!.messages.at(-1)!;
  const before = JSON.stringify(first);
  turns[0]!.onWaiting!(true);
  expect(first[waitingForResponse]).toBe(true);
  expect(JSON.stringify(first)).toBe(before);
  expect(structuredClone(first)[waitingForResponse]).toBeUndefined();
  chat.fileChanged({ kind: "create", path: "new.md" });
  chat.fileChanged({ kind: "modify", path: "new.md" });
  release?.();
  await vi.waitFor(() => { expect(turns.length).toBe(2); expect(chat.active).toBeUndefined(); });
  expect(first[waitingForResponse]).toBeUndefined();
  turns[0]!.onWaiting!(true);
  expect(first[waitingForResponse]).toBeUndefined();
  expect(clean).toHaveBeenCalledWith("attachments/aa.png");
  expect(turns[1]).toMatchObject({ sessionId: "sid", prompt: "next" });
  expect(chat.session?.messages[1]?.changes).toEqual([{ kind: "create", path: "new.md" }]);
  expect(chat.session?.messages.filter(item => item.role === "user").map(item => item.text)).toEqual(["first", "next"]);
});
const initial = "head\nold\ntail\n";
function mockComments(start = initial) {
  let current = start;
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
  const cleanup = vi.fn(async () => {}), onReply = vi.fn(), onApplied = vi.fn();
  const comments = new Comments(repo, {
    read: async () => current, update, readTitle: async path => noteTitle(path), renameTitle: async (path, before, after) => titleRenamePath(path, before, after)
  }, run, cleanup, vi.fn(), undefined, undefined, onReply, onApplied);
  const draft = () => comments.startDraft(makeAnchor(current, { from: 5, to: 8 })!);
  return { comments, draft, run, answer, update, cleanup, onReply, onApplied, current: () => current, writes: () => writes,
    edit: (value: string) => { current = value; }, saved: () => stored };
}
it.each(["new", "human and new"])("keeps a draft until the same passage is rewritten as %s", async revised => {
  const { comments, draft, run, edit, answer, saved, current } = mockComments();
  await comments.open("note.md");
  draft();
  const human = initial.replace("old", "human");
  const proposed = initial.replace("old", "new");
  run.mockImplementationOnce(async ({ base }) => { edit(human); return answer(base); });
  await comments.send("rewrite", [], undefined, cc);
  const id = comments.selected!;
  await comments.send("what changed?", [], id, cc);
  expect(run.mock.calls[1]![0]).toMatchObject({ base: human, draft: { body: proposed }, request: { prompt: "what changed?" } });
  expect(current()).toBe(human);
  expect(saved()[0]?.messages[1]?.editRecord?.status).toBe("conflict");
  const final = initial.replace("old", revised);
  run.mockImplementationOnce(async ({ base }) => ({ ...answer(base), proposed: final }));
  await comments.send("use it", [], id, cc);
  expect(current()).toBe(final);
  expect(saved()[0]?.messages[1]?.editRecord).toMatchObject({ status: "kept", proposed });
  await comments.resolveEdit(id, comments.threads[0]!.messages.at(-1)!.id, "undo");
  expect(current()).toBe(human);
  comments.dispose();
});

it("preserves a draft when clearing editor activation and still lets the draft be closed explicitly", async () => {
  const { comments, draft } = mockComments();
  await comments.open("note.md");
  draft();
  const pending = comments.draft;
  expect(pending).toBeDefined();
  comments.select(undefined);
  expect(comments.draft).toBe(pending);
  comments.closeDraft();
  expect(comments.draft).toBeUndefined();
});
it("resolves and reopens a comment without discarding its reply or undo record", async () => {
  const { comments, draft, saved, current } = mockComments();
  await comments.open("note.md");
  draft();
  await comments.send("@Pi rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
  const { id, messages } = comments.threads[0]!;
  const reply = messages.at(-1)!;
  await comments.setResolved(id, true);
  expect(comments.selected).toBeUndefined();
  expect(saved()[0]).toMatchObject({ id, resolvedAt: expect.any(Number), messages });
  await expect(comments.send("closed", [], id)).rejects.toThrow("重新打开");
  await comments.resolveEdit(id, reply.id, "undo");
  expect(current()).toBe(initial);
  expect(saved()[0]?.resolvedAt).toBeDefined();
  await comments.setResolved(id, false);
  expect(comments.selected).toBe(id);
  expect(saved()[0]?.resolvedAt).toBeUndefined();
  expect(saved()[0]?.messages.at(-1)?.editRecord?.reverted).toBe(true);
});
it("cannot resolve a comment while the agent or undo is updating it", async () => {
  const { comments, draft, run, answer, update, saved } = mockComments();
  await comments.open("note.md");
  let release!: () => void;
  run.mockImplementationOnce(async ({ base }) => { await new Promise<void>(done => { release = done; }); return answer(base); });
  draft();
  const sending = comments.send("@Pi rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  const id = comments.selected!;
  await expect(comments.setResolved(id, true)).rejects.toThrow("还有操作在进行");
  release();
  await sending;
  update.mockImplementationOnce(async () => { await new Promise<void>(done => { release = done; }); });
  const undo = comments.resolveEdit(id, comments.threads[0]!.messages.at(-1)!.id, "undo");
  await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
  await expect(comments.setResolved(id, true)).rejects.toThrow("还有操作在进行");
  release();
  await undo;
  expect(saved()[0]?.resolvedAt).toBeUndefined();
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
  await comments.send("@Pi rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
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
it("merges body changes and appended text with a deleted preamble and EOF padding, then undoes only the agent edit", async () => {
  const preamble = "intro\nold header\n";
  const body = "first paragraph\nunchanged\nsecond paragraph\nfooter\n";
  const { comments, draft, run, current, edit } = mockComments(preamble + body);
  await comments.open("note.md");
  draft();
  const human = body + "\n\n";
  const rewritten = body.replace("first", "1st").replace("second", "2nd") + "appendix\n";
  run.mockImplementationOnce(async () => {
    edit(human);
    return { status: "done", text: "done", segments: [], proposed: preamble + rewritten };
  });
  await comments.send("rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
  const thread = comments.threads[0]!, reply = thread.messages.at(-1)!;
  expect(current()).toBe(rewritten + "\n\n");
  expect(reply.editRecord).toMatchObject({ status: "applied", autoMerged: true, beforeApply: human });
  edit(current().replace("unchanged", "later human edit"));
  await comments.resolveEdit(thread.id, reply.id, "undo");
  expect(current()).toBe(human.replace("unchanged", "later human edit"));
  expect(reply.editRecord?.reverted).toBe(true);
});
it("applies to the originating note after the user switches to a different note", async () => {
  const { comments, draft, run, answer, update, current } = mockComments();
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => { await comments.open("another.md"); return answer(base); });
  await comments.send("@Pi rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
  expect(update).toHaveBeenCalledWith("note.md", expect.any(Function));
  expect(current()).toBe("head\nnew\ntail\n");
});
it("does not write into concurrent conflicts, rejects stale overwrite, and supports retry", async () => {
  const { comments, draft, run, answer, current, edit, writes, saved } = mockComments();
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => { edit("head\nmanual\ntail\n"); return answer(base); });
  await comments.send("@Pi rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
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
  await comments.send("@Pi rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
  const thread = comments.threads[0]!, reply = thread.messages.at(-1)!;
  await comments.resolveEdit(thread.id, reply.id, action, current());
  expect(current()).toContain(action === "keep" ? "manual" : "new");
  expect(writes()).toBe(action === "keep" ? 0 : 1);
  expect(saved()[0]?.messages[1]?.editRecord?.status).toBe(action === "keep" ? "kept" : "applied");
});
it.each(["retry", "overwrite", "keep"] as const)("records only a successful manual %s without notifying twice", async action => {
  const { comments, draft, run, answer, edit, current, onReply, onApplied } = mockComments();
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => { edit(base.replace("old", "manual")); return answer(base); });
  await comments.send("rewrite", [], undefined, { agent: "codex", model: "", thinking: "" });
  const thread = comments.threads[0]!, reply = thread.messages.at(-1)!;
  expect(onApplied).not.toHaveBeenCalled();
  if (action === "retry") edit(initial);
  await comments.resolveEdit(thread.id, reply.id, action, current());
  expect(onReply).toHaveBeenCalledTimes(1);
  if (action === "keep") return expect(onApplied).not.toHaveBeenCalled();
  expect(onApplied).toHaveBeenCalledWith("note.md", thread, reply);
  await comments.resolveEdit(thread.id, reply.id, action, current());
  await comments.resolveEdit(thread.id, reply.id, "undo");
  expect(onApplied).toHaveBeenCalledTimes(1);
});

it("overwrite keeps a non-overlapping human hunk while taking AI on the conflict", async () => {
  const start = "head\nold\ntail\nextra\n";
  const { comments, draft, run, current, edit } = mockComments(start);
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => {
    edit("head\nmanual\ntail\nextra-human\n");
    return { status: "done" as const, text: "done", segments: [], sessionId: "pi", proposed: base.replace("old", "new") };
  });
  await comments.send("@Pi rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
  const thread = comments.threads[0]!, reply = thread.messages.at(-1)!;
  expect(reply.editRecord?.status).toBe("conflict");
  await comments.resolveEdit(thread.id, reply.id, "overwrite", current());
  expect(current()).toContain("new");
  expect(current()).toContain("extra-human");
});
it("removes the thread, selection, persisted attachments, and prevents a late Pi completion from writing", async () => {
  const { comments, draft, run, answer, current, cleanup, saved } = mockComments();
  await comments.open("note.md");
  draft();
  let release!: () => void;
  run.mockImplementationOnce(async ({ base }) => { await new Promise<void>(resolve => { release = resolve; }); return answer(base); });
  const sending = comments.send("@Pi rewrite", [{ path: "attachments/a.png", name: "a" }], undefined, { agent: "pi", model: "", thinking: "" });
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

function mockTitleComments(withBody = false, vaultEvent = true) {
  const original = "folder/Old title.md", renamed = "folder/New title.md";
  const files = new Map([[original, initial]]);
  const sidecars = new Map<string, CommentThread[]>();
  const moveSidecar = vi.fn(async (from: string, to: string) => {
    sidecars.set(to, sidecars.get(from)!);
    sidecars.delete(from);
  });
  const update = vi.fn(async (path: string, transform: (text: string) => string) => {
    files.set(path, transform(files.get(path)!));
  });
  const rename = vi.fn(async (path: string, before: string, after: string) => {
    const next = titleRenamePath(path, before, after);
    if (files.has(next)) throw new Error("同名笔记已存在");
    files.set(next, files.get(path)!);
    files.delete(path);
    if (vaultEvent) await comments.rename(path, next);
    return next;
  });
  const run = vi.fn<DocExecutor>(async ({ base }) => ({
    status: "done", text: "done", segments: [], proposedTitle: "New title", proposed: withBody ? base.replace("old", "new") : undefined
  }));
  const comments = new Comments({
    get: async path => ({ id: "note", threads: sidecars.get(path) ?? [] }),
    save: async (path, threads) => { sidecars.set(path, structuredClone(threads)); },
    rename: moveSidecar, delete: async () => []
  }, { read: async path => files.get(path)!, readTitle: async path => noteTitle(path), update, renameTitle: rename }, run, vi.fn(), vi.fn());
  const send = async () => {
    await comments.open(original);
    comments.startDraft(makeAnchor("Old title", { from: 0, to: 3 }, "title")!);
    await comments.send("@Pi 改标题", [], undefined, { agent: "pi", model: "", thinking: "" });
    const thread = comments.threads[0]!;
    const reply = thread.messages[1]!;
    return { thread, reply, undo: () => comments.resolveEdit(thread.id, reply.id, "undo") };
  };
  return { comments, original, renamed, files, sidecars, update, rename, moveSidecar, send, run };
}

it.each([true, false])("renames a title in place, migrates comments once, and undoes without writing body (vault event: %s)", async vaultEvent => {
  const { comments, original, renamed, files, sidecars, update, rename, moveSidecar, send, run } = mockTitleComments(false, vaultEvent);
  const { thread, reply, undo } = await send();
  expect(run.mock.calls[0]?.[0]).toMatchObject({ note: { path: original, title: "Old title" }, thread: { anchor: { target: "title", quote: "Old", suffix: " title" } } });
  expect(files).toEqual(new Map([[renamed, initial]]));
  expect(comments.path).toBe(renamed);
  expect(comments.selected).toBe(thread.id);
  expect(moveSidecar).toHaveBeenCalledExactlyOnceWith(original, renamed);
  expect(sidecars.get(renamed)?.[0]).toMatchObject({ id: thread.id, anchor: { target: "title", quote: "Old", updatedQuote: "New", status: "updatedByAgent" } });
  expect(sidecars.has(original)).toBe(false);
  expect(reply.editRecord).toMatchObject({
    status: "applied", title: { before: "Old title", after: "New title" }, diffLines: [], addedLines: 0, removedLines: 0
  });
  expect(canUndoEdit(reply.editRecord!)).toBe(true);
  await undo();
  expect(files).toEqual(new Map([[original, initial]]));
  expect(comments.path).toBe(original);
  expect(comments.selected).toBe(thread.id);
  expect(rename.mock.calls).toEqual([[original, "Old title", "New title"], [renamed, "New title", "Old title"]]);
  expect(update).not.toHaveBeenCalled();
  expect(sidecars.get(original)?.[0]?.anchor).toMatchObject({ target: "title", quote: "Old", status: "anchored" });
  expect(sidecars.get(original)?.[0]?.messages[1]?.editRecord?.reverted).toBe(true);
});

it("applies body and title together and undoes both while retaining unrelated later text", async () => {
  const { original, renamed, files, update, send } = mockTitleComments(true);
  const { undo } = await send();
  expect(files.get(renamed)).toBe("head\nnew\ntail\n");
  files.set(renamed, "HEAD\nnew\ntail\n");
  await undo();
  expect(files.get(original)).toBe("HEAD\nold\ntail\n");
  expect(update.mock.calls.map(([path]) => path)).toEqual([renamed, original]);
});

it("does not partially apply or undo a body edit when its title destination is taken", async () => {
  const blocked = mockTitleComments(true);
  blocked.files.set(blocked.renamed, "another note");
  const conflict = await blocked.send();
  expect(conflict.reply.editRecord?.status).toBe("conflict");
  expect(blocked.files.get(blocked.original)).toBe(initial);
  expect(blocked.files.get(blocked.renamed)).toBe("another note");
  expect(blocked.update).not.toHaveBeenCalled();

  const applied = mockTitleComments(true);
  const { reply, undo } = await applied.send();
  applied.files.set(applied.original, "another note");
  await expect(undo()).rejects.toThrow("同名");
  expect(applied.files.get(applied.renamed)).toBe("head\nnew\ntail\n");
  expect(applied.files.get(applied.original)).toBe("another note");
  expect(reply.editRecord?.reverted).toBe(false);
});

it("does not rename on a known body conflict and compensates a conflict first seen at write time", async () => {
  const before = mockTitleComments(true);
  before.run.mockImplementationOnce(async ({ base }) => {
    before.files.set(before.original, "head\nmanual\ntail\n");
    return { status: "done", text: "", segments: [], proposed: base.replace("old", "new"), proposedTitle: "New title" };
  });
  expect((await before.send()).reply.editRecord?.status).toBe("conflict");
  expect(before.rename).not.toHaveBeenCalled();

  const during = mockTitleComments(true);
  during.update.mockImplementationOnce(async (path, transform) => {
    during.files.set(path, "head\nmanual\ntail\n");
    transform(during.files.get(path)!);
  });
  expect((await during.send()).reply.editRecord?.status).toBe("conflict");
  expect(during.files).toEqual(new Map([[during.original, "head\nmanual\ntail\n"]]));
  expect(during.moveSidecar.mock.calls).toEqual([[during.original, during.renamed], [during.renamed, during.original]]);
});

it("reuses unchanged segments and never mutates published snapshots on late tool results", () => {
  const publish = vi.fn();
  const live = new LiveChatTimeline(publish);
  live.push({ type: "tool-start", id: "a", name: "Read", summary: "x" });
  live.flush();
  const first = publish.mock.lastCall![0];
  live.push({ type: "text", delta: "progress" });
  live.flush();
  const second = publish.mock.lastCall![0];
  expect(first[0]).toBe(second[0]);
  live.push({ type: "tool-end", id: "a", summary: "result", failed: false });
  live.flush();
  const third = publish.mock.lastCall![0];
  expect(third[1]).toBe(second[1]);
  expect(first[0].steps[0].output).toBeUndefined();
  expect(third[0].steps[0].output).toBe("result");
  live.push({ type: "text", delta: "!" });
  live.flush();
  expect(third[1].text).toBe("progress");
  expect(publish.mock.lastCall![0][0]).toBe(third[0]);
});

it("shows a runtime retry only until output resumes, without adding a step", async () => {
  const updates: boolean[] = [];
  const result = await runTurn(async (_, observer) => {
    observer.event({ type: "retry" });
    expect(updates.at(-1)).toBe(true);
    observer.event({ type: "text", delta: "answer" });
  }, request(), (_, __, retrying) => updates.push(!!retrying));
  expect(updates.at(-1)).toBe(false);
  expect(result.segments).toEqual([{ type: "text", text: "answer" }]);
});

const cc = { agent: "claude" as const, model: "a", thinking: "high" };
it("queues against the latest written note even if the user navigates away", async () => {
  const { comments, run, draft, saved } = mockComments();
  await comments.open("note.md");
  draft();
  const first = comments.send("edit", [], undefined, cc);
  const id = comments.selected!;
  await comments.send("again", [], id, cc, true);
  await comments.open("other.md");
  await first;
  expect(run.mock.calls.map(([j]) => [j.note.path, j.base])).toEqual([["note.md", initial], ["note.md", initial.replace("old", "new")]]);
  expect(run.mock.calls[1]![0].request.sessionId).toBe("pi");
  expect(saved()[0]?.runtimeChoice).toEqual(cc);
  expect(comments.queues.size).toBe(0);
});

it.each(["direct", "queued"])("pauses automatic %s Claude restart while a staged edit awaits review", async mode => {
  const { comments, run, draft, answer, writes } = mockComments();
  await comments.open("note.md"); draft();
  let finish!: () => void;
  run.mockImplementationOnce(async job => new Promise(resolve => { finish = () => resolve(answer(job.base)); }));
  const first = comments.send("edit", [], undefined, cc);
  await vi.waitFor(() => expect(finish).toBeDefined());
  const id = comments.selected!;
  if (mode === "direct") await comments.steer(id, "keep the title");
  else {
    await comments.send("keep the title", [], id, cc, true);
    await comments.promoteQueued(id, comments.queues.get(id)![0]!.id);
  }
  expect(run.mock.calls[0]![0].request.signal.aborted).toBe(true);
  expect(run).toHaveBeenCalledTimes(1);
  finish(); await first;
  expect(writes()).toBe(0);
  const reply = comments.threads[0]!.messages[1]!;
  expect(reply.editRecord).toMatchObject({ status: "conflict", proposed: initial.replace("old", "new") });
  const key = comments.queues.get(id)![0]!.id;
  expect(comments.canResumeQueue(id)).toBe(false);
  expect(comments.queuedAction(id, key)).toBe("send");
  comments.resumeQueue(id);
  expect(run).toHaveBeenCalledOnce();
  const resume: boolean[] = [];
  comments.subscribe(() => resume.push(comments.canResumeQueue(id)));
  await comments.resolveEdit(id, reply.id, "keep");
  expect(resume.at(-1)).toBe(true);
  expect(comments.queuedAction(id, key)).toBe("send");
  comments.resumeQueue(id);
  await vi.waitFor(() => expect(writes()).toBe(1), { interval: 1 });
  expect(run.mock.calls[1]![0].request.prompt).toContain("keep the title");
  expect(run.mock.calls[1]![0].base).toBe(initial);
  expect(comments.threads[0]?.messages[1]?.status).toBe("stopped");
});

it("sends only the selected comment or a new follow-up while an older edit remains unresolved", async () => {
  const { comments, run, draft, answer, edit, current, saved, cleanup } = mockComments();
  await comments.open("note.md");
  draft();
  const human = initial.replace("old", "human");
  run.mockImplementationOnce(async ({ base }) => { edit(human); return answer(base); });
  const first = comments.send("rewrite", [], undefined, cc);
  const id = comments.selected!;
  const pi = { agent: "pi" as const, model: "p", thinking: "low" };
  await comments.send("first queued", [], id, cc, true);
  await comments.send("second queued", [{ path: "attachment.png", name: "attachment" }], id, pi, true);
  await first;
  const [front, second] = comments.queues.get(id)!;
  const thread = comments.threads[0]!, conflict = thread.messages.at(-1)!;
  expect(conflict.editRecord?.status).toBe("conflict");
  expect(comments.canResumeQueue(id)).toBe(false);
  expect(comments.queuedAction(id, second!.id)).toBe("send");
  run.mockImplementationOnce(async ({ base }) => ({ ...answer(base), proposed: base.replace("tail", "TAIL") }));
  await Promise.all([comments.promoteQueued(id, second!.id), comments.promoteQueued(id, second!.id)]);
  await vi.waitFor(() => expect(comments.active.has(id)).toBe(false));
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1]![0].request).toMatchObject({ prompt: "second queued", runtime: pi, images: ["attachment.png"] });
  expect(thread.messages.at(-1)?.editRecord?.status).toBe("applied");
  expect(comments.queues.get(id)).toEqual([front]);
  expect(comments.canResumeQueue(id)).toBe(false);
  expect(comments.queuedAction(id, front!.id)).toBe("send");
  expect(cleanup).not.toHaveBeenCalled();

  await comments.send("private note", [], id, undefined, true);
  expect(saved()[0]?.messages.at(-1)).toMatchObject({ personal: true, text: "private note" });
  await comments.send("follow-up", [], id, pi, true);
  await vi.waitFor(() => expect(comments.active.has(id)).toBe(false));
  expect(run.mock.calls.map(([job]) => job.request.prompt)).toEqual(["rewrite", "second queued", "follow-up"]);
  expect(current()).toBe(human.replace("tail", "TAIL"));
  expect(conflict.editRecord).toMatchObject({ status: "conflict", proposed: initial.replace("old", "new") });
  expect(comments.queues.get(id)).toEqual([front]);
  comments.resumeQueue(id);
  expect(comments.active.has(id)).toBe(false);

  const keeping = comments.resolveEdit(id, conflict.id, "keep");
  expect(comments.queuedAction(id, front!.id)).toBeUndefined();
  await comments.promoteQueued(id, front!.id);
  await keeping;
  expect(comments.canResumeQueue(id)).toBe(true);
  expect(run).toHaveBeenCalledTimes(3);
  comments.resumeQueue(id);
  await vi.waitFor(() => expect(comments.active.has(id)).toBe(false));
  expect(run.mock.calls[3]![0].request).toMatchObject({ prompt: "first queued", runtime: cc });
  expect(comments.queues.has(id)).toBe(false);
});

it("allows manual selection after later successful writes but requires every pending decision before bulk resume", async () => {
  const { comments, run, draft, answer, edit, current } = mockComments();
  await comments.open("note.md");
  draft();
  run.mockImplementationOnce(async ({ base }) => { edit(base.replace("old", "human")); return answer(base); });
  const first = comments.send("edit", [], undefined, cc);
  const id = comments.selected!;
  await comments.send("older", [], id, cc, true);
  await comments.send("newer", [], id, cc, true);
  await first;
  const thread = comments.threads[0]!, earlier = thread.messages.at(-1)!;
  run.mockImplementationOnce(async ({ base }) => {
    edit(base.replace("human", "latest"));
    return { ...answer(base), proposed: base.replace("human", "assistant") };
  });
  await comments.send("try again", [], id, cc);
  const later = thread.messages.at(-1)!;
  expect(later.editRecord?.status).toBe("conflict");
  run.mockImplementationOnce(async ({ base }) => ({ ...answer(base), proposed: base.replace("head", "HEAD") }));
  await comments.send("change the heading", [], id, cc);
  expect(thread.messages.at(-1)?.editRecord?.status).toBe("applied");
  const [older, newer] = comments.queues.get(id)!;
  await comments.promoteQueued(id, newer!.id);
  await vi.waitFor(() => expect(comments.active.has(id)).toBe(false));
  expect(run.mock.calls.at(-1)![0].request.prompt).toBe("newer");
  expect(current()).toBe("HEAD\nlatest\ntail\n");
  await comments.resolveEdit(id, later.id, "keep");
  expect(comments.canResumeQueue(id)).toBe(false);
  expect(comments.queues.get(id)).toEqual([older]);
  await comments.resolveEdit(id, earlier.id, "keep");
  expect(comments.canResumeQueue(id)).toBe(true);
  expect(comments.queues.get(id)).toEqual([older]);
});

it("pauses the queue on conflict and cleans up cancelled attachments", async () => {
  const { comments, run, draft, answer, edit, cleanup } = mockComments();
  await comments.open("note.md"); draft();
  run.mockImplementationOnce(async job => { edit("head\nhuman\ntail\n"); return answer(job.base); });
  const first = comments.send("edit", [], undefined, cc);
  const id = comments.selected!;
  await comments.send("again", [{ path: "q.png", name: "q" }], id, cc, true);
  await first;
  expect(run).toHaveBeenCalledTimes(1);
  comments.cancelQueued(id, comments.queues.get(id)![0]!.id);
  expect(cleanup).toHaveBeenCalledWith("q.png");
  expect(comments.queues.size).toBe(0);
});

it("keeps a comment's next selector independent of one-shot and queued runtimes after saving", async () => {
  const { comments, draft, run, saved } = mockComments();
  await comments.open("note.md");
  draft();
  const pi = { agent: "pi" as const, model: "p", thinking: "low" };
  const first = comments.send("@Claude first", [], undefined, cc, false, { selector: pi, choices: { claude: { model: cc.model, thinking: cc.thinking } } });
  const id = comments.selected!, thread = comments.threads[0]!;
  expect(comments.active.get(id)?.runtime).toEqual(cc);
  expect(thread.runtimeChoice).toEqual(pi);
  const next = { ...pi, thinking: "high" };
  await comments.send("next", [], id, next, true);
  next.thinking = "max";
  comments.rememberRuntime(thread, next);
  await first;
  expect(run.mock.calls.map(([job]) => job.request.runtime)).toEqual([cc, { ...pi, thinking: "high" }]);
  expect(saved()[0]?.runtimeChoice).toEqual(next);
  expect(saved()[0]?.personal).toBe(false);
  const reloaded = saved()[0]!;
  const load = async () => ({ models: [], defaultEfforts: ["high", "max"] });
  const picker = new RuntimeSelection({ pi: load, claude: load }, pi, vi.fn()).fork(reloaded.runtimeChoice!);
  picker.useScope(reloaded);
  picker.select({ agent: "claude" });
  expect(picker.value).toEqual(cc);
  picker.select({ agent: "pi" });
  expect(picker.value).toEqual(next);
});

it("does not make the first mention in a personal comment its default recipient", async () => {
  const { comments, draft, saved } = mockComments();
  await comments.open("note.md");
  draft();
  await comments.send("@Claude first", [], undefined, cc, false, { oneShot: true });
  expect(saved()[0]?.runtimeAgent).toBe("claude");
  expect(saved()[0]?.personal).toBe(true);
  expect(saved()[0]?.runtimeChoice).toBeUndefined();
});

it("never interrupts legacy ACP Claude to steer, but still accepts queued turns", async () => {
  const { comments, draft, run } = mockComments();
  await comments.open("note.md");
  draft();
  await comments.send("personal", []);
  const thread = comments.threads[0]!;
  thread.runtimeSessions = { claude: { id: "acp:existing", protocol: SESSION_PROTOCOL, count: 0 } };
  const first = comments.send("first", [], thread.id, cc);
  expect(comments.active.get(thread.id)?.canSteer).toBe(false);
  await expect(comments.steer(thread.id, "correction")).rejects.toThrow();
  await comments.send("next", [], thread.id, cc, true);
  await first;
  expect(run.mock.calls.map(([job]) => job.request.signal.aborted)).toEqual([false, false]);
});

it.each([
  ["error", "tool failed", true],
  ["stopped", undefined, false],
  ["done", "Pi turn ended with length.", true],
  ["done", "stopReason: length", false]
] as const)("keeps %s (%s) title/body changes for explicit retry and undo", async (status, error, body) => {
  const { run, send, rename, update, files, sidecars, original, renamed, comments } = mockTitleComments(body);
  const proposed = body ? initial.replace("old", "new") : initial;
  run.mockResolvedValueOnce({ status, error, text: "partial", segments: [], proposed, proposedTitle: "New title" });
  const { thread, reply, undo } = await send();
  expect(reply.status).toBe(status === "stopped" ? "stopped" : "error");
  expect(rename).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(sidecars.get(original)?.[0]?.messages.at(-1)?.editRecord).toMatchObject({
    status: "conflict", proposed, base: initial, title: { before: "Old title", after: "New title" }
  });
  await comments.resolveEdit(thread.id, reply.id, "retry");
  expect(files.get(renamed)).toBe(proposed);
  expect(reply.editRecord?.status).toBe("applied");
  await undo();
  expect(files.get(original)).toBe(initial);
});

it.each([false, true])("never hands a private annotation to Pi after deleting its neighboring ask (legacy=%s)", async legacy => {
  const { comments, run, draft, saved } = mockComments();
  await comments.open("note.md");
  draft();
  await comments.send("P", []);
  const thread = comments.threads[0]!;
  expect(thread.messages[0]?.personal).toBe(true);
  if (legacy) delete thread.messages[0]!.personal;
  run.mockResolvedValueOnce({ status: "done", text: "R", segments: [], sessionId: "codex" });
  await comments.send("Q", [], thread.id, { agent: "codex", model: "", thinking: "" });
  await comments.removeMessage(thread.id, thread.messages[1]!.id);
  expect(saved()[0]!.messages[0]?.personal).toBe(true);
  await comments.send("next", [], thread.id, { agent: "pi", model: "", thinking: "" });
  const request = run.mock.calls[1]![0].request;
  expect(request.history?.map(m => m.text)).toEqual(["P", "R"]);
  expect(request.handoff ?? "").not.toContain('"text":"P"');
});

it("restarts Claude automatically once the stopped worker settles without edits", async () => {
  const { comments, draft, run, writes } = mockComments();
  await comments.open("note.md");
  draft();
  let settle!: () => void;
  run.mockImplementationOnce(async ({ base }) => {
    await new Promise<void>(resolve => { settle = resolve; });
    return { status: "stopped", text: "partial", segments: [], proposed: base };
  });
  const first = comments.send("first", [], undefined, cc);
  await vi.waitFor(() => expect(settle).toBeDefined(), { interval: 1 });
  const id = comments.selected!;
  await comments.steer(id, "correction");
  expect(run).toHaveBeenCalledOnce();
  settle();
  await first;
  expect(run.mock.calls.map(([job]) => job.request.prompt)).toEqual(["first", "correction"]);
  expect(comments.threads[0]?.messages[1]?.editRecord).toBeUndefined();
  expect(writes()).toBe(1);
});

it("keeps a real steering follow-up in the handoff after removing the original question", async () => {
  const { comments, run, draft } = mockComments();
  await comments.open("note.md");
  draft();
  await comments.send("P", []);
  const thread = comments.threads[0]!;
  delete thread.messages[0]!.personal;
  let settle!: () => void;
  run.mockImplementationOnce(async ({ request }) => {
    request.steering!.send = async () => {};
    await new Promise<void>(resolve => { settle = resolve; });
    return { status: "done", text: "R", segments: [] };
  });
  const pending = comments.send("Q", [], thread.id, { agent: "codex", model: "", thinking: "" });
  await vi.waitFor(() => expect(settle).toBeDefined(), { interval: 1 });
  await comments.steer(thread.id, "S");
  settle();
  await pending;
  thread.messages[2]!.at = thread.messages[3]!.at + 1;
  await comments.removeMessage(thread.id, thread.messages[1]!.id);
  await comments.send("next", [], thread.id, { agent: "pi", model: "", thinking: "" });
  const request = run.mock.calls[1]![0].request;
  expect(request.history?.map(m => m.text)).toEqual(["P", "S", "R"]);
  expect(JSON.parse(request.handoff!).messages.map((m: { text: string }) => m.text)).toEqual(["S", "R"]);
});

it("clears silent comment state on resumed output or failure without altering retry state", async () => {
  const { comments, draft, run } = mockComments();
  await comments.open("note.md");
  draft();
  const states: unknown[] = [];
  run.mockImplementationOnce(async ({ request, onLive }) => {
    onLive({ text: "", segments: [], retrying: true });
    const reply = comments.threads[0]!.messages.at(-1)!;
    for (const value of [true, false, true]) {
      request.onWaiting!(value);
      states.push([reply[waitingForResponse], reply.retrying]);
    }
    throw new Error("disconnected");
  });
  await comments.send("@Pi rewrite", [], undefined, { agent: "pi", model: "", thinking: "" });
  expect(states).toEqual([[true, true], [undefined, true], [true, true]]);
  const reply = comments.threads[0]!.messages.at(-1)!;
  expect(reply.status).toBe("error");
  expect(reply[waitingForResponse]).toBeUndefined();
});
