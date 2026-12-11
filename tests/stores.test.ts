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
