type Size = { width: number; height: number };
type Panel = Size & { right: number; bottom: number };
export type FloatingGeometry = Partial<Panel>;

const RIGHT = 20, LEFT = 12, BOTTOM = 36, TOP = 8;
const MIN_WIDTH = 300, MIN_HEIGHT = 240;
export const COLLAPSED_WIDTH = 360;
export const EXPANDED_WIDTH = 384;

export function fitFloatingGeometry(host: Size, geometry: FloatingGeometry): Panel {
  const width = Math.min(Math.max(0, host.width - LEFT - RIGHT), Math.max(MIN_WIDTH, geometry.width ?? EXPANDED_WIDTH));
  const height = Math.min(Math.max(0, host.height - TOP - BOTTOM), Math.max(MIN_HEIGHT, geometry.height ?? Math.min(620, host.height * 0.65)));
  return {
    width, height,
    right: Math.max(RIGHT, Math.min(host.width - LEFT - width, geometry.right ?? RIGHT)),
    bottom: Math.max(BOTTOM, Math.min(host.height - TOP - height, geometry.bottom ?? BOTTOM))
  };
}

export function resizeFloatingGeometry(panel: Panel, dx: number, dy: number): Panel {
  const width = Math.min(panel.width + panel.right - RIGHT, Math.max(MIN_WIDTH, panel.width + dx));
  const height = Math.min(panel.height + panel.bottom - BOTTOM, Math.max(MIN_HEIGHT, panel.height + dy));
  return { width, height, right: panel.right + panel.width - width, bottom: panel.bottom + panel.height - height };
}

export function fitFloatingShape(host: Size, geometry: FloatingGeometry, shape: "expanded" | "collapsed" | "minimized") {
  const expanded = fitFloatingGeometry(host, geometry);
  return {
    right: expanded.right, bottom: expanded.bottom,
    width: shape === "minimized" ? undefined : shape === "expanded" ? expanded.width : Math.min(expanded.width, COLLAPSED_WIDTH),
    height: shape === "expanded" ? expanded.height : undefined
  };
}
