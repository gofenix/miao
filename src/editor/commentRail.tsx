import type { JSX } from "preact";
import type { CommentThread } from "../core/types";
import { CommentCard, DraftCard, type CommentUI } from "../ui/comments";
import { Icon } from "../ui/shared";
import { cardHeightLimit, layoutBadges, layoutCards } from "./layout";

export type VisibleComment = { id: string; anchor: number; selected: boolean; thread?: CommentThread };
export type CommentBridge = {
  ui: () => CommentUI;
  wideThreshold: () => number;
  showSidebar: () => void;
  avoidChat: () => void;
  bottomReserve: (viewRect: DOMRect) => number;
};

export function commentRail(layer: HTMLElement, bridge: CommentBridge, source: string,
  visible: readonly VisibleComment[], wide: boolean, min: number, max: number, select: (id: string) => void): JSX.Element[] {
  const nodes: JSX.Element[] = [];
  let overflow = visible;
  if (wide) {
    const recorded = new Map([...layer.querySelectorAll<HTMLElement>("[data-miao-placement]")].map(el => [el.dataset.miaoPlacement, el.offsetHeight]));
    const cards = visible.map(item => {
      const maxHeight = cardHeightLimit(item.selected, min, max);
      return { ...item, maxHeight, height: Math.min(maxHeight, recorded.get(item.id) || 104) };
    });
    const placed = new Map(layoutCards(cards, min, max).map(pos => [pos.id, pos.top]));
    overflow = cards.filter(item => !placed.has(item.id));
    const ui = bridge.ui();
    // Keep deferred cards mounted offscreen so their height and drafts survive placement changes.
    for (const item of cards) {
      const top = placed.get(item.id);
      nodes.push(<div class="miao-floating-comment" data-miao-placement={item.id} key={item.id} aria-hidden={top == null}
        inert={top == null} style={{ top: top ?? -500, maxHeight: item.maxHeight, visibility: top == null ? "hidden" : "visible" }}>
        {item.thread ? <CommentCard ui={ui} thread={item.thread} source={source} compact onActivate={bridge.avoidChat} /> : <DraftCard ui={ui} />}
      </div>);
    }
  }
  if (!overflow.length || max <= min) return nodes;
  const { badges, scroll } = layoutBadges(overflow, min, max);
  const buttons = badges.map(pos => <button type="button" key={pos.id} class={"miao-line-badge" + (pos.selected ? " is-selected" : "")}
    style={scroll ? undefined : { top: pos.top }} onClick={pos.thread ? () => select(pos.id) : bridge.showSidebar}
    title="点击展开评论" aria-label="点击展开评论" aria-pressed={pos.selected}><Icon name="chat" size={13} /></button>);
  if (scroll) nodes.push(<div class="miao-badge-strip" key="badge-strip" style={{ top: min, height: max - min }}>{buttons}</div>);
  else nodes.push(...buttons);
  return nodes;
}
