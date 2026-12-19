import { expect, it } from "vitest";
import {
  isPresenceOffscreen,
  presenceTipSignature,
  scrollDeltaForBlockResize
} from "../src/editor/presenceLayout";

it("keeps offscreen tip membership stable across the hysteresis band", () => {
  const viewport = { top: 100, bottom: 500 };
  // Just barely above the fold — enter offscreen.
  expect(isPresenceOffscreen({ top: 40, bottom: 90 }, viewport, false)).toBe(true);
  // Still near the edge while previously offscreen — stay offscreen (no flicker).
  expect(isPresenceOffscreen({ top: 95, bottom: 120 }, viewport, true)).toBe(true);
  // Clearly inside — leave offscreen state.
  expect(isPresenceOffscreen({ top: 150, bottom: 180 }, viewport, true)).toBe(false);
  // Missing coords count as offscreen.
  expect(isPresenceOffscreen(null, viewport, false)).toBe(true);
});

it("builds a de-duplicated tip signature for cheap DOM skip", () => {
  expect(presenceTipSignature([
    { agent: "pi", phase: "working", approximate: false },
    { agent: "pi", phase: "working", approximate: false },
    { agent: "codex", phase: "done", approximate: true }
  ])).toBe("pi:working:pos|codex:done:file");
  expect(presenceTipSignature([])).toBe("");
});

it("only compensates scroll when a block above the caret changes height", () => {
  const viewport = { top: 100, bottom: 700 };
  // Fully above the fold: growth pushes content — compensate.
  expect(scrollDeltaForBlockResize({
    blockTop: 20, blockBottom: 80, viewportTop: viewport.top, viewportBottom: viewport.bottom,
    caretTop: 400, heightDelta: 40
  })).toBe(40);
  // Straddling the top edge with caret below: compensate.
  expect(scrollDeltaForBlockResize({
    blockTop: 60, blockBottom: 200, viewportTop: viewport.top, viewportBottom: viewport.bottom,
    caretTop: 450, heightDelta: 25
  })).toBe(25);
  // Entirely below the caret: leave the user's scroll alone.
  expect(scrollDeltaForBlockResize({
    blockTop: 500, blockBottom: 600, viewportTop: viewport.top, viewportBottom: viewport.bottom,
    caretTop: 400, heightDelta: 80
  })).toBe(0);
  // Fully below the viewport: ignore.
  expect(scrollDeltaForBlockResize({
    blockTop: 720, blockBottom: 900, viewportTop: viewport.top, viewportBottom: viewport.bottom,
    caretTop: 400, heightDelta: 50
  })).toBe(0);
  expect(scrollDeltaForBlockResize({
    blockTop: 20, blockBottom: 80, viewportTop: viewport.top, viewportBottom: viewport.bottom,
    caretTop: 400, heightDelta: 0
  })).toBe(0);
});
