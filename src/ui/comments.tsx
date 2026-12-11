import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { resolveAnchor } from "../core/anchorEngine";
import type { Comments } from "../core/comments";
import { diffStats } from "../core/lineDiff";
import { threeWayMerge } from "../core/threeWayMerge";
import type { CommentThread } from "../core/types";
import { Composer } from "./composer";
import { Draft, EmptyState, Icon, IconButton, ReplyBody, useObservable, type PiState, type UIActions } from "./shared";
export type CommentUI = { comments: Comments; actions: UIActions; piState: PiState; review: (thread: CommentThread, source: string) => void;
  draftFor: (key: string, initial?: string) => Draft };
const labels = { anchored: "已锚定", updatedByAgent: "Pi 已更新", ambiguous: "锚点不唯一", orphaned: "选区已找不到" };
export function CommentCard({ ui, thread, source, compact = false }: { ui: CommentUI; thread: CommentThread; source: string; compact?: boolean }) {
  const { comments, actions, piState, review } = ui;
  const selected = comments.selected === thread.id;
  const busy = comments.active.has(thread.id);
  const resolution = useMemo(() => resolveAnchor(thread.anchor, source), [thread.anchor, source]);
  const proposal = thread.proposal;
  const merge = useMemo(() => proposal ? threeWayMerge(proposal.base, source, proposal.proposed) : undefined, [proposal, source]);
  const stats = useMemo(() => proposal ? diffStats(proposal.base, proposal.proposed) : undefined, [proposal]);
  const quote = resolution.status === "updatedByAgent" ? thread.anchor.updatedQuote : thread.anchor.quote;
  const visible = compact && !selected ? thread.messages.slice(-1) : thread.messages;
  return <article class={"miao-comment-card" + (selected ? " is-selected" : "")}>
    <button type="button" class="miao-comment-title" onClick={() => comments.select(selected ? undefined : thread.id)}>
      <Icon name="chat" size={15} /><strong>{quote}</strong><span class={"miao-anchor-status " + resolution.status}>{labels[resolution.status]}</span>
    </button>
    <div class="miao-comment-messages">
      {visible.map(item => <div class="miao-comment-message" key={item.id}>
        <div class="miao-message-label">{item.role === "user" ? "你" : "Pi"}</div><ReplyBody message={item} />
      </div>)}
    </div>
    {proposal && stats && <div class={"miao-proposal" + (merge?.kind === "conflict" ? " is-conflict" : "")}>
      <span><Icon name="branch" size={14} /> {merge?.kind === "conflict" ? "修改有冲突" : "Pi 的修改提案"} <small>+{stats.added} / −{stats.removed}</small></span>
      <div><button type="button" class="miao-secondary" onClick={() => review(thread, source)} disabled={busy}>查看 Diff</button>
        {merge?.kind === "clean" && <button type="button" class="miao-accent" disabled={busy}
          onClick={() => void comments.disposition(thread.id, "apply").catch(actions.report)}>应用修改</button>}</div>
    </div>}
    {(!compact || selected) && <div class="miao-comment-footer">
      {busy && <button class="miao-secondary" type="button" onClick={() => comments.stop(thread.id)}><Icon name="square" size={13} /> 停止生成</button>}
      <Composer key={thread.id} draft={ui.draftFor(thread.id)} actions={actions} submit={(text, files) => comments.send(text, files, thread.id)}
        piState={piState} placeholder="回复评论，输入 @ 提及 Pi" mention disabled={busy} />
    </div>}
  </article>;
}
export function DraftCard({ ui }: { ui: CommentUI }) {
  const { comments, actions, piState } = ui;
  const draft = comments.draft;
  if (!draft) return null;
  return <article class="miao-comment-card is-selected" data-miao-draft>
    <div class="miao-draft-title"><Icon name={draft.ask ? "pi" : "chat"} /><strong>{draft.ask ? "问 Pi" : "添加评论"}</strong>
      <IconButton icon="close" title="关闭评论草稿" onClick={() => comments.select(undefined)} /></div>
    <blockquote>{draft.anchor.quote}</blockquote>
    <div class="miao-comment-footer"><Composer key={draft.key} draft={ui.draftFor(draft.key, draft.ask ? "@Pi " : "")} actions={actions}
      submit={(text, files) => comments.send(text, files)} placeholder="写下想法，或 @Pi 一起改" autofocus mention piState={piState} disabled={!comments.ready} /></div>
  </article>;
}
export function CommentsPanel({ ui, refreshKey }: { ui: CommentUI; refreshKey?: unknown }) {
  const { comments, actions } = ui;
  useObservable(comments);
  const [source, setSource] = useState("");
  const selected = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    const read = () => {
      const path = comments.path;
      if (!path) { setSource(""); return; }
      void comments.read(path).then(text => { if (current && path === comments.path) setSource(text); }, actions.report);
    };
    read();
    const off = comments.subscribe(read);
    return () => { current = false; off(); };
  }, [comments, refreshKey, actions]);
  useEffect(() => { selected.current?.scrollIntoView({ block: "nearest" }); }, [comments.selected, comments.draft?.key]);
  return <section class="miao-comments-panel">
    <header><div class="miao-logo"><Icon name="chat" /></div><div><strong>笔记评论</strong><small title={comments.path}>{comments.path?.split("/").at(-1) ?? "未打开笔记"}</small></div>
      <span class="miao-count">{comments.threads.length}</span></header>
    <div class="miao-comment-list">
      {comments.draft && <div ref={selected}><DraftCard ui={ui} /></div>}
      {!comments.draft && !comments.threads.length && <EmptyState><strong>{comments.path && !comments.ready ? "正在读取评论" : "还没有评论"}</strong>
        <span>在笔记中选中文字，添加评论或直接问 Pi。</span></EmptyState>}
      {comments.threads.map(thread => <div key={thread.id} ref={thread.id === comments.selected ? selected : undefined}>
        <CommentCard ui={ui} thread={thread} source={source} />
      </div>)}
    </div>
  </section>;
}
