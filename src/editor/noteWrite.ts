import type { Editor } from "obsidian";
import { minimalEdit } from "../core/lineDiff";

type SourceEditor = Pick<Editor, "getValue" | "offsetToPos" | "replaceRange">;

export async function updateMarkdownNote(
  findEditor: () => SourceEditor | undefined,
  process: (transform: (text: string) => string) => Promise<unknown>,
  transform: (text: string) => string
): Promise<void> {
  const writeEditor = (editor: SourceEditor) => {
    const current = editor.getValue(), next = transform(current);
    if (next === current) return;
    const edit = minimalEdit(current, next);
    editor.replaceRange(edit.text, editor.offsetToPos(edit.from), editor.offsetToPos(edit.to), "miao-agent-edit");
  };
  const live = findEditor();
  if (live) { writeEditor(live); return; }
  const unchanged = new Error(), switched = new Error();
  try {
    await process(current => {
      // Obsidian can open a source editor while Vault.process waits for its file lock.
      if (findEditor()) throw switched;
      const next = transform(current);
      if (next === current) throw unchanged;
      return next;
    });
  } catch (failure) {
    if (failure === switched) {
      const opened = findEditor();
      if (!opened) throw new Error("笔记编辑状态已切换，请重试。");
      writeEditor(opened);
    } else if (failure !== unchanged) throw failure;
  }
}
