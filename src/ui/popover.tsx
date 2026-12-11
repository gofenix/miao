import type { ComponentChildren, RefObject } from "preact";
import { createPortal } from "preact/compat";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { uid } from "../core/types";
import { Icon } from "./shared";

export function Popover({ anchor, close, label, width = 264, children }: {
  anchor: RefObject<HTMLButtonElement>; close: () => void; label: string; width?: number; children: ComponentChildren;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [labelId] = useState(uid);
  const opener = anchor.current;
  const doc = opener?.ownerDocument;
  useLayoutEffect(() => {
    const el = menu.current, button = anchor.current, win = doc?.defaultView;
    if (!el || !button || !win) return;
    const fit = () => {
      const rect = button.getBoundingClientRect();
      const margin = 8, gap = 5;
      const above = Math.max(0, rect.top - gap - margin), below = Math.max(0, win.innerHeight - rect.bottom - gap - margin);
      const up = above > below;
      const fitted = Math.max(0, Math.min(width, win.innerWidth - margin * 2));
      el.style.width = fitted + "px";
      el.style.left = Math.max(margin, Math.min(rect.right - fitted, win.innerWidth - fitted - margin)) + "px";
      el.style.maxHeight = Math.max(0, Math.min(420, up ? above : below)) + "px";
      el.style.top = up ? "" : rect.bottom + gap + "px";
      el.style.bottom = up ? win.innerHeight - rect.top + gap + "px" : "";
    };
    const dismiss = (event: PointerEvent) => {
      if (event.target && !button.contains(event.target as Node) && !el.contains(event.target as Node)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation(); event.preventDefault(); close(); button.focus();
    };
    fit();
    el.focus({ preventScroll: true });
    win.addEventListener("resize", fit);
    doc.addEventListener("scroll", fit, true);
    doc.addEventListener("pointerdown", dismiss, true);
    doc.addEventListener("keydown", key, true);
    return () => {
      win.removeEventListener("resize", fit);
      doc.removeEventListener("scroll", fit, true);
      doc.removeEventListener("pointerdown", dismiss, true);
      doc.removeEventListener("keydown", key, true);
    };
  }, [anchor, doc, width, close]);
  return doc ? createPortal(<div ref={menu} class="miao-menu-host" tabIndex={-1} role="dialog" aria-labelledby={labelId}>
    <span id={labelId} hidden>{label}</span>
    {children}
  </div>, doc.body) : null;
}

export function MenuItem({ text, hint, checked, next, disabled, onClick }: {
  text: string; hint?: string; checked?: boolean; next?: boolean; disabled?: boolean; onClick: () => void;
}) {
  return <button type="button" class="miao-menu-item" aria-pressed={checked} disabled={disabled} title={hint ? text + " · " + hint : text} onClick={onClick}>
    <span>{text}</span>{hint && <small>{hint}</small>}{checked && <Icon name="check" size={14} />}{next && <Icon name="chevron" size={13} />}
  </button>;
}
