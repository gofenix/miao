import { diffArrays } from "diff";
import type { Range } from "./types";
export type LineChange = { kind: "equal" | "add" | "remove"; lines: string[] };
export type LineHunk = { from: number; to: number; lines: string[] };
// Keep each line terminator, including CRLF and the distinction between a final
// newline and an unterminated line, so applying a diff reproduces exact text.
export function lines(text: string): string[] {
  const result: string[] = [];
  let start = 0;
  for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
    result.push(text.slice(start, end + 1));
    start = end + 1;
  }
  if (start < text.length) result.push(text.slice(start));
  return result;
}
function diffLines(left: string[], right: string[]): LineChange[] {
  const diff = diffArrays(left, right, { timeout: 750 });
  if (!diff) return [{ kind: "remove", lines: left }, { kind: "add", lines: right }].filter(change => change.lines.length) as LineChange[];
  return diff.map(change => ({ kind: change.added ? "add" : change.removed ? "remove" : "equal", lines: change.value }));
}
export function lineDiff(before: string, after: string): LineChange[] {
  if (before === after) return before ? [{ kind: "equal", lines: lines(before) }] : [];
  return diffLines(lines(before), lines(after));
}
export function hunks(before: string, after: string): LineHunk[] {
  return before === after ? [] : hunksFromChanges(lineDiff(before, after));
}
export function hunksFromChanges(changes: readonly LineChange[]): LineHunk[] {
  const result: LineHunk[] = [];
  let position = 0;
  let pending: LineHunk | undefined;
  for (const change of changes) {
    if (change.kind === "equal") {
      if (pending) result.push(pending);
      pending = undefined;
      position += change.lines.length;
    } else {
      pending ??= { from: position, to: position, lines: [] };
      if (change.kind === "remove") { position += change.lines.length; pending.to = position; }
      else for (const line of change.lines) pending.lines.push(line);
    }
  }
  if (pending) result.push(pending);
  return result;
}
/** Apply line hunks (from/to in base line indexes) onto base text. */
export function applyHunks(base: string, edits: LineHunk[]): string {
  return applyHunksToLines(lines(base), edits).join("");
}
export function applyHunksToLines(source: readonly string[], edits: readonly LineHunk[]): string[] {
  const output: string[] = [];
  // Spreading into push can overflow the stack on very large notes.
  const append = (rows: readonly string[]) => { for (const row of rows) output.push(row); };
  let cursor = 0;
  for (const edit of [...edits].sort((a, b) => a.from - b.from || a.to - b.to)) {
    append(source.slice(cursor, edit.from));
    append(edit.lines);
    cursor = edit.to;
  }
  append(source.slice(cursor));
  return output;
}
export function diffStats(before: string, after: string): { added: number; removed: number } {
  return before === after ? { added: 0, removed: 0 } : statsFromChanges(lineDiff(before, after));
}
export function statsFromChanges(changes: readonly LineChange[]): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const change of changes) {
    if (change.kind === "add") added += change.lines.length;
    if (change.kind === "remove") removed += change.lines.length;
  }
  return { added, removed };
}
export function minimalEdit(before: string, after: string): Range & { text: string } {
  let from = 0;
  const size = Math.min(before.length, after.length);
  while (from < size && before.charCodeAt(from) === after.charCodeAt(from)) from++;
  const low = (s: string, index: number) => /[\uDC00-\uDFFF]/.test(s.charAt(index));
  if (from > 0 && (low(before, from) || low(after, from))) from--;
  let suffix = 0;
  while (suffix < size - from && before.charCodeAt(before.length - suffix - 1) === after.charCodeAt(after.length - suffix - 1)) suffix++;
  if (suffix && (low(before, before.length - suffix) || low(after, after.length - suffix))) suffix--;
  return { from, to: before.length - suffix, text: after.slice(from, after.length - suffix) };
}
export function editsWithOffsets(before: string, after: string): (Range & { text: string })[] {
  if (before === after) return [];
  const left = lines(before);
  let offset = 0;
  const ends = [0];
  for (const line of left) ends.push(offset += line.length);
  return hunksFromChanges(diffLines(left, lines(after))).map(hunk => {
    const from = ends[hunk.from]!, to = ends[hunk.to]!;
    const edit = minimalEdit(before.slice(from, to), hunk.lines.join(""));
    return { from: from + edit.from, to: from + edit.to, text: edit.text };
  });
}
