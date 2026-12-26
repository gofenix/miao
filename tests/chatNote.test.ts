import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { readChatNote } from "../src/core/chatNote";
import { NoteGate } from "../src/core/noteGate";
import { mapSubmittedRange } from "../src/core/submittedRange";
import type { NoteContext } from "../src/core/types";
import { VaultChat } from "../src/core/vaultChatRunner";
import { piArguments } from "../src/runtime/piAdapter";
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
  const repo = store(), seen: string[] = [], prompts: string[] = [];
  const files = { snapshot: async () => new Map([["renamed/b.md", old]]), disk: async () => disk,
    resolveTarget: (name: string) => name, removeCreated: vi.fn(), update: vi.fn() };
  const chat = new VaultChat(repo, async (request, observer) => {
    prompts.push(request.prompt);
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
    expect(prompts).toEqual(["first", "[Obsidian · Current note: renamed/b.md · L3-L3]\n\nsecond"]);
    expect(JSON.stringify(repo.save.mock.calls)).not.toContain("[Obsidian");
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

it("sends one location to Pi per bound turn, keeps steering verbatim and detaches on the same session", async () => {
  const argv: string[][] = [], steer = vi.fn(async () => {});
  const started = latch(), finish = latch();
  const path = "项目/周报\r\n第 2 期.md", snapshot = "首行\r\n甲\r\n乙\r\n末行";
  const note = { path, title: "周报" };
  const chat = new VaultChat(store(), async (request, observer) => {
    argv.push(piArguments({ ...request, binary: "pi", cwd: "/" }));
    observer.session("pi-session");
    if (argv.length === 1) {
      request.steering!.send = steer;
      started.open();
      await finish.wait;
    }
    observer.event({ type: "text", delta: "ok" });
  }, vi.fn(), vi.fn(), undefined, async attached => {
    if (!attached) return;
    const anchor = argv.length === 0 ? { from: snapshot.indexOf("甲"), to: snapshot.indexOf("末") }
      : argv.length === 1 ? { from: 2, to: 2 } : undefined;
    return prepareHistoryBinding({ note: attached.path, anchor, files: { body: attached.path }, historyRoot: "/tmp",
      tools: { history: "miao-history.cjs" } }, "extension", undefined, { liveBody: attached.path, snapshot });
  });
  try {
    chat.send("只看这里\n原话", [], note);
    await started.wait;
    await chat.steer("补充");
    expect(steer).toHaveBeenCalledWith("补充");
    chat.send("光标", [], note);
    chat.send("无选区", [], { path: "另一篇.md", title: "另一篇" });
    chat.toggleAttachNote();
    chat.send("不附带", [], note);
    finish.open();
    await vi.waitFor(() => expect(argv.length === 4 && !chat.active).toBe(true));
    expect(argv.map(args => args.at(-1))).toEqual([
      "[Obsidian · Current note: 项目/周报 第 2 期.md · L2-L3]\n\n只看这里\n原话",
      "[Obsidian · Current note: 项目/周报 第 2 期.md]\n\n光标",
      "[Obsidian · Current note: 另一篇.md]\n\n无选区",
      "不附带"
    ]);
    for (const args of argv.slice(1)) expect(args).toContain("pi-session");
    expect(chat.session?.messages.at(-1)?.sourcePath).toBe(path);
    expect(chat.session?.messages.filter(item => item.role === "user").map(item => item.text))
      .toEqual(["只看这里\n原话", "补充", "光标", "无选区", "不附带"]);
  } finally { finish.open(); chat.dispose(); }
});

it("checks the saved selection at retry without storing note contents", async () => {
  const { retryNote } = await import("../src/core/chatNote");
  const saved = retryNote(attached())!;
  const read = (body: string) => readChatNote(saved, new NoteGate(), async () => body, () => undefined);
  expect(JSON.stringify(saved)).not.toContain("selected");
  expect((await read("alpha\nselected\nchanged")).anchor).toEqual({from:6,to:14,target:"body"});
  await expect(read("alpha\nreplaced\nomega")).rejects.toThrow("原位置已变化");
});
