import { tr } from "../i18n";
import { chipLabel, compact, partsLength, type DraftPart, type QuoteChip } from "./quoteDraft";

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
  if (!el.childNodes.length) el.append(doc.createElement("br"));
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
        } : undefined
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
  for (const child of el.childNodes) walk(child);
  const compacted = compact(parts);
  if (compacted.length === 1 && compacted[0]?.type === "text" && compacted[0].value === "\n" && !chips.length &&
      el.childNodes.length === 1 && el.firstChild instanceof HTMLElement && el.firstChild.tagName === "BR")
    return { parts: [], chips };
  return { parts: compacted, chips };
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
  const node = el.ownerDocument.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function chipNode(doc: Document, chip: QuoteChip): HTMLElement {
  const node = doc.createElement("span");
  node.className = "miao-quote-chip" + (chip.comment.trim() ? " has-comment" : "");
  node.contentEditable = "false";
  node.dataset.miaoQuoteId = chip.id;
  node.dataset.quoteText = chip.text;
  node.dataset.quoteComment = chip.comment;
  if (chip.source) {
    node.dataset.quoteMessage = chip.source.messageId;
    if (chip.source.threadId) node.dataset.quoteThread = chip.source.threadId;
    node.dataset.quoteExcerpt = chip.source.excerpt;
  }
  node.title = chip.text;
  node.setAttribute("aria-label", tr("引用：", "Quote: ") + chipLabel(chip.text));
  const label = doc.createElement("span");
  label.className = "miao-quote-chip-label";
  label.textContent = chipLabel(chip.text);
  node.append(label);
  const remove = doc.createElement("button");
  remove.type = "button";
  remove.className = "miao-quote-chip-remove";
  remove.dataset.miaoQuoteRemove = chip.id;
  remove.setAttribute("aria-label", tr("删除引用", "Remove quote"));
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

function appendText(el: HTMLElement, value: string): void {
  const doc = el.ownerDocument;
  const lines = value.split("\n");
  lines.forEach((line, i) => {
    if (line) el.append(doc.createTextNode(line));
    if (i < lines.length - 1) el.append(doc.createElement("br"));
  });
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
    if (current instanceof HTMLElement && current.tagName === "BR") { total += 1; return false; }
    for (const child of current.childNodes) if (walk(child)) return true;
    return false;
  };
  const measure = (current: Node) => {
    if (current.nodeType === Node.TEXT_NODE) total += current.textContent?.length ?? 0;
    else if (current instanceof HTMLElement && current.matches(CHIP)) total += 1;
    else if (current instanceof HTMLElement && current.tagName === "BR") total += 1;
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
