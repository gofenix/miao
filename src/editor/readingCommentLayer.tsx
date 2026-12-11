import { render } from "preact";
import type { MarkdownView } from "obsidian";
import { findPlainRange, makeAnchor, makeAnchorFromPlainSelection, projectMarkdown, projectPlainText, resolveAnchor } from "../core/anchorEngine";
import type { Range, TextAnchor } from "../core/types";
import { commentRail, commentScrollBehavior, orderVisibleComments, type CommentBridge, type VisibleComment } from "./commentRail";
import { documentCommentOrder, type CommentAnchorBox } from "./layout";
import { SelectionToolbar } from "./selection";

type Mode = "open" | "selected" | "draft";
type ReadingTarget = { id: string; anchor: TextAnchor; mode: Mode };
const modes: Mode[] = ["open", "selected", "draft"];
const ignored = ".inline-title, .metadata-container, .frontmatter, .internal-embed, .collapse-indicator, .copy-code-button, script, style, svg, [hidden]";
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
  private pendingJump?: { id: string; requestedLine?: number };
  private dirty = true;
  private source?: string;
  private lineStarts = [0];
  private projection?: ReturnType<typeof projectMarkdown>;
  private dom?: ReturnType<typeof collectText>;
  private lastTargets?: string;
  private sizer?: HTMLElement;
  private title?: HTMLElement;
  private selectionKey?: string;
  private dismissed?: string;

  constructor(readonly view: MarkdownView, readonly preview: HTMLElement, private readonly bridge: CommentBridge) {
    this.doc = preview.ownerDocument;
    this.win = this.doc.defaultView ?? window;
    this.layer = this.doc.createElement("div");
    this.layer.className = "miao-editor-layer miao-reading-layer";
    preview.append(this.layer);
    this.mutation = new MutationObserver(records => {
      if (records.some(record => !this.layer.contains(record.target))) {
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
    this.win.addEventListener("mouseup", this.mouseUp);
    this.doc.addEventListener("selectionchange", this.schedule);
    this.doc.addEventListener("keydown", this.escape);
    this.schedule();
  }

  schedule = () => {
    if (this.destroyed || this.frame != null) return;
    this.frame = this.win.requestAnimationFrame(() => { this.frame = undefined; this.draw(); });
  };

  destroy(): void {
    this.destroyed = true;
    if (this.frame != null) this.win.cancelAnimationFrame(this.frame);
    this.mutation.disconnect();
    this.resize.disconnect();
    this.preview.removeEventListener("scroll", this.schedule);
    this.preview.removeEventListener("mousedown", this.mouseDown);
    this.preview.removeEventListener("click", this.click, true);
    this.win.removeEventListener("mouseup", this.mouseUp);
    this.doc.removeEventListener("selectionchange", this.schedule);
    this.doc.removeEventListener("keydown", this.escape);
    this.updateTitle(this.title);
    this.unwrap();
    this.preview.classList.remove("miao-reading-wide");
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
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    const target = event.target as Node | null;
    if (target && target !== this.doc.body && !this.preview.contains(target)) return;
    const { comments } = this.bridge.ui();
    if (this.layer.querySelector(".miao-selection-toolbar")) {
      event.preventDefault();
      this.dismissed = this.selectionKey;
      this.schedule();
    } else if (comments.draft || comments.selected) {
      event.preventDefault();
      comments.select(undefined);
    }
  };

  private select = (id: string) => {
    this.bridge.ui().comments.selectInRail(id);
    this.bridge.avoidChat();
  };

  jump = (id: string) => {
    this.select(id);
    this.pendingJump = { id };
    this.schedule();
  };

  private sourceLine(anchor: TextAnchor): number | undefined {
    const range = this.sourceRanges.get(anchor);
    if (range) return lowerBound(this.lineStarts, range.from + 1) - 1;
  }

  private click = (event: MouseEvent) => {
    const target = event.target as Element;
    if (event.button !== 0 || this.layer.contains(target) || this.nativeSelection()) return;
    const { comments } = this.bridge.ui();
    const mark = target.closest?.<HTMLElement>(".miao-reading-mark[data-miao-thread]");
    let id = mark?.dataset.miaoThread;
    if (!id && this.title?.contains(target)) {
      const titles = comments.threads.filter(thread => thread.resolvedAt == null && thread.anchor.target === "title");
      id = (titles.find(thread => thread.id === comments.selected) ?? titles[0])?.id;
    }
    if (id === "draft") return;
    if (id) {
      if (mark) { event.preventDefault(); event.stopPropagation(); }
      this.select(id);
    } else if (comments.selected) comments.select(undefined, { preserveDraft: true });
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
      if (!this.sourceRanges.has(target.anchor)) this.sourceRanges.set(target.anchor, resolveAnchor(target.anchor, source).range);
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
    const above = rect.top - box.top - 34, below = rect.bottom - box.top + 4;
    const placement = { top: above >= min ? above : below + 28 <= max ? below : min,
      left: Math.max(6, Math.min(box.width - 80, rect.left - box.left)) };
    return <SelectionToolbar key="toolbar" placement={placement} onSelect={() => {
      this.dismissed = key;
      this.win.getSelection()?.removeAllRanges();
      this.bridge.ui().comments.startDraft(anchor);
      this.bridge.avoidChat();
      this.schedule();
    }} />;
  }

  private draw(): void {
    const { preview, layer, bridge } = this, { comments } = bridge.ui();
    if (this.view.file?.path !== comments.path) return;
    const source = this.view.previewMode.get();
    if (source !== this.source) {
      this.source = source;
      this.lineStarts = [0, ...Array.from(source.matchAll(/\n/g), match => match.index + 1)];
      this.sourceRanges.clear();
      this.projection = undefined;
      this.dirty = true;
    }
    const sizer = preview.querySelector<HTMLElement>(".markdown-preview-sizer") ?? undefined;
    const title = preview.querySelector<HTMLElement>(".inline-title") ?? undefined;
    if (this.sizer !== sizer) { this.sizer = sizer; this.dirty = true; this.dom = undefined; }
    if (this.title !== title) { this.updateTitle(this.title); this.title = title; }
    const threads = comments.threads.filter(thread => thread.resolvedAt == null), draft = comments.draft;
    const targets: ReadingTarget[] = threads.map(thread => ({ id: thread.id, anchor: thread.anchor,
      mode: thread.id === comments.selected ? "selected" : "open" }));
    if (draft) targets.push({ id: "draft", anchor: draft.anchor, mode: "draft" });
    const titles = targets.filter(item => item.anchor.target === "title");
    this.updateTitle(title, [...modes].reverse().find(mode => titles.some(item => item.mode === mode)));
    this.refreshMarks(targets.filter(item => item.anchor.target !== "title"), source);
    const wide = preview.clientWidth >= bridge.wideThreshold();
    const expanded = comments.railExpanded(wide);
    preview.classList.toggle("miao-reading-wide", wide && expanded);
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
      id, title: anchor.target === "title", offset: this.sourceRanges.get(anchor)?.from ?? anchor.offsetHint
    })));
    for (const target of targets) {
      const elements = target.anchor.target === "title" ? (title ? [title] : []) : this.marks.get(target.id) ?? [];
      const rects = elements.flatMap(el => Array.from(el.getClientRects())).filter(rect => rect.height > 0);
      const thread = byId.get(target.id), selected = target.mode !== "open";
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
        visible.push({ id: target.id, anchor: min, selected, thread, unanchored: true });
      }
    }
    const nodes = commentRail(layer, bridge, source, {
      visible: orderVisibleComments(visible, order), order: order.filter(id => id !== "draft"),
      anchors, viewport: bounds, resolvedCount: comments.threads.length - threads.length,
      wide, expanded, hasDraft: !!draft, min, max, select: this.select, jump: this.jump
    });
    const toolbar = !draft && this.toolbar(source, bounds, min, max);
    if (toolbar) nodes.push(toolbar);
    render(nodes, layer);
    if (this.pendingJump) {
      const { id, requestedLine } = this.pendingJump;
      const thread = byId.get(id);
      if (!thread || comments.selected !== id) this.pendingJump = undefined;
      else {
        const element = thread.anchor.target === "title" ? title : this.marks.get(id)?.find(mark => mark.getClientRects().length);
        if (element?.getClientRects().length) {
          this.pendingJump = undefined;
          // A source-line jump has already moved the viewport. Center the now-mounted mark in place.
          element.scrollIntoView({ block: "center", behavior: requestedLine == null ? commentScrollBehavior(this.win) : "instant" });
        } else if (thread.anchor.target !== "title") {
          const line = this.sourceLine(thread.anchor);
          const { previewMode } = this.view;
          if (line != null && requestedLine !== line && typeof previewMode.applyScroll === "function") {
            this.pendingJump.requestedLine = line;
            // Use Obsidian's source position to mount the section, then center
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
