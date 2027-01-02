/** @vitest-environment happy-dom */
import { EditorView } from "@codemirror/view";
import type { MarkdownView } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { documentAnchor, makeAnchor } from "../src/core/anchorEngine";
import { Comments } from "../src/core/comments";
import type { CommentThread } from "../src/core/types";
import type { commentRail } from "../src/editor/commentRail";
import { commentEditorExtension, revealEditorComment } from "../src/editor/floatingCommentLayer";
import { commentRevealBox, commentRevealDelta, commentRevealMargin as margin, ReadingCommentLayer } from "../src/editor/readingCommentLayer";
import type { CommentUI } from "../src/ui/comments";

type RailOptions = Parameters<typeof commentRail>[3];
const rail = vi.hoisted(() => ({ options: undefined as unknown as RailOptions, draws: 0 }));

// A stand-in rail exposes the layer callbacks and a focusable composer for the
// selected comment, independent of card and layout internals.
vi.mock("../src/editor/commentRail", async () => {
  const preact = await import("preact");
  const h = preact.h as unknown as (type: string, props: Record<string, unknown>, ...children: unknown[]) => unknown;
  return {
    orderVisibleComments: (visible: unknown[]) => visible,
    commentLabel: (thread: CommentThread) => thread.id,
    commentScrollBehavior: () => "instant",
    commentRail: (_layer: HTMLElement, bridge: { ui: () => CommentUI }, _source: string, options: RailOptions) => {
      rail.options = options;
      rail.draws++;
      const { comments } = bridge.ui();
      const ids = [...options.order, ...(comments.draft && !comments.selected ? ["draft"] : [])];
      return ids.map(id => {
        const selected = id === "draft" || comments.selected === id;
        return h("div", { key: id, "data-miao-placement": id },
          h("article", { class: "miao-comment-card" + (selected ? " is-selected" : ""), "data-miao-draft": id === "draft" ? true : undefined },
            selected ? h("input", { class: "miao-composer-input" }) : null));
      });
    }
  };
});

const lines = ["alpha opening", "bravo middle", "charlie third", "delta fourth", "echo fifth", "foxtrot sixth", "golf closing"];
const source = lines.join("\n");
const height = 400, step = 200, lineHeight = 20, initial = 400;
const viewport = new DOMRect(0, 0, 1000, height);
const offsetOf = (word: string) => source.indexOf(word);
const lineOf = (pos: number) => source.slice(0, pos).split("\n").length - 1;
function thread(id: string, word: string, length = word.length): CommentThread {
  const from = offsetOf(word);
  return { id, messages: [], anchor: makeAnchor(source, { from, to: from + length })! };
}
const lost: CommentThread = { id: "lost", messages: [], anchor: { quote: "vanished passage", prefix: "", suffix: "", offsetHint: 0, status: "orphaned" } };
const whole: CommentThread = { id: "whole", messages: [], anchor: documentAnchor() };
const titled: CommentThread = { id: "titled", messages: [], anchor: makeAnchor("Heading", { from: 0, to: 7 }, "title")! };

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

async function setup(threads: CommentThread[], wideThreshold = 0) {
  vi.useFakeTimers();
  const comments = new Comments({
    get: async path => ({ id: path, threads: structuredClone(threads) }),
    save: async () => {}, rename: vi.fn(), delete: vi.fn()
  }, { read: vi.fn(), update: vi.fn(), readTitle: vi.fn(), renameTitle: vi.fn() }, vi.fn(), vi.fn(), vi.fn());
  await comments.open("a.md");
  const bridge = {
    ui: () => ({ comments, quoteChat: vi.fn() } as unknown as CommentUI), wideThreshold: () => wideThreshold, avoidChat: vi.fn(),
    path: () => comments.path, bottomReserve: () => 0
  };
  return { comments, bridge };
}

function scroller(el: HTMLElement) {
  let top = initial;
  Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; } });
  const scrollTo = vi.fn((options: ScrollToOptions) => { top = options.top ?? top; });
  el.scrollTo = scrollTo as unknown as HTMLElement["scrollTo"];
  return { scrollTo, get: () => top, set: (value: number) => { top = value; } };
}

const mouse = (target: Element, type: string) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  target.dispatchEvent(event);
  return event;
};

type Fixture = {
  comments: Comments; root: HTMLElement; scroll: ReturnType<typeof scroller>;
  tick: () => void; mark: (id: string) => HTMLElement; blank: () => HTMLElement;
  click: (target: HTMLElement, word: string) => void;
  focusNote: () => void; noteFocused: () => boolean;
  selectText: (word: string) => void; hasSelection: () => boolean;
  jump: (id: string) => void; reflow: (shift: number) => void;
};

// happy-dom fires selectionchange synchronously, between CodeMirror's collapse()
// and extend(). Browsers queue and coalesce it, so do the same here.
function deferSelectionChange() {
  let timer: ReturnType<typeof setTimeout> | undefined, deferred: Event | undefined;
  const intercept = (event: Event) => {
    if (event === deferred) return;
    event.stopImmediatePropagation();
    timer ??= setTimeout(() => {
      timer = undefined;
      deferred = new Event("selectionchange");
      document.dispatchEvent(deferred);
      deferred = undefined;
    }, 0);
  };
  document.addEventListener("selectionchange", intercept, true);
  cleanups.push(() => {
    clearTimeout(timer);
    document.removeEventListener("selectionchange", intercept, true);
  });
}

async function editorFixture(threads: CommentThread[], wideThreshold = 0): Promise<Fixture> {
  const { comments, bridge } = await setup(threads, wideThreshold);
  deferSelectionChange();
  const view = new EditorView({ doc: source, parent: document.body, extensions: commentEditorExtension(bridge) });
  cleanups.push(() => { view.destroy(); comments.dispose(); });
  const scroll = scroller(view.scrollDOM);
  let shift = 0;
  vi.spyOn(view.dom, "getBoundingClientRect").mockReturnValue(viewport);
  vi.spyOn(view.scrollDOM, "getBoundingClientRect").mockReturnValue(viewport);
  vi.spyOn(view, "coordsAtPos").mockImplementation(pos =>
    new DOMRect(12, lineOf(pos) * step - scroll.get() + (view.dom.classList.contains("miao-editor-expanded") ? shift : 0), 1, lineHeight));
  view.requestMeasure = request => { if (request) request.write?.(request.read(view), view); };
  const pos = vi.spyOn(view, "posAtCoords") as unknown as { mockReturnValue: (pos: number) => void };
  const tick = () => { vi.advanceTimersByTime(100); };
  tick();
  return {
    comments, root: view.dom, scroll, tick,
    mark: id => view.contentDOM.querySelector<HTMLElement>(`[data-miao-thread="${id}"]`)!,
    blank: () => view.contentDOM.querySelectorAll<HTMLElement>(".cm-line")[3]!,
    click: (target, word) => { pos.mockReturnValue(offsetOf(word) + 1); mouse(target, "click"); tick(); },
    focusNote: () => { view.focus(); tick(); },
    noteFocused: () => view.hasFocus,
    selectText: word => { view.dispatch({ selection: { anchor: offsetOf(word), head: offsetOf(word) + word.length } }); tick(); },
    hasSelection: () => !view.state.selection.main.empty,
    jump: id => { revealEditorComment(view.dom, id); tick(); },
    reflow: value => { shift = value; }
  };
}

async function readingFixture(threads: CommentThread[], detached?: number, wideThreshold = 0): Promise<Fixture & { applyScroll: ReturnType<typeof vi.fn> }> {
  const { comments, bridge } = await setup(threads, wideThreshold);
  const preview = document.createElement("div");
  const sizer = document.createElement("div");
  sizer.className = "markdown-preview-sizer";
  const paragraph = (index: number) => {
    const p = document.createElement("p");
    p.dataset.line = String(index);
    p.textContent = lines[index]!;
    return p;
  };
  lines.forEach((_, index) => sizer.append(paragraph(index)));
  // A detached section has no geometry until Obsidian scrolls it in.
  let hidden = detached, shift = 0;
  preview.append(sizer);
  document.body.append(preview);
  const scroll = scroller(preview);
  Object.defineProperty(preview, "scrollHeight", { configurable: true, value: lines.length * step });
  const native = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("miao-reading-layer")) return viewport;
    const line = this.closest<HTMLElement>("p[data-line]")?.dataset.line;
    if (line == null) return native.call(this);
    if (Number(line) === hidden) return new DOMRect(0, 0, 0, 0);
    return new DOMRect(12, Number(line) * step - scroll.get() + (preview.classList.contains("miao-reading-expanded") ? shift : 0), 200, lineHeight);
  });
  const applyScroll = vi.fn((line: number) => {
    scroll.set(line * step);
    hidden = undefined;
  });
  const view = { file: { path: comments.path }, previewMode: {
    get: () => source, getScroll: () => scroll.get() / step, applyScroll
  } } as unknown as MarkdownView;
  const layer = new ReadingCommentLayer(view, preview, bridge);
  const off = comments.subscribe(() => layer.refresh());
  const selection = window.getSelection()!;
  cleanups.push(() => { off(); layer.destroy(); selection.removeAllRanges(); comments.dispose(); });
  const tick = () => { vi.advanceTimersByTime(100); };
  tick();
  preview.tabIndex = -1;
  return {
    comments, root: preview, scroll, tick, applyScroll,
    mark: id => sizer.querySelector<HTMLElement>(`mark[data-miao-thread="${id}"]`)!,
    blank: () => sizer.querySelector<HTMLElement>('p[data-line="3"]')!,
    click: target => { mouse(target, "click"); tick(); },
    focusNote: () => { preview.focus(); },
    noteFocused: () => document.activeElement === preview,
    selectText: word => {
      const index = lineOf(offsetOf(word));
      const p = sizer.querySelector<HTMLElement>(`p[data-line="${index}"]`)!;
      const range = document.createRange();
      range.selectNodeContents(p);
      vi.spyOn(range, "getBoundingClientRect").mockReturnValue(new DOMRect(12, 100, 200, lineHeight));
      selection.removeAllRanges();
      selection.addRange(range);
      tick();
    },
    hasSelection: () => !selection.isCollapsed,
    jump: id => { layer.jump(id); tick(); },
    reflow: value => { shift = value; }
  };
}

it("computes the shortest scroll only for anchors outside the viewport", () => {
  const box = { top: 0, bottom: 400 };
  expect(commentRevealDelta({ top: 0, bottom: 20 }, box)).toBeUndefined();
  expect(commentRevealDelta({ top: 380, bottom: 400 }, box)).toBeUndefined();
  expect(commentRevealDelta({ top: 500, bottom: 520 }, box)).toBe(120 + margin);
  expect(commentRevealDelta({ top: -100, bottom: -80 }, box)).toBe(-100 - margin);
  expect(commentRevealDelta({ top: 390, bottom: 410 }, box)).toBe(10 + margin);
  expect(commentRevealDelta({ top: 500, bottom: 1500 }, box)).toBe(500);
  expect(commentRevealBox({ top: 480, bottom: 500 }, { top: 480, bottom: 660 })).toEqual({ top: 480, bottom: 660 });
  expect(commentRevealBox({ top: 480, bottom: 500 }, { top: 0, bottom: 0 })).toEqual({ top: 480, bottom: 500 });
});

const modes: [string, (threads: CommentThread[]) => Promise<Fixture>][] = [["editor", editorFixture], ["reading", readingFixture]];
describe.each(modes)("%s comment layer", (_mode, fixture) => {
  const composer = (q: Fixture) => q.root.querySelector(".miao-composer-input");

  it("compacts author labels only while the rail is open in a narrow split", async () => {
    const q = await fixture([thread("a", "charlie")]);
    let width = 360;
    Object.defineProperty(q.root, "clientWidth", { configurable: true, get: () => width });
    const compact = () => q.root.classList.contains("miao-compact-authors");
    q.comments.setRailExpanded(false);
    q.tick();
    expect(compact()).toBe(false);
    q.comments.setRailExpanded(true);
    q.tick();
    expect(compact()).toBe(true);
    width = 960;
    q.comments.contentsEdited();
    q.tick();
    expect(compact()).toBe(false);
  });

  it("reveals a highlight that reflow pushes off screen when the collapsed rail opens", async () => {
    const open = (threads: CommentThread[]) => _mode === "editor" ? editorFixture(threads, 2000) : readingFixture(threads, undefined, 2000);
    const q = await open([thread("a", "charlie"), thread("b", "delta")]);
    q.reflow(280);
    q.focusNote();
    expect(q.comments.railExpanded(false)).toBe(false);
    // The fixture click flushes frames, so measure the card before the delayed reveal.
    mouse(q.mark("b"), "click");
    expect(q.comments.selected).toBe("b");
    expect(q.noteFocused()).toBe(true);
    expect(q.scroll.scrollTo).not.toHaveBeenCalled();
    const card = q.root.querySelector<HTMLElement>('[data-miao-placement="b"]')!;
    card.getBoundingClientRect = () => new DOMRect(0, 3 * step - q.scroll.get() + 280, 250, 180);
    q.tick();
    expect(q.scroll.get()).toBe(initial + 3 * step - initial + 280 + 180 - height + margin);
    expect(q.noteFocused()).toBe(true);
    expect(q.comments.selected).toBe("b");
  });

  it("does not scroll a reflowed highlight when the rail was already expanded", async () => {
    const q = await fixture([thread("b", "delta")]);
    q.reflow(280);
    q.focusNote();
    q.click(q.mark("b"), "delta");
    q.tick();
    expect(q.comments.selected).toBe("b");
    expect(q.scroll.scrollTo).not.toHaveBeenCalled();
    expect(q.noteFocused()).toBe(true);
  });

  it("drops a delayed reflow reveal after the selection changes", async () => {
    const open = (threads: CommentThread[]) => _mode === "editor" ? editorFixture(threads, 2000) : readingFixture(threads, undefined, 2000);
    const q = await open([thread("a", "charlie"), thread("b", "delta")]);
    q.reflow(280);
    mouse(q.mark("b"), "click");
    q.comments.select(undefined);
    q.tick();
    expect(q.scroll.scrollTo).not.toHaveBeenCalled();
    expect(q.scroll.get()).toBe(initial);
  });

  it("expands a clicked highlight without taking focus or scrolling", async () => {
    const q = await fixture([thread("a", "charlie"), thread("b", "delta")]);
    q.focusNote();
    expect(q.noteFocused()).toBe(true);
    q.click(q.mark("b"), "delta");
    expect(q.comments.selected).toBe("b");
    expect(q.mark("b").classList.contains("miao-anchor-selected")).toBe(true);
    expect(composer(q)).not.toBeNull();
    expect(q.noteFocused()).toBe(true);
    q.click(q.mark("a"), "charlie");
    expect(q.comments.selected).toBe("a");
    expect(q.mark("b").classList.contains("miao-anchor-selected")).toBe(false);
    expect(q.noteFocused()).toBe(true);
    expect(q.scroll.scrollTo).not.toHaveBeenCalled();
  });

  it("keeps note focus when choosing from overlapping highlights", async () => {
    const q = await fixture([thread("a", "delta", 12), thread("b", "delta")]);
    q.focusNote();
    // A real click lands on the innermost of the nested marks.
    const outer = q.mark("b");
    q.click(outer.querySelector<HTMLElement>("[data-miao-thread]") ?? outer, "delta");
    const choices = Array.from(q.root.querySelectorAll<HTMLButtonElement>(".miao-overlap-picker button"));
    expect(choices.map(button => button.textContent).sort()).toEqual(["a", "b"]);
    const choice = choices.find(button => button.textContent === "b")!;
    expect(mouse(choice, "mousedown").defaultPrevented).toBe(true);
    mouse(choice, "click");
    q.tick();
    expect(q.comments.selected).toBe("b");
    expect(q.root.querySelector(".miao-overlap-picker")).toBeNull();
    expect(q.noteFocused()).toBe(true);
  });

  it("still focuses the composer of a new draft", async () => {
    const q = await fixture([]);
    q.focusNote();
    q.selectText("delta");
    q.root.querySelectorAll<HTMLButtonElement>(".miao-selection-toolbar button")[1]!.click();
    expect(q.comments.draft).toBeTruthy();
    expect(document.activeElement).toBe(q.root.querySelector("[data-miao-draft] .miao-composer-input"));
  });

  it("activates through the rail's select without scrolling or moving focus itself", async () => {
    const q = await fixture([thread("a", "delta"), thread("far", "golf")]);
    q.focusNote();
    const reveal = q.comments.railReveal;
    rail.options.select("far");
    expect(q.comments.selected).toBe("far");
    expect(q.comments.railReveal).toBeGreaterThan(reveal);
    expect(composer(q)).not.toBeNull();
    q.tick();
    expect(q.noteFocused()).toBe(true);
    expect(q.scroll.scrollTo).not.toHaveBeenCalled();
    expect(q.scroll.get()).toBe(initial);
  });

  it("does not scroll to a visible anchor on explicit navigation", async () => {
    const q = await fixture([thread("a", "charlie"), thread("b", "delta"), whole]);
    q.jump("a");
    q.jump("b");
    rail.options.jump("whole");
    q.tick();
    expect(q.comments.selected).toBe("whole");
    expect(q.scroll.scrollTo).not.toHaveBeenCalled();
  });

  it("scrolls the shortest distance to offscreen anchors in both directions", async () => {
    const q = await fixture([thread("up", "bravo"), thread("down", "foxtrot")]);
    rail.options.jump("down");
    q.tick();
    expect(q.comments.selected).toBe("down");
    expect(q.scroll.get()).toBe(5 * step + lineHeight - height + margin);
    q.jump("up");
    expect(q.scroll.get()).toBe(step - margin);
    q.scroll.scrollTo.mockClear();
    q.jump("up");
    expect(q.scroll.scrollTo).not.toHaveBeenCalled();
  });

  it("selects a comment with a lost anchor without scrolling", async () => {
    const q = await fixture([thread("a", "delta"), lost]);
    q.jump("lost");
    expect(q.comments.selected).toBe("lost");
    expect(rail.options.visible.find(item => item.id === "lost")).toMatchObject({ unanchored: true, detached: true });
    expect(q.scroll.scrollTo).not.toHaveBeenCalled();
  });

  it("ignores the click that ends a drag selection", async () => {
    const q = await fixture([thread("a", "charlie"), thread("b", "delta")]);
    q.focusNote();
    q.click(q.mark("a"), "charlie");
    q.selectText("delta");
    q.click(q.mark("b"), "delta");
    expect(q.comments.selected).toBe("a");
    expect(q.hasSelection()).toBe(true);
  });

  it("clears the active comment when clicking unannotated text", async () => {
    const q = await fixture([thread("a", "charlie")]);
    q.click(q.mark("a"), "charlie");
    expect(q.comments.selected).toBe("a");
    q.click(q.blank(), "delta");
    expect(q.comments.selected).toBeUndefined();
    expect(q.mark("a").classList.contains("miao-anchor-open")).toBe(true);
  });

  it("paints hover state without redrawing the rail", async () => {
    const q = await fixture([thread("a", "charlie"), thread("b", "delta")]);
    vi.advanceTimersByTime(500);
    const draws = rail.draws;
    const card = q.root.querySelector('[data-miao-placement="b"]')!;
    mouse(q.mark("b"), "mouseover");
    mouse(q.mark("b"), "mouseover");
    q.tick();
    expect(card.classList.contains("is-hovered")).toBe(true);
    expect(q.mark("b").classList.contains("miao-anchor-hover")).toBe(true);
    mouse(q.mark("a"), "mouseover");
    expect(card.classList.contains("is-hovered")).toBe(false);
    rail.options.onHover!("b");
    expect(q.mark("a").classList.contains("miao-anchor-hover")).toBe(false);
    expect(q.mark("b").classList.contains("miao-anchor-hover")).toBe(true);
    rail.options.onHover!();
    q.tick();
    expect(q.root.querySelector(".miao-anchor-hover, .is-hovered")).toBeNull();
    expect(rail.draws).toBe(draws);
    expect(q.comments.selected).toBeUndefined();
  });
});

it("lets CodeMirror mount an unrendered anchor at the nearest edge", async () => {
  const q = await editorFixture([thread("far", "golf")]);
  const view = EditorView.findFromDOM(q.root)!;
  let mounted = false;
  const original = EditorView.scrollIntoView.bind(EditorView);
  const mount = vi.spyOn(EditorView, "scrollIntoView");
  mount.mockImplementation((pos, options) => { mounted = true; return original(pos, options); });
  vi.spyOn(view, "coordsAtPos").mockImplementation(pos => mounted ? new DOMRect(12, lineOf(pos) * step - q.scroll.get(), 1, lineHeight) : null);
  q.jump("far");
  expect(mount).toHaveBeenCalledWith(offsetOf("golf"), { y: "nearest", yMargin: margin });
  expect(q.scroll.scrollTo).toHaveBeenCalledWith({ top: 6 * step + lineHeight - height + margin, behavior: "instant" });
});

it("mounts a detached reading section and stops at the nearest edge", async () => {
  const q = await readingFixture([thread("far", "golf")], 6);
  expect(rail.options.visible.some(item => item.id === "far")).toBe(false);
  q.jump("far");
  q.tick();
  expect(q.applyScroll).toHaveBeenCalledExactlyOnceWith(6);
  expect(rail.options.visible.some(item => item.id === "far")).toBe(true);
  expect(q.scroll.get()).toBe(6 * step + lineHeight - height + margin);
});

it("reveals an offscreen title with the same shortest scroll", async () => {
  const q = await editorFixture([titled]);
  const view = EditorView.findFromDOM(q.root)!;
  const title = document.createElement("div");
  title.className = "inline-title";
  title.textContent = "Heading";
  title.getBoundingClientRect = () => new DOMRect(0, 100 - q.scroll.get(), 300, 40);
  view.scrollDOM.prepend(title);
  q.jump("titled");
  expect(q.scroll.get()).toBe(100 - margin);
  q.scroll.scrollTo.mockClear();
  q.jump("titled");
  expect(q.scroll.scrollTo).not.toHaveBeenCalled();
});
