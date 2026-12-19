/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { InlineAgent } from "../src/core/inlineAgent";
import { PresenceBoard } from "../src/core/presence";
import { inlineAiEditorExtension } from "../src/editor/inlineAiExtension";

it("maps inline targets once through multiple original-coordinate edits in one CM6 transaction", () => {
  const board = new PresenceBoard();
  const inline = new InlineAgent(
    { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() },
    vi.fn(), board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" })
  );
  const view = new EditorView({
    doc: "abXYZdef",
    extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report: vi.fn() })]
  });
  try {
    const selection = inline.openCompose("n.md", { from: 2, to: 5 });
    const caret = inline.openCompose("n.md", 4);
    view.dispatch({ changes: [{ from: 0, insert: "prefix" }, { from: 6, to: 8, insert: "" }] });
    expect(view.state.sliceDoc(selection.range.from, selection.range.to)).toBe("XYZ");
    expect(caret.range).toEqual({ from: 10, to: 10 });
  } finally {
    view.destroy();
    inline.dispose();
    board.dispose();
  }
});
