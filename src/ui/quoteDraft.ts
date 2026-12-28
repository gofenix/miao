import { tr } from "../i18n";
export type QuoteSource = { messageId: string; threadId?: string; excerpt: string };
/** `pasted` marks a folded long paste, which is sent verbatim. */
export type QuoteChip = { id: string; text: string; comment: string; source?: QuoteSource; pasted?: true };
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
  let afterQuote = false;
  const ensureBreak = () => {
    if (!out) return;
    if (out.endsWith("\n\n")) return;
    out += out.endsWith("\n") ? "\n" : "\n\n";
  };
  const append = (value: string) => {
    if (!value) return;
    if (afterQuote && out && !out.endsWith("\n") && !value.startsWith("\n")) out += "\n\n";
    out += value;
    afterQuote = false;
  };
  for (const part of parts) {
    if (part.type === "text") {
      append(part.value.replace(/\r\n?/g, "\n"));
      continue;
    }
    const chip = chips.get(part.id);
    if (!chip?.text.trim()) continue;
    if (chip.pasted) { append(chip.text.replace(/\r\n?/g, "\n")); continue; }
    ensureBreak();
    out += quoteMarkdown(chip.text);
    if (chip.comment.trim()) {
      out += "\n\n" + chip.comment.replace(/\r\n?/g, "\n").trim();
    }
    afterQuote = true;
  }
  return out;
}

export function lineCount(text: string): number {
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").length;
}

export function isLongPaste(text: string): boolean {
  return !!text.trim() && (text.length >= 1000 || lineCount(text) >= 12);
}

export function pasteCount(text: string): string {
  const lines = documentName(text) ? Math.max(1, lineCount(text.trim()) - 3) : lineCount(text);
  return tr(`${lines} 行`, lines === 1 ? "1 line" : `${lines} lines`);
}

const DOCUMENT_HEAD = /^\n*(?:附件：|Attachment: )([^\n]+)\n(`{3,})[\w-]*\n/;

/** Fenced file blocks added as folded pastes. */
export function documentBlock(name: string, extension: string, body: string): string {
  let longest = 2;
  for (const run of body.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(longest + 1);
  const label = name.replace(/[\r\n`]/g, " ");
  return `\n\n${tr("附件：", "Attachment: ")}${label}\n${fence}${extension}\n${body}${body.endsWith("\n") ? "" : "\n"}${fence}\n\n`;
}

export function documentName(text: string): string | undefined {
  return /^\n*(?:附件：|Attachment: )/.test(text) ? DOCUMENT_HEAD.exec(text)?.[1] : undefined;
}

/** Ranges of fenced file blocks inside a message. */
export function documentRanges(text: string): { from: number; to: number }[] {
  if (!text.includes("附件：") && !text.includes("Attachment: ")) return [];
  const ranges: { from: number; to: number }[] = [];
  const head = /(?:^|\n)(?:附件：|Attachment: )[^\n]+\n(`{3,})[\w-]*\n/g;
  for (let match = head.exec(text); match; match = head.exec(text)) {
    const close = "\n" + match[1];
    const end = text.indexOf(close, head.lastIndex - 1);
    if (end < 0) break;
    ranges.push({ from: match.index, to: end + close.length });
    head.lastIndex = end + close.length;
  }
  return ranges;
}

export function withoutDocuments(text: string): string {
  const ranges = documentRanges(text);
  if (!ranges.length) return text;
  let out = "", at = 0;
  for (const range of ranges) { out += text.slice(at, range.from) + "\n"; at = range.to; }
  return out + text.slice(at);
}

export function pastePreview(text: string): string {
  return chipLabel(documentName(text) ?? text.slice(0, 200), 60);
}

/** Text used for caret-boundary checks, with each chip occupying one offset. */
export function offsetText(parts: readonly DraftPart[]): string {
  return parts.map(part => part.type === "text" ? part.value : "\uFFFC").join("");
}

export function atLineEdge(text: string, from: number, to: number, up: boolean): boolean {
  if (from !== to) return false;
  return up ? !text.slice(0, from).includes("\n") : !text.slice(from).includes("\n");
}

export type HistoryStep<E, S> = { entry: E } | { restore: S } | "stay";

/** Walks sent messages oldest-last and keeps the unsent draft to restore. */
export class HistoryCursor<E, S> {
  private entries: readonly E[] = [];
  private index = 0;
  saved?: S;
  /** Caret left by the last step, so repeated presses keep walking. */
  anchor = -1;
  get active(): boolean { return this.saved !== undefined; }
  reset(): void { this.saved = undefined; this.entries = []; this.anchor = -1; }
  step(up: boolean, load: () => readonly E[], save: () => S): HistoryStep<E, S> | undefined {
    if (!this.active) {
      if (!up) return;
      const entries = load();
      if (!entries.length) return;
      this.entries = entries;
      this.saved = save();
      this.index = entries.length - 1;
      return { entry: entries[this.index]! };
    }
    if (up) {
      if (this.index === 0) return "stay";
      return { entry: this.entries[--this.index]! };
    }
    if (this.index < this.entries.length - 1) return { entry: this.entries[++this.index]! };
    const restore = this.saved!;
    this.reset();
    return { restore };
  }
}

export type Fold = { id: string; at: number; text: string };
export type FoldedText = { visible: string; folds: Fold[] };

export function unfoldText({ visible, folds }: FoldedText): string {
  let out = "", at = 0;
  for (const fold of folds) {
    out += visible.slice(at, fold.at) + fold.text;
    at = fold.at;
  }
  return out + visible.slice(at);
}

export function refoldText(state: FoldedText, next: string): FoldedText {
  const prev = state.visible;
  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
  let endPrev = prev.length, endNext = next.length;
  while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) { endPrev--; endNext--; }
  const delta = next.length - prev.length;
  return { visible: next, folds: state.folds.map(fold => ({ ...fold,
    at: fold.at <= start ? fold.at : fold.at >= endPrev ? fold.at + delta : start })) };
}

export type CodeToken = { from: number; to: number; kind: "code" | "fence" | "comment" | "string" | "number" | "keyword" | "function" };

const KEYWORDS = new Set(("as async await break case catch class const continue def default do elif else enum export extends false finally fn for from func function if import in interface is let match new nil none null package pass pub return self static struct super switch this throw true try type typeof var void while with yield").split(" "));
const TOKEN = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g;

/** Lightweight ranges for fenced and inline code. Ranges are ordered and disjoint. */
export function codeTokens(text: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  if (text.length > 20000 || !/[`~]/.test(text)) return tokens;
  const push = (from: number, to: number, kind: CodeToken["kind"]) => { if (to > from) tokens.push({ from, to, kind }); };
  const body = (from: number, to: number, fenced: boolean) => {
    const source = text.slice(from, to);
    let at = 0;
    TOKEN.lastIndex = 0;
    for (let match = TOKEN.exec(source); match; match = TOKEN.exec(source)) {
      const [value, comment, string, number, word] = match;
      const kind: CodeToken["kind"] | undefined = comment ? (fenced ? "comment" : undefined)
        : string ? "string" : number ? "number"
        : word && KEYWORDS.has(word) ? "keyword"
        : word && source[match.index + value.length] === "(" ? "function" : undefined;
      if (!kind) continue;
      push(from + at, from + match.index, "code");
      push(from + match.index, from + match.index + value.length, kind);
      at = match.index + value.length;
    }
    push(from + at, to, "code");
  };
  const inline = (from: number, to: number) => {
    const pattern = /`([^`\n]+)`/g;
    const source = text.slice(from, to);
    for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
      const start = from + match.index, end = start + match[0].length;
      push(start, start + 1, "fence");
      body(start + 1, end - 1, false);
      push(end - 1, end, "fence");
    }
  };
  const fence = /^ {0,3}(`{3,}|~{3,})[^\n]*$/gm;
  let at = 0;
  for (let open = fence.exec(text); open; open = fence.exec(text)) {
    inline(at, open.index);
    const head = open.index + open[0].length;
    push(open.index, head, "fence");
    const marker = open[1]!;
    const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`, "gm");
    close.lastIndex = Math.min(text.length, head + 1);
    const end = head < text.length ? close.exec(text) : null;
    if (!end) { body(head, text.length, true); return tokens; }
    body(head, end.index, true);
    at = end.index + end[0].length;
    push(end.index, at, "fence");
    fence.lastIndex = at;
  }
  inline(at, text.length);
  return tokens;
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
  const fenced = new Set<number>();
  const joined = lines.join("\n");
  let line = 0, offset = 0;
  for (const range of documentRanges(joined)) {
    while (offset < range.from) offset += lines[line++]!.length + 1;
    for (let i = line, at = offset; i < lines.length && at < range.to; at += lines[i++]!.length + 1) fenced.add(i);
  }
  const quoted = (i: number) => !fenced.has(i) && /^>(?: |$)/.test(lines[i]!);
  for (let i = 0; i < lines.length; ) {
    if (quoted(i)) {
      const quote: string[] = [];
      while (i < lines.length && quoted(i)) quote.push(lines[i++]!.replace(/^>(?: |$)/, ""));
      blocks.push({ type: "quote", text: quote.join("\n") });
      if (lines[i] === "") i++;
      continue;
    }
    const start = i;
    while (i < lines.length && !quoted(i)) i++;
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
