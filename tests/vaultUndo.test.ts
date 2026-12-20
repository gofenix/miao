import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VaultChat } from "../src/core/vaultChatRunner";
import { VaultTurnEdits, type VaultUndoAccess } from "../src/core/vaultUndo";
import type { HistoryBinding } from "../src/runtime/historyBinding";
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

const restoreDirs: string[] = [];
afterEach(async () => {
  await Promise.all(restoreDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function stagedBinding(snapshot: string, proposed: string): Promise<HistoryBinding> {
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-restore-"));
  restoreDirs.push(root);
  const body = path.join(root, "body.md");
  await writeFile(body, proposed);
  return {
    location: {
      note: "note.md",
      files: { body },
      tools: { history: "/plugin/miao-history.cjs" },
      historyRoot: root
    },
    locationFile: path.join(root, "location.json"),
    mcpConfigFile: path.join(root, "mcp.json"),
    piExtension: path.join(root, "ext.js"),
    env: {},
    root,
    liveBody: "/vault/note.md",
    snapshot,
    nodeCommand: process.execPath,
    dispose: async () => {}
  };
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
it.each([true, false])("records only verified Markdown writes and keeps prompts local (attached: %s)", async attached => {
  const { docs, access } = vault();
  const record = vi.fn();
  const chat = new VaultChat(
    { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
    async (_request, observer) => {
      for (const target of ["note.md", "person.md", "new.MD", "image.png", "mismatch.md"]) {
        observer.event({ type: "file-change", target, mutation: { content: "verified" } });
        docs.set(target, target === "mismatch.md" ? "other" : "verified");
      }
      docs.set("watcher.md", "written elsewhere");
      chat.fileChanged({ path: "watcher.md", kind: "create" });
    }, async () => {}, vi.fn(), access, undefined, record
  );
  chat.send("private question", [], attached ? { path: "note.md", title: "note" } : undefined);
  await vi.waitFor(() => expect(chat.active).toBeUndefined());
  const shared = { engine: "pi", after: "verified", prompt: "", source: "chat" };
  expect(record.mock.calls.map(([edit]) => edit)).toEqual([
    { ...shared, notePath: "note.md", before: "head\nold\ntail\n", prompt: attached ? "private question" : "" },
    { ...shared, notePath: "person.md", before: "unchanged\n" },
    { ...shared, notePath: "new.MD", before: "" }
  ]);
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
it("checks Codex patch output against disk and excludes unverified edits", async () => {
  const { docs, access } = vault();
  const effects = new VaultTurnEdits(await access.snapshot(), access);
  effects.push({ type: "file-change", target: "note.md", mutation: { patch: "@@ -2 +2 @@\n-old\n+new\n" } });
  effects.push({ type: "file-change", target: "person.md", mutation: { content: "different" } });
  docs.set("note.md", "head\nnew\ntail\n");
  expect(await effects.finish()).toEqual([{ path: "note.md", before: "head\nold\ntail\n", after: "head\nnew\ntail\n" }]);
});

describe("staged history restore write-back safety", () => {
  it("does not apply staged restore when the turn is stopped", async () => {
    const { docs, access } = vault();
    const baseline = docs.get("note.md")!;
    const binding = await stagedBinding(baseline, "head\nrestored\ntail\n");
    const edits: unknown[] = [];
    const chat = new VaultChat(
      { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
      async () => { throw new DOMException("已停止", "AbortError"); },
      async () => {}, vi.fn(), access,
      async () => binding,
      info => { edits.push(info); }
    );
    chat.send("restore", [], { path: "note.md", title: "note" });
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(docs.get("note.md")).toBe(baseline);
    expect(edits).toEqual([]);
    expect(chat.session!.messages[1]?.status).toBe("stopped");
  });

  it("does not apply staged restore when the turn errors", async () => {
    const { docs, access } = vault();
    const baseline = docs.get("note.md")!;
    const binding = await stagedBinding(baseline, "head\nrestored\ntail\n");
    const edits: unknown[] = [];
    const chat = new VaultChat(
      { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
      async () => { throw new Error("runtime failed"); },
      async () => {}, vi.fn(), access,
      async () => binding,
      info => { edits.push(info); }
    );
    chat.send("restore", [], { path: "note.md", title: "note" });
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(docs.get("note.md")).toBe(baseline);
    expect(edits).toEqual([]);
    expect(chat.session!.messages[1]?.status).toBe("error");
  });

  it("applies a successful restore once and skips duplicate fileUndo history", async () => {
    const { docs, access } = vault();
    const baseline = docs.get("note.md")!;
    docs.set("other.md", baseline);
    const restored = "head\nrestored\ntail\n";
    const binding = await stagedBinding(baseline, restored);
    const edits: Array<{ source?: string; before: string; after: string }> = [];
    const chat = new VaultChat(
      { list: async () => [], get: async () => undefined, save: async () => {}, delete: async () => [] },
      async (_request, observer) => {
        // Claim the same final text via a tool mutation, but leave disk at baseline so
        // the plugin restore lands first; finish() then verifies the same bytes.
        observer.event({
          type: "tool-start", id: "w", name: "write", target: "note.md", summary: "note.md",
          mutation: { content: restored }
        });
        observer.event({ type: "tool-end", id: "w", failed: false, summary: "done" });
        // Identical bytes on a different note are a separate verified edit.
        observer.event({ type: "file-change", target: "other.md", mutation: { content: restored } });
        docs.set("other.md", restored);
        observer.session("s1");
      },
      async () => {}, vi.fn(), access,
      async () => binding,
      info => { edits.push({ source: info.source, before: info.before, after: info.after }); }
    );
    chat.send("restore version", [], { path: "note.md", title: "note" });
    await vi.waitFor(() => expect(chat.active).toBeUndefined());
    expect(docs.get("note.md")).toBe(restored);
    expect(edits).toEqual([
      { source: "restore", before: baseline, after: restored },
      { source: "chat", before: baseline, after: restored }
    ]);
    expect(chat.session!.messages[1]?.status).toBe("done");
    expect(chat.session!.messages[1]?.fileUndo).toEqual([
      { path: "note.md", before: baseline, after: restored },
      { path: "other.md", before: baseline, after: restored }
    ]);
  });
});
