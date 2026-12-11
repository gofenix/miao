import { expect, it, vi } from "vitest";
import { renameMarkdownTitle, updateMarkdownNote } from "../src/editor/noteWrite";

const editor = () => ({
  getValue: () => "A old B",
  offsetToPos: (ch: number) => ({ line: 0, ch }),
  replaceRange: vi.fn()
});
it("touches only the smallest interval of an open source editor, preserving editor undo history", async () => {
  const view = editor(), process = vi.fn();
  await updateMarkdownNote(() => view, process, current => current.replace("old", "new"));
  expect(view.replaceRange).toHaveBeenCalledWith("new", { line: 0, ch: 2 }, { line: 0, ch: 5 }, "miao-agent-edit");
  expect(process).not.toHaveBeenCalled();
});
it("uses the current contents inside Vault.process when reading or viewing a different note", async () => {
  let disk = "changed\nold\n";
  const process = vi.fn(async (fn: (text: string) => string) => { disk = fn(disk); });
  await updateMarkdownNote(() => undefined, process, current => current.replace("old", "new"));
  expect(process).toHaveBeenCalledOnce();
  expect(disk).toBe("changed\nnew\n");
  let writes = 0;
  await updateMarkdownNote(() => undefined, async fn => { fn(disk); writes++; }, current => current);
  expect(writes).toBe(0);
});
it("does not write behind a source editor that opens while waiting on the Vault lock", async () => {
  const view = editor();
  let opened = false, writes = 0;
  await updateMarkdownNote(() => opened ? view : undefined, async fn => {
    opened = true;
    fn("differing disk version");
    writes++;
  }, current => current.replace("old", "new"));
  expect(view.replaceRange).toHaveBeenCalledOnce();
  expect(writes).toBe(0);
});

it("hands the original file object and same-folder destination to Obsidian's rename operation", async () => {
  const file = { path: "folder/Old.MD", contents: "# Keep this heading" };
  const occupied = vi.fn(async () => false);
  const rename = vi.fn(async (original: typeof file, next: string) => { original.path = next; });
  expect(await renameMarkdownTitle(file, "folder/Old.MD", "Old", "New", occupied, rename)).toBe("folder/New.MD");
  expect(occupied).toHaveBeenCalledWith("folder/New.MD");
  expect(rename).toHaveBeenCalledWith(file, "folder/New.MD");
  expect(rename.mock.calls[0]?.[0]).toBe(file);
  expect(file.contents).toBe("# Keep this heading");
});

it("rejects an occupied destination and a stale source without invoking the rename operation", async () => {
  const file = { path: "folder/Old.md" };
  const rename = vi.fn();
  await expect(renameMarkdownTitle(file, file.path, "Old", "New", async () => true, rename)).rejects.toThrow("已存在");
  await expect(renameMarkdownTitle(file, file.path, "Old", "New", async () => {
    file.path = "folder/Moved.md";
    return false;
  }, rename)).rejects.toThrow("已移动");
  await expect(renameMarkdownTitle(file, file.path, "Old", "New", async () => false, rename)).rejects.toThrow("后来又改过");
  expect(rename).not.toHaveBeenCalled();
});

it("does not report a rename as applied if the host returns without changing the file path", async () => {
  const file = { path: "Old.md" };
  await expect(renameMarkdownTitle(file, file.path, "Old", "New", async () => false, async () => {})).rejects.toThrow("未确认");
});
