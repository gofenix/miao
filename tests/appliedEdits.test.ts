/** @vitest-environment happy-dom */
import { afterEach, expect, it, vi } from "vitest";
import { AppliedEditBoard, changedRanges } from "../src/core/appliedEdits";

afterEach(() => { vi.useRealTimers(); });

it("maps multi-hunk adds, replacements, and pure deletes into after-document ranges", () => {
  // Minimal edit keeps the highlight on the changed characters only.
  expect(changedRanges("a\nb\nc\n", "a\nB\nc\n")).toEqual([{ from: 2, to: 3 }]);
  expect(changedRanges("hello", "hello\nworld")).toEqual([{ from: 5, to: 11 }]);
  // Pure delete collapses to a zero-width mark at the deletion point.
  expect(changedRanges("keep\nremove\nkeep\n", "keep\nkeep\n")).toEqual([{ from: 5, to: 5 }]);
  // Two separate inserts stay separate.
  const multi = changedRanges("a\nc\ne\n", "a\nB\nc\nD\ne\n");
  expect(multi).toEqual([{ from: 2, to: 4 }, { from: 6, to: 8 }]);
});

it("flashes then becomes hover-ready without scanning on every tick", () => {
  vi.useFakeTimers();
  const board = new AppliedEditBoard();
  const seen: string[] = [];
  board.subscribe(() => seen.push(board.list().map(e => e.phase).join(",")));
  const entry = board.record({
    id: "e1",
    notePath: "n.md",
    agent: "pi",
    source: "slash",
    ranges: [{ from: 2, to: 8 }],
    author: "Pi",
    actions: { viewProcess: () => {}, continueAdjust: () => {} }
  });
  expect(entry.phase).toBe("flash");
  expect(board.get("e1")?.phase).toBe("flash");
  vi.advanceTimersByTime(1500);
  expect(board.get("e1")?.phase).toBe("ready");
  expect(seen.includes("ready")).toBe(true);
  board.dispose();
});

it("maps ranges through later human edits and clears per-note state", () => {
  vi.useFakeTimers();
  const board = new AppliedEditBoard();
  board.record({
    id: "e1", notePath: "a.md", agent: "pi", source: "slash",
    ranges: [{ from: 10, to: 20 }], author: "Pi",
    actions: { viewProcess: () => {}, continueAdjust: () => {}, undo: () => {} }
  });
  board.record({
    id: "e2", notePath: "b.md", agent: "claude", source: "comment",
    ranges: [{ from: 0, to: 4 }], author: "Claude",
    actions: { viewProcess: () => {}, continueAdjust: () => {} }
  });
  board.mapNote("a.md", [{ from: 0, to: 0, insert: ">>>" }]);
  expect(board.get("e1")?.ranges).toEqual([{ from: 13, to: 23 }]);
  expect(board.get("e2")?.ranges).toEqual([{ from: 0, to: 4 }]);
  // Full deletion of the marked span becomes approximate.
  board.mapNote("a.md", [{ from: 0, to: 40, insert: "" }]);
  expect(board.get("e1")?.approximate).toBe(true);
  board.clearNote("a.md");
  expect(board.get("e1")).toBeUndefined();
  expect(board.get("e2")).toBeTruthy();
  board.dispose();
});

it("keeps the flash phase under reduced motion so CSS can show a static glow", () => {
  vi.useFakeTimers();
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia;
  const board = new AppliedEditBoard();
  const entry = board.record({
    id: "e1", notePath: "n.md", agent: "pi", source: "slash",
    ranges: [{ from: 0, to: 3 }], author: "Pi",
    actions: { viewProcess: () => {}, continueAdjust: () => {} }
  });
  expect(entry.phase).toBe("flash");
  vi.advanceTimersByTime(1500);
  expect(board.get("e1")?.phase).toBe("ready");
  board.dispose();
  window.matchMedia = original;
});

it("reattaches a unique edited line after unrelated changes and refuses ambiguous or overwritten lines", () => {
  const board = new AppliedEditBoard();
  try {
    const written = "开头\n结尾新版";
    board.record({ id: "t", agent: "pi", author: "Pi", notePath: "a.md", source: "chat", written,
      ranges: changedRanges("开头\n结尾旧版", written), actions: { viewProcess: vi.fn(), continueAdjust: vi.fn() } });
    const live = "完全改写开头\n结尾新版";
    board.reattach("a.md", live);
    expect(board.get("t")?.ranges[0]?.from).toBe(live.indexOf("新"));
    for (const ambiguous of [live+"\n结尾新版", "开头\n另一版"]) {
      board.reattach("a.md", ambiguous);
      expect(board.get("t")?.ranges).toEqual([]);
    }
  } finally { board.dispose(); }
});
