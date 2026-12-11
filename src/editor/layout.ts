export type CardTarget = { id: string; anchor: number; height: number; selected?: boolean };
export type Placement = CardTarget & { top: number };
export const BADGE_HEIGHT = 23;
const BADGE_SPACING = BADGE_HEIGHT + 3;

export type CommentAnchorBox = { id: string; top: number; bottom: number };

export function offscreenComment(anchors: readonly CommentAnchorBox[], viewport: { top: number; bottom: number }) {
  let nearest: { id: string; direction: "above" | "below"; distance: number } | undefined;
  for (const { id, top, bottom } of anchors) {
    if (bottom > viewport.top && top < viewport.bottom) return;
    const above = bottom <= viewport.top;
    const distance = above ? viewport.top - bottom : top - viewport.bottom;
    if (!nearest || distance < nearest.distance) nearest = { id, direction: above ? "above" : "below", distance };
  }
  if (nearest) return { id: nearest.id, direction: nearest.direction };
}

export function documentCommentOrder(targets: readonly { id: string; offset: number; title?: boolean }[]): string[] {
  return [...targets].sort((a, b) => Number(!!b.title) - Number(!!a.title) || a.offset - b.offset).map(({ id }) => id);
}

export function adjacentComment(ids: readonly string[], id: string, direction: -1 | 1): string | undefined {
  const index = ids.indexOf(id);
  if (index >= 0) return ids[index + direction];
}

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
  const capacity = max - min;
  const ordered = [...targets].sort((a, b) => a.anchor - b.anchor);
  const fits = ({ height }: CardTarget) => height > 0 && height <= capacity;
  const selected = ordered.findIndex(target => target.selected && fits(target));
  const center = selected === -1 ? ordered.findIndex(fits) : selected;
  if (center === -1) return [];

  const keep = new Set([center]);
  let remaining = capacity - ordered[center]!.height;
  // Visit equally distant neighbors in document order, leaving oversized cards for badges.
  for (let distance = 1; distance <= Math.max(center, ordered.length - center - 1); distance++) {
    for (const index of [center - distance, center + distance]) {
      const target = ordered[index];
      if (target && target.height > 0 && target.height + gap <= remaining) {
        keep.add(index);
        remaining -= target.height + gap;
      }
    }
  }
  const placed = ordered.filter((_, index) => keep.has(index)).map(target => ({ ...target, top: target.anchor }));
  if (selected === -1) {
    let cursor = min;
    for (const card of placed) {
      card.top = Math.max(cursor, card.anchor);
      cursor = card.top + card.height + gap;
    }
    if (cursor - gap > max) {
      let end = max;
      for (let i = placed.length - 1; i >= 0; i--) {
        const card = placed[i]!;
        card.top = Math.min(card.top, end - card.height);
        end = card.top - gap;
      }
    }
    return placed;
  }

  const pivot = placed.findIndex(card => card.selected);
  // Packed offsets bound each card so the remaining neighbors still fit on both sides.
  const offsets: number[] = [];
  let packed = 0;
  for (const card of placed) {
    offsets.push(packed);
    packed += card.height + gap;
  }
  const slack = capacity - (packed - gap);
  const card = placed[pivot]!;
  const earliest = min + offsets[pivot]!;
  card.top = Math.max(earliest, Math.min(card.anchor, earliest + slack));
  for (let i = pivot - 1; i >= 0; i--) {
    const previous = placed[i]!;
    previous.top = Math.max(min + offsets[i]!, Math.min(previous.anchor, placed[i + 1]!.top - gap - previous.height));
  }
  for (let i = pivot + 1; i < placed.length; i++) {
    const next = placed[i]!, previous = placed[i - 1]!;
    next.top = Math.min(min + offsets[i]! + slack, Math.max(next.anchor, previous.top + previous.height + gap));
  }
  return placed;
}
