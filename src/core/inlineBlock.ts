import { diffChars } from "diff";
import { minimalEdit } from "./lineDiff";
import { mapPoint, mapRange, type TextChange } from "./positionMap";
import type { Range } from "./types";

export const outsideBlock = "行内写作只能修改当前选区或在光标处插入内容。若要修改其他位置或标题，请使用 Vault Chat。";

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
  const parts = diffChars(base.slice(edit.from, edit.to), edit.text, { timeout: 80 });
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
  for (const { from, to } of changes) {
    if (from === to && from === block.from && from === block.to) return;
    if (to <= block.from || from >= block.to) continue;
    if (!confirmed || from < block.from || to > block.to) return;
  }
  return mapBlock(block, changes.reverse());
}
