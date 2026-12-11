import { describe, expect, it, vi } from "vitest";
import { Comments } from "../src/core/comments";
import type { CommentThread } from "../src/core/types";
import { commentRail, orderVisibleComments, type CommentBridge } from "../src/editor/commentRail";
import { adjacentComment, documentCommentOrder, offscreenComment } from "../src/editor/layout";
import { reopenComment, resolvedCommentThreads, type CommentUI } from "../src/ui/comments";

function thread(id: string, resolvedAt?: number): CommentThread {
  return { id, resolvedAt, anchor: { quote: id, prefix: "", suffix: "", offsetHint: 0, status: "anchored" }, messages: [] };
}

function historyFixture(threads: CommentThread[]) {
  const save = vi.fn().mockResolvedValue(undefined);
  const comments = new Comments({
    get: async path => ({ id: path, path, threads: structuredClone(threads) }), save,
    rename: vi.fn(), delete: vi.fn()
  }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  return { comments, save };
}

describe("document comment rail", () => {
  const viewport = { top: 100, bottom: 400 };

  it("jumps down to the nearest comment below or up to the nearest comment above", () => {
    const below = { id: "below", top: 450, bottom: 480 };
    const above = { id: "above", top: 30, bottom: 80 };
    expect(offscreenComment([{ id: "last", top: 510, bottom: 540 }, below], viewport))
      .toEqual({ id: "below", direction: "below" });
    expect(offscreenComment([{ id: "first", top: 0, bottom: 20 }, above], viewport))
      .toEqual({ id: "above", direction: "above" });
    expect(offscreenComment([below, above], viewport)).toEqual({ id: "above", direction: "above" });
    expect(offscreenComment([below, { id: "partial", top: 90, bottom: 110 }], viewport)).toBeUndefined();
    expect(offscreenComment([], viewport)).toBeUndefined();
  });

  it("navigates in document order, title first, without wrapping", () => {
    const ordered = documentCommentOrder([
      { id: "last", offset: 700 },
      { id: "second", offset: 25 },
      { id: "title", offset: 40, title: true },
      { id: "first", offset: 0 }
    ]);
    expect(ordered).toEqual(["title", "first", "second", "last"]);
    expect(adjacentComment(ordered, "second", -1)).toBe("first");
    expect(adjacentComment(ordered, "second", 1)).toBe("last");
    expect(adjacentComment(ordered, "title", -1)).toBeUndefined();
    expect(adjacentComment(ordered, "last", 1)).toBeUndefined();
    expect(adjacentComment(ordered, "missing", 1)).toBeUndefined();
  });

  it("supplies same-line cards and a draft in source order even when threads were created out of order", () => {
    const order = documentCommentOrder([{ id: "second", offset: 12 }, { id: "draft", offset: 9 }, { id: "first", offset: 6 }]);
    const visible = ["second", "first", "draft"].map(id => ({ id, anchor: 100, selected: id === "draft" }));

    expect(orderVisibleComments(visible, order).map(card => card.id)).toEqual(["first", "draft", "second"]);
  });

  it("defaults by width and shares explicit collapse, badge selection, and draft expansion", async () => {
    const { comments } = historyFixture([thread("open")]);
    await comments.open("note.md");
    expect(comments.railExpanded(false)).toBe(false);
    expect(comments.railExpanded(true)).toBe(true);
    comments.setRailExpanded(false);
    expect(comments.railExpanded(true)).toBe(false);
    comments.selectInRail("open");
    expect(comments.railExpanded(false)).toBe(true);
    expect(comments.selected).toBe("open");
    comments.setRailExpanded(false);
    comments.startDraft(thread("draft").anchor);
    expect(comments.railExpanded(false)).toBe(true);
    await comments.open("other.md");
    expect(comments.railExpanded(false)).toBe(false);
  });

  it("renders no chrome for history-only notes and shows a jump once an offscreen rail is expanded", async () => {
    const { comments } = historyFixture([thread("below"), thread("historical", 8)]);
    await comments.open("note.md");
    const bridge: CommentBridge = {
      ui: () => ({ comments } as CommentUI), wideThreshold: () => 860,
      showSidebar: vi.fn(), avoidChat: vi.fn(), bottomReserve: () => 0
    };
    const layer = { querySelectorAll: () => [] } as unknown as HTMLElement;
    const options = {
      visible: [], order: ["below"], anchors: [{ id: "below", top: 450, bottom: 480 }], viewport,
      wide: false, expanded: false, hasDraft: false, resolvedCount: 1,
      min: 4, max: 296, select: vi.fn(), jump: vi.fn()
    };
    expect(commentRail(layer, bridge, "", { ...options, order: [] })).toEqual([]);
    const [toggle] = commentRail(layer, bridge, "", options);
    expect(toggle?.props["aria-label"]).toBe("展开评论栏");
    toggle?.props.onClick();
    expect(comments.railExpanded(false)).toBe(true);
    const [rail] = commentRail(layer, bridge, "", { ...options, expanded: comments.railExpanded(false) });
    expect(rail?.props.class).toBe("miao-comment-rail is-overlay");
    const jump = rail?.props.children.find((item: typeof rail) => item?.props?.class === "miao-rail-jump");
    expect(jump?.props.children).toBe("↓ 跳转至首条评论");
    jump?.props.onClick();
    expect(options.jump).toHaveBeenCalledWith("below");
  });
});

describe("comment history sidebar", () => {
  it("lists only resolved entries, newest first, even when the timestamp is zero", () => {
    const threads = [thread("old", 0), thread("open"), thread("new", 20), thread("middle", 10)];
    expect(resolvedCommentThreads(threads).map(item => item.id)).toEqual(["new", "middle", "old"]);
    expect(threads.map(item => item.id)).toEqual(["old", "open", "new", "middle"]);
  });

  it("removes a reopened thread from history and reveals it in the expanded rail", async () => {
    const { comments, save } = historyFixture([thread("old", 10), thread("reopen", 20)]);
    await comments.open("note.md");
    expect(comments.railExpanded(true)).toBe(false);
    const reveal = vi.fn(() => {
      expect(resolvedCommentThreads(comments.threads).map(item => item.id)).toEqual(["old"]);
      expect(comments.railExpanded(false)).toBe(true);
      expect(comments.selected).toBe("reopen");
    });
    await reopenComment({ comments, reveal }, "reopen");
    expect(save).toHaveBeenCalledWith("note.md", [expect.objectContaining({ id: "old", resolvedAt: 10 }),
      expect.objectContaining({ id: "reopen", resolvedAt: undefined })]);
    expect(reveal).toHaveBeenCalledExactlyOnceWith("reopen");
  });
});
