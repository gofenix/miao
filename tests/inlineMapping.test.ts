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

it.each([true, false])("moves the full follow-up block once after concurrent changes above a write (open editor %s)", async open => {
  let doc = "above\ntarget\nend";
  const board = new PresenceBoard();
  const calls: number[] = [];
  const inline = new InlineAgent({
    read: async () => doc, readTitle: async () => "note", renameTitle: vi.fn(),
    update: async (_, change) => {
      doc = change(doc);
      if (open) view.dispatch({ changes: { from: 12, to: 18, insert: "rewritten" } });
    }
  }, async job => {
    calls.push(job.thread.anchor.offsetHint);
    if (calls.length === 1) {
      doc = "intro\n" + doc;
      if (open) view.dispatch({ changes: { from: 0, insert: "intro\n" } });
    }
    return { status: "done", text: "ok", segments: [], proposed: job.base.replace("target", "rewritten") };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  const view = new EditorView({ doc, extensions: [inlineAiEditorExtension({ inline, path: () => "n.md", report: vi.fn() })] });
  try {
    const session = inline.openCompose("n.md", { from: 6, to: 12 }, "", doc);
    const running = inline.send(session.id, "write");
    await inline.send(session.id, "continue", undefined, true);
    await running;
    expect(calls).toEqual([6, 12]);
    expect(session.range).toEqual({ from: 12, to: 21 });
    expect(session.anchor?.quote).toBe("rewritten");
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

it.each([
  { base: "abc", proposed: "Xabc", from: 1, to: 2, proposedTitle: "changed" },
  { base: "abc", proposed: "abX", from: 1, to: 1, proposedTitle: "changed" },
  { base: "abc", proposed: "abc", from: 2, to: 2, proposedTitle: "changed" },
  { base: "abc", proposed: "aXc", from: 1, to: 2, proposedTitle: "changed" }
])("keeps body edits when a title change is proposed ($proposed)", async sample => {
  const board = new PresenceBoard(), update = vi.fn(async (_: string, change: (value: string) => string) => {
    sample.base = change(sample.base);
  }), save = vi.fn();
  let attempts = 0;
  const inline = new InlineAgent({
    read: async () => sample.base, readTitle: async () => "note", update, renameTitle: vi.fn()
  }, async job => {
    expect(job.block).toEqual({ from: sample.from, to: sample.to });
    return { ...sample, status: ++attempts === 1 ? "stopped" : "done", text: "ok", segments: [] };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }), undefined, undefined, undefined,
  { save: async () => { save(); }, remove: async () => {} });
  try {
    const s = inline.openCompose("n.md", { from: sample.from, to: sample.to });
    await inline.send(s.id, "write");
    expect(s.error ?? "").not.toContain("Vault Chat");
    await inline.send(s.id, "retry");
    expect(s.error ?? "").not.toContain("Vault Chat");
    if (sample.proposed === "abc") {
      expect(s.phase).toBe("done");
      expect(update).not.toHaveBeenCalled();
    } else {
      expect(s.phase).toBe("done");
      expect(sample.base).toBe(sample.proposed);
    }
  } finally { inline.dispose(); board.dispose(); }
});

it("owns the whole inserted block through queue, continuation and a repeated prefix", async () => {
  const board = new PresenceBoard(), applied = vi.fn();
  let doc = "abcabc";
  const calls: unknown[] = [];
  const inline = new InlineAgent({
    read: async () => doc, readTitle: async () => "note", renameTitle: vi.fn(),
    update: async (_, transform) => { doc = transform(doc); }
  }, async ({ block, request }) => {
    calls.push([block, request.sessionId]);
    return { status: "done", text: "", segments: [], sessionId: "native",
      proposed: "abc" + ["abc", "aBc", "longer"][calls.length - 1] + "abc" };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }), applied);
  try {
    const s = inline.openCompose("n.md", 3);
    const pending = inline.send(s.id, "insert");
    await inline.send(s.id, "capitalize", undefined, true);
    await pending;
    inline.resumeCompose(s.id);
    await inline.send(s.id, "longer");
    expect(doc).toBe("abclongerabc");
    expect(calls).toEqual([[{ from: 3, to: 3 }, undefined], [{ from: 3, to: 6 }, "native"], [{ from: 3, to: 6 }, "native"]]);
    expect(applied.mock.calls.map(([event]) => event.changed)).toEqual([[{ from: 3, to: 6 }], [{ from: 3, to: 6 }], [{ from: 3, to: 9 }]]);
    expect(s.anchor?.quote).toBe("longer");
  } finally { inline.dispose(); board.dispose(); }
});

it.each(["", "extra"])("never transfers a deleted block to its identical sibling (other edit: %s)", async extra => {
  const board = new PresenceBoard();
  let doc = "a\na\nkeep\n";
  const inline = new InlineAgent({
    read: async () => doc, readTitle: async () => "note", renameTitle: vi.fn(),
    update: async (_, transform) => { doc = transform(doc); }
  }, async () => {
    doc = "a\nkeep\n";
    inline.mapNote("n.md", [{ from: 0, to: 2, insert: "" }]);
    return { status: "done", text: "", segments: [], proposed: "b\na\nkeep\n" + extra };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const s = inline.openCompose("n.md", { from: 0, to: 2 }, "", doc);
    await inline.send(s.id, "change first");
    expect(s.phase).toBe("conflict");
    expect(s.range).toEqual({ from: 0, to: 0 });
    await expect(inline.resolveConflict(s.id, "overwrite")).rejects.toThrow("无法安全定位");
    expect(doc).toBe("a\nkeep\n");
  } finally { inline.dispose(); board.dispose(); }
});

it("keeps internal replacements and excludes insertions at either edge", () => {
  const board = new PresenceBoard();
  const inline = new InlineAgent({ read: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn(), update: vi.fn() },
    vi.fn(), board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const s = inline.openCompose("n.md", { from: 2, to: 5 });
    inline.mapNote("n.md", [{ from: 2, to: 3, insert: "ab" }]);
    expect(s.range).toEqual({ from: 2, to: 6 });
    inline.mapNote("n.md", [{ from: 2, to: 6, insert: "x" }]);
    expect(s.range).toEqual({ from: 2, to: 3 });
    inline.mapNote("n.md", [{ from: 3, to: 3, insert: "!" }, { from: 2, to: 2, insert: "?" }]);
    expect(s.range).toEqual({ from: 3, to: 4 });
  } finally { inline.dispose(); board.dispose(); }
});

it.each([true, false])("tracks the original focus and precise receipts across multi-site writes (edit focus: %s)", async editFocus => {
  const board = new PresenceBoard(), applied = vi.fn();
  const original = "start\nkeep\ncat\nkeep\ncat\nkeep\nend";
  const focus = original.lastIndexOf("cat");
  let doc = original;
  const changed = original.replace("start", "BEGINNING").replace("end", "END");
  const proposed = editFocus ? changed.replace("cat\nkeep\nEND", "cAt\nkeep\nEND") : changed;
  const calls: unknown[] = [];
  const inline = new InlineAgent({
    read: async () => doc, readTitle: async () => "note", renameTitle: vi.fn(),
    update: async (_, transform) => { doc = transform(doc); }
  }, async ({ block, request }) => {
    calls.push([block, request.sessionId]);
    return { status: "done", text: "", segments: [], proposed, sessionId: "native" };
  }, board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }), applied);
  try {
    const s = inline.openCompose("n.md", { from: focus, to: focus + 3 }, "", original);
    const pending = inline.send(s.id, "adjust");
    await inline.send(s.id, "next", undefined, true);
    await pending;
    const from = proposed.lastIndexOf(editFocus ? "cAt" : "cat");
    expect(doc).toBe(proposed);
    expect(s.range).toEqual({ from, to: from + 3 });
    expect(calls[1]).toEqual([s.range, "native"]);
    const { changed: ranges, edit } = applied.mock.calls[0]![0];
    expect(ranges.map((r: { from: number; to: number }) => doc.slice(r.from, r.to)))
      .toEqual(editFocus ? ["cAt", "BEGINNING", "END"] : ["BEGINNING", "END"]);
    await inline.undo(s.id, edit);
    expect(doc).toBe(original);
  } finally { inline.dispose(); board.dispose(); }
});

it("restores a quiet receipt after cancelling a continuation without losing the previous run", async () => {
  const board = new PresenceBoard();
  let doc = "hello";
  const inline = new InlineAgent({
    read: async () => doc, readTitle: async () => "note", renameTitle: vi.fn(),
    update: async (_, transform) => { doc = transform(doc); }
  }, async () => ({ status: "done", text: "ok", segments: [{ type: "text", text: "ok" }], proposed: "hello!" }),
  board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const s = inline.openCompose("n.md", 5);
    await inline.send(s.id, "punctuate");
    const { editRecord, segments, turnStartedAt } = s;
    inline.resumeCompose(s.id);
    inline.updateCompose(s.id, "later");
    inline.cancelCompose(s.id);
    expect(inline.sessions.get(s.id)).toBe(s);
    expect(s).toMatchObject({ phase: "done", quiet: true, liveText: "ok", prompt: "punctuate", inputDraft: "later", turnStartedAt });
    expect(s.editRecord).toBe(editRecord);
    expect(s.segments).toBe(segments);
    expect(s.messages).toHaveLength(2);
    await inline.undo(s.id);
    expect(doc).toBe("hello");
  } finally { inline.dispose(); board.dispose(); }
});

it("undo keeps later unrelated edits and refuses to partially revert a multi-site write after overlap", async () => {
  const board = new PresenceBoard();
  let doc = "a\na\nkeep\nmiddle\nkeep\nz";
  const inline = new InlineAgent({
    read: async () => doc, readTitle: async () => "note", renameTitle: vi.fn(),
    update: async (_, transform) => { doc = transform(doc); }
  }, async () => ({ status: "done", text: "", segments: [], proposed: "b\na\nkeep\nmiddle\nkeep\nZ" }),
  board, vi.fn(), () => ({ agent: "pi", model: "", thinking: "" }));
  try {
    const s = inline.openCompose("n.md", { from: 0, to: 2 }, "", doc);
    await inline.send(s.id, "change first and last");
    expect(s.anchor?.quote).toBe("b\n");
    const later = doc = "b\na\nkeep\nmy edit\nkeep\nnew ending";
    await expect(inline.undo(s.id)).rejects.toThrow("未撤销");
    expect(s.editRecord?.reverted).toBe(false);
    expect(doc).toBe(later);
    doc = doc.replace("new ending", "Z");
    await inline.undo(s.id);
    expect(doc).toBe("a\na\nkeep\nmy edit\nkeep\nz");
    expect(s.editRecord?.reverted).toBe(true);
  } finally { inline.dispose(); board.dispose(); }
});

it.each([true, false])("keeps two distant changes separate on the same side of the focus (before: %s)", async before => {
  const { writtenRanges } = await import("../src/core/inlineBlock");
  const sides = "甲\n保持不变\n乙";
  const base = before ? sides + "\n正文" : "正文\n" + sides;
  const from = base.indexOf("正文"), block = { from, to: from + 2 };
  const next = base.replace("甲", "甲方").replace("乙", "乙方");
  const { range, changed, touched } = writtenRanges(base, next, block);
  expect(touched).toBe(false);
  expect(next.slice(range.from, range.to)).toBe("正文");
  expect(changed.map(r => next.slice(r.from, r.to))).toEqual(["方", "方"]);
});

it("keeps long-note ranges precise for repeated lines and unbroken text", async () => {
  const { writtenRanges } = await import("../src/core/inlineBlock");
  const base = "甲\n甲\n" + "中间段落\n".repeat(20000);
  const repeated = writtenRanges(base, "乙" + base.slice(1) + "结尾", { from: 0, to: 2 });
  expect(repeated.range).toEqual({ from: 0, to: 2 });
  expect(repeated.changed).toEqual([repeated.range, { from: base.length, to: base.length + 2 }]);
  const line = "甲".repeat(100000), block = { from: 45000, to: 45020 };
  const edges = writtenRanges(line, "乙" + line.slice(1, -1) + "丙", block);
  expect(edges.range).toEqual(block);
  expect(edges.changed).toEqual([{ from: 0, to: 1 }, { from: 99999, to: 100000 }]);
});
