import { editsWithOffsets } from "./lineDiff";
import type { AnchorStatus, AnchorTarget, Range, TextAnchor } from "./types";
const CONTEXT = 64;
export type ResolvedAnchor = { status: AnchorStatus; range?: Range };
export function documentAnchor(): TextAnchor {
  return { quote: "", prefix: "", suffix: "", offsetHint: 0, status: "anchored", target: "document" };
}
export function makeAnchor(text: string, { from, to }: Range, target?: AnchorTarget): TextAnchor | undefined {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > text.length || from >= to) return;
  const boundary = (i: number) => /[\uDC00-\uDFFF]/.test(text.charAt(i));
  if (boundary(from) || boundary(to)) return;
  return { ...(target ? { target } : {}), quote: text.slice(from, to), prefix: Array.from(text.slice(Math.max(0, from - CONTEXT * 2), from)).slice(-CONTEXT).join(""),
    suffix: Array.from(text.slice(to, to + CONTEXT * 2)).slice(0, CONTEXT).join(""), offsetHint: from, status: "anchored" };
}

/**
 * Zero-width slash / caret insertion: empty quote with nearby prefix/suffix so
 * scratch context.json resolves to a concrete point instead of orphaned EOF drift.
 */
export function insertionAnchor(text: string, at: number, target: AnchorTarget = "body"): TextAnchor {
  const pos = Math.min(Math.max(0, Math.floor(at)), Math.max(0, text.length));
  return {
    ...(target ? { target } : {}),
    quote: "",
    prefix: Array.from(text.slice(Math.max(0, pos - CONTEXT * 2), pos)).slice(-CONTEXT).join(""),
    suffix: Array.from(text.slice(pos, pos + CONTEXT * 2)).slice(0, CONTEXT).join(""),
    offsetHint: pos,
    status: "anchored"
  };
}

type PlainProjection = { text: string; offsets: number[]; ends: number[] };

function project(visit: (emit: (value: string, offset: number) => void) => void): PlainProjection {
  const chars: string[] = [], offsets: number[] = [], ends: number[] = [];
  visit((value, offset) => {
    for (let i = 0; i < value.length; i++) {
      const char = value[i]!, at = offset + i;
      if (/\s/.test(char)) {
        if (!chars.length) continue;
        if (chars.at(-1) === " ") { ends[ends.length - 1] = at + 1; continue; }
        chars.push(" ");
      } else chars.push(char);
      offsets.push(at); ends.push(at + 1);
    }
  });
  if (chars.at(-1) === " ") { chars.pop(); offsets.pop(); ends.pop(); }
  return { text: chars.join(""), offsets, ends };
}

export function projectPlainText(text: string): PlainProjection {
  return project(emit => emit(text, 0));
}

// A searchable projection, not a Markdown renderer. It preserves positions in
// the actual note and skips syntax that does not contribute visible text.
export function projectMarkdown(markdown: string): PlainProjection {
  return project(emit => {
    const inline = (value: string, offset: number) => {
      const token = /\\([\p{P}\p{S}])|(!?)\[\[([^\]\n]+)\]\]|(!?)\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)|(`+)([^`]+)\6|(\*{1,3}|_{1,3}|~~|==)(?=\S)(.+?)(?<=\S)\8/gdu;
      let end = 0;
      for (const match of value.matchAll(token)) {
        const start = match.index;
        emit(value.slice(end, start), offset + end);
        const groups = match.indices!;
        if (match[1]) emit(match[1], offset + groups[1]![0]);
        else if (match[3] && !match[2]) {
          const pipe = match[3].lastIndexOf("|") + 1;
          emit(match[3].slice(pipe), offset + groups[3]![0] + pipe);
        } else if (match[5] && !match[4]) inline(match[5], offset + groups[5]![0]);
        else if (match[7]) emit(match[7], offset + groups[7]![0]);
        else if (match[9]) inline(match[9], offset + groups[9]![0]);
        end = start + match[0].length;
      }
      emit(value.slice(end), offset + end);
    };
    const frontmatter = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(markdown)?.[0].length ?? 0;
    let offset = frontmatter, fence: string | undefined;
    for (const line of markdown.slice(frontmatter).split(/(?<=\n)/)) {
      const fenceMarker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fenceMarker && (!fence || (fenceMarker[0] === fence[0] && fenceMarker.length >= fence.length && /^[ \t]*(?:`+|~+)\s*$/.test(line)))) {
        fence = fence ? undefined : fenceMarker;
        emit(" ", offset);
      } else if (fence) emit(line, offset);
      else {
        const marker = /^(?:[ \t]*>[ \t]?)*(?:[ \t]*(?:#{1,6}[ \t]+|(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?))?/.exec(line)![0];
        const body = line.slice(marker.length).replace(/[ \t]+#{1,6}(?=[ \t]*(?:\r?\n)?$)/, "");
        if (/^[ \t]*(?:={2,}|-{3,}|\*{3,}|_{3,})[ \t]*(?:\r?\n)?$/.test(body)) emit(" ", offset);
        else inline(body, offset + marker.length);
      }
      offset += line.length;
    }
  });
}

// Prefer matching context over position. The optional hint disambiguates
// repeated visible matches whose nearby text is identical.
export function findPlainRange(text: string, quote: string, prefix: string, suffix: string, hint?: number): Range | undefined {
  if (!quote) return;
  let best: { from: number; score: number; distance: number } | undefined, tied = false;
  for (let from = text.indexOf(quote); from >= 0; from = text.indexOf(quote, from + 1)) {
    const to = from + quote.length;
    let score = 0;
    for (let i = 1; i <= prefix.length && text[from - i] === prefix[prefix.length - i]; i++) score++;
    for (let i = 0; i < suffix.length && text[to + i] === suffix[i]; i++) score++;
    const distance = hint == null ? 0 : Math.abs(from - hint);
    if (!best || score > best.score || (score === best.score && distance < best.distance)) {
      best = { from, score, distance }; tied = false;
    } else if (score === best.score && distance === best.distance) tied = true;
  }
  if (best && !tied) return { from: best.from, to: best.from + quote.length };
}

export function makeAnchorFromPlainSelection(markdown: string, quote: string, prefix: string, suffix: string,
  relativePosition?: number, projection = projectMarkdown(markdown)): TextAnchor | undefined {
  const plain = projectPlainText(quote).text;
  const left = prefix.replace(/\s+/g, " ").slice(-CONTEXT), right = suffix.replace(/\s+/g, " ").slice(0, CONTEXT);
  const range = findPlainRange(projection.text, plain, left, right,
    relativePosition == null ? undefined : relativePosition * projection.text.length);
  if (range) return makeAnchor(markdown, { from: projection.offsets[range.from]!, to: projection.ends[range.to - 1]! });
  // Literal selections still work for syntax that the projection does not model.
  const exact = findPlainRange(markdown, quote, prefix.slice(-CONTEXT), suffix.slice(0, CONTEXT));
  return exact && makeAnchor(markdown, exact);
}
export function resolveAnchor(anchor: TextAnchor, text: string): ResolvedAnchor {
  if (anchor.target === "document") return { status: "anchored" };
  const preferred = anchor.updatedQuote && anchor.updatedQuote !== anchor.quote ? [anchor.updatedQuote, anchor.quote] : [anchor.quote];
  for (const quote of preferred) {
    if (!quote) {
      // Empty quote = zero-width insertion (slash / EOF / blank line). Prefer a
      // prefix+suffix-validated caret; fall back to a clamped offsetHint so
      // context.json never reports orphaned for a legitimate insert point.
      const hint = Math.min(Math.max(0, anchor.offsetHint), text.length);
      if (!Number.isFinite(hint)) continue;
      const { prefix, suffix } = anchor;
      if (text.endsWith(prefix, hint) && text.startsWith(suffix, hint))
        return { status: "anchored", range: { from: hint, to: hint } };
      // A change above the caret can truncate the left context. Prefer a
      // complete pair, then the nearest intact side, finally the old offset.
      let at = hint, best = 0, distance = Infinity;
      for (const [part, shift] of [[prefix, prefix.length], [suffix, 0]] as const) {
        if (!part) continue;
        for (let i = text.indexOf(part); i >= 0; i = text.indexOf(part, i + 1)) {
          const pos = i + shift;
          const score = (text.endsWith(prefix, pos) ? prefix.length : 0) +
            (text.startsWith(suffix, pos) ? suffix.length : 0);
          const delta = Math.abs(pos - hint);
          if (score > best || (score === best && delta < distance)) {
            at = pos;
            best = score;
            distance = delta;
          }
        }
      }
      return { status: "anchored", range: { from: at, to: at } };
    }
    // Full context at the exact hint has the maximum score at distance 0, so no
    // other occurrence can beat or tie it. Skip scanning the whole note.
    const hint = anchor.offsetHint;
    if (Number.isInteger(hint) && hint >= 0 && hint + quote.length <= text.length && text.startsWith(quote, hint) &&
        hint >= anchor.prefix.length && text.startsWith(anchor.prefix, hint - anchor.prefix.length) &&
        text.startsWith(anchor.suffix, hint + quote.length))
      return { status: quote === anchor.quote ? "anchored" : "updatedByAgent", range: { from: hint, to: hint + quote.length } };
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
    if (best) return { status: quote === anchor.quote ? "anchored" : "updatedByAgent",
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
  let range = { from: map(old.from, false), to: map(old.to, true) };
  const wholeTitle = anchor.target === "title" && old.from === 0 && old.to === before.length;
  // A line hunk can span unrelated edits on both sides of the same quote.
  // Only narrow within that hunk, never to an unchanged duplicate elsewhere.
  const quote = before.slice(old.from, old.to);
  if (!wholeTitle && quote && range.to - range.from > quote.length) {
    const hunk = edits.find(edit => edit.from <= old.from && old.to <= edit.to);
    if (hunk) {
      const left = before.slice(hunk.from, hunk.to);
      const at = hunk.text.indexOf(quote);
      if (at >= 0 && at === hunk.text.lastIndexOf(quote) && left.indexOf(quote) === left.lastIndexOf(quote)) {
        range = { from: range.from + at, to: range.from + at + quote.length };
      }
    }
  }
  const updated = (wholeTitle ? undefined : makeAnchor(after, range, anchor.target)) ??
    (anchor.target === "title" ? makeAnchor(after, { from: 0, to: after.length }, "title") : undefined);
  if (updated?.quote === anchor.quote) return updated;
  return updated ? { ...updated, quote: anchor.quote, updatedQuote: updated.quote, status: "updatedByAgent" }
    : { ...anchor, updatedQuote: undefined, status: "orphaned", offsetHint: range.from };
}
