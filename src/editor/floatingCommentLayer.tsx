import { render, type JSX } from "preact";
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { makeAnchor, resolveAnchor } from "../core/anchorEngine";
import type { CommentThread, Range } from "../core/types";
import { CommentCard, DraftCard, type CommentUI } from "../ui/comments";
import { Icon } from "../ui/shared";
import { layoutCards } from "./layout";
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
export type EditorBridge = {
  ui: () => CommentUI;
  path: (view: EditorView) => string | undefined;
  wideThreshold: () => number;
  showSidebar: () => void;
  avoidChat: () => void;
};
export function commentEditorExtension(bridge: EditorBridge): Extension {
  return [marks, ViewPlugin.define(view => new FloatingCommentLayer(view, bridge))];
}
type Visible = { id: string; anchor: number; selected: boolean; thread?: CommentThread };
class FloatingCommentLayer {
  private readonly el: HTMLDivElement;
  private readonly win: Window;
  private readonly observer: ResizeObserver;
  private readonly off: () => void;
  private frame?: number;
  private selecting = false;
  private dismissedSelection?: string;
  private lastMarks = "";
  private destroyed = false;
  private wide = false;
  private source?: string;
  private cachedThreads?: CommentThread[];
  private cachedAnchors = new Map<string, { anchor: CommentThread["anchor"]; range?: Range }>();
  constructor(private readonly view: EditorView, private readonly bridge: EditorBridge) {
    this.win = view.dom.ownerDocument.defaultView ?? window;
    this.el = view.dom.ownerDocument.createElement("div");
    this.el.className = "miao-editor-layer";
    view.dom.append(this.el);
    this.off = bridge.ui().comments.subscribe(this.schedule);
    this.observer = new ResizeObserver(this.schedule);
    this.observer.observe(view.dom);
    view.scrollDOM.addEventListener("scroll", this.schedule, { passive: true });
    view.contentDOM.addEventListener("mousedown", this.mouseDown);
    this.win.addEventListener("mouseup", this.mouseUp);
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
    if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
    this.observer.disconnect();
    this.off();
    this.view.scrollDOM.removeEventListener("scroll", this.schedule);
    this.view.contentDOM.removeEventListener("mousedown", this.mouseDown);
    this.win.removeEventListener("mouseup", this.mouseUp);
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
  private escapeSelection = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !this.active()) return;
    const { from, to } = this.view.state.selection.main;
    const selection = from + ":" + to;
    if (from < to && this.dismissedSelection !== selection && this.el.querySelector(".miao-selection-toolbar")) {
      this.dismissedSelection = selection;
      this.schedule();
      return;
    }
    const { comments } = this.bridge.ui();
    if (comments.selected) comments.select(undefined, { preserveDraft: true });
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
  private select = (id: string) => {
    this.bridge.ui().comments.select(id);
    if (this.wide) this.bridge.avoidChat();
    else this.bridge.showSidebar();
  };
  private begin = (range: Range) => {
    const anchor = makeAnchor(this.view.state.doc.toString(), range);
    if (anchor) this.bridge.ui().comments.startDraft(anchor);
    this.dismissedSelection = range.from + ":" + range.to;
    if (this.view.dom.clientWidth >= this.bridge.wideThreshold()) this.bridge.avoidChat();
    else this.bridge.showSidebar();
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
    const bounds = view.dom.getBoundingClientRect();
    const scroller = view.scrollDOM.getBoundingClientRect();
    const text = active ? view.state.doc.toString() : "";
    const threads = active ? comments.threads : [];
    const draft = active ? comments.draft : undefined;
    const wide = active && !!(threads.length || draft) && bounds.width >= this.bridge.wideThreshold();
    this.wide = wide;
    view.dom.classList.toggle("miao-editor-wide", wide);
    if (text !== this.source || this.cachedThreads !== threads) {
      this.source = text;
      this.cachedThreads = threads;
      this.cachedAnchors.clear();
    }
    const visible: Visible[] = [];
    const decorations: DisplayAnchor[] = [];
    const min = Math.max(4, scroller.top - bounds.top + 4);
    const max = Math.min(bounds.height - 4, scroller.bottom - bounds.top - 4);
    const add = (range: Range | undefined, id: string, mode: DisplayAnchor["mode"], thread?: CommentThread) => {
      if (!range) return;
      decorations.push({ ...range, id, mode });
      const line = view.state.doc.lineAt(range.from);
      if (!view.visibleRanges.some(span => line.to >= span.from && line.from <= span.to)) return;
      const coords = view.coordsAtPos(range.from);
      if (!coords || coords.bottom < scroller.top || coords.top >= scroller.bottom) return;
      visible.push({ id, thread, selected: mode !== "open", anchor: coords.top - bounds.top });
    };
    for (const thread of threads) {
      let cached = this.cachedAnchors.get(thread.id);
      if (!cached || cached.anchor !== thread.anchor) {
        cached = { anchor: thread.anchor, range: resolveAnchor(thread.anchor, text).range };
        this.cachedAnchors.set(thread.id, cached);
      }
      add(cached.range, thread.id, thread.id === comments.selected ? "selected" : "open", thread);
    }
    if (draft) add(resolveAnchor(draft.anchor, text).range, "draft", "draft");
    const serialized = JSON.stringify(decorations);
    if (serialized !== this.lastMarks) {
      this.lastMarks = serialized;
      view.dispatch({ effects: updateAnchors.of(decorations) });
    }
    let toolbar: ToolbarPosition | undefined;
    const sel = view.state.selection.main;
    const selKey = sel.from + ":" + sel.to;
    if (active && view.hasFocus && !draft && !this.selecting && sel.from < sel.to && this.dismissedSelection !== selKey) {
      const rect = view.coordsAtPos(sel.from);
      if (rect && rect.bottom > scroller.top && rect.top < scroller.bottom) {
        const above = rect.top - bounds.top - 34;
        const end = view.coordsAtPos(sel.to) ?? rect;
        const below = end.bottom - bounds.top + 4;
        const top = above >= min ? above : below + 28 <= max ? below : min;
        toolbar = { range: { from: sel.from, to: sel.to }, top,
          left: Math.max(6, Math.min(bounds.width - 80, rect.left - bounds.left)) };
      }
    }
    const nodes: JSX.Element[] = [];
    if (wide) {
      const heightLimit = Math.max(0, Math.min(420, max - min));
      const recorded = new Map([...this.el.querySelectorAll<HTMLElement>("[data-miao-placement]")].map(el => [el.dataset.miaoPlacement, el.offsetHeight]));
      const positions = layoutCards(visible.map(item => ({ ...item, height: Math.min(heightLimit, recorded.get(item.id) || 104) })), min, max);
      const map = new Map(positions.map(pos => [pos.id, pos.top]));
      // Keep deferred cards mounted offscreen long enough to measure their true heights.
      for (const item of visible) {
        const top = map.get(item.id);
        nodes.push(<div class="miao-floating-comment" data-miao-placement={item.id} key={item.id} aria-hidden={top == null}
          inert={top == null} style={{ top: top ?? -500, maxHeight: heightLimit, visibility: top == null ? "hidden" : "visible" }}>
          {item.thread ? <CommentCard ui={ui} thread={item.thread} source={text} compact onActivate={this.bridge.avoidChat} /> : <DraftCard ui={ui} />}
        </div>);
      }
    } else {
      const positions = layoutCards(visible.filter(item => item.thread).map(item => ({ ...item, height: 23 })), min, max, 3);
      for (const pos of positions) nodes.push(<button type="button" key={pos.id} class={"miao-line-badge" + (pos.selected ? " is-selected" : "")}
        style={{ top: pos.top }} onClick={() => this.select(pos.id)} title="展开评论" aria-label="展开评论" aria-pressed={pos.selected}><Icon name="chat" size={13} /></button>);
    }
    if (toolbar) nodes.push(<SelectionToolbar key="toolbar" placement={toolbar} onSelect={this.begin} />);
    render(nodes, this.el);
    const measured = new Set<Element>([view.dom, ...this.el.querySelectorAll("[data-miao-placement]")]);
    for (const item of this.observed) if (!measured.has(item)) this.observer.unobserve(item);
    for (const item of measured) if (!this.observed.has(item)) this.observer.observe(item);
    this.observed = measured;
  }
  private observed = new Set<Element>();
}
