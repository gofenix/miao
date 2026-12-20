import type { MarkdownView } from "obsidian";
import type { JSX } from "preact";
import { memo } from "preact/compat";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Attachment, Shape, NoteContext, Message } from "../core/types";
import type { VaultChat } from "../core/vaultChatRunner";
import { AGENT_DISPLAY, AGENT_LABELS, AGENT_ORDER, mentionedAgent, mentionedAnyAgent, type RuntimeSelection } from "../runtime/runtimeSelection";
import { AgentIcon } from "./agentIcon";
import { useQuote } from "./quote";
import { Composer } from "./composer";
import { MenuItem, Popover } from "./popover";
import { type OpenFile, CopyMessage, Elapsed, ReplyBody, followBottom, trackScroll, preserveReadingPosition } from "./reply";
import { Draft, EmptyState, Icon, IconButton, useObservable, type UIActions } from "./shared";

export type ChatProps = {
  chat: VaultChat; shape: Shape; setShape: (shape: Shape) => void; currentNote: () => NoteContext | undefined;
  currentNoteView?: () => MarkdownView | undefined;
  openFile: OpenFile; draft: Draft; actions: UIActions; runtime: RuntimeSelection;
  onNewChat?: () => void;
  drag?: (event: JSX.TargetedPointerEvent<HTMLElement>) => void;
};

// Only live replies and undo operations need a fresh snapshot on each update.
// Capture status separately so completion is visible even after in-place mutation.
const MessageRow = memo(function MessageRow({ item, chat, text, actions, source, openFile, undoDisabled, streaming }:
  Pick<ChatProps, "chat" | "actions" | "openFile"> & {
    item: Message; text: string; source: string; status: Message["status"]; streaming: boolean;
    undoDisabled: boolean;
  }) {
  return <article class={"miao-message " + item.role}>
    {item.role === "assistant" ? <div class="miao-message-label"><AgentIcon agent={item.agent ?? "pi"} size={16} />{AGENT_LABELS[item.agent ?? "pi"]}
      <CopyMessage text={text} actions={actions} /></div> : <CopyMessage text={text} actions={actions} />}
    <ReplyBody message={item} actions={actions} source={source} openFile={openFile} streaming={streaming}
      undo={() => void chat.undoFiles(item.id).catch(actions.report)} undoDisabled={undoDisabled} />
  </article>;
});

export function ChatView({ chat, shape, setShape, currentNote, currentNoteView, openFile, draft, actions, runtime, onNewChat, drag }: ChatProps) {
  useObservable(chat);
  useObservable(runtime);
  const quote = useQuote(text => draft.quote(text));
  const log = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const close = useCallback(() => setMenu(false), []);
  const session = chat.session;
  const active = chat.active;
  const busy = !!active;
  const collapsed = shape === "collapsed";
  const floating = shape !== "docked";
  const items = chat.queue.filter(item => item.chatId === session?.id);
  const note = currentNote(), agent = AGENT_LABELS[runtime.value.agent];
  const filename = note?.path.split("/").at(-1);
  const activeReply = active && session?.id === active.chatId ? session.messages.at(-1) : undefined;
  const scrollEnd = () => { if (log.current) followBottom(log.current, nearBottom); };
  useLayoutEffect(() => {
    nearBottom.current = true;
    scrollEnd();
    if (!transcript.current || !log.current) return;
    const observer = new ResizeObserver(scrollEnd);
    observer.observe(log.current);
    observer.observe(transcript.current);
    return () => observer.disconnect();
  }, [session?.id, shape]);
  if (shape === "minimized") return <button class="miao-capsule" type="button" aria-label={agent + " · 展开对话"} onClick={() => setShape("expanded")}>
    {busy ? <i class="miao-pulse" /> : <AgentIcon agent={runtime.value.agent} size={16} />}<span>{agent}</span>
  </button>;

  function pick(action: () => void) { close(); trigger.current?.focus({ preventScroll: true }); action(); }
  function startNew() {
    chat.newChat();
    onNewChat?.();
  }

  async function submit(text: string, files: Attachment[], immediate = false) {
    const any = mentionedAnyAgent(text, AGENT_ORDER);
    if (any && !runtime.agents.includes(any)) {
      throw new Error(AGENT_DISPLAY[any] + " 已停用，请改选其他 Agent 或在设置中启用。");
    }
    const mentioned = mentionedAgent(text, runtime.agents);
    const choice = mentioned ? runtime.choiceFor(mentioned) : runtime.value;
    let context = currentNote();
    const view = chat.attachNote && context ? currentNoteView?.() : undefined;
    if (context && view?.file?.path === context.path && view.getMode() === "source") {
      const editor = view.editor;
      const from = editor.posToOffset(editor.getCursor("from"));
      const to = editor.posToOffset(editor.getCursor("to"));
      context = { ...context, editor: { anchor: { from, to, target: "body" }, snapshot: editor.getValue() } };
    }
    if (immediate && active === chat.active && chat.matchesActiveNote(chat.attachNote ? context : undefined))
      return chat.steer(text);
    chat.send(text, files, context, choice, runtime.value, session ? undefined : runtime.choices);
    if (collapsed) setShape("expanded");
  }

  return <section class="miao-chat">
    <header class="miao-chat-header" onPointerDown={drag}>
      <button class="miao-pill miao-session-trigger" type="button" ref={trigger}
        aria-label={"当前对话 · " + (session?.title ?? "新对话")} aria-haspopup="dialog" aria-expanded={menu} onClick={() => setMenu(!menu)}>
        <span>{session?.title ?? "新对话"}</span><Icon name="down" size={13} />
      </button>
      {menu && <Popover anchor={trigger} close={close} width={248} label="对话列表">
        <MenuItem text="新建对话" onClick={() => pick(startNew)} />
        {!!chat.entries.length && <><div class="miao-menu-divider" /><div class="miao-menu-caption">历史对话</div>
          <div class="miao-model-list">{chat.entries.map(entry =>
            <MenuItem key={entry.id} text={entry.title} checked={entry.id === session?.id} onClick={() => pick(() => void chat.select(entry.id).catch(actions.report))} />
          )}</div></>}
        <div class="miao-menu-divider" />
        <MenuItem text="删除当前对话" disabled={!session || session.id === active?.chatId || !!chat.undoing} onClick={() => pick(() => {
          if (globalThis.confirm("确定要删除当前对话及其图片附件吗？此操作无法撤销。")) void chat.deleteCurrent().catch(actions.report);
        })} />
      </Popover>}
      <div class="miao-header-spacer" />
      {collapsed && busy && <span class="miao-run-status"><i class="miao-pulse" /><Elapsed at={activeReply?.at ?? active.at} /></span>}
      <IconButton icon="plus" label="新建对话" onClick={startNew} />
      {collapsed && <IconButton icon="expand" label="展开对话" onClick={() => setShape("expanded")} />}
      {floating && <IconButton icon="minimize" label={collapsed ? "最小化对话" : "收起对话"} onClick={() => setShape(collapsed ? "minimized" : "collapsed")} />}
      <IconButton icon={floating ? "panel" : "expand"} label={floating ? "停靠到右侧栏" : "切换为悬浮窗"} onClick={() => setShape(floating ? "docked" : "expanded")} />
    </header>
    {!collapsed && <div class="miao-chat-log" ref={log} onClickCapture={event => preserveReadingPosition(event, nearBottom, 64)}
      onMouseUp={quote.onMouseUp} onKeyUp={quote.onKeyUp} onScroll={event => {
      const el = event.currentTarget;
      trackScroll(el, nearBottom, 64);
    }}>
      {quote.popup}
      <div ref={transcript}>
        {!session?.messages.length && <EmptyState icon="spark"><strong>和你的知识库聊一聊</strong>
          <span>查找笔记、梳理思路，或把想法写下来。</span>
        </EmptyState>}
        {session?.messages.map(item => {
          const streaming = item === activeReply && item.role === "assistant" && !item.status;
          const changing = streaming || item.id === chat.undoing;
          return <MessageRow key={item.id} item={changing ? { ...item } : item} streaming={streaming}
            chat={chat} actions={actions} source={item.sourcePath ?? note?.path ?? ""} openFile={openFile}
            text={item.text} status={item.status} undoDisabled={!!item.fileUndo?.length && (busy || !!chat.undoing)} />;
        })}
      </div>
    </div>}
    <footer class="miao-chat-footer">
      <Composer scope={session?.id} draft={draft} actions={actions} runtime={runtime} allowQueue placeholder={busy ? "输入下一条消息（按回车加入队列）…" : "询问 " + agent + "…"}
        queue={session && items.length ? {
          items, hidden: collapsed, action: key => chat.queuedAction(key), promote: key => chat.promoteQueued(key),
          edit: (key, text) => chat.editQueued(key, text), remove: key => chat.cancelQueued(key),
          resume: chat.paused.has(session.id) ? () => chat.resumeQueue(session.id) : undefined
        } : undefined}
        steer={activeReply?.agent && active?.canSteer && active.item.runtime ? { runtime: active.item.runtime, send: text => submit(text, [], true) } : undefined}
        stop={active && session?.id === active.chatId ? () => chat.stop() : undefined} preserveHeightOnSubmit={collapsed}
        leading={note && <button class={"miao-pill miao-note-context" + (chat.attachNote ? " is-on" : "")} type="button"
          aria-label={chat.attachNote ? "已附带当前笔记：" + note.path + "（点击取消）" : "附带当前笔记：" + note.path}
          title={note.path} aria-pressed={chat.attachNote} onClick={() => chat.toggleAttachNote()}>
          {chat.attachNote ? <><Icon name="file" size={14} /><span>{filename}</span></> : <><Icon name="plus" size={13} /><span>附带 {filename}</span></>}
        </button>}
        submit={submit} />
    </footer>
  </section>;
}
