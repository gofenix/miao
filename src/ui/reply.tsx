import { memo } from "preact/compat";
import { elapsedText, toolSummary } from "./toolSummary";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { waitingForResponse } from "../core/types";
import type { FileChange, FileUndo, LiveChatSegment, Message, ToolStep } from "../core/types";
import { AGENT_LABELS } from "../runtime/runtimeSelection";
import { AgentIcon } from "./agentIcon";
import { Icon, type UIActions } from "./shared";
import { revealQuoteSource, splitSent } from "./quoteDraft";
import { verifiedEdit } from "../core/vaultUndo";
import { editLocations } from "../core/editLocations";

export type OpenFile = (path: string, edit?: FileUndo, index?: number) => void;

const CHANGE_KIND = { create: "新增", modify: "修改", rename: "重命名", delete: "删除" } as const;

/** Prefer basename; only deepen path when names collide. Cheap O(n) and unused while collapsed. */
export function changeFileLabels(paths: string[]): string[] {
  const bases = paths.map(path => {
    const cut = path.lastIndexOf("/");
    return cut < 0 ? path : path.slice(cut + 1);
  });
  const groups = new Map<string, number[]>();
  for (let i = 0; i < bases.length; i++) {
    const base = bases[i]!;
    const list = groups.get(base);
    if (list) list.push(i);
    else groups.set(base, [i]);
  }
  const labels = bases.slice();
  for (const idxs of groups.values()) {
    if (idxs.length < 2) continue;
    let depth = 2;
    for (;;) {
      const parts = idxs.map(i => paths[i]!.split("/"));
      const next = parts.map(segments => segments.slice(Math.max(0, segments.length - depth)).join("/"));
      if (new Set(next).size === next.length || parts.every(segments => segments.length <= depth)) {
        idxs.forEach((i, k) => { labels[i] = next[k]!; });
        break;
      }
      depth++;
    }
  }
  return labels;
}

// Preview-only Markdown: use text nodes, never interpret raw HTML or URL schemes.
function PreviewMarkdown({ text, source, open }: { text: string; source: string; open?: UIActions["openLink"] }) {
  const inline = (value: string): ComponentChildren[] => value.split(/(\[\[[^\]\n]+\]\]|\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60)/g).map((part, i) => {
    if (part.startsWith("[[") && part.endsWith("]]")) {
      const [link = "", alias] = part.slice(2, -2).split("|", 2);
      return <button key={i} class="miao-inline-link" type="button" onClick={() => open?.(link, source)}>{alias ?? link}</button>;
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("\x60") && part.endsWith("\x60") && part.length >= 2) return <code key={i}>{part.slice(1, -1)}</code>;
    return part;
  });
  return <div class="miao-markdown">{text.split(/(^\x60{3}[^\n]*\n[\s\S]*?(?:^\x60{3}[^\n]*$|$(?![\s\S])))/m).map((part, idx) => {
    if (/^\x60{3}/.test(part)) return <pre key={idx}><code>{part.replace(/^\x60{3}[^\n]*\n/, "").replace(/^\x60{3}[^\n]*$/m, "")}</code></pre>;
    return part.trim().split(/\n\s*\n/).filter(Boolean).map((block, i) => {
      const key = idx + "-" + i, lines = block.split("\n");
      if (lines.every(line => /^[-*] /.test(line))) return <ul key={key}>{lines.map((line, j) => <li key={j}>{inline(line.slice(2))}</li>)}</ul>;
      if (lines.every(line => /^\d+\. /.test(line))) return <ol key={key}>{lines.map((line, j) => <li key={j}>{inline(line.replace(/^\d+\. /, ""))}</li>)}</ol>;
      if (/^#{1,6} /.test(block)) return <p key={key}><strong>{inline(block.replace(/^#{1,6} /, ""))}</strong></p>;
      return <p key={key}>{inline(block)}</p>;
    });
  })}</div>;
}
// Reconcile completed paragraphs independently. Leave large or fenced tails literal
// until Obsidian can render the complete Markdown once.
const LiveParagraph = memo(PreviewMarkdown);
const LiveText = memo(function LiveText({ text, source, actions }: { text: string; source: string; actions: UIActions }) {
  if (text.length > 16384 || text.includes("```")) return <div class="miao-prose">{text}</div>;
  return <>{text.split(/\n\n+/).map((part, i) => part &&
    <LiveParagraph key={i} text={part} source={source} open={actions.openLink} />)}</>;
});
const MarkdownBlock = memo(function MarkdownBlock({ text, actions, source, live = false }: { text: string; actions: UIActions; source: string; live?: boolean }) {
  const [preview, setPreview] = useState(live);
  const ref = useRef<HTMLDivElement>(null);
  const markdown = actions.markdown;
  useEffect(() => {
    const host = ref.current;
    if (!host || !markdown || live) return;
    const segment = host.ownerDocument.createElement("div");
    host.appendChild(segment);
    const dispose = markdown(text, segment, source, () => setPreview(false));
    return () => { dispose(); segment.remove(); };
  }, [markdown, text, source, live]);
  // Keep the live layout until the asynchronous Obsidian renderer is ready.
  return <>
    {(live || (preview && markdown)) && <LiveText text={text} source={source} actions={actions} />}
    {!live && (markdown ? <div hidden={preview} class="miao-markdown markdown-rendered" ref={ref} />
      : <PreviewMarkdown text={text} source={source} open={actions.openLink} />)}
  </>;
});
function shortDuration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds >= 3600) return Math.floor(seconds / 3600) + "h" + Math.floor((seconds % 3600) / 60) + "m";
  return seconds < 60 ? seconds + "秒" : Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}
export function Elapsed({ at, compact }: { at?: number; compact?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (at == null) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [at]);
  return <span class="miao-elapsed">{(compact ? shortDuration : elapsedText)(now - (at ?? now))}</span>;
}
export function commentWhen(at: number, now = Date.now()): string {
  const delta = Math.max(0, now - at);
  if (delta < 60_000) return "刚刚";
  if (delta < 3_600_000) return Math.floor(delta / 60_000) + " 分钟前";
  if (delta < 86_400_000) return Math.floor(delta / 3_600_000) + " 小时前";
  const date = new Date(at);
  return (date.getMonth() + 1) + "月" + date.getDate() + "日";
}

const MessageTime = memo(function MessageTime({ at }: { at: number }) {
  const date = new Date(at);
  return <time class="miao-comment-when" title={date.toLocaleString()}>
    {String(date.getHours()).padStart(2, "0")}:{String(date.getMinutes()).padStart(2, "0")}
  </time>;
});

export function CopyMessage({ text, actions }: { text: string; actions: UIActions }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!text) return null;
  const label = copied ? "已复制" : "复制原文";
  return <button type="button" class="miao-icon-button miao-copy-message" title={label} aria-label={label}
    onClick={async event => {
      try {
        const win = event.currentTarget.ownerDocument.defaultView!;
        await win.navigator.clipboard.writeText(text);
        clearTimeout(timer.current);
        setCopied(true);
        timer.current = setTimeout(() => setCopied(false), 1500);
      } catch (error) { actions.report(error); }
    }}><Icon name={copied ? "check" : "copy"} size={14} /></button>;
}
function ToolRow({ step, finished }: { step: ToolStep; finished: boolean }) {
  const [open, setOpen] = useState(false);
  const pending = step.output === undefined && !step.failed;
  const status = step.failed ? "失败" : pending ? finished ? "未完成" : "运行中" : "已完成";
  return <details class="miao-tool-step" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span class={"miao-step-status" + (step.failed ? " is-failed" : "")} title={status}>
        {pending && !finished ? <i class="miao-pulse" /> : <Icon name={step.failed || pending ? "close" : "check"} size={13} />}
      </span>
      <span class="miao-step-name">{step.name}</span>
      <span class="miao-step-input">{step.target || (step.input.length > 180 ? step.input.slice(0, 180) + "…" : step.input)}</span>
      {step.durationMs != null && <small>{(step.durationMs / 1000).toFixed(1)}s</small>}
      <Icon name="chevron" size={12} />
    </summary>
    {open && <div class="miao-step-detail">
      {step.input && <><small>输入</small><pre>{step.input}</pre></>}
      {step.output && <><small>输出</small><pre>{step.output}</pre></>}
    </div>}
  </details>;
}
const TraceGroup = memo(function TraceGroup({ segment, finished }: { segment: Extract<LiveChatSegment, { type: "tools" }>; finished: boolean }) {
  const [open, setOpen] = useState(false);
  const info = toolSummary(segment.steps, finished);
  const label = info.label;
  return <details class="miao-trace-summary" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary title={label} class={info.failed ? "is-failed" : ""}>
      {info.running ? <i class="miao-pulse" /> : <Icon name={info.icon} size={15} />}
      <span>{label}</span>
      <Icon name="chevron" size={12} />
    </summary>
    {open && <div class="miao-trace-body">
      <div class="miao-tool-track">{segment.steps.map(step => <ToolRow key={step.id} step={step} finished={finished} />)}</div>
    </div>}
  </details>;
});
function UserText({ text, actions }: { text: string; actions: UIActions }) {
  const jump = (el: HTMLElement, excerpt: string) => {
    if (!el.ownerDocument.getSelection()?.isCollapsed) return;
    if (!revealQuoteSource(el.ownerDocument, undefined, excerpt, el))
      actions.report(new Error("无法唯一确定原文，已保留引用内容。"));
  };
  const blocks = splitSent(text);
  if (!blocks.some(block => block.type === "quote")) return <div class="miao-prose">{text}</div>;
  return <div class="miao-prose">
    {blocks.map((block, i) => block.type === "quote"
      ? <blockquote class="miao-sent-quote" key={i} tabIndex={0} role="button" title="定位原文"
          onClick={e => jump(e.currentTarget, block.text)}
          onKeyDown={e => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); jump(e.currentTarget, block.text); }
          }}>{block.text}</blockquote>
      : block.text)}
  </div>;
}
// Manual disclosure changes the transcript height. Let layout settle before resuming auto-follow.
// A scroll event from our own write can arrive after Markdown grew but before
// ResizeObserver runs. Only a change of position should cancel following.
export function followBottom(el: HTMLElement, follow: { current: boolean }) {
  if (!follow.current) return;
  const bottom = el.scrollHeight - el.clientHeight;
  if (Math.abs(bottom - el.scrollTop) >= 1) {
    el.scrollTop = bottom;
    automaticScroll.set(el, el.scrollTop);
  }
}
const automaticScroll = new WeakMap<HTMLElement, number>();
export function trackScroll(el: HTMLElement, follow: { current: boolean }, threshold: number) {
  const target = automaticScroll.get(el);
  automaticScroll.delete(el);
  if (target !== undefined && Math.abs(el.scrollTop - target) < 1) return;
  follow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

export function preserveReadingPosition(event: MouseEvent, nearBottom: { current: boolean }, threshold: number) {
  const el = event.currentTarget as HTMLElement;
  if (!(event.target as Element).closest(".miao-work-toggle, .miao-trace-summary summary, .miao-change-toggle, .miao-edit-diff summary")) return;
  nearBottom.current = false;
  el.ownerDocument.defaultView?.requestAnimationFrame(() => {
    if (el.isConnected) nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
  });
}

export function processLength(segments: LiveChatSegment[]): number {
  // The final response is the prose after the last activity, never an earlier progress update.
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]?.type !== "text") return i + 1;
  }
  return 0;
}

export const WorkProcess = memo(function WorkProcess({ segments, count, finished, actions, source, children, showLiveText }: {
  showLiveText?: boolean; segments: LiveChatSegment[]; count: number; finished: boolean; actions: UIActions; source: string; children: ComponentChildren;
}) {
  const [expanded, setExpanded] = useState(false);
  return <div class="miao-work">
    <button type="button" class="miao-work-toggle" aria-expanded={expanded}
      title={expanded ? "收起工作过程" : "展开工作过程"} onClick={() => setExpanded(!expanded)}>
      {children}<Icon name="chevron" size={14} />
    </button>
    {expanded && <div class="miao-work-content">{segments.slice(0, count).map((segment, index) => {
      if (!finished && showLiveText && segment.type === "text") return null;
      if (segment.type === "tools") return <TraceGroup key={index} segment={segment} finished={finished} />;
      if (segment.type === "text") return <div key={index} class="miao-reply-segment">
        <MarkdownBlock text={segment.text} actions={actions} source={source} />
      </div>;
      return <div key={index} class="miao-trace-body miao-tool-track miao-prose">{segment.text}</div>;
    })}</div>}
  </div>;
});

function ChangeUndo({ reversible, undo, undoDisabled, multi }: {
  multi?: boolean;
  reversible: FileUndo[]; undo?: () => void; undoDisabled?: boolean;
}) {
  if (!reversible.length) return null;
  const pending = reversible.filter(item => !item.reverted);
  if (!pending.length) return <small>已撤销 {reversible.length} 个文件</small>;
  const partial = pending.length < reversible.length;
  const label = partial ? `已撤销 ${reversible.length - pending.length}/${reversible.length} · 重试`
    : multi ? `撤销 ${pending.length} 个文件` : "撤销";
  return <button class="miao-text-button miao-change-undo" type="button"
    title={["仅撤销以下可核验的文件", ...pending.map(item => item.path)].join("\n")}
    disabled={undoDisabled || !undo} onClick={undo}>{label}</button>;
}

function ChangeFileButton({ file, label, edit, openFile }: {
  file: FileChange; label: string; edit?: FileUndo; openFile?: OpenFile;
}) {
  const [index, setIndex] = useState(-1);
  const count = useMemo(() => edit && !edit.reverted && file.kind !== "delete" && openFile
    ? editLocations(edit.before, edit.after).length : 0, [edit, edit?.reverted, file.kind, !!openFile]);
  const next = (index + 1) % (count || 1);
  return <div class="miao-change-row">
    <button class="miao-change-file" type="button"
      title={file.oldPath ? file.oldPath + " → " + file.path : file.path}
      disabled={file.kind === "delete" || (edit?.before === null && !!edit.reverted) || !openFile}
      onClick={() => openFile?.(file.path)}>
      <Icon name="file" size={13} /><span>{label}</span>
      {(edit?.reverted || file.kind !== "modify") && <small>{edit?.reverted ? "已撤销" : CHANGE_KIND[file.kind]}</small>}
    </button>
    {edit && count > 0 && <button type="button" class="miao-text-button miao-change-jump"
      title={`${file.path} · 查看第 ${next + 1}/${count} 处修改`}
      onClick={() => { setIndex(next); openFile?.(file.path, edit, next); }}>
      {index < 0 ? `查看 ${count} 处` : `${index + 1}/${count} 处`}
    </button>}
  </div>;
}

const ChangeList = memo(function ChangeList({ changes, reversible, openFile, undo, undoDisabled }: {
  changes: FileChange[]; reversible: FileUndo[]; openFile?: OpenFile; undo?: () => void; undoDisabled?: boolean;
}) {
  // Per-message expand state: survives streaming / parent redraws without remounting this node.
  const [open, setOpen] = useState(false);
  const multi = changes.length > 1;
  const showFiles = !multi || open;
  // Skip label work and file row DOM while a multi-file list stays collapsed.
  const labels = showFiles ? changeFileLabels(changes.map(file => file.path)) : undefined;
  const edits = showFiles && reversible.length ? new Map(reversible.map(item => [item.path, item])) : undefined;
  if (!multi) {
    const file = changes[0]!;
    return <div class="miao-change-list">
      <div class="miao-change-single">
        <ChangeFileButton file={file} label={labels![0]!} edit={edits?.get(file.path)} openFile={openFile} />
        <ChangeUndo reversible={reversible} undo={undo} undoDisabled={undoDisabled} />
      </div>
    </div>;
  }
  return <div class="miao-change-list">
    <div class="miao-change-head">
      <button type="button" class="miao-change-toggle" aria-expanded={open}
        title={open ? "收起文件列表" : "展开文件列表"} onClick={() => setOpen(value => !value)}>
        <Icon name="chevron" size={12} /><span>{changes.length} 个文件有改动</span>
      </button>
      <ChangeUndo multi reversible={reversible} undo={undo} undoDisabled={undoDisabled} />
    </div>
    {showFiles && changes.map((file, index) =>
      <ChangeFileButton key={file.path} file={file} label={labels![index]!} edit={edits?.get(file.path)} openFile={openFile} />)}
  </div>;
});

export function answerText(message: Message): string {
  const segments = message.segments;
  if (message.role !== "assistant" || !segments?.length) return message.text;
  return segments.slice(processLength(segments)).map(s => s.type === "text" ? s.text : "").join("");
}

export function ReplyBody({ chatRow, chatActions, message, source, actions, streaming = false, openFile, undo, undoDisabled, header, tools }: {
  chatRow?: boolean; chatActions?: { quote: (text: string) => void; retry: () => void };
  header?: boolean; tools?: ComponentChildren;
  message: Message; source: string; actions: UIActions; streaming?: boolean; openFile?: OpenFile; undo?: () => void; undoDisabled?: boolean;
}) {
  const segments = message.segments ?? [];
  const reversible = message.fileUndo?.filter(verifiedEdit) ?? [];
  // A missing status also occurs on legacy transcripts. Only the active tail is mutable.
  const live = streaming && message.role === "assistant" && !message.status;
  const body = (text: string) => {
    if (message.role === "user") return <UserText text={text} actions={actions} />;
    if (live && !chatRow) return <div class="miao-prose">{text}</div>;
    return <MarkdownBlock live={live} text={text} source={message.sourcePath ?? source} actions={actions} />;
  };
  const count = message.role === "assistant" ? processLength(segments) : 0;
  const answer = !chatRow ? message.text : live ? "" : answerText(message);
  const latest = segments.at(-1);
  const step = latest?.type === "tools" ? latest.steps.at(-1) : undefined;
  const progress = step && step.output === undefined && !step.failed
    ? step.name + (step.target ? " · " + step.target.split("/").pop() : "")
    : latest?.type === "thinking" ? "思考中" : latest?.type === "text" ? "生成中" : "处理中";
  const calls = chatRow && !live ? segments.reduce((n, segment) => n + (segment.type === "tools" ? segment.steps.length : 0), 0) : 0;
  const status = live ? <><i class="miao-pulse" />{message[waitingForResponse] ? "仍在等待响应" : message.retrying ? "重试中" : segments.length || message.text ? !chatRow ? "处理中" : <span class="miao-progress-name" title={progress}>{progress}</span> : "等待"}<Elapsed at={message.at} compact={header} /></> :
    message.status === "stopped" ? "已停止" : message.status === "error" ? "运行失败" :
    message.durationMs != null ? (header && message.durationMs >= 3600000 ? shortDuration(message.durationMs)
      : "用时 " + (header ? shortDuration : elapsedText)(message.durationMs)) : count ? "工作过程" : null;
  const activity = count ? <WorkProcess showLiveText={chatRow} segments={segments} count={count} actions={actions} source={message.sourcePath ?? source}
      finished={!live}>{status}{calls > 0 && <span class="miao-progress-name"> · {calls} 次工具调用</span>}</WorkProcess> :
      message.role === "assistant" && status && <div class="miao-run-status" title={!live ? "本次未记录可展开的工作过程" : undefined}>{status}</div>;
  return <>
    {header ? <div class="miao-message-label" data-status={live ? "running" : message.status}>
      <strong>{message.role === "user" ? "你" : <><AgentIcon agent={message.agent ?? "pi"} size={16} />{AGENT_LABELS[message.agent ?? "pi"]}</>}</strong>
      <MessageTime at={message.at} />
      {message.editedAt != null && <time class="miao-comment-edited" title={new Date(message.editedAt).toLocaleString()}>已编辑</time>}
      {activity}
      <span class="miao-message-actions">{!chatActions && <CopyMessage text={answer} actions={actions} />}{tools}</span>
    </div> : activity}
    {segments.length ? segments.slice(live && chatRow ? 0 : count).map((segment, index) => segment.type === "text" &&
      <div class="miao-reply-segment" key={index + (live && chatRow ? 0 : count)}>{body(segment.text)}</div>
    ) : message.text ? body(message.text) : null}
    {!!message.attachments?.length && <div class="miao-files">{message.attachments.map(file => <span key={file.path}><Icon name="clip" size={13} />{file.name}</span>)}</div>}
    {chatActions && <div class="miao-answer-tools">
      {answer && <><CopyMessage text={answer} actions={actions} />
        <button type="button" class="miao-icon-button" title="引用回答" aria-label="引用回答" onClick={() => chatActions.quote(answer)}><Icon name="quote" size={14} /></button></>}
      {(message.status === "error" || message.status === "stopped") &&
        <button type="button" class="miao-text-button" onClick={chatActions.retry}>重新编辑问题</button>}
    </div>}
    {message.error && <div class="miao-error" role="status">{message.error}</div>}
    {!!message.changes?.length && <ChangeList changes={message.changes} reversible={reversible}
      openFile={openFile} undo={undo} undoDisabled={undoDisabled} />}
  </>;
}
