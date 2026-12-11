import type { JSX } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { ChatView, type ChatProps } from "./chat";
import { fitFloatingGeometry, fitFloatingShape, resizeFloatingGeometry, type FloatingGeometry } from "./floatingGeometry";
export type { FloatingGeometry } from "./floatingGeometry";

export function FloatingChat({ geometry, onGeometryChange, ...props }: ChatProps & { geometry: FloatingGeometry; onGeometryChange?: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const expanded = props.shape === "expanded";

  function fit() {
    const el = frame.current, host = el?.parentElement;
    if (!el || !host) return;
    // Use the expanded bounds for every shape so clamping cannot move the anchor on a toggle.
    if (props.shape === "docked") return;
    const panel = fitFloatingShape({ width: host.clientWidth, height: host.clientHeight }, geometry, props.shape);
    el.style.right = panel.right + "px";
    el.style.bottom = panel.bottom + "px";
    el.style.width = panel.width == null ? "" : panel.width + "px";
    el.style.height = panel.height == null ? "" : panel.height + "px";
  }
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el?.parentElement) return;
    const observer = new ResizeObserver(() => { fit(); onGeometryChange?.(); });
    observer.observe(el.parentElement);
    observer.observe(el);
    fit();
    return () => observer.disconnect();
  }, [props.shape, geometry]);
  function gesture(event: JSX.TargetedPointerEvent<HTMLElement>, resize = false) {
    const el = frame.current, host = el?.parentElement;
    if (!el || !host || event.button !== 0 || (!resize && (event.target as HTMLElement).closest("button, input, .miao-menu-host"))) return;
    const size = () => ({ width: host.clientWidth, height: host.clientHeight });
    const initial = fitFloatingGeometry(size(), geometry);
    const initialX = event.clientX, initialY = event.clientY;
    const handle = event.currentTarget;
    const id = event.pointerId;
    event.preventDefault();
    handle.setPointerCapture(id);
    el.classList.add("is-dragging");
    function move(next: PointerEvent) {
      if (next.pointerId !== id) return;
      const dx = next.clientX - initialX, dy = next.clientY - initialY;
      if (resize) Object.assign(geometry, resizeFloatingGeometry(initial, dx, dy));
      else {
        const { right, bottom } = fitFloatingGeometry(size(), { ...geometry, right: initial.right - dx, bottom: initial.bottom - dy });
        Object.assign(geometry, { right, bottom });
      }
      fit();
    }
    function done() {
      el?.classList.remove("is-dragging");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("lostpointercapture", done);
      onGeometryChange?.();
    }
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", done);
  }
  if (props.shape === "docked") return null;
  return <div ref={frame} class={"miao-float miao-float-" + props.shape}>
    <ChatView {...props} drag={event => gesture(event)} />
    {expanded && <div class="miao-resize" title="拖动调整大小" onPointerDown={event => gesture(event, true)} />}
  </div>;
}
