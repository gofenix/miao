/** @vitest-environment happy-dom */
import { setLanguage } from "../src/i18n";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { AppliedEditBoard } from "../src/core/appliedEdits";
import { appliedEditExtension, revealSlash } from "../src/editor/appliedEditExtension";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function setup(partial = false, process = true) {
  vi.useFakeTimers();
  const applied = new AppliedEditBoard();
  const menu = vi.fn();
  const doc = "first\nuntouched\nlast";
  const view = new EditorView({ parent: document.body, doc, extensions: [
    appliedEditExtension({ applied, path: () => "n.md", menu })
  ] });
  const actions = { viewProcess: vi.fn(), undo: vi.fn(), continueAdjust: vi.fn() };
  const rect = (el: Element, x: number, y: number, width: number, height: number) =>
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(x, y, width, height));
  rect(view.dom, 0, 0, 660, 500);
  rect(view.scrollDOM, 0, 0, 660, 500);
  applied.record({ id: "slash:id", notePath: "n.md", source: "slash", author: "Pi", agent: "pi",
    ranges: [{ from: partial ? 1 : 0, to: 5 }, { from: 16, to: 20 }], actions: process ? actions : { ...actions, viewProcess: undefined } });
  const nativeRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    if (this.matches(".cm-line")) return new DOMRect(50, this.textContent === "last" ? 260 : this.textContent === "prior" ? 65 : this.textContent === "untouched" ? 130 : 100, 500, 20);
    if (this.matches(".miao-applied-mark")) return new DOMRect(105, 130, 88, 20);
    if (this.matches(".miao-slash-applied-toolbar")) return new DOMRect(0, 0, 220, 30);
    return nativeRect.call(this);
  });
  const ink = vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([] as unknown as DOMRectList);
  vi.advanceTimersByTime(60);
  const mark = () => view.dom.querySelector<HTMLElement>("[data-miao-hunk]")!;
  const enter = (buttons = 0) => mark().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, buttons }));
  const bar = () => view.dom.querySelector<HTMLElement>(".miao-slash-applied-toolbar");
  const destroy = () => { view.destroy(); applied.dispose(); };
  return { applied, view, doc, actions, mark, bar, enter, destroy, menu, ink };
}

it("omits an empty process while retaining undo and follow-up", () => {
  const q = setup(false, false);
  try {
    vi.advanceTimersByTime(1600);
    q.enter();
    vi.advanceTimersByTime(250);
    expect(q.bar()?.textContent).toBe("Pi1/2 处撤销本轮继续调整");
  } finally { q.destroy(); }
});

it("outlines changed hunks separately, then opens actions at the column edge without modifying the note", () => {
  const q = setup();
  try {
    expect(q.view.dom.querySelectorAll(".miao-slash-frame.is-flash")).toHaveLength(2);
    expect(q.view.dom.querySelector<HTMLElement>(".miao-slash-frame")?.style.width).toBe("510px");
    expect(q.view.dom.querySelector(".miao-applied-mark")).toBeNull();
    vi.advanceTimersByTime(1600);
    expect(q.view.dom.querySelector(".miao-slash-frame")).toBeNull();
    q.enter();
    vi.advanceTimersByTime(249);
    expect(q.bar()).toBeNull();
    vi.advanceTimersByTime(1);
    const bar = q.bar()!;
    expect(bar.style.left).toBe("330px");
    expect(bar.style.top).toBe("62px");
    expect(bar.textContent).toBe("Pi1/2 处查看过程撤销本轮继续调整");
    q.mark().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: bar }));
    vi.advanceTimersByTime(600);
    expect(q.bar()).toBe(bar);
    bar.querySelectorAll("button")[3]!.click();
    expect(q.actions.continueAdjust).toHaveBeenCalledOnce();
    expect(q.bar()).toBeNull();
    expect(q.view.state.doc.toString()).toBe(q.doc);
  } finally { q.destroy(); }
});

it("flips below occupied text, dismisses on Escape and scrolling, and uses a menu for dense prose", () => {
  const q = setup();
  try {
    q.view.dispatch({ changes: { from: 0, insert: "prior\n" } });
    vi.advanceTimersByTime(60);
    const above = new DOMRect(80, 65, 460, 20);
    q.ink.mockReturnValue([above] as unknown as DOMRectList);
    q.enter(1);
    vi.advanceTimersByTime(300);
    expect(q.bar()).toBeNull();
    q.enter();
    vi.advanceTimersByTime(250);
    expect(q.bar()?.style.top).toBe("128px");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(q.bar()).toBeNull();
    q.enter();
    vi.advanceTimersByTime(250);
    q.view.scrollDOM.dispatchEvent(new Event("scroll"));
    expect(q.bar()).toBeNull();
    q.ink.mockReturnValue([above, new DOMRect(80, 130, 460, 20)] as unknown as DOMRectList);
    q.enter();
    vi.advanceTimersByTime(250);
    expect(q.bar()).toBeNull();
    q.view.dom.querySelector<HTMLButtonElement>(".miao-slash-launcher")!.click();
    expect(q.menu).toHaveBeenCalledOnce();
    expect(q.menu.mock.calls[0]![1].map((item: { label: string }) => item.label)).toEqual(["1/2 处", "查看过程", "撤销本轮", "继续调整"]);
  } finally { q.destroy(); }
});

it("keeps comment controls separate and cancels a pending slash hover on input", () => {
  const q = setup();
  try {
    q.enter();
    q.view.dispatch({ changes: { from: q.doc.length, insert: "!" } });
    vi.advanceTimersByTime(350);
    expect(q.bar()).toBeNull();
    q.applied.record({ id: "comment:1", notePath: "n.md", author: "Codex", agent: "codex",
      source: "comment", actions: q.actions, ranges: [{ from: 6, to: 15 }] });
    vi.advanceTimersByTime(1600);
    const comment = q.view.dom.querySelector<HTMLElement>(".miao-applied-mark.is-ready")!;
    expect(comment.textContent).toBe("untouched");
    comment.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    vi.advanceTimersByTime(400);
    expect(q.bar()?.textContent).toContain("查看评论");
    expect(q.bar()?.classList.contains("miao-applied-tip")).toBe(true);
  } finally { q.destroy(); }
});

it("frames the entire line for a partial edit while crossing blank space slowly, without repeating layout reads", () => {
  const q = setup(true);
  try {
    q.enter();
    vi.advanceTimersByTime(250);
    expect(q.view.dom.querySelector<HTMLElement>(".miao-slash-frame")?.style.width).toBe("510px");
    expect(q.mark().textContent).toBe("first");
    expect(q.applied.get("slash:id")!.ranges[0]).toEqual({ from: 1, to: 5 });
    const reads = q.ink.mock.calls.length;
    q.mark().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: q.view.contentDOM }));
    for (const x of [115, 225, 345, 475]) {
      q.view.contentDOM.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: 96 }));
      vi.advanceTimersByTime(550);
      expect(q.bar()).toBeTruthy();
    }
    expect(q.ink.mock.calls).toHaveLength(reads);
    q.view.dom.dispatchEvent(new MouseEvent("mouseleave"));
    vi.advanceTimersByTime(500);
    expect(q.bar()).toBeNull();
  } finally { q.destroy(); }
});

it("combines adjacent edited lines and fragmented changes without covering the next untouched line", () => {
  const q = setup();
  try {
    const ranges = [{ from: 1, to: 2 }, { from: 3, to: 4 }, { from: 7, to: 16 }];
    q.applied.record({ ...q.applied.get("slash:id")!, ranges });
    vi.advanceTimersByTime(60);
    const lines = q.view.contentDOM.querySelectorAll<HTMLElement>(".cm-line");
    expect(lines[0]!.dataset.miaoHunk).toBeTruthy();
    expect(lines[0]!.dataset.miaoHunk).toBe(lines[1]!.dataset.miaoHunk);
    expect(lines[2]!.dataset.miaoHunk).toBeUndefined();
    expect(q.view.dom.querySelectorAll(".miao-slash-frame")).toHaveLength(1);
    expect(q.applied.get("slash:id")!.ranges).toEqual(ranges);
    q.view.dispatch({ changes: { from: 16, insert: "\n" } });
    vi.advanceTimersByTime(60);
    expect(q.view.contentDOM.querySelectorAll(".miao-slash-mark")).toHaveLength(2);
  } finally { q.destroy(); }
});

it("gives the latest session the whole wrapped line even for a zero-width deletion", () => {
  const q = setup(true);
  try {
    q.enter();
    vi.advanceTimersByTime(250);
    const undo = vi.fn();
    q.applied.record({ ...q.applied.get("slash:id")!, id: "slash:new", ranges: [{ from: 0, to: 0 }],
      actions: { ...q.actions, undo } });
    vi.advanceTimersByTime(60);
    expect(q.bar()).toBeNull();
    expect(q.mark().dataset.miaoApplied).toBe("slash:new");
    vi.spyOn(q.mark(), "getBoundingClientRect").mockReturnValue(new DOMRect(50, 100, 500, 96));
    q.enter();
    vi.advanceTimersByTime(250);
    expect(q.view.dom.querySelector<HTMLElement>(".miao-slash-frame:not(.is-flash)")?.style.height).toBe("102px");
    q.bar()!.querySelectorAll("button")[1]!.click();
    expect(undo).toHaveBeenCalledOnce();
    expect(q.actions.undo).not.toHaveBeenCalled();
    q.applied.remove("slash:new");
    vi.advanceTimersByTime(60);
    expect(q.mark().dataset.miaoApplied).toBe("slash:id");
  } finally { q.destroy(); }
});

it("regroups when a newline moves and the line count stays unchanged", () => {
  const q = setup();
  try {
    const ranges = [{ from: 1, to: 2 }, { from: 16, to: 17 }];
    q.applied.record({ ...q.applied.get("slash:id")!, ranges });
    vi.advanceTimersByTime(60);
    expect(q.view.dom.querySelectorAll(".miao-slash-frame")).toHaveLength(2);
    q.view.dispatch({ changes: [{ from: 5, to: 6, insert: " " }, { from: 18, to: 19, insert: "\n" }] });
    vi.advanceTimersByTime(60);
    expect(q.view.state.doc.lines).toBe(3);
    expect(q.applied.get("slash:id")!.ranges).toEqual(ranges);
    expect(q.view.dom.querySelectorAll(".miao-slash-frame")).toHaveLength(1);
  } finally { q.destroy(); }
});

it("cycles between separate logical blocks and uses the same jump in the narrow menu", () => {
  const q = setup();
  try {
    q.enter();
    vi.advanceTimersByTime(250);
    q.bar()!.querySelector("button")!.click();
    vi.advanceTimersByTime(120);
    expect(q.bar()?.textContent).toContain("2/2 处");
    q.bar()!.querySelector("button")!.click();
    vi.advanceTimersByTime(120);
    expect(q.bar()?.textContent).toContain("1/2 处");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    q.view.dispatch({ changes: { from: 0, insert: "prior\n" } });
    vi.advanceTimersByTime(60);
    q.ink.mockReturnValue([new DOMRect(80, 65, 460, 100)] as unknown as DOMRectList);
    q.enter();
    vi.advanceTimersByTime(250);
    q.view.dom.querySelector<HTMLButtonElement>(".miao-slash-launcher")!.click();
    q.menu.mock.calls[0]![1][0].run();
    vi.advanceTimersByTime(120);
    expect(q.bar()?.textContent).toContain("2/2 处");
    expect(q.view.state.doc.toString()).toBe("prior\n" + q.doc);
  } finally { q.destroy(); }
});

it("skips a leading newline and keeps the exact receipt through a hidden whole-block replacement", () => {
  const q = setup();
  try {
    const id = "slash:id";
    q.applied.record({ ...q.applied.get(id)!, ranges: [{ from: 5, to: 15 }] });
    vi.advanceTimersByTime(60);
    expect(q.mark().textContent).toBe("untouched");
    q.applied.setHidden(id, true);
    vi.advanceTimersByTime(60);
    expect(q.mark()).toBeNull();
    q.view.dispatch({ changes: { from: 5, to: 15, insert: "\nnew" } });
    expect(q.applied.get(id)?.ranges).toEqual([{ from: 5, to: 9 }]);
    q.applied.setHidden(id, false);
    vi.advanceTimersByTime(60);
    expect(q.mark().textContent).toBe("new");
    q.enter();
    vi.advanceTimersByTime(250);
    expect(q.bar()?.textContent).toBe("Pi查看过程撤销继续调整");
  } finally { q.destroy(); }
});

it("focuses the requested controls and returns to the editor without collapsing its selection", () => {
  const q = setup();
  try {
    q.view.dispatch({ selection: { anchor: 1, head: 4 } });
    revealSlash(q.view, "slash:id", 1, true);
    vi.advanceTimersByTime(120);
    expect(document.activeElement).toBe(q.bar()!.querySelector("button"));
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(q.bar()).toBeNull();
    expect(document.activeElement).toBe(q.view.contentDOM);
    expect(q.view.state.selection.main).toMatchObject({ from: 1, to: 4 });
  } finally { q.destroy(); }
});

it("keeps exact comments mapped during typing without dispatching a second decoration transaction", () => {
  const q = setup();
  try {
    q.applied.record({ id: "comment:1", notePath: "n.md", author: "Codex", agent: "codex",
      source: "comment", actions: q.actions, ranges: [{ from: 6, to: 15 }] });
    vi.advanceTimersByTime(1600);
    const dispatch = vi.spyOn(q.view, "dispatch");
    q.view.dispatch({ changes: { from: 2, insert: "abc" } });
    vi.advanceTimersByTime(100);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(q.view.contentDOM.querySelector(".miao-applied-mark")?.textContent).toBe("untouched");
    expect(q.mark().textContent).toBe("fiabcrst");
    q.view.dispatch({ changes: { from: 9, to: 18, insert: "mine" } });
    vi.advanceTimersByTime(100);
    expect(q.view.contentDOM.querySelector(".miao-applied-mark")).toBeNull();
  } finally { q.destroy(); }
});

it("opens from a pen and measures text only within a candidate strip", () => {
  const q = setup();
  try {
    q.ink.mockClear();
    q.mark().dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "pen" }));
    vi.advanceTimersByTime(150);
    expect(q.bar()).toBeTruthy();
    expect(q.ink).not.toHaveBeenCalled();
  } finally { q.destroy(); }
});

it("survives synthetic mouse/caret events after touch and cycles exact comment hunks", () => {
  const q = setup();
  try {
    q.applied.remove("slash:id");
    q.applied.record({ id: "comment:1", notePath: "n.md", author: "Codex", agent: "codex",
      source: "comment", actions: q.actions, ranges: [{ from: 1, to: 4 }, { from: 17, to: 20 }] });
    vi.advanceTimersByTime(1600);
    const mark = q.view.contentDOM.querySelector<HTMLElement>(".miao-applied-mark")!;
    mark.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
    mark.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    q.view.dispatch({ selection: { anchor: 2 } });
    vi.advanceTimersByTime(150);
    expect(q.bar()?.textContent).toBe("Codex1/2 处查看评论撤销本轮继续调整");
    q.bar()!.querySelector("button")!.click();
    vi.advanceTimersByTime(130);
    expect(q.bar()?.textContent).toContain("2/2 处");
    expect(Array.from(q.view.contentDOM.querySelectorAll(".miao-applied-mark"), el => el.textContent)).toEqual(["irs", "ast"]);
  } finally { q.destroy(); }
});

it("renders English edit controls and preserves the undo action", () => {
  const q = setup();
  try {
    setLanguage("en");
    vi.advanceTimersByTime(1600);
    q.enter();
    vi.advanceTimersByTime(250);
    const bar = q.bar()!;
    expect(bar.getAttribute("aria-label")).toBe("Pi’s edits");
    const buttons = Array.from(bar.querySelectorAll("button"));
    expect(buttons.map(button => button.textContent)).toEqual(["1/2", "Show steps", "Undo this turn", "Keep editing"]);
    buttons[2]!.click();
    expect(q.actions.undo).toHaveBeenCalledOnce();
  } finally { setLanguage("zh"); q.destroy(); }
});
