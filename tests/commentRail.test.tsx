/** @vitest-environment happy-dom */
import { setLanguage } from "../src/i18n";
import { SelectionToolbar } from "../src/editor/selection";
import { render } from "preact";
import { act } from "preact/test-utils";
import { Draft } from "../src/ui/shared";
import { describe, expect, it, vi } from "vitest";
import { RuntimeSelection } from "../src/runtime/runtimeSelection";
import { documentAnchor } from "../src/core/anchorEngine";
import { Comments, commentPermalink, parseCommentPermalink } from "../src/core/comments";
import type { CommentThread, Message } from "../src/core/types";
import { commentRail, orderVisibleComments, railScrollTopForFocus, railUsesPackedList, type CommentBridge } from "../src/editor/commentRail";
import { adjacentComment, documentCommentOrder, layoutCards, offscreenComment, railRelativeAnchor } from "../src/editor/layout";
import {
  commentDelivery, commentWhen, compactCommentSummary, reopenComment, resolvedCommentThreads, type CommentUI
} from "../src/ui/comments";

function message(partial: Partial<Message> & Pick<Message, "text">): Message {
  return { id: "m", role: "user", at: 1, ...partial };
}

function thread(id: string, resolvedAt?: number, extra: Partial<CommentThread> = {}): CommentThread {
  return {
    id, resolvedAt,
    anchor: extra.anchor ?? { quote: id, prefix: "", suffix: "", offsetHint: 0, status: "anchored" },
    messages: extra.messages ?? [],
    ...extra
  };
}

function historyFixture(threads: CommentThread[]) {
  const save = vi.fn().mockResolvedValue(undefined), releaseDraft = vi.fn();
  const comments = new Comments({
    get: async path => ({ id: path, path, threads: structuredClone(threads) }), save,
    rename: vi.fn(), delete: vi.fn()
  }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn(), releaseDraft);
  return { comments, save, releaseDraft };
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

  it("navigates in document order, whole-note then title then body, without wrapping", () => {
    const ordered = documentCommentOrder([
      { id: "last", offset: 700 },
      { id: "second", offset: 25 },
      { id: "doc", offset: 0, document: true },
      { id: "title", offset: 40, title: true },
      { id: "first", offset: 0 }
    ]);
    expect(ordered).toEqual(["doc", "title", "first", "second", "last"]);
    expect(adjacentComment(ordered, "second", -1)).toBe("first");
    expect(adjacentComment(ordered, "second", 1)).toBe("last");
    expect(adjacentComment(ordered, "doc", -1)).toBeUndefined();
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

  it("opens a new selection over a hidden draft and restores unsent work at its original anchor", async () => {
    const { comments, releaseDraft } = historyFixture([]);
    await comments.open("note.md");
    comments.startDraft(thread("first").anchor);
    const first = comments.draft!;
    comments.setRailExpanded(false);
    comments.startDraft(thread("second").anchor);
    const second = comments.draft!;
    expect(second.anchor.quote).toBe("second");
    expect(comments.railExpanded(false)).toBe(true);
    comments.startDraft(thread("first").anchor);
    expect(comments.draft).toBe(first);
    comments.closeDraft();
    expect(comments.draft).toBeUndefined();
    expect(comments.parkedDrafts.map(item => item.key)).toEqual([second.key]);
    expect(releaseDraft).toHaveBeenCalledExactlyOnceWith(first.key);
    comments.restoreParked(second.key);
    await comments.send("reply", []);
    expect(comments.threads[0]?.anchor.quote).toBe("second");
    expect(comments.draft).toBeUndefined();
  });

  it("retains a selection draft across badges, replies, history and note switches until sent", async () => {
    const { comments, releaseDraft } = historyFixture([thread("open"), thread("old", 10)]);
    await comments.open("note.md");
    comments.startDraft(thread("quote").anchor);
    const draft = comments.draft!;
    comments.setRailExpanded(false);
    comments.selectInRail("open");
    await comments.send("reply", [], "open");
    await comments.setResolved("old", false);
    comments.select(undefined);
    expect(comments.draft).toBe(draft);
    await comments.open("other.md");
    expect(comments.draft).toBeUndefined();
    await comments.open("note.md");
    expect(comments.draft).toBe(draft);
    expect(releaseDraft).not.toHaveBeenCalled();
    await comments.send("new", [{path:"sample.png", name:"sample.png"}]);
    expect(comments.draft).toBeUndefined();
    expect(comments.threads.at(-1)?.anchor).toBe(draft.anchor);
    expect(releaseDraft).toHaveBeenCalledExactlyOnceWith(draft.key);
  });

  it("keeps a conflict in the rail when the original sentence was replaced", async () => {
    const reply = message({ role: "assistant", text: "改稿", status: "done", editRecord: {
      status: "conflict", base: "原文", proposed: "另一版", autoMerged: false, reverted: false,
      addedLines: 1, removedLines: 1, diffLines: []
    } });
    const { comments } = historyFixture([thread("原文", undefined, { messages: [reply] })]);
    await comments.open("note.md");
    comments.select("原文");
    comments.updateSource("我写的结尾");
    expect(comments.selected).toBe("原文");
    expect(comments.isHistorical(comments.threads[0]!)).toBe(false);
    await comments.resolveEdit("原文", reply.id, "keep");
    comments.updateSource("我写的结尾");
    expect(comments.isHistorical(comments.threads[0]!)).toBe(false);
    expect(comments.isOrphaned(comments.threads[0]!)).toBe(true);
  });

  it("archives missing text reversibly and keeps ambiguous, title and document anchors", async () => {
    const { comments, save } = historyFixture([thread("gone"), thread("open"), thread("done", 0),
      thread("doc", undefined, { anchor: documentAnchor() }),
      thread("title", undefined, { anchor: { ...thread("title").anchor, target: "title" } }),
      thread("tie", undefined, { anchor: { ...thread("a").anchor, offsetHint: 1 } })]);
    await comments.open("note.md");
    comments.select("gone");
    comments.updateSource("a a open");
    expect(comments.selected).toBe("gone");
    expect(comments.isOrphaned(comments.threads.find(t => t.id === "gone")!)).toBe(true);
    expect(resolvedCommentThreads(comments.threads, comments).map(t => t.id)).toEqual(["done"]);
    comments.updateSource("a a open gone done");
    expect(comments.isOrphaned(comments.threads.find(t => t.id === "gone")!)).toBe(false);
    expect(resolvedCommentThreads(comments.threads, comments).map(t => t.id)).toEqual(["done"]);
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps the last deleted message and attachments until permanent deletion", async () => {
    const root = message({ text: "keep", attachments: [{ path: "a.png", name: "a.png" }] });
    const { comments } = historyFixture([thread("x", undefined, { messages: [root] })]);
    await comments.open("note.md");
    await comments.removeMessage("x", root.id);
    expect(comments.railExpanded(true)).toBe(false);
    expect(comments.threads[0]).toMatchObject({ deleted: true, messages: [root] });
    await comments.undoResolve();
    expect(comments.railExpanded(true)).toBe(true);
    expect(comments.threads[0]?.deleted).toBeUndefined();
  });

  it("includes offscreen discussions in a scrollable list without hiding dense cards", async () => {
    const { comments } = historyFixture([thread("first"), thread("gone"), thread("last")]);
    await comments.open("note.md");
    comments.updateSource("first last");
    const bridge: CommentBridge = {
      ui: () => ({ comments } as CommentUI), wideThreshold: () => 860,
      avoidChat: vi.fn(), bottomReserve: () => 0
    };
    const layer = { querySelectorAll: () => [] } as unknown as HTMLElement;
    const options = {
      visible: [{thread:comments.threads[0],id:"first",selected:true,anchor:100}],
      order:["first","last"], anchors:[], viewport,
      expanded:false,hasDraft:false,resolvedCount:1,min:4,max:170,select:vi.fn(),jump:vi.fn()
    };
    const [,badge] = commentRail(layer,bridge,"first last",options);
    badge!.props.onClick();
    expect(options.jump).toHaveBeenCalledWith("first");
    const [rail] = commentRail(layer,bridge,"first last",{...options,expanded:true});
    expect(rail!.props.scroll.packed).toBe(true);
    const [first,last] = rail!.props.children;
    expect(first.props.children.props.navigation.next).toBe("last");
    expect(last.props["data-miao-placement"]).toBe("last");
    expect(last.props.inert).toBeFalsy();
  });

  it("keeps packed mode stable across viewport membership and only reveals on intent", async () => {
    expect(railUsesPackedList(1, 40)).toBe(false);
    expect(railUsesPackedList(2, 400)).toBe(false);
    expect(railUsesPackedList(20, 400)).toBe(true);
    expect(railScrollTopForFocus({ scrollTop: 120, clientHeight: 200 }, { offsetTop: 40, offsetHeight: 80 })).toBe(40);
    expect(railScrollTopForFocus({ scrollTop: 0, clientHeight: 200 }, { offsetTop: 180, offsetHeight: 90 })).toBe(70);
    expect(railScrollTopForFocus({ scrollTop: 50, clientHeight: 200 }, { offsetTop: 60, offsetHeight: 40 })).toBeUndefined();

    const threads = Array.from({ length: 8 }, (_, index) => thread("c" + index));
    const { comments } = historyFixture(threads);
    await comments.open("note.md");
    comments.updateSource(threads.map(item => item.id).join(" "));
    const bridge: CommentBridge = {
      ui: () => ({ comments } as CommentUI), wideThreshold: () => 860,
      avoidChat: vi.fn(), bottomReserve: () => 0
    };
    const layer = { querySelectorAll: () => [] } as unknown as HTMLElement;
    const order = threads.map(item => item.id);
    const base = {
      visible: [{ thread: comments.threads[0], id: "c0", selected: false, anchor: 120 }],
      order, anchors: [], viewport, expanded: true, hasDraft: false, resolvedCount: 0,
      min: 4, max: 300, select: vi.fn(), jump: vi.fn()
    };
    const [idle] = commentRail(layer, bridge, order.join(" "), base);
    const idleScroll = idle!.props.scroll;
    expect(idleScroll.packed).toBe(true);
    expect(idleScroll.focus).toBeUndefined();
    expect(idleScroll.reveal).toBe(0);
    expect(idle!.props.children[0].props.class).toContain("is-in-view");

    comments.selectInRail("c0");
    const firstReveal = comments.railReveal;
    const [selected] = commentRail(layer, bridge, order.join(" "), {
      ...base, visible: [{ thread: comments.threads[0], id: "c0", selected: true, anchor: 120 }]
    });
    expect(selected!.props.scroll.focus).toBe("c0");
    expect(selected!.props.scroll.reveal).toBe(firstReveal);

    comments.selectInRail("c0");
    expect(comments.railReveal).toBe(firstReveal + 1);
    const [again] = commentRail(layer, bridge, order.join(" "), {
      ...base, visible: [
        { thread: comments.threads[1], id: "c1", selected: false, anchor: 180 },
        { thread: comments.threads[0]!, id: "c0", selected: true, anchor: 120 }
      ]
    });
    // Focus stays with selection, not whichever anchor happened to enter the viewport.
    expect(again!.props.scroll.focus).toBe("c0");
    expect(again!.props.scroll.reveal).toBe(firstReveal + 1);

    const sparseThreads = [thread("only"), thread("pair")];
    const sparse = historyFixture(sparseThreads);
    await sparse.comments.open("note.md");
    const sparseBridge: CommentBridge = {
      ui: () => ({ comments: sparse.comments } as CommentUI), wideThreshold: () => 860,
      avoidChat: vi.fn(), bottomReserve: () => 0
    };
    const visibleBoth = sparseThreads.map((item, index) => ({
      thread: sparse.comments.threads[index], id: item.id, selected: false, anchor: 80 + index * 40
    }));
    const [sparseRail] = commentRail(layer, sparseBridge, "only pair", {
      visible: visibleBoth, order: ["only", "pair"], anchors: [], viewport,
      expanded: true, hasDraft: false, resolvedCount: 0, min: 4, max: 520, select: vi.fn(), jump: vi.fn()
    });
    expect(sparseRail!.props.scroll.packed).toBe(false);
    const [sparseScrolled] = commentRail(layer, sparseBridge, "only pair", {
      visible: [visibleBoth[0]!], order: ["only", "pair"], anchors: [], viewport,
      expanded: true, hasDraft: false, resolvedCount: 0, min: 4, max: 520, select: vi.fn(), jump: vi.fn()
    });
    // One card leaving the viewport must not flip a sparse rail into packed mode.
    expect(sparseScrolled!.props.scroll.packed).toBe(false);
  });

  it("clears the header at document start without pinning the title on scroll", async () => {
    const title = thread("title", undefined, { anchor: { ...thread("title").anchor, target: "title" } });
    const { comments } = historyFixture([title]);
    await comments.open("note.md");
    const bridge: CommentBridge = {
      ui: () => ({ comments } as CommentUI), wideThreshold: () => 860,
      avoidChat: vi.fn(), bottomReserve: () => 0
    };
    const layer = { querySelectorAll: () => [] } as unknown as HTMLElement;
    const topAt = (scroll: number, start = 32) => {
      const anchor = start - scroll;
      const [rail] = commentRail(layer, bridge, "", {
        visible: anchor + 30 > 0 ? [{ id: title.id, selected: true, thread: title, anchor }] : [],
        anchors: [{ id: title.id, top: anchor, bottom: anchor + 30 }], order: [title.id],
        viewport: { top: 0, bottom: 600 }, documentScrollTop: scroll, expanded: true, hasDraft: false,
        resolvedCount: 0, min: 4, max: 520, select: vi.fn(), jump: vi.fn()
      });
      return rail!.props.children[0].props.style.top;
    };
    expect(topAt(0)).toBe(0);
    expect(topAt(12)).toBe(-12);
    expect(topAt(80)).toBe(-80);
    expect(topAt(100, 180)).toBe(34);
  });

  it("lets a selected offscreen card leave with its anchor instead of sticking to the rail top", async () => {
    const { comments } = historyFixture([thread("william")]);
    await comments.open("note.md");
    comments.updateSource("william");
    comments.selectInRail("william");
    const bridge: CommentBridge = {
      ui: () => ({ comments } as CommentUI), wideThreshold: () => 860,
      avoidChat: vi.fn(), bottomReserve: () => 0
    };
    const layer = { querySelectorAll: () => [] } as unknown as HTMLElement;
    const min = 4, max = 520, cardsMin = min + 34 + 8;
    const box = { id: "william", top: 40, bottom: 60 };
    const scroller = { top: 200, bottom: 600 };
    const [rail] = commentRail(layer, bridge, "william", {
      visible: [], order: ["william"], anchors: [box], viewport: scroller,
      expanded: true, hasDraft: false, resolvedCount: 0, min, max, select: vi.fn(), jump: vi.fn()
    });
    expect(rail!.props.scroll.packed).toBe(false);
    const card = rail!.props.children[0];
    const expected = railRelativeAnchor(box, scroller, min);
    expect(expected).toBeLessThan(cardsMin);
    expect(card.props.style.top).toBe(expected - cardsMin);
    expect(card.props.style.visibility).toBeUndefined();
    expect(card.props.inert).toBeFalsy();
    const jump = rail!.props.jumpButton;
    expect(jump?.props.children).toBe("↑ 上一条评论");

    // Short viewport / expanded floating panel: height < 72 would have packed a lone card before;
    // keep sparse absolute placement so it still follows the offscreen anchor.
    const shortLayer = {
      querySelectorAll: () => [{ dataset: { miaoPlacement: "william" }, offsetHeight: 50 }]
    } as unknown as HTMLElement;
    const shortMax = cardsMin + 34 + 60; // jump chrome (-34) leaves height 60 < 72
    const [shortRail] = commentRail(shortLayer, bridge, "william", {
      visible: [], order: ["william"], anchors: [box], viewport: scroller,
      expanded: true, hasDraft: false, resolvedCount: 0, min, max: shortMax, select: vi.fn(), jump: vi.fn()
    });
    const shortScroll = shortRail!.props.scroll;
    expect(shortScroll.height).toBe(60);
    expect(railUsesPackedList(1, shortScroll.height)).toBe(false);
    expect(shortScroll.packed).toBe(false);
    expect(shortRail!.props.children[0].props.style.top).toBe(expected - cardsMin);

    // A visible neighbor must keep its seat; the offscreen selection cannot pin to min.
    const packed = layoutCards([
      { id: "william", anchor: expected, height: 200, selected: true },
      { id: "visible", anchor: 120, height: 100 }
    ], cardsMin, max);
    expect(packed.find(item => item.id === "william")?.top).toBe(expected);
    expect(packed.find(item => item.id === "visible")?.top).toBe(120);
  });

  it("switches to local history without losing scroll, an in-progress queue edit or the original reply draft", async () => {
    const { comments } = historyFixture([thread("first"), thread("last"), thread("older", 1), thread("newest", 2)]);
    await comments.open("note.md");
    comments.selectInRail("first");
    const choice = { agent: "pi" as const, model: "", thinking: "" };
    comments.queues.set("first", [{ id: "next", text: "next", runtime: choice, attachments: [] }]);
    const layer = document.createElement("div"), draft = new Draft("draft"), jump = vi.fn();
    document.body.append(layer);
    const ui: CommentUI = {
      comments, runtime: new RuntimeSelection({ pi: vi.fn() }, choice, vi.fn()), draftFor: () => draft,
      sendToAgent: true, remove: vi.fn(), quoteChat: vi.fn(), reveal: vi.fn(),
      actions: { attach: vi.fn(), remove: vi.fn(), report: vi.fn() }
    };
    const bridge: CommentBridge = { ui: () => ui, wideThreshold: () => 860, avoidChat: vi.fn(), bottomReserve: () => 0 };
    const draw = () => act(() => render(commentRail(layer, bridge, "first last older newest", {
      visible: [], order: comments.threads.filter(t => !comments.isHistorical(t)).map(t => t.id),
      anchors: [{ id: "last", top: 520, bottom: 540 }], viewport, expanded: true, hasDraft: !!comments.draft,
      resolvedCount: resolvedCommentThreads(comments.threads, comments).length, min: 4, max: 180, select: vi.fn(), jump
    }), layer));
    const find = (selector: string) => layer.querySelector<HTMLButtonElement>(selector)!;
    const click = (selector: string) => act(() => find(selector).click());
    const current = ".miao-rail-menu .miao-rail-count", history = ".miao-rail-history-tab";
    try {
      draw();
      expect(find(".miao-comment-rail")).toBeTruthy();
      expect(find(current).textContent).toContain("评论 (2)");
      expect(find(history).textContent).toBe("历史 (2)");
      expect(find(".miao-rail-history")).toBeNull();
      expect(find(".miao-rail-jump")).toBeTruthy();
      const scroll = find(".miao-rail-scroll");
      scroll.scrollTop = 52;
      click('[aria-label="编辑待发送消息"]');
      const area = layer.querySelector<HTMLElement>(".miao-composer-input")!;
      act(() => { area.replaceChildren(document.createTextNode("unsaved edit")); area.dispatchEvent(new InputEvent("input")); });
      click(current);
      expect(document.querySelector(".miao-rail-index")).toBeTruthy();
      click(history);
      expect(document.querySelector(".miao-rail-index")).toBeNull();
      expect(find(history).getAttribute("aria-pressed")).toBe("true");
      expect(find(current).getAttribute("aria-pressed")).toBe("false");
      expect(scroll.getAttribute("aria-hidden")).toBe("true");
      expect(scroll.inert).toBe(true);
      expect(find(".miao-rail-jump")).toBeNull();
      const list = find(".miao-rail-history");
      expect(Array.from(list.querySelectorAll<HTMLElement>("[data-comment-id]"), el => el.dataset.commentId))
        .toEqual(["newest", "older"]);
      list.scrollTop = 26;
      draw();
      expect(find(".miao-rail-history")).toBe(list);
      expect(list.scrollTop).toBe(26);
      click(current);
      expect(find(".miao-rail-history")).toBeNull();
      if (document.querySelector(".miao-rail-index")) click(current);
      expect(document.querySelector(".miao-rail-index")).toBeNull();
      expect(find(".miao-rail-scroll")).toBe(scroll);
      expect(scroll.scrollTop).toBe(52);
      expect(scroll.inert).toBe(false);
      expect(layer.querySelector(".miao-composer-input")).toBe(area);
      expect(area.textContent).toBe("unsaved edit");
      expect(draft.text).toBe("draft");
      expect(jump).not.toHaveBeenCalled();
      expect(bridge.avoidChat).not.toHaveBeenCalled();
      click(current);
      act(() => document.querySelector<HTMLButtonElement>(".miao-rail-index button")!.click());
      expect(jump).toHaveBeenCalledWith("first");

      click(history);
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      act(() => { find(history).dispatchEvent(escape); });
      expect(escape.defaultPrevented).toBe(true);
      expect(find(".miao-rail-history")).toBeNull();
      click(history);
      comments.selectInRail("first");
      draw();
      expect(find(".miao-rail-history")).toBeNull();
      click(history);
      click(".miao-rail-history [data-comment-id=newest] button");
      await vi.waitFor(() => expect(ui.reveal).toHaveBeenCalledWith("newest"));
      draw();
      expect(find(".miao-rail-history")).toBeNull();
      expect(find(history).textContent).toBe("历史 (1)");
      click(history);
      comments.startDraft(documentAnchor());
      draw();
      expect(find(".miao-rail-history")).toBeNull();
      click(history);
      await comments.open("other.md");
      draw();
      expect(find(".miao-rail-history")).toBeNull();
      click(history);
      await comments.remove("older");
      await comments.remove("newest");
      draw();
      expect(find(history)).toBeNull();
      expect(find(".miao-rail-history")).toBeNull();
      expect(find(current).getAttribute("aria-pressed")).toBe("true");
      await comments.setResolved("last", true);
      draw();
      expect(find(history).textContent).toBe("历史 (1)");
      expect(find(".miao-rail-history")).toBeNull();
    } finally {
      act(() => render(null, layer));
      layer.remove();
      comments.dispose();
    }
  });

  it("renders no chrome for history-only notes and shows a jump once an offscreen rail is expanded", async () => {
    const { comments } = historyFixture([thread("below"), thread("historical", 8)]);
    await comments.open("note.md");
    const bridge: CommentBridge = {
      ui: () => ({ comments } as CommentUI), wideThreshold: () => 860,
      avoidChat: vi.fn(), bottomReserve: () => 0
    };
    const layer = { querySelectorAll: () => [] } as unknown as HTMLElement;
    const options = {
      visible: [], order: ["below"], anchors: [{ id: "below", top: 450, bottom: 480 }], viewport,
      expanded: false, hasDraft: false, resolvedCount: 1,
      min: 4, max: 296, select: vi.fn(), jump: vi.fn()
    };
    expect(commentRail(layer, bridge, "", { ...options, order: [] })).toEqual([]);
    const [toggle] = commentRail(layer, bridge, "", options);
    expect(toggle?.props["aria-label"]).toBe("展开评论栏，共 1 条评论");
    toggle?.props.onClick();
    expect(comments.railExpanded(false)).toBe(true);
    const [rail] = commentRail(layer, bridge, "", { ...options, expanded: comments.railExpanded(false) });
    const jump = rail?.props.jumpButton;
    expect(jump?.props.children).toBe("↓ 下一条评论");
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

describe("feishu-style comment interactions", () => {
  it("parks non-empty drafts on dismiss and restores them without mixing anchors", async () => {
    const nonempty = new Set<string>();
    const releaseDraft = vi.fn();
    const comments = new Comments({
      get: async () => undefined, save: vi.fn(), rename: vi.fn(), delete: vi.fn()
    }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn(), releaseDraft,
      key => nonempty.has(key));
    await comments.open("note.md");
    comments.startDraft({ quote: "a", prefix: "", suffix: "", offsetHint: 1, status: "anchored" });
    const firstKey = comments.draft!.key;
    nonempty.add(firstKey);
    comments.dismissDraft();
    expect(comments.draft).toBeUndefined();
    expect(comments.parkedDrafts.map(item => item.key)).toEqual([firstKey]);
    comments.startDraft({ quote: "b", prefix: "", suffix: "", offsetHint: 2, status: "anchored" });
    const secondKey = comments.draft!.key;
    comments.dismissDraft();
    expect(releaseDraft).toHaveBeenCalledWith(secondKey);
    expect(comments.parkedDrafts.map(item => item.key)).toEqual([firstKey]);
    comments.restoreParked(firstKey);
    expect(comments.draft?.anchor.quote).toBe("a");
    expect(comments.parkedDrafts).toEqual([]);
  });

  it("starts whole-note comments without a selection and undoes a fresh resolve", async () => {
    const { comments, save } = historyFixture([]);
    await comments.open("note.md");
    comments.startDraft(documentAnchor());
    expect(comments.draft?.anchor.target).toBe("document");
    await comments.send("整篇看看", []);
    const id = comments.threads[0]!.id;
    expect(comments.threads[0]?.anchor.target).toBe("document");
    await comments.setResolved(id, true);
    expect(comments.resolveUndo).toEqual({ id, quote: "全文" });
    expect(resolvedCommentThreads(comments.threads).map(item => item.id)).toEqual([id]);
    await comments.undoResolve();
    expect(comments.threads[0]?.resolvedAt).toBeUndefined();
    expect(comments.selected).toBe(id);
    expect(save).toHaveBeenCalled();
  });

  it("edits, reacts, deletes replies, and rebinds detached threads while keeping permalinks stable", async () => {
    const root = message({ id: "u1", text: "原话", at: 10 });
    const reply = message({ id: "a1", role: "assistant", text: "回答", at: 20, agent: "pi", status: "done" });
    const { comments, save } = historyFixture([thread("t1", undefined, {
      anchor: { quote: "gone", prefix: "x", suffix: "y", offsetHint: 3, status: "orphaned" },
      messages: [root, reply]
    })]);
    await comments.open("folder/note.md");
    const link = commentPermalink("folder/note.md", "t1");
    expect(parseCommentPermalink(link)).toEqual({ path: "folder/note.md", id: "t1" });
    await comments.editMessage("t1", "u1", "改过了");
    expect(comments.threads[0]?.messages[0]).toMatchObject({ text: "改过了", editedAt: expect.any(Number) });
    await comments.toggleReaction("t1", "u1", "👍");
    expect(comments.threads[0]?.messages[0]?.reactions).toEqual([expect.objectContaining({ emoji: "👍" })]);
    await comments.toggleReaction("t1", "u1", "👍");
    expect(comments.threads[0]?.messages[0]?.reactions).toBeUndefined();
    await comments.removeMessage("t1", "a1");
    expect(comments.threads[0]?.messages.map(item => item.id)).toEqual(["u1"]);
    comments.armRebind("t1");
    expect(comments.rebindArmed).toBe("t1");
    await comments.rebind("t1", { quote: "新选区", prefix: "", suffix: "", offsetHint: 8, status: "anchored" });
    expect(comments.rebindArmed).toBeUndefined();
    expect(comments.threads[0]?.anchor.quote).toBe("新选区");
    expect(save).toHaveBeenCalled();
  });

  it("scopes @Agent delivery to the current message and summarizes compact cards", () => {
    const runtime = new RuntimeSelection({ pi: vi.fn(), claude: vi.fn() },
      { agent: "pi", model: "m", thinking: "" }, vi.fn(), { claude: { model: "saved", thinking: "high" } });
    expect(commentDelivery({ runtime, sendToAgent: false }, "普通批注")).toBeUndefined();
    expect(commentDelivery({ runtime, sendToAgent: true }, "普通批注")).toEqual(runtime.value);
    expect(commentDelivery({ runtime, sendToAgent: false }, "@Claude 改一下"))
      .toEqual({ agent: "claude", model: "saved", thinking: "high" });
    expect(runtime.value.agent).toBe("pi");
    expect(commentDelivery({ runtime, sendToAgent: true }, "后面这条没有提及")).toEqual(runtime.value);
    const summary = compactCommentSummary(thread("x", undefined, {
      messages: [message({ text: "发起内容", at: Date.now() - 120_000 }), message({ id: "r", role: "assistant", text: "回", at: 2, status: "done" })]
    }));
    expect(summary).toMatchObject({ author: "你", text: "发起内容", replies: 1, edited: false });
    expect(summary.time).toBe("2 分钟前");
    expect(commentWhen(Date.now() - 500)).toBe("刚刚");
    expect(commentWhen(Number.NaN)).toBe("");
    expect(commentWhen(Number.POSITIVE_INFINITY)).toBe("");
  });
});

it("keeps the note rail and anchor source out of Obsidian table cell editors", async () => {
  const { EditorView } = await import("@codemirror/view");
  const { nestedEditor, commentEditorExtension } = await import("../src/editor/floatingCommentLayer");
  const pane = document.createElement("div");
  pane.innerHTML = '<div class="cm-editor"><div class="cm-table-widget"><table><tbody><tr><td></td></tr></tbody></table></div></div>';
  document.body.append(pane);
  const cell = pane.querySelector("td")!;
  const ui = vi.fn();
  const editor = new EditorView({ parent: cell, doc: "表格内容", extensions: [
    commentEditorExtension({ ui, path: () => "article.md" } as unknown as Parameters<typeof commentEditorExtension>[0])
  ] });
  try {
    expect(nestedEditor({ dom: pane.firstElementChild as HTMLElement })).toBe(false);
    expect(nestedEditor(editor)).toBe(true);
    editor.dispatch({ changes: { from: 0, insert: "改" } });
    expect(editor.state.doc.toString()).toBe("改表格内容");
    expect(cell.querySelector(".miao-editor-layer")).toBeNull();
    expect(ui).not.toHaveBeenCalled();
  } finally { editor.destroy(); pane.remove(); }
});

it("keeps reattachment separate from the translated comment actions", () => {
  const host = document.createElement("div");
  const props = { placement: { top: 0, left: 0 }, onSelect: vi.fn(), onQuote: vi.fn(), onWrite: vi.fn() };
  const labels = () => Array.from(host.querySelectorAll("button"), button => button.textContent);
  try {
    setLanguage("en");
    render(<SelectionToolbar {...props} />, host);
    expect(labels()).toEqual(["Quote in chat", "Comment", "Write together"]);
    render(<SelectionToolbar {...props} rebind />, host);
    expect(labels()).toEqual(["Attach here"]);
    host.querySelector("button")!.click();
    expect(props.onSelect).toHaveBeenCalledOnce();
    expect(props.onQuote).not.toHaveBeenCalled();
    setLanguage("zh");
    render(<SelectionToolbar {...props} rebind />, host);
    expect(labels()).toEqual(["绑定到此处"]);
  } finally { setLanguage("zh"); render(null, host); }
});
