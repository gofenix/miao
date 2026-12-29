import { expect, it, vi } from "vitest";
import { ChatStore } from "../src/core/chatStore";
import { PluginStorage } from "../src/core/storage";
import { VaultChat } from "../src/core/vaultChatRunner";
import { QueueJournal } from "../src/core/queueStore";
import { chatEntry, message, type ChatSession } from "../src/core/types";

function setup() {
  const data = new Map<string, string>();
  const read = vi.fn(async (key: string) => data.get(key)!);
  const storage = new PluginStorage({
    exists: async key => data.has(key), read,
    write: async (key, text) => { data.set(key, text); },
    remove: async key => { data.delete(key); },
    mkdir: vi.fn(), writeBinary: vi.fn()
  }, "root");
  const report = vi.fn();
  const store = new ChatStore(storage);
  const chat = new VaultChat(store, vi.fn(), vi.fn(), report);
  return { store, storage, chat, report, read };
}

function sample(id: string, updatedAt: number): ChatSession {
  return { id, updatedAt, title: id, messages: [
    { ...message("user", "old/a.md"), retryNote: { path: "old/a.md", title: "a" } },
    { ...message("assistant", "done"), sourcePath: "old/a.md",
      changes: [{ kind: "rename", oldPath: "prior.md", path: "old/a.md" }],
      fileUndo: [{ path: "old/a.md", before: "before", after: "after" }] },
    { ...message("user", "detached"), retryNote: null, sourcePath: "oldish/a.md" }
  ] };
}

it("keeps retry and undo on the moved note even after old path reuse and restart", async () => {
  const { store, storage, chat, report, read } = setup();
  const rows = [sample("open", 2), sample("cold", 1)];
  for (const row of rows) await store.save(row);
  await storage.write("chats/index.json", rows.map(chatEntry)); // pre-index history
  await chat.init();
  chat.renameNote("old", "new");
  chat.renameNote("new/a.md", "new/b.md");
  expect(chat.session!.messages[0]?.retryNote?.path).toBe("new/b.md");
  chat.dispose();
  await store.list();
  read.mockClear();
  const files = new Map([["old/a.md", "after"], ["new/b.md", "after"]]);
  const retry = vi.fn(async () => undefined);
  const reopened = new ChatStore(storage);
  const runner = new VaultChat(reopened, vi.fn(), vi.fn(), report, {
    snapshot: async () => files, disk: async path => files.get(path) ?? null,
    resolveTarget: name => name, removeCreated: vi.fn(),
    update: async (path, change) => { files.set(path, change(files.get(path)!)); }
  }, retry);
  runner.renameNote("unrelated.png", "other.png");
  expect((await reopened.list()).map(e => e.id)).toEqual(["open", "cold"]);
  expect(read.mock.calls.every(([key]) => key.endsWith("/index.json"))).toBe(true);
  await runner.init();
  for (const row of rows) {
    await runner.select(row.id);
    const [ask, reply, detached] = runner.session!.messages;
    expect(ask).toMatchObject({ text: "old/a.md", retryNote: { path: "new/b.md", title: "b" } });
    expect(reply).toMatchObject({ sourcePath: "new/b.md", changes: row.messages[1]!.changes });
    expect(detached).toMatchObject({ retryNote: null, sourcePath: "oldish/a.md" });
  }
  const [ask, reply] = runner.session!.messages;
  await runner.undoFiles(reply!.id);
  expect(files.get("old/a.md")).toBe("after");
  expect(files.get("new/b.md")).toBe("before");
  runner.send(ask!.text, [], ask!.retryNote!);
  await vi.waitFor(() => expect(runner.active).toBeUndefined(), { interval: 2 });
  expect(retry).toHaveBeenCalledWith(expect.objectContaining({ path: "new/b.md" }));
  expect(report).not.toHaveBeenCalled();
  runner.dispose();
});

it("orders rename against a pending selection and a later save", async () => {
  const { store, chat } = setup();
  await store.save(sample("cold", 1));
  await store.save(sample("open", 2));
  await chat.init();
  const loading = chat.select("cold");
  chat.renameNote("old", "next");
  await loading;
  expect(chat.session!.messages[0]?.retryNote?.path).toBe("next/a.md");
  chat.renameNote("next", "last");
  await chat.followReply("cold", "pi", "last/a.md", "new reply", () => true);
  const saved = await store.get("cold");
  expect(saved!.messages[0]?.retryNote?.path).toBe("last/a.md");
  expect(saved!.messages.at(-1)?.text).toBe("new reply");
  chat.dispose();
});

it("moves restored paused requests without dispatching them", async () => {
  const { store, storage, chat, report } = setup();
  await store.save(sample("cold", 1));
  await storage.write("inline-drafts/queue-chat.json", [
    { chatId: "cold", id: "queued", text: "later", sourcePath: "old/a.md", note: { path: "old/a.md", title: "a" } }
  ]);
  const journal = new QueueJournal(storage, "chat", report);
  const restoring = chat.persistQueue(journal);
  chat.renameNote("old", "stage");
  await restoring;
  chat.renameNote("stage", "next");
  await journal.flush();
  chat.dispose();
  const reloaded = new VaultChat(new ChatStore(storage), vi.fn(), vi.fn(), report);
  await reloaded.persistQueue(new QueueJournal(storage, "chat", report));
  expect(reloaded.queue[0]).toMatchObject({ sourcePath: "next/a.md", note: { path: "next/a.md" } });
  expect(reloaded.paused.has("cold")).toBe(true);
  expect(reloaded.active).toBeUndefined();
  reloaded.dispose();
});
