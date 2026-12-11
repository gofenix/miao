import type { JSX } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { ChatView, type ChatProps } from "./chat";
export type FloatingGeometry = { x?: number; y?: number; width?: number; height?: number };
export function FloatingChat({ geometry, ...props }: ChatProps & { geometry: FloatingGeometry }) {
  const frame = useRef<HTMLDivElement>(null);
  const expanded = props.shape === "expanded";
  function fit() {
    const el = frame.current, host = el?.parentElement;
    if (!el || !host || !expanded) return;
    const w = Math.max(0, host.clientWidth - 16), h = Math.max(0, host.clientHeight - 16);
    if (!w || !h) return;
    el.style.width = Math.min(w, Math.max(300, geometry.width ?? 440)) + "px";
    el.style.height = Math.min(h, Math.max(300, geometry.height ?? 510)) + "px";
    if (geometry.x !== undefined || geometry.y !== undefined) {
      el.style.right = "auto"; el.style.bottom = "auto";
      el.style.left = Math.max(8, Math.min(w + 8 - el.offsetWidth, geometry.x ?? 8)) + "px";
      el.style.top = Math.max(8, Math.min(h + 8 - el.offsetHeight, geometry.y ?? 8)) + "px";
    }
  }
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el?.parentElement || !expanded) return;
    const observer = new ResizeObserver(fit);
    observer.observe(el.parentElement);
    fit();
    return () => observer.disconnect();
  }, [expanded, geometry]);
  function gesture(event: JSX.TargetedPointerEvent<HTMLElement>, resize = false) {
    const el = frame.current, host = el?.parentElement;
    if (!el || !host || event.button !== 0 || (!resize && (event.target as HTMLElement).closest("button"))) return;
    const origin = host.getBoundingClientRect(), rect = el.getBoundingClientRect();
    const initialX = event.clientX, initialY = event.clientY;
    const handle = event.currentTarget;
    const id = event.pointerId;
    event.preventDefault();
    handle.setPointerCapture(id);
    function move(next: PointerEvent) {
      if (next.pointerId !== id) return;
      geometry.x = rect.left - origin.left + (resize ? 0 : next.clientX - initialX);
      geometry.y = rect.top - origin.top + (resize ? 0 : next.clientY - initialY);
      if (resize) { geometry.width = rect.width + next.clientX - initialX; geometry.height = rect.height + next.clientY - initialY; }
      fit();
    }
    function done() {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("lostpointercapture", done);
    }
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", done);
  }
  if (props.shape === "docked") return null;
  return <div key={props.shape} ref={frame} class={"miao-float miao-float-" + props.shape}>
    <ChatView {...props} drag={expanded ? event => gesture(event) : undefined} />
    {expanded && <div class="miao-resize" title="拖动调整大小" onPointerDown={event => gesture(event, true)} />}
  </div>;
}
