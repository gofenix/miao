import { expect, it, vi } from "vitest";
import { VaultChat } from "../src/core/vaultChatRunner";
import { VaultTurnEdits, type VaultUndoAccess } from "../src/core/vaultUndo";
import type { ChatSession } from "../src/core/types";

function vault() {
  const docs = new Map([["note.md", "head\nold\ntail\n"], ["person.md", "unchanged\n"]]);
  const access: VaultUndoAccess = {
    snapshot: async () => new Map(docs),
    disk: async path => docs.get(path) ?? null,
    resolveTarget: path => path,
    update: async (path, change) => { docs.set(path, change(docs.get(path)!)); },
    removeCreated: async (path, expected) => {
      if (docs.get(path) !== expected) throw new Error("new file has changes");
      docs.delete(path);
    }
  };
  return { docs, access };
}
it("safely undoes verified modifications and creations in one click, without reverting user edits", async () => {
  const { docs, access } = vault();
  const store = new Map<string, ChatSession>();
  const chat = new VaultChat({
    list: async () => [], get: async id => store.get(id),
    save: async item => { store.set(item.id, structuredClone(item)); }, delete: async () => []
  }, async (_request, observer) => {
    for (const [id, path, kind, text] of [
      ["a", "note.md", "modify", "head\nnew\ntail\n"], ["b", "new.md", "create", "created"]
    ] as const) {
      observer.event({ type: "tool-start", id, name: "write", target: path, summary: path, mutation: { content: text } });
      docs.set(path, text);
      chat.fileChanged({ path, kind });
      observer.event({ type: "tool-end", id, failed: false, summary: "done" });
    }
    docs.set("person.md", "user changed this");
    chat.fileChanged({ path: "person.md", kind: "modify" });
  }, async () => {}, vi.fn(), access);
  chat.send("change note", []);
  await vi.waitFor(() => expect(chat.active).toBeUndefined());
  const reply = chat.session!.messages[1]!;
  expect(reply.fileUndo?.map(item => item.path)).toEqual(["note.md", "new.md"]);
  docs.set("note.md", "HEAD\nnew\ntail\n");
  docs.set("new.md", "created then manually edited");
  await expect(chat.undoFiles(reply.id)).rejects.toThrow("new file has changes");
  expect(docs.get("note.md")).toBe("HEAD\nold\ntail\n");
  expect(docs.get("person.md")).toBe("user changed this");
  expect(docs.get("new.md")).toBe("created then manually edited");
  docs.set("new.md", "created");
  await chat.undoFiles(reply.id);
  expect(docs.has("new.md")).toBe(false);
  expect(store.get(chat.session!.id)?.messages[1]?.fileUndo?.every(item => item.reverted)).toBe(true);
});
it("only records confirmed Pi effects, never unsigned or mismatched mutations", async () => {
  const { docs, access } = vault();
  const effects = new VaultTurnEdits(await access.snapshot(), access);
  effects.push({ type: "tool-start", id: "a", name: "edit", target: "note.md", summary: "", mutation: { edits: [{ oldText: "old", newText: "new" }] } });
  effects.push({ type: "tool-end", id: "a", summary: "", failed: false });
  docs.set("note.md", "head\nnew\ntail\n");
  effects.push({ type: "tool-start", id: "x", name: "write", target: "person.md", summary: "", mutation: { content: "expected" } });
  effects.push({ type: "tool-end", id: "x", summary: "", failed: false });
  docs.set("person.md", "not the expected content");
  expect(await effects.finish()).toEqual([{ path: "note.md", before: "head\nold\ntail\n", after: "head\nnew\ntail\n" }]);
});
