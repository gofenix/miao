import { tr } from "../i18n";
import type { JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { anchorHeading } from "../core/comments";
import type { CommentThread } from "../core/types";
import { CommentCard, DraftCard, resolvedCommentThreads, type CommentUI } from "../ui/comments";
import { MenuItem, Popover } from "../ui/popover";
import { Icon } from "../ui/shared";
import { adjacentComment, cardHeightLimit, layoutBadges, layoutCards, offscreenComment, railRelativeAnchor, type CommentAnchorBox } from "./layout";

export type VisibleComment = { id: string; anchor: number; selected: boolean; thread?: CommentThread; unanchored?: boolean; detached?: boolean };

export function orderVisibleComments(visible: VisibleComment[], order: readonly string[]): VisibleComment[] {
  const ranks = new Map(order.map((id, index) => [id, index]));
  return visible.sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length));
}

export type CommentBridge = {
  ui: () => CommentUI;
  wideThreshold: () => number;
  onWidthChange?: () => void;
  avoidChat: () => void;
  bottomReserve: (viewRect: DOMRect) => number;
  writeAlong?: (view: { state?: unknown }, anchor: { from?: number; to?: number; quote: string }) => void;
};
export const railHeaderHeight = 34;

function RailMenu({ label, items, onPick, onDiscard }: {
  label: string; items: { id: string; text: string }[]; onPick: (id: string) => void; onDiscard?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!items.length) return null;
  return <div class="miao-rail-menu">
    <button ref={button} type="button" class="miao-text-button" aria-expanded={open} onClick={() => setOpen(value => !value)}>{label}</button>
    {open && <Popover anchor={button} close={() => setOpen(false)} label={label} width={220}>
      {items.map(item => <div key={item.id} class="miao-rail-draft">
        <MenuItem text={item.text} onClick={() => { setOpen(false); onPick(item.id); }} />
        {onDiscard && <button type="button" class="miao-text-button" aria-label={tr("丢弃 ", "Discard ") + item.text}
          onClick={() => { setOpen(false); onDiscard(item.id); }}>{tr("丢弃", "Discard")}</button>}
      </div>)}
    </Popover>}
  </div>;
}
export function commentLabel(thread: CommentThread): string {
  const excerpt = thread.messages[0]?.text.slice(0, 52).replace(/\s+/g, " ").trim();
  const title = anchorHeading(thread.anchor).slice(0, 24);
  return excerpt ? title + " · " + excerpt : title;
}
function ExpandedRail({ ui, source, ids, resolvedCount, jump, min, max, controls, scroll, jumpButton, children }: {
  ui: CommentUI; source: string; ids: readonly string[]; resolvedCount: number; jump: (id: string) => void;
  min: number; max: number; controls: JSX.Element; scroll: RailScrollProps; jumpButton?: JSX.Element; children: JSX.Element[];
}) {
  const { comments } = ui;
  const [mode, setMode] = useState<"comments" | "history">("comments");
  const [index, setIndex] = useState(false);
  const indexButton = useRef<HTMLButtonElement>(null);
  const history = mode === "history" && resolvedCount > 0;
  const currentLabel = tr(`评论 (${ids.length})`, `Comments (${ids.length})`), historyLabel = tr(`历史 (${resolvedCount})`, `History (${resolvedCount})`);
  const labels = new Map(comments.threads.map(thread => [thread.id, commentLabel(thread)]));
  // Only intentional navigation should leave history. Streaming and layout redraws are not navigation.
  useLayoutEffect(() => { setMode("comments"); setIndex(false); }, [comments.railReveal, comments.draft?.key, resolvedCount === 0]);
  return <aside class="miao-comment-rail" style={{ top: min }} onWheel={event => event.stopPropagation()}
    onKeyDown={event => {
      if ((!history && !index) || event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setMode("comments");
      setIndex(false);
    }}>
    <header class="miao-rail-header">
      <div class="miao-rail-menu">
        <button ref={indexButton} type="button" class="miao-rail-count" data-label={currentLabel} aria-pressed={!history} aria-expanded={index}
          onClick={() => { setMode("comments"); setIndex(value => !value); }}>{currentLabel}<span class="miao-rail-caret" aria-hidden="true">▾</span></button>
        {index && <Popover anchor={indexButton} close={() => setIndex(false)} label={currentLabel} width={220} className="miao-rail-index">
          {ids.map(id => {
            const text = labels.get(id) || tr("评论", "Comment");
            return <MenuItem key={id} text={text} onClick={() => { setIndex(false); jump(id); }} />;
          })}
        </Popover>}
      </div>
      {resolvedCount > 0 && <button type="button" class="miao-rail-count miao-rail-history-tab" data-label={historyLabel}
        aria-pressed={history} onClick={() => { setIndex(false); setMode("history"); }}>{historyLabel}</button>}
      {controls}
    </header>
    <RailScroll {...scroll} hidden={history}>{children}</RailScroll>
    {!history && jumpButton}
    {history && <div class="miao-rail-history miao-comment-list" style={{ height: Math.max(0, max - min - railHeaderHeight - 8) }}>
      {resolvedCommentThreads(comments.threads, comments).map(thread =>
        <CommentCard key={thread.id} ui={ui} thread={thread} source={source} />)}
    </div>}
  </aside>;
}

export function commentScrollBehavior(win: Window): ScrollBehavior {
  return win.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
}

/** Dense rails use native flow. Decision depends on measured card height, not viewport membership.
 *  A single card never packs — otherwise a short viewport or expanded floating panel would pin it to the rail top. */
export function railUsesPackedList(cardCount: number, height: number, measuredTotal?: number): boolean {
  if (cardCount <= 1) return false;
  const total = measuredTotal ?? cardCount * 104;
  return total + Math.max(0, cardCount - 1) * 8 > height;
}

/** Keep the focused card in view without forcing it to a fixed edge. */
export function railScrollTopForFocus(
  list: { scrollTop: number; clientHeight: number },
  card: { offsetTop: number; offsetHeight: number }
): number | undefined {
  const top = card.offsetTop, bottom = top + card.offsetHeight;
  if (top < list.scrollTop) return top;
  if (bottom > list.scrollTop + list.clientHeight) return bottom - list.clientHeight;
}

type RailScrollProps = { focus?: string; reveal: number; height: number; packed: boolean };
function RailScroll({ focus, reveal, height, packed, hidden, children }: RailScrollProps & {
  hidden: boolean; children: JSX.Element[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Only intentional reveal tokens move the list. Body scroll, streaming redraws,
  // and card measurement churn must leave an independent rail position alone.
  useLayoutEffect(() => {
    const list = ref.current;
    if (!list || !packed || !focus || reveal < 1) return;
    const card = Array.from(list.children).find(el => (el as HTMLElement).dataset.miaoPlacement === focus) as HTMLElement | undefined;
    if (!card) return;
    const next = railScrollTopForFocus(list, card);
    if (next != null) list.scrollTop = next;
  }, [focus, reveal, packed]);
  return <div ref={ref} aria-hidden={hidden} inert={hidden} class={"miao-rail-scroll" + (packed ? " is-packed" : "")} style={{ height }}
    onWheel={event => event.stopPropagation()}>{children}</div>;
}

export function commentRail(layer: HTMLElement, bridge: CommentBridge, source: string, options: {
  cardHeights?: ReadonlyMap<string, number>;
  visible: readonly VisibleComment[]; order: readonly string[]; resolvedCount: number;
  anchors: readonly CommentAnchorBox[]; viewport: { top: number; bottom: number };
  expanded: boolean; hasDraft: boolean; min: number; max: number; documentScrollTop?: number;
  select: (id: string) => void; jump: (id: string) => void;
  onHover?: (id?: string) => void; restoreDraft?: (key: string) => void;
}): JSX.Element[] {
  const { visible, order, resolvedCount, anchors, viewport, expanded, hasDraft, min, max, select, jump, onHover, restoreDraft } = options;
  const ui = bridge.ui(), { comments } = ui;
  if (!order.length && !hasDraft && !(restoreDraft && comments.parkedDrafts.length)) return [];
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
    const byId = new Map(visible.map(item => [item.id, item]));
    const threads = new Map(comments.threads.map(thread => [thread.id, thread]));
    // First-match Map keeps O(n) lookups; same semantics as anchors.find for duplicates.
    const firstAnchor = new Map<string, CommentAnchorBox>();
    for (const box of anchors) if (!firstAnchor.has(box.id)) firstAnchor.set(box.id, box);
    // Offscreen threads stay mounted from order, but follow real anchor Y — never invent min (sticky top).
    const cards = order.flatMap(id => {
      const thread = threads.get(id);
      if (!thread) return [];
      const seen = byId.get(id);
      if (seen) return [seen];
      const box = firstAnchor.get(id);
      const anchor = box ? railRelativeAnchor(box, viewport, min) : min - 10_000;
      return [{ id, thread, selected: comments.selected === id, anchor }];
    });
    const draft = byId.get("draft");
    if (draft) {
      const next = visible[visible.indexOf(draft) + 1];
      cards.splice(next ? order.indexOf(next.id) : cards.length, 0, draft);
    }
    const height = Math.max(0, cardsMax - cardsMin);
    const placed = new Map<string, number>();
    const heights = options.cardHeights;
    const recorded = heights && cards.every(item => heights.has(item.id)) ? heights :
      new Map([...layer.querySelectorAll<HTMLElement>("[data-miao-placement]")].map(el => {
        const id = el.dataset.miaoPlacement!;
        return [id, heights?.get(id) ?? el.offsetHeight] as const;
      }));
    const measuredTotal = cards.reduce((sum, item) => sum + (recorded.get(item.id) || 104), 0);
    // Sparse vs dense depends on measured card height, not which anchors are
    // currently on screen — otherwise body scroll flips layout mid-gesture.
    const packed = railUsesPackedList(cards.length, height, measuredTotal);
    if (!packed) {
      // Reserve the header at the start of the document, not at the viewport edge.
      // This lower bound moves with the note so a title can scroll out normally.
      const pageStart = cardsMin - Math.max(0, options.documentScrollTop ?? 0);
      const measured = cards.map(item => ({
        ...item,
        anchor: byId.has(item.id) || (item.thread?.anchor.target === "title" && firstAnchor.has(item.id))
          ? Math.max(item.anchor, pageStart) : item.anchor,
        height: recorded.get(item.id) || 104
      }));
      for (const pos of layoutCards(measured, cardsMin, cardsMax)) placed.set(pos.id, pos.top);
    }
    const forcePacked = !packed && cards.some(item => (byId.has(item.id) || item.selected) && !placed.has(item.id));
    const usePacked = packed || forcePacked;
    // Only selection/draft focus the rail. Visible anchors get a light hint instead.
    const focus = cards.find(item => item.selected)?.id;
    const inView = new Set(visible.filter(item => !item.unanchored).map(item => item.id));
    overflow = [];
    nodes.push(<ExpandedRail key={comments.path} ui={ui} source={source} ids={order} resolvedCount={resolvedCount}
      min={min} max={max} jump={jump} scroll={{ height, focus, reveal: comments.railReveal, packed: usePacked }}
      jumpButton={target && max - 30 >= cardsMin ? <button type="button" class="miao-rail-jump" style={{ top: max - min }}
        onClick={() => jump(target.id)}>{target.direction === "above" ? tr("↑ 上一条评论", "↑ Previous comment") : tr("↓ 下一条评论", "↓ Next comment")}</button> : undefined}
      controls={<>
        {comments.rebindArmed && <div class="miao-rebind-banner">{tr("正在重选位置：拖动选中正文即可 · ", "Select text to reattach the comment · ")}<button type="button" class="miao-text-button" onClick={() => comments.cancelRebind()}>{tr("取消", "Cancel")}</button></div>}
        <RailMenu label={tr("未发送 ", "Unsent ") + comments.parkedDrafts.length} items={comments.parkedDrafts.map(item => ({ id: item.key, text: anchorHeading(item.anchor) }))}
          onPick={key => restoreDraft ? restoreDraft(key) : comments.restoreParked(key)}
          onDiscard={key => comments.discardParked(key)} />
        {hasDraft && !draft && <button type="button" class="miao-text-button" onClick={() => jump("draft")}>{tr("草稿", "Draft")}</button>}
        <button type="button" class="miao-icon-button" aria-label={tr("收起评论栏", "Collapse comments")} onClick={() => setExpanded(false)}>»</button>
      </>}>
      {cards.map(item => {
        const maxHeight = Math.max(220, cardHeightLimit(item.selected, cardsMin, cardsMax));
        const hinted = !item.selected && inView.has(item.id);
        const top = usePacked ? undefined : placed.get(item.id);
        // Keep deferred sparse cards mounted so reply/draft state survives placement churn.
        return <div class={"miao-floating-comment" + (hinted ? " is-in-view" : "")} data-miao-placement={item.id} key={item.id}
          aria-hidden={!usePacked && top == null} inert={!usePacked && top == null}
          style={{ top: usePacked ? undefined : top == null ? undefined : top - cardsMin, maxHeight, "--miao-card-limit": maxHeight + "px",
            visibility: !usePacked && top == null ? "hidden" : undefined }}
          onMouseEnter={() => onHover?.(item.id)} onMouseLeave={() => onHover?.()}>
          {item.thread ? <CommentCard ui={ui} thread={item.thread} source={source} compact onActivate={() => { bridge.avoidChat(); jump(item.id); }}
            navigation={item.selected && order.length > 1 ? {
              previous: adjacentComment(order, item.id, -1), next: adjacentComment(order, item.id, 1), jump
            } : undefined} /> : <DraftCard ui={ui} />}
        </div>;
      })}
    </ExpandedRail>);
  } else {
    overflow = visible.filter(item => item.thread && !item.unanchored);
    const running = comments.threads.some(thread => comments.active.has(thread.id));
    nodes.push(<button type="button" key="toggle" class={"miao-rail-toggle" + (running ? " is-running" : "")} style={{ top: min }}
      aria-label={tr(`展开评论栏，共 ${order.length} 条评论`, `Expand comments (${order.length})`)} aria-expanded="false" onClick={() => setExpanded(true)}>
      <Icon name="chat" size={17} />
      {order.length > 0 && <span class="miao-rail-toggle-count">{order.length}</span>}
    </button>);
  }
  const badgeMin = expanded ? cardsMin : min + 34;
  if (!overflow.length || max <= badgeMin) return nodes;
  const { badges, scroll } = layoutBadges(overflow, badgeMin, max);
  const buttons = badges.map(pos => <button type="button" key={pos.id}
    class={"miao-line-badge is-numbered" + (comments.active?.has(pos.id) ? " is-running" : "") + (expanded ? " is-overflow" : "") + (pos.selected ? " is-selected" : "")}
    style={scroll ? undefined : { top: pos.top }} onClick={() => expanded && pos.thread ? select(pos.id) : jump(pos.id)}
    title={pos.thread ? (comments.active?.has(pos.id) ? tr("正在回复 · ", "Replying · ") : "") + commentLabel(pos.thread) : tr("草稿", "Draft")}
    aria-label={pos.thread ? tr(`展开评论（${pos.thread.messages.length} 条消息）`, `Expand comment (${pos.thread.messages.length} ${pos.thread.messages.length === 1 ? "message" : "messages"})`) : tr("显示评论草稿", "Show comment draft")}
    aria-pressed={pos.selected}>{pos.thread ? pos.thread.messages.length : <Icon name="chat" size={13} />}</button>);
  if (scroll) nodes.push(<div class={"miao-badge-strip" + (expanded ? " is-overflow" : "")}
    key="badge-strip" style={{ top: badgeMin, height: max - badgeMin }}>{buttons}</div>);
  else nodes.push(...buttons);
  return nodes;
}
