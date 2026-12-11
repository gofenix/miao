import type { JSX } from "preact";
import type { CommentThread } from "../core/types";
import { CommentCard, DraftCard, type CommentUI } from "../ui/comments";
import { Icon } from "../ui/shared";
import { adjacentComment, cardHeightLimit, layoutBadges, layoutCards, offscreenComment, type CommentAnchorBox } from "./layout";

export type VisibleComment = { id: string; anchor: number; selected: boolean; thread?: CommentThread; unanchored?: boolean };

export function orderVisibleComments(visible: VisibleComment[], order: readonly string[]): VisibleComment[] {
  const ranks = new Map(order.map((id, index) => [id, index]));
  return visible.sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length));
}

export type CommentBridge = {
  ui: () => CommentUI;
  wideThreshold: () => number;
  onWidthChange?: () => void;
  showSidebar: () => void;
  avoidChat: () => void;
  bottomReserve: (viewRect: DOMRect) => number;
};
export const railHeaderHeight = 34;

export function commentScrollBehavior(win: Window): ScrollBehavior {
  return win.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
}

export function commentRail(layer: HTMLElement, bridge: CommentBridge, source: string, options: {
  visible: readonly VisibleComment[]; order: readonly string[]; resolvedCount: number;
  anchors: readonly CommentAnchorBox[]; viewport: { top: number; bottom: number };
  wide: boolean; expanded: boolean; hasDraft: boolean; min: number; max: number;
  select: (id: string) => void; jump: (id: string) => void;
}): JSX.Element[] {
  const { visible, order, resolvedCount, anchors, viewport, wide, expanded, hasDraft, min, max, select, jump } = options;
  const ui = bridge.ui(), { comments } = ui;
  if (!order.length && !hasDraft) return [];
  const nodes: JSX.Element[] = [];
  const setExpanded = (value: boolean) => {
    comments.setRailExpanded(value);
    if (value) bridge.avoidChat();
  };
  let overflow: readonly VisibleComment[];
  const cardsMin = min + railHeaderHeight + 8;
  if (expanded) {
    const target = !visible.some(item => !item.thread || !item.unanchored) ? offscreenComment(anchors, viewport) : undefined;
    const cardsMax = target ? max - 34 : max;
    const recorded = new Map([...layer.querySelectorAll<HTMLElement>("[data-miao-placement]")].map(el => [el.dataset.miaoPlacement, el.offsetHeight]));
    const cards = visible.map(item => {
      const maxHeight = cardHeightLimit(item.selected, cardsMin, cardsMax);
      return { ...item, maxHeight, height: Math.min(maxHeight, recorded.get(item.id) || 104) };
    });
    const placed = new Map(layoutCards(cards, cardsMin, cardsMax).map(pos => [pos.id, pos.top]));
    overflow = cards.filter(item => !placed.has(item.id));
    nodes.push(<aside class={"miao-comment-rail" + (wide ? "" : " is-overlay")} style={{ top: min }} key="rail">
      <header class="miao-rail-header">
        <strong>评论 ({order.length})</strong>
        {resolvedCount > 0 && <button type="button" class="miao-text-button" onClick={bridge.showSidebar}>历史 {resolvedCount}</button>}
        <button type="button" class="miao-icon-button" aria-label="收起评论栏" onClick={() => setExpanded(false)}>»</button>
      </header>
      {cards.map(item => {
        const top = placed.get(item.id);
        // Keep deferred cards mounted so measurements and reply state survive placement changes.
        return <div class="miao-floating-comment" data-miao-placement={item.id} key={item.id} aria-hidden={top == null}
          inert={top == null} style={{ top: top == null ? -500 : top - min, maxHeight: item.maxHeight, visibility: top == null ? "hidden" : "visible" }}>
          {item.thread ? <CommentCard ui={ui} thread={item.thread} source={source} compact onActivate={bridge.avoidChat}
            navigation={order.length > 1 ? {
              previous: adjacentComment(order, item.id, -1), next: adjacentComment(order, item.id, 1), jump
            } : undefined} /> : <DraftCard ui={ui} />}
        </div>;
      })}
      {target && max - 30 >= cardsMin && <button type="button" class="miao-rail-jump" style={{ top: max - min }}
        onClick={() => jump(target.id)}>{target.direction === "above" ? "↑ 跳转至评论" : "↓ 跳转至首条评论"}</button>}
    </aside>);
  } else {
    overflow = visible.filter(item => item.thread && !item.unanchored);
    nodes.push(<button type="button" key="toggle" class="miao-rail-toggle" style={{ top: min }}
      aria-label="展开评论栏" aria-expanded="false" onClick={() => setExpanded(true)}><Icon name="chat" size={17} /></button>);
  }
  const badgeMin = expanded ? cardsMin : min + 34;
  if (!overflow.length || max <= badgeMin) return nodes;
  const { badges, scroll } = layoutBadges(overflow, badgeMin, max);
  const buttons = badges.map(pos => <button type="button" key={pos.id}
    class={"miao-line-badge is-numbered" + (expanded ? " is-overflow" : "") + (pos.selected ? " is-selected" : "")}
    style={scroll ? undefined : { top: pos.top }} onClick={pos.thread ? () => select(pos.id) : () => setExpanded(true)}
    aria-label={pos.thread ? `展开评论（${pos.thread.messages.length} 条消息）` : "显示评论草稿"}
    aria-pressed={pos.selected}>{pos.thread ? pos.thread.messages.length : <Icon name="chat" size={13} />}</button>);
  if (scroll) nodes.push(<div class={"miao-badge-strip" + (expanded ? " is-overflow" : "")}
    key="badge-strip" style={{ top: badgeMin, height: max - badgeMin }}>{buttons}</div>);
  else nodes.push(...buttons);
  return nodes;
}
