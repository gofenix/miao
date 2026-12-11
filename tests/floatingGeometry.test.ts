import { describe, expect, it } from "vitest";
import { fitFloatingGeometry, resizeFloatingGeometry } from "../src/ui/floatingGeometry";

describe("floating chat geometry", () => {
  const workspace = { width: 1000, height: 800 };

  it("defaults to a 420px panel anchored above the status bar", () => {
    expect(fitFloatingGeometry(workspace, {})).toEqual({ right: 20, bottom: 36, width: 420, height: 510 });
    expect(fitFloatingGeometry({ width: 330, height: 280 }, {}))
      .toEqual({ right: 20, bottom: 36, width: 298, height: 236 });
  });

  it("keeps the dragged bottom and right edges as the workspace changes", () => {
    const dragged = { right: 220, bottom: 160, width: 465 };
    expect(fitFloatingGeometry(workspace, dragged)).toEqual({ ...dragged, height: 510 });
    expect(fitFloatingGeometry({ width: 620, height: 610 }, dragged))
      .toEqual({ right: 143, bottom: 92, width: 465, height: 510 });
    expect(fitFloatingGeometry(workspace, dragged)).toEqual({ ...dragged, height: 510 });
  });

  it("clamps a drag toward either edge before the panel can leave the workspace", () => {
    expect(fitFloatingGeometry(workspace, { right: -40, bottom: -10 })).toMatchObject({ right: 20, bottom: 36 });
    expect(fitFloatingGeometry(workspace, { right: 1200, bottom: 1000 })).toMatchObject({ right: 568, bottom: 282 });
  });

  it("keeps the top-left corner fixed when resizing with the bottom-right handle", () => {
    const panel = fitFloatingGeometry(workspace, { right: 220, bottom: 160 });
    expect(resizeFloatingGeometry(panel, 40, 30)).toEqual({ right: 180, bottom: 130, width: 460, height: 540 });
    expect(resizeFloatingGeometry(panel, 400, 300)).toEqual({ right: 20, bottom: 36, width: 620, height: 634 });
    expect(resizeFloatingGeometry(panel, -200, -300)).toEqual({ right: 340, bottom: 370, width: 300, height: 300 });
  });
});
