import { render } from "preact";
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { makeAnchor, resolveAnchor } from "../core/anchorEngine";
import type { CommentThread, Range, TextAnchor } from "../core/types";
import { commentRail, commentScrollBehavior, orderVisibleComments, type CommentBridge, type VisibleComment } from "./commentRail";
import { documentCommentOrder, type CommentAnchorBox } from "./layout";
import { SelectionToolbar, type ToolbarPosition } from "./selection";
type DisplayAnchor = Range & { id: string; mode: "draft" | "open" | "selected" };
const updateAnchors = StateEffect.define<DisplayAnchor[]>();
const marks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    value = value.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(updateAnchors)) {
      value = Decoration.set(effect.value.map(anchor =>
        Decoration.mark({ class: "miao-anchor-" + anchor.mode, attributes: { "data-miao-thread": anchor.id } }).range(anchor.from, anchor.to)), true);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field)
});
export type EditorBridge = CommentBridge & {
  path: (view: EditorView) => string | undefined;
};
export function commentEditorExtension(bridge: EditorBridge): Extension {
  return [marks, ViewPlugin.define(view => new FloatingCommentLayer(view, bridge))];
}
const layers = new WeakMap<HTMLElement, FloatingCommentLayer>();
export function revealEditorComment(editor: HTMLElement, id: string): void { layers.get(editor)?.jump(id); }
const titleModes = ["draft", "selected", "open"] as const;
function nativeRange(win: Window, container?: HTMLElement): globalThis.Range | undefined {
  const selection = win.getSelection();
  if (!container || !selection || selection.isCollapsed || !selection.rangeCount ||
    !container.contains(selection.anchorNode) || !container.contains(selection.focusNode)) return;
  return selection.getRangeAt(0);
}
class FloatingCommentLayer {
  private readonly el: HTMLDivElement;
  private readonly win: Window;
  private readonly observer: ResizeObserver;
  private readonly titleObserver: MutationObserver;
  private readonly off: () => void;
  private frame?: number;
  private selecting = false;
  private dismissedSelection?: string;
  private dismissedTitle?: string;
  private title?: HTMLElement;
  private lastMarks = "";
  private destroyed = false;
  private wide?: boolean;
  private source?: string;
  private cachedThreads?: CommentThread[];
  private cachedAnchors = new Map<string, { anchor: CommentThread["anchor"]; range?: Range }>();
  constructor(private readonly view: EditorView, private readonly bridge: EditorBridge) {
    this.win = view.dom.ownerDocument.defaultView ?? window;
    this.el = view.dom.ownerDocument.createElement("div");
    this.el.className = "miao-editor-layer";
    view.dom.append(this.el);
    layers.set(view.dom, this);
    this.off = bridge.ui().comments.subscribe(this.schedule);
    this.observer = new ResizeObserver(this.schedule);
    this.observer.observe(view.dom);
    this.titleObserver = new MutationObserver(records => {
      if (this.findTitle() !== this.title || (this.title && records.some(record => this.title!.contains(record.target)))) this.schedule();
    });
    this.titleObserver.observe(view.dom.closest(".markdown-source-view") ?? view.scrollDOM, {
      childList: true, subtree: true, characterData: true
    });
    view.scrollDOM.addEventListener("scroll", this.schedule, { passive: true });
    view.contentDOM.addEventListener("mousedown", this.mouseDown);
    this.win.addEventListener("mouseup", this.mouseUp);
    view.dom.ownerDocument.addEventListener("selectionchange", this.selectionChange);
    view.dom.addEventListener("click", this.clickMark);
    view.dom.addEventListener("keydown", this.escapeSelection);
    this.schedule();
  }
  update(update: ViewUpdate): void {
    if (update.docChanged) this.dismissedSelection = undefined;
    else if (update.selectionSet) {
      const { from, to } = update.state.selection.main;
      if (this.dismissedSelection !== from + ":" + to) this.dismissedSelection = undefined;
    }
    if (update.docChanged || update.viewportChanged || update.geometryChanged || update.selectionSet || update.focusChanged) this.schedule();
  }
  destroy(): void {
    this.destroyed = true;
    layers.delete(this.view.dom);
    if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
    this.observer.disconnect();
    this.titleObserver.disconnect();
    this.bindTitle(undefined);
    this.off();
    this.view.scrollDOM.removeEventListener("scroll", this.schedule);
    this.view.contentDOM.removeEventListener("mousedown", this.mouseDown);
    this.win.removeEventListener("mouseup", this.mouseUp);
    this.view.dom.ownerDocument.removeEventListener("selectionchange", this.selectionChange);
    this.view.dom.removeEventListener("click", this.clickMark);
    this.view.dom.removeEventListener("keydown", this.escapeSelection);
    this.view.dom.classList.remove("miao-editor-wide");
    render(null, this.el);
    this.el.remove();
  }
  private active(): boolean {
    const path = this.bridge.path(this.view);
    return !!path && path === this.bridge.ui().comments.path;
  }
  private findTitle(): HTMLElement | undefined {
    const title = this.view.scrollDOM.querySelector<HTMLElement>(".inline-title") ??
      this.view.dom.closest(".markdown-source-view")?.querySelector<HTMLElement>(".inline-title");
    const owner = title?.closest(".cm-editor");
    return title && (!owner || owner === this.view.dom) && !this.view.contentDOM.contains(title) ? title : undefined;
  }
  private titleMode(mode?: DisplayAnchor["mode"]): void {
    for (const state of titleModes) this.title?.classList.toggle("miao-title-anchor-" + state, mode === state);
  }
  private bindTitle(title?: HTMLElement): void {
    if (this.title === title) return;
    if (this.title) {
      this.titleMode();
      this.title.removeEventListener("mousedown", this.mouseDown);
      this.title.removeEventListener("mouseup", this.mouseUp);
      this.title.removeEventListener("click", this.clickTitle);
      this.title.removeEventListener("input", this.schedule);
      this.title.removeEventListener("keydown", this.escapeSelection);
    }
    this.title = title;
    this.dismissedTitle = undefined;
    if (!title) return;
    title.addEventListener("mousedown", this.mouseDown);
    title.addEventListener("mouseup", this.mouseUp);
    title.addEventListener("click", this.clickTitle);
    title.addEventListener("input", this.schedule);
    if (!this.view.dom.contains(title)) title.addEventListener("keydown", this.escapeSelection);
  }
  private titleSelection() {
    const title = this.title, range = nativeRange(this.win, title);
    if (!title || !range) return;
    const head = range.cloneRange();
    head.selectNodeContents(title);
    head.setEnd(range.startContainer, range.startOffset);
    const from = head.toString().length, quote = range.toString(), to = from + quote.length;
    const text = title.textContent ?? "";
    if (!quote || text.slice(from, to) !== quote) return;
    return { range, text, from, to, key: JSON.stringify([text, from, to]) };
  }
  private selectionChange = () => {
    if (this.dismissedTitle && this.titleSelection()?.key !== this.dismissedTitle) this.dismissedTitle = undefined;
    if (this.active()) this.schedule();
  };
  private escapeSelection = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !this.active()) return;
    const title = this.titleSelection();
    if (title && this.dismissedTitle !== title.key && this.el.querySelector(".miao-selection-toolbar")) {
      this.dismissedTitle = title.key;
      event.preventDefault();
      this.schedule();
      return;
    }
    const { from, to } = this.view.state.selection.main;
    const selection = from + ":" + to;
    if (from < to && this.dismissedSelection !== selection && this.el.querySelector(".miao-selection-toolbar")) {
      this.dismissedSelection = selection;
      event.preventDefault();
      this.schedule();
      return;
    }
    const { comments } = this.bridge.ui();
    if (comments.draft || comments.selected) {
      event.preventDefault();
      comments.select(undefined);
    }
  };
  private mouseDown = (event: MouseEvent) => {
    if (event.button !== 0 || !this.active()) return;
    this.selecting = true;
    this.schedule();
  };
  private mouseUp = (event: MouseEvent) => {
    if (event.button !== 0 || !this.selecting) return;
    this.selecting = false;
    this.schedule();
  };
  private clickMark = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    if (event.button !== 0 || !target || !this.view.contentDOM.contains(target) ||
      !this.active() || !this.view.state.selection.main.empty) return;
    const mark = target.closest?.<HTMLElement>("[data-miao-thread]");
    if (mark && this.view.contentDOM.contains(mark)) {
      const id = mark.dataset.miaoThread;
      if (id && id !== "draft") this.select(id);
      return;
    }
    const { comments } = this.bridge.ui();
    if (comments.selected) comments.select(undefined, { preserveDraft: true });
  };
  private clickTitle = (event: MouseEvent) => {
    if (event.button !== 0 || !this.active() || this.win.getSelection()?.isCollapsed === false) return;
    const { comments } = this.bridge.ui();
    const threads = comments.threads.filter(thread => thread.resolvedAt == null && thread.anchor.target === "title");
    const thread = threads.find(thread => thread.id === comments.selected) ?? threads[0];
    if (thread) this.select(thread.id);
  };
  private select = (id: string) => {
    this.bridge.ui().comments.selectInRail(id);
    this.bridge.avoidChat();
  };
  jump = (id: string) => {
    const { comments } = this.bridge.ui(), { view } = this;
    const thread = comments.threads.find(item => item.id === id && item.resolvedAt == null);
    if (!thread || !this.active()) return;
    this.select(id);
    const behavior = commentScrollBehavior(this.win);
    if (thread.anchor.target === "title") {
      this.findTitle()?.scrollIntoView({ block: "center", behavior });
      return;
    }
    const { doc } = view.state;
    const range = resolveAnchor(thread.anchor, doc.toString()).range;
    if (!range) return;
    const rendered = view.coordsAtPos(range.from) != null;
    const current = () => !this.destroyed && this.active() && comments.selected === id && view.state.doc === doc;
    const measure = (remaining: number) => {
      if (!current()) return;
      view.requestMeasure({
        read: () => {
          if (!current()) return;
          const coords = view.coordsAtPos(range.from);
          if (!coords) return;
          const scroller = view.scrollDOM;
          const center = (coords.top + coords.bottom) / 2;
          return scroller.scrollTop + center - scroller.getBoundingClientRect().top - scroller.clientHeight / 2;
        },
        write: top => {
          if (!current()) return;
          if (top != null) {
            view.scrollDOM.scrollTo({ top, behavior: rendered ? behavior : "instant" });
            this.schedule();
          } else if (remaining > 1) this.win.requestAnimationFrame(() => measure(remaining - 1));
        }
      });
    };
    if (rendered) measure(1);
    else {
      // Let CM6 mount and scroll to the target before correcting its measured position.
      view.dispatch({ effects: EditorView.scrollIntoView(range.from, { y: "center" }) });
      this.win.requestAnimationFrame(() => measure(3));
    }
  };
  private begin = (anchor: TextAnchor, key: string) => {
    if (!this.active()) return;
    if (anchor.target === "title") this.dismissedTitle = key;
    else this.dismissedSelection = key;
    this.bridge.ui().comments.startDraft(anchor);
    this.bridge.avoidChat();
    this.schedule();
  };
  private schedule = () => {
    if (!this.destroyed && this.frame == null) this.frame = this.win.requestAnimationFrame(() => {
      this.frame = undefined;
      if (!this.destroyed) this.draw();
    });
  };
  private draw(): void {
    const view = this.view, ui = this.bridge.ui(), comments = ui.comments;
    const active = this.active();
    this.bindTitle(this.findTitle());
    const bounds = view.dom.getBoundingClientRect();
    const scroller = view.scrollDOM.getBoundingClientRect();
    const text = active ? view.state.doc.toString() : "";
    const allThreads = active ? comments.threads : undefined;
    const threads = allThreads?.filter(thread => thread.resolvedAt == null) ?? [];
    const draft = active ? comments.draft : undefined;
    const titles = threads.filter(thread => thread.anchor.target === "title");
    const titleDraft = draft?.anchor.target === "title";
    this.titleMode(titleDraft ? "draft" : titles.some(thread => thread.id === comments.selected) ? "selected" : titles.length ? "open" : undefined);
    const wide = view.dom.clientWidth >= this.bridge.wideThreshold();
    const expanded = active && comments.railExpanded(wide);
    view.dom.classList.toggle("miao-editor-wide", wide && expanded);
    if (wide !== this.wide) { this.wide = wide; this.bridge.onWidthChange?.(); }
    if (text !== this.source || this.cachedThreads !== allThreads) {
      this.source = text;
      this.cachedThreads = allThreads;
      this.cachedAnchors.clear();
    }
    const visible: VisibleComment[] = [];
    const anchors: CommentAnchorBox[] = [];
    const order: { id: string; offset: number; title?: boolean }[] = [];
    const decorations: DisplayAnchor[] = [];
    const titleRect = (titles.length || titleDraft) ? this.title?.getBoundingClientRect() : undefined;
    const titleViewport = this.title && view.scrollDOM.contains(this.title) ? scroller : bounds;
    const titleVisible = titleRect && titleRect.height > 0 && titleRect.bottom > titleViewport.top && titleRect.top < titleViewport.bottom;
    const min = Math.max(4, Math.min(scroller.top, titleVisible ? titleRect.top : scroller.top) - bounds.top + 4);
    const reserve = this.bridge.bottomReserve(bounds);
    const max = Math.min(bounds.height - 4 - reserve, scroller.bottom - bounds.top - 4);
    const add = (range: Range | undefined, id: string, mode: DisplayAnchor["mode"], thread?: CommentThread) => {
      const selected = mode !== "open";
      if (!range) { visible.push({ id, thread, selected, anchor: min, unanchored: true }); return; }
      decorations.push({ ...range, id, mode });
      let coords = view.coordsAtPos(range.from);
      if (!coords) {
        const line = view.lineBlockAt(range.from);
        coords = { top: view.documentTop + line.top, bottom: view.documentTop + line.bottom, left: 0, right: 0 };
      }
      if (thread) anchors.push({ id, top: coords.top, bottom: coords.bottom });
      if (coords.bottom > scroller.top && coords.top < scroller.bottom) {
        visible.push({ id, thread, selected, anchor: coords.top - bounds.top });
      }
    };
    const addTitle = (id: string, selected: boolean, thread?: CommentThread) => {
      if (titleRect?.height && thread) anchors.push({ id, top: titleRect.top, bottom: titleRect.bottom });
      if (titleVisible) visible.push({ id, thread, selected, anchor: titleRect.top - bounds.top });
      else if (!titleRect?.height) visible.push({ id, thread, selected, anchor: min, unanchored: true });
    };
    for (const thread of threads) {
      if (thread.anchor.target === "title") {
        order.push({ id: thread.id, offset: thread.anchor.offsetHint, title: true });
        addTitle(thread.id, thread.id === comments.selected, thread);
        continue;
      }
      let cached = this.cachedAnchors.get(thread.id);
      if (!cached || cached.anchor !== thread.anchor) {
        cached = { anchor: thread.anchor, range: resolveAnchor(thread.anchor, text).range };
        this.cachedAnchors.set(thread.id, cached);
      }
      order.push({ id: thread.id, offset: cached.range?.from ?? thread.anchor.offsetHint });
      add(cached.range, thread.id, thread.id === comments.selected ? "selected" : "open", thread);
    }
    if (draft) {
      const range = titleDraft ? undefined : resolveAnchor(draft.anchor, text).range;
      order.push({ id: "draft", offset: range?.from ?? draft.anchor.offsetHint, title: titleDraft });
      if (titleDraft) addTitle("draft", true);
      else add(range, "draft", "draft");
    }
    const serialized = JSON.stringify(decorations);
    if (serialized !== this.lastMarks) {
      this.lastMarks = serialized;
      view.dispatch({ effects: updateAnchors.of(decorations) });
    }
    let toolbar: (ToolbarPosition & { anchor: TextAnchor; key: string }) | undefined;
    const sel = view.state.selection.main;
    const selKey = sel.from + ":" + sel.to;
    if (active && !draft && !this.selecting) {
      const title = this.titleSelection();
      let key: string | undefined, anchor: TextAnchor | undefined;
      type PositionRect = Pick<DOMRect, "top" | "bottom" | "left">;
      let rect: PositionRect | null | undefined, end: PositionRect | null | undefined;
      if (title) {
        if (this.dismissedTitle !== title.key) {
          key = title.key;
          anchor = makeAnchor(title.text, title, "title");
          rect = title.range.getBoundingClientRect();
        }
      } else if (view.hasFocus && sel.from < sel.to && this.dismissedSelection !== selKey) {
        key = selKey;
        anchor = makeAnchor(text, sel);
        end = view.coordsAtPos(sel.to);
        rect = view.coordsAtPos(sel.from) ?? end ?? nativeRange(this.win, view.contentDOM)?.getBoundingClientRect();
      }
      const viewport = title ? titleViewport : scroller;
      if (key && anchor && rect && rect.bottom > viewport.top && rect.top < viewport.bottom) {
        const above = rect.top - bounds.top - 34;
        const below = (end ?? rect).bottom - bounds.top + 4;
        const top = above >= min ? above : below + 28 <= max ? below : min;
        toolbar = { anchor, key, top,
          left: Math.max(6, Math.min(bounds.width - 80, rect.left - bounds.left)) };
      }
    }
    const ordered = documentCommentOrder(order);
    const nodes = commentRail(this.el, this.bridge, text, {
      visible: orderVisibleComments(visible, ordered), order: ordered.filter(id => id !== "draft"),
      resolvedCount: (allThreads?.length ?? 0) - threads.length, anchors,
      viewport: scroller, wide, expanded, hasDraft: !!draft, min, max, select: this.select, jump: this.jump
    });
    if (toolbar) {
      const { anchor, key } = toolbar;
      nodes.push(<SelectionToolbar key="toolbar" placement={toolbar} onSelect={() => this.begin(anchor, key)} />);
    }
    render(nodes, this.el);
    const measured = new Set<Element>([view.dom, ...this.el.querySelectorAll("[data-miao-placement]")]);
    if (this.title) measured.add(this.title);
    for (const item of this.observed) if (!measured.has(item)) this.observer.unobserve(item);
    for (const item of measured) if (!this.observed.has(item)) this.observer.observe(item);
    this.observed = measured;
  }
  private observed = new Set<Element>();
}
