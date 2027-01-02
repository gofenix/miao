import { tr } from "../i18n";
import { uid } from "../core/types";
import { atLineEdge, chipLabel, codeTokens, compact, isLongPaste, offsetText, partsLength, pasteCount, pastePreview, serializeDraft, sliceParts, type DraftPart, type QuoteChip } from "./quoteDraft";

const CHIP = "[data-miao-quote-id]";

export function paintEditor(el: HTMLElement, parts: readonly DraftPart[], chips: ReadonlyMap<string, QuoteChip>): void {
  const doc = el.ownerDocument;
  el.replaceChildren();
  for (const part of parts) {
    if (part.type === "text") appendText(el, part.value);
    else {
      const chip = chips.get(part.id);
      if (chip) el.append(chipNode(doc, chip));
    }
  }
  // Chromium uses the last <br> as a caret placeholder, including after Backspace.
  if (!el.lastChild || isBreak(el.lastChild)) el.append(doc.createElement("br"));
}

export function readEditor(el: HTMLElement): { parts: DraftPart[]; chips: QuoteChip[] } {
  const parts: DraftPart[] = [];
  const chips: QuoteChip[] = [];
  const walk = (node: Node, inChip = false) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!inChip && node.textContent) parts.push({ type: "text", value: node.textContent.replace(/\u00a0/g, " ") });
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if (node.matches(CHIP)) {
      const id = node.dataset.miaoQuoteId!;
      chips.push({
        id, text: node.dataset.quoteText ?? "", comment: node.dataset.quoteComment ?? "",
        source: node.dataset.quoteMessage ? {
          messageId: node.dataset.quoteMessage, threadId: node.dataset.quoteThread || undefined,
          excerpt: node.dataset.quoteExcerpt ?? ""
        } : undefined,
        ...(node.dataset.miaoPasted ? { pasted: true as const } : {})
      });
      parts.push({ type: "quote", id });
      return;
    }
    if (node.tagName === "BR") { parts.push({ type: "text", value: "\n" }); return; }
    const block = node !== el && /^(DIV|P|LI)$/.test(node.tagName);
    if (block && parts.length && parts.at(-1)?.type === "text" && !(parts.at(-1) as { value: string }).value.endsWith("\n"))
      parts.push({ type: "text", value: "\n" });
    for (const child of node.childNodes) walk(child, inChip);
  };
  for (const child of el.childNodes) {
    if (child !== el.lastChild || !isBreak(child)) walk(child);
  }
  return { parts: compact(parts), chips };
}

export function caretOffset(el: HTMLElement): number {
  const selection = el.ownerDocument.getSelection();
  if (!selection?.rangeCount || !el.contains(selection.anchorNode)) return partsLength(readEditor(el).parts);
  return pointOffset(el, selection.anchorNode!, selection.anchorOffset);
}

export function selectionRange(el: HTMLElement): { from: number; to: number } {
  const selection = el.ownerDocument.getSelection();
  if (!selection?.rangeCount || !el.contains(selection.anchorNode) || !el.contains(selection.focusNode)) {
    const end = partsLength(readEditor(el).parts);
    return { from: end, to: end };
  }
  const a = pointOffset(el, selection.anchorNode!, selection.anchorOffset);
  const b = pointOffset(el, selection.focusNode!, selection.focusOffset);
  return { from: Math.min(a, b), to: Math.max(a, b) };
}

export function setCaret(el: HTMLElement, offset: number): void {
  const point = locate(el, Math.max(0, offset));
  const selection = el.ownerDocument.getSelection();
  if (!selection) return;
  const range = el.ownerDocument.createRange();
  range.setStart(point.node, point.offset);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

export function insertPlain(el: HTMLElement, text: string): void {
  const selection = el.ownerDocument.getSelection();
  if (!selection?.rangeCount) return;
  const range = selection.getRangeAt(0);
  range.deleteContents();
  const node = text === "\n" ? el.ownerDocument.createElement("br") : el.ownerDocument.createTextNode(text);
  range.insertNode(node);
  if (text === "\n") {
    // Range.insertNode can split off an empty text node at the end.
    let next = node.nextSibling;
    while (next?.nodeType === Node.TEXT_NODE && !next.textContent) next = next.nextSibling;
    if (!next && node.parentNode === el) el.append(el.ownerDocument.createElement("br"));
  }
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function chipNode(doc: Document, chip: QuoteChip): HTMLElement {
  const node = doc.createElement("span");
  node.className = "miao-quote-chip" + (chip.pasted ? " miao-paste-chip" : chip.comment.trim() ? " has-comment" : "");
  node.contentEditable = "false";
  node.dataset.miaoQuoteId = chip.id;
  node.dataset.quoteText = chip.text;
  node.dataset.quoteComment = chip.comment;
  if (chip.source) {
    node.dataset.quoteMessage = chip.source.messageId;
    if (chip.source.threadId) node.dataset.quoteThread = chip.source.threadId;
    node.dataset.quoteExcerpt = chip.source.excerpt;
  }
  if (chip.pasted) {
    node.dataset.miaoPasted = "true";
    node.title = tr("展开粘贴内容", "Expand pasted text");
    node.setAttribute("aria-label", tr("展开粘贴内容：", "Expand pasted text: ") + pasteCount(chip.text));
    const count = doc.createElement("span");
    count.className = "miao-paste-count";
    count.textContent = pasteCount(chip.text);
    node.append(count);
  } else {
    node.title = chip.text;
    node.setAttribute("aria-label", tr("引用：", "Quote: ") + chipLabel(chip.text));
  }
  const label = doc.createElement("span");
  label.className = "miao-quote-chip-label";
  label.textContent = chip.pasted ? pastePreview(chip.text) : chipLabel(chip.text);
  node.append(label);
  const remove = doc.createElement("button");
  remove.type = "button";
  remove.className = "miao-quote-chip-remove";
  remove.dataset.miaoQuoteRemove = chip.id;
  remove.setAttribute("aria-label", chip.pasted ? tr("删除粘贴内容", "Remove pasted text") : tr("删除引用", "Remove quote"));
  remove.textContent = "×";
  node.append(remove);
  if (chip.comment.trim()) {
    const note = doc.createElement("span");
    note.className = "miao-quote-chip-comment";
    note.textContent = chipLabel(chip.comment, 12);
    node.append(note);
  }
  return node;
}

function appendLines(el: HTMLElement, value: string, kind?: string): void {
  const doc = el.ownerDocument;
  const lines = value.split("\n");
  lines.forEach((line, i) => {
    if (line) {
      if (kind) {
        const span = doc.createElement("span");
        span.className = "miao-input-code is-" + kind;
        span.textContent = line;
        el.append(span);
      } else el.append(doc.createTextNode(line));
    }
    if (i < lines.length - 1) el.append(doc.createElement("br"));
  });
}

function appendText(el: HTMLElement, value: string): void {
  let at = 0;
  for (const token of codeTokens(value)) {
    if (token.from > at) appendLines(el, value.slice(at, token.from));
    appendLines(el, value.slice(token.from, token.to), token.kind);
    at = token.to;
  }
  if (at < value.length) appendLines(el, value.slice(at));
}

function isBreak(node: Node | undefined): boolean {
  return !!node && node instanceof HTMLElement && node.tagName === "BR";
}

function skipEmpty(nodes: ChildNode[], at: { i: number }): void {
  while (at.i < nodes.length && nodes[at.i]!.nodeType === Node.TEXT_NODE && !nodes[at.i]!.textContent) at.i++;
}

function takePlain(nodes: ChildNode[], at: { i: number }, line: string): boolean {
  if (!line) return true;
  let got = "";
  while (at.i < nodes.length) {
    skipEmpty(nodes, at);
    if (at.i >= nodes.length || nodes[at.i]!.nodeType !== Node.TEXT_NODE) break;
    got += nodes[at.i++]!.textContent ?? "";
    if (got === line) return true;
    if (got.length >= line.length || !line.startsWith(got)) return false;
  }
  return false;
}

function takeCode(nodes: ChildNode[], at: { i: number }, line: string, kind: string): boolean {
  skipEmpty(nodes, at);
  const node = nodes[at.i];
  if (!(node instanceof HTMLElement) || !node.classList.contains("miao-input-code") || !node.classList.contains("is-" + kind)) return false;
  if (node.childNodes.length !== 1 || node.firstChild?.nodeType !== Node.TEXT_NODE || node.textContent !== line) return false;
  at.i++;
  return true;
}

function takeLines(nodes: ChildNode[], at: { i: number }, value: string, kind?: string): boolean {
  const lines = value.split("\n");
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!;
    if (line && !(kind ? takeCode(nodes, at, line, kind) : takePlain(nodes, at, line))) return false;
    if (n < lines.length - 1) {
      skipEmpty(nodes, at);
      if (!isBreak(nodes[at.i])) return false;
      at.i++;
    }
  }
  return true;
}

/** True when the editor DOM already matches the code marks and quote chips for these parts. */
function codePaintCurrent(el: HTMLElement, parts: readonly DraftPart[]): boolean {
  const nodes = [...el.childNodes];
  const at = { i: 0 };
  for (const part of parts) {
    if (part.type === "quote") {
      skipEmpty(nodes, at);
      const node = nodes[at.i];
      if (!(node instanceof HTMLElement) || node.dataset.miaoQuoteId !== part.id) return false;
      at.i++;
      continue;
    }
    const tokens = codeTokens(part.value);
    let from = 0;
    for (const token of tokens) {
      if (token.from > from && !takeLines(nodes, at, part.value.slice(from, token.from))) return false;
      if (!takeLines(nodes, at, part.value.slice(token.from, token.to), token.kind)) return false;
      from = token.to;
    }
    if (from < part.value.length && !takeLines(nodes, at, part.value.slice(from))) return false;
  }
  skipEmpty(nodes, at);
  if (at.i === nodes.length) return true;
  return at.i === nodes.length - 1 && isBreak(nodes[at.i]);
}

/** Repaint code highlighting after typing without disturbing a selection. */
export function refreshCode(el: HTMLElement, parts: readonly DraftPart[], chips: readonly QuoteChip[]): void {
  const selection = el.ownerDocument.getSelection();
  const inside = !!selection?.rangeCount && el.contains(selection.anchorNode);
  if (inside && !selection!.isCollapsed) return;
  if (!el.querySelector(".miao-input-code") && !parts.some(part => part.type === "text" && /[`~]/.test(part.value))) return;
  if (codePaintCurrent(el, parts)) return;
  const caret = inside ? caretOffset(el) : 0;
  const scroll = el.scrollTop;
  paintEditor(el, parts, new Map(chips.map(chip => [chip.id, chip])));
  if (inside) setCaret(el, caret);
  el.scrollTop = scroll;
}

const CLIP = "application/x-miao-draft";
let lastClip: { plain: string; data: string } | undefined;

export function writeClip(data: DataTransfer | null | undefined, parts: readonly DraftPart[], chips: readonly QuoteChip[], from: number, to: number): boolean {
  const slice = sliceParts(parts, from, to);
  const map = new Map(chips.map(chip => [chip.id, chip]));
  const plain = serializeDraft(slice, map);
  if (!plain) return false;
  data?.setData("text/plain", plain);
  const used = chips.filter(chip => slice.some(part => part.type === "quote" && part.id === chip.id));
  lastClip = undefined;
  if (!used.length) return true;
  const payload = JSON.stringify({ plain, parts: slice, chips: used });
  try {
    data?.setData(CLIP, payload);
    if (!data || data.getData?.(CLIP) !== payload) lastClip = { plain, data: payload };
  } catch { lastClip = { plain, data: payload }; }
  return true;
}

/** Internal copies keep their chips; outside text stays plain and long pastes fold. */
export function readClip(data: DataTransfer | null | undefined, text: string): { parts: DraftPart[]; chips: QuoteChip[] } {
  let raw = "";
  try { raw = data?.getData?.(CLIP) ?? ""; } catch { /* unsupported clipboard type */ }
  if (!raw && lastClip?.plain === text) raw = lastClip.data;
  if (raw) {
    try {
      const clip = JSON.parse(raw) as { plain: string; parts: DraftPart[]; chips: QuoteChip[] };
      if (clip.plain.replace(/\r\n?/g, "\n") === text.replace(/\r\n?/g, "\n") && Array.isArray(clip.parts) && Array.isArray(clip.chips)) {
        const ids = new Map<string, string>();
        const chips = clip.chips.filter(chip => typeof chip?.text === "string" && chip.text.trim()).map(chip => {
          const id = uid();
          ids.set(chip.id, id);
          return { ...chip, id, comment: typeof chip.comment === "string" ? chip.comment : "" };
        });
        const parts = compact(clip.parts.flatMap<DraftPart>(part => part.type === "text"
          ? (typeof part.value === "string" ? [{ type: "text", value: part.value }] : [])
          : ids.has(part.id) ? [{ type: "quote", id: ids.get(part.id)! }] : []));
        if (parts.length) return { parts, chips };
      }
    } catch { /* fall through to plain text */ }
  }
  const value = text.replace(/\r\n?/g, "\n");
  if (isLongPaste(value)) {
    const chip: QuoteChip = { id: uid(), text: value, comment: "", pasted: true };
    return { parts: [{ type: "quote", id: chip.id }], chips: [chip] };
  }
  return { parts: [{ type: "text", value }], chips: [] };
}

function lineHeight(el: HTMLElement): number {
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  const size = parseFloat(style?.lineHeight ?? "");
  return Number.isFinite(size) ? size : (parseFloat(style?.fontSize ?? "") || 14) * 1.6;
}

function caretRect(el: HTMLElement, offset: number): DOMRect | undefined {
  const point = locate(el, offset);
  const range = el.ownerDocument.createRange();
  range.setStart(point.node, point.offset);
  range.collapse(true);
  const rect = range.getClientRects?.()[0] ?? range.getBoundingClientRect?.();
  return rect?.height ? rect : undefined;
}

/** Whether the caret sits on the first (up) or last (down) visual line. */
export function editorAtEdge(el: HTMLElement, parts: readonly DraftPart[], up: boolean, fallback: number): boolean {
  const selection = el.ownerDocument.getSelection();
  const inside = !!selection?.rangeCount && el.contains(selection.anchorNode);
  const { from, to } = inside ? selectionRange(el) : { from: fallback, to: fallback };
  const text = offsetText(parts);
  if (!atLineEdge(text, from, to, up)) return false;
  if (!inside || !text) return true;
  const caret = caretRect(el, from), edge = caretRect(el, up ? 0 : text.length);
  return !caret || !edge || Math.abs(caret.top - edge.top) < lineHeight(el) / 2;
}

export function textareaAtEdge(input: HTMLTextAreaElement, up: boolean): boolean {
  const { value, selectionStart: from, selectionEnd: to } = input;
  if (!atLineEdge(value, from, to, up)) return false;
  if (!value || !input.clientWidth || from === (up ? 0 : value.length)) return true;
  const doc = input.ownerDocument, style = doc.defaultView?.getComputedStyle(input);
  if (!style) return true;
  const mirror = doc.createElement("div");
  for (const name of ["font", "letter-spacing", "padding", "border", "box-sizing", "tab-size", "overflow-wrap", "word-break"])
    mirror.style.setProperty(name, style.getPropertyValue(name));
  Object.assign(mirror.style, { position: "absolute", visibility: "hidden", whiteSpace: "pre-wrap", width: input.offsetWidth + "px", left: "-9999px", top: "0" });
  const mark = (offset: number) => {
    mirror.textContent = value.slice(0, offset);
    const probe = doc.createElement("span");
    probe.textContent = value.slice(offset, offset + 1) || ".";
    mirror.append(probe, value.slice(offset + 1));
    return probe.offsetTop;
  };
  doc.body.append(mirror);
  try { return Math.abs(mark(from) - mark(up ? 0 : value.length)) < lineHeight(input) / 2; }
  finally { mirror.remove(); }
}

function pointOffset(root: HTMLElement, node: Node, offset: number): number {
  let total = 0;
  const walk = (current: Node): boolean => {
    if (current === node) {
      if (current.nodeType === Node.TEXT_NODE) { total += offset; return true; }
      const children = current.childNodes;
      for (let i = 0; i < offset && i < children.length; i++) measure(children[i]!);
      return true;
    }
    if (current.nodeType === Node.TEXT_NODE) { total += current.textContent?.length ?? 0; return false; }
    if (current instanceof HTMLElement && current.matches(CHIP)) { total += 1; return false; }
    if (current instanceof HTMLElement && current.tagName === "BR") { if (current !== root.lastChild) total += 1; return false; }
    for (const child of current.childNodes) if (walk(child)) return true;
    return false;
  };
  const measure = (current: Node) => {
    if (current.nodeType === Node.TEXT_NODE) total += current.textContent?.length ?? 0;
    else if (current instanceof HTMLElement && current.matches(CHIP)) total += 1;
    else if (current instanceof HTMLElement && current.tagName === "BR" && current !== root.lastChild) total += 1;
    else for (const child of current.childNodes) measure(child);
  };
  walk(root);
  return total;
}

function locate(root: HTMLElement, offset: number): { node: Node; offset: number } {
  let left = offset;
  const visit = (current: Node): { node: Node; offset: number } | undefined => {
    if (current.nodeType === Node.TEXT_NODE) {
      const size = current.textContent?.length ?? 0;
      if (left <= size) return { node: current, offset: left };
      left -= size;
      return;
    }
    if (current instanceof HTMLElement && (current.matches(CHIP) || current.tagName === "BR")) {
      if (left <= 0) return { node: current.parentNode ?? root, offset: indexOf(current) };
      left -= 1;
      if (left <= 0) return { node: current.parentNode ?? root, offset: indexOf(current) + 1 };
      return;
    }
    for (const child of current.childNodes) {
      const found = visit(child);
      if (found) return found;
    }
  };
  return visit(root) ?? { node: root, offset: root.childNodes.length };
}

function indexOf(node: Node): number {
  return [...(node.parentNode?.childNodes ?? [])].indexOf(node as ChildNode);
}
