import { createPortal } from "preact/compat";
import { useLayoutEffect, useState } from "preact/hooks";
import { Icon } from "./shared";
import type { QuoteSource } from "./quoteDraft";

export type QuotePick = { text: string; source?: QuoteSource };

function sourceFrom(selection: Selection): QuoteSource | undefined {
  const node = selection.anchorNode;
  const el = (node instanceof Element ? node : node?.parentElement)?.closest("[data-miao-message]");
  const messageId = el?.getAttribute("data-miao-message");
  if (!messageId) return;
  return {
    messageId,
    threadId: el?.closest("[data-comment-id]")?.getAttribute("data-comment-id") ?? undefined,
    excerpt: selection.toString().trim()
  };
}

export function useQuote(onQuote: (text: string, source?: QuoteSource) => void, onComment?: (text: string, source?: QuoteSource) => void) {
  const [pick, setPick] = useState<{ doc: Document; text: string; source?: QuoteSource; top: number; left: number }>();
  function select(event: { currentTarget: HTMLElement }) {
    const root = event.currentTarget, doc = root.ownerDocument, selection = doc.getSelection();
    const text = selection?.toString().trim();
    if (!selection || !text || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return;
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    const win = doc.defaultView!;
    const width = onComment ? 148 : 86;
    const top = rect.top >= 44 ? rect.top - 41 : Math.min(rect.bottom + 5, win.innerHeight - 40);
    setPick({ doc, text, source: sourceFrom(selection), top, left: Math.max(5, Math.min(rect.left, win.innerWidth - width)) });
  }
  useLayoutEffect(() => {
    if (!pick) return;
    const { doc } = pick;
    const close = () => setPick(undefined);
    const changed = () => { if (doc.getSelection()?.toString().trim() !== pick.text) close(); };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); }
    };
    const outside = (e: PointerEvent) => {
      if (!(e.target as Element).closest(".miao-quote-popup")) close();
    };
    doc.addEventListener("selectionchange", changed);
    doc.addEventListener("pointerdown", outside, true);
    doc.addEventListener("scroll", close, true);
    doc.addEventListener("keydown", escape, true);
    doc.defaultView?.addEventListener("resize", close);
    return () => {
      doc.removeEventListener("selectionchange", changed);
      doc.removeEventListener("pointerdown", outside, true);
      doc.removeEventListener("scroll", close, true);
      doc.removeEventListener("keydown", escape, true);
      doc.defaultView?.removeEventListener("resize", close);
    };
  }, [pick]);
  const act = (comment: boolean) => {
    if (!pick) return;
    pick.doc.getSelection()?.removeAllRanges();
    const { text, source } = pick;
    setPick(undefined);
    if (comment) onComment?.(text, source);
    else onQuote(text, source);
  };
  const popup = pick && createPortal(
    <div class="miao-menu-host miao-quote-popup" style={{ top: pick.top, left: pick.left }}
      onMouseDown={e => e.preventDefault()}>
      <button type="button" class="miao-menu-item" aria-label="引用" onClick={e => { e.stopPropagation(); act(false); }}>
        <Icon name="quote" />引用</button>
      {onComment && <button type="button" class="miao-menu-item" aria-label="评论" onClick={e => { e.stopPropagation(); act(true); }}>
        <Icon name="messageSquare" />评论</button>}
    </div>, pick.doc.body);
  return { popup, onMouseUp: (e: MouseEvent & { currentTarget: HTMLElement }) => {
    if (e.button === 0) select(e);
  }, onKeyUp: (e: KeyboardEvent & { currentTarget: HTMLElement }) => {
    if (e.shiftKey && e.key.startsWith("Arrow")) select(e);
  } };
}
