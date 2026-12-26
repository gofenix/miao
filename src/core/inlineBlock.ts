import { tr } from "../i18n";
import { diffChars } from "diff";
import { editsWithOffsets, minimalEdit } from "./lineDiff";
import { mapPoint, mapRange, mapPos, type TextChange } from "./positionMap";
import type { Range } from "./types";

export const titleError = () => tr("行内写作只能修改当前笔记正文。如需改标题，可以直接在标题栏改，或在对话里继续说。", "Inline writing can only edit the note body. Edit the title directly or ask in chat.");

// Offsets belong to the immutable dispatch snapshot. Prefix and suffix must
// not overlap, even when both contain the same text.
export function blockText(base: string, proposed: string, block: Range): string | undefined {
  const { from, to } = block;
  const end = proposed.length - (base.length - to);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > base.length ||
      end < from || !proposed.startsWith(base.slice(0, from)) || !proposed.endsWith(base.slice(to))) return;
  return proposed.slice(from, end);
}

// Replacing a boundary character is an edit inside the block. Typing just
// before or after it is not. Empty blocks use the widget's left association.
export function mapBlock(block: Range, changes: TextChange[]): Range {
  for (const change of changes) {
    if (change.from < change.to && change.from >= block.from && change.to <= block.to) {
      block = { from: block.from, to: block.to + change.insert.length - (change.to - change.from) };
    } else {
      const mapped = block.from !== block.to && mapRange(block, change);
      const at = mapped ? mapped.from : mapPoint(block.from, [change], -1);
      block = mapped || { from: at, to: at };
    }
  }
  return block;
}

// When no editor transaction was available (background notes, recovered
// drafts), rebase just the block. Never search for another copy of its text.
export function currentBlock(base: string, current: string, block: Range, confirmed = false): Range | undefined {
  if (base === current) return block;
  const edit = minimalEdit(base, current);
  // Repeated text can make an insertion/deletion equally valid at several
  // positions. A right-biased diff must not transfer ownership to another copy.
  if (!edit.text || edit.from === edit.to) {
    let left = edit.from;
    while (left > 0 && base[left - 1 + edit.to - edit.from] === current[left - 1 + edit.text.length]) left--;
    if (left < edit.from && left < block.to && edit.to >= block.from) return;
  }
  const changes = focusChanges(base, current, block, edit);
  for (const { from, to } of changes) {
    if (from === to && from === block.from && from === block.to) return;
    if (to <= block.from || from >= block.to) continue;
    if (!confirmed || from < block.from || to > block.to) return;
  }
  return mapBlock(block, changes.reverse());
}

// Never tokenize an entire note to locate two distant edits. Refine small
// spans as a whole (including edits entirely before or after the focus).
function focusChanges(before: string, after: string, block: Range, span = minimalEdit(before, after)): TextChange[] {
  const limit = 4096;
  if (Math.max(span.to - span.from, span.text.length) <= limit) {
    const changes = charChanges(before, span);
    if (changes) return changes;
  }
  const edits = editsWithOffsets(before, after);
  const changes: TextChange[] = [];
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    const { from, to, text } = edit;
    // Refine only at the two focus boundaries. Repeated lines can produce
    // an insert/delete pair, so compare that pair together when it fits.
    const next = edits[i + 1];
    const crosses = (end: number) => (from <= block.from && end >= block.from) || (from <= block.to && end >= block.to);
    const pair = next && crosses(next.to) && next.to - from + text.length + next.text.length <= limit;
    if (pair || (edits.length > 1 && crosses(to) && Math.max(to - from, text.length) <= limit)) {
      const precise = charChanges(before, pair
        ? { from, to: next.to, text: text + before.slice(to, next.from) + next.text }
        : edit);
      if (precise) {
        changes.push(...precise);
        if (pair) i++;
        continue;
      }
    }
    // Very long unbroken lines have no line boundary to split on. If the
    // focus is unchanged in place, trim the two sides independently.
    if (from < block.from && block.from < block.to && to > block.to && text.length === to - from &&
        before.slice(block.from, block.to) === text.slice(block.from - from, block.to - from)) {
      for (const [start, end] of [[from, block.from], [block.to, to]] as const) {
        const part = minimalEdit(before.slice(start, end), text.slice(start - from, end - from));
        changes.push({ from: start + part.from, to: start + part.to, insert: part.text });
      }
    } else changes.push({ from, to, insert: text });
  }
  return changes;
}

function charChanges(base: string, edit: Range & { text: string }): TextChange[] | undefined {
  const parts = diffChars(base.slice(edit.from, edit.to), edit.text, { timeout: 8 });
  if (!parts) return;
  let pos = edit.from;
  const changes: TextChange[] = [];
  for (const part of parts) {
    if (part.added || part.removed) {
      let change = changes.at(-1);
      if (!change || change.to !== pos) changes.push(change = { from: pos, to: pos, insert: "" });
      if (part.added) change.insert += part.value;
      else change.to += part.value.length;
    }
    if (!part.added) pos += part.value.length;
  }
  return changes;
}

// Keep the selection as the focus even when the same turn changes other
// paragraphs. Never infer its position by searching for the replacement.
export function writtenRanges(before: string, after: string, block: Range) {
  if (before === after) return { range: block, changed: [], touched: false };
  const local = blockText(before, after, block);
  if (local !== undefined) {
    const range = { from: block.from, to: block.from + local.length };
    return { range, changed: [range], touched: true };
  }
  const changed: Range[] = [];
  let shift = 0, touched = false, range = block;
  // Line diffs can represent a replacement among repeated lines as an
  // insertion beside the focus and a deletion of its identical sibling.
  const changes = focusChanges(before, after, block);
  for (const change of changes) {
    const from = change.from + shift, to = change.to + shift;
    const next = { from, to, insert: change.insert };
    if (from === to ? from >= range.from && from <= range.to : from < range.to && to > range.from) {
      touched = true;
      range = { from: mapPos(range.from, next, -1), to: mapPos(range.to, next, 1) };
    } else {
      changed.push({ from, to: from + change.insert.length });
      range = mapBlock(range, [next]);
    }
    shift += change.insert.length - (to - from);
  }
  if (touched) changed.unshift(range);
  return { range, changed, touched };
}
