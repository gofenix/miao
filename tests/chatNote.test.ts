import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { readChatNote } from "../src/core/chatNote";
import { NoteGate } from "../src/core/noteGate";
import { mapSubmittedRange } from "../src/core/submittedRange";
import type { NoteContext } from "../src/core/types";
import { VaultChat } from "../src/core/vaultChatRunner";
import { prepareHistoryBinding } from "../src/runtime/historyBinding";

function attached(snapshot = "alpha\nselected\nomega"): NoteContext {
  return { path: "dir/n.md", title: "n", editor: { snapshot, anchor: { from: 6, to: 14, target: "body" } } };
}
const store = () => ({ save: vi.fn(async () => {}), list: async () => [], get: async () => undefined, delete: async () => [] });
function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

it("binds the latest gated body and original selection after a queue wait, with no snapshot persisted", async () => {
  const gate = new NoteGate(), first = latch(), release = latch(), reading = latch();
  const submitted = attached(), old = submitted.editor!.snapshot, current = "NEW\n" + old;
  let disk = old;
  const repo = store(), seen: string[] = [];
  const files = { snapshot: async () => new Map([["renamed/b.md", old]]), disk: async () => disk,
    resolveTarget: (name: string) => name, removeCreated: vi.fn(), update: vi.fn() };
  const chat = new VaultChat(repo, async (request, observer) => {
    if (request.prompt === "first") { await first.wait; return; }
    const env = request.env!;
    seen.push(await readFile(env.MIAO_BODY!, "utf8"), await readFile(env.MIAO_LOCATION!, "utf8"));
    reading.open();
    await release.wait;
    disk = current + "!";
    observer.event({ type: "file-change", target: "renamed/b.md", mutation: { content: disk } });
  }, vi.fn(), vi.fn(), files, async note => {
    if (!note) return;
    const { path, anchor, snapshot } = await readChatNote(note, gate, async () => disk, () => undefined);
    return prepareHistoryBinding({ note: path, anchor, files: { body: path }, historyRoot: "/tmp",
      tools: { history: "miao-history.cjs" } }, "extension", undefined, { liveBody: path, snapshot });
  });
  const hold = latch();
  const writing = gate.run("renamed/b.md", async () => { await hold.wait; disk = current; });
  try {
    chat.send("first", []);
    chat.send("second", [], submitted);
    chat.renameNote("dir", "renamed");
    chat.renameNote("renamed/n.md", "renamed/b.md");
    expect(chat.queue[0]).toMatchObject({ sourcePath: "renamed/b.md", note: { path: "renamed/b.md", title: "b" } });
    first.open();
    await vi.waitFor(() => expect(chat.active?.item.text).toBe("second"), { interval: 2 });
    expect(chat.active?.canSteer).toBe(false);
    expect(seen).toEqual([]);
    hold.open();
    await writing;
    await reading.wait;
    expect(seen[0]).toBe(current);
    expect(JSON.parse(seen[1]!)).toMatchObject({ note: "renamed/b.md", anchor: { from: 10, to: 18, target: "body" } });
    expect(seen[1]).not.toContain("selected");
    expect(chat.matchesActiveNote({ path: "renamed/b.md", title: "b",
      editor: { snapshot: current, anchor: { from: 10, to: 18, target: "body" } } })).toBe(true);
    expect(JSON.stringify(repo.save.mock.calls)).not.toContain("selected");
    release.open();
    await vi.waitFor(() => expect(chat.active).toBeUndefined(), { interval: 2 });
    expect(chat.session?.messages.at(-1)?.fileUndo?.[0]?.before).toBe(current);
  } finally { first.open(); hold.open(); release.open(); chat.dispose(); }
});

it("updates in-flight note and source paths on rename, including detached queued messages", async () => {
  const hold = latch();
  const chat = new VaultChat(store(), async () => hold.wait, vi.fn(), vi.fn());
  chat.send("first", [], attached());
  await vi.waitFor(() => expect(chat.active?.canSteer).toBe(true), { interval: 2 });
  chat.toggleAttachNote();
  chat.send("next", [], attached());
  chat.renameNote("dir", "new");
  expect(chat.active?.item.note?.path).toBe("new/n.md");
  expect(chat.session?.messages.at(-1)?.sourcePath).toBe("new/n.md");
  expect(chat.queue[0]?.sourcePath).toBe("new/n.md");
  expect(chat.queue[0]?.note).toBeUndefined();
  hold.open(); chat.dispose();
});

it("maps rewritten text and a caret between same-line edits, rejecting deleted or misleading repeated selections", () => {
  const range = { from: 6, to: 14 };
  expect(mapSubmittedRange("alpha\nselected\nomega", "alpha\nnew\nomega", range)).toEqual({ from: 6, to: 9 });
  expect(mapSubmittedRange("alpha\nselected\nomega", "alpha\nomega", range)).toBeUndefined();
  expect(mapSubmittedRange("alpha\nselected\nomega\nselected", "alpha\nomega\nselected", range)).toBeUndefined();
  expect(mapSubmittedRange("old left right end", "longer left right tail", { from: 8, to: 8 })).toEqual({ from: 11, to: 11 });
  expect(mapSubmittedRange("head\nbody", "x\nhead\nbody", { from: 7, to: 7 })).toEqual({ from: 9, to: 9 });
});

it("saves a confirmed dirty view once, never overwrites a newer disk and rejects unverified differences", async () => {
  let disk = "old";
  const view = { dirty: true, lastSavedData: "old", editor: { getValue: () => "typed" }, save: vi.fn(async () => { disk = "typed"; }) };
  const read = () => readChatNote({ path: "n.md", title: "n" }, new NoteGate(), async () => disk, () => view);
  expect((await read()).snapshot).toBe("typed");
  view.dirty = false;
  view.lastSavedData = "typed";
  disk = "external";
  expect((await read()).snapshot).toBe("external");
  view.dirty = true;
  await expect(read()).rejects.toThrow("发生变化");
  expect(view.save).toHaveBeenCalledOnce();
  expect(disk).toBe("external");
});

it("reports a failed attachment without running an unbound model", async () => {
  const execute = vi.fn();
  const chat = new VaultChat(store(), execute, vi.fn(), vi.fn(), undefined, async note => {
    await readChatNote(note!, new NoteGate(), async () => "alpha\nomega", () => undefined);
    return undefined;
  });
  chat.send("use selection", [], attached());
  await vi.waitFor(() => expect(chat.active).toBeUndefined(), { interval: 2 });
  expect(execute).not.toHaveBeenCalled();
  expect(chat.session?.messages.at(-1)).toMatchObject({ status: "error", error: expect.stringContaining("原选区") });
  chat.dispose();
});
