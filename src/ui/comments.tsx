import { tr } from "../i18n";
import { memo } from "preact/compat";
import { Fragment, type JSX } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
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
import { partsLength, splitSent, withoutDocuments } from "./quoteDraft";
import { readEditor, setCaret } from "./quoteEditor";
import { answerText, commentWhen, ReplyBody, preserveReadingPosition } from "./reply";
import { Draft, refill, EmptyState, Icon, IconButton, useObservable, type UIActions } from "./shared";
import { rowEstimate } from "./streamMarkdown";

export type CommentUI = { comments: Comments; actions: UIActions; runtime: RuntimeSelection;
  sendToAgent: boolean; remove: (id: string) => Promise<void>;
  quoteChat: (text: string) => void;
  reveal: (id: string) => void;
  openFile?: (path: string, edit?: FileUndo, index?: number) => void;
  onReverted?: (threadId: string, messageId: string) => void;
  /** An existing draft, if any. Resting cards use it so that listing them creates none. */
  peekDraft?: (key: string) => Draft | undefined;
  draftFor: (key: string, initial?: string) => Draft };
const labels = {
  anchored: () => "",
  updatedByAgent: () => tr("已更新", "Updated"),
  ambiguous: () => tr("有多处匹配", "Multiple matches"),
  orphaned: () => tr("已改动", "Changed")
};
const reactions = ["👍", "❤️", "😄", "🎉", "🤔"];

export { commentWhen } from "./reply";

export function compactCommentSummary(thread: CommentThread, now = Date.now()) {
  const root = thread.messages.find(item => item.role === "user") ?? thread.messages[0];
  const replies = Math.max(0, thread.messages.length - (root ? 1 : 0));
  const raw = (root?.text || anchorHeading(thread.anchor)).replace(/\s+/g, " ").trim();
  return {
    agent: root?.role === "assistant" ? root.agent ?? "pi" : undefined,
    author: !root || root.role === "user" ? tr("你", "You") : AGENT_LABELS[root.agent ?? "pi"],
    time: root ? commentWhen(root.at, now) : "",
    edited: root?.editedAt != null,
    text: raw || tr("评论", "Comment"),
    replies
  };
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const chars = Array.from(flat.slice(0, max * 2 + 2));
  return chars.length <= max ? flat : chars.slice(0, max).join("").trimEnd() + "…";
}

/** One-line plain text for compact cards. Only the leading slice is inspected. */
export function plainPreview(markdown: string, max = 160): string {
  const lines: string[] = [];
  let fenced = false;
  for (const raw of markdown.slice(0, 2400).split(/\r?\n/)) {
    if (/^\s*(`{3,}|~{3,})/.test(raw)) { fenced = !fenced; continue; }
    if (fenced) { lines.push(raw); continue; }
    let line = raw.replace(/^\s*(?:>\s?)+/, "").replace(/^\[![^\]]+\][+-]?\s*/, "");
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line) || /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) continue;
    line = line.replace(/^\s*#{1,6}\s+/, "").replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/, "");
    if (/^\s*\|.*\|\s*$/.test(line)) line = line.trim().slice(1, -1).split("|").map(cell => cell.trim()).filter(Boolean).join(" · ");
    lines.push(line
      .replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
      .replace(/!?\[\[([^\]]+)\]\]/g, "$1")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<\/?(?:br|p|div|span|b|i|u|em|strong|kbd|sub|sup|details|summary)\b[^>]*>/gi, " ")
      .replace(/`+([^`]+)`+/g, "$1")
      .replace(/(\*\*|__|~~|==)(\S|\S.*?\S)\1/g, "$2")
      .replace(/(^|[^\w*])\*([^\s*]|[^\s*][^*]*[^\s*])\*(?![\w*])/g, "$1$2")
      .replace(/(^|[^\w])_([^\s_]|[^\s_][^_]*[^\s_])_(?!\w)/g, "$1$2"));
  }
  return clip(lines.join(" "), max);
}

const previews = new WeakMap<Message, { source: string; max: number; text: string }>();
function messagePreview(item: Message, max: number): string {
  const source = answerText(item);
  const cached = previews.get(item);
  if (cached && cached.source === source && cached.max === max) return cached.text;
  let text: string;
  if (item.role === "assistant") text = plainPreview(source, max);
  else {
    const body = withoutDocuments(source).slice(0, 8000);
    const blocks = splitSent(body);
    // Lead with what was written; quoted passages only fill in when nothing else was.
    const own = blocks.filter(block => block.type === "text").map(block => block.text).join(" ").trim();
    text = clip(own || blocks.map(block => block.text).join(" ") || source.slice(0, 400), max);
  }
  previews.set(item, { source, max, text });
  return text;
}
function previewBody(item: Message, max: number): string {
  const text = messagePreview(item, max);
  if (text) return text;
  const files = item.attachments?.length ?? 0;
  if (files) return tr(`[${files} 张图片]`, files === 1 ? "[1 image]" : `[${files} images]`);
  return clip((item.error || item.notice || "").slice(0, 600), max);
}
const authorOf = (item: Message) => item.role === "user" ? tr("你", "You") : AGENT_LABELS[item.agent ?? "pi"];

type PreviewStatus = { kind: "running" | "error" | "conflict" | "stopped" | "applied" | "reverted" | "kept" | "notice"; label: string; detail?: string };
function previewStatus(messages: readonly Message[], busy: boolean, runner?: Message["agent"]): PreviewStatus[] {
  let turn: Message | undefined, edited: Message | undefined;
  for (let i = messages.length - 1; i >= 0 && !(turn && edited); i--) {
    const item = messages[i]!;
    if (item.role !== "assistant") continue;
    turn ??= item;
    if (item.editRecord || item.changes?.length) edited ??= item;
  }
  const found: PreviewStatus[] = [];
  if (busy) {
    const agent = runner ?? (turn && !turn.status ? turn.agent : undefined);
    found.push({ kind: "running", label: (agent ? AGENT_LABELS[agent] + " " : "") + tr("正在处理", "Working") });
  } else if (turn?.status === "error" || turn?.error) {
    found.push({ kind: "error", label: tr("未能完成", "Couldn’t finish"), detail: turn.error });
  } else if (turn?.status === "stopped") found.push({ kind: "stopped", label: tr("已停下", "Stopped") });
  else if (turn?.notice) found.push({ kind: "notice", label: tr("需留意", "Needs attention"), detail: turn.notice });
  const edit = edited?.editRecord;
  // An unresolved conflict outlives later chatter; routine edit results describe the latest turn only.
  if (edit?.status === "conflict" && !edit.reverted) {
    found.push({ kind: "conflict", label: tr("修改冲突", "Edit conflict"),
      detail: tr("你刚也改了这里，正文先保留了你的修改，可直接接着聊", "You edited this passage too. Your version was kept. Continue in this thread.") });
  } else if (!busy && edited && edited === turn) {
    if (edit?.reverted) found.push({ kind: "reverted", label: tr("已撤销", "Undone") });
    else if (edit?.status === "kept") found.push({ kind: "kept", label: tr("未写入", "Not applied") });
    else found.push({ kind: "applied", label: tr("已修改", "Edited") });
  }
  return found;
}

function CompactPreview({ thread, busy, runner, queued, draft }: {
  thread: CommentThread; busy: boolean; runner?: Message["agent"]; queued: number; draft?: Draft;
}) {
  const messages = thread.messages;
  const root = messages[0];
  if (!root) return null;
  const last = messages.at(-1)!;
  const live = busy && last.role === "assistant" && !last.status;
  // Streaming stays out of the resting card so its height holds still.
  const index = messages.length - (live ? 2 : 1);
  const latest = index > 0 ? messages[index] : undefined;
  const summary = latest ? previewBody(latest, 120) : "";
  const body = live && root === last ? "" : previewBody(root, 200);
  const replies = messages.length - 1;
  const statuses = previewStatus(messages, busy, runner);
  const unsent = !busy && !!draft && !!(draft.text.trim() || draft.chips.length || draft.attachments.length);
  const date = new Date(root.at);
  // Unread tracking looks for the newest reply's row; lend its id to the status line when it has no text.
  const unshown = replies && !(latest === last && summary) ? last.id : undefined;
  const meta: JSX.Element[] = statuses.map(status =>
    <span class="miao-comment-preview-status" data-status={status.kind} title={status.detail}>
      {status.kind === "running" && <><i class="miao-pulse" aria-hidden="true" />{" "}</>}{status.label}
    </span>);
  if (queued) meta.push(<span class="miao-comment-preview-status" data-status="queued">{tr(`${queued} 条待发送`, `${queued} queued`)}</span>);
  if (unsent) meta.push(<span class="miao-comment-preview-status" data-status="draft">{tr("有未发出的草稿", "Unsent draft")}</span>);
  if (replies) meta.push(<span>{tr(`${replies} 条回复`, replies === 1 ? "1 reply" : `${replies} replies`)}</span>);
  return <>
    <div class="miao-comment-message" data-miao-message={root.id}>
      {root.personal && <small class="miao-personal-note">{tr("仅自己可见", "Only you")}</small>}
      <div class="miao-message-label">
        <strong>{root.role === "user" ? authorOf(root) : <><AgentIcon agent={root.agent ?? "pi"} size={16} />{authorOf(root)}</>}</strong>
        {Number.isFinite(root.at) && <time class="miao-comment-when" aria-label={date.toLocaleString(tr("zh-CN", "en-US"))}>
          {String(date.getHours()).padStart(2, "0")}:{String(date.getMinutes()).padStart(2, "0")}
        </time>}
        {root.background && <span class="miao-follow-badge">{tr("主动跟进", "Follow-up")}</span>}
        {root.editedAt != null && <time class="miao-comment-edited">{tr("已编辑", "Edited")}</time>}
      </div>
      {body && <div class="miao-prose miao-comment-preview">{body}</div>}
    </div>
    {latest && summary && <div class="miao-comment-message" data-miao-message={latest.id}>
      <div class="miao-prose miao-comment-preview">{authorOf(latest) + tr("：", ": ") + summary}</div>
    </div>}
    {meta.length > 0 && <div class={(unshown ? "miao-comment-message " : "") + "miao-comment-preview-meta"}
      data-miao-message={unshown} data-status={statuses[0]?.kind}>
      {meta.map((part, index) => <Fragment key={index}>{index > 0 && " · "}{part}</Fragment>)}
    </div>}
  </>;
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
  const status = edit.reverted ? tr("已撤销", "Undone") : edit.status === "conflict" ? tr("你刚也改了这里，正文先保留了你的修改，可直接接着聊", "You edited this passage too. Your version was kept. Continue in this thread.") :
    edit.status === "kept" ? tr("未写入", "Not applied") : edit.title ? tr(`标题已改为「${edit.title.after}」`, `Renamed to “${edit.title.after}”`) : tr("已写入", "Applied");
  const controls = canUndoEdit(edit) && <span class="miao-edit-controls" onClick={event => {
    event.preventDefault();
    event.stopPropagation();
  }}>
    {count > 0 && path && openFile && after != null &&
      <button class="miao-text-button" type="button" aria-label={tr("查看修改位置", "Show changes")}
        onClick={() => {
          const index = (position + 1) % count;
          setPosition(index);
          openFile(path, { path, before, after }, index);
        }}>{position < 0 ? tr(`查看 ${count} 处`, count === 1 ? "View change" : `View ${count} changes`)
          : tr(`${position + 1}/${count} 处`, `${position + 1}/${count}`)}</button>}
    <button class="miao-text-button miao-edit-undo" type="button" title={tr("撤销本轮全部修改", "Undo all changes from this turn")}
      disabled={busy || pending} onClick={() => void run()}>{tr("撤销", "Undo")}</button>
  </span>;
  return <div class={"miao-edit-card " + edit.status}>
    <div class="miao-edit-title"><span>{status}</span>{controls}</div>
  </div>;
}
// The explicit save/send choice lives with the draft so it survives switching cards.
type Target = { runtime: RuntimeSelection; thread?: CommentThread; personal: boolean; override?: boolean; recalled?: boolean };
const targets = new WeakMap<Draft, Target>();
function QuoteThread({ ui, draft }: { ui: CommentUI; draft: Draft }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!ui.comments.threads.length) return null;
  return <>
    <button ref={button} class="miao-icon-button" type="button" aria-label={tr("引用其他评论", "Quote another comment")} onClick={() => setOpen(!open)}><Icon name="quote" size={14} /></button>
    {open && <Popover anchor={button} close={() => setOpen(false)} label={tr("引用其他评论", "Quote another comment")}>
      <QuoteChoices ui={ui} draft={draft} close={() => setOpen(false)} />
    </Popover>}
  </>;
}
function QuoteChoices({ ui, id, draft, close }: { ui: CommentUI; id?: string; draft: Draft; close: () => void }) {
  const threads = ui.comments.threads.filter(t => t.id !== id && t.messages.length);
  return <>
      {!threads.length && <div class="miao-menu-empty">{tr("此笔记暂无其他评论", "No other comments on this note")}</div>}
      {threads.map(t => <MenuItem key={t.id} text={anchorHeading(t.anchor).slice(0, 40)}
        hint={t.messages[0]?.text.slice(0, 40)} onClick={() => {
          const text = t.messages.map(m => {
            const body = answerText(m);
            return body && (m.role === "user" ? tr("我", "Me") : AGENT_LABELS[m.agent ?? "pi"]) + tr("：", ": ") + body;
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
function CommentComposer({ ui, id, draft, autofocus, busy, onSend }: { ui: CommentUI; id?: string; draft: Draft; autofocus?: boolean; busy?: boolean; onSend?: () => void }) {
  const { comments } = ui;
  const thread = id ? comments.threads.find(t => t.id === id) : undefined;
  const [, refresh] = useState(0);
  const personal = !!thread?.personal;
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
    const kept = target && target.thread?.id === thread?.id && target.personal === personal ? target.override : undefined;
    target = { thread, runtime: picker, personal, override: kept };
    targets.set(draft, target);
  } else if (target.runtime.value.agent && !ui.runtime.agents.includes(target.runtime.value.agent)) {
    target.runtime.select(ui.runtime.value);
  }
  if (target.personal !== personal) {
    target.personal = personal;
    target.override = target.recalled = undefined;
  }
  if (!draft.browsing) target.recalled = undefined;
  const { runtime } = target;
  const enabled = target.recalled ?? target.override ?? defaultSendToAgent(ui, thread);
  useObservable(draft);
  useObservable(runtime);
  useObservable(comments);
  const delivery = (text: string) => commentDelivery({ runtime, sendToAgent: enabled }, text);
  const queue = id ? comments.queues?.get(id) : undefined;
  const active = id && comments.active.get(id);
  const agentName = AGENT_LABELS[runtime.value.agent];
  const toAgent = enabled || !!mentionedAgent(draft.text, runtime.agents);
  return <div class="miao-comment-footer">
    <Composer history={thread ? () => thread.messages.filter(m => m.role === "user") : undefined} draft={draft} actions={ui.actions} runtime={runtime} comment={{ toAgent: enabled, set: value => {
      // A mention recalled from history must not overwrite the choice made for the set-aside draft.
      if (draft.browsing) target.recalled = value;
      else target.override = value;
      refresh(n => n + 1);
    }, sendHint: toAgent ? tr("发送给 ", "Send to ") + agentName : tr("保存评论", "Save comment") }} leading={!id && <QuoteThread ui={ui} draft={draft} />}
      placeholder={busy ? tr("继续回复…", "Reply…") : toAgent ? tr(`和 ${agentName} 聊聊…`, `Chat with ${agentName}…`) : tr("写下评论，或 @ 搭档…", "Leave a comment or @mention an agent…")} autofocus={autofocus}
      queue={id && queue?.length ? {
        items: queue, action: key => comments.queuedAction(id, key), promote: key => comments.promoteQueued(id, key),
        edit: (key, text, files) => comments.editQueued(id, key, text, files), remove: key => comments.cancelQueued(id, key),
        move: (key, target) => comments.moveQueued(id, key, target), editableMedia: true,
        resume: comments.canResumeQueue(id) ? () => comments.resumeQueue(id) : undefined
      } : undefined}
      allowQueue steer={busy && id && active && active.canSteer && delivery(draft.text) ? { runtime: active.runtime, send: text => { onSend?.(); return comments.steer(id, text); } } : undefined}
      stop={busy && id ? () => comments.stop(id) : undefined} submit={async (text, files) => {
        const any = mentionedAnyAgent(text, AGENT_ORDER);
        if (any && !runtime.agents.includes(any)) {
          throw new Error(AGENT_DISPLAY[any] + tr(" 已停用，请改选其他 Agent 或在设置中启用。", " is disabled. Choose another agent or enable it in settings."));
        }
        const choice = delivery(text);
        onSend?.();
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
    <button ref={button} type="button" class="miao-icon-button" aria-label={tr("更多操作", "More actions")} aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>
      <Icon name="more" />
    </button>
    {open && <Popover anchor={button} close={close} label={tr("评论操作", "Comment actions")} width={220}>
      {quoting ? <QuoteChoices ui={ui} id={thread.id} draft={ui.draftFor(thread.id)} close={close} /> : <>
      {comments.threads.length > 1 && <MenuItem text={tr("引用其他评论", "Quote another comment")} next onClick={() => setQuoting(true)} />}
      <MenuItem text={copied ? tr("已复制链接", "Link copied") : tr("复制评论链接", "Copy comment link")} onClick={() => void copy()} />
      {canRebind && <MenuItem text={tr("重新绑定选区", "Link to another selection")} onClick={() => { close(); try { comments.armRebind(thread.id); } catch (error) { actions.report(error); } }} />}
      <MenuItem text={tr("定位到原文", "Go to passage")} onClick={() => { close(); ui.reveal(thread.id); }} />
      <MenuItem text={tr("删除评论", "Delete comment")} onClick={remove} />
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
    <button ref={smile} type="button" class="miao-icon-button" aria-label={tr("表情回应", "Reactions")} title={tr("表情回应", "Reactions")}
      aria-expanded={menu === "reactions"} onClick={() => setMenu(menu === "reactions" ? undefined : "reactions")}>
      <Icon name="smile" size={15} />
    </button>
    {menu === "reactions" && <Popover anchor={smile} close={close} label={tr("表情回应", "Reactions")} width={180} className="miao-reaction-choices">
      {reactions.map(emoji => {
        const selected = !!item.reactions?.some(reaction => reaction.emoji === emoji);
        return <button key={emoji} type="button" class="miao-icon-button" aria-pressed={selected}
          aria-label={(selected ? tr("取消回应 ", "Remove reaction ") : tr("添加回应 ", "Add reaction ")) + emoji}
          onClick={() => { close(); smile.current?.focus({ preventScroll: true }); toggle(emoji); }}>{emoji}</button>;
      })}
    </Popover>}
    {!item.editRecord && !(busy && item.role === "assistant" && !item.status) && <button ref={more} type="button" class="miao-icon-button" aria-label={tr("更多消息操作", "More message actions")} title={tr("更多消息操作", "More message actions")}
      aria-expanded={menu === "more"} onClick={() => setMenu(menu === "more" ? undefined : "more")}>
      <Icon name="more" size={15} />
    </button>}
    {menu === "more" && !item.editRecord && <Popover anchor={more} close={close} label={tr("消息操作", "Message actions")} width={160}>
      {item.role === "user" && <MenuItem text={tr("编辑", "Edit")} disabled={busy} onClick={() => { close(); edit(); }} />}
      <MenuItem text={tr("删除", "Delete")} disabled={busy} onClick={() => { close(); remove(); }} />
    </Popover>}
  </>;
}

// Messages are mutated in place. Snapshot visible fields, including nested edit state,
// so stable rows survive streaming even when the host creates a fresh UI object.
const CommentMessage = memo(function CommentMessage({ uiRef, thread, item, busy, resolved, streaming, path, clamp, compact }: {
  uiRef: { current: CommentUI }; thread: CommentThread; item: Message; busy: boolean;
  resolved: boolean; streaming: boolean; path?: string; text: string; status?: Message["status"];
  editedAt?: number; reactions?: Message["reactions"]; edit?: CommentEditRecord;
  editStatus?: CommentEditRecord["status"]; reverted?: boolean; error?: string; duration?: number;
  clamp?: boolean; compact: boolean;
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
  return <div class={"miao-comment-message" + (clamp ? " miao-reply-clamp" : "")} data-miao-message={item.id}
    data-miao-live={streaming ? "true" : undefined}
    style={{ "--miao-row-size": (clamp ? 110 : rowEstimate(item.text) + 24) + "px" }}>
    {item.personal && <small class="miao-personal-note">{tr("仅自己可见", "Only you")}</small>}
    {confirmRemove && <div class="miao-inline-confirm">
      <span>{thread.messages.length > 1 ? tr("删除这条回复？", "Delete this reply?") : tr("移入历史？", "Move to history?")}</span>
      <button type="button" class="miao-text-button" onClick={remove}>{tr("确认", "Confirm")}</button>
      <button type="button" class="miao-text-button" onClick={() => setConfirmRemove(false)}>{tr("取消", "Cancel")}</button>
    </div>}
    {editing ? <div class="miao-comment-editor">
      <textarea value={text} aria-label={tr("编辑评论", "Edit comment")} onInput={event => setText(event.currentTarget.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setEditing(false); setText(item.text); } }} />
      <div>
        <button type="button" class="miao-text-button" onClick={save}>{tr("保存", "Save")}</button>
        <button type="button" class="miao-text-button" onClick={() => { setEditing(false); setText(item.text); }}>{tr("取消", "Cancel")}</button>
      </div>
    </div> : <ReplyBody header chatRow compact={compact} chatActions={item.role === "assistant" && !streaming && !resolved ? {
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
    {!!item.reactions?.length && <div class="miao-reactions" aria-label={tr("已选表情", "Selected reaction")}>
      {item.reactions.map(({ emoji }) => <button type="button" class="is-on" key={emoji} aria-pressed="true"
        aria-label={tr("取消回应 ", "Remove reaction ") + emoji} onClick={() => toggle(emoji)}>{emoji}</button>)}
    </div>}
  </div>;
});

const NEAR_END = 48;
type Reading = { follow: { current: boolean }; toEnd: boolean; top: number; last?: string };
type PaneMetrics = { top: number; height: number; view: number; end: number; gap: number };
const readPane = (el: HTMLElement): PaneMetrics => {
  const top = el.scrollTop, height = el.scrollHeight, view = el.clientHeight;
  const end = Math.max(0, height - view);
  return { top, height, view, end, gap: end - top };
};
const scrollGap = (el: HTMLElement) => readPane(el).gap;
function lastCommentMessage(el: HTMLElement): HTMLElement | undefined {
  for (let node = el.lastElementChild; node; node = node.previousElementSibling) {
    if (node instanceof HTMLElement && node.classList.contains("miao-comment-message")) return node;
  }
}
// Only the transcript moves; scrollIntoView would also drag the rail and the note.
function placeTranscript(el: HTMLElement, reading: Reading, pane = readPane(el)) {
  let top = pane.end;
  if (!reading.toEnd) {
    const row = lastCommentMessage(el);
    if (row) top = Math.min(top, Math.max(0, row.getBoundingClientRect().top - el.getBoundingClientRect().top + pane.top));
  }
  if (Math.abs(top - pane.top) >= 1) el.scrollTop = top;
  reading.top = Math.abs(top - pane.top) >= 1 ? top : pane.top;
}
function trackReading(reading: Reading, pane: PaneMetrics) {
  const moved = pane.top - reading.top;
  if (Math.abs(moved) < 1) return;
  reading.top = pane.top;
  // Shrinking content clamps scrollTop upward onto the end; that is not the reader leaving.
  if (pane.gap <= (moved < 0 ? 4 : NEAR_END)) reading.follow.current = reading.toEnd = true;
  else reading.follow.current = false;
}

// In an open card the author row and empty space lead to the reply box. Message bodies are
// left out so that double-clicking and dragging still select text.
const REPLY_TARGETS = ".miao-comment-card, .miao-comment-head, .miao-comment-tools, .miao-comment-messages, " +
  ".miao-comment-message, .miao-message-label, .miao-message-label > time, .miao-message-label > .miao-follow-badge, " +
  ".miao-personal-note, .miao-turn-fold, .miao-turn-fold-head, .miao-turn-fold-head > time, " +
  ".miao-answer-tools, .miao-reactions, .miao-unsent-draft, .miao-comment-footer";
function focusReplyFrom(event: MouseEvent, target: Element) {
  const card = event.currentTarget as HTMLElement;
  if (event.detail > 1 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
  if (!target.matches(REPLY_TARGETS) && !target.closest(".miao-message-label > strong")) return;
  const box = target as HTMLElement;
  if (box.offsetWidth > box.clientWidth && box.scrollHeight > box.clientHeight &&
    event.clientX - box.getBoundingClientRect().left >= box.clientWidth) return; // scrollbar
  const input = card.querySelector<HTMLElement>(".miao-comment-footer .miao-composer-input");
  if (!input || input.ownerDocument.activeElement === input) return;
  input.focus({ preventScroll: true });
  try { setCaret(input, partsLength(readEditor(input).parts)); } catch { /* happy-dom selection */ }
}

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
  const onActivate = useCallback(() => activate.current?.(), []);
  const nav = props.navigation;
  const navigation = useMemo(() => nav, [nav?.previous, nav?.next, nav?.jump]);
  return <CardContents {...props} revision={comments.viewRevision} status={status} onActivate={onActivate} navigation={navigation} />;
}

const CardContents = memo(function CardContents({ ui, thread, compact = false, onActivate, navigation, status }: CardProps & {
  revision: number; status?: keyof typeof labels;
}) {
  const { comments, actions } = ui;
  const resolved = comments.isHistorical(thread);
  const selected = !resolved && comments.selected === thread.id;
  const busy = comments.active.has(thread.id);
  const quote = thread.anchor.target === "document" ? tr("全文", "Entire note") : status === "updatedByAgent" ? thread.anchor.updatedQuote ?? thread.anchor.quote : thread.anchor.quote || tr("评论", "Comment");
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const visible = thread.messages;
  const messages = useRef<HTMLDivElement>(null);
  const [large, setLarge] = useState(false);
  const [folded, setFolded] = useState(true);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const resting = compact && !selected && !resolved;
  // Hosts without peekDraft still get the hint for a draft this card has already opened.
  const opened = useRef<{ id: string; draft: Draft }>();
  const replyDraft = !resolved && selected ? ui.draftFor(thread.id) : undefined;
  if (replyDraft) opened.current = { id: thread.id, draft: replyDraft };
  const restingDraft = () => ui.peekDraft ? ui.peekDraft(thread.id) : opened.current?.id === thread.id ? opened.current.draft : undefined;
  const [reading] = useState<Reading>(() => ({ follow: { current: true }, toEnd: false, top: 0 }));
  const [away, setAway] = useState(false);
  const toggleSize = () => { focusReply.current = true; setLarge(value => !value); };
  const focusReply = useRef(false);
  useLayoutEffect(() => { focusReply.current = false; });
  const last = visible.at(-1);
  const lastId = last?.id;
  const lastStamp = (last?.text ?? "") + ":" + (last?.segments?.length ?? 0) + ":" + (last?.status ?? "");
  const markAway = (gap: number) => setAway(value => {
    const next = gap > NEAR_END;
    return value === next ? value : next;
  });
  const syncFollow = () => {
    const el = messages.current;
    if (!el) return;
    const pane = readPane(el);
    // A manual scroll may land before its scroll event; honor it before following.
    if (Math.abs(pane.top - reading.top) >= 1) trackReading(reading, pane);
    if (reading.follow.current) {
      placeTranscript(el, reading, pane);
      markAway(reading.toEnd ? 0 : readPane(el).gap);
    } else markAway(pane.gap);
  };
  const followEnd = () => {
    const el = messages.current;
    if (!el) return;
    reading.follow.current = reading.toEnd = true;
    placeTranscript(el, reading);
    setAway(false);
  };
  useLayoutEffect(() => {
    const el = messages.current;
    if (!selected || !el) return;
    reading.follow.current = true;
    reading.toEnd = busy;
    reading.last = lastId;
    placeTranscript(el, reading);
    markAway(scrollGap(el));
  }, [selected, large]);
  useLayoutEffect(() => {
    const el = messages.current;
    if (!selected || !el) return;
    const arrived = reading.last !== lastId;
    if (arrived) {
      reading.last = lastId;
      // Honor a scroll that has not delivered its event, then pin new messages to the end.
      trackReading(reading, readPane(el));
      if (reading.follow.current) reading.toEnd = true;
    }
    // Compact cards follow stream growth from ResizeObserver, not from last.text.
    syncFollow();
  }, [selected, large, lastId, compact ? lastId : lastStamp, busy, visible.length, folded]);
  useLayoutEffect(() => {
    const el = messages.current;
    if (!compact || !selected || !el) return;
    const observer = new ResizeObserver(() => syncFollow());
    observer.observe(el);
    const row = lastCommentMessage(el);
    if (row) observer.observe(row);
    return () => observer.disconnect();
  }, [compact, selected, large, visible.length, lastId]);
  const open = () => {
    focusReply.current = true;
    onActivate?.();
    if (comments.selected !== thread.id) comments.select(thread.id);
  };
  const fold = folded && !selected && visible.length > 2;
  const shown = fold ? [visible[0]!, visible.at(-1)!] : visible;
  const hiddenCount = fold ? visible.length - 2 : 0;
  const anchor = useRef<{ row: HTMLElement; scroller: HTMLElement; top: number; scroll: number }>();
  const unfold = () => {
    const el = messages.current;
    const rows = el?.querySelectorAll<HTMLElement>(".miao-comment-message");
    const row = rows?.[rows.length - 1];
    if (el && row) {
      const scroller = el.scrollHeight > el.clientHeight ? el : el.closest<HTMLElement>(".miao-comment-list");
      if (scroller) anchor.current = { row, scroller, top: row.getBoundingClientRect().top, scroll: scroller.scrollTop };
    }
    setFolded(false);
  };
  useLayoutEffect(() => {
    const held = anchor.current;
    anchor.current = undefined;
    if (!held?.row.isConnected || Math.abs(held.scroller.scrollTop - held.scroll) >= 1) return;
    const delta = held.row.getBoundingClientRect().top - held.top;
    if (Math.abs(delta) >= 1) held.scroller.scrollTop += delta;
  }, [folded]);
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
    {!resolved && thread.personal && <IconButton icon="chat" className="miao-invite-agent" label={tr("邀请搭档接手", "Ask an agent to take over")} disabled={busy} onClick={invite} />}
    {!resolved && <IconButton icon="check" label={tr("标记为已解决", "Mark as resolved")} disabled={busy} onClick={() => void comments.setResolved(thread.id, true).catch(actions.report)} />}
    {!resolved && <MoreMenu ui={ui} thread={thread} canRebind={detached} />}
  </div>;
  const rebound = detached && <p class="miao-rebind-note">
    {status === "ambiguous" ? tr("原文有多处匹配，未能自动定位。", "This passage matches more than one location.") : comments.isOrphaned(thread) || status === "orphaned" ? tr("原文已改动，暂未定位到原位置。", "The original passage changed and couldn’t be located.") : tr("可在正文中重新选中片段以关联此评论。", "Select text in the note to link this comment again.")}
    {thread.resolvedAt == null && (comments.rebindArmed === thread.id
      ? <button type="button" class="miao-text-button" onClick={() => comments.cancelRebind()}>{tr("取消", "Cancel")}</button>
      : <button type="button" class="miao-text-button" onClick={() => { try { comments.armRebind(thread.id); } catch (error) { actions.report(error); } }}>{tr("重新绑定", "Relink")}</button>)}
  </p>;
  const heading = <><strong>{quote}</strong>{(comments.isOrphaned(thread) || (status && labels[status]())) && <span class={"miao-anchor-status " + (status ?? "orphaned")}>{labels[status ?? "orphaned"]()}</span>}</>;
  const card = <article data-comment-id={thread.id} class={"miao-comment-card" + (selected ? " is-selected" : "") + (compact && !selected ? " is-compact" : "") + (large && selected ? " is-enlarged" : "")}
    onKeyDown={blurComposer} onClick={event => {
      const node = event.target as Node;
      const target = node.nodeType === 1 ? node as Element : node.parentElement;
      if (!target || event.defaultPrevented || target.closest("button, summary, a, input, textarea, select, label, [role=button], .miao-edit-card")) return;
      const selection = event.currentTarget.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed &&
        (event.currentTarget.contains(selection.anchorNode) || event.currentTarget.contains(selection.focusNode))) return;
      const id = target.closest<HTMLElement>(".miao-reply-clamp")?.dataset.miaoMessage;
      if (id) setExpandedIds(ids => ({ ...ids, [id]: true }));
      if (resting) open();
      else if (selected) focusReplyFrom(event, target);
    }}>
    <div class="miao-comment-head">
      {resolved ? <>
        <span class="miao-comment-title">{heading}</span>
        {thread.deleted && <small>{tr("已删除", "Deleted")}</small>}
        {thread.resolvedAt != null && <button type="button" class="miao-text-button" disabled={busy} onClick={() => void reopenComment(ui, thread.id).catch(actions.report)}>{tr("重新打开", "Reopen")}</button>}
        <button type="button" class="miao-text-button" onClick={event => void copyLink(event)}>{copied ? tr("已复制", "Copied") : tr("复制链接", "Copy link")}</button>
        {confirmDelete ? <>
          <button type="button" class="miao-text-button" onClick={remove}>{tr("确认删除", "Confirm deletion")}</button>
          <button type="button" class="miao-text-button" onClick={() => setConfirmDelete(false)}>{tr("取消", "Cancel")}</button>
        </> : <button type="button" class="miao-text-button" onClick={remove}>{tr("永久删除", "Delete permanently")}</button>}
      </> : <>
        <button type="button" class="miao-comment-title" onClick={() => ui.reveal(thread.id)} title={quote} aria-pressed={selected}>{heading}</button>
        {compact && away && selected && <button type="button" class="miao-text-button miao-comment-jump" onClick={followEnd}>{tr("↓ 最新", "↓ Latest")}</button>}
        {selected && <IconButton icon={large ? "close" : "expand"} label={large ? tr("退出放大视图", "Exit expanded view") : tr("放大查看", "Expand")} onClick={toggleSize} />}
        {selected && !large && navigation && compact && <>
          <IconButton icon="up" label={tr("上一条评论", "Previous comment")} disabled={!navigation.previous} onClick={() => navigation.previous && navigation.jump(navigation.previous)} />
          <IconButton icon="down" label={tr("下一条评论", "Next comment")} disabled={!navigation.next} onClick={() => navigation.next && navigation.jump(navigation.next)} />
        </>}
        {tools}
      </>}
    </div>
    {rebound}
    <div class={"miao-comment-messages" + (!resting && shown.length > 12 ? " miao-long-transcript" : "")} ref={messages}
      onClickCapture={selected ? event => preserveReadingPosition(event, reading.follow, NEAR_END) : undefined}
      onMouseUp={selectionQuote.onMouseUp} onKeyUp={selectionQuote.onKeyUp} onScroll={selected ? event => {
      const pane = readPane(event.currentTarget);
      trackReading(reading, pane);
      setAway(pane.gap > NEAR_END);
    } : undefined}>
      {selectionQuote.popup}
      {resting && <CompactPreview thread={thread} busy={busy} runner={comments.active.get(thread.id)?.runtime?.agent}
        queued={comments.queues?.get(thread.id)?.length ?? 0} draft={visible.length ? restingDraft() : undefined} />}
      {!resting && shown.map((item, index) => {
        const streaming = busy && item === visible.at(-1) && item.role === "assistant" && !item.status;
        const edit = item.editRecord;
        const long = !selected && !streaming && item.role === "assistant" && item.text.length > 220 && !expandedIds[item.id];
        return <Fragment key={item.id}>
          {index === 1 && hiddenCount > 0 && <button type="button" class="miao-text-button miao-fold-replies"
            onClick={unfold}>{tr(`查看之前的 ${hiddenCount} 条回复`, hiddenCount === 1 ? "Show earlier reply" : `Show ${hiddenCount} earlier replies`)}</button>}
          <CommentMessage uiRef={uiRef} thread={thread} item={streaming ? { ...item } : item}
            path={comments.path} busy={busy} resolved={resolved}
            streaming={streaming} text={item.text} status={item.status} editedAt={item.editedAt} reactions={item.reactions}
            edit={edit} editStatus={edit?.status} reverted={edit?.reverted} error={item.error} duration={item.durationMs}
            clamp={long} compact={compact && !selected} />
        </Fragment>;
      })}
      {resting || !visible.length ? null : !visible.slice(1).length && !busy && ui.draftFor(thread.id).text.trim()
        ? <p class="miao-unsent-draft">{tr("有未发出的草稿", "Unsent draft")}</p> : null}
    </div>
    {replyDraft && <CommentComposer ui={ui} id={thread.id} draft={replyDraft} autofocus={focusReply.current} busy={busy} onSend={followEnd} />}
  </article>;
  if (!large || !selected) return card;
  return <div class="miao-discussion miao-comment-enlarge" role="dialog" aria-label={tr("评论详情", "Comment details")}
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
  const label = draft.anchor.target === "document" ? tr("评论整篇笔记", "Comment on the entire note") : draft.anchor.target === "title" ? tr("标题：", "Title: ") + draft.anchor.quote : draft.anchor.quote;
  return <article class="miao-comment-card is-selected" data-miao-draft onKeyDown={event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    event.preventDefault(); event.stopPropagation();
    ui.comments.dismissDraft();
    event.currentTarget.ownerDocument.querySelector<HTMLElement>(".cm-content, .markdown-preview-view")?.focus({ preventScroll: true });
  }}>
    <div class="miao-draft-title"><Icon name="chat" size={15} /><strong>{tr("添加评论", "Add comment")}</strong>
      <IconButton icon="close" label={tr("收起评论草稿", "Collapse draft")} onClick={() => ui.comments.dismissDraft()} /></div>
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
      <strong title={path}>{path?.split("/").at(-1) ?? tr("未打开笔记", "No note open")}</strong>
      <small>{tr(`共 ${threads.length} 条`, threads.length === 1 ? "1 comment" : `${threads.length} comments`)}</small>
    </header>
    <div class={"miao-comment-list" + (threads.length > 12 ? " miao-long-list" : "")}>
      {!threads.length && <EmptyState>{path && !comments.ready ? <strong>{tr("正在加载评论…", "Loading comments…")}</strong> : <>
        <strong>{tr("暂无历史评论", "No resolved comments")}</strong><span>{tr("在正文右侧评论卡片中点击“标记为已解决”后，历史记录会保存在这里。", "Choose “Mark as resolved” on a comment beside your note to move it here.")}</span>
      </>}</EmptyState>}
      {threads.map(thread => <CommentCard key={thread.id} ui={ui} thread={thread} source={source} />)}
    </div>
  </section>;
}
