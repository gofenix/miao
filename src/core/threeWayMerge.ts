import { tr } from "../i18n";
import { applyHunks, hunks, lines, type LineHunk } from "./lineDiff";
export type MergeResult =
  | { kind: "clean"; text: string; autoMerged: boolean }
  | { kind: "conflict"; base: string; current: string; proposed: string };
export type ConflictRegion = {
  /** 1-based inclusive line numbers in `current` for the conflict span. */
  currentFrom: number;
  currentTo: number;
  currentText: string;
  proposedText: string;
  baseText: string;
};
function overlaps(a: LineHunk, b: LineHunk): boolean {
  if (a.from === a.to && b.from === b.to) return a.from === b.from;
  if (a.from === a.to) return b.from < a.from && a.from < b.to;
  if (b.from === b.to) return a.from < b.from && b.from < a.to;
  return a.from < b.to && b.from < a.to;
}
function identical(a: LineHunk, b: LineHunk): boolean {
  return a.from === b.from && a.to === b.to && a.lines.join("") === b.lines.join("");
}
// Only complete empty lines at EOF can safely coexist with an independent append.
// Preserve the larger trailing blank count without duplicating shared blank lines.
function mergeAppend(a: string[], b: string[]): string[] | undefined {
  const blank = (line: string) => line === "\n" || line === "\r\n";
  const padding = a.every(blank) ? a : b.every(blank) ? b : undefined;
  if (!padding) return;
  const body = padding === a ? b : a;
  let end = body.length;
  while (end && blank(body[end - 1]!)) end--;
  if (!end) return a.length >= b.length ? a : b;
  if (!body[end - 1]!.endsWith("\n") || !body.some(line => /\S/.test(line))) return;
  // On mixed line endings keep the user's blank lines byte-for-byte.
  if (padding === a) return body.slice(0, Math.max(end, body.length - a.length)).concat(a);
  return body.concat(padding.slice(body.length - end));
}

// Keep the same boundary decision for automatic merge, conflict previews and manual resolution.
function mergeHunks(base: string, current: string, proposed: string) {
  const ours = hunks(base, current), theirs = hunks(base, proposed);
  const a = ours.at(-1), b = theirs.at(-1);
  if (a && b && a.from === a.to && b.from === b.to && a.from === b.from &&
      (!base || base.endsWith("\n")) && a.from === lines(base).length) {
    const merged = mergeAppend(a.lines, b.lines);
    if (merged) {
      ours.pop();
      theirs.pop();
      return { ours, theirs, tail: { ...a, lines: merged }, trim: a.lines.length };
    }
  }
  return { ours, theirs };
}
/** Map a base-line index through a side's hunks into that side's line index. */
function mapBaseLine(baseLine: number, side: LineHunk[], bias: "left" | "right", preview = false): number {
  let shift = 0;
  for (const edit of side) {
    // At a boundary, only a pure insertion has distinct left and right positions.
    if (edit.from > baseLine) break;
    if (edit.from === baseLine) {
      if (bias === "right" && edit.from === edit.to) shift += edit.lines.length;
      break;
    }
    const removed = edit.to - edit.from;
    const inserted = edit.lines.length;
    if (edit.to > baseLine) {
      // Interior of a multi-line hunk: keep sibling human lines when only part conflicts.
      const offset = baseLine - edit.from;
      if (removed === inserted) return edit.from + shift + offset;
      // Unequal lengths give no reliable correspondence inside this replacement.
      // A preview can include the whole hunk, but a write must never guess.
      if (preview) return edit.from + shift + (bias === "right" ? 0 : inserted);
      throw new Error(tr("冲突位置无法安全映射，未采用 AI。", "Could not safely locate the conflict. The AI edit was not applied."));
    }
    shift += inserted - removed;
  }
  return baseLine + shift;
}

/** Span occupied by a base hunk after it has been applied into `side`'s document. */
function hunkSpanIn(side: LineHunk[], hunk: LineHunk): { from: number; to: number } {
  const from = mapBaseLine(hunk.from, side, "left");
  if (hunk.from === hunk.to) return { from, to: from + hunk.lines.length };
  return { from, to: mapBaseLine(hunk.to, side, "left") };
}
// A follow-up may rephrase a draft instead of copying it verbatim.
// Only consider a revision complete when the confirmed write replaces the
// same spans. Edits elsewhere and partial revisions keep the draft available.
export function draftAddressed(base: string, proposed: string, before: string, after: string): boolean {
  const merge = threeWayMerge(base, after, proposed);
  if (merge.kind === "clean" && merge.text === after) return true;
  if (before === after) return false;
  const previous = hunks(base, before);
  const changes = new Set(hunks(before, after).map(h => h.from + ":" + h.to));
  let cursor = 0, shift = 0;
  return hunks(base, proposed).every(edit => {
    while (cursor < previous.length && previous[cursor]!.to <= edit.from && previous[cursor]!.from < edit.from) {
      const h = previous[cursor++]!;
      shift += h.lines.length - (h.to - h.from);
    }
    const h = previous[cursor];
    const from = edit.from + shift;
    if (h && h.from === edit.from && h.to === edit.to) return changes.has(from + ":" + (from + h.lines.length));
    // Adjacent changes can coalesce. Only map through equal-length replacements.
    if (h && h.from < edit.to && (h.to < edit.to || h.lines.length !== h.to - h.from)) return false;
    return changes.has(from + ":" + (edit.to + shift));
  });
}

export function threeWayMerge(base: string, current: string, proposed: string): MergeResult {
  if (base === current) return { kind: "clean", text: proposed, autoMerged: false };
  if (base === proposed || current === proposed) return { kind: "clean", text: current, autoMerged: false };
  const { ours, theirs, tail } = mergeHunks(base, current, proposed);
  const pending = [...ours];
  if (tail) pending.push(tail);
  let cursor = 0;
  for (const edit of theirs) {
    while (cursor < ours.length && ours[cursor]!.to < edit.from) cursor++;
    let matched = false;
    for (let i = cursor; i < ours.length && ours[i]!.from <= edit.to; i++) {
      const existing = ours[i]!;
      if (!overlaps(existing, edit)) continue;
      if (!identical(existing, edit)) return { kind: "conflict", base, current, proposed };
      matched = true;
    }
    if (!matched) pending.push(edit);
  }
  return { kind: "clean", text: applyHunks(base, pending), autoMerged: true };
}

/**
 * Resolve a known conflict by starting from the human document and applying
 * only AI hunks: non-overlapping ones always, overlapping ones only when
 * prefer === "theirs". Never wholesale-replaces the document with `proposed`.
 *
 * Important: human adjacent edits may be one LineHunk — we map base spans into
 * `current` so adopting AI on line A does not discard an unrelated human edit on B.
 * Same-point inserts replace the human span (never concatenate AI+human).
 * Unsafe mappings refuse rather than invent a merge.
 */
export function resolvePrefer(
  base: string, current: string, proposed: string, prefer: "theirs" | "ours"
): { text: string; autoMerged: boolean } {
  if (base === current) return { text: proposed, autoMerged: false };
  if (base === proposed || current === proposed) return { text: current, autoMerged: false };
  const clean = threeWayMerge(base, current, proposed);
  if (clean.kind === "clean") return { text: clean.text, autoMerged: clean.autoMerged };
  const { ours, theirs, tail, trim } = mergeHunks(base, current, proposed);
  // Work in current-line space so untouched human hunks stay put.
  let cur = lines(current);
  if (tail) cur = cur.slice(0, -trim).concat(tail.lines);
  // Apply from the bottom so earlier mapped indices stay valid.
  const plans: { from: number; to: number; lines: string[] }[] = [];
  for (const edit of theirs) {
    const conflicts = ours.filter(existing => overlaps(existing, edit) && !identical(existing, edit));
    if (conflicts.length && prefer === "ours") continue;
    if (!conflicts.length) {
      const same = ours.some(existing => overlaps(existing, edit) && identical(existing, edit));
      if (same) continue;
      const from = mapBaseLine(edit.from, ours, "right");
      const to = edit.from === edit.to ? from : mapBaseLine(edit.to, ours, "left");
      if (from > to || from < 0 || to > cur.length) {
        throw new Error(tr("冲突位置无法安全映射，未采用 AI。", "Could not safely locate the conflict. The AI edit was not applied."));
      }
      plans.push({ from, to, lines: edit.lines });
      continue;
    }
    // Same-point inserts: replace the human insert span (never concatenate AI+human).
    // Replacements: map only the AI edit's base span so adjacent human edits survive.
    if (edit.from === edit.to) {
      const inserts = conflicts.filter(item => item.from === item.to);
      if (!inserts.length) throw new Error(tr("同点插入冲突无法安全映射，未采用 AI。", "Both edits insert text at the same point. The AI edit was not applied."));
      const spans = inserts.map(item => hunkSpanIn(ours, item));
      const from = Math.min(...spans.map(span => span.from));
      const to = Math.max(...spans.map(span => span.to));
      if (from > to || from < 0 || to > cur.length) {
        throw new Error(tr("冲突位置无法安全映射，未采用 AI。", "Could not safely locate the conflict. The AI edit was not applied."));
      }
      plans.push({ from, to, lines: edit.lines });
      continue;
    }
    const from = mapBaseLine(edit.from, ours, "right");
    const to = mapBaseLine(edit.to, ours, "left");
    if (from > to || from < 0 || to > cur.length) {
      throw new Error(tr("冲突位置无法安全映射，未采用 AI。", "Could not safely locate the conflict. The AI edit was not applied."));
    }
    plans.push({ from, to, lines: edit.lines });
  }
  // Refuse overlapping planned replacements — safer than inventing an order.
  const ordered = [...plans].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i]!.from < ordered[i - 1]!.to) {
      throw new Error(tr("多处冲突互相重叠，未采用 AI。", "Conflicts overlap. The AI edit was not applied."));
    }
  }
  for (const plan of plans.sort((a, b) => b.from - a.from || b.to - a.to)) {
    cur = [...cur.slice(0, plan.from), ...plan.lines, ...cur.slice(plan.to)];
  }
  return { text: cur.join(""), autoMerged: true };
}

/** Human-readable conflict spans for UI (overlapping hunks only). */
export function conflictRegions(base: string, current: string, proposed: string): ConflictRegion[] {
  const { ours, theirs } = mergeHunks(base, current, proposed);
  const source = lines(base);
  const currentLines = lines(current);
  const proposedLines = lines(proposed);
  const regions: ConflictRegion[] = [];
  for (const edit of theirs) {
    const conflicts = ours.filter(existing => overlaps(existing, edit) && !identical(existing, edit));
    if (!conflicts.length) continue;
    const from = Math.min(edit.from, ...conflicts.map(item => item.from));
    const to = Math.max(edit.to, ...conflicts.map(item => item.to));
    // Exclude adjacent insertions from replacements, but show both inserted
    // spans when the conflict itself is a pair of same-point insertions.
    const startBias = from === to ? "left" : "right";
    const endBias = from === to ? "right" : "left";
    const curFrom = mapBaseLine(from, ours, startBias, true);
    const curTo = mapBaseLine(to, ours, endBias, true);
    const propFrom = mapBaseLine(from, theirs, startBias, true);
    const propTo = mapBaseLine(to, theirs, endBias, true);
    regions.push({
      currentFrom: curFrom + 1,
      currentTo: Math.max(curFrom + 1, curTo),
      currentText: currentLines.slice(curFrom, Math.max(curFrom, curTo)).join(""),
      proposedText: proposedLines.slice(propFrom, Math.max(propFrom, propTo)).join(""),
      baseText: source.slice(from, to).join("")
    });
  }
  return regions;
}
