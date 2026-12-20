import type { NoteGate } from "./noteGate";
import { mapSubmittedRange } from "./submittedRange";
import type { NoteContext } from "./types";

// TextFileView's save state is optional across Obsidian versions. A mismatch
// alone never proves the editor is dirty: the disk may have advanced first.
type SourceView = {
  editor: { getValue(): string };
  dirty?: boolean;
  lastSavedData?: string | null;
  savePromise?: Promise<unknown> | null;
  save(): Promise<void>;
};

export function readChatNote(note: NoteContext, gate: NoteGate,
  disk: (path: string) => Promise<string | null>, findView: (path: string) => SourceView | undefined) {
  return gate.run(note.path, async () => {
    const path = note.path;
    const view = findView(path);
    const changed = new Error("笔记在准备期间发生变化，请确认已保存后重新发送。");
    if (view?.savePromise) await view.savePromise;
    let snapshot = await disk(path);
    if (snapshot == null) throw new Error("找不到附带的笔记，请重新选择。");
    if (path !== note.path || findView(path) !== view || view?.savePromise) throw changed;
    if (view) {
      const text = view.editor.getValue();
      if (text !== snapshot) {
        if (view.dirty && view.lastSavedData === snapshot) {
          await view.save();
          if (await disk(path) !== text || path !== note.path || findView(path) !== view || view.editor.getValue() !== text) throw changed;
          snapshot = text;
        } else if (view.dirty !== false || view.lastSavedData !== text) throw changed;
      }
    }
    const range = note.editor && mapSubmittedRange(note.editor.snapshot, snapshot, note.editor.anchor);
    if (note.editor && !range) throw new Error("原选区已删除或无法定位，请重新选择后发送。");
    return { path, snapshot, anchor: range && { from: range.from, to: range.to, target: "body" as const } };
  });
}
