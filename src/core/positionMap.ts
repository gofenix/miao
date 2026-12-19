import type { Range } from "./types";

/** One contiguous replacement, matching CM6 change mapping semantics. */
export type TextChange = { from: number; to: number; insert: string };

export function mapPos(pos: number, change: TextChange, assoc = 1): number {
  if (pos < change.from || (pos === change.from && assoc < 0)) return pos;
  if (pos > change.to || (pos === change.to && assoc > 0 && change.from !== change.to)) {
    return pos + change.insert.length - (change.to - change.from);
  }
  return change.from + (assoc < 0 ? 0 : change.insert.length);
}

export function mapRange(range: Range, change: TextChange): Range | undefined {
  // Fully deleted content has no remaining collaborator mark.
  if (range.from < range.to && change.from <= range.from && change.to >= range.to && !change.insert) return;
  const from = mapPos(range.from, change, 1);
  const to = mapPos(range.to, change, -1);
  if (to < from) return;
  if (range.from < range.to && from === to && change.from <= range.from && change.to >= range.to) return;
  return { from, to };
}

export function mapRangeThrough(range: Range, changes: TextChange[]): Range | undefined {
  let current: Range | undefined = range;
  for (const change of changes) {
    if (!current) return;
    current = mapRange(current, change);
  }
  return current;
}

/**
 * Map a zero-width insertion point; sticks to nearby text instead of vanishing on deletes.
 * Default assoc=-1 matches CM6 Decoration.widget({ side: -1 }): typing / Enter at the
 * same point stays after the anchor so block/task marks do not chase the caret.
 */
export function mapPoint(pos: number, changes: TextChange[], assoc = -1): number {
  let current = pos;
  for (const change of changes) current = mapPos(current, change, assoc);
  return Math.max(0, current);
}

export function rangesOverlap(a: Range, b: Range): boolean {
  if (a.from === a.to && b.from === b.to) return a.from === b.from;
  if (a.from === a.to) return b.from < a.from && a.from < b.to;
  if (b.from === b.to) return a.from < b.from && b.from < a.to;
  return a.from < b.to && b.from < a.to;
}

/** Empty-line `/` only: blank line, caret at end of a lone `/`. */
export function emptyLineSlash(doc: string, pos: number): { lineFrom: number; lineTo: number } | undefined {
  if (pos < 1 || doc[pos - 1] !== "/") return;
  let lineFrom = pos - 1;
  while (lineFrom > 0 && doc[lineFrom - 1] !== "\n") lineFrom--;
  let lineTo = pos;
  while (lineTo < doc.length && doc[lineTo] !== "\n") lineTo++;
  const line = doc.slice(lineFrom, lineTo);
  if (line !== "/") return;
  return { lineFrom, lineTo };
}

export function lineBounds(doc: string, pos: number): Range {
  let from = pos;
  while (from > 0 && doc[from - 1] !== "\n") from--;
  let to = pos;
  while (to < doc.length && doc[to] !== "\n") to++;
  return { from, to };
}

export function inFencedCode(doc: string, pos: number): boolean {
  let fence: string | undefined;
  let offset = 0;
  for (const line of doc.split(/(?<=\n)/)) {
    const inside = !!fence;
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length && /^[ \t]*(?:`+|~+)\s*$/.test(line)))) {
      fence = fence ? undefined : marker;
    }
    const next = offset + line.length;
    if (pos >= offset && pos < next) return inside;
    offset = next;
  }
  return false;
}

/** Mid-token `/` in paths, URLs, and words must stay untouched. */
export function looksLikePathOrUrlSlash(doc: string, slashAt: number): boolean {
  const before = doc[slashAt - 1];
  if (!before || before === "\n" || before === " " || before === "\t") return false;
  return true;
}
