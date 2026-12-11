export type CardTarget = { id: string; anchor: number; height: number; selected?: boolean };
export type Placement = CardTarget & { top: number };
export function layoutCards(targets: readonly CardTarget[], min: number, max: number, gap = 8): Placement[] {
  const placed: Placement[] = [];
  const ordered = [...targets].sort((a, b) => Number(!!b.selected) - Number(!!a.selected) || a.anchor - b.anchor);
  for (const target of ordered) {
    if (target.height <= 0 || target.height > max - min) continue;
    let best: number | undefined;
    let cursor = min;
    for (const block of [...placed, undefined]) {
      const end = (block ? block.top - gap : max) - target.height;
      if (cursor <= end) {
        const top = Math.max(cursor, Math.min(end, target.anchor));
        if (best === undefined || Math.abs(top - target.anchor) < Math.abs(best - target.anchor)) best = top;
      }
      if (block) cursor = block.top + block.height + gap;
    }
    if (best !== undefined) {
      placed.push({ ...target, top: best });
      placed.sort((a, b) => a.top - b.top);
    }
  }
  return placed;
}
