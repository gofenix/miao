import { expect, it, vi } from "vitest";
import { updateMarkdownNote } from "../src/editor/noteWrite";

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
