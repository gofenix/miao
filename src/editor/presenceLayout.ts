/** Pure helpers for off-screen presence tips and block-widget scroll stability. */

export type ViewportBand = { top: number; bottom: number };
export type CoordBand = { top: number; bottom: number };

/**
 * Whether a presence mark sits outside the scrollport.
 * Hysteresis keeps the tip from flickering when a streaming widget
 * repeatedly crosses the viewport edge by a few pixels.
 */
export function isPresenceOffscreen(
  coords: CoordBand | null | undefined,
  viewport: ViewportBand,
  previouslyOffscreen: boolean,
  edge = 8,
  hysteresis = 28
): boolean {
  if (!coords) return true;
  if (previouslyOffscreen) {
    const leave = edge + hysteresis;
    // Stay off-screen until clearly inside the band.
    return !(coords.bottom >= viewport.top + leave && coords.top <= viewport.bottom - leave);
  }
  return coords.bottom < viewport.top + edge || coords.top > viewport.bottom - edge;
}

/** Stable tip chip key — skip DOM rebuild when membership is unchanged. */
export function presenceTipSignature(
  entries: readonly { agent: string; phase: string; approximate: boolean }[]
): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const entry of entries.slice(0, 3)) {
    const key = entry.agent + ":" + entry.phase + ":" + (entry.approximate ? "file" : "pos");
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(key);
  }
  return parts.join("|");
}

/**
 * How much to nudge scrollTop when an inline block's height changes so the
 * caret (or the rest of the viewport) does not jump. Growth below the caret
 * must not steal the user's scroll position.
 */
export function scrollDeltaForBlockResize(options: {
  blockTop: number;
  blockBottom: number;
  viewportTop: number;
  viewportBottom: number;
  caretTop?: number | null;
  heightDelta: number;
}): number {
  const { blockTop, blockBottom, viewportTop, viewportBottom, caretTop, heightDelta } = options;
  if (!heightDelta) return 0;
  // Fully below the fold: height changes do not move on-screen content.
  if (blockTop >= viewportBottom) return 0;
  // Growth entirely below the caret keeps the caret's screen Y stable already.
  if (caretTop != null && blockTop >= caretTop - 1) return 0;
  // Block is above the caret or straddles the top edge — compensate the shift.
  if (blockBottom <= viewportTop || blockTop < viewportTop || (caretTop != null && blockTop < caretTop)) {
    return heightDelta;
  }
  return 0;
}
