import { makeAnchor, resolveAnchor } from "./anchorEngine";
import { editsWithOffsets } from "./lineDiff";
import type { Range } from "./types";

// Map the submitted selection, never the caret the user moved to while waiting.
export function mapSubmittedRange(before: string, after: string, range: Range): Range | undefined {
  const { from, to } = range;
  if (from < 0 || from > to || to > before.length) return;
  if (before === after) return range;
  const anchor = makeAnchor(before, range);
  const exact = anchor && resolveAnchor(anchor, after).range;
  if (exact && before.indexOf(anchor.quote) === before.lastIndexOf(anchor.quote) &&
    after.indexOf(anchor.quote) === after.lastIndexOf(anchor.quote)) return exact;

  let start = from, end = to;
  for (const edit of editsWithOffsets(before, after)) {
    const delta = edit.text.length - (edit.to - edit.from);
    if (edit.to <= from) { start += delta; end += delta; continue; }
    if (edit.from >= to) break;
    // Never widen a deleted selection to an unrelated replacement paragraph.
    if (from === to) {
      // A single line hunk may include separate edits on both sides of a caret.
      // Recover it only from an unambiguous stretch straddling the original point.
      for (let width = Math.min(64, from, before.length - from); width > 0; width--) {
        const context = before.slice(from - width, from + width);
        const at = after.indexOf(context);
        if (at < 0) continue;
        if (at !== after.lastIndexOf(context) || before.indexOf(context) !== before.lastIndexOf(context)) return;
        return { from: at + width, to: at + width };
      }
      return;
    }
    if (edit.from < from || edit.to > to) return;
    end += delta;
  }
  if (from !== to && (start >= end || (!after.slice(start, end).trim() && before.slice(from, to).trim()))) return;
  return { from: start, to: end };
}
