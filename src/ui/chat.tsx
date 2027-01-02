import { tr } from "../i18n";
import { CompanionPanel } from "./companion";
import type { JSX } from "preact";
import { Fragment, memo } from "preact/compat";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Attachment, Shape, NoteContext, Message } from "../core/types";
import { verifiedEdit } from "../core/vaultUndo";
import { noteTitle } from "../core/noteTitle";
import type { VaultChat } from "../core/vaultChatRunner";
import { AGENT_DISPLAY, AGENT_LABELS, AGENT_ORDER, mentionedAgent, mentionedAnyAgent, type RuntimeSelection } from "../runtime/runtimeSelection";
import { Miao } from "./miao";
import { useQuote } from "./quote";
import { Composer } from "./composer";
import { MenuItem, Popover } from "./popover";
import { type OpenFile, CopyMessage, ReplyBody, followBottom, trackScroll, preserveReadingPosition, commentWhen, dayLabel, sameLocalDay } from "./reply";
import { Draft, refill, Icon, IconButton, useObservable, type UIActions } from "./shared";
import { rowEstimate } from "./streamMarkdown";

type Cursor = { line: number; ch: number };
type ChatNoteView = {
  file?: { path: string } | null;
  getMode(): string;
  editor: {
    getCursor(side: "from" | "to"): Cursor;
    posToOffset(position: Cursor): number;
    getValue(): string;
    focus(): void;
  };
};

export type ChatProps = {
  chat: VaultChat; shape: Shape; setShape: (shape: Shape) => void; currentNote: () => NoteContext | undefined;
  currentNoteView?: () => ChatNoteView | undefined;
  openFile: OpenFile; draft: Draft; draftFor?: (id?: string) => Draft; peekDraft?: (id: string) => Draft | undefined; actions: UIActions; runtime: RuntimeSelection;
  companion?: {
    board: import("../core/companion").Companion;
    jump: (item: import("../core/companion").Finding) => void;
    checkVisible?: () => void;
  };
  onNewChat?: () => void;
  drag?: (event: JSX.TargetedPointerEvent<HTMLElement>) => void;
};

function recallMessage(chat: VaultChat, draft: Draft, ask: Message | undefined, actions: UIActions) {
  const reply = ask?.retryNote === undefined && ask?.replyId
    ? chat.session?.messages.find(m => m.id === ask.replyId) : undefined;
  const path = reply?.sourceAttached && reply.sourcePath;
  refill(draft, ask && path ? { ...ask, retryNote: { path, title: noteTitle(path) } } : ask, actions);
}

function sessionHasImages(chat: VaultChat): boolean {
  return !!chat.session?.messages.some(item => item.attachments?.length);
}

const MessageRow = memo(function MessageRow({ item, chat, text, draft, actions, source, openFile, undoDisabled, streaming, ask, onResend, isLatest, pinned }:
  Pick<ChatProps, "chat" | "actions" | "openFile" | "draft"> & {
    item: Message; text: string; source: string; status: Message["status"]; streaming: boolean;
    undoDisabled: boolean; ask?: Message; onResend?: (ask: Message) => void; isLatest: boolean; pinned?: boolean;
  }) {
  return <article class={"miao-message " + item.role} data-miao-message={item.id} data-miao-pinned={pinned ? "true" : undefined}
    data-miao-live={streaming ? "true" : undefined} style={{ "--miao-row-size": rowEstimate(text) + "px" }}>
    {item.role === "user" && (text || !!item.attachments?.length) && <div class="miao-question-tools">
      {text && <CopyMessage text={text} actions={actions} />}
      <button type="button" class="miao-icon-button" aria-label={tr("填回输入框", "Edit in composer")} onClick={() => recallMessage(chat, draft, item, actions)}><Icon name="pencil" size={14} /></button>
    </div>}
    <ReplyBody chatRow isLatest={isLatest} chatActions={!streaming && item.role === "assistant" ? {
        quote: value => draft.quote(value, { messageId: item.id, excerpt: value }),
        retry: () => recallMessage(chat, draft, ask, actions),
        resend: ask && onResend ? () => onResend(ask) : undefined
      } : undefined} header={item.role === "assistant"} message={item} actions={actions} source={source} openFile={openFile} streaming={streaming}
      undo={() => void chat.undoFiles(item.id).catch(actions.report)} undoDisabled={undoDisabled} />
  </article>;
});

function selectionLines(view?: ChatNoteView) {
  if (!view || view.getMode() !== "source") return "";
  const from = view.editor.getCursor("from"), to = view.editor.getCursor("to");
  if (from.line === to.line && from.ch === to.ch) return "";
  const first = from.line + 1, last = to.line + (to.ch ? 1 : 0);
  return last > first ? tr(`第 ${first}–${last} 行`, `Lines ${first}–${last}`) : tr(`第 ${first} 行`, `Line ${first}`);
}

type ReadingAnchor = { id: string; offset: number };

function captureAnchor(el: HTMLElement): ReadingAnchor | undefined {
  const bounds = el.getBoundingClientRect();
  for (const row of el.querySelectorAll<HTMLElement>("[data-miao-message]")) {
    if (row.closest("[data-miao-pinned]")) continue;
    const rect = row.getBoundingClientRect();
    if (rect.bottom > bounds.top && rect.top < bounds.bottom)
      return { id: row.dataset.miaoMessage!, offset: rect.top - bounds.top };
  }
}

function transcriptRow(el: HTMLElement, id: string) {
  return Array.from(el.querySelectorAll<HTMLElement>(`[data-miao-message="${CSS.escape(id)}"]`))
    .find(row => !row.closest("[data-miao-pinned]"));
}

const INITIAL_WINDOW = 40;
const noCompanion = { subscribe: () => () => {} };

export function ChatView({ chat, companion, shape, setShape, currentNote, currentNoteView, openFile, draft: fallback, draftFor, peekDraft, actions, runtime, onNewChat, drag }: ChatProps) {
  useObservable(chat);
  useObservable(companion?.board ?? noCompanion);
  useObservable(runtime);
  const draft = draftFor?.(chat.session?.id) ?? fallback;
  const [away, setAway] = useState(false);
  const [lines, setLines] = useState("");
  const quote = useQuote((text, source) => draft.quote(text, source));
  const log = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const trigger = useRef<HTMLButtonElement>(null);
  const cat = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [companionOpen, setCompanionOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [focusWatch, setFocusWatch] = useState<{ watchId: string; findingId?: string }>();
  const close = useCallback(() => { setMenu(false); setCompanionOpen(false); setFocusWatch(undefined); setConfirmDelete(false); setRenaming(false); }, []);
  const session = chat.session;
  const messages = session?.messages;
  const askByReplyId = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of messages ?? []) if (m.role === "user" && m.replyId) map.set(m.replyId, m);
    return map;
  }, [messages, messages?.length]);
  const total = messages?.length ?? 0;
  const tail = Math.max(0, total - INITIAL_WINDOW);
  const [windowStart, setWindowStart] = useState(tail);
  const previous = useRef({ id: session?.id, total });
  const reset = previous.current.id !== session?.id;
  const growth = nearBottom.current ? Math.max(0, total - Math.max(INITIAL_WINDOW, previous.current.total)) : 0;
  const startIndex = reset ? tail : Math.min(tail, windowStart + growth);
  const readingAnchorRef = useRef<ReadingAnchor>();
  const automaticTop = useRef<number>();
  const clearAnchor = () => {
    readingAnchorRef.current = undefined;
    automaticTop.current = undefined;
  };
  const restoreAnchor = (el: HTMLElement, anchor: ReadingAnchor) => {
    if (!el.isConnected || !el.clientHeight || nearBottom.current) return;
    const row = transcriptRow(el, anchor.id);
    if (!row) return clearAnchor();
    const delta = row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    if (Math.abs(delta) >= 1) {
      el.scrollTop += delta;
      automaticTop.current = el.scrollTop;
    }
  };
  const visibleMessages = startIndex ? messages?.slice(startIndex) : messages;
  const earlier = Math.min(startIndex, INITIAL_WINDOW);
  // Keep the latest file change accessible even when its turn has left the transcript window.
  const undoIndex = useMemo(() => {
    if (messages && startIndex) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.fileUndo?.some(verifiedEdit)) return i;
      }
    }
    return -1;
  }, [messages, messages?.length, !!startIndex, chat.active?.chatId]);
  const previousChange = undoIndex >= 0 && undoIndex < startIndex ? messages?.[undoIndex] : undefined;
  const paging = useRef<number>();
  const loadEarlier = () => {
    const el = log.current;
    if (!el || !earlier || paging.current === startIndex) return;
    paging.current = startIndex;
    readingAnchorRef.current = captureAnchor(el);
    nearBottom.current = false;
    setWindowStart(startIndex - earlier);
  };
  useLayoutEffect(() => {
    previous.current = { id: session?.id, total };
    paging.current = undefined;
    if (reset) clearAnchor();
    if (windowStart !== startIndex) setWindowStart(startIndex);
    if (log.current && readingAnchorRef.current) {
      restoreAnchor(log.current, readingAnchorRef.current);
      setAway(true);
    }
  }, [session?.id, total, startIndex]);
  const focusNew = useRef<string>();
  useLayoutEffect(() => {
    if (focusNew.current && focusNew.current === session?.id)
      trigger.current?.closest(".miao-chat")?.querySelector<HTMLElement>(".miao-composer-input")?.focus({ preventScroll: true });
    focusNew.current = undefined;
  }, [session?.id]);
  const active = chat.active;
  const busy = !!active;
  const busyHere = !!(active && session?.id === active.chatId);
  const busyElsewhere = !!(active && session && active.chatId !== session.id);
  const collapsed = shape === "collapsed";
  const floating = shape !== "docked";
  const items = chat.queue.filter(item => item.chatId === session?.id);
  const pinned = draft.target;
  const [, refreshTarget] = useState(0);
  useLayoutEffect(() => draft.subscribe(() => {
    if (draft.target !== pinned) refreshTarget(n => n + 1);
  }), [draft, pinned]);
  const attach = pinned === undefined ? chat.attachNote : !!pinned;
  const note = pinned ?? currentNote(), agent = AGENT_LABELS[runtime.value.agent];
  const noteName = note?.title || (note?.path ? noteTitle(note.path) : "");
  const activeReply = active && session?.id === active.chatId ? session.messages.at(-1) : undefined;
  useLayoutEffect(() => {
    const doc = trigger.current?.ownerDocument;
    if (!doc || collapsed || pinned !== undefined || !chat.attachNote || !note) { setLines(""); return; }
    const update = (event?: Event) => {
      if (event && doc.activeElement?.closest(".miao-chat")) return;
      const view = currentNoteView?.();
      setLines(view?.file?.path === note.path ? selectionLines(view) : "");
    };
    update();
    let frame: number | undefined;
    const win = doc.defaultView ?? window;
    const schedule = (event: Event) => {
      frame ??= win.requestAnimationFrame(() => { frame = undefined; update(event); });
    };
    doc.addEventListener("selectionchange", schedule);
    return () => {
      doc.removeEventListener("selectionchange", schedule);
      if (frame !== undefined) win.cancelAnimationFrame(frame);
    };
  }, [note?.path, pinned, chat.attachNote, shape, currentNoteView]);
  const scrollEnd = () => { if (log.current) followBottom(log.current, nearBottom); };
  const stickBottom = () => { clearAnchor(); nearBottom.current = true; setAway(false); scrollEnd(); };
  const resendContext = useRef({ chat, runtime, stickBottom });
  resendContext.current = { chat, runtime, stickBottom };
  const onResend = useCallback((ask: Message) => {
    const { chat, runtime, stickBottom } = resendContext.current;
    stickBottom();
    const note = ask.retryNote;
    chat.send(ask.text, ask.attachments ?? [], note ? { path: note.path, title: note.title, location: note.location } : undefined,
      runtime.value, runtime.value, undefined, !!note);
  }, []);
  useLayoutEffect(() => {
    clearAnchor(); setAway(false); nearBottom.current = true;
    scrollEnd();
    if (!transcript.current || !log.current) return;
    const observer = new ResizeObserver(() => {
      if (nearBottom.current) scrollEnd();
      else if (log.current && readingAnchorRef.current) restoreAnchor(log.current, readingAnchorRef.current);
    });
    observer.observe(log.current);
    observer.observe(transcript.current);
    return () => { clearAnchor(); observer.disconnect(); };
  }, [session?.id, shape]);
  const [target, setTarget] = useState<{ id: string; chatId: string; context: boolean }>();
  useLayoutEffect(() => {
    if (!target) return;
    setTarget(undefined);
    const el = log.current;
    if (!el || target.chatId !== session?.id) return;
    const row = transcriptRow(el, target.id);
    if (!row) return;
    row.scrollIntoView({ block: target.context ? "nearest" : "center", inline: "nearest" });
    automaticTop.current = el.scrollTop;
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 64;
    readingAnchorRef.current = nearBottom.current ? undefined
      : { id: target.id, offset: row.getBoundingClientRect().top - el.getBoundingClientRect().top };
    setAway(!nearBottom.current);
  }, [target, session?.id]);
  const reveal = useCallback((id: string, context: boolean) => {
    const index = messages?.findIndex(message => message.id === id) ?? -1;
    if (index < 0 || !session || !log.current) return false;
    clearAnchor();
    setTarget({ id, chatId: session.id, context });
    nearBottom.current = false;
    if (context || index < startIndex) setWindowStart(Math.min(startIndex, Math.max(0, index - 4)));
    return true;
  }, [messages, session?.id, startIndex]);
  useLayoutEffect(() => {
    const request = chat.revealRequest;
    if (!request || request.chatId !== session?.id || !log.current) return;
    chat.consumeReveal(request.seq);
    reveal(request.messageId, false);
  }, [chat, chat.revealRequest, session?.id, shape, reveal]);
  useLayoutEffect(() => {
    const section = log.current?.closest(".miao-chat");
    const onReveal = (event: Event) => {
      const { detail } = event as CustomEvent<{ messageId: string; found?: boolean }>;
      if (detail?.messageId && reveal(detail.messageId, true)) detail.found = true;
    };
    section?.addEventListener("miao-reveal-message", onReveal);
    return () => section?.removeEventListener("miao-reveal-message", onReveal);
  }, [shape, reveal]);
  const last = session?.messages.at(-1);
  const running = useRef<string>();
  const [finished, setFinished] = useState<string>();
  useLayoutEffect(() => {
    if (activeReply?.role === "assistant") {
      running.current = activeReply.id;
      setFinished(undefined);
    } else {
      setFinished(last?.status === "done" && running.current === last.id ? last.id : undefined);
      running.current = undefined;
    }
  }, [activeReply?.id, last?.id, session?.id]);
  const state = companion?.board.state ?? (activeReply ? "writing" : finished && finished === last?.id ? "done" : "idle");
  const unread = !!companion?.board.hasUnread;
  const signal = state === "attention" ? tr("等你看看", "Needs attention") : unread ? tr("有新回复", "New reply") : state === "done" ? tr("刚忙完", "Just finished") : state === "writing" ? tr("在写", "Writing") : "";
  const nextUnread = companion?.board.nextUnread;
  const hasCurrentUnread = !!(companion && session && companion.board.unread.some(f => f.kind === "chat" && f.target === session.id));
  useLayoutEffect(() => {
    if (shape === "minimized" || collapsed || !hasCurrentUnread) return;
    companion?.checkVisible?.();
  }, [shape, collapsed, session?.id, session?.messages.length, last?.id, hasCurrentUnread, companion]);
  const openUnread = (fallback: () => void) => {
    if (!companion || !nextUnread) { fallback(); return; }
    if (nextUnread.kind === "watch") {
      setFocusWatch({ watchId: nextUnread.target, findingId: nextUnread.id });
      setCompanionOpen(true);
      setMenu(false);
      if (shape === "minimized") setShape("expanded");
      return;
    }
    setMenu(false);
    setCompanionOpen(false);
    setFocusWatch(undefined);
    companion.jump(nextUnread);
  };
  const panelFirst = shape === "expanded" || shape === "docked";
  const catAction = panelFirst && nextUnread?.kind !== "watch"
    ? (companionOpen ? tr("收起陪伴动态", "Hide activity") : tr("陪伴动态", "Activity"))
    : nextUnread
    ? (nextUnread.kind === "watch"
      ? tr("查看跟进动态 · ", "View follow-up · ") + nextUnread.title
      : (nextUnread.attention ? tr("处理动态 · ", "Review · ") : tr("查看未读 · ", "View unread · ")) + nextUnread.title)
    : collapsed ? tr("展开当前对话", "Expand current chat") : tr("回到输入框", "Back to composer");
  const queueBadge = (collapsed || shape === "minimized") && (items.length > 0 || !!(session && chat.paused?.has(session.id)));
  if (shape === "minimized") return <button class="miao-capsule" type="button" data-state={state}
    aria-label={nextUnread ? agent + " · " + signal + " · " + nextUnread.title : agent + (signal ? " · " + signal : "") + tr(" · 展开对话", " · Open chat")}
    onClick={() => openUnread(() => setShape("expanded"))}>
    <Miao state={state} unread={unread} /><span>{signal || agent}</span>
    {queueBadge && <i class="miao-queue-badge" aria-hidden="true" />}
  </button>;

  function pick(action: () => void) { close(); trigger.current?.focus({ preventScroll: true }); action(); }
  function startNew() {
    if (session && !session.messages.length && !items.length && !draft.text && !draft.chips.length && !draft.attachments.length) {
      focusNew.current = session.id;
      trigger.current?.closest(".miao-chat")?.querySelector<HTMLElement>(".miao-composer-input")?.focus({ preventScroll: true });
      return;
    }
    chat.newChat();
    onNewChat?.();
    focusNew.current = chat.session?.id;
  }

  async function submit(text: string, files: Attachment[], immediate = false) {
    const any = mentionedAnyAgent(text, AGENT_ORDER);
    if (any && !runtime.agents.includes(any)) {
      throw new Error(AGENT_DISPLAY[any] + tr(" 已停用，请改选其他伙伴或在设置中启用。", " is disabled. Choose another agent or enable it in settings."));
    }
    const mentioned = mentionedAgent(text, runtime.agents);
    const choice = mentioned ? runtime.choiceFor(mentioned) : runtime.value;
    let context: NoteContext | undefined = pinned === undefined ? currentNote() : pinned ?? undefined;
    const view = pinned === undefined && chat.attachNote && context ? currentNoteView?.() : undefined;
    if (context && view?.file?.path === context.path && view.getMode() === "source") {
      const editor = view.editor;
      const from = editor.posToOffset(editor.getCursor("from"));
      const to = editor.posToOffset(editor.getCursor("to"));
      context = { ...context, editor: { anchor: { from, to, target: "body" }, snapshot: editor.getValue() } };
    }
    if (session?.id !== chat.session?.id) throw new Error(tr("对话已切换，消息未发送。", "You switched chats. Your message wasn’t sent."));
    if (immediate) {
      if (!active || active !== chat.active || active.chatId !== session?.id) throw new Error(tr("当前回复已结束，请重新发送。", "The reply has finished. Send your message again."));
      if (!chat.matchesActiveNote(attach ? context : undefined))
        throw new Error(tr("笔记或选区已变化。未发送补充，请按回车加入队列。", "The note or selection changed. Your follow-up wasn’t sent. Press Enter to queue it."));
      stickBottom();
      return chat.steer(text);
    }
    chat.send(text, files, context, choice, runtime.value, session ? undefined : runtime.choices, attach);
    stickBottom();
    if (collapsed) setShape("expanded");
  }

  const waiting = session && items.length > 0 && active && active.chatId !== session.id && !chat.paused.has(session.id);
  const waitingTitle = waiting ? (chat.entries.find(e => e.id === active.chatId)?.title ?? tr("上一段对话", "Previous chat")) : "";
  const queueByChat = menu ? new Map([...chat.queue].reverse().map(item => [item.chatId, item])) : undefined;
  const history = menu ? chat.entries.flatMap(entry => {
    const saved = entry.id === session?.id ? draft : peekDraft?.(entry.id);
    const queued = queueByChat?.get(entry.id);
    const pending = saved?.text.slice(0, 80).trim() || saved?.chips[0]?.text || saved?.attachments[0]?.name || (saved?.failed.length ? tr("未发送的消息", "Unsent message") : undefined);
    if (!pending && !queued && !saved?.pending && entry.empty) return [];
    const original = entry.title.replace(/^\s*>\s*/, "");
    const draftTitle = pending?.slice(0, 40) || (queued ? (queued.text || tr("图片", "Image")).slice(0, 40) : "");
    const title = entry.empty && draftTitle ? draftTitle : original;
    const subtitle = [
      entry.empty ? original : pending ? tr("草稿 · ", "Draft · ") + pending.slice(0, 40) : queued ? tr("排队 · ", "Queued · ") + (queued.text || tr("图片", "Image")) : "",
      commentWhen(entry.updatedAt)
    ].filter(Boolean).join(" · ");
    return [{ ...entry, title, subtitle, thumbnail: saved?.attachments[0]?.path ?? queued?.attachments[0]?.path ?? entry.thumbnail, live: entry.id === active?.chatId }];
  }) : [];
  const placeholder = busyHere ? tr("接着说，或补充一句…", "Add a follow-up…")
    : busyElsewhere ? tr(`「${waitingTitle}」还在回复，可以先写着…`, `Waiting for “${waitingTitle}”. Start typing…`)
    : tr(`和 ${agent} 聊聊…`, `Chat with ${agent}…`);
  return <section class="miao-chat">
    <header class="miao-chat-header" onPointerDown={drag}>
      {companion && <button type="button" class="miao-icon-button miao-companion-button" ref={cat} aria-label={catAction}
        aria-expanded={companionOpen} aria-haspopup="dialog"
        onClick={() => {
          if (panelFirst && nextUnread?.kind !== "watch") {
            setMenu(false);
            setFocusWatch(undefined);
            setCompanionOpen(open => !open);
            return;
          }
          openUnread(() => {
            setMenu(false);
            setFocusWatch(undefined);
            setCompanionOpen(open => !open);
            if (collapsed) setShape("expanded");
          });
        }}><Miao state={state} unread={unread} /></button>}
      {companion && companionOpen && <Popover anchor={cat} close={close} width={320} align="start" label={tr("陪伴动态", "Activity")}>
        <CompanionPanel board={companion.board} focusWatch={focusWatch} openFile={openFile} actions={actions}
          jump={item => { close(); companion.jump(item); }} />
      </Popover>}
      <button class="miao-pill miao-session-trigger" type="button" ref={trigger}
        aria-label={tr("当前对话 · ", "Current chat · ") + (session?.title ?? tr("新对话", "New chat"))} aria-haspopup="dialog" aria-expanded={menu} onClick={() => { setFocusWatch(undefined); setCompanionOpen(false); setConfirmDelete(false); setRenaming(false); setMenu(!menu); }}>
        {!companion && (collapsed || !!session?.messages.length) && <Miao state={state} unread={unread} />}
        <span>{session?.title ?? tr("新对话", "New chat")}</span><Icon name="down" size={13} />
      </button>
      {menu && <Popover anchor={trigger} close={close} width={248} align="start" label={tr("对话列表", "Chats")}>
        <MenuItem text={tr("新建对话", "New chat")} onClick={() => pick(startNew)} />
        {session && !renaming && <MenuItem text={tr("重命名当前对话", "Rename chat")} onClick={() => { setRenaming(true); setRenameText(session.title); }} />}
        {renaming && <form class="miao-rename-chat" onSubmit={event => {
          event.preventDefault();
          chat.renameCurrent(renameText);
          setRenaming(false);
        }}>
          <input class="miao-model-search" value={renameText} aria-label={tr("对话标题", "Chat title")}
            onInput={event => setRenameText(event.currentTarget.value)} />
          <button type="submit" class="miao-text-button">{tr("保存", "Save")}</button>
        </form>}
        {!!history.length && <><div class="miao-menu-divider" /><div class="miao-menu-caption">{tr("历史对话", "Chat history")}</div>
          <div class="miao-model-list">{history.map(entry =>
            <div key={entry.id} class={"miao-history-item" + (entry.live ? " is-live" : "")}>
              {entry.live && <i class="miao-live-dot" aria-hidden="true" />}
              <MenuItem thumbnail={entry.thumbnail && actions.preview?.(entry.thumbnail)} text={entry.title} subtext={entry.subtitle} checked={entry.id === session?.id}
                onClick={() => pick(() => {
                  if (collapsed) setShape("expanded");
                  void chat.select(entry.id).catch(actions.report);
                })} />
            </div>
          )}</div></>}
        <div class="miao-menu-divider" />
        {!confirmDelete ? <MenuItem text={tr("删除当前对话", "Delete chat")} disabled={!session || session.id === active?.chatId || !!chat.undoing}
          onClick={() => setConfirmDelete(true)} />
          : <div class="miao-delete-confirm">
            <small>{sessionHasImages(chat) ? tr("删除这段对话及其图片附件？此操作无法撤销。", "Delete this chat and its images? This can’t be undone.") : tr("删除这段对话？此操作无法撤销。", "Delete this chat? This can’t be undone.")}</small>
            <button type="button" class="miao-text-button" onClick={() => setConfirmDelete(false)}>{tr("取消", "Cancel")}</button>
            <button type="button" class="miao-text-button" onClick={() => pick(() => void chat.deleteCurrent().catch(actions.report))}>{tr("删除", "Delete")}</button>
          </div>}
      </Popover>}
      <div class="miao-header-spacer" />
      {collapsed && busy && queueBadge && <i class="miao-queue-badge" aria-label={tr("有排队消息", "Messages queued")} />}
      {collapsed && queueBadge && !busy && <i class="miao-queue-badge" aria-label={tr("有排队消息", "Messages queued")} />}
      <IconButton icon="plus" label={tr("新建对话", "New chat")} onClick={startNew} />
      {collapsed && <IconButton icon="expand" label={tr("展开对话", "Expand chat")} onClick={() => setShape("expanded")} />}
      {floating && <IconButton icon="minimize" label={collapsed ? tr("最小化对话", "Minimize chat") : tr("收起对话", "Collapse chat")} onClick={() => setShape(collapsed ? "minimized" : "collapsed")} />}
      <IconButton icon={floating ? "panel" : "float"} label={floating ? tr("停靠到右侧栏", "Dock in right sidebar") : tr("切换为悬浮窗", "Float chat")} onClick={() => setShape(floating ? "docked" : "expanded")} />
    </header>
    {!collapsed && <div class="miao-chat-log" ref={log} onClickCapture={event => preserveReadingPosition(event, nearBottom, 64)}
      onMouseUp={quote.onMouseUp} onKeyUp={quote.onKeyUp} onScroll={event => {
      const el = event.currentTarget;
      const adjusted = automaticTop.current !== undefined && Math.abs(automaticTop.current - el.scrollTop) < 1;
      automaticTop.current = undefined;
      if (!adjusted) {
        trackScroll(el, nearBottom, 64);
        readingAnchorRef.current = nearBottom.current ? undefined : captureAnchor(el);
      }
      setAway(!nearBottom.current);
      if (!adjusted && el.scrollTop < 120 && readingAnchorRef.current) loadEarlier();
      if (hasCurrentUnread) companion?.checkVisible?.();
    }}>
      {quote.popup}
      <div ref={transcript} class={(visibleMessages?.length ?? 0) > INITIAL_WINDOW ? "miao-long-transcript" : undefined}>
        {previousChange && <>
          <div class="miao-day-sep" role="separator">{tr("最近的文件修改", "Latest file change")}</div>
          <MessageRow pinned item={chat.undoing === previousChange.id ? { ...previousChange } : previousChange}
            streaming={false} isLatest={false} chat={chat} draft={draft} actions={actions}
            source={previousChange.sourcePath ?? note?.path ?? ""} openFile={openFile}
            text={previousChange.text} status={previousChange.status} undoDisabled={busy || !!chat.undoing}
            ask={askByReplyId.get(previousChange.id)} onResend={busy ? undefined : onResend} />
        </>}
        {!session?.messages.length && !items.length && <div class="miao-empty"><Miao state="curious" size={68} />
          <strong>{noteName ? tr(`聊聊《${noteName}》`, `Discuss “${noteName}”`) : tr("随时聊一聊", "Start a conversation")}</strong>
          <span>{noteName ? tr("可以一起改段落、留批注，或聊聊下一步。", "Revise a paragraph, leave a comment, or discuss what comes next.") : tr("理清思路、翻找旧笔记，或把想法写下来。", "Explore an idea, find old notes, or start a draft.")}</span>
        </div>}
        {earlier > 0 && <button type="button" class="miao-text-button miao-earlier" onClick={loadEarlier}>
          {tr(`查看更早的 ${earlier} 条消息`, `Load ${earlier} earlier messages`)}
        </button>}
        {visibleMessages?.map((item, index) => {
          const streaming = item === activeReply && item.role === "assistant" && !item.status;
          const changing = streaming || item.id === chat.undoing;
          const prev = visibleMessages[index - 1];
          const split = prev ? !sameLocalDay(prev.at, item.at) : startIndex > 0;
          const ask = item.role === "assistant" ? askByReplyId.get(item.id) : undefined;
          return <Fragment key={item.id}>
            {split && <div class="miao-day-sep" role="separator">{dayLabel(item.at)}</div>}
            <MessageRow item={changing ? { ...item } : item} streaming={streaming} isLatest={index === visibleMessages.length - 1}
              chat={chat} draft={draft} actions={actions} source={item.sourcePath ?? note?.path ?? ""} openFile={openFile}
              text={item.text} status={item.status} undoDisabled={!!item.fileUndo?.length && (busy || !!chat.undoing)}
              ask={ask} onResend={ask && !busy ? onResend : undefined} />
          </Fragment>;
        })}
      </div>
    </div>}
    <footer class="miao-chat-footer">
      {!collapsed && away && <button type="button" class="miao-latest" onClick={() => {
        stickBottom();
        if (hasCurrentUnread) companion?.checkVisible?.();
      }}>{tr("↓ 回到最新", "↓ Latest")}</button>}
      {waiting && <button class="miao-text-button miao-chat-wait" type="button" onClick={() => void chat.select(active.chatId).catch(actions.report)}>
        {tr(`等待「${waitingTitle}」结束 · 查看`, `Waiting for “${waitingTitle}” · View`)}
      </button>}
      <Composer key={session?.id ?? ""} scope={session?.id} history={() => (session?.messages ?? []).filter(m => m.role === "user").map(ask => {
        const reply = ask.retryNote === undefined && ask.replyId ? session!.messages.find(m => m.id === ask.replyId) : undefined;
        const path = reply?.sourceAttached && reply.sourcePath;
        return path ? { ...ask, retryNote: { path, title: noteTitle(path) } } : ask;
      })} draft={draft} actions={actions} runtime={runtime} allowQueue placeholder={placeholder}
        queue={session && items.length ? {
          items, hidden: collapsed, action: key => chat.queuedAction(key), reason: key => chat.queuedReason(key),
          promote: key => chat.promoteQueued(key),
          edit: (key, text, files) => chat.editQueued(key, text, files), remove: key => chat.cancelQueued(key),
          move: (key, target) => chat.moveQueued(key, target), editableMedia: true,
          resume: chat.paused.has(session.id) ? () => chat.resumeQueue(session.id) : undefined
        } : undefined}
        steer={activeReply?.agent && active?.canSteer && active.item.runtime ? { runtime: active.item.runtime, send: text => submit(text, [], true) } : undefined}
        stop={active && session?.id === active.chatId ? () => chat.stop() : undefined} preserveHeightOnSubmit={collapsed}
        leading={pinned !== undefined ? <button type="button" class={"miao-pill miao-note-context" + (pinned ? " is-on" : "")}
          aria-label={(pinned?.path ?? tr("未附带笔记", "No note attached")) + tr(" · 点击恢复当前笔记设置", " · Click to use the current note again")} onClick={() => draft.releaseTarget()}>
          <Icon name="file" size={14} /><span>{pinned ? (pinned.title || noteTitle(pinned.path)) : tr("未附带笔记", "No note attached")}</span>
          {pinned?.location && <small>{pinned.location.from === pinned.location.to ? tr("原位置", "Original location") : tr("原选区", "Original selection")}</small>}
        </button> : note && <button class={"miao-pill miao-note-context" + (chat.attachNote ? " is-on" : "")} type="button"
          aria-label={chat.attachNote ? tr("已附带当前笔记：", "Attached note: ") + noteName + tr("（点击取消）", " (click to detach)") : tr("附带当前笔记：", "Attach current note: ") + noteName}
          aria-pressed={chat.attachNote} onClick={() => chat.toggleAttachNote()}>
          {chat.attachNote ? <><Icon name="file" size={14} /><span>{noteName}</span>{lines && <small>{lines}</small>}</> : <><Icon name="plus" size={13} /><span class="miao-note-attach">{tr("附带", "Attach")}</span><span class="miao-note-name">{noteName}</span><span class="miao-note-short">{tr("笔记", "Note")}</span></>}
        </button>}
        submit={submit} />
    </footer>
  </section>;
}
