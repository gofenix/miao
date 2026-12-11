import { editsWithOffsets } from "./lineDiff";
import type { AnchorStatus, AnchorTarget, Range, TextAnchor } from "./types";
const CONTEXT = 64;
export type ResolvedAnchor = { status: AnchorStatus; range?: Range };
export function makeAnchor(text: string, { from, to }: Range, target?: AnchorTarget): TextAnchor | undefined {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > text.length || from >= to) return;
  const boundary = (i: number) => /[\uDC00-\uDFFF]/.test(text.charAt(i));
  if (boundary(from) || boundary(to)) return;
  return { ...(target ? { target } : {}), quote: text.slice(from, to), prefix: Array.from(text.slice(Math.max(0, from - CONTEXT * 2), from)).slice(-CONTEXT).join(""),
    suffix: Array.from(text.slice(to, to + CONTEXT * 2)).slice(0, CONTEXT).join(""), offsetHint: from, status: "anchored" };
}
export function resolveAnchor(anchor: TextAnchor, text: string): ResolvedAnchor {
  const preferred = anchor.updatedQuote ? [anchor.updatedQuote, anchor.quote] : [anchor.quote];
  for (const quote of preferred) {
    if (!quote) continue;
    let best: { from: number; score: number; distance: number } | undefined;
    let tied = false;
    for (let from = text.indexOf(quote); from >= 0; from = text.indexOf(quote, from + 1)) {
      const end = from + quote.length;
      let score = 0;
      for (let i = 1; i <= anchor.prefix.length && text[from - i] === anchor.prefix[anchor.prefix.length - i]; i++) score++;
      for (let i = 0; i < anchor.suffix.length && text[end + i] === anchor.suffix[i]; i++) score++;
      if (from >= anchor.prefix.length && text.startsWith(anchor.prefix, from - anchor.prefix.length)) score += CONTEXT;
      if (text.startsWith(anchor.suffix, end)) score += CONTEXT;
      const distance = Math.abs(from - anchor.offsetHint);
      if (!best || score > best.score || (score === best.score && distance < best.distance)) {
        best = { from, score, distance }; tied = false;
      } else if (score === best.score && distance === best.distance) tied = true;
    }
    if (tied) return { status: "ambiguous" };
    if (best) return { status: quote === anchor.updatedQuote ? "updatedByAgent" : "anchored",
      range: { from: best.from, to: best.from + quote.length } };
  }
  return { status: "orphaned" };
}
export function anchorAfterAgentEdit(anchor: TextAnchor, before: string, after: string): TextAnchor {
  const old = resolveAnchor(anchor, before).range;
  if (!old) return anchor;
  if (before === after) return anchor;
  const edits = editsWithOffsets(before, after);
  const map = (position: number, end: boolean) => {
    let shift = 0;
    for (const edit of edits) {
      if (position < edit.from || (position === edit.from && end)) break;
      if (position >= edit.to) shift += edit.text.length - (edit.to - edit.from);
      else return edit.from + shift + (end ? edit.text.length : 0);
    }
    return position + shift;
  };
  const range = { from: map(old.from, false), to: map(old.to, true) };
  const wholeTitle = anchor.target === "title" && old.from === 0 && old.to === before.length;
  const updated = (wholeTitle ? undefined : makeAnchor(after, range, anchor.target)) ??
    (anchor.target === "title" ? makeAnchor(after, { from: 0, to: after.length }, "title") : undefined);
  return updated ? { ...updated, quote: anchor.quote, updatedQuote: updated.quote, status: "updatedByAgent" }
    : { ...anchor, updatedQuote: undefined, status: "orphaned", offsetHint: range.from };
}
