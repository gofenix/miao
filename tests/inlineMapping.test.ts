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

it.each([true, false])("relocates a queued background turn after insertion above the target (caret %s)", async caret => {
  let doc = "标题\n目标🙂段落\n尾部";
  const from = doc.indexOf("目标"), to = caret ? from : doc.indexOf("段落");
  const calls: { offsetHint: number; quote: string }[] = [];
  const board = new PresenceBoard();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const inline = new InlineAgent({
    read: async () => doc, update: vi.fn(), readTitle: async () => "note", renameTitle: vi.fn()
  }, async job => {
    calls.push(job.thread.anchor);
    if (calls.length === 1) await gate;
    return { status: "done", text: "ok", segments: [] };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const session = inline.openCompose("n.md", { from, to }, "", doc);
    doc = "引言\n" + doc;
    const running = inline.send(session.id, "first");
    await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 1 });
    expect(calls[0]).toMatchObject({ offsetHint: doc.indexOf("目标"), quote: caret ? "" : "目标🙂" });
    await inline.send(session.id, "next", undefined, true);
    doc = "前言\n" + doc;
    release();
    await running;
    const at = doc.indexOf("目标");
    expect(calls[1]).toMatchObject({ offsetHint: at, quote: caret ? "" : "目标🙂" });
    expect(session.range).toEqual({ from: at, to: at + to - from });
  } finally { release(); inline.dispose(); board.dispose(); }
});

it.each([true, false])("moves the follow-up caret once after a write (open editor %s)", async open => {
  let doc = "above\ntarget\nend";
  const board = new PresenceBoard();
  const calls: number[] = [];
  const inline = new InlineAgent({
    read: async () => doc, readTitle: async () => "note", renameTitle: vi.fn(),
    update: async (_, change) => {
      doc = change(doc);
      if (open) view.dispatch({ changes: { from: 0, insert: "intro\n" } });
    }
  }, async job => {
    calls.push(job.thread.anchor.offsetHint);
    return { status: "done", text: "ok", segments: [], proposed: calls.length === 1 ? "intro\n" + doc : doc };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  const view = new EditorView({ doc, extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report: vi.fn() })] });
  try {
    const session = inline.openCompose("n.md", { from: 6, to: 12 }, "", doc);
    const running = inline.send(session.id, "write");
    await inline.send(session.id, "continue", undefined, true);
    await running;
    expect(calls).toEqual([6, 12]);
    expect(session.range).toEqual({ from: 12, to: 12 });
    doc = "new\n" + doc;
    await inline.send(session.id, "background");
    expect(calls[2]).toBe(16);
  } finally { view.destroy(); inline.dispose(); board.dispose(); }
});

it("does not run against unrelated text replacing a background selection", async () => {
  const board = new PresenceBoard();
  const run = vi.fn();
  const inline = new InlineAgent({
    read: async () => "other", readTitle: async () => "note", update: vi.fn(), renameTitle: vi.fn()
  }, run, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const session = inline.openCompose("n.md", { from: 0, to: 5 }, "", "title");
    await inline.send(session.id, "write");
    expect(run).not.toHaveBeenCalled();
    expect(session.phase).toBe("error");
    expect(session.error).toContain("重新选择");
  } finally { inline.dispose(); board.dispose(); }
});
