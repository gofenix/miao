import { tr } from "../i18n";
import type { JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { anchorHeading } from "../core/comments";
import type { CommentThread } from "../core/types";
import { CommentCard, DraftCard, resolvedCommentThreads, type CommentUI } from "../ui/comments";
import { MenuItem, Popover } from "../ui/popover";
import { commentDraftFilled, Icon } from "../ui/shared";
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
const rebindBannerHeight = 30;
export const railHoverDelay = 120;

function hoverBlocked(layer: HTMLElement, comments: { draft?: unknown; selected?: string }): boolean {
  if (comments.draft) return true;
  const doc = layer.ownerDocument, win = doc?.defaultView;
  if (!win) return true;
  const fine = win.matchMedia?.("(hover: hover) and (pointer: fine)");
  if (fine && !fine.matches) return true;
  if (!win.getSelection()?.isCollapsed) return true;
  if (doc.querySelector(".miao-menu-host, .miao-overlap-picker, .miao-comment-enlarge")) return true;
  if (layer.querySelector(".miao-comment-editor")) return true;
  if (comments.selected && commentDraftFilled(layer)) return true;
  return !!layer.querySelector(".miao-rail-history");
}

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
function ExpandedRail({ ui, source, ids, resolvedCount, hasDraft, jump, min, max, controls, scroll, jumpButton, layer, children }: {
  ui: CommentUI; source: string; ids: readonly string[]; resolvedCount: number; hasDraft: boolean; jump: (id: string) => void;
  min: number; max: number; controls: JSX.Element; scroll: RailScrollProps; jumpButton?: JSX.Element; layer: HTMLElement; children: JSX.Element[];
}) {
  const { comments } = ui;
  const reveal = comments.railReveal, draftKey = comments.draft?.key;
  const historyOnly = !ids.length && !hasDraft && resolvedCount > 0;
  const [view, setView] = useState({ history: historyOnly, index: false, reveal, draftKey });
  const indexButton = useRef<HTMLButtonElement>(null);
  // Only intentional navigation should leave history. Streaming and layout redraws are not navigation.
  const navigated = view.reveal !== reveal || (!!draftKey && view.draftKey !== draftKey);
  const history = !navigated && view.history, index = !navigated && view.index && ids.length > 0;
  const show = (next: { history?: boolean; index?: boolean }) =>
    setView({ history: next.history ?? history, index: next.index ?? false, reveal, draftKey });
  useLayoutEffect(() => { if (view.reveal !== reveal || view.draftKey !== draftKey) show({ index }); }, [reveal, draftKey]);
  useLayoutEffect(() => () => stopRailHover(layer), [layer]);
  useLayoutEffect(() => { if (history) stopRailHover(layer); }, [history, layer]);
  const currentLabel = tr(`评论 (${ids.length})`, `Comments (${ids.length})`), historyLabel = tr(`历史 (${resolvedCount})`, `History (${resolvedCount})`);
  const indexLabel = tr("评论索引", "Comment index");
  const labels = index ? new Map(comments.threads.map(thread => [thread.id, commentLabel(thread)])) : undefined;
  const resolved = history ? resolvedCommentThreads(comments.threads, comments) : [];
  const banner = comments.rebindArmed ? rebindBannerHeight : 0;
  return <aside class="miao-comment-rail" style={{ top: min }} onWheelCapture={() => {
    const memory = railMemories.get(layer);
    if (!memory) return;
    memory.hoverArmed = false;
    stopRailHover(layer, memory);
  }} onWheel={event => event.stopPropagation()}
    onKeyDown={event => {
      if ((!history && !index) || event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      show({ history: false });
    }}>
    <header class="miao-rail-header">
      <div class="miao-rail-tabs" role="group" aria-label={tr("评论视图", "Comment views")}>
        <button type="button" class="miao-rail-count miao-rail-current-tab" data-label={currentLabel} aria-pressed={!history}
          onClick={() => show({ history: false })}>{currentLabel}</button>
        <button type="button" class="miao-rail-count miao-rail-history-tab" data-label={historyLabel}
          aria-pressed={history} onClick={() => { stopRailHover(layer); show({ history: true }); }}>{historyLabel}</button>
      </div>
      <div class="miao-rail-menu miao-rail-index-menu">
        <button ref={indexButton} type="button" class="miao-icon-button miao-rail-index-button" aria-label={indexLabel} title={indexLabel}
          aria-haspopup="dialog" aria-expanded={index} disabled={!ids.length} onClick={() => show({ index: !index })}>
          <Icon name="down" size={15} />
        </button>
        {index && <Popover anchor={indexButton} close={() => show({})} label={indexLabel} width={220} className="miao-rail-index">
          {ids.map(id => {
            const text = labels?.get(id) || tr("评论", "Comment");
            return <MenuItem key={id} text={text} onClick={() => { show({ history: false }); jump(id); }} />;
          })}
        </Popover>}
      </div>
      {controls}
    </header>
    <RailScroll {...scroll} inset={banner} hidden={history}>{children}</RailScroll>
    {!history && !ids.length && !hasDraft && <p class="miao-rail-empty">{tr("暂无进行中的评论", "No active comments")}</p>}
    {!history && jumpButton}
    {history && <div class="miao-rail-history miao-comment-list" style={{ top: railHeaderHeight + banner, height: Math.max(0, max - min - railHeaderHeight - banner - 8) }}>
      {!resolved.length && <p class="miao-rail-empty">{tr("暂无历史评论", "No resolved comments")}</p>}
      {resolved.map(thread => <CommentCard key={thread.id} ui={ui} thread={thread} source={source} />)}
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
  // A card taller than the list keeps its top in view.
  if (bottom > list.scrollTop + list.clientHeight) return Math.min(top, bottom - list.clientHeight);
}

/** Per-layer layout memory. commentRail runs before Preact commits, so the DOM still shows the previous frame. */
type RailMemory = {
  path?: string;
  /** Heights measured while each card was at rest. */
  resting: Map<string, number>;
  focus?: string;
  /** Just-deselected card whose cached height may still be its expanded size. */
  released?: { id: string; height: number };
  /** Card activated in place and its offset from the top of the list. */
  held?: { id: string; offset: number };
  hoverId?: string;
  hoverTimer?: number;
  hoverArmed: boolean;
};
const railMemories = new WeakMap<HTMLElement, RailMemory>();
function railMemory(layer: HTMLElement, path?: string): RailMemory {
  let memory = railMemories.get(layer);
  if (!memory || memory.path !== path) {
    if (memory) stopRailHover(layer, memory);
    railMemories.set(layer, memory = { path, resting: new Map(), hoverArmed: true });
  }
  return memory;
}
function stopRailHover(layer: HTMLElement, memory = railMemories.get(layer)) {
  if (!memory) return;
  if (memory.hoverTimer != null) layer.ownerDocument?.defaultView?.clearTimeout(memory.hoverTimer);
  memory.hoverTimer = undefined;
  memory.hoverId = undefined;
}
const placedCard = (list: HTMLElement, id: string) =>
  Array.from(list.children).find(el => (el as HTMLElement).dataset.miaoPlacement === id) as HTMLElement | undefined;

type RailScrollProps = { focus?: string; reveal: number; height: number; packed: boolean; memory?: RailMemory };
function RailScroll({ focus, reveal, height, packed, memory, inset, hidden, children }: RailScrollProps & {
  inset: number; hidden: boolean; children: JSX.Element[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Only intentional reveal tokens move the list. Body scroll, streaming redraws,
  // and card measurement churn must leave an independent rail position alone.
  useLayoutEffect(() => {
    const list = ref.current;
    const held = memory?.held;
    if (memory) memory.held = undefined;
    if (!list || !packed || !focus) return;
    const card = placedCard(list, focus);
    if (!card) return;
    if (held?.id === focus) {
      // Keep the clicked card where it was even if an earlier card collapsed,
      // moving only as far as needed to show its reply box.
      const kept = Math.max(0, card.offsetTop - held.offset);
      const next = railScrollTopForFocus({ scrollTop: kept, clientHeight: list.clientHeight }, card) ?? kept;
      if (next !== list.scrollTop) list.scrollTop = next;
      return;
    }
    if (reveal < 1) return;
    const next = railScrollTopForFocus(list, card);
    if (next != null) list.scrollTop = next;
  }, [focus, reveal, packed]);
  return <div ref={ref} aria-hidden={hidden} inert={hidden} class={"miao-rail-scroll" + (packed ? " is-packed" : "")} style={{ height, marginTop: inset ? inset + 8 : undefined }}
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
  const historyOnly = !order.length && !hasDraft && !(restoreDraft && comments.parkedDrafts.length);
  if (historyOnly && !resolvedCount) {
    stopRailHover(layer);
    return [];
  }
  const nodes: JSX.Element[] = [];
  const setExpanded = (value: boolean) => {
    comments.setRailExpanded(value);
    if (value) bridge.avoidChat();
  };
  let overflow: readonly VisibleComment[];
  const cardsMin = min + railHeaderHeight + 8 + (comments.rebindArmed ? rebindBannerHeight : 0);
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
    // Only selection/draft focus the rail. Visible anchors get a light hint instead.
    const focus = cards.find(item => item.selected)?.id;
    const memory = railMemory(layer, comments.path);
    if (memory.focus && memory.focus !== focus) {
      const stale = recorded.get(memory.focus), rest = memory.resting.get(memory.focus);
      memory.released = stale && rest && stale !== rest ? { id: memory.focus, height: stale } : undefined;
    }
    memory.focus = focus;
    if (memory.held && memory.held.id !== focus) memory.held = undefined;
    if (memory.released && (memory.released.id === focus || recorded.get(memory.released.id) !== memory.released.height))
      memory.released = undefined;
    if (memory.resting.size > cards.length + 32) {
      const live = new Set(order);
      for (const id of memory.resting.keys()) if (!live.has(id)) memory.resting.delete(id);
    }
    // Decide the layout from resting sizes so expanding or collapsing one card cannot flip it.
    const settling = (item: VisibleComment) => item.selected || item.id === memory.released?.id;
    const resting = (item: VisibleComment) => {
      const size = recorded.get(item.id) || 0;
      if (settling(item)) return memory.resting.get(item.id) ?? Math.min(size || 104, 104);
      if (size) memory.resting.set(item.id, size);
      return size || 104;
    };
    const measuredTotal = cards.reduce((sum, item) => sum + resting(item), 0);
    // Sparse vs dense depends on measured card height, not which anchors are
    // currently on screen — otherwise body scroll flips layout mid-gesture.
    // The jump button's reserve also comes and goes with scrolling, so it is ignored here.
    const capacity = Math.max(0, max - cardsMin);
    const packed = railUsesPackedList(cards.length, capacity, measuredTotal);
    const crowded = (spots: { has(id: string): boolean }) =>
      cards.some(item => (byId.has(item.id) || item.selected) && !spots.has(item.id));
    let forcePacked = false;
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
      // Lift a selected card whose anchor is on screen just enough to show its
      // reply box. Offscreen anchors keep following the note.
      const fitSelection = (items: typeof measured) => {
        const pivot = items.find(item => item.selected && byId.has(item.id));
        if (!pivot) return items;
        const top = Math.max(cardsMin, cardsMax - pivot.height);
        if (pivot.anchor <= top) return items;
        // Earlier cards in that span stay above the lifted card.
        const at = items.indexOf(pivot);
        items.forEach((item, i) => {
          if (item.anchor >= top && (item.anchor < pivot.anchor || (item.anchor === pivot.anchor && i < at))) item.anchor = top - 1;
        });
        pivot.anchor = top;
        return items;
      };
      if (cards.length > 1 && height > 0 && cards.some(settling)) {
        const atRest = layoutCards(measured.map(item => ({ ...item, height: resting(item) })), cardsMin, cardsMax);
        const seats = new Set(atRest.map(pos => pos.id));
        forcePacked = crowded(seats);
        if (!forcePacked) {
          // Keep every seat held at rest; growth only pushes neighbors along.
          const seated = measured.filter(item => seats.has(item.id));
          let growth = 0;
          for (const item of seated) {
            if (!settling(item)) continue;
            item.height = Math.min(item.height, height);
            growth += Math.max(0, item.height - resting(item));
          }
          for (const pos of layoutCards(fitSelection(seated), cardsMin, cardsMax + growth)) placed.set(pos.id, pos.top);
        }
      } else {
        for (const pos of layoutCards(fitSelection(measured), cardsMin, cardsMax)) placed.set(pos.id, pos.top);
        forcePacked = crowded(placed);
      }
    }
    const usePacked = packed || forcePacked;
    const hold = (id: string) => {
      const list = usePacked ? layer.querySelector?.<HTMLElement>(".miao-rail-scroll") : undefined;
      const card = list && placedCard(list, id);
      memory.held = list && card ? { id, offset: Math.max(0, card.offsetTop - list.scrollTop) } : undefined;
    };
    const activate = (id: string) => {
      stopRailHover(layer, memory);
      hold(id);
      bridge.avoidChat();
      select(id);
    };
    const startHover = (id: string, thread: boolean, event: PointerEvent, guard = true) => {
      onHover?.(id);
      memory.hoverId = id;
      if (!thread || id === "draft" || (event.pointerType && event.pointerType !== "mouse") || event.buttons) return;
      if (!memory.hoverArmed || comments.selected === id || (guard && hoverBlocked(layer, comments))) return;
      const win = layer.ownerDocument?.defaultView;
      if (!win) return;
      if (memory.hoverTimer != null) win.clearTimeout(memory.hoverTimer);
      memory.hoverTimer = win.setTimeout(() => {
        memory.hoverTimer = undefined;
        if (memory.hoverId !== id || comments.selected === id || comments.path !== memory.path) return;
        if (hoverBlocked(layer, comments) || !layer.querySelector(`[data-miao-placement="${CSS.escape(id)}"] [data-comment-id="${CSS.escape(id)}"]`)) return;
        memory.hoverArmed = false;
        hold(id);
        comments.selectInRail(id);
      }, railHoverDelay);
    };
    const inView = new Set(visible.filter(item => !item.unanchored).map(item => item.id));
    overflow = [];
    nodes.push(<ExpandedRail key={comments.path} ui={ui} source={source} ids={order} resolvedCount={resolvedCount} hasDraft={hasDraft}
      min={min} max={max} jump={jump} layer={layer} scroll={{ height, focus, reveal: comments.railReveal, packed: usePacked, memory }}
      jumpButton={target && max - 30 >= cardsMin ? <button type="button" class="miao-rail-jump" style={{ top: max - min }}
        onClick={() => jump(target.id)}>{target.direction === "above" ? tr("↑ 上一条评论", "↑ Previous comment") : tr("↓ 下一条评论", "↓ Next comment")}</button> : undefined}
      controls={<>
        {comments.rebindArmed && <div class="miao-rebind-banner"><span>{tr("正在重选位置：拖动选中正文即可", "Select text to reattach the comment")}</span><button type="button" class="miao-text-button" onClick={() => comments.cancelRebind()}>{tr("取消", "Cancel")}</button></div>}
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
          onPointerEnter={event => startHover(item.id, !!item.thread, event)}
          onPointerMove={event => {
            if ((event.pointerType && event.pointerType !== "mouse") || event.buttons) {
              if (memory.hoverTimer != null) layer.ownerDocument?.defaultView?.clearTimeout(memory.hoverTimer);
              memory.hoverTimer = undefined;
              return;
            }
            memory.hoverArmed = true;
            if (memory.hoverTimer == null) startHover(item.id, !!item.thread, event, false);
          }}
          onPointerLeave={() => {
            if (memory.hoverId === item.id) stopRailHover(layer, memory);
            onHover?.();
          }}
          onPointerDown={event => { if (event.buttons) stopRailHover(layer, memory); }}
          onMouseEnter={() => onHover?.(item.id)} onMouseLeave={() => onHover?.()}>
          {item.thread ? <CommentCard ui={ui} thread={item.thread} source={source} compact onActivate={() => activate(item.id)}
            navigation={item.selected && order.length > 1 ? {
              previous: adjacentComment(order, item.id, -1), next: adjacentComment(order, item.id, 1), jump
            } : undefined} /> : <DraftCard ui={ui} />}
        </div>;
      })}
    </ExpandedRail>);
  } else {
    stopRailHover(layer);
    overflow = visible.filter(item => item.thread && !item.unanchored);
    const running = comments.threads.some(thread => comments.active.has(thread.id));
    nodes.push(<button type="button" key="toggle" class={"miao-rail-toggle" + (running ? " is-running" : "")} style={{ top: min }}
      aria-label={historyOnly ? tr(`查看历史评论，共 ${resolvedCount} 条`, `View comment history (${resolvedCount})`)
        : tr(`展开评论栏，共 ${order.length} 条评论`, `Expand comments (${order.length})`)} aria-expanded="false" onClick={() => setExpanded(true)}>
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
