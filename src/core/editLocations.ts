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
