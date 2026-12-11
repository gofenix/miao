import { describe, expect, it } from "vitest";
import { fitFloatingGeometry, fitFloatingShape, resizeFloatingGeometry } from "../src/ui/floatingGeometry";

describe("floating chat geometry", () => {
  const workspace = { width: 1000, height: 800 };

  it("defaults to a 384px panel anchored above the status bar", () => {
    expect(fitFloatingGeometry(workspace, {})).toEqual({ right: 20, bottom: 36, width: 384, height: 520 });
    expect(fitFloatingGeometry({ width: 330, height: 280 }, {}))
      .toEqual({ right: 20, bottom: 36, width: 298, height: 236 });
  });

  it("keeps the dragged bottom and right edges as the workspace changes", () => {
    const dragged = { right: 220, bottom: 160, width: 465 };
    expect(fitFloatingGeometry(workspace, dragged)).toEqual({ ...dragged, height: 520 });
    expect(fitFloatingGeometry({ width: 620, height: 610 }, dragged))
      .toEqual({ right: 143, bottom: 160, width: 465, height: 396.5 });
    expect(fitFloatingGeometry(workspace, dragged)).toEqual({ ...dragged, height: 520 });
  });

  it("uses the exact expanded width and edges in the collapsed shape, including after resize", () => {
    expect(fitFloatingShape(workspace, {}, "collapsed")).toEqual({ right: 20, bottom: 36, width: 384, height: undefined });
    const dragged = { right: 120, bottom: 160, width: 465 };
    for (const size of [workspace, { width: 330, height: 280 }]) {
      const expanded = fitFloatingShape(size, dragged, "expanded");
      expect(fitFloatingShape(size, dragged, "collapsed")).toEqual({ ...expanded, height: undefined });
      expect(fitFloatingShape(size, dragged, "minimized")).toMatchObject({ right: expanded.right, bottom: expanded.bottom });
    }
  });

  it("clamps a drag toward either edge before the panel can leave the workspace", () => {
    expect(fitFloatingGeometry(workspace, { right: -40, bottom: -10 })).toMatchObject({ right: 20, bottom: 36 });
    expect(fitFloatingGeometry(workspace, { right: 1200, bottom: 1000 })).toMatchObject({ right: 604, bottom: 272 });
  });

  it("keeps the top-left corner fixed when resizing with the bottom-right handle", () => {
    const panel = fitFloatingGeometry(workspace, { right: 220, bottom: 160 });
    expect(resizeFloatingGeometry(panel, 40, 30)).toEqual({ right: 180, bottom: 130, width: 424, height: 550 });
    expect(resizeFloatingGeometry(panel, 400, 300)).toEqual({ right: 20, bottom: 36, width: 584, height: 644 });
    expect(resizeFloatingGeometry(panel, -200, -300)).toEqual({ right: 304, bottom: 440, width: 300, height: 240 });
  });
});
