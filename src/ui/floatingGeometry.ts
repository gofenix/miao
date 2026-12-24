type Size = { width: number; height: number };
type Panel = Size & { right: number; bottom: number };
export type FloatingGeometry = Partial<Panel>;
export type FloatingShape = "expanded" | "collapsed" | "minimized";
export type FloatingMemory = { geometry: FloatingGeometry; shape?: FloatingShape };

const RIGHT = 20, LEFT = 12, BOTTOM = 36, TOP = 8;
const MIN_WIDTH = 300, MIN_HEIGHT = 240;
const DEFAULT_WIDTH = 384;
const MEMORY_KEY = "miao-obsidian:float:1";

export function fitFloatingGeometry(host: Size, geometry: FloatingGeometry): Panel {
  const width = Math.min(Math.max(0, host.width - LEFT - RIGHT), Math.max(MIN_WIDTH, geometry.width ?? DEFAULT_WIDTH));
  const height = Math.min(Math.max(0, host.height - TOP - BOTTOM), Math.max(MIN_HEIGHT, geometry.height ?? Math.min(620, host.height * 0.65)));
  return {
    width, height,
    right: Math.max(RIGHT, Math.min(host.width - LEFT - width, geometry.right ?? RIGHT)),
    bottom: Math.max(BOTTOM, Math.min(host.height - TOP - height, geometry.bottom ?? BOTTOM))
  };
}

/** Top-left handle: keep the bottom-right corner fixed and grow inward. */
export function resizeFloatingGeometry(panel: Panel, dx: number, dy: number): Panel {
  const width = Math.max(MIN_WIDTH, panel.width - dx);
  const height = Math.max(MIN_HEIGHT, panel.height - dy);
  return { width, height, right: panel.right, bottom: panel.bottom };
}

export function fitFloatingShape(host: Size, geometry: FloatingGeometry, shape: "expanded" | "collapsed" | "minimized") {
  const expanded = fitFloatingGeometry(host, geometry);
  return {
    right: expanded.right, bottom: expanded.bottom,
    width: shape === "minimized" ? undefined : expanded.width,
    height: shape === "expanded" ? expanded.height : undefined
  };
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asShape(value: unknown): FloatingShape | undefined {
  return value === "expanded" || value === "collapsed" || value === "minimized" ? value : undefined;
}

/** Device-local floating window memory. Never written into the synced vault. */
export function loadFloatingMemory(storage: Pick<Storage, "getItem"> = localStorage): FloatingMemory | undefined {
  try {
    const raw = storage.getItem(MEMORY_KEY);
    if (!raw) return;
    const data = JSON.parse(raw) as { geometry?: FloatingGeometry; shape?: unknown };
    const geometry = data?.geometry;
    if (!geometry || typeof geometry !== "object") return;
    return {
      geometry: {
        width: asNumber(geometry.width), height: asNumber(geometry.height),
        right: asNumber(geometry.right), bottom: asNumber(geometry.bottom)
      },
      shape: asShape(data.shape)
    };
  } catch {
    return;
  }
}

export function saveFloatingMemory(memory: FloatingMemory, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(MEMORY_KEY, JSON.stringify({
      geometry: {
        width: memory.geometry.width, height: memory.geometry.height,
        right: memory.geometry.right, bottom: memory.geometry.bottom
      },
      shape: memory.shape
    }));
  } catch { /* Quota or private mode: keep the in-memory geometry. */ }
}
