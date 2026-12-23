import { relocateRange } from "./relocateRange";
import { changedRanges } from "./appliedEdits";
import type { Range } from "./types";

/** One UTF-16 destination per contiguous line diff, in the written document. */
export function editLocations(before: string | null, after: string): Range[] {
  if (before === null) return [{ from: 0, to: after.length }];
  // changedRanges already groups adjacent changed lines and maps pure deletions
  // to the join point. An append after an unterminated line begins with its EOL.
  return changedRanges(before, after).map(({ from, to }) => {
    if (from < to && after[from] === "\r" && after[from + 1] === "\n") from++;
    if (from < to && after[from] === "\n") from++;
    return { from, to };
  });
}

// Locate an intact changed line (or a deletion seam) after unrelated edits.
// Never choose the nearest of several matches, even at the original offset.
export function locateEdit(before: string | null, after: string, current: string, index: number): Range | undefined {
  const lf = (text: string) => text.replace(/\r\n/g, "\n");
  const written = lf(after), live = lf(current);
  const target = editLocations(before === null ? null : lf(before), written)[index];
  if (!target || written === live) return target;
  return relocateRange(written, live, target);
}
