import { tr } from "../i18n";
export type QuoteSource = { messageId: string; threadId?: string; excerpt: string };
export type QuoteChip = { id: string; text: string; comment: string; source?: QuoteSource };
export type DraftPart = { type: "text"; value: string } | { type: "quote"; id: string };
export type SentBlock = { type: "text"; text: string } | { type: "quote"; text: string };

const CHIP = 1;

export function chipLabel(text: string, max = 16): string {
  const compact = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(compact);
  if (!chars.length) return tr("引用", "Quote");
  if (chars.length <= max) return compact;
  return chars.slice(0, Math.max(12, max) - 1).join("") + "…";
}

export function quoteMarkdown(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/^/gm, "> ");
}

export function serializeDraft(parts: readonly DraftPart[], chips: ReadonlyMap<string, QuoteChip>): string {
  let out = "";
  const ensureBreak = () => {
    if (!out) return;
    if (out.endsWith("\n\n")) return;
    out += out.endsWith("\n") ? "\n" : "\n\n";
  };
  for (const part of parts) {
    if (part.type === "text") {
      const value = part.value.replace(/\r\n?/g, "\n");
      if (!value) continue;
      if (out && !out.endsWith("\n") && !value.startsWith("\n")) out += "\n\n";
      out += value;
      continue;
    }
    const chip = chips.get(part.id);
    if (!chip?.text.trim()) continue;
    ensureBreak();
    out += quoteMarkdown(chip.text);
    if (chip.comment.trim()) {
      out += "\n\n" + chip.comment.replace(/\r\n?/g, "\n").trim();
    }
  }
  return out;
}

export function splitSent(text: string): SentBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: SentBlock[] = [];
  const pushText = (value: string) => {
    if (!value) return;
    const last = blocks.at(-1);
    if (last?.type === "text") last.text += (last.text.endsWith("\n") || !last.text ? "" : "\n") + value;
    else blocks.push({ type: "text", text: value });
  };
  for (let i = 0; i < lines.length; ) {
    if (/^>(?: |$)/.test(lines[i]!)) {
      const quote: string[] = [];
      while (i < lines.length && /^>(?: |$)/.test(lines[i]!)) quote.push(lines[i++]!.replace(/^>(?: |$)/, ""));
      blocks.push({ type: "quote", text: quote.join("\n") });
      if (lines[i] === "") i++;
      continue;
    }
    const start = i;
    while (i < lines.length && !/^>(?: |$)/.test(lines[i]!)) i++;
    pushText(lines.slice(start, i).join("\n").replace(/^\n+|\n+$/g, ""));
  }
  return blocks;
}

export function partsLength(parts: readonly DraftPart[]): number {
  return parts.reduce((n, part) => n + (part.type === "text" ? part.value.length : CHIP), 0);
}

export function userText(parts: readonly DraftPart[]): string {
  return parts.map(part => part.type === "text" ? part.value : "").join("");
}

export function insertAt(parts: DraftPart[], offset: number, insert: DraftPart[]): { parts: DraftPart[]; caret: number } {
  const next: DraftPart[] = [];
  let seen = 0, placed = false, caret = 0;
  const place = () => {
    if (placed) return;
    next.push(...insert);
    caret = partsLength(next);
    placed = true;
  };
  for (const part of parts) {
    const size = part.type === "text" ? part.value.length : CHIP;
    if (!placed && offset <= seen) place();
    if (!placed && part.type === "text" && offset < seen + size) {
      const at = offset - seen;
      if (at) next.push({ type: "text", value: part.value.slice(0, at) });
      place();
      if (at < part.value.length) next.push({ type: "text", value: part.value.slice(at) });
    } else if (!placed && part.type === "quote" && offset < seen + size) {
      place();
      next.push(part);
    } else next.push(part);
    seen += size;
  }
  if (!placed) place();
  return { parts: compact(next), caret };
}

export function compact(parts: DraftPart[]): DraftPart[] {
  const next: DraftPart[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (!part.value) continue;
      const last = next.at(-1);
      if (last?.type === "text") last.value += part.value;
      else next.push({ type: "text", value: part.value });
    } else next.push(part);
  }
  return next;
}

export function sliceParts(parts: readonly DraftPart[], from: number, to: number): DraftPart[] {
  const next: DraftPart[] = [];
  let seen = 0;
  for (const part of parts) {
    const size = part.type === "text" ? part.value.length : CHIP;
    const start = Math.max(from, seen), end = Math.min(to, seen + size);
    if (start < end) {
      if (part.type === "text") next.push({ type: "text", value: part.value.slice(start - seen, end - seen) });
      else next.push(part);
    }
    seen += size;
  }
  return compact(next);
}

export function replaceRange(parts: DraftPart[], from: number, to: number, insert: DraftPart[]): { parts: DraftPart[]; caret: number } {
  const start = Math.max(0, Math.min(from, to)), end = Math.max(from, to);
  const before = sliceParts(parts, 0, start), after = sliceParts(parts, end, partsLength(parts));
  const next = compact([...before, ...insert, ...after]);
  return { parts: next, caret: partsLength(before) + partsLength(insert) };
}

const flashes = new WeakMap<Element, number>();

export function revealQuoteSource(doc: Document, source: QuoteSource | undefined, excerpt: string, origin?: Element | null): boolean {
  const needle = (source?.excerpt || excerpt).replace(/\s+/g, " ").trim();
  const match = (el: Element) => {
    if (!needle) return true;
    const hay = (el.textContent ?? "").replace(/\s+/g, " ");
    return hay.includes(needle);
  };
  let target: Element | undefined;
  if (source?.threadId) {
    const card = doc.querySelector(`[data-comment-id="${CSS.escape(source.threadId)}"]`);
    if (card) {
      const expand = card.querySelector<HTMLButtonElement>(".miao-fold-replies");
      expand?.click();
    }
  }
  if (source?.messageId) {
    const scoped = source.threadId
      ? doc.querySelector(`[data-comment-id="${CSS.escape(source.threadId)}"] [data-miao-message="${CSS.escape(source.messageId)}"]`)
      : undefined;
    const el = scoped ?? doc.querySelector(`[data-miao-message="${CSS.escape(source.messageId)}"]`);
    if (!el && !source.threadId) {
      const chat = origin?.closest(".miao-chat") ?? doc.querySelector(".miao-chat");
      const detail = { messageId: source.messageId, found: false };
      chat?.dispatchEvent(new CustomEvent("miao-reveal-message", { detail }));
      if (!detail.found) return false;
      const retry = (remaining: number) => doc.defaultView?.requestAnimationFrame(() => {
        const row = chat?.querySelector(`[data-miao-message="${CSS.escape(detail.messageId)}"]`);
        if (row) flashQuote(doc, row);
        else if (remaining > 1) retry(remaining - 1);
      });
      retry(2);
      return true;
    }
    if (!el) return false;
    target = el;
  } else if (source?.threadId) {
    const card = doc.querySelector(`[data-comment-id="${CSS.escape(source.threadId)}"]`);
    if (!card) return false;
    target = card;
  } else if (needle) {
    const root = origin?.closest(".miao-chat, .miao-comment-card") ?? doc;
    const row = origin?.closest("[data-miao-message]");
    const hits = [...root.querySelectorAll("[data-miao-message]")].filter(el => {
      if (row && !(el.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      return [...el.querySelectorAll(".miao-markdown, .miao-prose")].some(body =>
        !body.querySelector(".miao-sent-quote") && match(body));
    });
    if (hits.length !== 1) return false;
    target = hits[0];
  }
  if (!target) return false;
  flashQuote(doc, target);
  return true;
}

function flashQuote(doc: Document, target: Element) {
  target.scrollIntoView({ block: "nearest", inline: "nearest" });
  target.classList.add("miao-quote-flash");
  const win = doc.defaultView;
  const previous = flashes.get(target);
  if (previous) win?.clearTimeout(previous);
  flashes.set(target, win?.setTimeout(() => {
    target.classList.remove("miao-quote-flash");
    flashes.delete(target);
  }, 1200) ?? 0);
}
