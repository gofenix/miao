import { expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadPlugin } from "./pluginHost";

it("opens exact paths, guards stale and superseded jumps and keeps selection intact", async () => {
  const Plugin = await loadPlugin();
  const host = new Plugin();
  const file = Object.assign(new Plugin.TFile(), { path: "folder/n.md" });
  const png = Object.assign(new Plugin.TFile(), { path: "folder/n.png" });
  const before = "甲\r\n同\r\n乙", after = "A\r\n同\r\nB";
  const edit = { path: file.path, before, after };
  let live = "A\n同\nB", mode = "source";
  const editor = { getValue: () => live, scrollIntoView: vi.fn(), setSelection: vi.fn() };
  const view = Object.assign(new Plugin.MarkdownView(), { file, editor, getMode: () => mode, setEphemeralState: vi.fn() });
  const leaf = { view };
  const openFile = vi.fn();
  const revealLeaf = vi.fn();
  host.app = {
    workspace: { getMostRecentLeaf: () => leaf, getLeavesOfType: () => [leaf], getLeaf: () => ({ openFile }), revealLeaf },
    vault: { getAbstractFileByPath: (p: string) => [file, png].find(item => p === item.path), read: async () => live }
  };
  await host.openEditLocation(file.path, edit, 1);
  const from = { line: 2, ch: 0 };
  expect(editor.scrollIntoView).toHaveBeenCalledWith({ from, to: from }, true);
  expect(editor.setSelection).not.toHaveBeenCalled();
  live = "other";
  await expect(host.openEditLocation(file.path, edit)).rejects.toThrow("正文已变化");
  await expect(host.openEditLocation("other/n.md", edit)).rejects.toThrow("找不到原文件");
  expect(editor.scrollIntoView).toHaveBeenCalledOnce();
  live = after;
  mode = "preview";
  await host.openEditLocation(file.path, edit, 1);
  expect(view.setEphemeralState).toHaveBeenCalledWith({ line: 2 });
  let resume!: () => void;
  revealLeaf.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
  const older = host.openEditLocation(file.path, edit);
  await host.openEditLocation(png.path);
  expect(openFile).toHaveBeenCalledWith(png);
  resume();
  await older;
  expect(view.setEphemeralState).toHaveBeenCalledOnce();
});

it("preflights disk and every editor, including a missing or not-yet-indexed note", async () => {
  const Plugin = await loadPlugin(), host = new Plugin();
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-undo-"));
  try {
    const file = Object.assign(new Plugin.TFile(), { path: "n.md" });
    await writeFile(path.join(root, file.path), "saved");
    let indexed = true, exists = true;
    const leaves = ["saved", "draft"].map(value => ({ view: Object.assign(new Plugin.MarkdownView(),
      { file, getMode: () => "source", editor: { getValue: () => value } }) }));
    host.app = { workspace: { getLeavesOfType: () => leaves }, vault: { getAbstractFileByPath: () => indexed ? file : null } };
    host.adapter = { getBasePath: () => root, exists: async () => exists, read: async () => "saved" };
    const access = host.vaultUndoAccess({});
    await expect(access.readForUndo(file.path)).rejects.toThrow("尚未同步");
    leaves.pop();
    expect(await access.readForUndo(file.path)).toBe("saved");
    indexed = false;
    await expect(access.readForUndo(file.path)).rejects.toThrow("索引");
    exists = false;
    await expect(access.readForUndo(file.path)).rejects.toThrow("尚未同步");
    leaves.pop();
    expect(await access.readForUndo(file.path)).toBeNull();
  } finally { await rm(root, { force: true, recursive: true }); }
});

it("retains the comment receipt through follow-up and failed undo, then retires it on success", async () => {
  const Plugin = await loadPlugin(), host = new Plugin();
  const edit = { status: "applied", base: "before", appliedText: "after", reverted: false };
  const resolveEdit = vi.fn().mockRejectedValueOnce(new Error("conflict"))
    .mockImplementationOnce(async () => { edit.reverted = true; });
  const selectInRail = vi.fn();
  host.comments = { path: "n.md", threads: [{ id: "t", messages: [{ id: "m", editRecord: edit }] }], resolveEdit, selectInRail };
  host.announceOffscreenDone = vi.fn();
  host.revealComment = vi.fn();
  host.commentView = vi.fn();
  host.report = vi.fn();
  try {
    host.showCommentEdit("t", "m");
    const receipt = () => host.applied.get("comment:t:m");
    receipt().actions.continueAdjust();
    expect(selectInRail).toHaveBeenCalledWith("t");
    await receipt().actions.undo();
    expect(host.report).toHaveBeenCalledOnce();
    await receipt().actions.undo();
    expect(receipt()).toBeUndefined();
  } finally { host.applied.dispose(); }
});

it("keeps background comments attached to the originating discussion and never selects the other note", async () => {
  const Plugin = await loadPlugin(), host = new Plugin();
  const reply = { id: "m", editRecord: { status: "applied", base: "old", appliedText: "new" } };
  const thread = { id: "t", messages: [reply] };
  host.comments = { path: "b.md", threads: [], selectInRail: vi.fn() };
  host.announceOffscreenDone = vi.fn();
  host.report = vi.fn();
  host.revealComment = vi.fn();
  host.commentView = vi.fn();
  try {
    host.showCommentEdit("t", "m", "a.md", thread, reply);
    const receipt = host.applied.get("comment:t:m");
    expect(receipt.notePath).toBe("a.md");
    expect(host.announceOffscreenDone).not.toHaveBeenCalled();
    receipt.actions.continueAdjust();
    expect(host.comments.selectInRail).not.toHaveBeenCalled();
    Object.assign(host.comments, { path: "a.md", threads: [thread] });
    receipt.actions.continueAdjust();
    expect(host.comments.selectInRail).toHaveBeenCalledWith("t");
  } finally { host.applied.dispose(); }
});

it("links chat edits to the originating session and never undoes other files via a paragraph", async () => {
  const Plugin = await loadPlugin(), host = new Plugin();
  host.chat = { undoFiles: vi.fn(), select: vi.fn() };
  const reply = { id: "r", agent: "pi", fileUndo: [{ path: "a.md", before: "old", after: "new", reverted: false }] };
  try {
    host.showChatEdits("c", reply);
    const [entry] = host.applied.list("a.md");
    expect(entry.source).toBe("chat");
    await entry.actions.undo();
    expect(host.chat.undoFiles).toHaveBeenCalledWith("r", "c");
    expect(host.chat.select).not.toHaveBeenCalled();
    reply.fileUndo[0]!.reverted = true;
    host.showChatEdits("c", reply);
    expect(host.applied.list()).toHaveLength(0);
    const edit = { path: "a.md", before: "old", after: "new" };
    host.showChatEdits("c", { ...reply, id: "multi", fileUndo: [edit, { ...edit, path: "b.md" }] });
    expect(host.applied.list().map((item: any) => item.actions.undo)).toEqual([undefined, undefined]);
  } finally { host.applied.dispose(); }
});
