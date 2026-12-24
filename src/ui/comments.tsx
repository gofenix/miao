import { memo } from "preact/compat";
import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { resolveAnchor } from "../core/anchorEngine";
import { anchorHeading, canUndoEdit, commentPermalink, type Comments } from "../core/comments";
import { editLocations } from "../core/editLocations";
import { noteTitle } from "../core/noteTitle";
import type { Attachment, CommentEditRecord, CommentThread, FileUndo, Message } from "../core/types";
import { AGENT_DISPLAY, AGENT_LABELS, AGENT_ORDER, mentionedAgent, mentionedAnyAgent, type RuntimeSelection } from "../runtime/runtimeSelection";
import { AgentIcon } from "./agentIcon";
import { useQuote } from "./quote";
import { Composer } from "./composer";
import { MenuItem, Popover } from "./popover";
import { answerText, commentWhen, ReplyBody, trackScroll, preserveReadingPosition } from "./reply";
import { Draft, refill, EmptyState, Icon, IconButton, useObservable, type UIActions } from "./shared";

export type CommentUI = { comments: Comments; actions: UIActions; runtime: RuntimeSelection;
  sendToAgent: boolean; remove: (id: string) => Promise<void>;
  quoteChat: (text: string) => void;
  reveal: (id: string) => void;
  openFile?: (path: string, edit?: FileUndo, index?: number) => void;
  onReverted?: (threadId: string, messageId: string) => void;
  draftFor: (key: string, initial?: string) => Draft };
const labels = { anchored: "", updatedByAgent: "已更新", ambiguous: "有多处匹配", orphaned: "已改动" };
const reactions = ["👍", "❤️", "😄", "🎉", "🤔"];

export { commentWhen } from "./reply";

export function compactCommentSummary(thread: CommentThread, now = Date.now()) {
  const root = thread.messages.find(item => item.role === "user") ?? thread.messages[0];
  const replies = Math.max(0, thread.messages.length - (root ? 1 : 0));
  const raw = (root?.text || anchorHeading(thread.anchor)).replace(/\s+/g, " ").trim();
  return {
    agent: root?.role === "assistant" ? root.agent ?? "pi" : undefined,
    author: !root || root.role === "user" ? "你" : AGENT_LABELS[root.agent ?? "pi"],
    time: root ? commentWhen(root.at, now) : "",
    edited: root?.editedAt != null,
    text: raw || "评论",
    replies
  };
}

export function commentDelivery(ui: Pick<CommentUI, "runtime" | "sendToAgent">, text: string) {
  const mentioned = mentionedAgent(text, ui.runtime.agents);
  if (mentioned) return ui.runtime.choiceFor(mentioned);
  if (!ui.sendToAgent) return undefined;
  return ui.runtime.value;
}

export function resolvedCommentThreads(threads: readonly CommentThread[], comments?: Comments): CommentThread[] {
  return threads.filter(thread => comments ? comments.isHistorical(thread) : thread.resolvedAt != null).sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0));
}

export async function reopenComment({ comments, reveal }: Pick<CommentUI, "comments" | "reveal">, id: string): Promise<void> {
  const path = comments.path;
  const thread = comments.threads.find(item => item.id === id);
  if (thread?.resolvedAt == null) return;
  await comments.setResolved(id, false);
  if (path !== comments.path) return;
  if (comments.isOrphaned(thread)) comments.armRebind(id);
  else if (comments.selected === id) reveal(id);
}

function EditCard({ edit, resolve, busy, path, openFile }: {
  path?: string; openFile?: CommentUI["openFile"];
  edit: CommentEditRecord; resolve: () => Promise<void>; busy: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [position, setPosition] = useState(-1);
  const before = edit.beforeApply ?? edit.base;
  const after = edit.status === "applied" && !edit.reverted ? edit.appliedText : undefined;
  const count = useMemo(() => after == null ? 0 : editLocations(before, after).length, [before, after]);
  const run = async () => {
    if (pending || busy) return;
    setPending(true);
    try { await resolve(); } finally { setPending(false); }
  };
  const status = edit.reverted ? "已撤销" : edit.status === "conflict" ? "你刚也改了这里，正文先保留了你的修改，可直接接着聊" :
    edit.status === "kept" ? "未写入" : edit.title ? "标题已改为「" + edit.title.after + "」" : "已写入";
  const controls = canUndoEdit(edit) && <span class="miao-edit-controls" onClick={event => {
    event.preventDefault();
    event.stopPropagation();
  }}>
    {count > 0 && path && openFile && after != null &&
      <button class="miao-text-button" type="button" aria-label="查看修改位置"
        onClick={() => {
          const index = (position + 1) % count;
          setPosition(index);
          openFile(path, { path, before, after }, index);
        }}>{position < 0 ? "查看 " + count + " 处" : (position + 1) + "/" + count + " 处"}</button>}
    <button class="miao-text-button miao-edit-undo" type="button" title="撤销本轮全部修改"
      disabled={busy || pending} onClick={() => void run()}>撤销</button>
  </span>;
  return <div class={"miao-edit-card " + edit.status}>
    <div class="miao-edit-title"><span>{status}</span>{controls}</div>
  </div>;
}
const targets = new WeakMap<Draft, { runtime: RuntimeSelection; enabled: boolean; thread?: CommentThread }>();
function QuoteThread({ ui, draft }: { ui: CommentUI; draft: Draft }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!ui.comments.threads.length) return null;
  return <>
    <button ref={button} class="miao-icon-button" type="button" aria-label="引用其他评论" onClick={() => setOpen(!open)}><Icon name="quote" size={14} /></button>
    {open && <Popover anchor={button} close={() => setOpen(false)} label="引用其他评论">
      <QuoteChoices ui={ui} draft={draft} close={() => setOpen(false)} />
    </Popover>}
  </>;
}
function QuoteChoices({ ui, id, draft, close }: { ui: CommentUI; id?: string; draft: Draft; close: () => void }) {
  const threads = ui.comments.threads.filter(t => t.id !== id && t.messages.length);
  return <>
      {!threads.length && <div class="miao-menu-empty">此笔记暂无其他评论</div>}
      {threads.map(t => <MenuItem key={t.id} text={anchorHeading(t.anchor).slice(0, 40)}
        hint={t.messages[0]?.text.slice(0, 40)} onClick={() => {
          const text = t.messages.map(m => {
            const body = answerText(m);
            return body && (m.role === "user" ? "我" : AGENT_LABELS[m.agent ?? "pi"]) + "：" + body;
          }).filter(Boolean).join("\n");
          const excerpt = (t.messages.map(m => answerText(m)).find(Boolean) ?? anchorHeading(t.anchor)).replace(/\s+/g, " ").trim().slice(0, 80);
          draft.quote(anchorHeading(t.anchor) + "\n" + text, { messageId: t.messages[0]?.id ?? t.id, threadId: t.id, excerpt });
          close();
        }} />)}
  </>;
}
function defaultSendToAgent(ui: CommentUI, thread?: CommentThread): boolean {
  if (!thread) return ui.sendToAgent;
  return !thread.personal && !!(thread.runtimeChoice || thread.runtimeAgent);
}
function CommentComposer({ ui, id, draft, autofocus, busy }: { ui: CommentUI; id?: string; draft: Draft; autofocus?: boolean; busy?: boolean }) {
  const { comments } = ui;
  const thread = id ? comments.threads.find(t => t.id === id) : undefined;
  const [, refresh] = useState(0);
  const [override, setOverride] = useState<boolean>();
  useEffect(() => { setOverride(undefined); }, [thread?.id, thread?.personal, id]);
  let target = targets.get(draft);
  const preferred = thread?.runtimeChoice
    ?? (!thread?.personal && thread?.runtimeAgent && ui.runtime.agents.includes(thread.runtimeAgent)
      ? ui.runtime.choiceFor(thread.runtimeAgent)
      : ui.runtime.value);
  if (!target || target.thread !== thread) {
    const choice = thread?.runtimeChoice && !ui.runtime.agents.includes(thread.runtimeChoice.agent)
      ? ui.runtime.value
      : preferred;
    const picker = ui.runtime.fork(choice, next => {
      if (thread) comments.rememberRuntime(thread, next);
    });
    picker.useScope(thread);
    target = { thread, runtime: picker, enabled: defaultSendToAgent(ui, thread) };
    targets.set(draft, target);
  } else if (target.runtime.value.agent && !ui.runtime.agents.includes(target.runtime.value.agent)) {
    target.runtime.select(ui.runtime.value);
  }
  const { runtime } = target;
  const enabled = override ?? defaultSendToAgent(ui, thread);
  useObservable(draft);
  useObservable(runtime);
  useObservable(comments);
  const delivery = (text: string) => commentDelivery({ runtime, sendToAgent: enabled }, text);
  const queue = id ? comments.queues?.get(id) : undefined;
  const active = id && comments.active.get(id);
  const agentName = AGENT_LABELS[runtime.value.agent];
  const toAgent = enabled || !!mentionedAgent(draft.text, runtime.agents);
  return <div class="miao-comment-footer">
    <Composer recall={thread ? () => {
      for (let i = thread.messages.length - 1; i >= 0; i--) {
        const last = thread.messages[i]!;
        if (last.role !== "user") continue;
        refill(draft, last, ui.actions);
        break;
      }
    } : undefined} draft={draft} actions={ui.actions} runtime={runtime} comment={{ toAgent: enabled, set: value => {
      setOverride(value);
      target.enabled = value;
      refresh(n => n + 1);
    }, sendHint: toAgent ? "发送给 " + agentName : "保存评论" }} leading={!id && <QuoteThread ui={ui} draft={draft} />}
      placeholder={busy ? "继续回复…" : toAgent ? "和 " + agentName + " 聊聊…" : "写下评论，或 @ 搭档…"} autofocus={autofocus}
      queue={id && queue?.length ? {
        items: queue, action: key => comments.queuedAction(id, key), promote: key => comments.promoteQueued(id, key),
        edit: (key, text) => comments.editQueued(id, key, text), remove: key => comments.cancelQueued(id, key),
        resume: comments.canResumeQueue(id) ? () => comments.resumeQueue(id) : undefined
      } : undefined}
      allowQueue steer={busy && id && active && active.canSteer && delivery(draft.text) ? { runtime: active.runtime, send: text => comments.steer(id, text) } : undefined}
      stop={busy && id ? () => comments.stop(id) : undefined} submit={async (text, files) => {
        const any = mentionedAnyAgent(text, AGENT_ORDER);
        if (any && !runtime.agents.includes(any)) {
          throw new Error(AGENT_DISPLAY[any] + " 已停用，请改选其他 Agent 或在设置中启用。");
        }
        const choice = delivery(text);
        await comments.send(text, files, id, choice, true, {
          selector: runtime.value, choices: id ? undefined : runtime.choices
        });
      }} />
  </div>;
}
function MoreMenu({ ui, thread, canRebind }: { ui: CommentUI; thread: CommentThread; canRebind: boolean }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const { comments, actions } = ui;
  const [quoting, setQuoting] = useState(false);
  const close = () => { setOpen(false); setQuoting(false); };
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const path = comments.path, win = button.current?.ownerDocument.defaultView;
    if (!path || !win) return;
    try {
      await win.navigator.clipboard.writeText(commentPermalink(path, thread.id));
      setCopied(true);
      win.setTimeout(() => { setCopied(false); close(); }, 1200);
    } catch (error) { actions.report(error); }
  };
  const remove = () => {
    close();
    void comments.setResolved(thread.id, true, true).catch(actions.report);
  };
  return <>
    <button ref={button} type="button" class="miao-icon-button" aria-label="更多操作" aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>
      <Icon name="more" />
    </button>
    {open && <Popover anchor={button} close={close} label="评论操作" width={220}>
      {quoting ? <QuoteChoices ui={ui} id={thread.id} draft={ui.draftFor(thread.id)} close={close} /> : <>
      {comments.threads.length > 1 && <MenuItem text="引用其他评论" next onClick={() => setQuoting(true)} />}
      <MenuItem text={copied ? "已复制链接" : "复制评论链接"} onClick={() => void copy()} />
      {canRebind && <MenuItem text="重新绑定选区" onClick={() => { close(); try { comments.armRebind(thread.id); } catch (error) { actions.report(error); } }} />}
      <MenuItem text="定位到原文" onClick={() => { close(); ui.reveal(thread.id); }} />
      <MenuItem text="删除评论" onClick={remove} />
      </>}
    </Popover>}
  </>;
}
function MessageTools({ item, busy, toggle, edit, remove }: {
  item: Message; busy: boolean; toggle: (emoji: string) => void; edit: () => void; remove: () => void;
}) {
  const [menu, setMenu] = useState<"reactions" | "more">();
  const smile = useRef<HTMLButtonElement>(null), more = useRef<HTMLButtonElement>(null);
  const close = () => setMenu(undefined);
  return <>
    <button ref={smile} type="button" class="miao-icon-button" aria-label="表情回应" title="表情回应"
      aria-expanded={menu === "reactions"} onClick={() => setMenu(menu === "reactions" ? undefined : "reactions")}>
      <Icon name="smile" size={15} />
    </button>
    {menu === "reactions" && <Popover anchor={smile} close={close} label="表情回应" width={180} className="miao-reaction-choices">
      {reactions.map(emoji => {
        const selected = !!item.reactions?.some(reaction => reaction.emoji === emoji);
        return <button key={emoji} type="button" class="miao-icon-button" aria-pressed={selected}
          aria-label={(selected ? "取消回应 " : "添加回应 ") + emoji}
          onClick={() => { close(); smile.current?.focus({ preventScroll: true }); toggle(emoji); }}>{emoji}</button>;
      })}
    </Popover>}
    {!item.editRecord && !(busy && item.role === "assistant" && !item.status) && <button ref={more} type="button" class="miao-icon-button" aria-label="更多消息操作" title="更多消息操作"
      aria-expanded={menu === "more"} onClick={() => setMenu(menu === "more" ? undefined : "more")}>
      <Icon name="more" size={15} />
    </button>}
    {menu === "more" && !item.editRecord && <Popover anchor={more} close={close} label="消息操作" width={160}>
      {item.role === "user" && <MenuItem text="编辑" disabled={busy} onClick={() => { close(); edit(); }} />}
      <MenuItem text="删除" disabled={busy} onClick={() => { close(); remove(); }} />
    </Popover>}
  </>;
}

// Messages are mutated in place. Snapshot visible fields, including nested edit state,
// so stable rows survive streaming even when the host creates a fresh UI object.
const CommentMessage = memo(function CommentMessage({ uiRef, thread, item, busy, resolved, streaming, path, clamp }: {
  uiRef: { current: CommentUI }; thread: CommentThread; item: Message; busy: boolean;
  resolved: boolean; streaming: boolean; path?: string; text: string; status?: Message["status"];
  editedAt?: number; reactions?: Message["reactions"]; edit?: CommentEditRecord;
  editStatus?: CommentEditRecord["status"]; reverted?: boolean; error?: string; duration?: number;
  clamp?: boolean;
}) {
  const ui = uiRef.current;
  const { comments, actions } = ui;
  const toggle = (emoji: string) => void comments.toggleReaction(thread.id, item.id, emoji).catch(actions.report);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);
  const save = () => {
    void comments.editMessage(thread.id, item.id, text).then(() => setEditing(false), actions.report);
  };
  const [confirmRemove, setConfirmRemove] = useState(false);
  const remove = () => {
    if (!confirmRemove) { setConfirmRemove(true); return; }
    void comments.removeMessage(thread.id, item.id).catch(actions.report);
  };
  return <div class={"miao-comment-message" + (clamp ? " miao-reply-clamp" : "")} data-miao-message={item.id}>
    {item.personal && <small class="miao-personal-note">仅自己可见</small>}
    {confirmRemove && <div class="miao-inline-confirm">
      <span>{thread.messages.length > 1 ? "删除这条回复？" : "移入历史？"}</span>
      <button type="button" class="miao-text-button" onClick={remove}>确认</button>
      <button type="button" class="miao-text-button" onClick={() => setConfirmRemove(false)}>取消</button>
    </div>}
    {editing ? <div class="miao-comment-editor">
      <textarea value={text} aria-label="编辑评论" onInput={event => setText(event.currentTarget.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setEditing(false); setText(item.text); } }} />
      <div>
        <button type="button" class="miao-text-button" onClick={save}>保存</button>
        <button type="button" class="miao-text-button" onClick={() => { setEditing(false); setText(item.text); }}>取消</button>
      </div>
    </div> : <ReplyBody header chatRow chatActions={item.role === "assistant" && !streaming && !resolved ? {
      quote: value => uiRef.current.draftFor(thread.id).quote(value, { messageId: item.id, threadId: thread.id, excerpt: value }),
      retry: () => refill(uiRef.current.draftFor(thread.id),
        thread.messages.find(m => m.role === "user" && m.replyId === item.id), actions)
    } : undefined} message={item} streaming={streaming} actions={actions} source={path ?? ""}
      tools={!resolved && <MessageTools item={item} busy={busy} toggle={toggle} remove={remove}
        edit={() => { setText(item.text); setEditing(true); }} />} />}
    {item.editRecord && <EditCard edit={item.editRecord} busy={busy}
      path={path} openFile={ui.openFile}
      resolve={async () => {
        try { await comments.resolveEdit(thread.id, item.id, "undo"); }
        catch (error) { actions.report(error); }
        finally { if (item.editRecord?.reverted) uiRef.current.onReverted?.(thread.id, item.id); }
      }} />}
    {!!item.reactions?.length && <div class="miao-reactions" aria-label="已选表情">
      {item.reactions.map(({ emoji }) => <button type="button" class="is-on" key={emoji} aria-pressed="true"
        aria-label={"取消回应 " + emoji} onClick={() => toggle(emoji)}>{emoji}</button>)}
    </div>}
  </div>;
});

type CardProps = {
  ui: CommentUI; thread: CommentThread; source: string | undefined; compact?: boolean; onActivate?: () => void;
  navigation?: { previous?: string; next?: string; jump: (id: string) => void };
};

export function CommentCard(props: CardProps) {
  const { ui, thread, source, compact } = props;
  const { comments } = ui;
  const activate = useRef(props.onActivate);
  activate.current = props.onActivate;
  const root = thread.messages.find(item => item.role === "user") ?? thread.messages[0];
  const anchorSource = thread.anchor.target === "title" ? noteTitle(comments.path ?? "") : source;
  const status = useMemo(() => {
    if (thread.anchor.target === "document") return "anchored";
    if (anchorSource == null) return;
    return (compact && thread.anchor.target !== "title" ? comments.resolveBody(thread.anchor, anchorSource) : resolveAnchor(thread.anchor, anchorSource)).status;
  }, [thread.anchor, anchorSource, compact]);
  return <CardContents {...props} status={status} onActivate={() => activate.current?.()} />;
}

const CardContents = memo(function CardContents({ ui, thread, compact = false, onActivate, navigation, status }: CardProps & {
  status?: keyof typeof labels;
}) {
  const { comments, actions } = ui;
  const resolved = comments.isHistorical(thread);
  const selected = !resolved && comments.selected === thread.id;
  const busy = comments.active.has(thread.id);
  const quote = thread.anchor.target === "document" ? "全文" : status === "updatedByAgent" ? thread.anchor.updatedQuote ?? thread.anchor.quote : thread.anchor.quote || "评论";
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const visible = thread.messages;
  const messages = useRef<HTMLDivElement>(null);
  const [large, setLarge] = useState(false);
  const [folded, setFolded] = useState(true);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const nearBottom = useRef(false);
  const [away, setAway] = useState(false);
  const toggleSize = () => { focusReply.current = true; setLarge(value => !value); };
  const focusReply = useRef(false);
  useLayoutEffect(() => { focusReply.current = false; });
  useLayoutEffect(() => {
    const el = messages.current;
    if (!selected || !el) return;
    const rows = el.querySelectorAll<HTMLElement>(".miao-comment-message");
    rows[rows.length - 1]?.scrollIntoView({ block: "start", inline: "nearest" });
    setAway(false);
  }, [selected, large, thread.messages.at(-1)?.id]);
  useLayoutEffect(() => {
    const el = messages.current;
    if (!compact || !el) return;
    const scrollEnd = () => {
      trackScroll(el, nearBottom, 48);
      setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 48);
    };
    const observer = new ResizeObserver(scrollEnd);
    observer.observe(el);
    for (const message of el.children) observer.observe(message);
    return () => observer.disconnect();
  }, [compact, selected, large, visible.length, visible.at(-1)?.id]);
  const select = () => { if (!selected) { focusReply.current = true; onActivate?.(); } comments.select(selected ? undefined : thread.id); };
  const open = () => { focusReply.current = true; onActivate?.(); comments.select(thread.id); };
  const shown = folded && visible.length > 2 ? [visible[0]!, visible.at(-1)!] : visible;
  const hiddenCount = folded && visible.length > 2 ? visible.length - 2 : 0;
  const selectionQuote = useQuote((text, source) => {
    if (resolved) return ui.quoteChat(text);
    if (compact && !selected) open();
    ui.draftFor(thread.id).quote(text, source);
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const remove = () => {
    if (!confirmDelete) { setConfirmDelete(true); return; }
    void ui.remove(thread.id).catch(actions.report);
  };
  const [copied, setCopied] = useState(false);
  const copyLink = async (event: Event) => {
    const path = comments.path, win = (event.currentTarget as HTMLElement | null)?.ownerDocument.defaultView;
    if (!path || !win) return;
    try {
      await win.navigator.clipboard.writeText(commentPermalink(path, thread.id));
      setCopied(true);
      win.setTimeout(() => setCopied(false), 1200);
    } catch (error) { actions.report(error); }
  };
  const detached = comments.isOrphaned(thread) || status === "orphaned" || status === "ambiguous";
  const invite = () => {
    open();
    const draft = ui.draftFor(thread.id);
    const name = AGENT_LABELS[thread.runtimeChoice?.agent ?? thread.runtimeAgent ?? ui.runtime.value.agent];
    if (!draft.text.includes("@" + name)) draft.set((draft.text ? draft.text + " " : "") + "@" + name + " ");
  };
  const blurComposer = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const target = event.target as HTMLElement | null;
    if (!target?.closest(".miao-comment-footer")) return;
    event.preventDefault(); event.stopPropagation();
    comments.select(undefined);
    target.ownerDocument.querySelector<HTMLElement>(".cm-content, .markdown-preview-view")?.focus({ preventScroll: true });
  };
  const tools = <div class="miao-comment-tools">
    {!resolved && thread.personal && <IconButton icon="chat" className="miao-invite-agent" label="邀请搭档接手" disabled={busy} onClick={invite} />}
    {!resolved && <IconButton icon="check" label="标记为已解决" disabled={busy} onClick={() => void comments.setResolved(thread.id, true).catch(actions.report)} />}
    {!resolved && <MoreMenu ui={ui} thread={thread} canRebind={detached} />}
  </div>;
  const rebound = detached && <p class="miao-rebind-note">
    {status === "ambiguous" ? "原文有多处匹配，未能自动定位。" : comments.isOrphaned(thread) || status === "orphaned" ? "原文已改动，暂未定位到原位置。" : "可在正文中重新选中片段以关联此评论。"}
    {thread.resolvedAt == null && (comments.rebindArmed === thread.id
      ? <button type="button" class="miao-text-button" onClick={() => comments.cancelRebind()}>取消</button>
      : <button type="button" class="miao-text-button" onClick={() => { try { comments.armRebind(thread.id); } catch (error) { actions.report(error); } }}>重新绑定</button>)}
  </p>;
  const heading = <><strong>{quote}</strong>{(comments.isOrphaned(thread) || (status && labels[status])) && <span class={"miao-anchor-status " + (status ?? "orphaned")}>{labels[status ?? "orphaned"]}</span>}</>;
  const card = <article data-comment-id={thread.id} class={"miao-comment-card" + (selected ? " is-selected" : "") + (compact && !selected ? " is-compact" : "") + (large && selected ? " is-enlarged" : "")}
    onKeyDown={blurComposer} onClick={event => {
    const selection = event.currentTarget.ownerDocument.getSelection();
    if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return;
    if (compact && !selected && !(event.target as HTMLElement).closest("button, summary, a, input, textarea, .miao-edit-card, .miao-comment-messages")) select();
  }}>
    <div class="miao-comment-head">
      {resolved ? <>
        <span class="miao-comment-title">{heading}</span>
        {thread.deleted && <small>已删除</small>}
        {thread.resolvedAt != null && <button type="button" class="miao-text-button" disabled={busy} onClick={() => void reopenComment(ui, thread.id).catch(actions.report)}>重新打开</button>}
        <button type="button" class="miao-text-button" onClick={event => void copyLink(event)}>{copied ? "已复制" : "复制链接"}</button>
        {confirmDelete ? <>
          <button type="button" class="miao-text-button" onClick={remove}>确认删除</button>
          <button type="button" class="miao-text-button" onClick={() => setConfirmDelete(false)}>取消</button>
        </> : <button type="button" class="miao-text-button" onClick={remove}>永久删除</button>}
      </> : <>
        <button type="button" class="miao-comment-title" onClick={() => ui.reveal(thread.id)} title={quote} aria-pressed={selected}>{heading}</button>
        {compact && away && selected && <button type="button" class="miao-text-button miao-comment-jump" onClick={() => {
          const rows = messages.current?.querySelectorAll<HTMLElement>(".miao-comment-message");
          rows?.[rows.length - 1]?.scrollIntoView({ block: "start" });
          setAway(false);
        }}>↓ 最新</button>}
        {selected && <IconButton icon={large ? "close" : "expand"} label={large ? "退出放大视图" : "放大查看"} onClick={toggleSize} />}
        {selected && !large && navigation && compact && <>
          <IconButton icon="up" label="上一条评论" disabled={!navigation.previous} onClick={() => navigation.previous && navigation.jump(navigation.previous)} />
          <IconButton icon="down" label="下一条评论" disabled={!navigation.next} onClick={() => navigation.next && navigation.jump(navigation.next)} />
        </>}
        {tools}
      </>}
    </div>
    {rebound}
    <div class="miao-comment-messages" ref={messages} onClickCapture={event => {
      preserveReadingPosition(event, nearBottom, 48);
      const clamp = (event.target as HTMLElement | null)?.closest<HTMLElement>(".miao-reply-clamp");
      const id = clamp?.dataset.miaoMessage;
      if (id) setExpandedIds(ids => ({ ...ids, [id]: true }));
    }}
      onMouseUp={selectionQuote.onMouseUp} onKeyUp={selectionQuote.onKeyUp} onScroll={compact ? event => {
      const el = event.currentTarget;
      trackScroll(el, nearBottom, 48);
      setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 48);
    } : undefined}>
      {selectionQuote.popup}
      {shown.map((item, index) => {
        const streaming = busy && item === visible.at(-1) && item.role === "assistant" && !item.status;
        const edit = item.editRecord;
        const long = !streaming && item.role === "assistant" && item.text.length > 220 && !expandedIds[item.id];
        return <Fragment key={item.id}>
          {index === 1 && hiddenCount > 0 && <button type="button" class="miao-text-button miao-fold-replies"
            onClick={() => setFolded(false)}>查看之前的 {hiddenCount} 条回复</button>}
          <CommentMessage uiRef={uiRef} thread={thread} item={streaming ? { ...item } : item}
            path={comments.path} busy={busy} resolved={resolved}
            streaming={streaming} text={item.text} status={item.status} editedAt={item.editedAt} reactions={item.reactions}
            edit={edit} editStatus={edit?.status} reverted={edit?.reverted} error={item.error} duration={item.durationMs}
            clamp={long} />
        </Fragment>;
      })}
      {!visible.length ? null : !visible.slice(1).length && !busy && ui.draftFor(thread.id).text.trim()
        ? <p class="miao-unsent-draft">有未发出的草稿</p> : null}
    </div>
    {!resolved && selected && <CommentComposer ui={ui} id={thread.id} draft={ui.draftFor(thread.id)} autofocus={focusReply.current} busy={busy} />}
  </article>;
  if (!large || !selected) return card;
  return <div class="miao-discussion miao-comment-enlarge" role="dialog" aria-label="评论详情"
    onMouseDown={event => { if (event.target === event.currentTarget) toggleSize(); }}
    onKeyDown={event => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
        event.stopPropagation(); event.preventDefault(); toggleSize();
      }
    }}>
    <div class="miao-floating-comment">{card}</div>
  </div>;
});
export function DraftCard({ ui }: { ui: CommentUI }) {
  const draft = ui.comments.draft;
  const quote = useQuote((text, source) => { if (draft) ui.draftFor(draft.key).quote(text, source); });
  if (!draft) return null;
  const label = draft.anchor.target === "document" ? "评论整篇笔记" : draft.anchor.target === "title" ? "标题：" + draft.anchor.quote : draft.anchor.quote;
  return <article class="miao-comment-card is-selected" data-miao-draft onKeyDown={event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    event.preventDefault(); event.stopPropagation();
    ui.comments.dismissDraft();
    event.currentTarget.ownerDocument.querySelector<HTMLElement>(".cm-content, .markdown-preview-view")?.focus({ preventScroll: true });
  }}>
    <div class="miao-draft-title"><Icon name="chat" size={15} /><strong>添加评论</strong>
      <IconButton icon="close" label="收起评论草稿" onClick={() => ui.comments.dismissDraft()} /></div>
    {quote.popup}
    <blockquote onMouseUp={quote.onMouseUp} onKeyUp={quote.onKeyUp}>{label}</blockquote>
    <CommentComposer key={draft.key} ui={ui} draft={ui.draftFor(draft.key)} autofocus />
  </article>;
}
export function CommentsPanel({ ui }: { ui: CommentUI }) {
  const { comments, actions } = ui;
  useObservable(comments);
  const [note, setNote] = useState<{ path: string; source: string }>();
  const threads = resolvedCommentThreads(comments.threads, comments);
  const path = comments.path;
  useEffect(() => {
    if (!path || !threads.length) return;
    let current = true;
    void comments.read(path).then(text => {
      if (current && path === comments.path) setNote(previous =>
        previous?.path === path && previous.source === text ? previous : { path, source: text });
    }, failure => { if (current && path === comments.path) actions.report(failure); });
    return () => { current = false; };
  }, [comments, actions, path, threads.length, comments.contentRevision]);
  const source = note?.path === path ? note?.source : undefined;
  return <section class="miao-comments-panel">
    <header>
      <strong title={path}>{path?.split("/").at(-1) ?? "未打开笔记"}</strong>
      <small>共 {threads.length} 条</small>
    </header>
    <div class="miao-comment-list">
      {!threads.length && <EmptyState>{path && !comments.ready ? <strong>正在加载评论…</strong> : <>
        <strong>暂无历史评论</strong><span>在正文右侧评论卡片中点击“标记为已解决”后，历史记录会保存在这里。</span>
      </>}</EmptyState>}
      {threads.map(thread => <CommentCard key={thread.id} ui={ui} thread={thread} source={source} />)}
    </div>
  </section>;
}
