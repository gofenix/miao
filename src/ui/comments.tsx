import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { resolveAnchor } from "../core/anchorEngine";
import { canUndoEdit, type Comments } from "../core/comments";
import { noteTitle } from "../core/noteTitle";
import type { Attachment, CommentEditRecord, CommentThread } from "../core/types";
import { AGENT_LABELS, mentionedAgent, type RuntimeSelection } from "../runtime/runtimeSelection";
import { Composer } from "./composer";
import { ReplyBody } from "./reply";
import { Draft, EmptyState, Icon, IconButton, useObservable, type PiState, type UIActions } from "./shared";

export type CommentUI = { comments: Comments; actions: UIActions; piState: PiState; runtime: RuntimeSelection;
  sendToAgent: boolean; setSendToAgent: (value: boolean) => void; remove: (id: string) => Promise<void>;
  draftFor: (key: string, initial?: string) => Draft };
const labels = { anchored: "", updatedByAgent: "已更新", ambiguous: "锚点不唯一", orphaned: "选区已找不到" };

function EditCard({ edit, resolve, busy }: {
  edit: CommentEditRecord; resolve: (action: "retry" | "overwrite" | "keep" | "undo") => Promise<void>; busy: boolean;
}) {
  const [pending, setPending] = useState(false);
  const run = async (action: Parameters<typeof resolve>[0]) => {
    if (pending || busy) return;
    setPending(true);
    try { await resolve(action); } finally { setPending(false); }
  };
  const status = edit.reverted ? "已撤销" : edit.status === "conflict" ? "有冲突" : edit.status === "kept" ? "已保留当前" : edit.autoMerged ? "已自动合并" : "已应用";
  const body = edit.addedLines > 0 || edit.removedLines > 0;
  const title = edit.title && <span>标题：{edit.title.before} → {edit.title.after}</span>;
  return <div class={"miao-edit-card " + edit.status}>
    {body || !title ? <details class="miao-edit-diff">
      <summary aria-label={"查看 Diff · " + status}>{title && <>{title} · </>}<span class="miao-plus">+{edit.addedLines}</span> <span class="miao-minus">−{edit.removedLines}</span> · {status}</summary>
      <div class="miao-diff-lines">{edit.diffLines.flatMap((group, index) => group.lines.map((line, i) => <div class={group.kind} key={index + "-" + i}>
        <span>{group.kind === "add" ? "+" : group.kind === "remove" ? "−" : " "}</span><code>{line.replace(/\r?\n$/, "") || " "}</code>
      </div>))}</div>
    </details> : <div class="miao-edit-title">{title} · {status}</div>}
    {canUndoEdit(edit) &&
      <button class="miao-text-button miao-edit-undo" type="button" disabled={busy || pending} onClick={() => void run("undo")}>撤销</button>}
    {edit.status === "conflict" && <div class="miao-conflict-actions">
      {body && <button class="miao-text-button" type="button" disabled={busy || pending} onClick={() => void run("overwrite")}>采用 AI 版本</button>}
      <button class="miao-text-button" type="button" disabled={busy || pending} onClick={() => void run("keep")}>保留当前</button>
      <button class="miao-text-button" type="button" disabled={busy || pending} onClick={() => void run("retry")}>重试</button>
    </div>}
  </div>;
}
function submit(ui: CommentUI, text: string, files: Attachment[], id?: string) {
  const mentioned = mentionedAgent(text, ui.runtime.agents);
  if (mentioned) {
    if (mentioned !== ui.runtime.value.agent) ui.runtime.select({ agent: mentioned });
    if (!ui.sendToAgent) ui.setSendToAgent(true);
  }
  return ui.comments.send(text, files, id, mentioned || ui.sendToAgent ? ui.runtime.value : undefined);
}
function CommentComposer({ ui, id, draft, autofocus, busy }: { ui: CommentUI; id?: string; draft: Draft; autofocus?: boolean; busy?: boolean }) {
  return <div class="miao-comment-footer">
    {ui.piState === "unavailable" && ui.sendToAgent && ui.runtime.value.agent === "pi" && <div class="miao-runtime-error">Pi 未就绪，可取消勾选并保存为个人批注。</div>}
    <Composer draft={draft} actions={ui.actions} runtime={ui.runtime} comment={{ toAgent: ui.sendToAgent, set: ui.setSendToAgent }}
      placeholder={id ? "回复评论…" : "写下评论…"} autofocus={autofocus} disabled={!ui.comments.ready}
      stop={busy && id ? () => ui.comments.stop(id) : undefined} submit={(text, files) => submit(ui, text, files, id)} />
  </div>;
}
export function CommentCard({ ui, thread, source, compact = false, onActivate }: {
  ui: CommentUI; thread: CommentThread; source: string; compact?: boolean; onActivate?: () => void;
}) {
  const { comments, actions } = ui;
  const selected = comments.selected === thread.id;
  const busy = comments.active.has(thread.id);
  const anchorSource = thread.anchor.target === "title" ? noteTitle(comments.path ?? "") : source;
  const resolution = useMemo(() => resolveAnchor(thread.anchor, anchorSource), [thread.anchor, anchorSource]);
  const quote = resolution.status === "updatedByAgent" ? thread.anchor.updatedQuote : thread.anchor.quote;
  const visible = compact && !selected ? thread.messages.slice(-1) : thread.messages;
  const messages = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const focusReply = useRef(false);
  useLayoutEffect(() => {
    // The composer handles the pending request during this commit.
    focusReply.current = false;
  });
  useLayoutEffect(() => {
    const el = messages.current;
    if (compact && selected && el) {
      nearBottom.current = true;
      el.scrollTop = el.scrollHeight;
    }
  }, [compact, selected]);
  useLayoutEffect(() => {
    const el = messages.current;
    if (!compact || !el) return;
    const scrollEnd = () => { if (nearBottom.current) el.scrollTop = el.scrollHeight; };
    scrollEnd();
    // Reply content can grow without a new message, including after Markdown renders.
    const observer = new ResizeObserver(scrollEnd);
    observer.observe(el);
    for (const message of el.children) observer.observe(message);
    return () => observer.disconnect();
  }, [compact, visible.length, visible.at(-1)?.id]);
  const select = () => { if (!selected) onActivate?.(); comments.select(selected ? undefined : thread.id); };
  return <article class={"miao-comment-card" + (selected ? " is-selected" : "")} onClick={event => {
    if (compact && !selected && !(event.target as HTMLElement).closest("button, summary, a, input, textarea, .miao-edit-card")) select();
  }}>
    <div class="miao-comment-head">
      <button type="button" class="miao-comment-title" onClick={thread.resolvedAt ? undefined : select} title={quote}
        aria-pressed={thread.resolvedAt ? undefined : selected} disabled={!!thread.resolvedAt}>
        <Icon name="chat" size={14} /><strong>{quote}</strong>{labels[resolution.status] && <span class={"miao-anchor-status " + resolution.status}>{labels[resolution.status]}</span>}
      </button>
      {thread.resolvedAt ? <button type="button" class="miao-text-button" disabled={busy}
        onClick={() => void comments.setResolved(thread.id, false).catch(actions.report)}>重新打开</button> :
        <IconButton icon="check" title="标记为已解决" disabled={busy} onClick={() => void comments.setResolved(thread.id, true).catch(actions.report)} />}
      <IconButton className="miao-remove-comment" icon="trash" title="删除评论" onClick={() => {
        if (globalThis.confirm("删除这条评论及其记录？")) void ui.remove(thread.id).catch(actions.report);
      }} />
    </div>
    <div class="miao-comment-messages" ref={messages} onScroll={compact ? event => {
      const el = event.currentTarget;
      nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
    } : undefined}>
      {visible.map(item => <div class="miao-comment-message" key={item.id}>
        <div class="miao-message-label">{item.role === "user" ? "你" : AGENT_LABELS[item.agent ?? "pi"]}</div>
        <ReplyBody message={item} actions={actions} source={comments.path ?? ""} compactTrace />
        {item.editRecord && <EditCard edit={item.editRecord} busy={busy}
          resolve={action => comments.resolveEdit(thread.id, item.id, action, source).catch(actions.report)} />}
      </div>)}
    </div>
    {!thread.resolvedAt && (compact && !selected ? <div class="miao-comment-footer is-compact">
      <button type="button" class="miao-comment-reply-trigger" onClick={() => {
        focusReply.current = true;
        onActivate?.();
        comments.select(thread.id);
      }}>{busy ? "正在回复，点击查看…" : "回复评论…"}</button>
    </div> : <CommentComposer ui={ui} id={thread.id} draft={ui.draftFor(thread.id)} autofocus={compact && focusReply.current} busy={busy} />)}
  </article>;
}
export function DraftCard({ ui }: { ui: CommentUI }) {
  const draft = ui.comments.draft;
  if (!draft) return null;
  return <article class="miao-comment-card is-selected" data-miao-draft onKeyDown={event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    event.preventDefault(); event.stopPropagation();
    ui.comments.select(undefined);
  }}>
    <div class="miao-draft-title"><Icon name="chat" size={15} /><strong>添加评论</strong>
      <IconButton icon="close" title="关闭评论草稿" onClick={() => ui.comments.select(undefined)} /></div>
    <blockquote>{draft.anchor.quote}</blockquote>
    <CommentComposer key={draft.key} ui={ui} draft={ui.draftFor(draft.key)} autofocus />
  </article>;
}
export function CommentsPanel({ ui }: { ui: CommentUI }) {
  const { comments, actions } = ui;
  useObservable(comments);
  const [source, setSource] = useState("");
  const [resolved, setResolved] = useState(false);
  const selected = useRef<HTMLDivElement>(null);
  const resolvedCount = comments.threads.filter(thread => thread.resolvedAt).length;
  const threads = comments.threads.filter(thread => !!thread.resolvedAt === resolved);
  useEffect(() => {
    let current = true, sequence = 0;
    const read = () => {
      const token = ++sequence, path = comments.path;
      if (!path) { setSource(""); return; }
      void comments.read(path).then(text => {
        if (current && token === sequence && path === comments.path) setSource(text);
      }, failure => { if (current && token === sequence && path === comments.path) actions.report(failure); });
    };
    read();
    const off = comments.subscribe(read);
    return () => { current = false; off(); };
  }, [comments, actions]);
  useLayoutEffect(() => { if (comments.selected || comments.draft) setResolved(false); }, [comments.selected, comments.draft?.key]);
  useEffect(() => { selected.current?.scrollIntoView({ block: "nearest" }); }, [resolved, comments.selected, comments.draft?.key]);
  return <section class="miao-comments-panel">
    <header><Icon name="chat" size={16} /><div><strong>笔记评论</strong><small title={comments.path}>{comments.path?.split("/").at(-1) ?? "未打开笔记"}</small></div></header>
    <div class="miao-comment-filter" role="group" aria-label="筛选评论">
      <button type="button" aria-pressed={!resolved} onClick={() => setResolved(false)}>进行中 <span>{comments.threads.length - resolvedCount}</span></button>
      <button type="button" aria-pressed={resolved} onClick={() => setResolved(true)}>已解决 <span>{resolvedCount}</span></button>
    </div>
    <div class="miao-comment-list">
      {!resolved && comments.draft && <div ref={selected}><DraftCard ui={ui} /></div>}
      {(resolved || !comments.draft) && !threads.length && <EmptyState><strong>{comments.path && !comments.ready ? "正在读取评论" : resolved ? "没有已解决的评论" : "没有进行中的评论"}</strong>
        {!resolved && <span>选中文字就能添加评论。</span>}</EmptyState>}
      {threads.map(thread => <div key={thread.id} ref={thread.id === comments.selected ? selected : undefined}>
        <CommentCard ui={ui} thread={thread} source={source} />
      </div>)}
    </div>
  </section>;
}
