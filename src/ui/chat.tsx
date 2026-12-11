import type { JSX } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Shape, NoteContext } from "../core/types";
import type { VaultChat } from "../core/vaultChatRunner";
import { AGENT_LABELS, type RuntimeSelection } from "../runtime/runtimeSelection";
import { Composer } from "./composer";
import { MenuItem, Popover } from "./popover";
import { Elapsed, ReplyBody } from "./reply";
import { Draft, EmptyState, Icon, IconButton, useObservable, type PiState, type UIActions } from "./shared";

export type ChatProps = {
  chat: VaultChat; shape: Shape; setShape: (shape: Shape) => void; currentNote: () => NoteContext | undefined;
  openFile: (path: string) => void; draft: Draft; actions: UIActions; runtime: RuntimeSelection; piState: PiState; detail?: string;
  drag?: (event: JSX.TargetedPointerEvent<HTMLElement>) => void;
};

export function ChatView({ chat, shape, setShape, currentNote, openFile, draft, actions, runtime, piState, detail, drag }: ChatProps) {
  useObservable(chat);
  useObservable(runtime);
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
  const scrollEnd = () => { if (nearBottom.current && log.current) log.current.scrollTop = log.current.scrollHeight; };
  useLayoutEffect(() => {
    nearBottom.current = true;
    scrollEnd();
    if (!transcript.current) return;
    const observer = new ResizeObserver(scrollEnd);
    observer.observe(transcript.current);
    return () => observer.disconnect();
  }, [session?.id, shape]);
  if (shape === "minimized") return <button class="miao-capsule" type="button" title="展开对话" onClick={() => setShape("expanded")}>
    {busy ? <i class="miao-pulse" /> : <Icon name="spark" size={15} />}<span>{agent}</span>
  </button>;

  function pick(action: () => void) { close(); trigger.current?.focus({ preventScroll: true }); action(); }

  return <section class="miao-chat" aria-label="Vault Agent">
    <header class="miao-chat-header" onPointerDown={drag}>
      <button class="miao-pill miao-session-trigger" type="button" ref={trigger} title={session?.title ?? "新对话"}
        aria-label={"会话 · " + (session?.title ?? "新对话")} aria-haspopup="dialog" aria-expanded={menu} onClick={() => setMenu(!menu)}>
        <span>{session?.title ?? "新对话"}</span><Icon name="down" size={13} />
      </button>
      {menu && <Popover anchor={trigger} close={close} width={248} label="会话">
        <MenuItem text="新建对话" onClick={() => pick(() => chat.newChat())} />
        {!!chat.entries.length && <><div class="miao-menu-divider" /><div class="miao-menu-caption">历史会话</div>
          <div class="miao-model-list">{chat.entries.map(entry =>
            <MenuItem key={entry.id} text={entry.title} checked={entry.id === session?.id} onClick={() => pick(() => void chat.select(entry.id).catch(actions.report))} />
          )}</div></>}
        <div class="miao-menu-divider" />
        <MenuItem text="删除当前会话" disabled={!session || session.id === active?.chatId || !!chat.undoing} onClick={() => pick(() => {
          if (globalThis.confirm("删除当前会话及其图片附件？")) void chat.deleteCurrent().catch(actions.report);
        })} />
      </Popover>}
      <div class="miao-header-spacer" />
      {collapsed && busy && <span class="miao-run-status"><i class="miao-pulse" /><Elapsed at={activeReply?.at ?? active.at} /></span>}
      <IconButton icon="plus" title="新建对话" onClick={() => chat.newChat()} />
      {collapsed && <IconButton icon="expand" title="展开对话" onClick={() => setShape("expanded")} />}
      {floating && <IconButton icon="minimize" title={collapsed ? "最小化对话" : "折叠对话"} onClick={() => setShape(collapsed ? "minimized" : "collapsed")} />}
      <IconButton icon={floating ? "panel" : "expand"} title={floating ? "停靠到右侧" : "切回悬浮窗"} onClick={() => setShape(floating ? "docked" : "expanded")} />
    </header>
    {piState === "unavailable" && runtime.value.agent === "pi" && <div class="miao-runtime-error" title={detail}>未找到可用的 Pi CLI，请检查插件设置。</div>}
    {!collapsed && <div class="miao-chat-log" ref={log} onScroll={event => {
      const el = event.currentTarget;
      nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    }}>
      <div ref={transcript}>
        {!session?.messages.length && <EmptyState icon="spark"><strong>和你的知识库聊一聊</strong>
          <span>查找笔记、梳理思路，或把想法写下来。</span>
        </EmptyState>}
        {session?.messages.map(item => <article class={"miao-message " + item.role} key={item.id}>
          {item.role === "assistant" && <div class="miao-message-label"><Icon name="spark" size={12} />{AGENT_LABELS[item.agent ?? "pi"]}</div>}
          <ReplyBody message={item} actions={actions} source={note?.path ?? ""} openFile={openFile}
            undo={() => void chat.undoFiles(item.id).catch(actions.report)} undoDisabled={busy || !!chat.undoing} />
        </article>)}
      </div>
    </div>}
    <footer class="miao-chat-footer">
      {!collapsed && !!items.length && <div class="miao-queue"><span>等待发送 · {items.length}</span>{items.map(item =>
        <div key={item.id}><span>{item.text || item.attachments[0]?.name}</span><IconButton icon="close" title="取消这条排队消息" onClick={() => chat.cancelQueued(item.id)} /></div>)}</div>}
      <Composer draft={draft} actions={actions} runtime={runtime} allowQueue placeholder={busy ? "继续输入下一句（回车排队）…" : "问问 " + agent + "…"}
        stop={busy ? () => chat.stop() : undefined} preserveHeightOnSubmit={collapsed}
        leading={note && <button class={"miao-pill miao-note-context" + (chat.attachNote ? " is-on" : "")} type="button"
          title={chat.attachNote ? "已附带当前笔记 " + note.path + "（点击取消）" : "点击附带当前笔记 " + note.path}
          aria-pressed={chat.attachNote} onClick={() => chat.toggleAttachNote()}>
          {chat.attachNote ? <><Icon name="file" size={13} /><span>{filename}</span></> : <><Icon name="plus" size={13} /><span>附带 {filename}</span></>}
        </button>}
        submit={(text, files) => { chat.send(text, files, currentNote(), runtime.value); if (collapsed) setShape("expanded"); }} />
    </footer>
  </section>;
}
