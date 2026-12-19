import { diffArrays } from "diff";
import type { Range } from "./types";
export type LineChange = { kind: "equal" | "add" | "remove"; lines: string[] };
export type LineHunk = { from: number; to: number; lines: string[] };
// Keep each line terminator, including CRLF and the distinction between a final
// newline and an unterminated line, so applying a diff reproduces exact text.
export function lines(text: string): string[] { return text.match(/[^\n]*\n|[^\n]+$/g) ?? []; }
export function lineDiff(before: string, after: string): LineChange[] {
  const left = lines(before), right = lines(after);
  const diff = diffArrays(left, right, { timeout: 750 });
  if (!diff) return [{ kind: "remove", lines: left }, { kind: "add", lines: right }].filter(change => change.lines.length) as LineChange[];
  return diff.map(change => ({ kind: change.added ? "add" : change.removed ? "remove" : "equal", lines: change.value }));
}
export function hunks(before: string, after: string): LineHunk[] {
  const result: LineHunk[] = [];
  let position = 0;
  let pending: LineHunk | undefined;
  for (const change of lineDiff(before, after)) {
    if (change.kind === "equal") {
      if (pending) result.push(pending);
      pending = undefined;
      position += change.lines.length;
    } else {
      pending ??= { from: position, to: position, lines: [] };
      if (change.kind === "remove") { position += change.lines.length; pending.to = position; }
      else pending.lines.push(...change.lines);
    }
  }
  if (pending) result.push(pending);
  return result;
}
/** Apply line hunks (from/to in base line indexes) onto base text. */
export function applyHunks(base: string, edits: LineHunk[]): string {
  const source = lines(base);
  const output: string[] = [];
  let cursor = 0;
  for (const edit of [...edits].sort((a, b) => a.from - b.from || a.to - b.to)) {
    output.push(source.slice(cursor, edit.from).join(""), edit.lines.join(""));
    cursor = edit.to;
  }
  return output.join("") + source.slice(cursor).join("");
}
export function diffStats(before: string, after: string): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const change of lineDiff(before, after)) {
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
  let offset = 0;
  const ends = [0, ...lines(before).map(line => offset += line.length)];
  return hunks(before, after).map(hunk => {
    const from = ends[hunk.from]!, to = ends[hunk.to]!;
    const edit = minimalEdit(before.slice(from, to), hunk.lines.join(""));
    return { from: from + edit.from, to: from + edit.to, text: edit.text };
  });
}
