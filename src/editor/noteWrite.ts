import { tr } from "../i18n";
import type { Editor, EditorTransaction } from "obsidian";
import { editsWithOffsets, minimalEdit } from "../core/lineDiff";
import { titleRenamePath } from "../core/noteTitle";

type SourceEditor = Pick<Editor, "getValue" | "offsetToPos" | "replaceRange"> & Partial<
  Pick<Editor, "getCursor" | "setCursor" | "listSelections" | "setSelections" | "transaction">
> & {
  /** Obsidian CM6 view — preferred path for multi-hunk mapped selection. */
  cm?: { dispatch: (tr: { changes: { from: number; to: number; insert: string }[] }) => void };
};

export async function renameMarkdownTitle<File extends { path: string }>(
  file: File, path: string, before: string, after: string,
  occupied: (path: string) => Promise<boolean>,
  renameFile: (file: File, path: string) => Promise<void>
): Promise<string> {
  const next = titleRenamePath(path, before, after);
  if (await occupied(next)) throw new Error(tr("同名笔记或文件夹已存在，未重命名。", "A note or folder with that name already exists. The name was left unchanged."));
  if (file.path !== path) throw new Error(tr("笔记已移动，请重试。", "The note moved. Try again."));
  await renameFile(file, next);
  if (file.path === path) throw new Error(tr("未确认笔记是否已重命名，请检查文件列表。", "Couldn’t confirm the rename. Check the file list."));
  return file.path;
}

/**
 * Apply multiple local replacements in one editor transaction / CM6 dispatch so
 * carets stay on the same character after earlier hunks insert or delete lines.
 * Never restores a stale absolute scroll position (that kicks the viewport).
 */
export function applyLocalEdits(editor: SourceEditor, before: string, after: string): void {
  if (after === before) return;
  const hunks = editsWithOffsets(before, after);
  const edits = hunks.length ? hunks : [minimalEdit(before, after)];

  // CM6: one ChangeSet maps selections through every hunk automatically.
  if (editor.cm?.dispatch) {
    editor.cm.dispatch({
      changes: edits.map(edit => ({ from: edit.from, to: edit.to, insert: edit.text }))
    });
    return;
  }

  // Obsidian Editor.transaction — changes use original-document positions.
  if (typeof editor.transaction === "function") {
    const tx: EditorTransaction = {
      changes: edits.map(edit => ({
        from: editor.offsetToPos(edit.from),
        to: editor.offsetToPos(edit.to),
        text: edit.text
      }))
    };
    editor.transaction(tx, "miao-agent-edit");
    return;
  }

  // Last resort: reverse-order replaceRange. Do not setSelections to old line/ch
  // after inserts above — that lands the caret in the wrong paragraph.
  for (const edit of [...edits].reverse()) {
    editor.replaceRange(edit.text, editor.offsetToPos(edit.from), editor.offsetToPos(edit.to), "miao-agent-edit");
  }
}

export async function updateMarkdownNote(
  findEditor: () => SourceEditor | undefined,
  process: (transform: (text: string) => string) => Promise<unknown>,
  transform: (text: string) => string
): Promise<void> {
  const writeEditor = (editor: SourceEditor) => {
    const current = editor.getValue(), next = transform(current);
    if (next === current) return;
    applyLocalEdits(editor, current, next);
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
      if (!opened) throw new Error(tr("笔记编辑状态已切换，请重试。", "The note’s editing state changed. Try again."));
      writeEditor(opened);
    } else if (failure !== unchanged) throw failure;
  }
}
