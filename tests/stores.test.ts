import { historyKey } from "../src/core/noteHistory";
import { moveFolderHistory, PendingDrafts, vaultHistory } from "../src/core/noteRecovery";
import { beforeEach, describe, expect, it } from "vitest";
import { ChatStore } from "../src/core/chatStore";
import { CommentStore } from "../src/core/commentStore";
import { PluginStorage, type VaultStorage } from "../src/core/storage";
import { makeAnchor } from "../src/core/anchorEngine";
import { message, type ChatSession, type CommentThread } from "../src/core/types";
class MemoryAdapter implements VaultStorage {
  files = new Map<string, string | ArrayBuffer>();
  folders = new Set([".obsidian/plugins/miao-obsidian"]);
  fail = "";
  async exists(path: string): Promise<boolean> { return this.files.has(path) || this.folders.has(path); }
  async mkdir(path: string): Promise<void> {
    if (this.folders.has(path)) throw new Error("exists");
    this.folders.add(path);
  }
  async read(path: string): Promise<string> {
    const value = this.files.get(path);
    if (typeof value !== "string") throw new Error("not a JSON file");
    return value;
  }
  async write(path: string, value: string): Promise<void> {
    if (path.includes(this.fail) && this.fail) { this.fail = ""; throw new Error("write failed"); }
    this.files.set(path, value);
  }
  async writeBinary(path: string, value: ArrayBuffer): Promise<void> { this.files.set(path, value); }
  async remove(path: string): Promise<void> { this.files.delete(path); }
}
let adapter: MemoryAdapter, storage: PluginStorage;
beforeEach(async () => {
  adapter = new MemoryAdapter();
  storage = new PluginStorage(adapter, ".obsidian/plugins/miao-obsidian");
  await storage.init();
});
const sample = (id: string, title: string, updatedAt = 1): ChatSession => ({ id, title, updatedAt, messages: [] });
const thread = (id: string): CommentThread => ({ id, anchor: makeAnchor("xx", { from: 0, to: 1 })!, messages: [] });
describe("ChatStore", () => {
  it("stores sidecars, stable index updates, sort order and save snapshots", async () => {
    const store = new ChatStore(storage);
    const item = sample("a", "A", 3);
    const first = store.save(item);
    const second = store.save(sample("b", "B", 4));
    item.title = "mutated later";
    await Promise.all([first, second]);
    expect((await store.list()).map(item => item.id)).toEqual(["b", "a"]);
    expect(await new ChatStore(storage).get("a")).toMatchObject({ title: "A" });
    expect(adapter.files.has(storage.path("chats/a.json"))).toBe(true);
    await store.save(sample("a", "new", 5));
    expect((await store.list()).map(item => item.title)).toEqual(["new", "B"]);
  });
  it("returns attachment cleanup candidates and rejects path traversal", async () => {
    const store = new ChatStore(storage);
    const item = sample("a", "A");
    item.messages.push(message("user", "photo", [{ path: "attachments/abc.png", name: "a.png" }]));
    await store.save(item);
    expect(await store.delete("a")).toEqual(["attachments/abc.png"]);
    expect(await store.get("a")).toBeUndefined();
    expect(await store.list()).toEqual([]);
    await expect(store.get("../settings")).rejects.toThrow("无效");
  });
  it("keeps later saves working after adapter failure", async () => {
    const store = new ChatStore(storage);
    adapter.fail = "chats/a";
    await expect(store.save(sample("a", "A"))).rejects.toThrow("write failed");
    await store.save(sample("b", "B"));
    expect((await store.list()).map(item => item.title)).toEqual(["B"]);
  });
});
describe("CommentStore", () => {
  it("assigns an id independent of note path and preserves it across a file and folder rename", async () => {
    const store = new CommentStore(storage);
    await Promise.all([store.save("folder/A.md", [thread("a")]), store.save("folder/B.md", [thread("b")])]);
    const id = (await store.get("folder/A.md"))?.id;
    await store.rename("folder/A.md", "folder/new.md");
    await store.rename("folder", "next");
    expect(await store.get("folder/A.md")).toBeUndefined();
    expect(await new CommentStore(storage).get("next/new.md")).toMatchObject({ id, threads: [{ id: "a" }] });
    expect((await store.get("next/B.md"))?.threads[0]?.id).toBe("b");
    expect(adapter.files.has(storage.path("comments/" + id + ".json"))).toBe(true);
  });
  it("deletes only matching note/folder sidecars and reports their attachments", async () => {
    const store = new CommentStore(storage);
    const entry = thread("a");
    entry.messages.push(message("user", "attach", [{ path: "attachments/abc.png", name: "a.png" }]));
    await store.save("folder/A.md", [entry]);
    await store.save("folder-extra/A.md", [thread("b")]);
    expect(await store.delete("folder")).toEqual(["attachments/abc.png"]);
    expect(await store.get("folder/A.md")).toBeUndefined();
    expect((await store.get("folder-extra/A.md"))?.threads).toHaveLength(1);
    expect(await store.delete("folder")).toEqual([]);
  });
});
describe("PluginStorage", () => {
  it("writes attachments via vault.adapter, validates MIME and accepts idempotent cleanup", async () => {
    const attach = await storage.attach(new File(["image"], "a.png", { type: "image/png" }));
    expect(attach.path).toMatch(/^attachments\/[0-9a-f-]+\.png$/);
    expect(adapter.files.get(storage.path(attach.path))).toBeInstanceOf(ArrayBuffer);
    await storage.removeAttachment("../anything");
    await storage.removeAttachment(attach.path);
    await storage.removeAttachment(attach.path);
    expect(adapter.files.has(storage.path(attach.path))).toBe(false);
    await expect(storage.attach(new File(["bad"], "a.bin", { type: "application/octet-stream" }))).rejects.toThrow("PNG");
  });
});

describe("note recovery on rename", () => {
  const edit = { engine: "pi", source: "slash", prompt: "fix", before: "a", after: "b" } as const;

  it("serializes a folder move between writes and preserves recovery after reload", async () => {
    const history = vaultHistory(storage);
    const first = history.record("a/b/n.md", edit);
    const sibling = history.record("ab/n.md", edit);
    const move = moveFolderHistory(history, "a", "c", [{ path: "c/b/n.md" }, { path: "ab/n.md" }]);
    const duplicate = history.rename("a/b/n.md", "c/b/n.md");
    const second = history.record("c/b/n.md", { ...edit, before: "b", after: "z" });
    await Promise.all([first, sibling, move, duplicate, second]);
    const loaded = vaultHistory(storage);
    expect(await loaded.list("a/b/n.md")).toEqual([]);
    expect(await loaded.list("ab/n.md")).toHaveLength(1);
    expect((await loaded.list("c/b/n.md")).map(x => x.id)).toEqual([(await second).id, (await first).id]);
    expect(await loaded.restore("c/b/n.md", (await second).id, "z")).toMatchObject({ ok: true, text: "b" });
  });

  it("archives a previous occupant separately and retains the source on failed writes", async () => {
    const history = vaultHistory(storage);
    const source = await history.record("a.md", edit);
    const previous = await history.record("b.md", { ...edit, before: "unrelated" });
    adapter.fail = historyKey("b.md");
    await expect(history.rename("a.md", "b.md")).rejects.toThrow("write failed");
    expect(await history.get("a.md", source.id)).toEqual(source);
    expect(await history.get("b.md", previous.id)).toEqual(previous);
    await history.rename("a.md", "b.md");
    expect(await history.get("b.md", source.id)).toEqual(source);
    expect(await history.get("b.md", previous.id)).toBeUndefined();
    expect([...adapter.files].some(([key, value]) =>
      key.includes("/history/archive-") && JSON.parse(String(value)).entries[0].id === previous.id)).toBe(true);
  });

  it("moves dismissed drafts across folder and file renames without dropping concurrent writes", async () => {
    const drafts = new PendingDrafts(storage);
    const row = { notePath: "a/b.md", base: "a", current: "b", proposed: "c", prompt: "x", range: { from: 1, to: 1 }, at: 1 };
    await Promise.all([
      drafts.save("dismissed", row),
      drafts.save("sibling", { ...row, notePath: "ab/b.md" }),
      drafts.rename("a", "c"),
      drafts.save("new", { ...row, notePath: "c/b.md" }),
      drafts.rename("c/b.md", "c/d.md"),
      drafts.remove("new")
    ]);
    expect(await new PendingDrafts(storage).load()).toEqual({
      dismissed: { ...row, notePath: "c/d.md" },
      sibling: { ...row, notePath: "ab/b.md" }
    });
  });
});
