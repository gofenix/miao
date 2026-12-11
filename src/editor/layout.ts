export type CardTarget = { id: string; anchor: number; height: number; selected?: boolean };
export type Placement = CardTarget & { top: number };
export const BADGE_HEIGHT = 23;
const BADGE_SPACING = BADGE_HEIGHT + 3;

export function cardHeightLimit(selected: boolean, min: number, max: number): number {
  return Math.max(0, Math.min(selected ? 460 : 220, max - min));
}

export function layoutBadges<T extends { anchor: number }>(targets: readonly T[], min: number, max: number) {
  const ordered = [...targets].sort((a, b) => a.anchor - b.anchor);
  // If the badges alone exceed the available height, keep them all reachable in a scrollable strip.
  const scroll = ordered.length * BADGE_SPACING - 3 > max - min;
  let cursor = min;
  const badges = ordered.map((target, index) => {
    const latest = max - BADGE_HEIGHT - (ordered.length - index - 1) * BADGE_SPACING;
    const top = scroll ? cursor : Math.max(cursor, Math.min(latest, target.anchor));
    cursor = top + BADGE_SPACING;
    return { ...target, top };
  });
  return { badges, scroll };
}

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
