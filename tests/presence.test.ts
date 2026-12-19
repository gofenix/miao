import { afterEach, expect, it, vi } from "vitest";
import { InlineAgent } from "../src/core/inlineAgent";
import { paintsPresenceCaret, PresenceBoard } from "../src/core/presence";
import { emptyLineSlash, inFencedCode, looksLikePathOrUrlSlash, mapPoint, mapRangeThrough, rangesOverlap } from "../src/core/positionMap";
import type { DocExecutor, NoteAccess } from "../src/core/comments";
import { makeAnchor } from "../src/core/anchorEngine";

afterEach(() => { vi.useRealTimers(); });

it("maps agent ranges through concurrent human edits", () => {
  const range = { from: 10, to: 20 };
  expect(mapRangeThrough(range, [{ from: 0, to: 0, insert: "abc" }])).toEqual({ from: 13, to: 23 });
  expect(mapRangeThrough(range, [{ from: 12, to: 15, insert: "X" }])).toEqual({ from: 10, to: 18 });
  expect(mapRangeThrough(range, [{ from: 0, to: 30, insert: "" }])).toBeUndefined();
  // Zero-width insertion points survive deletes that would collapse a ranged mark.
  expect(mapPoint(10, [{ from: 8, to: 12, insert: "" }])).toBe(8);
  expect(mapPoint(10, [{ from: 0, to: 0, insert: "abc" }])).toBe(13);
});

it("keeps zero-width anchors before same-point typing and Enter (assoc=-1 / CM side:-1)", () => {
  // Typing / newlines at the anchor must not drag the mark into the new text.
  expect(mapPoint(10, [{ from: 10, to: 10, insert: "hello" }])).toBe(10);
  expect(mapPoint(10, [{ from: 10, to: 10, insert: "\n\n" }])).toBe(10);
  expect(mapPoint(10, [
    { from: 10, to: 10, insert: "\n" },
    { from: 11, to: 11, insert: "user line" }
  ])).toBe(10);
  // Explicit assoc=1 (legacy) would chase the caret — document the contrast.
  expect(mapPoint(10, [{ from: 10, to: 10, insert: "\n" }], 1)).toBe(11);
  // Edits above the anchor still shift it forward.
  expect(mapPoint(10, [{ from: 0, to: 0, insert: "abc" }])).toBe(13);
  expect(mapPoint(10, [{ from: 3, to: 3, insert: "XY" }])).toBe(12);
});

it("skips slash collaborator carets but keeps comment/chat carets", () => {
  expect(paintsPresenceCaret({
    source: "slash", range: { from: 4, to: 4 }, approximate: false
  })).toBe(false);
  expect(paintsPresenceCaret({
    source: "comment", range: { from: 4, to: 4 }, approximate: false
  })).toBe(true);
  expect(paintsPresenceCaret({
    source: "chat", range: { from: 4, to: 8 }, approximate: false
  })).toBe(true);
  expect(paintsPresenceCaret({
    source: "comment", range: { from: 4, to: 4 }, approximate: true
  })).toBe(false);
  expect(paintsPresenceCaret({ source: "comment", approximate: false })).toBe(false);
});

it("detects empty-line slash without claiming paths, urls, or fenced code", () => {
  expect(emptyLineSlash("hello\n/\n", 7)).toEqual({ lineFrom: 6, lineTo: 7 });
  expect(emptyLineSlash("a/b", 2)).toBeUndefined();
  expect(looksLikePathOrUrlSlash("https://x", 6)).toBe(true);
  expect(looksLikePathOrUrlSlash("\n/", 1)).toBe(false);
  expect(inFencedCode("```\n/\n```", 4)).toBe(true);
  expect(inFencedCode("line\n/\n", 5)).toBe(false);
});

it("flags overlapping working ranges for conflict prompts", () => {
  expect(rangesOverlap({ from: 0, to: 5 }, { from: 4, to: 8 })).toBe(true);
  expect(rangesOverlap({ from: 0, to: 5 }, { from: 5, to: 8 })).toBe(false);
});

it("tracks multi-agent presence and fades completed work", () => {
  vi.useFakeTimers();
  const board = new PresenceBoard();
  const seen: number[] = [];
  board.subscribe(() => seen.push(board.list().length));
  board.upsert({
    id: "a", agent: "pi", source: "slash", notePath: "n.md", range: { from: 0, to: 4 },
    approximate: false, label: "Pi", phase: "working", taskId: "t1", startedAt: 1
  });
  board.upsert({
    id: "b", agent: "codex", source: "comment", notePath: "n.md", range: { from: 20, to: 30 },
    approximate: false, label: "Codex", phase: "working", taskId: "t2", startedAt: 2
  });
  expect(board.list("n.md")).toHaveLength(2);
  expect(board.conflicts("n.md", { from: 2, to: 3 }).map(item => item.id)).toEqual(["a"]);
  board.mapNote("n.md", [{ from: 0, to: 0, insert: ">>" }]);
  expect(board.get("a")?.range).toEqual({ from: 2, to: 6 });
  board.patch("a", { phase: "done" });
  vi.advanceTimersByTime(1700);
  expect(board.get("a")).toBeUndefined();
  expect(board.get("b")).toBeTruthy();
  board.dispose();
});

it("maps zero-width presence and inline anchors with assoc=-1 without double-shifting", async () => {
  const notes: NoteAccess = {
    read: async () => "doc\n",
    update: async () => {},
    readTitle: async () => "Note",
    renameTitle: async () => "Note.md"
  };
  const board = new PresenceBoard();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const execute: DocExecutor = async ({ onLive, request }) => {
    onLive({ text: "…", segments: [] });
    await gate;
    if (request.signal.aborted) throw new DOMException("已停止", "AbortError");
    return { status: "done", text: "", segments: [], proposed: "doc\n", sessionId: "s" };
  };
  const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
  const session = inline.beginCompose("n.md", { from: 4, to: 4 }, "write");
  const pending = inline.send(session.id, "write here");
  expect(session.phase).toBe("running");
  expect(board.get(session.id)?.range).toEqual({ from: 4, to: 4 });
  expect(paintsPresenceCaret(board.get(session.id)!)).toBe(false);

  // Same-point Enter + typing: anchors stay put (block does not chase into user text).
  const below = [{ from: 4, to: 4, insert: "\n其他的呢\n" }];
  inline.mapNote("n.md", below);
  board.mapNote("n.md", below);
  expect(session.range).toEqual({ from: 4, to: 4 });
  expect(board.get(session.id)?.range).toEqual({ from: 4, to: 4 });

  // Edit above: both shift once (inline + presence map separately — no syncPresence rematch).
  const above = [{ from: 0, to: 0, insert: ">>" }];
  inline.mapNote("n.md", above);
  board.mapNote("n.md", above);
  expect(session.range).toEqual({ from: 6, to: 6 });
  expect(board.get(session.id)?.range).toEqual({ from: 6, to: 6 });

  inline.stop(session.id);
  release();
  await pending;
  inline.dispose();
  board.dispose();
});

it("preserves non-overlapping human text below the slash anchor on writeback", async () => {
  let doc = "alpha\n\n";
  const notes: NoteAccess = {
    read: async () => doc,
    update: async (_path, transform) => { doc = transform(doc); },
    readTitle: async () => "Note",
    renameTitle: async () => "Note.md"
  };
  const board = new PresenceBoard();
  const execute: DocExecutor = async ({ onLive }) => {
    onLive({ text: "x", segments: [] });
    // Human typed below the zero-width slash anchor while the agent rewrote the first line.
    doc = "alpha\n其他的呢\n";
    return { status: "done", text: "x", segments: [], proposed: "ALPHA\n\n", sessionId: "s" };
  };
  const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
  const session = inline.beginCompose("n.md", { from: 6, to: 6 }, "rewrite");
  await inline.send(session.id, "rewrite alpha");
  if (session.phase === "conflict") {
    // Unsafe merge → keep human text via conflict protection.
    expect(doc).toContain("其他的呢");
    expect(session.draft?.current).toContain("其他的呢");
  } else {
    expect(session.phase).toBe("done");
    expect(doc).toContain("其他的呢");
    expect(doc.startsWith("ALPHA")).toBe(true);
  }
  inline.dispose();
  board.dispose();
});

it("openCompose reuses same-position drafts and running work instead of stacking", async () => {
  const notes: NoteAccess = {
    read: async () => "doc",
    update: async () => {},
    readTitle: async () => "Note",
    renameTitle: async () => "Note.md"
  };
  const board = new PresenceBoard();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const execute: DocExecutor = async ({ onLive, request }) => {
    onLive({ text: "…", segments: [] });
    await gate;
    if (request.signal.aborted) throw new DOMException("已停止", "AbortError");
    return { status: "done", text: "done", segments: [], proposed: "doc", sessionId: "s" };
  };
  const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));

  const first = inline.openCompose("n.md", 0);
  expect(first.phase).toBe("compose");
  first.prompt = "keep me";
  inline.updateCompose(first.id, "keep me");
  const again = inline.openCompose("n.md", 0);
  expect(again.id).toBe(first.id);
  expect(again.prompt).toBe("keep me");
  expect(inline.list("n.md")).toHaveLength(1);

  const empty = inline.openCompose("n.md", 4);
  expect(inline.openCompose("n.md", 4).id).toBe(empty.id);
  expect(inline.list("n.md")).toHaveLength(2);

  const beforeSend = Date.now();
  const pending = inline.send(empty.id, "run");
  expect(empty.phase).toBe("running");
  // Collapsed by default so streaming progress does not push the user's caret.
  expect(empty.expanded).toBe(false);
  expect(empty.turnStartedAt).toBeGreaterThanOrEqual(beforeSend);
  // Working slash sessions publish a zero-width presence mark for off-screen hints.
  expect(board.get(empty.id)?.phase).toBe("working");
  const during = inline.openCompose("n.md", 4);
  expect(during.id).toBe(empty.id);
  expect(inline.list("n.md")).toHaveLength(2);
  inline.stop(empty.id);
  release();
  await pending;
  inline.dispose();
  board.dispose();
});

it("forwards onLive retrying onto the inline session", async () => {
  const notes: NoteAccess = {
    read: async () => "doc",
    update: async () => {},
    readTitle: async () => "Note",
    renameTitle: async () => "Note.md"
  };
  const board = new PresenceBoard();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const execute: DocExecutor = async ({ onLive, request }) => {
    onLive({ text: "", segments: [], retrying: true });
    await gate;
    onLive({ text: "ok", segments: [{ type: "text", text: "ok" }], retrying: false });
    if (request.signal.aborted) throw new DOMException("已停止", "AbortError");
    return { status: "done", text: "ok", segments: [{ type: "text", text: "ok" }], proposed: "doc", sessionId: "s" };
  };
  const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
  const session = inline.beginCompose("n.md", { from: 0, to: 0 }, "ping");
  const pending = inline.send(session.id, "ping");
  await vi.waitFor(() => expect(session.retrying).toBe(true));
  release();
  await pending;
  expect(session.retrying).toBeUndefined();
  inline.dispose();
  board.dispose();
});

it("runs parallel inline sessions on different paragraphs without clobbering", async () => {
  let doc = "one\n\ntwo\n\nthree\n";
  const notes: NoteAccess = {
    read: async () => doc,
    update: async (_path, transform) => { doc = transform(doc); },
    readTitle: async () => "Note",
    renameTitle: async (_p, _b, after) => after + ".md"
  };
  const board = new PresenceBoard();
  const execute: DocExecutor = async ({ base, request, onLive }) => {
    onLive({ text: "ok", segments: [{ type: "text", text: "ok" }] });
    const anchor = makeAnchor(base, { from: 0, to: 3 });
    const proposed = request.prompt.includes("B")
      ? base.replace("two", "TWO")
      : base.replace("one", "ONE");
    return { status: "done", text: "ok", segments: [{ type: "text", text: "ok" }], proposed, sessionId: "s" };
  };
  const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "pi", model: "", thinking: "" }));
  const a = inline.beginCompose("n.md", { from: 0, to: 3 }, "edit A");
  const b = inline.beginCompose("n.md", { from: 5, to: 8 }, "edit B");
  expect(inline.overlapsWorking("n.md", { from: 0, to: 3 })).toBe(false);
  await Promise.all([
    inline.send(a.id, "please edit A one"),
    inline.send(b.id, "please edit B two")
  ]);
  expect(doc.includes("ONE") || doc.includes("TWO")).toBe(true);
  expect(a.phase === "done" || a.phase === "conflict" || b.phase === "done" || b.phase === "conflict").toBe(true);
  inline.dispose();
  board.dispose();
});

it("keeps a recoverable draft on true merge conflicts and supports cancel", async () => {
  let doc = "alpha\nbeta\n";
  const notes: NoteAccess = {
    read: async () => doc,
    update: async (_path, transform) => { doc = transform(doc); },
    readTitle: async () => "Note",
    renameTitle: async () => "Note.md"
  };
  const board = new PresenceBoard();
  const execute: DocExecutor = async ({ onLive }) => {
    onLive({ text: "x", segments: [] });
    // Human edits the same line while the agent proposes a different change.
    doc = "ALPHA\nbeta\n";
    return { status: "done", text: "x", segments: [], proposed: "alpha!\nbeta\n", sessionId: "s" };
  };
  const inline = new InlineAgent(notes, execute, board, () => {}, () => ({ agent: "codex", model: "", thinking: "" }));
  const session = inline.beginCompose("n.md", { from: 0, to: 5 }, "rewrite");
  await inline.send(session.id, "rewrite alpha");
  expect(session.phase).toBe("conflict");
  expect(session.draft?.proposed).toContain("alpha!");
  expect(doc).toBe("ALPHA\nbeta\n");
  await inline.resolveConflict(session.id, "keep");
  expect(session.phase).toBe("done");
  expect(doc).toBe("ALPHA\nbeta\n");
  // Done sessions stay until dismiss — prompt must remain recoverable.
  expect(inline.sessions.has(session.id)).toBe(true);
  inline.dismiss(session.id);
  expect(inline.sessions.has(session.id)).toBe(false);

  const running = inline.beginCompose("n.md", { from: 0, to: 5 }, "stop me");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const slow: DocExecutor = async ({ onLive, request }) => {
    onLive({ text: "…", segments: [] });
    await gate;
    if (request.signal.aborted) throw new DOMException("已停止", "AbortError");
    return { status: "done", text: "done", segments: [], proposed: doc, sessionId: "s" };
  };
  const inline2 = new InlineAgent(notes, slow, board, () => {}, () => ({ agent: "claude", model: "", thinking: "" }));
  const session2 = inline2.beginCompose("n.md", { from: 6, to: 10 }, "slow");
  const pending = inline2.send(session2.id, "slow work");
  inline2.stop(session2.id);
  release();
  await pending;
  expect(session2.phase === "stopped" || session2.phase === "done").toBe(true);
  inline.dispose();
  inline2.dispose();
  board.dispose();
  void running;
});
