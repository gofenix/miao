import { tr } from "../i18n";
import type { JSX } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { ChatView, type ChatProps } from "./chat";
import {
  fitFloatingGeometry, fitFloatingShape, loadFloatingMemory, resizeFloatingGeometry,
  saveFloatingMemory, type FloatingGeometry
} from "./floatingGeometry";
export type { FloatingGeometry } from "./floatingGeometry";

const DRAG_THRESHOLD = 4;
const CLICK_GUARD_MS = 600;

function composerEmpty(root: HTMLElement) {
  const input = root.querySelector<HTMLElement>(".miao-composer-input");
  if (!input) return true;
  return !(input.textContent ?? "").trim();
}

function menuOpen(doc: Document) {
  return !!doc.querySelector(".miao-menu-host");
}

export function FloatingChat({ geometry, onGeometryChange, ...props }: ChatProps & { geometry: FloatingGeometry; onGeometryChange?: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const expanded = props.shape === "expanded";
  const endGesture = useRef<() => void>();
  const endGuard = useRef<() => void>();
  const lastReserve = useRef<number>();
  const restored = useRef(false);

  function persist() {
    if (props.shape === "docked") return;
    saveFloatingMemory({ geometry: { ...geometry }, shape: props.shape });
  }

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

  function notifyReserve() {
    const el = frame.current;
    if (!el) return;
    const reserve = Math.round(el.getBoundingClientRect().height + (parseFloat(el.style.bottom) || 0));
    if (lastReserve.current === reserve) return;
    lastReserve.current = reserve;
    onGeometryChange?.();
  }

  useLayoutEffect(() => {
    if (!restored.current) {
      restored.current = true;
      const empty = geometry.width == null && geometry.height == null && geometry.right == null && geometry.bottom == null;
      const saved = empty ? loadFloatingMemory() : undefined;
      if (saved?.geometry) Object.assign(geometry, saved.geometry);
    }
    const el = frame.current;
    if (!el?.parentElement) return;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      fit();
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; notifyReserve(); });
    });
    observer.observe(el.parentElement);
    observer.observe(el);
    fit();
    return () => { observer.disconnect(); if (raf) cancelAnimationFrame(raf); endGesture.current?.(); };
  }, [props.shape, geometry]);

  useLayoutEffect(() => () => { endGesture.current?.(); endGuard.current?.(); }, []);

  // The release already decided this gesture, so the browser's follow-up click must not act again.
  function guardClick(win: Window, release: PointerEvent) {
    endGuard.current?.();
    const { pointerId, clientX, clientY, isTrusted } = release;
    const fromGesture = (event: MouseEvent & { pointerId?: number }) => {
      // Keyboard and element.click() report detail 0; scripted clicks are untrusted.
      if (!event.detail || (isTrusted && !event.isTrusted)) return false;
      if (typeof event.pointerId === "number" && event.pointerId !== pointerId) return false;
      if (Math.hypot(event.clientX - clientX, event.clientY - clientY) <= DRAG_THRESHOLD) return true;
      return !!frame.current?.contains(event.target as Node | null);
    };
    const swallow = (event: MouseEvent) => {
      if (!fromGesture(event)) return;
      disarm();
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const timer = win.setTimeout(() => disarm(), CLICK_GUARD_MS);
    function disarm() {
      win.clearTimeout(timer);
      win.removeEventListener("click", swallow, true);
      win.removeEventListener("pointerdown", disarm, true);
      win.removeEventListener("keydown", disarm, true);
      if (endGuard.current === disarm) endGuard.current = undefined;
    }
    win.addEventListener("click", swallow, true);
    win.addEventListener("pointerdown", disarm, true);
    win.addEventListener("keydown", disarm, true);
    endGuard.current = disarm;
  }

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
      persist();
      onGeometryChange?.();
    }
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", done);
  }

  function capsuleGesture(event: JSX.TargetedPointerEvent<HTMLElement>) {
    const el = frame.current, host = el?.parentElement;
    if (!el || !host || event.button !== 0 || event.isPrimary === false) return;
    const capsule = el.querySelector<HTMLElement>(".miao-capsule");
    if (!capsule) return;
    endGesture.current?.();
    endGuard.current?.();
    const win = el.ownerDocument.defaultView ?? window;
    const size = () => ({ width: host.clientWidth, height: host.clientHeight });
    const initial = fitFloatingGeometry(size(), geometry);
    const initialX = event.clientX, initialY = event.clientY;
    const id = event.pointerId;
    let moving = false;
    try { capsule.setPointerCapture(id); } catch { /* Window listeners still track the pointer. */ }
    function move(next: PointerEvent) {
      if (next.pointerId !== id) return;
      const dx = next.clientX - initialX, dy = next.clientY - initialY;
      if (!moving && Math.hypot(dx, dy) <= DRAG_THRESHOLD) return;
      moving = true;
      el!.classList.add("is-dragging");
      const { right, bottom } = fitFloatingGeometry(size(), { ...geometry, right: initial.right - dx, bottom: initial.bottom - dy });
      Object.assign(geometry, { right, bottom });
      fit();
    }
    function done() {
      if (endGesture.current !== done) return;
      endGesture.current = undefined;
      el?.classList.remove("is-dragging");
      win.removeEventListener("pointermove", move, true);
      win.removeEventListener("pointerup", release, true);
      win.removeEventListener("pointercancel", cancel, true);
      capsule!.removeEventListener("lostpointercapture", lost);
      try { if (capsule!.hasPointerCapture?.(id)) capsule!.releasePointerCapture(id); } catch { /* Already released. */ }
      if (moving) {
        persist();
        onGeometryChange?.();
      }
    }
    function release(next: PointerEvent) {
      if (next.pointerId !== id) return;
      move(next);
      done();
      if (!moving) {
        // Activate on release: the synthesized click may be retargeted or swallowed by the host.
        const target = frame.current?.querySelector<HTMLElement>(".miao-capsule");
        target?.click();
      }
      guardClick(win, next);
    }
    function cancel(next: PointerEvent) {
      if (next.pointerId !== id) return;
      done();
      if (moving) guardClick(win, next);
    }
    function lost(next: PointerEvent) {
      if (next.pointerId !== id || next.buttons & 1) return;
      cancel(next);
    }
    endGesture.current = done;
    win.addEventListener("pointermove", move, true);
    win.addEventListener("pointerup", release, true);
    win.addEventListener("pointercancel", cancel, true);
    capsule.addEventListener("lostpointercapture", lost);
  }

  function onEscape(event: JSX.TargetedKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
    const el = frame.current, doc = el?.ownerDocument;
    if (!el || !doc || menuOpen(doc) || !composerEmpty(el)) return;
    if (!el.contains(doc.activeElement)) return;
    event.preventDefault();
    props.currentNoteView?.()?.editor?.focus();
  }

  if (props.shape === "docked") return null;
  return <div ref={frame} class={"miao-float miao-float-" + props.shape} tabIndex={-1}
    onKeyDown={onEscape}
    onPointerDown={props.shape === "minimized" ? capsuleGesture : undefined}>
    <ChatView {...props} drag={event => gesture(event)} />
    {expanded && <div class="miao-resize" aria-label={tr("拖动调整窗口大小", "Drag to resize")} onPointerDown={event => gesture(event, true)} />}
  </div>;
}
