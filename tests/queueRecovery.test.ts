import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { documentAnchor } from "../src/core/anchorEngine";
import { ChatStore } from "../src/core/chatStore";
import { Comments, type CommentRepository, type DocExecutor, type DocResult, type NoteAccess } from "../src/core/comments";
import { CommentStore } from "../src/core/commentStore";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { QueueJournal, savedAttachments } from "../src/core/queueStore";
import { PluginStorage, type VaultStorage } from "../src/core/storage";
import { VaultChat, type ChatRepository } from "../src/core/vaultChatRunner";
import type { TurnExecutor, TurnRequest } from "../src/runtime/runTurn";
import type { RuntimeChoice } from "../src/runtime/runtimeSelection";

class Memory implements VaultStorage {
  files = new Map<string, string | ArrayBuffer>();
  async exists(path: string) { return this.files.has(path); }
  async mkdir(path: string) { this.files.set(path, ""); }
  async read(path: string) { return this.files.get(path) as string; }
  async write(path: string, value: string) { this.files.set(path, value); }
  async writeBinary(path: string, value: ArrayBuffer) { this.files.set(path, value); }
  async remove(path: string) { this.files.delete(path); }
}

const runtime: RuntimeChoice = { agent: "pi", model: "m1", thinking: "high" };
const other: RuntimeChoice = { agent: "codex", model: "m2", thinking: "low" };
const image = (name: string) => ({ path: "attachments/" + name + ".png", name });
let storage: PluginStorage;
let calls: TurnRequest[];
let cleanup: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>;
let report: ReturnType<typeof vi.fn<(error: unknown) => void>>;
const disposers: (() => void)[] = [];

beforeEach(async () => {
  storage = new PluginStorage(new Memory(), "root");
  await storage.init();
  calls = [];
  cleanup = vi.fn(async (_path: string) => {});
  report = vi.fn((_error: unknown) => {});
});
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); });

function hold(request: TurnRequest) {
  calls.push(request);
  return new Promise<void>(resolve => {
    if (request.signal.aborted) resolve();
    request.signal.addEventListener("abort", () => resolve());
  });
}
const notes = { read: async () => "hello world", update: vi.fn(), readTitle: async () => "n", renameTitle: vi.fn() };
const doc: DocExecutor = async ({ request }) => { await hold(request); return { status: "stopped", text: "", segments: [] } satisfies DocResult; };
const settle = () => new Promise(resolve => setTimeout(resolve, 10));

async function chat(execute: TurnExecutor = hold, store: ChatRepository = new ChatStore(storage)) {
  const journal = new QueueJournal(storage, "chat", report);
  const runner = new VaultChat(store, execute, cleanup, report);
  await runner.persistQueue(journal);
  await runner.init();
  disposers.push(() => runner.dispose());
  return { runner, journal };
}
async function comments(store: CommentRepository = new CommentStore(storage)) {
  const journal = new QueueJournal(storage, "comments", report);
  const runner = new Comments(store, notes, doc, cleanup, report);
  await runner.persistQueue(journal);
  disposers.push(() => runner.dispose());
  return { runner, journal };
}
async function inline(access: NoteAccess = notes) {
  const journal = new QueueJournal(storage, "inline", report);
  const board = new PresenceBoard();
  const runner = new InlineAgent(access, doc, board, report, () => runtime);
  await runner.persistQueue(journal, cleanup);
  disposers.push(() => { runner.dispose(); board.dispose(); });
  return { runner, journal };
}

it("restores reordered chat turns paused on their own session with runtime, note and images", async () => {
  const first = await chat();
  first.runner.send("running", [], undefined, runtime);
  const id = first.runner.session!.id;
  const note = { path: "a.md", title: "a", editor: { snapshot: "hello world", anchor: { from: 0, to: 5, target: "body" as const } } };
  first.runner.send("one", [image("aa")], note, other);
  first.runner.send("two", [], undefined, runtime);
  first.runner.newChat();
  first.runner.send("elsewhere", [], undefined, runtime);
  const second = first.runner.session!.id;
  await first.runner.select(id);
  const [one, two, elsewhere] = first.runner.queue;
  first.runner.moveQueued(two!.id, one!.id);
  first.runner.moveQueued(two!.id, elsewhere!.id);
  expect(first.runner.queue.map(item => item.text)).toEqual(["two", "one", "elsewhere"]);
  first.runner.dispose();
  await first.journal.flush();
  expect(cleanup).not.toHaveBeenCalled();
  expect(JSON.stringify(await storage.read("inline-drafts/queue-chat.json", []))).not.toContain("hello world");

  const next = await chat();
  await settle();
  expect(calls.map(call => call.prompt)).toEqual(["running"]);
  expect(next.runner.queue.map(item => [item.chatId, item.text])).toEqual([[id, "two"], [id, "one"], [second, "elsewhere"]]);
  expect(next.runner.queue[1]).toMatchObject({ runtime: other, attachments: [image("aa")], note: { path: "a.md", location: { from: 0, to: 5 } } });
  expect([...next.runner.paused].sort()).toEqual([id, second].sort());
  await next.runner.select(id);
  next.runner.resumeQueue(id);
  await vi.waitFor(() => expect(calls.map(call => call.prompt)).toEqual(["running", "two"]));
  expect(calls[1]!.chatId).toBe(id);
  await next.journal.flush();
  expect((await storage.read<{ text: string }[]>("inline-drafts/queue-chat.json", [])).map(item => item.text)).toEqual(["one", "elsewhere"]);
});

it("never restores an executed or uncertain chat turn", async () => {
  const first = await chat(async request => {
    request.steering!.send = () => new Promise(() => {});
    await hold(request);
  });
  first.runner.send("running", [], undefined, runtime);
  await vi.waitFor(() => expect(first.runner.active?.canSteer).toBe(true));
  first.runner.send("steer", [], undefined, runtime);
  first.runner.send("later", [], undefined, runtime);
  void first.runner.promoteQueued(first.runner.queue[0]!.id);
  await settle();
  await first.journal.flush();
  const rows = await storage.read<Record<string, unknown>[]>("inline-drafts/queue-chat.json", []);
  expect(rows[0]).toMatchObject({ text: "steer", uncertain: true });
  const sent = first.runner.session!.messages[0]!;
  await storage.write("inline-drafts/queue-chat.json", [...rows, { ...rows[1], id: sent.id, text: "replay" }]);
  const next = await chat();
  expect(next.runner.queue.map(item => item.text)).toEqual(["later"]);
});

it("drops chat turns whose session is gone and releases their images", async () => {
  await storage.write("inline-drafts/queue-chat.json", [{ id: "q", chatId: "missing", text: "x", attachments: [image("bb")] }]);
  const { runner, journal } = await chat();
  await journal.flush();
  expect(runner.queue).toEqual([]);
  expect(cleanup).toHaveBeenCalledWith(image("bb").path);
  expect(await storage.adapter.exists("root/inline-drafts/queue-chat.json")).toBe(false);
});

it("restores comment queues only on their original note and thread", async () => {
  const first = await comments();
  await first.runner.open("a.md");
  first.runner.startDraft(documentAnchor());
  await first.runner.send("running", [], undefined, runtime, true);
  const id = first.runner.threads[0]!.id;
  await first.runner.send("one", [image("cc")], id, other, true);
  await first.runner.send("two", [], id, runtime, true);
  const [one, two] = first.runner.queues.get(id)!;
  first.runner.moveQueued(id, two!.id, one!.id);
  await first.runner.rename("a.md", "b.md");
  await first.runner.open("c.md");
  first.runner.dispose();
  await first.journal.flush();

  const next = await comments();
  await settle();
  expect(calls).toHaveLength(1);
  expect(next.runner.queues.get(id)?.map(item => item.text)).toEqual(["two", "one"]);
  expect(next.runner.queues.get(id)?.[1]).toMatchObject({ runtime: other, attachments: [image("cc")] });
  await next.runner.open("c.md");
  expect(next.runner.canResumeQueue(id)).toBe(false);
  await next.runner.open("b.md");
  expect(next.runner.canResumeQueue(id)).toBe(true);
  next.runner.resumeQueue(id);
  await vi.waitFor(() => expect(calls[1]?.prompt).toBe("two"));
});

it("restores an inline session at its anchor without resending", async () => {
  const first = await inline();
  const session = first.runner.beginCompose("n.md", { from: 6, to: 11 }, "", "hello world");
  await first.runner.send(session.id, "running", undefined, true, [image("dd")]);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await first.runner.send(session.id, "one", other, true, [image("ee")]);
  await first.runner.send(session.id, "two", undefined, true);
  const [one, two] = first.runner.queueOf(session.id);
  first.runner.moveQueued(session.id, one!.id, two!.id);
  first.runner.dispose();
  await first.journal.flush();
  expect(cleanup).not.toHaveBeenCalled();

  const next = await inline({ ...notes, read: async () => ">> hello world" });
  await settle();
  expect(calls).toHaveLength(1);
  const restored = next.runner.sessions.get(session.id)!;
  expect(restored).toMatchObject({ notePath: "n.md", range: { from: 9, to: 14 }, phase: "stopped", runtime });
  expect(restored.messages.map(entry => entry.text)).toEqual(["running", ""]);
  expect(restored.messages[1]!.status).toBe("stopped");
  expect(next.runner.queueOf(session.id).map(item => item.text)).toEqual(["two", "one"]);
  expect(next.runner.queueOf(session.id)[1]).toMatchObject({ runtime: other, attachments: [image("ee")] });
  expect(next.runner.canResumeQueue(session.id)).toBe(true);
  next.runner.forgetNote("n.md");
  await next.journal.flush();
  expect(cleanup.mock.calls.map(([path]) => path).sort()).toEqual([image("dd").path, image("ee").path]);
  expect(await storage.adapter.exists("root/inline-drafts/queue-inline.json")).toBe(false);
});

it("releases inline images when the note disappeared", async () => {
  const first = await inline();
  const session = first.runner.beginCompose("n.md", { from: 0, to: 0 });
  await first.runner.send(session.id, "running", undefined, true);
  await first.runner.send(session.id, "one", undefined, true, [image("ff")]);
  first.runner.dispose();
  await first.journal.flush();
  const next = await inline({ ...notes, read: async () => { throw new Error("missing"); }, exists: () => false });
  expect(next.runner.sessions.size).toBe(0);
  expect(cleanup).toHaveBeenCalledWith(image("ff").path);
});

it("keeps an inline queue for the next restore after a transient read failure", async () => {
  const first = await inline();
  const session = first.runner.beginCompose("n.md", { from: 0, to: 5 }, "", "hello world");
  await first.runner.send(session.id, "running", undefined, true);
  await first.runner.send(session.id, "kept", other, true, [image("a0")]);
  first.runner.dispose();
  await first.journal.flush();

  const failure = Object.assign(new Error("busy"), { code: "EIO" });
  const second = await inline({ ...notes, read: async path => { if (path === "n.md") throw failure; return "hello world"; }, exists: () => true });
  expect(report).toHaveBeenCalledWith(failure);
  expect(second.runner.sessions.has(session.id)).toBe(false);
  const live = second.runner.beginCompose("m.md", { from: 0, to: 0 });
  await second.runner.send(live.id, "running", undefined, true);
  await second.runner.send(live.id, "fresh", undefined, true);
  second.runner.renameNote("n.md", "renamed.md");
  second.runner.dispose();
  await second.journal.flush();
  expect(cleanup).not.toHaveBeenCalled();

  const third = await inline();
  expect(third.runner.sessions.get(session.id)?.notePath).toBe("renamed.md");
  expect(third.runner.queueOf(session.id)[0]).toMatchObject({ text: "kept", runtime: other, attachments: [image("a0")] });
  expect(third.runner.queueOf(live.id).map(item => item.text)).toEqual(["fresh"]);
});

it("keeps chat and comment queues when their sessions cannot be read", async () => {
  const firstChat = await chat();
  firstChat.runner.send("running", [], undefined, runtime);
  firstChat.runner.send("kept", [image("b0")], undefined, runtime);
  firstChat.runner.dispose();
  await firstChat.journal.flush();
  const failure = new Error("read failed");
  const chats = new ChatStore(storage);
  const broken = await chat(hold, {
    list: async () => [], get: async () => { throw failure; },
    save: session => chats.save(session), delete: id => chats.delete(id)
  });
  expect(report).toHaveBeenCalledWith(failure);
  broken.runner.send("running", [], undefined, runtime);
  broken.runner.send("fresh", [], undefined, runtime);
  broken.runner.dispose();
  await broken.journal.flush();
  expect((await chat()).runner.queue.map(item => item.text)).toEqual(["kept", "fresh"]);

  const firstComments = await comments();
  await firstComments.runner.open("a.md");
  firstComments.runner.startDraft(documentAnchor());
  await firstComments.runner.send("running", [], undefined, runtime, true);
  const id = firstComments.runner.threads[0]!.id;
  await firstComments.runner.send("kept", [image("c0")], id, runtime, true);
  firstComments.runner.dispose();
  await firstComments.journal.flush();
  const store = new CommentStore(storage);
  const flaky = await comments({
    get: async () => { throw failure; }, save: (path, threads) => store.save(path, threads),
    rename: (from, to) => store.rename(from, to), delete: path => store.delete(path)
  });
  await flaky.runner.rename("a.md", "b.md");
  flaky.runner.dispose();
  await flaky.journal.flush();
  const restored = await comments();
  await restored.runner.open("b.md");
  expect(restored.runner.queues.get(id)?.[0]).toMatchObject({ text: "kept", attachments: [image("c0")] });
  expect(cleanup).not.toHaveBeenCalled();
});

it("only accepts plugin image paths from saved queues", () => {
  expect(savedAttachments([
    image("ab-12"), { path: "../secret.png", name: "x" }, { path: "/etc/passwd", name: "y" },
    { path: "attachments/../chats/a.png", name: "z" }, { path: "attachments/ab.svg", name: "w" }
  ])).toEqual([image("ab-12")]);
});

it("replaces queued attachments and releases only removed ones", async () => {
  const { runner } = await chat();
  runner.send("running", [], undefined, runtime);
  runner.send("", [image("a1"), image("a2")], undefined, runtime);
  const item = runner.queue[0]!;
  expect(() => runner.editQueued(item.id, "", [])).toThrow();
  expect(item.attachments).toHaveLength(2);
  runner.editQueued(item.id, "", [image("a2"), image("a3")]);
  expect(item.attachments).toEqual([image("a2"), image("a3")]);
  expect(cleanup.mock.calls).toEqual([[image("a1").path]]);

  const c = await comments();
  await c.runner.open("a.md");
  c.runner.startDraft(documentAnchor());
  await c.runner.send("running", [], undefined, runtime, true);
  const id = c.runner.threads[0]!.id;
  await c.runner.send("x", [image("b1")], id, runtime, true);
  c.runner.editQueued(id, c.runner.queues.get(id)![0]!.id, "x", [image("b2")]);
  expect(c.runner.queues.get(id)![0]!.attachments).toEqual([image("b2")]);
  expect(cleanup).toHaveBeenLastCalledWith(image("b1").path);

  const i = await inline();
  const session = i.runner.beginCompose("n.md", { from: 0, to: 0 });
  await i.runner.send(session.id, "running", undefined, true);
  await i.runner.send(session.id, "x", undefined, true, [image("c1")]);
  i.runner.editQueued(session.id, i.runner.queueOf(session.id)[0]!.id, "x", []);
  expect(i.runner.queueOf(session.id)[0]!.attachments).toEqual([]);
  expect(cleanup).toHaveBeenLastCalledWith(image("c1").path);
});

it("keeps a pinned correction at the head", async () => {
  const claude: RuntimeChoice = { agent: "claude", model: "", thinking: "" };
  const { runner } = await chat();
  runner.send("running", [], undefined, claude);
  await vi.waitFor(() => expect(runner.active?.canSteer).toBe(true));
  runner.send("one", [], undefined, claude);
  runner.send("two", [], undefined, claude);
  const [one, two] = runner.queue;
  await runner.promoteQueued(two!.id);
  runner.moveQueued(one!.id, two!.id);
  expect(runner.queue.map(item => item.text)).toEqual(["two", "one"]);
});
