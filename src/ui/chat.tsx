import { FollowMenu } from "./companion";
import type { MarkdownView } from "obsidian";
import type { JSX } from "preact";
import { memo } from "preact/compat";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Attachment, Shape, NoteContext, Message } from "../core/types";
import type { VaultChat } from "../core/vaultChatRunner";
import { AGENT_DISPLAY, AGENT_LABELS, AGENT_ORDER, mentionedAgent, mentionedAnyAgent, type RuntimeSelection } from "../runtime/runtimeSelection";
import { Miao } from "./miao";
import { useQuote } from "./quote";
import { Composer } from "./composer";
import { MenuItem, Popover } from "./popover";
import { type OpenFile, CopyMessage, Elapsed, ReplyBody, followBottom, trackScroll, preserveReadingPosition } from "./reply";
import { Draft, refill, Icon, IconButton, useObservable, type UIActions } from "./shared";

export type ChatProps = {
  chat: VaultChat; shape: Shape; setShape: (shape: Shape) => void; currentNote: () => NoteContext | undefined;
  currentNoteView?: () => MarkdownView | undefined;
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
  // Older chats recorded the attachment only on the corresponding reply.
  const reply = ask?.retryNote === undefined && ask?.replyId
    ? chat.session?.messages.find(m => m.id === ask.replyId) : undefined;
  const path = reply?.sourceAttached && reply.sourcePath;
  refill(draft, ask && path ? { ...ask, retryNote: { path, title: path.split("/").at(-1)! } } : ask, actions);
}

// Only live replies and undo operations need a fresh snapshot on each update.
// Capture status separately so completion is visible even after in-place mutation.
const MessageRow = memo(function MessageRow({ item, chat, text, draft, actions, source, openFile, undoDisabled, streaming }:
  Pick<ChatProps, "chat" | "actions" | "openFile" | "draft"> & {
    item: Message; text: string; source: string; status: Message["status"]; streaming: boolean;
    undoDisabled: boolean;
  }) {
  const previous = () => chat.session?.messages.find(m => m.role === "user" && m.replyId === item.id);
  return <article class={"miao-message " + item.role} data-miao-message={item.id}>
    {item.role === "user" && (text || !!item.attachments?.length) && <div class="miao-question-tools">
      {text && <CopyMessage text={text} actions={actions} />}
      <button type="button" class="miao-icon-button" aria-label="重新编辑消息" title="重新编辑消息" onClick={() => recallMessage(chat, draft, item, actions)}><Icon name="pencil" size={14} /></button>
    </div>}
    <ReplyBody chatRow chatActions={!streaming && item.role === "assistant" ? {
        quote: value => draft.quote(value, { messageId: item.id, excerpt: value }),
        retry: () => recallMessage(chat, draft, previous(), actions)
      } : undefined} header={item.role === "assistant"} message={item} actions={actions} source={source} openFile={openFile} streaming={streaming}
      undo={() => void chat.undoFiles(item.id).catch(actions.report)} undoDisabled={undoDisabled} />
  </article>;
});

function selectionLines(view?: MarkdownView) {
  if (!view || view.getMode() !== "source") return "";
  const from = view.editor.getCursor("from"), to = view.editor.getCursor("to");
  if (from.line === to.line && from.ch === to.ch) return "";
  const first = from.line + 1, last = to.line + (to.ch ? 1 : 0);
  return "L" + first + (last > first ? "–" + last : "");
}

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
  const [menu, setMenu] = useState(false);
  const [focusWatch, setFocusWatch] = useState<{ watchId: string; findingId?: string }>();
  const close = useCallback(() => { setMenu(false); setFocusWatch(undefined); }, []);
  const session = chat.session;
  const focusNew = useRef<string>();
  useLayoutEffect(() => {
    if (focusNew.current && focusNew.current === session?.id)
      trigger.current?.closest(".miao-chat")?.querySelector<HTMLElement>(".miao-composer-input")?.focus({ preventScroll: true });
    focusNew.current = undefined;
  }, [session?.id]);
  const active = chat.active;
  const busy = !!active;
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
  const filename = note?.path.split("/").at(-1);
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
    doc.addEventListener("selectionchange", update);
    return () => doc.removeEventListener("selectionchange", update);
  }, [note?.path, pinned, chat.attachNote, shape, currentNoteView]);
  const scrollEnd = () => { if (log.current) followBottom(log.current, nearBottom); };
  useLayoutEffect(() => {
    setAway(false); nearBottom.current = true;
    scrollEnd();
    if (!transcript.current || !log.current) return;
    const observer = new ResizeObserver(scrollEnd);
    observer.observe(log.current);
    observer.observe(transcript.current);
    return () => observer.disconnect();
  }, [session?.id, shape]);
  // Only celebrate a live transition, never a restored history item.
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
  const signal = state === "attention" ? "需处理" : state === "done" ? "有新动态" : state === "writing" ? "处理中" : "";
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
      setMenu(true);
      if (shape === "minimized") setShape("expanded");
      return;
    }
    setMenu(false);
    setFocusWatch(undefined);
    companion.jump(nextUnread);
  };
  const catAction = nextUnread
    ? (nextUnread.kind === "watch"
      ? "查看跟进动态 · " + nextUnread.title
      : (nextUnread.attention ? "处理动态 · " : "查看未读 · ") + nextUnread.title)
    : collapsed ? "展开当前对话" : "回到输入框";
  if (shape === "minimized") return <button class="miao-capsule" type="button"
    aria-label={nextUnread ? agent + " · " + signal + " · " + nextUnread.title : agent + (signal ? " · " + signal : "") + " · 展开对话"}
    onClick={() => openUnread(() => setShape("expanded"))}>
    <Miao state={state} /><span>{signal || agent}</span>
  </button>;

  function pick(action: () => void) { close(); trigger.current?.focus({ preventScroll: true }); action(); }
  function startNew() {
    chat.newChat();
    onNewChat?.();
    focusNew.current = chat.session?.id;
  }

  async function submit(text: string, files: Attachment[], immediate = false) {
    const any = mentionedAnyAgent(text, AGENT_ORDER);
    if (any && !runtime.agents.includes(any)) {
      throw new Error(AGENT_DISPLAY[any] + " 已停用，请改选其他 Agent 或在设置中启用。");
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
    if (session?.id !== chat.session?.id) throw new Error("对话已切换，消息未发送。");
    if (immediate) {
      if (!active || active !== chat.active || active.chatId !== session?.id) throw new Error("当前回复已结束，请重新发送。");
      if (!chat.matchesActiveNote(attach ? context : undefined))
        throw new Error("笔记或选区已变化。未发送补充，请按回车加入队列。");
      return chat.steer(text);
    }
    chat.send(text, files, context, choice, runtime.value, session ? undefined : runtime.choices, attach);
    if (collapsed) setShape("expanded");
  }

  const waiting = session && items.length > 0 && active && active.chatId !== session.id && !chat.paused.has(session.id);
  const queueByChat = menu ? new Map([...chat.queue].reverse().map(item => [item.chatId, item])) : undefined;
  const history = menu ? chat.entries.flatMap(entry => {
    const saved = entry.id === session?.id ? draft : peekDraft?.(entry.id);
    const queued = queueByChat?.get(entry.id);
    const pending = saved?.text.slice(0, 80).trim() || saved?.chips[0]?.text || saved?.attachments[0]?.name || (saved?.failed.length ? "未发送的消息" : undefined);
    if (!pending && !queued && !saved?.pending && entry.empty) return [];
    const title = pending ? "草稿 · " + pending.slice(0, 40) : queued ? "排队 · " + (queued.text || "图片") : entry.title;
    return [{ ...entry, title, thumbnail: saved?.attachments[0]?.path ?? queued?.attachments[0]?.path ?? entry.thumbnail }];
  }) : [];
  return <section class="miao-chat">
    <header class="miao-chat-header" onPointerDown={drag}>
      {companion && <button type="button" class="miao-icon-button miao-companion-button" aria-label={catAction}
        title={nextUnread ? catAction : [signal, catAction].filter(Boolean).join(" · ")}
        onClick={e => {
          const target = e.currentTarget;
          openUnread(() => {
            if (collapsed) setShape("expanded");
            else target.closest(".miao-chat")?.querySelector<HTMLElement>(".miao-chat-footer [contenteditable=true]")?.focus({ preventScroll: true });
          });
        }}><Miao state={state} /></button>}
      <button class="miao-pill miao-session-trigger" type="button" ref={trigger}
        aria-label={"当前对话 · " + (session?.title ?? "新对话")} aria-haspopup="dialog" aria-expanded={menu} onClick={() => { setFocusWatch(undefined); setMenu(!menu); }}>
        {!companion && (collapsed || !!session?.messages.length) && <Miao state={state} />}
        <span>{session?.title ?? "新对话"}</span><Icon name="down" size={13} />
      </button>
      {menu && <Popover anchor={trigger} close={close} width={248} label="对话列表">
        {companion && <FollowMenu board={companion.board} focusWatch={focusWatch} jump={item => { close(); companion.jump(item); }} />}
        <MenuItem text="新建对话" onClick={() => pick(startNew)} />
        {!!history.length && <><div class="miao-menu-divider" /><div class="miao-menu-caption">历史对话</div>
          <div class="miao-model-list">{history.map(entry =>
            <MenuItem key={entry.id} thumbnail={entry.thumbnail && actions.preview?.(entry.thumbnail)} text={entry.title} subtext={new Date(entry.updatedAt).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} checked={entry.id === session?.id} onClick={() => pick(() => void chat.select(entry.id).catch(actions.report))} />
          )}</div></>}
        <div class="miao-menu-divider" />
        <MenuItem text="删除当前对话" disabled={!session || session.id === active?.chatId || !!chat.undoing} onClick={() => pick(() => {
          if (globalThis.confirm("确定要删除当前对话及其图片附件吗？此操作无法撤销。")) void chat.deleteCurrent().catch(actions.report);
        })} />
      </Popover>}
      <div class="miao-header-spacer" />
      {collapsed && busy && <span class="miao-run-status"><Elapsed at={activeReply?.at ?? active.at} /></span>}
      <IconButton icon="plus" label="新建对话" onClick={startNew} />
      {collapsed && <IconButton icon="expand" label="展开对话" onClick={() => setShape("expanded")} />}
      {floating && <IconButton icon="minimize" label={collapsed ? "最小化对话" : "收起对话"} onClick={() => setShape(collapsed ? "minimized" : "collapsed")} />}
      <IconButton icon={floating ? "panel" : "expand"} label={floating ? "停靠到右侧栏" : "切换为悬浮窗"} onClick={() => setShape(floating ? "docked" : "expanded")} />
    </header>
    {!collapsed && <div class="miao-chat-log" ref={log} onClickCapture={event => preserveReadingPosition(event, nearBottom, 64)}
      onMouseUp={quote.onMouseUp} onKeyUp={quote.onKeyUp} onScroll={event => {
      const el = event.currentTarget;
      trackScroll(el, nearBottom, 64);
      setAway(!nearBottom.current);
      if (hasCurrentUnread) companion?.checkVisible?.();
    }}>
      {quote.popup}
      <div ref={transcript}>
        {!session?.messages.length && !items.length && <div class="miao-empty"><Miao state="curious" size={68} /><strong>和你的知识库聊一聊</strong>
          <span>查找笔记、梳理思路，或把想法写下来。</span>
        </div>}
        {session?.messages.map(item => {
          const streaming = item === activeReply && item.role === "assistant" && !item.status;
          const changing = streaming || item.id === chat.undoing;
          return <MessageRow key={item.id} item={changing ? { ...item } : item} streaming={streaming}
            chat={chat} draft={draft} actions={actions} source={item.sourcePath ?? note?.path ?? ""} openFile={openFile}
            text={item.text} status={item.status} undoDisabled={!!item.fileUndo?.length && (busy || !!chat.undoing)} />;
        })}
      </div>
    </div>}
    <footer class="miao-chat-footer">
      {!collapsed && away && <button type="button" class="miao-latest" onClick={() => {
        nearBottom.current = true; setAway(false); scrollEnd();
        if (hasCurrentUnread) companion?.checkVisible?.();
      }}>↓ 回到最新</button>}
      {waiting && <button class="miao-text-button miao-chat-wait" type="button" onClick={() => void chat.select(active.chatId).catch(actions.report)}>
        等待「{chat.entries.find(e => e.id === active.chatId)?.title ?? "上一段对话"}」结束 · 查看
      </button>}
      <Composer key={session?.id ?? ""} scope={session?.id} recall={() => {
        const last = session?.messages.slice().reverse().find(m => m.role === "user");
        if (last) recallMessage(chat, draft, last, actions);
      }} draft={draft} actions={actions} runtime={runtime} allowQueue placeholder={busy ? "继续回复…" : "询问 " + agent + "…"}
        queue={session && items.length ? {
          items, hidden: collapsed, action: key => chat.queuedAction(key), promote: key => chat.promoteQueued(key),
          edit: (key, text) => chat.editQueued(key, text), remove: key => chat.cancelQueued(key),
          resume: chat.paused.has(session.id) ? () => chat.resumeQueue(session.id) : undefined
        } : undefined}
        steer={activeReply?.agent && active?.canSteer && active.item.runtime ? { runtime: active.item.runtime, send: text => submit(text, [], true) } : undefined}
        stop={active && session?.id === active.chatId ? () => chat.stop() : undefined} preserveHeightOnSubmit={collapsed}
        leading={pinned !== undefined ? <button type="button" class={"miao-pill miao-note-context" + (pinned ? " is-on" : "")}
          title={(pinned?.path ?? "未附带笔记") + " · 点击恢复当前笔记设置"} onClick={() => draft.releaseTarget()}>
          <Icon name="file" size={14} /><span>{pinned ? filename : "未附带笔记"}</span>
          {pinned?.location && <small>{pinned.location.from === pinned.location.to ? "原位置" : "原选区"}</small>}
        </button> : note && <button class={"miao-pill miao-note-context" + (chat.attachNote ? " is-on" : "")} type="button"
          aria-label={chat.attachNote ? "已附带当前笔记：" + note.path + "（点击取消）" : "附带当前笔记：" + note.path}
          title={[note.path, lines].filter(Boolean).join(" · ")} aria-pressed={chat.attachNote} onClick={() => chat.toggleAttachNote()}>
          {chat.attachNote ? <><Icon name="file" size={14} /><span>{filename}</span>{lines && <small>{lines}</small>}</> : <><Icon name="plus" size={13} /><span>附带 <span class="miao-note-name">{filename}</span><span class="miao-note-short">笔记</span></span></>}
        </button>}
        submit={submit} />
    </footer>
  </section>;
}
