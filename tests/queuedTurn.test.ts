import { afterEach, describe, expect, it, vi } from "vitest";
import { documentAnchor } from "../src/core/anchorEngine";
import { Comments, type DocExecutor } from "../src/core/comments";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { VaultChat } from "../src/core/vaultChatRunner";
import type { NoteContext } from "../src/core/types";
import type { TurnRequest } from "../src/runtime/runTurn";
import type { AgentKind, RuntimeChoice } from "../src/runtime/runtimeSelection";

function gate() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });

async function running(kind: "chat" | "comment" | "inline", agent: AgentKind = "pi", delta = false, note?: NoteContext) {
  const runtime = { agent, model: "original", thinking: "high" };
  const started = gate(), turn = gate(), ack = gate();
  const steer = vi.fn(() => ack.promise);
  const calls: TurnRequest[] = [];
  const execute = async (request: TurnRequest) => {
    calls.push(request);
    if (calls.length === 1) {
      if (["pi", "codex"].includes(agent)) request.steering!.send = steer;
      started.resolve();
      await turn.promise;
    }
  };
  const work: DocExecutor = async ({ request }) => {
    await execute(request);
    return { status: "done", text: "ok", segments: [], proposed: delta ? "changed" : undefined };
  };
  const notes = { read: async () => "body", readTitle: async () => "n", renameTitle: vi.fn(), update: vi.fn() };
  const report = vi.fn();
  const common = { runtime, turn, ack, steer, calls, report };
  if (kind === "chat") {
    const chat = new VaultChat({ get: vi.fn(), list: vi.fn(), delete: vi.fn(), save: async () => {} }, execute, vi.fn(), report);
    cleanup.push(() => chat.dispose());
    chat.send("first", [], note, runtime);
    await started.promise;
    const session = chat.session!;
    return {
      ...common, chat, messages: session.messages,
      queue: () => chat.queue, action: (key: string) => chat.queuedAction(key),
      promote: (key: string) => chat.promoteQueued(key), edit: (key: string, text: string) => chat.editQueued(key, text),
      enqueue: async (text: string, choice: RuntimeChoice = runtime) => chat.send(text, [], undefined, choice),
      select: (choice: RuntimeChoice) => chat.rememberRuntime(choice),
      stop: () => chat.stop(), cancel: (key: string) => chat.cancelQueued(key)
    };
  }
  if (kind === "comment") {
    const comments = new Comments({ get: async () => undefined, save: async () => {}, rename: vi.fn(), delete: vi.fn() }, notes, work, vi.fn(), report);
    cleanup.push(() => comments.dispose());
    await comments.open("n.md");
    comments.startDraft(documentAnchor());
    await comments.send("first", [], undefined, runtime, true);
    await started.promise;
    const thread = comments.threads[0]!, { id } = thread;
    return {
      ...common, comments, id, messages: thread.messages,
      queue: () => comments.queues.get(id) ?? [], action: (key: string) => comments.queuedAction(id, key),
      promote: (key: string) => comments.promoteQueued(id, key), edit: (key: string, text: string) => comments.editQueued(id, key, text),
      enqueue: (text: string, choice: RuntimeChoice = runtime) => comments.send(text, [], id, choice, true),
      select: (choice: RuntimeChoice) => comments.rememberRuntime(thread, choice),
      stop: () => comments.stop(id), cancel: (key: string) => comments.cancelQueued(id, key)
    };
  }
  const board = new PresenceBoard();
  const inline = new InlineAgent(notes, work, board, report, () => runtime);
  cleanup.push(() => { inline.dispose(); board.dispose(); });
  const session = inline.beginCompose("n.md", { from: 0, to: 4 }, "first"), { id } = session;
  await inline.send(id, "first", undefined, true);
  await started.promise;
  return {
    ...common, inline, id, messages: session.messages,
    queue: () => inline.queueOf(id), action: (key: string) => inline.queuedAction(id, key),
    promote: (key: string) => inline.promoteQueued(id, key), edit: (key: string, text: string) => inline.editQueued(id, key, text),
    enqueue: (text: string, choice: RuntimeChoice = runtime) => inline.send(id, text, choice, true),
    select: (choice: RuntimeChoice) => inline.setRuntime(id, choice),
    stop: () => inline.stop(id), cancel: (key: string) => inline.cancelQueued(id, key)
  };
}

describe.each(["chat", "comment", "inline"] as const)("%s queue", kind => {
  it("promotes a frozen matching turn once and waits for its receipt before draining", async () => {
    const q = await running(kind);
    await q.enqueue("next");
    await q.enqueue("urgent");
    const key = q.queue()[1]!.id;
    q.select({ ...q.runtime, model: "different" });
    expect(q.action(key)).toBe("steer");
    const result = q.promote(key);
    expect(q.action(key)).toBe("busy");
    await q.promote(key);
    q.cancel(key);
    expect(() => q.edit(key, "too late")).toThrow();
    q.turn.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(q.calls).toHaveLength(1);
    expect(q.queue().map(x => x.text)).toEqual(["next", "urgent"]);
    q.ack.resolve();
    await result;
    await vi.waitFor(() => expect(q.calls.map(x => x.prompt)).toEqual(["first", "next"]), { interval: 1 });
    expect(q.messages.filter(m => m.role === "user").map(m => m.text)).toEqual(["first", "urgent", "next"]);
    if (kind !== "inline") expect(q.calls[0]!.followSource?.()).toBe(q.messages.find(m => m.text === "urgent")!.id);
    expect(q.steer).toHaveBeenCalledExactlyOnceWith("urgent");
    expect(q.report).not.toHaveBeenCalled();
  });

  it("keeps rejected messages in place, supports editing, and resumes with the requested item first", async () => {
    const q = await running(kind, "codex");
    for (const text of ["a", "b", "c"]) await q.enqueue(text);
    const key = q.queue()[1]!.id;
    const result = q.promote(key);
    q.turn.resolve();
    q.ack.reject(new Error("lost receipt"));
    await expect(result).rejects.toThrow("lost receipt");
    await vi.waitFor(() => expect(q.action(key)).toBe("send"), { interval: 1 });
    expect(q.queue().map(x => x.text)).toEqual(["a", "b", "c"]);
    q.edit(key, "@Pi later");
    expect(q.queue().find(item => item.id === key)?.runtime?.agent).toBe("pi");
    expect(() => q.edit(key, "  ")).toThrow();
    q.edit(key, "@Codex edited");
    await q.promote(key);
    await vi.waitFor(() => expect(q.calls.map(x => x.prompt)).toEqual(["first", "@Codex edited", "a", "c"]), { interval: 1 });
    expect(q.steer).toHaveBeenCalledOnce();
  });

  it("retains each failed queue position independently when a later retry succeeds", async () => {
    const q = await running(kind);
    await q.enqueue("a");
    await q.enqueue("b");
    const [a, b] = q.queue().map(item => item.id);
    q.steer.mockRejectedValueOnce(new Error("a")).mockRejectedValueOnce(new Error("b")).mockResolvedValueOnce(undefined);
    await expect(q.promote(a!)).rejects.toThrow("a");
    await expect(q.promote(b!)).rejects.toThrow("b");
    await q.promote(b!);
    q.turn.resolve();
    await vi.waitFor(() => expect(q.action(a!)).toBe("send"), { interval: 1 });
    expect(q.queue().map(item => item.text)).toEqual(["a"]);
    expect(q.calls).toHaveLength(1);
  });

  it("never steers another model, effort, engine or unsupported runtime", async () => {
    const q = await running(kind);
    await q.enqueue("model", { ...q.runtime, model: "other" });
    await q.enqueue("effort", { ...q.runtime, thinking: "low" });
    await q.enqueue("engine", { ...q.runtime, agent: "claude" });
    for (const item of q.queue()) {
      expect(q.action(item.id)).toBeUndefined();
      await q.promote(item.id);
    }
    expect(q.steer).not.toHaveBeenCalled();
    q.stop(); q.turn.resolve();
    for (const agent of ["agy", "opencode"] as const) {
      const acp = await running(kind, agent);
      await acp.enqueue("no steer");
      expect(acp.action(acp.queue()[0]!.id)).toBeUndefined();
      acp.stop(); acp.turn.resolve();
    }
  });

  it("restarts Claude only after the old turn settles and never requeues the promoted message", async () => {
    const q = await running(kind, "claude");
    await q.enqueue("later");
    await q.enqueue("urgent");
    const key = q.queue()[1]!.id;
    expect(q.action(key)).toBe("restart");
    await q.promote(key);
    expect(q.calls[0]!.signal.aborted).toBe(true);
    expect(q.action(key)).toBeUndefined();
    expect(() => q.edit(key, "changed")).toThrow();
    await q.promote(key);
    expect(q.calls).toHaveLength(1);
    q.turn.resolve();
    await vi.waitFor(() => expect(q.calls.map(x => x.prompt)).toEqual(["first", "urgent", "later"]), { interval: 1 });
  });
});

it("keeps an editor snapshot and attachments when editing and prioritizing paused chat turns", async () => {
  const q = await running("chat");
  if (!("chat" in q)) throw new Error("missing chat");
  const note = { path: "n.md", title: "n", editor: { snapshot: "unsaved", anchor: { from: 1, to: 3, target: "body" as const } } };
  const files = [{ path: "image.png", name: "image.png" }];
  q.chat.send("picture", files, note, q.runtime);
  const key = q.queue()[0]!.id;
  expect(q.action(key)).toBeUndefined();
  q.edit(key, "edited");
  expect(q.queue()[0]).toMatchObject({ text: "edited", note, runtime: q.runtime, attachments: files });
  q.stop(); q.turn.resolve();
  await vi.waitFor(() => expect(q.action(key)).toBe("send"), { interval: 1 });
  await q.promote(key);
  await vi.waitFor(() => expect(q.calls[1]?.images).toEqual(["image.png"]), { interval: 1 });
});

it("does not let a stale action target a different open chat while delivery is pending", async () => {
  const q = await running("chat");
  if (!("chat" in q)) throw new Error("missing chat");
  await q.enqueue("urgent");
  const key = q.queue()[0]!.id;
  const sending = q.promote(key);
  q.chat.newChat();
  expect(q.action(key)).toBeUndefined();
  expect(() => q.edit(key, "changed")).toThrow();
  q.ack.resolve();
  await sending;
  q.turn.resolve();
  expect(q.chat.session!.messages).toEqual([]);
  expect(q.messages.filter(m => m.text === "urgent")).toHaveLength(1);
});

it("does not resume an inline queue over a stopped turn's unconfirmed draft", async () => {
  const q = await running("inline", "pi", true);
  if (!("inline" in q)) throw new Error("missing inline");
  await q.enqueue("later");
  const key = q.queue()[0]!.id;
  q.stop();
  q.turn.resolve();
  await vi.waitFor(() => expect(q.inline.sessions.get(q.id)?.phase).toBe("conflict"), { interval: 1 });
  expect(q.action(key)).toBeUndefined();
  await q.promote(key);
  expect(q.inline.sessions.get(q.id)?.draft?.proposed).toBe("changed");
  expect(q.calls).toHaveLength(1);
});

it("only steers explicitly attached chat notes with matching paths, content and editor anchors", async () => {
  const note = { path: "n.md", title: "n", editor: { snapshot: "unsaved", anchor: { from: 1, to: 3, target: "body" as const } } };
  const q = await running("chat", "pi", false, note);
  if (!("chat" in q)) throw new Error("missing chat");
  for (const context of [
    structuredClone(note), { ...note, path: "other.md" }, { ...note, editor: undefined },
    { ...note, editor: { ...note.editor, snapshot: "different" } },
    { ...note, editor: { ...note.editor, anchor: { ...note.editor.anchor, from: 0 } } }
  ]) q.chat.send("attached", [], context, q.runtime);
  expect(q.queue().map(item => q.action(item.id))).toEqual(["steer", undefined, undefined, undefined, undefined]);
  q.stop(); q.turn.resolve();
});

it("parks a promoted Claude restart if stopping produced an unconfirmed inline draft", async () => {
  const q = await running("inline", "claude", true);
  if (!("inline" in q)) throw new Error("missing inline");
  await q.enqueue("do not discard staged text");
  const key = q.queue()[0]!.id;
  await q.promote(key);
  q.turn.resolve();
  const session = q.inline.sessions.get(q.id)!;
  await vi.waitFor(() => expect(session.runningRuntime).toBeUndefined(), { interval: 1 });
  expect(session.draft?.proposed).toBe("changed");
  expect(q.action(key)).toBeUndefined();
  await q.inline.resolveConflict(q.id, "keep");
  expect(q.action(key)).toBe("send");
  expect(q.calls).toHaveLength(1);
});

it.each(["chat", "comment", "inline"] as const)("keeps a stopped %s promotion until the pending receipt arrives", async kind => {
  const q = await running(kind);
  await q.enqueue("pending");
  await q.enqueue("later");
  const [a, b] = q.queue().map(item => item.id);
  const promoted = q.promote(a!);
  q.stop();
  q.turn.resolve();
  expect(q.action(a!)).toBe("busy");
  q.ack.resolve();
  await promoted;
  await vi.waitFor(() => expect(q.action(b!)).toBe("send"), { interval: 1 });
  expect(q.queue().map(item => item.text)).toEqual(["later"]);
  expect(q.messages.filter(m => m.text === "pending")).toHaveLength(1);
  expect(q.calls).toHaveLength(1);
});

it("clears a stopped chat's pause when its last queued item is acknowledged", async () => {
  const q = await running("chat");
  if (!("chat" in q)) throw new Error("missing chat");
  await q.enqueue("pending");
  const promoted = q.promote(q.queue()[0]!.id);
  q.stop();
  q.turn.resolve();
  q.ack.resolve();
  await promoted;
  await vi.waitFor(() => expect(q.chat.active).toBeUndefined(), { interval: 1 });
  expect(q.queue()).toEqual([]);
  expect(q.chat.paused.has(q.chat.session!.id)).toBe(false);
  await q.enqueue("after stop");
  await vi.waitFor(() => expect(q.calls.map(item => item.prompt)).toEqual(["first", "after stop"]), { interval: 1 });
});

it("sends a fresh message independently while an older chat queue is paused", async () => {
  const q = await running("chat");
  if (!("chat" in q)) throw new Error("missing chat");
  await q.enqueue("later");
  q.stop();
  await q.enqueue("new");
  q.turn.resolve();
  await vi.waitFor(() => expect(q.chat.active).toBeUndefined(), { interval: 1 });
  expect(q.calls.map(c => c.prompt)).toEqual(["first", "new"]);
  expect(q.queue().map(c => c.text)).toEqual(["later"]);
  q.chat.resumeQueue(q.chat.session!.id);
  await vi.waitFor(() => expect(q.calls[2]?.prompt).toBe("later"), { interval: 1 });
});

it("leaves older paused comments alone when a new reply is sent", async () => {
  const q = await running("comment");
  if (!("comments" in q)) throw new Error("missing comments");
  await q.enqueue("later");
  q.stop();
  q.turn.resolve();
  await vi.waitFor(() => expect(q.comments.canResumeQueue(q.id)).toBe(true), { interval: 1 });
  await q.enqueue("fresh");
  await vi.waitFor(() => expect(q.comments.canResumeQueue(q.id)).toBe(true), { interval: 1 });
  expect(q.calls.map(c => c.prompt)).toEqual(["first", "fresh"]);
  expect(q.queue().map(c => c.text)).toEqual(["later"]);
  q.comments.resumeQueue(q.id);
  await vi.waitFor(() => expect(q.calls[2]?.prompt).toBe("later"), { interval: 1 });
});
