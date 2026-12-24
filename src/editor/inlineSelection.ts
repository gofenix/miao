import type { Editor } from "obsidian";

// Obsidian owns slash command removal. A command-palette invocation can follow
// literal text such as /help, so this boundary only accepts read operations.
export function inlineSelection(editor: Pick<Editor, "getCursor" | "posToOffset" | "getValue">) {
  const from = editor.posToOffset(editor.getCursor("from"));
  const to = editor.posToOffset(editor.getCursor("to"));
  return { range: { from, to }, snapshot: editor.getValue() };
}
