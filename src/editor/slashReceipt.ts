import { tr } from "../i18n";
import type { EditorView } from "@codemirror/view";
import type { AppliedEdit } from "../core/appliedEdits";

export type Box = { left: number; right: number; top: number; bottom: number };
type Action = { label: string; run: () => void };
export type SlashMenu = (event: MouseEvent, items: Action[]) => void;

export function restoreEditorFocus(view: EditorView): void {
  const selection = view.state.selection;
  view.focus();
  if (!view.state.selection.eq(selection)) view.dispatch({ selection });
}

function position(node: HTMLElement, host: DOMRect, left: number, top: number) {
  node.style.left = Math.round(left - host.left) + "px";
  node.style.top = Math.round(top - host.top) + "px";
}

// One box per changed hunk. A hunk may span several CM lines, wrapped text
// fragments, or syntax spans. Never join separate hunks across untouched lines.
function bounds(view: EditorView, id: string): Map<string, Box> {
  const boxes = new Map<string, Box>();
  for (const el of view.contentDOM.querySelectorAll<HTMLElement>("[data-miao-hunk]")) {
    if (el.dataset.miaoApplied !== id) continue;
    const key = el.dataset.miaoHunk!;
    const rect = el.getBoundingClientRect();
    if (!rect.height) continue;
    const box = boxes.get(key);
    boxes.set(key, {
      left: Math.min(box?.left ?? Infinity, rect.left - 5),
      right: Math.max(box?.right ?? -Infinity, rect.right + 5),
      top: Math.min(box?.top ?? Infinity, rect.top - 3),
      bottom: Math.max(box?.bottom ?? -Infinity, rect.bottom + 3)
    });
  }
  return boxes;
}

function controls(view: EditorView, host: DOMRect, layer: HTMLElement, box: Box, anchor: HTMLElement, entry: AppliedEdit,
  close: () => void, menu?: SlashMenu, jump?: Action): Box {
  const doc = view.dom.ownerDocument;
  const scroll = view.scrollDOM.getBoundingClientRect();
  const actions: Action[] = [];
  if (entry.actions.viewProcess) actions.push({
    label: entry.actions.viewLabel ?? (entry.source === "chat" ? tr("查看对话", "View chat") : entry.source === "comment" ? tr("查看评论", "View comment") : tr("查看过程", "Show steps")),
    run: entry.actions.viewProcess
  });
  if (jump) actions.unshift(jump);
  if (entry.actions.undo) { const undo = entry.actions.undo; actions.push({ label: jump ? tr("撤销本轮", "Undo this turn") : tr("撤销", "Undo"), run: () => { void undo(); } }); }
  actions.push({ label: tr("继续调整", "Keep editing"), run: entry.actions.continueAdjust });
  const bar = doc.createElement("div");
  bar.className = "miao-slash-toolbar miao-slash-applied-toolbar";
  if (entry.source !== "slash") bar.classList.add("miao-applied-tip");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", entry.author + tr(" 的修改", "’s edits"));
  const author = doc.createElement("span");
  author.textContent = entry.author;
  bar.append(author);
  for (const { label, run } of actions) {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (run === jump?.run) button.title = tr("跳到下一处修改", "Go to next edit");
    button.onclick = event => { event.stopPropagation(); close(); run(); };
    bar.append(button);
  }
  layer.append(bar);
  const { width, height } = bar.getBoundingClientRect();
  const rail = view.dom.parentElement?.querySelector(".miao-comment-rail")?.getBoundingClientRect();
  const edge = rail?.width ? Math.min(scroll.right, rail.left) : scroll.right;
  const lineRight = anchor.closest(".cm-line")?.getBoundingClientRect().right ?? box.right;
  const right = Math.min(edge - 6, Math.max(lineRight, scroll.left + width + 6));
  const left = right - width;
  // CM's directly rendered lines and block widgets are in document order.
  // Only measure ink inside the candidate strip, never scan text on mousemove.
  const children = view.contentDOM.children;
  const ink = new Map<Element, DOMRect[]>();
  const range = doc.createRange();
  const fits = (x: number, y: number, w: number, h: number) => {
    if (x < scroll.left || x + w > edge || y < scroll.top || y + h > scroll.bottom) return false;
    let lo = 0, hi = children.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (children[mid]!.getBoundingClientRect().bottom <= y - 2) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < children.length; i++) {
      const line = children[i]!;
      const rect = line.getBoundingClientRect();
      if (rect.top >= y + h + 2) break;
      if (!rect.height || rect.bottom <= y - 2) continue;
      let boxes = ink.get(line);
      if (!boxes) {
        if (line.matches(".cm-line")) {
          range.selectNodeContents(line);
          boxes = Array.from(range.getClientRects());
          for (const widget of line.querySelectorAll("img, table, iframe, video, .internal-embed, [contenteditable=false]"))
            boxes.push(widget.getBoundingClientRect());
        } else boxes = [rect];
        ink.set(line, boxes);
      }
      if (boxes.some(r => r.width && r.height && r.left < x + w + 2 && r.right > x - 2 &&
          r.bottom > y - 2 && r.top < y + h + 2)) return false;
    }
    return true;
  };
  for (const top of [box.top - height - 5, box.bottom + 5]) {
    if (!fits(left, top, width, height)) continue;
    position(bar, host, left, top);
    return { left, right, top, bottom: top + height };
  }

  const launcher = doc.createElement("button");
  launcher.type = "button";
  launcher.className = "miao-slash-launcher";
  launcher.textContent = "⋯";
  launcher.setAttribute("aria-label", entry.author + tr(" 修改操作", "’s edit actions"));
  launcher.setAttribute("aria-haspopup", "menu");
  const y = Math.max(scroll.top + 3, Math.min(box.top, scroll.bottom - 25));
  const side = Math.min(edge - 26, lineRight + 6);
  const x = fits(side, y, 22, 22) ? side : edge - 26;
  // On narrow panes, try the gap immediately above or below the hunk.
  const top = [y, box.top - 25, box.bottom + 3].find(t => fits(x, t, 22, 22));
  if (top === undefined) {
    // Keep a ≥20px hit target in the gutter even with full-bleed lines.
    launcher.classList.add("is-edge");
    position(launcher, host, edge - 22, y);
  } else position(launcher, host, x, top);
  bar.replaceWith(launcher);
  launcher.onclick = event => {
    event.stopPropagation();
    const rect = launcher.getBoundingClientRect();
    close();
    if (!event.detail) restoreEditorFocus(view);
    menu?.(event.detail ? event : new MouseEvent("click", { clientX: rect.left, clientY: rect.bottom }), actions);
  };
  return { left: top === undefined ? edge - 22 : x, right: edge, top: top ?? y, bottom: (top ?? y) + 22 };
}

export function slashReceipt(view: EditorView, entry: AppliedEdit, anchor?: HTMLElement,
  close?: () => void, menu?: SlashMenu, jump?: Action): { el: HTMLElement; safe?: Box } | undefined {
  const boxes = entry.source !== "slash" && anchor
    ? new Map([["comment", anchor.getBoundingClientRect()]]) : bounds(view, entry.id);
  if (!boxes.size) return;
  const doc = view.dom.ownerDocument;
  const host = view.dom.getBoundingClientRect();
  const layer = doc.createElement("div");
  layer.className = "miao-slash-receipt";
  layer.dataset.miaoAuthor = entry.agent;
  if (entry.source === "slash") for (const box of boxes.values()) {
    const frame = doc.createElement("div");
    frame.className = "miao-slash-frame";
    if (!anchor) {
      frame.classList.add("is-flash");
      frame.style.animationDelay = Math.min(0, entry.createdAt - Date.now()) + "ms";
    }
    position(frame, host, box.left, box.top);
    frame.style.width = box.right - box.left + "px";
    frame.style.height = box.bottom - box.top + "px";
    layer.append(frame);
  }
  view.dom.append(layer);
  const box = anchor && boxes.get(entry.source !== "slash" ? "comment" : anchor.dataset.miaoHunk!);
  if (!anchor || !box || !close) return { el: layer };
  const bar = controls(view, host, layer, box, anchor, entry, close, menu, jump);
  return { el: layer, safe: {
    left: Math.min(box.left, bar.left), right: Math.max(box.right, bar.right),
    top: Math.min(box.top, bar.top), bottom: Math.max(box.bottom, bar.bottom)
  } };
}
