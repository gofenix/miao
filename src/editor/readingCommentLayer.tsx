import { tr } from "../i18n";
import { render } from "preact";
import type { MarkdownView } from "obsidian";
import { findPlainRange, makeAnchor, makeAnchorFromPlainSelection, projectMarkdown, projectPlainText } from "../core/anchorEngine";
import type { Range, TextAnchor } from "../core/types";
import { commentComposerInput, commentDraftFilled } from "../ui/shared";
import { commentLabel, commentRail, commentScrollBehavior, orderVisibleComments, type CommentBridge, type VisibleComment } from "./commentRail";
import { AUTHOR_RAIL_MIN_WIDTH, documentCommentOrder, type CommentAnchorBox } from "./layout";
import { SelectionToolbar } from "./selection";

type Mode = "open" | "selected" | "draft";
type ReadingTarget = { id: string; anchor: TextAnchor; mode: Mode };
const modes: Mode[] = ["open", "selected", "draft"];
const ignored = ".inline-title, .metadata-container, .frontmatter, .internal-embed, .collapse-indicator, .copy-code-button, .callout-title, .footnote-backref, button, input, script, style, svg, [hidden]";
const interactive = "a, button, input, .collapse-indicator, .callout-title, .copy-code-button";
const block = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|DD|DIV|DL|DT|FIGURE|H[1-6]|HR|LI|OL|P|PRE|SECTION|TABLE|TD|TH|TR|UL)$/;
const context = 64;

function lowerBound(array: readonly number[], value: number): number {
  let low = 0, high = array.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (array[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

function collectText(sizer: HTMLElement) {
  const parts: (Range & { node: Text })[] = [];
  const chunks: string[] = [];
  let length = 0;
  const append = (text: string) => { chunks.push(text); length += text.length; };
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node as Text;
      if (text.length) {
        const from = length;
        append(text.data);
        parts.push({ from, to: length, node: text });
      }
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      if (el.matches(ignored)) return;
      const separator = block.test(el.tagName);
      if (separator) append(" ");
      for (const child of el.childNodes) visit(child);
      if (separator) append(" ");
    }
  };
  visit(sizer);
  return { ...projectPlainText(chunks.join("")), parts };
}

function selectionOffsets(dom: ReturnType<typeof collectText>, range: globalThis.Range): Range | undefined {
  let start: number | undefined, end = 0;
  for (const { from, to, node } of dom.parts) {
    if (range.comparePoint(node, node.length) < 0) continue;
    if (range.comparePoint(node, 0) > 0) break;
    start ??= range.startContainer === node ? from + range.startOffset : from;
    end = range.endContainer === node ? from + range.endOffset : to;
  }
  if (start == null || start >= end) return;
  let from = lowerBound(dom.offsets, start), to = lowerBound(dom.offsets, end);
  while (from < to && dom.text[from] === " ") from++;
  while (to > from && dom.text[to - 1] === " ") to--;
  if (from < to) return { from, to };
}

type Box = { top: number; bottom: number };
export const commentRevealMargin = 24;
/** Smallest scroll distance that shows `box` inside `viewport`, or undefined when it is already visible. */
export function commentRevealDelta(box: Box, viewport: Box): number | undefined {
  const height = viewport.bottom - viewport.top;
  if (height <= 0) return;
  const size = Math.min(box.bottom - box.top, height), bottom = box.top + size;
  // Subpixel layout must not count as clipping.
  if (box.top >= viewport.top - 1 && bottom <= viewport.bottom + 1) return;
  const margin = Math.min(commentRevealMargin, (height - size) / 2);
  return box.top < viewport.top - 1 ? box.top - viewport.top - margin : bottom - viewport.bottom + margin;
}
/** Selected cards sit on their anchor, so a reflow reveal must also keep that card in view. */
export function commentRevealBox(anchor: Box, card?: Box): Box {
  if (!card || card.bottom - card.top < 1) return anchor;
  return { top: Math.min(anchor.top, card.top), bottom: Math.max(anchor.bottom, card.bottom) };
}

export class ReadingCommentLayer {
  private readonly layer: HTMLDivElement;
  private readonly doc: Document;
  private readonly win: Window;
  private readonly mutation: MutationObserver;
  private readonly resize: ResizeObserver;
  private readonly marks = new Map<string, HTMLElement[]>();
  private readonly observed = new Set<HTMLElement>();
  private readonly sourceRanges = new Map<TextAnchor, Range | undefined>();
  private frame?: number;
  private destroyed = false;
  private selecting = false;
  private wide?: boolean;
  private compactAuthors = false;
  private pendingJump?: { id: string; requestedLine?: number; belowFrom?: number };
  private dirty = true;
  private source?: string;
  private sourceDirty = true;
  private lineStarts = [0];
  private projection?: ReturnType<typeof projectMarkdown>;
  private dom?: ReturnType<typeof collectText>;
  private lastTargets?: string;
  private sizer?: HTMLElement;
  private title?: HTMLElement;
  private selectionKey?: string;
  private dismissed?: string;
  private hovered?: string;
  private overlap?: { ids: string[]; top: number; left: number };
  private reflowReveal?: string;
  private reflowScroll = 0;
  private reflowFrame?: number;

  constructor(readonly view: MarkdownView, readonly preview: HTMLElement, private readonly bridge: CommentBridge) {
    this.doc = preview.ownerDocument;
    this.win = this.doc.defaultView ?? window;
    this.layer = this.doc.createElement("div");
    this.layer.className = "miao-editor-layer miao-reading-layer";
    preview.append(this.layer);
    this.mutation = new MutationObserver(records => {
      if (records.some(record => !this.layer.contains(record.target) &&
        !(record.target as Element).classList?.contains("miao-reading-authors"))) {
        this.dirty = true;
        this.dom = undefined;
        this.schedule();
      }
    });
    this.mutation.observe(preview, { subtree: true, childList: true, characterData: true });
    this.resize = new ResizeObserver(this.schedule);
    this.resize.observe(preview);
    preview.addEventListener("scroll", this.schedule, { passive: true });
    preview.addEventListener("mousedown", this.mouseDown);
    preview.addEventListener("click", this.click, true);
    preview.addEventListener("mouseover", this.markHover);
    this.win.addEventListener("mouseup", this.mouseUp, true);
    this.win.addEventListener("blur", this.mouseUp);
    this.doc.addEventListener("selectionchange", this.onSelection);
    this.doc.addEventListener("pointerdown", this.dismissOverlap, true);
    this.doc.addEventListener("keydown", this.escape);
    this.schedule();
  }

  refresh(): void {
    this.sourceDirty = true;
    this.schedule();
  }

  schedule = () => {
    if (this.destroyed || this.frame != null) return;
    this.frame = this.win.requestAnimationFrame(() => { this.frame = undefined; this.draw(); });
  };

  destroy(): void {
    this.destroyed = true;
    this.win.clearTimeout(this.shiftTimer);
    if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
    if (this.reflowFrame != null) this.win.cancelAnimationFrame(this.reflowFrame);
    this.mutation.disconnect();
    this.resize.disconnect();
    this.preview.removeEventListener("scroll", this.schedule);
    this.preview.removeEventListener("mousedown", this.mouseDown);
    this.preview.removeEventListener("click", this.click, true);
    this.preview.removeEventListener("mouseover", this.markHover);
    this.win.removeEventListener("mouseup", this.mouseUp, true);
    this.win.removeEventListener("blur", this.mouseUp);
    this.doc.removeEventListener("selectionchange", this.onSelection);
    this.doc.removeEventListener("pointerdown", this.dismissOverlap, true);
    this.doc.removeEventListener("keydown", this.escape);
    this.updateTitle(this.title);
    this.unwrap();
    this.preview.classList.remove("miao-reading-expanded", "miao-compact-authors");
    render(null, this.layer);
    this.layer.remove();
  }

  private nativeSelection(): globalThis.Range | undefined {
    const selection = this.win.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if ([this.title, this.sizer].some(el => el?.contains(range.startContainer) && el.contains(range.endContainer))) return range;
  }

  private mouseDown = (event: MouseEvent) => {
    if (event.button !== 0 || this.layer.contains(event.target as Node)) return;
    this.selecting = true;
    this.schedule();
  };
  private mouseUp = () => { if (this.selecting) { this.selecting = false; this.schedule(); } };

  private escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const target = event.target as Node | null;
    if (target && target !== this.doc.body && !this.preview.contains(target)) return;
    const { comments } = this.bridge.ui();
    if (this.layer.querySelector(".miao-selection-toolbar")) {
      event.preventDefault();
      this.dismissed = this.selectionKey;
      comments.cancelRebind();
      this.schedule();
    } else if (this.overlap) {
      event.preventDefault();
      this.overlap = undefined;
      this.schedule();
    } else if (comments.selected || (comments.draft && this.layer.querySelector("[data-miao-draft]"))) {
      if (commentDraftFilled(this.layer)) return;
      event.preventDefault();
      if (comments.selected) comments.select(undefined);
      else if (comments.draft) comments.dismissDraft();
    } else if (comments.rebindArmed) {
      event.preventDefault();
      comments.cancelRebind();
      this.schedule();
    }
  };

  // Activation only expands the comment. The note keeps its focus and scroll
  // position; a clicked card focuses its own composer.
  private select = (id: string, fromMark = false) => {
    const { comments } = this.bridge.ui();
    const expanding = fromMark && !comments.railExpanded(this.preview.clientWidth >= this.bridge.wideThreshold());
    this.pendingJump = undefined;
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
    this.reflowScroll = this.preview.scrollTop;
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
    const id = this.reflowReveal, { comments } = this.bridge.ui();
    if (!id || this.destroyed || this.pendingJump || comments.selected !== id) {
      this.reflowReveal = undefined;
      return;
    }
    if (Math.abs(this.preview.scrollTop - this.reflowScroll) >= 1) {
      this.reflowReveal = undefined;
      return;
    }
    const thread = comments.threads.find(item => item.id === id);
    if (!thread || thread.anchor.target === "document") {
      this.reflowReveal = undefined;
      return;
    }
    const elements = thread.anchor.target === "title" ? (this.title ? [this.title] : []) : this.marks.get(id) ?? [];
    let rect: DOMRect | undefined;
    for (const element of elements) {
      rect = Array.from(element.getClientRects()).find(item => item.height > 0);
      if (rect) break;
    }
    if (!rect) {
      if (remaining > 1) this.reflowFrame = this.win.requestAnimationFrame(() => {
        this.reflowFrame = undefined;
        this.revealReflow(remaining - 1);
      });
      else this.reflowReveal = undefined;
      return;
    }
    const card = this.layer.querySelector(`[data-miao-placement="${CSS.escape(id)}"]`)?.getBoundingClientRect();
    // The selected card mounts with the expanded rail; measure it once it has height.
    if ((!card || card.height < 1) && remaining > 1) {
      this.reflowFrame = this.win.requestAnimationFrame(() => {
        this.reflowFrame = undefined;
        this.revealReflow(remaining - 1);
      });
      return;
    }
    const bounds = this.layer.getBoundingClientRect();
    const delta = commentRevealDelta(commentRevealBox(rect, card && card.height > 0 ? card : undefined), bounds);
    if (delta == null && remaining > 1) {
      this.reflowFrame = this.win.requestAnimationFrame(() => {
        this.reflowFrame = undefined;
        this.revealReflow(remaining - 1);
      });
      return;
    }
    this.reflowReveal = undefined;
    if (delta == null) return;
    this.preview.scrollTo({ top: Math.max(0, this.preview.scrollTop + delta), behavior: "instant" });
    this.schedule();
  }

  focusDraft(): void {
    if (this.destroyed) return;
    if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.draw();
    commentComposerInput(this.layer)?.focus({ preventScroll: true });
  }
  jump = (id: string) => {
    this.clearReflowReveal();
    const { comments } = this.bridge.ui();
    const thread = id === "draft" ? comments.draft : comments.threads.find(item => item.id === id);
    if (id === "draft") {
      comments.select(undefined);
      comments.nudgeRailReveal();
    } else if (comments.threads.find(item => item.id === id)?.resolvedAt == null) this.select(id);
    // Whole-note comments stay pinned in the rail at any scroll position.
    if (thread?.anchor.target === "document") {
      this.pendingJump = undefined;
      this.schedule();
      return;
    }
    this.pendingJump = { id };
    this.schedule();
  };
  private paintHover = (id?: string) => {
    if (this.hovered === id) return;
    this.hovered = id;
    for (const el of this.preview.querySelectorAll(".miao-anchor-hover, .miao-title-anchor-hover")) {
      el.classList.remove("miao-anchor-hover", "miao-title-anchor-hover");
    }
    for (const el of this.layer.querySelectorAll(".is-hovered")) el.classList.remove("is-hovered");
    if (!id) return;
    this.layer.querySelector(`[data-miao-placement="${CSS.escape(id)}"]`)?.classList.add("is-hovered");
    for (const mark of this.marks.get(id) ?? []) mark.classList.add("miao-anchor-hover");
    const thread = this.bridge.ui().comments.threads.find(item => item.id === id);
    if (thread?.anchor.target === "title") this.title?.classList.add("miao-title-anchor-hover");
  };
  private markHover = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Node) || this.layer.contains(target)) return;
    if (this.title?.contains(target)) {
      const { comments } = this.bridge.ui();
      const titles = comments.threads.filter(item => item.resolvedAt == null && item.anchor.target === "title");
      this.paintHover((titles.find(item => item.id === comments.selected) ?? titles[0])?.id);
      return;
    }
    const mark = target instanceof Element ? target.closest<HTMLElement>(".miao-reading-mark[data-miao-thread]") : null;
    const id = mark?.dataset.miaoThread;
    this.paintHover(id && id !== "draft" ? id : undefined);
  };

  private sourceLine(anchor: TextAnchor): number | undefined {
    const range = this.sourceRanges.get(anchor);
    if (range) return lowerBound(this.lineStarts, range.from + 1) - 1;
  }

  private shiftTimer?: number;
  private onSelection = () => {
    this.win.clearTimeout(this.shiftTimer);
    this.shiftTimer = this.win.setTimeout(this.schedule, 40);
  };
  private dismissOverlap = (event: PointerEvent) => {
    if (!this.overlap) return;
    if (event.target instanceof Node && this.layer.querySelector(".miao-overlap-picker")?.contains(event.target)) return;
    this.overlap = undefined;
    this.schedule();
  };
  private click = (event: MouseEvent) => {
    const target = event.target as Element;
    if (event.button !== 0 || this.layer.contains(target) || this.nativeSelection()) return;
    if (target.closest?.(interactive)) return;
    const { comments } = this.bridge.ui();
    const mark = target.closest?.<HTMLElement>(".miao-reading-mark[data-miao-thread]");
    if (mark) {
      const ids: string[] = [];
      let node: Element | null = mark;
      while (node && this.sizer?.contains(node)) {
        if (node instanceof HTMLElement && node.dataset.miaoThread && node.dataset.miaoThread !== "draft") ids.push(node.dataset.miaoThread);
        node = node.parentElement?.closest(".miao-reading-mark[data-miao-thread]") ?? null;
      }
      const unique = [...new Set(ids)];
      if (unique.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        const bounds = this.layer.getBoundingClientRect();
        this.overlap = { ids: unique, top: event.clientY - bounds.top, left: Math.max(8, event.clientX - bounds.left) };
        this.schedule();
        return;
      }
    }
    this.overlap = undefined;
    let id = mark?.dataset.miaoThread;
    if (!id && this.title?.contains(target)) {
      const titles = comments.threads.filter(thread => thread.resolvedAt == null && thread.anchor.target === "title");
      if (titles.length > 1) {
        const bounds = this.layer.getBoundingClientRect();
        this.overlap = { ids: titles.map(thread => thread.id), top: event.clientY - bounds.top, left: Math.max(8, event.clientX - bounds.left) };
        this.schedule();
        return;
      }
      id = titles[0]?.id;
    }
    if (id === "draft") return;
    if (id) {
      if (mark) { event.preventDefault(); event.stopPropagation(); }
      this.select(id, true);
    } else {
      if (comments.rebindArmed) return;
      if (comments.selected) comments.select(undefined);
      else if (comments.draft) comments.dismissDraft();
    }
  };

  private updateTitle(title?: HTMLElement, mode?: Mode): void {
    for (const state of modes) title?.classList.toggle("miao-title-anchor-" + state, mode === state);
  }

  private unwrap(): void {
    const parents = new Set<Node>();
    // Outer marks can overlap other threads. Move children out without replacing their markup.
    for (const marks of this.marks.values()) for (const mark of marks) {
      if (mark.parentNode) parents.add(mark.parentNode);
      mark.replaceWith(...mark.childNodes);
    }
    for (const parent of parents) parent.normalize();
    this.marks.clear();
    this.dom = undefined;
  }

  private refreshMarks(targets: ReadingTarget[], source: string): void {
    const sizer = this.sizer;
    if (!sizer) { this.unwrap(); return; }
    const retained = new Set(targets.map(target => target.anchor));
    for (const anchor of this.sourceRanges.keys()) if (!retained.has(anchor)) this.sourceRanges.delete(anchor);
    const ranges = targets.flatMap(target => {
      if (!this.sourceRanges.has(target.anchor)) this.sourceRanges.set(target.anchor, this.bridge.ui().comments.resolveBody(target.anchor, source).range);
      const range = this.sourceRanges.get(target.anchor);
      return range ? [{ ...target, ...range }] : [];
    });
    const signature = JSON.stringify(ranges.map(({ id, from, to }) => [id, from, to]));
    // Streaming a reply only changes card contents. Never disturb native selection by re-wrapping on each tick.
    if ((signature !== this.lastTargets || this.dirty) && !this.selecting && !this.nativeSelection()) {
      this.unwrap();
      if (ranges.length) {
        const dom = collectText(sizer);
        const raw = this.projection ??= projectMarkdown(source);
        const spans = ranges.flatMap(range => {
          let from = lowerBound(raw.offsets, range.from), to = lowerBound(raw.offsets, range.to);
          while (from < to && raw.text[from] === " ") from++;
          while (to > from && raw.text[to - 1] === " ") to--;
          const match = findPlainRange(dom.text, raw.text.slice(from, to), raw.text.slice(Math.max(0, from - context), from),
            raw.text.slice(to, to + context), from / raw.text.length * dom.text.length);
          return match ? [{ ...range, from: dom.offsets[match.from]!, to: dom.ends[match.to - 1]! }] : [];
        });
        // Build marks per text node. Do not surround block elements, links or existing formatting.
        const ends = dom.parts.map(part => part.to);
        const byNode = new Map<Text, typeof spans>();
        for (const span of spans) {
          for (let i = lowerBound(ends, span.from + 1); i < dom.parts.length; i++) {
            const part = dom.parts[i]!;
            if (part.from >= span.to) break;
            const clipped = { ...span, from: Math.max(span.from, part.from) - part.from, to: Math.min(span.to, part.to) - part.from };
            const slices = byNode.get(part.node);
            if (slices) slices.push(clipped);
            else byNode.set(part.node, [clipped]);
          }
        }
        for (const [node, slices] of byNode) {
          const boundaries = [...new Set([0, node.length, ...slices.flatMap(({ from, to }) => [from, to])])].sort((a, b) => a - b);
          const fragment = this.doc.createDocumentFragment();
          for (let i = 1; i < boundaries.length; i++) {
            const from = boundaries[i - 1]!, to = boundaries[i]!;
            let child: Node = this.doc.createTextNode(node.data.slice(from, to));
            for (const slice of slices) if (slice.from <= from && slice.to >= to) {
              const mark = this.doc.createElement("mark");
              mark.dataset.miaoThread = slice.id;
              mark.append(child);
              child = mark;
              const owned = this.marks.get(slice.id);
              if (owned) owned.push(mark);
              else this.marks.set(slice.id, [mark]);
            }
            fragment.append(child);
          }
          node.replaceWith(fragment);
        }
      }
      this.mutation.takeRecords();
      this.lastTargets = signature;
      this.dirty = false;
    }
    const styles = new Map(targets.map(target => [target.id, target.mode]));
    for (const [id, marks] of this.marks) for (const mark of marks) {
      const mode = styles.get(id);
      mark.className = "miao-reading-mark" + (mode ? " miao-anchor-" + mode : "");
    }
  }

  private toolbar(source: string, box: DOMRect, min: number, max: number) {
    const range = this.nativeSelection();
    if (!range) { this.selectionKey = this.dismissed = undefined; return; }
    if (this.selecting) return;
    if (!range.toString().trim()) return;
    let anchor: TextAnchor | undefined, key: string;
    if (this.title?.contains(range.startContainer)) {
      const title = this.title.textContent ?? "", before = range.cloneRange();
      before.selectNodeContents(this.title);
      before.setEnd(range.startContainer, range.startOffset);
      const from = before.toString().length, to = from + range.toString().length;
      key = "title:" + from + ":" + to;
      if (key !== this.dismissed) anchor = makeAnchor(title, { from, to }, "title");
    } else {
      if (!this.sizer) return;
      const dom = this.dom ??= collectText(this.sizer);
      const selection = selectionOffsets(dom, range);
      if (!selection) return;
      const { from, to } = selection;
      key = "body:" + from + ":" + to;
      if (key !== this.dismissed) anchor = makeAnchorFromPlainSelection(source, dom.text.slice(from, to),
        dom.text.slice(Math.max(0, from - context), from), dom.text.slice(to, to + context), from / dom.text.length,
        this.projection ??= projectMarkdown(source));
    }
    if (this.selectionKey !== key) this.dismissed = undefined;
    this.selectionKey = key;
    if (!anchor) return;
    const rect = range.getBoundingClientRect();
    if (rect.bottom <= box.top || rect.top >= box.bottom) return;
    const above = rect.top - box.top - 38, below = rect.bottom - box.top + 4;
    const placement = { top: above >= min ? above : below + 28 <= max ? below : min,
      left: Math.max(6, Math.min(box.width - 154, rect.left - box.left)) };
    const armed = this.bridge.ui().comments.rebindArmed;
    return <SelectionToolbar key="toolbar" placement={placement} rebind={!!armed} onQuote={() => {
      this.dismissed = key;
      const text = this.win.getSelection()?.toString() || anchor.quote;
      this.win.getSelection()?.removeAllRanges();
      this.bridge.ui().quoteChat(text);
      this.schedule();
    }} onSelect={() => {
      this.dismissed = key;
      this.win.getSelection()?.removeAllRanges();
      const ui = this.bridge.ui();
      if (armed) {
        void ui.comments.rebind(armed, anchor).catch(ui.actions.report);
        this.schedule();
        return;
      }
      ui.comments.startDraft(anchor);
      this.bridge.avoidChat();
      this.focusDraft();
    }} />;
  }

  private draw(): void {
    const { preview, layer, bridge } = this, { comments } = bridge.ui();
    if (this.view.file?.path !== comments.path) return;
    const source = this.view.previewMode.get();
    if (source !== this.source) {
      this.source = source;
      this.sourceDirty = true;
      this.lineStarts = [0, ...Array.from(source.matchAll(/\n/g), match => match.index + 1)];
      this.sourceRanges.clear();
      this.projection = undefined;
      this.dirty = true;
    }
    const sizer = preview.querySelector<HTMLElement>(".markdown-preview-sizer") ?? undefined;
    const title = preview.querySelector<HTMLElement>(".inline-title") ?? undefined;
    if (this.sizer !== sizer) { this.sizer = sizer; this.dirty = true; this.dom = undefined; }
    if (this.title !== title) { this.updateTitle(this.title); this.title = title; }
    if (this.sourceDirty) {
      this.sourceDirty = false;
      comments.updateSource(source);
    }
    const threads = comments.threads.filter(thread => !comments.isHistorical(thread)), draft = comments.selected ? undefined : comments.draft;
    const targets: ReadingTarget[] = threads.map(thread => ({ id: thread.id, anchor: thread.anchor,
      mode: thread.id === comments.selected ? "selected" : "open" }));
    if (draft) targets.push({ id: "draft", anchor: draft.anchor, mode: "draft" });
    const titles = targets.filter(item => item.anchor.target === "title");
    this.updateTitle(title, [...modes].reverse().find(mode => titles.some(item => item.mode === mode)));
    this.refreshMarks(targets.filter(item => item.anchor.target !== "title" && item.anchor.target !== "document"), source);
    const width = preview.clientWidth, wide = width >= bridge.wideThreshold();
    const expanded = comments.railExpanded(wide);
    preview.classList.toggle("miao-reading-expanded", expanded);
    const compact = expanded && width < AUTHOR_RAIL_MIN_WIDTH;
    if (compact !== this.compactAuthors) {
      this.compactAuthors = compact;
      preview.classList.toggle("miao-compact-authors", compact);
    }
    if (wide !== this.wide) { this.wide = wide; bridge.onWidthChange?.(); }
    Object.assign(layer.style, { top: preview.scrollTop + "px", left: preview.scrollLeft + "px",
      width: preview.clientWidth + "px", height: preview.clientHeight + "px" });
    const bounds = layer.getBoundingClientRect(), min = 4;
    const max = bounds.height - 4 - bridge.bottomReserve(bounds);
    let topLine: number | undefined;
    let measuredScroll = false;
    const readTopLine = () => {
      if (!measuredScroll) {
        const line = this.view.previewMode.getScroll?.();
        if (typeof line === "number" && Number.isFinite(line)) topLine = line;
        measuredScroll = true;
      }
      return topLine;
    };
    const visible: VisibleComment[] = [];
    const anchors: CommentAnchorBox[] = [];
    const byId = new Map(threads.map(thread => [thread.id, thread]));
    const order = documentCommentOrder(targets.map(({ id, anchor }) => ({
      id, title: anchor.target === "title", document: anchor.target === "document",
      offset: anchor.target === "document" ? 0 : this.sourceRanges.get(anchor)?.from ?? anchor.offsetHint
    })));
    for (const target of targets) {
      const thread = byId.get(target.id), selected = target.mode !== "open";
      if (target.anchor.target === "document") {
        if (thread) anchors.push({ id: target.id, top: bounds.top, bottom: bounds.top + 28 });
        visible.push({ id: target.id, anchor: min, selected, thread });
        continue;
      }
      const elements = target.anchor.target === "title" ? (title ? [title] : []) : this.marks.get(target.id) ?? [];
      const rects = elements.flatMap(el => Array.from(el.getClientRects())).filter(rect => rect.height > 0);
      if (thread) for (const { top, bottom } of rects) anchors.push({ id: target.id, top, bottom });
      const rect = rects.find(rect => rect.bottom > bounds.top && rect.top < bounds.bottom);
      if (rect) visible.push({ id: target.id, anchor: rect.top - bounds.top, selected, thread });
      else if (!rects.length) {
        // Obsidian detaches offscreen sections. Count these anchors by source line
        // until their actual mark geometry is available.
        const line = target.anchor.target === "title" ? undefined : this.sourceLine(target.anchor);
        const firstLine = line == null ? undefined : readTopLine();
        if (line != null && firstLine != null) {
          const lineHeight = preview.scrollHeight / this.lineStarts.length;
          const top = bounds.top + (line - firstLine) * lineHeight;
          if (line < firstLine || top >= bounds.bottom) {
            if (thread) anchors.push({ id: target.id, top, bottom: line < firstLine ? Math.min(top + lineHeight, bounds.top) : top + lineHeight });
            continue;
          }
        }
        visible.push({ id: target.id, anchor: min, selected, thread, unanchored: true, detached: target.anchor.target !== "title" && line == null });
      }
    }
    const nodes = commentRail(layer, bridge, source, {
      visible: orderVisibleComments(visible, order), order: order.filter(id => id !== "draft"),
      anchors, viewport: bounds, documentScrollTop: preview.scrollTop, resolvedCount: comments.threads.length - threads.length,
      expanded, hasDraft: !!comments.draft, min, max, select: this.select, jump: this.jump,
      onHover: this.paintHover,
      restoreDraft: key => { comments.restoreParked(key); this.focusDraft(); }
    });
    const toolbar = this.toolbar(source, bounds, min, max);
    if (toolbar) nodes.push(toolbar);
    if (this.overlap) {
      const picking = this.overlap;
      const left = Math.max(8, Math.min(picking.left, (layer.clientWidth || 240) - 228));
      const top = Math.max(8, Math.min(picking.top, (layer.clientHeight || 240) - 160));
      nodes.push(<div class="miao-overlap-picker" key="overlap" style={{ top, left }} role="menu" aria-label={tr("此处有多条评论", "Multiple comments here")}
        onMouseDown={event => event.preventDefault()}>
        <strong>{tr("此处有多条评论", "Multiple comments here")}</strong>
        {picking.ids.map(id => {
          const item = comments.threads.find(thread => thread.id === id);
          const label = item ? commentLabel(item) : tr("评论", "Comment");
          return <button type="button" key={id} title={label} onClick={() => { this.overlap = undefined; this.select(id, true); }}>{label}</button>;
        })}
      </div>);
    }
    render(nodes, layer);
    const hovered = this.hovered;
    this.hovered = undefined;
    this.paintHover(hovered);
    if (this.pendingJump) {
      const { id, requestedLine, belowFrom } = this.pendingJump;
      const thread = id === "draft" ? draft : byId.get(id);
      if (!thread || (id !== "draft" && comments.selected !== id)) this.pendingJump = undefined;
      else {
        const elements = thread.anchor.target === "title" ? (title ? [title] : []) : this.marks.get(id) ?? [];
        let rect: DOMRect | undefined;
        for (const element of elements) {
          rect = Array.from(element.getClientRects()).find(item => item.height > 0);
          if (rect) break;
        }
        if (rect) {
          this.pendingJump = undefined;
          // applyScroll puts the line at the top. An anchor that was below the
          // viewport belongs at the bottom edge, as in the editor.
          const shift = belowFrom == null ? 0 : Math.max(0, bounds.bottom - rect.top);
          const delta = (commentRevealDelta({ top: rect.top + shift, bottom: rect.bottom + shift }, bounds) ?? 0) - shift;
          const top = Math.max(belowFrom ?? 0, preview.scrollTop + delta);
          if (Math.abs(top - preview.scrollTop) >= 1) {
            preview.scrollTo({ top, behavior: requestedLine == null ? commentScrollBehavior(this.win) : "instant" });
            this.schedule();
          }
        } else if (thread.anchor.target !== "title") {
          const line = this.sourceLine(thread.anchor);
          const { previewMode } = this.view;
          if (line != null && requestedLine !== line && typeof previewMode.applyScroll === "function") {
            const firstLine = readTopLine();
            if (requestedLine == null && firstLine != null &&
                bounds.top + (line - firstLine) * (preview.scrollHeight / this.lineStarts.length) >= bounds.bottom) {
              this.pendingJump.belowFrom = preview.scrollTop;
            }
            this.pendingJump.requestedLine = line;
            // Use Obsidian's source position to mount the section, then reveal
            // the precise anchor when the preview's mutation observer fires.
            previewMode.applyScroll(line);
            this.schedule();
          }
        }
      }
    }
    const measured = new Set(layer.querySelectorAll<HTMLElement>("[data-miao-placement]"));
    if (sizer) measured.add(sizer);
    for (const el of this.observed) if (!measured.has(el)) { this.resize.unobserve(el); this.observed.delete(el); }
    for (const el of measured) if (!this.observed.has(el)) { this.resize.observe(el); this.observed.add(el); }
  }
}
