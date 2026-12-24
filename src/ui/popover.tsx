import type { ComponentChildren, RefObject } from "preact";
import { createPortal } from "preact/compat";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { uid } from "../core/types";
import { Icon } from "./shared";

export function Popover({ anchor, close, label, width = 264, maxHeight = 420, className = "", align = "end", children }: {
  anchor: RefObject<HTMLButtonElement>; close: () => void; label: string;
  width?: number; maxHeight?: number; className?: string; align?: "start" | "end"; children: ComponentChildren;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [labelId] = useState(uid);
  const [doc, setDoc] = useState<Document | undefined>(
    () => anchor.current?.ownerDocument ?? (typeof document !== "undefined" ? document : undefined)
  );
  useLayoutEffect(() => {
    setDoc(anchor.current?.ownerDocument ?? document);
  }, [anchor]);
  useLayoutEffect(() => {
    const el = menu.current, button = anchor.current, win = doc?.defaultView;
    if (!el || !button || !win || !doc) return;
    const fit = () => {
      const rect = button.getBoundingClientRect();
      const margin = 8, gap = 5;
      // Use the full application window — never the 296px comment rail / float clip box.
      const above = Math.max(0, rect.top - gap - margin);
      const below = Math.max(0, win.innerHeight - rect.bottom - gap - margin);
      const up = above > below;
      const fitted = Math.max(160, Math.min(width, win.innerWidth - margin * 2));
      const heightCap = Math.max(160, Math.min(maxHeight, up ? above : below, win.innerHeight - margin * 2));
      el.style.width = fitted + "px";
      const preferred = align === "start" ? rect.left : rect.right - fitted;
      el.style.left = Math.max(margin, Math.min(preferred, win.innerWidth - fitted - margin)) + "px";
      el.style.maxHeight = heightCap + "px";
      el.style.top = up ? "" : rect.bottom + gap + "px";
      el.style.bottom = up ? win.innerHeight - rect.top + gap + "px" : "";
    };
    const dismiss = (event: PointerEvent) => {
      if (event.target && !button.contains(event.target as Node) && !el.contains(event.target as Node)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.stopPropagation(); event.preventDefault(); close();
      // Compact inline compose: never steal IME focus back from the textarea.
      if (!button.classList.contains("miao-inline-runtime")) button.focus({ preventScroll: true });
    };
    fit();
    // Prefer keeping focus in the search field when present; otherwise focus the panel.
    const search = el.querySelector<HTMLInputElement>("input.miao-model-search");
    (search ?? el).focus({ preventScroll: true });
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
  }, [anchor, doc, width, maxHeight, close, align]);
  return doc ? createPortal(<div ref={menu} class={"miao-menu-host" + (className ? " " + className : "")}
    tabIndex={-1} role="dialog" aria-labelledby={labelId}>
    <span id={labelId} hidden>{label}</span>
    {children}
  </div>, doc.body) : null;
}

export function MenuItem({ text, thumbnail, hint, subtext, wrap, title, checked, next, disabled, active, onClick }: {
  text: string; thumbnail?: string; hint?: string; subtext?: string; wrap?: boolean; title?: string;
  checked?: boolean; next?: boolean; disabled?: boolean; active?: boolean; onClick: () => void;
}) {
  const tip = title ?? (hint ? text + " · " + hint : text);
  return <button type="button" class={"miao-menu-item" + (subtext || wrap ? " is-stack" : "")}
    aria-pressed={checked} aria-selected={active} aria-label={tip} disabled={disabled} onClick={onClick}>
    {thumbnail && <img src={thumbnail} alt="" loading="lazy" width="32" height="32" style={{ objectFit: "cover", borderRadius: "4px" }} />}
    <span class="miao-menu-copy">
      <span class={wrap ? "is-wrap" : undefined}>{text}</span>
      {subtext && <small class="miao-menu-subtext">{subtext}</small>}
    </span>
    {hint && <small class="miao-menu-hint">{hint}</small>}
    {checked && <Icon name="check" size={14} />}
    {next && <Icon name="chevron" size={13} />}
  </button>;
}
