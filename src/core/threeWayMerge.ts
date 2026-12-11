import { hunks, lines, type LineHunk } from "./lineDiff";
export type MergeResult =
  | { kind: "clean"; text: string; autoMerged: boolean }
  | { kind: "conflict"; base: string; current: string; proposed: string };
function overlaps(a: LineHunk, b: LineHunk): boolean {
  if (a.from === a.to && b.from === b.to) return a.from === b.from;
  if (a.from === a.to) return b.from < a.from && a.from < b.to;
  if (b.from === b.to) return a.from < b.from && b.from < a.to;
  return a.from < b.to && b.from < a.to;
}
export function threeWayMerge(base: string, current: string, proposed: string): MergeResult {
  if (base === current) return { kind: "clean", text: proposed, autoMerged: false };
  if (base === proposed || current === proposed) return { kind: "clean", text: current, autoMerged: false };
  const ours = hunks(base, current);
  const theirs = hunks(base, proposed);
  const pending = [...ours];
  let cursor = 0;
  for (const edit of theirs) {
    while (cursor < ours.length && ours[cursor]!.to < edit.from) cursor++;
    let matched = false;
    for (let i = cursor; i < ours.length && ours[i]!.from <= edit.to; i++) {
      const existing = ours[i]!;
      if (!overlaps(existing, edit)) continue;
      if (existing.from !== edit.from || existing.to !== edit.to || existing.lines.join("") !== edit.lines.join("")) {
        return { kind: "conflict", base, current, proposed };
      }
      matched = true;
    }
    if (!matched) pending.push(edit);
  }
  const source = lines(base);
  const output: string[] = [];
  cursor = 0;
  for (const edit of pending.sort((a, b) => a.from - b.from || a.to - b.to)) {
    output.push(source.slice(cursor, edit.from).join(""), edit.lines.join(""));
    cursor = edit.to;
  }
  return { kind: "clean", text: output.join("") + source.slice(cursor).join(""), autoMerged: true };
}
