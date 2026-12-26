import { tr } from "../i18n";
import { createHash } from "node:crypto";
import type { NoteGate } from "./noteGate";
import { mapSubmittedRange } from "./submittedRange";
import type { NoteContext } from "./types";

function fingerprint(text: string, from: number, to: number) {
  // Bound stored context and validate the exact passage before reusing offsets.
  return createHash("sha256").update(from === to ? text.slice(Math.max(0, from - 48), to + 48) : text.slice(from, to)).digest("hex");
}

export function retryNote(note?: NoteContext) {
  if (!note) return null;
  const { path, title, editor } = note;
  if (!editor) return { path, title, location: note.location };
  const { from, to } = editor.anchor;
  return { path, title, location: { from, to, digest: fingerprint(editor.snapshot, from, to) } };
}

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
    const changed = new Error(tr("笔记在准备期间发生变化，请确认已保存后重新发送。", "The note changed while preparing your message. Save it and send again."));
    if (view?.savePromise) await view.savePromise;
    let snapshot = await disk(path);
    if (snapshot == null) throw new Error(tr("找不到附带的笔记，请重新选择。", "Attached note not found. Choose it again."));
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
    const loc = note.location;
    if (!note.editor && loc && (loc.to > snapshot.length || fingerprint(snapshot, loc.from, loc.to) !== loc.digest))
      throw new Error(tr("原位置已变化，请在笔记中重新选择，再点输入框中的笔记名更换位置。", "The original location changed. Select the text again and click the note name in the composer to update it."));
    const range = note.editor ? mapSubmittedRange(note.editor.snapshot, snapshot, note.editor.anchor) : loc;
    if (note.editor && !range) throw new Error(tr("原选区已删除或无法定位，请重新选择后发送。", "The selection was deleted or could not be located. Select the text again before sending."));
    return { path, snapshot, anchor: range && { from: range.from, to: range.to, target: "body" as const } };
  });
}
