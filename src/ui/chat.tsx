import type { JSX } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { Shape, NoteContext } from "../core/types";
import type { VaultChat } from "../core/vaultChatRunner";
import { Composer } from "./composer";
import { Draft, EmptyState, Icon, IconButton, PiBadge, ReplyBody, useObservable, type PiState, type UIActions } from "./shared";
export type ChatProps = {
  chat: VaultChat; shape: Shape; setShape: (shape: Shape) => void; currentNote: () => NoteContext | undefined;
  openFile: (path: string) => void; draft: Draft; actions: UIActions; piState: PiState; detail?: string;
  drag?: (event: JSX.TargetedPointerEvent<HTMLElement>) => void;
};
export function ChatView({ chat, shape, setShape, currentNote, openFile, draft, actions, piState, detail, drag }: ChatProps) {
  useObservable(chat);
  const log = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const session = chat.session;
  const busy = !!chat.active;
  const collapsed = shape === "collapsed";
  const floating = shape !== "docked";
  const items = chat.queue.filter(item => item.chatId === session?.id);
  const attach = currentNote();
  useLayoutEffect(() => { if (nearBottom.current && log.current) log.current.scrollTop = log.current.scrollHeight; });
  useLayoutEffect(() => { nearBottom.current = true; if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [session?.id, shape]);
  if (shape === "minimized") return <button class="miao-capsule" type="button" onClick={() => setShape("expanded")}><Icon name="pi" />
    <span>{busy ? "Pi 正在工作" : "Vault Agent"}</span>{busy && <i class="miao-pulse" />}</button>;
  const compose = <Composer draft={draft} actions={actions} submit={(text, files) => {
    chat.send(text, files, currentNote());
    if (collapsed) setShape("expanded");
  }}
    piState={piState} busy={busy} retainFocus={floating} placeholder={busy ? "继续追问，Pi 会按顺序处理" : "问问 Pi…"} />;
  return <section class="miao-chat" aria-label="Vault Agent">
    {!collapsed && <div class="miao-chat-details">
      <header class="miao-chat-header" onPointerDown={drag}>
        <div class="miao-logo"><Icon name="pi" size={18} /></div>
        <div class="miao-chat-name"><strong>Vault Agent</strong><small>{floating ? "MiaoObsidian · Pi" : "停靠 · Obsidian"}</small></div>
        <PiBadge state={piState} />
        <IconButton icon={floating ? "panel" : "expand"} title={floating ? "停靠到右侧" : "切回悬浮窗"} onClick={() => setShape(floating ? "docked" : "expanded")} />
      </header>
      <div class="miao-session-bar">
        <select aria-label="切换会话" value={session?.id ?? ""} onChange={event => void chat.select(event.currentTarget.value).catch(actions.report)}>
          {!session && <option value="">会话</option>}
          {chat.entries.map(entry => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
        </select>
        <IconButton icon="plus" title="新建会话" onClick={() => chat.newChat()} />
        <IconButton icon="trash" title="删除当前会话" disabled={!session || session.id === chat.active?.chatId} onClick={() => {
          if (globalThis.confirm("删除当前会话及其图片附件？")) void chat.deleteCurrent().catch(actions.report);
        }} />
      </div>
      <div class="miao-chat-log" ref={log} onScroll={event => {
        const el = event.currentTarget;
        nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
      }}>
        {!session?.messages.length && <EmptyState icon="pi"><strong>和你的知识库聊一聊</strong>
          <span>让 Pi 查找笔记、梳理思路，或把想法写下来。</span>
          {piState === "unavailable" && <span class="miao-error">未检测到 Pi。{detail ?? "请在设置中检查 CLI 路径。"}</span>}
        </EmptyState>}
        {session?.messages.map(item => <article class={"miao-message " + item.role} key={item.id}>
          <div class="miao-message-label">{item.role === "user" ? "你" : "Pi"}</div>
          <ReplyBody message={item} openFile={openFile} />
        </article>)}
      </div>
    </div>}
    <footer class="miao-chat-footer">
      {!collapsed && <div class="miao-chat-extras">
        {!!items.length && <div class="miao-queue"><span>等待发送 · {items.length}</span>{items.map(item =>
          <div key={item.id}><span>{item.text || item.attachments[0]?.name}</span><IconButton icon="close" title="取消这条排队消息" onClick={() => chat.cancelQueued(item.id)} /></div>)}</div>}
        <div class="miao-chat-options"><label title={attach?.path}><input type="checkbox" checked={chat.attachNote}
          onChange={() => chat.toggleAttachNote()} /> 附带当前笔记</label>
          {busy && <button class="miao-secondary" type="button" onClick={() => chat.stop()}><Icon name="square" size={13} /> 停止生成</button>}
        </div>
      </div>}
      {floating ? <div key="input" class="miao-chat-input-bar">
        <span class="miao-chat-shape-toggle"><IconButton icon={collapsed ? "pi" : "minimize"}
          title={collapsed ? (busy ? "Pi 正在工作，点击展开查看" : "展开对话") : "折叠为快捷输入"}
          onClick={() => setShape(collapsed ? "expanded" : "collapsed")} />
          {collapsed && busy && <i class="miao-pulse" aria-hidden="true" />}
        </span>
        {compose}<IconButton icon="close" title="最小化对话" onClick={() => setShape("minimized")} />
      </div> : compose}
    </footer>
  </section>;
}
