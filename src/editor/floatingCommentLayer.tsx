import { tr } from "../i18n";
import { render } from "preact";
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { makeAnchor, resolveAnchor } from "../core/anchorEngine";
import type { CommentThread, Range, TextAnchor } from "../core/types";
import { commentComposerInput, commentDraftFilled } from "../ui/shared";
import { commentLabel, commentRail, commentScrollBehavior, orderVisibleComments, type CommentBridge, type VisibleComment } from "./commentRail";
import { AUTHOR_RAIL_MIN_WIDTH, documentCommentOrder, type CommentAnchorBox } from "./layout";
import { commentRevealBox, commentRevealDelta, commentRevealMargin } from "./readingCommentLayer";
import { SelectionToolbar, type ToolbarPosition } from "./selection";
type DisplayAnchor = Range & { id: string; mode: "draft" | "open" | "selected" };
function sameDecorations(a: DisplayAnchor[], b: DisplayAnchor[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.id !== y.id || x.from !== y.from || x.to !== y.to || x.mode !== y.mode) return false;
  }
  return true;
}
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
// Obsidian reuses the file metadata in cell editors, but their offsets and text
// belong to a single cell. They must never update the note's shared anchors.
export function nestedEditor(view: Pick<EditorView, "dom">): boolean {
  return !!view.dom.parentElement?.closest(".cm-editor, .cm-table-widget, .internal-embed");
}

export function commentEditorExtension(bridge: EditorBridge): Extension {
  return [marks, ViewPlugin.define(view => nestedEditor(view) ? {} : new FloatingCommentLayer(view, bridge))];
}
const layers = new WeakMap<HTMLElement, FloatingCommentLayer>();
export function focusEditorDraft(editor: HTMLElement): void { layers.get(editor)?.focusDraft(); }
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
  private lastMarks: DisplayAnchor[] = [];
  private readonly cardHeights = new Map<string, number>();
  private destroyed = false;
  private wide?: boolean;
  private compactAuthors = false;
  private source?: string;
  private sourceDoc?: EditorView["state"]["doc"];
  private cachedThreads?: CommentThread[];
  private sourceDirty = true;
  private mappedDoc?: EditorView["state"]["doc"];
  private mappedPath?: string;
  private cachedAnchors = new Map<string, { anchor: CommentThread["anchor"]; range?: Range }>();
  constructor(private readonly view: EditorView, private readonly bridge: EditorBridge) {
    this.win = view.dom.ownerDocument.defaultView ?? window;
    this.el = view.dom.ownerDocument.createElement("div");
    this.el.className = "miao-editor-layer";
    view.dom.append(this.el);
    layers.set(view.dom, this);
    this.off = bridge.ui().comments.subscribe(() => {
      // Threads are mutated in place. Queues and pending writes also affect orphan detection.
      this.sourceDirty = true;
      this.schedule();
    });
    this.observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const card = entry.target as HTMLElement;
        const id = card.dataset.miaoPlacement;
        if (id && this.observed.has(card)) this.cardHeights.set(id, entry.borderBoxSize?.[0]?.blockSize ?? card.offsetHeight);
      }
      this.schedule();
    });
    this.observer.observe(view.dom);
    this.titleObserver = new MutationObserver(records => {
      if (this.findTitle() !== this.title || (this.title && records.some(record => this.title!.contains(record.target)))) this.schedule();
    });
    this.titleObserver.observe(view.dom.closest(".markdown-source-view") ?? view.scrollDOM, {
      childList: true, subtree: true, characterData: true
    });
    view.scrollDOM.addEventListener("scroll", this.scroll, { passive: true });
    view.contentDOM.addEventListener("mousedown", this.mouseDown);
    this.win.addEventListener("mouseup", this.mouseUp, true);
    this.win.addEventListener("blur", this.mouseUp);
    view.dom.ownerDocument.addEventListener("selectionchange", this.selectionChange);
    view.dom.addEventListener("click", this.clickMark);
    view.dom.addEventListener("keydown", this.escapeSelection);
    view.dom.addEventListener("mouseover", this.markHover);
    view.dom.ownerDocument.addEventListener("pointerdown", this.dismissOverlap, true);
    this.schedule();
  }
  update(update: ViewUpdate): void {
    if (update.docChanged) {
      this.dismissedSelection = undefined;
      if (this.active() && this.mappedPath === this.bridge.path(update.view) &&
          this.mappedDoc === update.startState.doc && this.cachedAnchors.size) {
        this.mappedDoc = update.state.doc;
        const comments = this.bridge.ui().comments;
        let changed = false;
        for (const thread of comments.threads) {
          const cached = this.cachedAnchors.get(thread.id);
          if (!cached?.range || cached.anchor !== thread.anchor || thread.resolvedAt != null) continue;
          const { from, to } = cached.range;
          if (to > update.startState.doc.length) continue;
          const start = update.changes.mapPos(from, 1), end = update.changes.mapPos(to, -1);
          // A deletion or wholesale replacement has no surviving text to bind to.
          if (start >= end) { cached.range = undefined; continue; }
          cached.range = { from: start, to: end };
          if (!update.view.hasFocus || !update.changes.touchesRange(from, to)) continue;
          const quote = update.state.doc.sliceString(start, end);
          if (!quote.trim() || quote === (thread.anchor.updatedQuote ?? thread.anchor.quote)) continue;
          const doc = update.state.doc;
          cached.anchor = thread.anchor = { ...thread.anchor, quote, offsetHint: start,
            prefix: doc.sliceString(Math.max(0, start - 64), start), suffix: doc.sliceString(end, end + 64),
            updatedQuote: undefined, status: "anchored" };
          changed = true;
        }
        if (changed) comments.anchorsChanged();
      }
    }
    else if (update.selectionSet) {
      const { from, to } = update.state.selection.main;
      if (this.dismissedSelection !== from + ":" + to) this.dismissedSelection = undefined;
    }
    if (update.docChanged || update.selectionSet || update.focusChanged) this.schedule();
    else if (update.viewportChanged || update.geometryChanged) this.scroll();
  }
  destroy(): void {
    this.destroyed = true;
    layers.delete(this.view.dom);
    if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
    if (this.reflowFrame != null) this.win.cancelAnimationFrame(this.reflowFrame);
    this.observer.disconnect();
    this.titleObserver.disconnect();
    this.bindTitle(undefined);
    this.off();
    this.view.scrollDOM.removeEventListener("scroll", this.scroll);
    this.view.contentDOM.removeEventListener("mousedown", this.mouseDown);
    this.win.removeEventListener("mouseup", this.mouseUp, true);
    this.win.removeEventListener("blur", this.mouseUp);
    this.view.dom.ownerDocument.removeEventListener("selectionchange", this.selectionChange);
    this.view.dom.removeEventListener("click", this.clickMark);
    this.view.dom.removeEventListener("keydown", this.escapeSelection);
    this.view.dom.removeEventListener("mouseover", this.markHover);
    this.view.dom.ownerDocument.removeEventListener("pointerdown", this.dismissOverlap, true);
    this.view.dom.classList.remove("miao-editor-expanded", "miao-compact-authors");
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
    if (!quote.trim() || text.slice(from, to) !== quote) return;
    return { range, text, from, to, key: JSON.stringify([text, from, to]) };
  }
  private selectionChange = () => {
    if (this.dismissedTitle && this.titleSelection()?.key !== this.dismissedTitle) this.dismissedTitle = undefined;
    if (this.active()) this.schedule();
  };
  private dismissOverlap = (event: PointerEvent) => {
    if (!this.overlap) return;
    if (event.target instanceof Node && this.el.querySelector(".miao-overlap-picker")?.contains(event.target)) return;
    this.overlap = undefined;
    this.schedule();
  };
  private escapeSelection = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || !this.active()) return;
    if (this.overlap) {
      event.preventDefault();
      this.overlap = undefined;
      this.schedule();
      return;
    }
    const title = this.titleSelection();
    if (title && this.dismissedTitle !== title.key && this.el.querySelector(".miao-selection-toolbar")) {
      this.dismissedTitle = title.key;
      event.preventDefault();
      this.bridge.ui().comments.cancelRebind();
      this.schedule();
      return;
    }
    const { from, to } = this.view.state.selection.main;
    const selection = from + ":" + to;
    if (from < to && this.dismissedSelection !== selection && this.el.querySelector(".miao-selection-toolbar")) {
      this.dismissedSelection = selection;
      event.preventDefault();
      this.bridge.ui().comments.cancelRebind();
      this.schedule();
      return;
    }
    const { comments } = this.bridge.ui();
    if (comments.selected || (comments.draft && this.el.querySelector("[data-miao-draft]"))) {
      if (commentDraftFilled(this.el)) return;
      event.preventDefault();
      if (comments.selected) comments.select(undefined);
      else comments.dismissDraft();
    }
  };
  private mouseDown = (event: MouseEvent) => {
    if (event.button !== 0 || !this.active()) return;
    this.selecting = true;
    this.schedule();
  };
  private mouseUp = () => {
    if (!this.selecting) return;
    this.selecting = false;
    this.schedule();
  };
  private clickMark = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    if (event.button !== 0 || !target || !this.view.contentDOM.contains(target) ||
      !this.active() || !this.view.state.selection.main.empty) return;
    const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos != null) {
      const ids = this.threadsAt(pos);
      if (ids.length > 1) {
        const bounds = this.view.dom.getBoundingClientRect();
        this.overlap = { ids, top: event.clientY - bounds.top, left: Math.max(8, event.clientX - bounds.left) };
        this.schedule();
        return;
      }
    }
    this.overlap = undefined;
    const mark = target.closest?.<HTMLElement>("[data-miao-thread]");
    if (mark && this.view.contentDOM.contains(mark)) {
      const id = mark.dataset.miaoThread;
      if (id && id !== "draft") this.select(id, true);
      return;
    }
    const { comments } = this.bridge.ui();
    if (comments.rebindArmed) return;
    if (comments.selected) comments.select(undefined);
    else if (comments.draft) comments.dismissDraft();
  };
  private threadsAt(pos: number): string[] {
    const set = this.view.state.field(marks, false);
    if (!set) return [];
    const ids: string[] = [];
    const doc = this.view.state.doc.length;
    const from = pos < doc ? pos : Math.max(0, pos - 1);
    const to = pos < doc ? pos + 1 : pos;
    if (from >= to) return [];
    set.between(from, to, (start, end, deco) => {
      const id = (deco as { spec?: { attributes?: Record<string, string> } }).spec?.attributes?.["data-miao-thread"];
      if (id && id !== "draft" && start <= pos && pos <= end) ids.push(id);
    });
    return [...new Set(ids)];
  }
  private paintHover = (id?: string) => {
    if (this.hovered === id) return;
    this.hovered = id;
    for (const el of this.view.dom.querySelectorAll(".miao-anchor-hover, .miao-title-anchor-hover")) {
      el.classList.remove("miao-anchor-hover", "miao-title-anchor-hover");
    }
    for (const el of this.el.querySelectorAll(".is-hovered")) el.classList.remove("is-hovered");
    if (!id) return;
    this.el.querySelector(`[data-miao-placement="${CSS.escape(id)}"]`)?.classList.add("is-hovered");
    for (const el of this.view.contentDOM.querySelectorAll(`[data-miao-thread="${CSS.escape(id)}"]`)) el.classList.add("miao-anchor-hover");
    const thread = this.bridge.ui().comments.threads.find(item => item.id === id);
    if (thread?.anchor.target === "title") this.title?.classList.add("miao-title-anchor-hover");
  };
  private markHover = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Node) || this.el.contains(target)) return;
    if (this.title?.contains(target)) {
      const { comments } = this.bridge.ui();
      const titles = comments.threads.filter(item => item.resolvedAt == null && item.anchor.target === "title");
      this.paintHover((titles.find(item => item.id === comments.selected) ?? titles[0])?.id);
      return;
    }
    const mark = target instanceof Element ? target.closest<HTMLElement>("[data-miao-thread]") : null;
    const id = mark && this.view.contentDOM.contains(mark) ? mark.dataset.miaoThread : undefined;
    this.paintHover(id && id !== "draft" ? id : undefined);
  };
  private clickTitle = (event: MouseEvent) => {
    if (event.button !== 0 || !this.active() || this.win.getSelection()?.isCollapsed === false) return;
    const { comments } = this.bridge.ui();
    const threads = comments.threads.filter(thread => thread.resolvedAt == null && thread.anchor.target === "title");
    if (threads.length > 1) {
      const bounds = this.el.getBoundingClientRect();
      this.overlap = { ids: threads.map(thread => thread.id), top: event.clientY - bounds.top, left: Math.max(8, event.clientX - bounds.left) };
      this.schedule();
      return;
    }
    const thread = threads[0];
    if (thread) this.select(thread.id, true);
  };
  // Activation only expands the comment. The note keeps its focus and scroll
  // position; a clicked card focuses its own composer.
  private select = (id: string, fromMark = false) => {
    const { comments } = this.bridge.ui();
    const expanding = fromMark && this.active() &&
      !comments.railExpanded(this.view.dom.clientWidth >= this.bridge.wideThreshold());
    this.clearReflowReveal();
    comments.selectInRail(id);
    this.bridge.avoidChat();
    if (this.destroyed) return;
    if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.draw();
    if (expanding && comments.selected === id) this.scheduleReflowReveal(id);
  };
  private scheduleReflowReveal(id: string): void {
    this.reflowReveal = id;
    this.reflowScroll = this.view.scrollDOM.scrollTop;
    if (this.reflowFrame != null) this.win.cancelAnimationFrame(this.reflowFrame);
    this.reflowFrame = this.win.requestAnimationFrame(() => {
      this.reflowFrame = undefined;
      this.revealReflow(2);
    });
  }
  private clearReflowReveal(): void {
    this.reflowReveal = undefined;
    if (this.reflowFrame != null) this.win.cancelAnimationFrame(this.reflowFrame);
    this.reflowFrame = undefined;
  }
  private revealReflow(remaining: number): void {
    const id = this.reflowReveal, { comments } = this.bridge.ui(), { view } = this;
    if (!id || this.destroyed || !this.active() || comments.selected !== id) {
      this.reflowReveal = undefined;
      return;
    }
    // A later scroll, jump, or selection change owns the viewport.
    if (Math.abs(view.scrollDOM.scrollTop - this.reflowScroll) >= 1) {
      this.reflowReveal = undefined;
      return;
    }
    const thread = comments.threads.find(item => item.id === id);
    if (!thread || thread.anchor.target === "document") {
      this.reflowReveal = undefined;
      return;
    }
    const scroller = view.scrollDOM;
    const viewport = () => {
      const { top, bottom } = scroller.getBoundingClientRect();
      return { top, bottom: scroller.clientHeight ? top + scroller.clientHeight : bottom };
    };
    const card = () => {
      const rect = this.el.querySelector(`[data-miao-placement="${CSS.escape(id)}"]`)?.getBoundingClientRect();
      return rect && rect.height > 0 ? rect : undefined;
    };
    if (thread.anchor.target === "title") {
      const title = this.findTitle();
      const rect = title && scroller.contains(title) ? title.getBoundingClientRect() : undefined;
      const box = card();
      if ((!rect?.height || !box) && remaining > 1) {
        this.reflowFrame = this.win.requestAnimationFrame(() => {
          this.reflowFrame = undefined;
          this.revealReflow(remaining - 1);
        });
        return;
      }
      this.reflowReveal = undefined;
      if (!rect?.height) return;
      const delta = commentRevealDelta(commentRevealBox(rect, box), viewport());
      if (delta == null) return;
      scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta), behavior: "instant" });
      this.schedule();
      return;
    }
    const range = resolveAnchor(thread.anchor, view.state.doc.toString()).range;
    if (!range) {
      this.reflowReveal = undefined;
      return;
    }
    view.requestMeasure({
      read: () => {
        if (this.reflowReveal !== id || comments.selected !== id) return;
        const coords = view.coordsAtPos(range.from);
        const box = card();
        if (!coords || (!box && remaining > 1)) return;
        const delta = commentRevealDelta(commentRevealBox(coords, box), viewport());
        return { top: delta == null ? undefined : Math.max(0, scroller.scrollTop + delta) };
      },
      write: measured => {
        if (this.reflowReveal !== id || comments.selected !== id) return;
        if (Math.abs(scroller.scrollTop - this.reflowScroll) >= 1) {
          this.reflowReveal = undefined;
          return;
        }
        if (!measured) {
          if (remaining > 1) this.reflowFrame = this.win.requestAnimationFrame(() => {
            this.reflowFrame = undefined;
            this.revealReflow(remaining - 1);
          });
          else this.reflowReveal = undefined;
          return;
        }
        // Reflow can land after the first measurement while the mark still looks visible.
        if (measured.top == null && remaining > 1) {
          this.reflowFrame = this.win.requestAnimationFrame(() => {
            this.reflowFrame = undefined;
            this.revealReflow(remaining - 1);
          });
          return;
        }
        this.reflowReveal = undefined;
        if (measured.top == null) return;
        scroller.scrollTo({ top: measured.top, behavior: "instant" });
        this.schedule();
      }
    });
  }
  jump = (id: string) => {
    this.clearReflowReveal();
    const { comments } = this.bridge.ui(), { view } = this;
    const thread = id === "draft" ? comments.draft : comments.threads.find(item => item.id === id);
    if (!thread || !this.active()) return;
    if (id === "draft") {
      comments.select(undefined);
      comments.nudgeRailReveal();
    } else if (comments.threads.find(item => item.id === id)?.resolvedAt == null) this.select(id);
    const behavior = commentScrollBehavior(this.win);
    // Whole-note comments stay pinned in the rail at any scroll position.
    if (thread.anchor.target === "document") return;
    const scroller = view.scrollDOM;
    const revealTop = (box: { top: number; bottom: number }) => {
      const { top, bottom } = scroller.getBoundingClientRect();
      const delta = commentRevealDelta(box, { top, bottom: scroller.clientHeight ? top + scroller.clientHeight : bottom });
      return delta == null ? undefined : Math.max(0, scroller.scrollTop + delta);
    };
    if (thread.anchor.target === "title") {
      const title = this.findTitle();
      const rect = title && scroller.contains(title) ? title.getBoundingClientRect() : undefined;
      const top = rect?.height ? revealTop(rect) : undefined;
      if (top != null) scroller.scrollTo({ top, behavior });
      return;
    }
    const { doc } = view.state;
    const range = resolveAnchor(thread.anchor, doc.toString()).range;
    if (!range) return;
    const rendered = view.coordsAtPos(range.from) != null;
    const current = () => !this.destroyed && this.active() && (id === "draft" ? comments.draft === thread && !comments.selected : comments.selected === id) && view.state.doc === doc;
    const measure = (remaining: number) => {
      if (!current()) return;
      view.requestMeasure({
        read: () => {
          if (!current()) return;
          const coords = view.coordsAtPos(range.from);
          if (coords) return { top: revealTop(coords) };
        },
        write: measured => {
          if (!current()) return;
          if (measured) {
            if (measured.top == null) return;
            scroller.scrollTo({ top: measured.top, behavior: rendered ? behavior : "instant" });
            this.schedule();
          } else if (remaining > 1) this.win.requestAnimationFrame(() => measure(remaining - 1));
        }
      });
    };
    if (!rendered) {
      // Let CM6 mount and scroll to the target before correcting its measured position.
      view.dispatch({ effects: EditorView.scrollIntoView(range.from, { y: "nearest", yMargin: commentRevealMargin }) });
    }
    // Opening the rail changes line wrapping before the next measurement.
    this.win.requestAnimationFrame(() => measure(3));
  };
  private applyAnchor = (anchor: TextAnchor, key: string) => {
    const ui = this.bridge.ui();
    const rebind = ui.comments.rebindArmed;
    if (anchor.target === "title") this.dismissedTitle = key;
    else this.dismissedSelection = key;
    if (rebind) {
      void ui.comments.rebind(rebind, anchor).catch(ui.actions.report);
      this.schedule();
      return;
    }
    this.begin(anchor, key);
  };
  private begin = (anchor: TextAnchor, key: string) => {
    if (!this.active()) return;
    if (anchor.target === "title") this.dismissedTitle = key;
    else this.dismissedSelection = key;
    this.bridge.ui().comments.startDraft(anchor);
    this.bridge.avoidChat();
    this.focusDraft();
  };
  focusDraft(): void {
    // Commit during the click: the first keystroke can arrive before the next frame.
    if (this.destroyed) return;
    if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.draw();
    commentComposerInput(this.el)?.focus({ preventScroll: true });
    // An offscreen or disabled draft must never leave the selected note editable by accident.
    if (this.view.hasFocus) this.view.contentDOM.blur();
  }
  private scroll = () => {
    const comments = this.bridge.ui().comments;
    if (!this.el.hasChildNodes() && !this.cachedAnchors.size && !this.overlap &&
        this.view.state.selection.main.empty && !nativeRange(this.win, this.title) &&
        !this.view.dom.classList.contains("miao-editor-expanded") &&
        !comments.threads.length && !comments.draft && !comments.parkedDrafts.length) return;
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
    if (!this.title?.isConnected) this.bindTitle(this.findTitle());
    const bounds = view.dom.getBoundingClientRect();
    if (!bounds.height) return;
    const scroller = view.scrollDOM.getBoundingClientRect();
    const doc = active ? view.state.doc : undefined;
    const text = doc && this.sourceDoc === doc ? this.source! : doc?.toString() ?? "";
    const allThreads = active ? comments.threads : undefined;
    if (active && (this.sourceDirty || this.sourceDoc !== doc || this.cachedThreads !== allThreads)) {
      this.sourceDirty = false;
      if (this.sourceDoc !== doc && doc === this.mappedDoc && this.mappedPath === comments.path && allThreads === this.cachedThreads) {
        let moved = false;
        for (const thread of comments.threads) {
          const cached = this.cachedAnchors.get(thread.id);
          if (!cached?.range || cached.anchor !== thread.anchor) continue;
          const { range } = comments.resolveBody(thread.anchor, text, cached.range);
          // Only a verified mapping returns this exact range. Keep navigation
          // and the cloned anchor used by the next model turn on the same copy.
          if (range === cached.range && thread.anchor.offsetHint !== range.from) {
            thread.anchor.offsetHint = range.from;
            moved = true;
          }
        }
        if (moved) comments.anchorsChanged();
      }
      comments.updateSource(text);
    }
    this.sourceDoc = this.mappedDoc = doc;
    this.mappedPath = active ? comments.path : undefined;
    const threads = allThreads?.filter(thread => !comments.isHistorical(thread)) ?? [];
    const draft = active && !comments.selected ? comments.draft : undefined;
    const titles = threads.filter(thread => thread.anchor.target === "title");
    const titleDraft = draft?.anchor.target === "title";
    this.titleMode(titleDraft ? "draft" : titles.some(thread => thread.id === comments.selected) ? "selected" : titles.length ? "open" : undefined);
    const width = view.dom.clientWidth, wide = width >= this.bridge.wideThreshold();
    const expanded = active && comments.railExpanded(wide);
    view.dom.classList.toggle("miao-editor-expanded", expanded);
    const compact = expanded && width < AUTHOR_RAIL_MIN_WIDTH;
    if (compact !== this.compactAuthors) {
      this.compactAuthors = compact;
      view.dom.classList.toggle("miao-compact-authors", compact);
    }
    if (wide !== this.wide) { this.wide = wide; this.bridge.onWidthChange?.(); }
    if (text !== this.source || this.cachedThreads !== allThreads) {
      this.source = text;
      this.cachedThreads = allThreads;
      this.cachedAnchors.clear();
    }
    const visible: VisibleComment[] = [];
    const anchors: CommentAnchorBox[] = [];
    const order: { id: string; offset: number; title?: boolean; document?: boolean }[] = [];
    const decorations: DisplayAnchor[] = [];
    const titleRect = (titles.length || titleDraft) ? this.title?.getBoundingClientRect() : undefined;
    const titleViewport = this.title && view.scrollDOM.contains(this.title) ? scroller : bounds;
    const titleVisible = titleRect && titleRect.height > 0 && titleRect.bottom > titleViewport.top && titleRect.top < titleViewport.bottom;
    const min = Math.max(4, Math.min(scroller.top, titleVisible ? titleRect.top : scroller.top) - bounds.top + 4);
    const reserve = this.bridge.bottomReserve(bounds);
    const max = Math.min(bounds.height - 4 - reserve, scroller.bottom - bounds.top - 4);
    const { from: start, to: end } = view.viewport;
    let documentTop: number | undefined;
    const coordsInView = (pos: number) => pos >= start && pos <= end ? view.coordsAtPos(pos) : null;
    const add = (range: Range | undefined, id: string, mode: DisplayAnchor["mode"], thread?: CommentThread) => {
      const selected = mode !== "open";
      if (!range) { visible.push({ id, thread, selected, anchor: min, unanchored: true, detached: true }); return; }
      decorations.push({ ...range, id, mode });
      let coords = coordsInView(range.from);
      if (!coords) {
        const line = view.lineBlockAt(range.from);
        documentTop ??= view.documentTop;
        coords = { top: documentTop + line.top, bottom: documentTop + line.bottom, left: 0, right: 0 };
      }
      if (thread) anchors.push({ id, top: coords.top, bottom: coords.bottom });
      if (!thread && coords.bottom <= scroller.top && range.to > range.from) {
        const end = coordsInView(range.to);
        if (end && end.bottom > scroller.top && end.top < scroller.bottom) coords = end;
      }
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
      if (thread.anchor.target === "document") {
        order.push({ id: thread.id, offset: 0, document: true });
        visible.push({ id: thread.id, thread, selected: thread.id === comments.selected, anchor: min });
        anchors.push({ id: thread.id, top: scroller.top, bottom: scroller.top + 28 });
        continue;
      }
      if (thread.anchor.target === "title") {
        order.push({ id: thread.id, offset: thread.anchor.offsetHint, title: true });
        addTitle(thread.id, thread.id === comments.selected, thread);
        continue;
      }
      let cached = this.cachedAnchors.get(thread.id);
      if (!cached || cached.anchor !== thread.anchor) {
        cached = { anchor: thread.anchor, range: comments.resolveBody(thread.anchor, text).range };
        this.cachedAnchors.set(thread.id, cached);
      }
      order.push({ id: thread.id, offset: cached.range?.from ?? thread.anchor.offsetHint });
      add(cached.range, thread.id, thread.id === comments.selected ? "selected" : "open", thread);
    }
    if (draft) {
      if (draft.anchor.target === "document") {
        order.push({ id: "draft", offset: 0, document: true });
        visible.push({ id: "draft", selected: true, anchor: min });
      } else {
        const range = titleDraft ? undefined : resolveAnchor(draft.anchor, text).range;
        order.push({ id: "draft", offset: range?.from ?? draft.anchor.offsetHint, title: titleDraft });
        if (titleDraft) addTitle("draft", true);
        else add(range, "draft", "draft");
      }
    }
    if (!sameDecorations(decorations, this.lastMarks)) {
      this.lastMarks = decorations;
      view.dispatch({ effects: updateAnchors.of(decorations) });
    }
    let toolbar: (ToolbarPosition & { anchor: TextAnchor; key: string }) | undefined;
    const sel = view.state.selection.main;
    const selKey = sel.from + ":" + sel.to;
    if (active && !this.selecting) {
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
      } else if (view.hasFocus && sel.from < sel.to && text.slice(sel.from, sel.to).trim() && this.dismissedSelection !== selKey) {
        key = selKey;
        anchor = makeAnchor(text, sel);
        end = coordsInView(sel.to);
        rect = coordsInView(sel.from);
        if (!rect || rect.bottom <= scroller.top || rect.top >= scroller.bottom) {
          rect = end && end.bottom > scroller.top && end.top < scroller.bottom
            ? end : nativeRange(this.win, view.contentDOM)?.getBoundingClientRect();
        }
      }
      const viewport = title ? titleViewport : scroller;
      if (key && anchor && rect && rect.bottom > viewport.top && rect.top < viewport.bottom) {
        const above = rect.top - bounds.top - 38;
        const below = (end ?? rect).bottom - bounds.top + 4;
        const top = above >= min ? above : below + 28 <= max ? below : min;
        toolbar = { anchor, key, top,
          left: Math.max(6, Math.min(bounds.width - 154, rect.left - bounds.left)) };
      }
    }
    const ordered = documentCommentOrder(order);
    const nodes = commentRail(this.el, this.bridge, text, {
      cardHeights: this.cardHeights,
      visible: orderVisibleComments(visible, ordered), order: ordered.filter(id => id !== "draft"),
      resolvedCount: (allThreads?.length ?? 0) - threads.length, anchors,
      viewport: scroller, documentScrollTop: view.scrollDOM.scrollTop, expanded, hasDraft: active && !!comments.draft, min, max, select: this.select, jump: this.jump,
      onHover: this.paintHover,
      restoreDraft: active ? key => { comments.restoreParked(key); this.focusDraft(); } : undefined
    });
    if (toolbar) {
      const { anchor, key } = toolbar;
      nodes.push(<SelectionToolbar key="toolbar" placement={toolbar} rebind={!!comments.rebindArmed} onQuote={() => {
        if (anchor.target === "title") this.dismissedTitle = key;
        else this.dismissedSelection = key;
        this.bridge.ui().quoteChat(anchor.quote);
        this.schedule();
      }} onSelect={() => this.applyAnchor(anchor, key)} onWrite={comments.rebindArmed ? undefined : () => {
        if (anchor.target === "title") this.dismissedTitle = key;
        else this.dismissedSelection = key;
        this.bridge.writeAlong?.(this.view, anchor);
        this.schedule();
      }} />);
    }
    if (this.overlap) {
      const picking = this.overlap;
      const left = Math.max(8, Math.min(picking.left, (this.el.clientWidth || 240) - 228));
      const top = Math.max(8, Math.min(picking.top, (this.el.clientHeight || 240) - 160));
      nodes.push(<div class="miao-overlap-picker" key="overlap" style={{ top, left }} role="menu" aria-label={tr("此处有多条评论", "Multiple comments here")}
        onMouseDown={event => event.preventDefault()}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); this.overlap = undefined; this.schedule(); } }}>
        <strong>{tr("此处有多条评论", "Multiple comments here")}</strong>
        {picking.ids.map(id => {
          const item = comments.threads.find(thread => thread.id === id);
          const label = item ? commentLabel(item) : tr("评论", "Comment");
          return <button type="button" key={id} title={label} onClick={() => { this.overlap = undefined; this.select(id, true); }}>{label}</button>;
        })}
      </div>);
    }
    render(nodes, this.el);
    const hovered = this.hovered;
    this.hovered = undefined;
    this.paintHover(hovered);
    const measured = new Set<Element>([view.dom, ...this.el.querySelectorAll("[data-miao-placement]")]);
    if (this.title) measured.add(this.title);
    for (const item of this.observed) if (!measured.has(item)) {
      this.observer.unobserve(item);
      const id = (item as HTMLElement).dataset.miaoPlacement;
      if (id) this.cardHeights.delete(id);
    }
    for (const item of measured) if (!this.observed.has(item)) this.observer.observe(item);
    this.observed = measured;
  }
  private observed = new Set<Element>();
  private hovered?: string;
  private overlap?: { ids: string[]; top: number; left: number };
  private reflowReveal?: string;
  private reflowScroll = 0;
  private reflowFrame?: number;
}
