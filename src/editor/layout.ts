export type CardTarget = { id: string; anchor: number; height: number; selected?: boolean };
export type Placement = CardTarget & { top: number };
// 272px rail + 108px author labels + 100px of text. Below this, keep the author stripe.
export const AUTHOR_RAIL_MIN_WIDTH = 480;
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

export function documentCommentOrder(targets: readonly { id: string; offset: number; title?: boolean; document?: boolean }[]): string[] {
  const rank = (item: { title?: boolean; document?: boolean }) => item.document ? 2 : item.title ? 1 : 0;
  return [...targets].sort((a, b) => rank(b) - rank(a) || a.offset - b.offset).map(({ id }) => id);
}

export function adjacentComment(ids: readonly string[], id: string, direction: -1 | 1): string | undefined {
  const index = ids.indexOf(id);
  if (index >= 0) return ids[index + direction];
}

export function cardHeightLimit(selected: boolean, min: number, max: number): number {
  return Math.max(0, Math.min(selected ? 460 : 320, max - min));
}

/** Layer-relative Y for an absolute comment box, matching floating/reading rail coords. */
export function railRelativeAnchor(box: { top: number }, viewport: { top: number }, min: number): number {
  return box.top - viewport.top + min - 4;
}

export function cardOverlapsRail(anchor: number, height: number, min: number, max: number): boolean {
  return height > 0 && anchor < max && anchor + height > min;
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
  const inRail = (target: CardTarget) => fits(target) && cardOverlapsRail(target.anchor, target.height, min, max);
  // Prefer an on-screen selection as the capacity center. Offscreen selection must not pin itself.
  const selected = ordered.findIndex(target => target.selected && inRail(target));
  const center = selected === -1 ? ordered.findIndex(inRail) : selected;
  // Fully offscreen cards follow their anchors and never consume rail capacity.
  const away = ordered.filter(target => fits(target) && !cardOverlapsRail(target.anchor, target.height, min, max))
    .map(target => ({ ...target, top: target.anchor }));
  if (center === -1) return away;

  const keep = new Set([center]);
  let remaining = capacity - ordered[center]!.height;
  // Visit equally distant in-rail neighbors, leaving oversized or offscreen cards alone.
  for (let distance = 1; distance <= Math.max(center, ordered.length - center - 1); distance++) {
    for (const index of [center - distance, center + distance]) {
      const target = ordered[index];
      if (target && inRail(target) && target.height + gap <= remaining) {
        keep.add(index);
        remaining -= target.height + gap;
      }
    }
  }
  const placed = ordered.filter((_, index) => keep.has(index)).map(target => ({ ...target, top: target.anchor }));
  if (selected === -1) {
    // Document order: earlier cards keep their anchors, later ones push down on collision.
    for (let i = 1; i < placed.length; i++) {
      const previous = placed[i - 1]!, card = placed[i]!;
      card.top = Math.max(card.anchor, previous.top + previous.height + gap);
    }
    return [...away, ...placed].sort((a, b) => a.anchor - b.anchor || a.top - b.top);
  }

  const pivot = placed.findIndex(card => card.selected);
  // Keep the selected card on its anchor; nudge neighbors away without edge clamping.
  const card = placed[pivot]!;
  card.top = card.anchor;
  for (let i = pivot - 1; i >= 0; i--) {
    const previous = placed[i]!;
    const limit = placed[i + 1]!.top - gap - previous.height;
    previous.top = previous.anchor + previous.height + gap <= placed[i + 1]!.top
      ? previous.anchor : Math.min(previous.anchor, limit);
  }
  for (let i = pivot + 1; i < placed.length; i++) {
    const next = placed[i]!, previous = placed[i - 1]!;
    next.top = Math.max(next.anchor, previous.top + previous.height + gap);
  }
  return [...away, ...placed].sort((a, b) => a.anchor - b.anchor || a.top - b.top);
}
