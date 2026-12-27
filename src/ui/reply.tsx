import { tr } from "../i18n";
import { Attachments } from "./attachments";
import { memo } from "preact/compat";
import { activeSubagentCount, displayCommand, elapsedText, liveActivityInfo, stepLabel, stepSummaryText, toolAction, toolIcon, toolSummary } from "./toolSummary";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { agentStatus, waitingForResponse } from "../core/types";
import type { FileChange, FileUndo, LiveChatSegment, Message, ToolStep } from "../core/types";
import { AGENT_LABELS } from "../runtime/runtimeSelection";
import { AgentIcon } from "./agentIcon";
import { Icon, type UIActions } from "./shared";
import { splitSent } from "./quoteDraft";
import { verifiedEdit } from "../core/vaultUndo";
import { editLocations } from "../core/editLocations";

export type OpenFile = (path: string, edit?: FileUndo, index?: number) => void;

const CHANGE_KIND = {
  create: () => tr("新增", "Created"),
  modify: () => tr("修改", "Modified"),
  rename: () => tr("重命名", "Renamed"),
  delete: () => tr("删除", "Deleted")
};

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

function splitLiveFence(text: string): { head: string; tail?: string } {
  let start = -1;
  for (let i = text.indexOf("```"); i !== -1; i = text.indexOf("```", i + 3)) {
    start = start < 0 ? i : -1;
  }
  if (start < 0) return { head: text };
  return { head: text.slice(0, start), tail: text.slice(start) };
}

// Preview-only Markdown: use text nodes, never interpret raw HTML or URL schemes.
export function PreviewMarkdown({ text, source, open }: { text: string; source: string; open?: UIActions["openLink"] }) {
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
const LiveParagraph = memo(PreviewMarkdown);
const LiveText = memo(function LiveText({ text, source, actions }: { text: string; source: string; actions: UIActions }) {
  if (text.length > 16384) return <div class="miao-prose">{text}</div>;
  const { head, tail } = splitLiveFence(text);
  return <>
    {head.split(/\n\n+/).map((part, i) => part &&
      <LiveParagraph key={i} text={part} source={source} open={actions.openLink} />)}
    {tail && <pre class="miao-prose">{tail.replace(/^```[^\n]*\n?/, "")}</pre>}
  </>;
});
export const MarkdownBlock = memo(function MarkdownBlock({ text, actions, source, live = false, lazy = false }: { text: string; actions: UIActions; source: string; live?: boolean; lazy?: boolean }) {
  const [preview, setPreview] = useState(live || (lazy && !!actions.markdown));
  const ref = useRef<HTMLDivElement>(null);
  const markdown = actions.markdown;
  useEffect(() => {
    const host = ref.current;
    if (!host || !markdown || live) return;
    const segment = host.ownerDocument.createElement("div");
    const root = host.closest<HTMLElement>(".miao-chat-log");
    let dispose: (() => void) | undefined;
    let observer: IntersectionObserver | undefined;
    let cancelled = false;
    const render = () => {
      if (cancelled || segment.parentNode) return;
      observer?.disconnect();
      host.appendChild(segment);
      segment.hidden = !!observer;
      dispose = markdown(text, segment, source, () => {
        if (!cancelled) { segment.hidden = false; setPreview(false); }
      });
    };
    if (root && root.clientHeight > 0 && typeof IntersectionObserver !== "undefined") {
      setPreview(true);
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) render();
      }, { root, rootMargin: "450px 0px" });
      // The Markdown host is hidden until ready. Observe the visible preview's container.
      observer.observe(host.parentElement!);
    } else {
      if (lazy) setPreview(false);
      render();
    }
    return () => { cancelled = true; observer?.disconnect(); dispose?.(); segment.remove(); };
  }, [markdown, text, source, live, lazy]);
  return <>
    {(live || (preview && markdown)) && <LiveText text={text} source={source} actions={actions} />}
    {!live && (markdown ? <div class="miao-markdown markdown-rendered" ref={ref} hidden={preview} />
      : <PreviewMarkdown text={text} source={source} open={actions.openLink} />)}
  </>;
});
export function Elapsed({ at, compact }: { at?: number; compact?: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (at == null) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [at]);
  return <span class="miao-elapsed">{elapsedText(now - (at ?? now))}</span>;
}
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
function shortDate(date: Date) {
  return tr(`${date.getMonth() + 1}月${date.getDate()}日`, monthDay.format(date));
}

export function commentWhen(at: number, now = Date.now()): string {
  if (!Number.isFinite(at)) return "";
  const delta = Math.max(0, now - at);
  if (delta < 60_000) return tr("刚刚", "Just now");
  if (delta < 3_600_000) return Math.floor(delta / 60_000) + tr(" 分钟前", " min ago");
  if (delta < 86_400_000) return Math.floor(delta / 3_600_000) + tr(" 小时前", " hr ago");
  const date = new Date(at);
  return shortDate(date);
}

export function sameLocalDay(a: number, b: number): boolean {
  const x = new Date(a), y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

export function dayLabel(at: number, now = Date.now()): string {
  const date = new Date(at), today = new Date(now);
  const start = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const delta = start(today) - start(date);
  if (delta === 0) return tr("今天", "Today");
  if (delta === 86_400_000) return tr("昨天", "Yesterday");
  return shortDate(date);
}

const MessageTime = memo(function MessageTime({ at }: { at: number }) {
  if (!Number.isFinite(at)) return null;
  const date = new Date(at);
  return <time class="miao-comment-when" aria-label={date.toLocaleString(tr("zh-CN", "en-US"))}>
    {String(date.getHours()).padStart(2, "0")}:{String(date.getMinutes()).padStart(2, "0")}
  </time>;
});

export function CopyMessage({ text, actions }: { text: string; actions: UIActions }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!text) return null;
  const label = copied ? tr("已复制", "Copied") : tr("复制原文", "Copy original");
  return <button type="button" class="miao-icon-button miao-copy-message" aria-label={label}
    onClick={event => {
      const win = event.currentTarget.ownerDocument.defaultView!;
      void (async () => {
        try {
          await win.navigator.clipboard.writeText(text);
          clearTimeout(timer.current);
          setCopied(true);
          timer.current = setTimeout(() => setCopied(false), 1500);
        } catch (error) { actions.report(error); }
      })();
    }}><Icon name={copied ? "check" : "copy"} size={14} /></button>;
}
function ShellCommandBlock({ step, actions }: { step: ToolStep; actions: UIActions }) {
  const [expanded, setExpanded] = useState(false);
  const cmd = displayCommand(step.input);
  if (!cmd && !step.output) return null;
  const long = cmd.length > 260 || cmd.split("\n").length > 4;
  return <div class="miao-shell-block">
    {cmd && <div class="miao-shell-cmd">
      <span class="miao-shell-prompt">$</span>
      <div class="miao-shell-main">
        <pre class={"miao-shell-code" + (long && !expanded ? " is-clamped" : "")}>{cmd}</pre>
        {long && <button type="button" class="miao-shell-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? tr("收起", "Show less") : tr("展开更多", "Show more")}
        </button>}
      </div>
      <CopyMessage actions={actions} text={step.output ? cmd + "\n" + step.output : cmd} />
    </div>}
    {step.output && <pre class="miao-shell-out">{step.output}</pre>}
  </div>;
}

function formatted(value: string) {
  if (!/^[{\[]/.test(value.trimStart())) return value;
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}

function ToolDetail({ step, actions }: { step: ToolStep; actions: UIActions }) {
  const kind = toolAction(step.name, step.server);
  if (kind === "command") return <ShellCommandBlock step={step} actions={actions} />;
  const input = kind === "subagent" && !step.output ? stepSummaryText(step)
    : step.input.trim() === "{}" ? "" : formatted(step.input);
  if (!input && !step.output) return null;
  return <div class="miao-step-detail">
    {input && <><small>{tr("输入", "Input")}</small><pre>{input}</pre></>}
    {step.output && <><small>{tr("输出", "Output")}</small><pre>{formatted(step.output)}</pre></>}
  </div>;
}

function ToolRow({ step, finished, actions }: { step: ToolStep; finished: boolean; actions: UIActions }) {
  const [open, setOpen] = useState(false);
  const kind = toolAction(step.name, step.server);
  const hideCommandPreview = open && kind === "command" && !!displayCommand(step.input);
  const pending = step.output === undefined && !step.failed;
  const status = step.failed ? tr("失败", "Failed") : pending ? finished ? tr("未完成", "Incomplete") : tr("运行中", "Running") : tr("已完成", "Completed");
  return <details class="miao-tool-step" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span class={"miao-step-status" + (step.failed ? " is-failed" : "")} aria-label={status}>
        {pending && !finished ? <i class="miao-pulse" /> : <Icon name={toolIcon(step.name, step.server)} size={13} />}
      </span>
      <span class="miao-step-name">{stepLabel(step)}</span>
      {hideCommandPreview ? <span class="miao-step-input" aria-hidden="true" />
        : <span class="miao-step-input">{stepSummaryText(step)}</span>}
      {step.failed && <span class="miao-step-fail-mark"><Icon name="close" size={11} /></span>}
      {step.durationMs != null && <small>{elapsedText(step.durationMs)}</small>}
      <Icon name="chevron" size={12} />
    </summary>
    {open && <ToolDetail step={step} actions={actions} />}
  </details>;
}
const TraceGroup = memo(function TraceGroup({ segment, finished, actions }: {
  segment: Extract<LiveChatSegment, { type: "tools" }>; finished: boolean; actions: UIActions;
}) {
  const [open, setOpen] = useState(false);
  const info = toolSummary(segment.steps, finished);
  return <details class="miao-trace-summary" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary aria-label={info.ariaLabel}>
      {info.running ? <i class="miao-pulse" /> : <Icon name={info.icon} size={14} />}
      <span>{info.label}</span>
      <Icon name="chevron" size={12} />
    </summary>
    {open && <div class="miao-trace-body">
      <div class="miao-tool-track">{segment.steps.map(step => <ToolRow key={step.id} step={step} finished={finished} actions={actions} />)}</div>
    </div>}
  </details>;
});

function UserText({ text, foldable }: { text: string; foldable: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const likelyTall = foldable && (text.length > 500 || text.split("\n").length > 10);
  const [tall, setTall] = useState(likelyTall);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!foldable || !el) return;
    const measure = () => {
      // Hidden views and layout-free test hosts have no measurement yet.
      const height = el.scrollHeight;
      setTall(height ? height > 220 : likelyTall);
    };
    measure();
    const Observer = el.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    const observer = new Observer(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, foldable, likelyTall]);
  const blocks = splitSent(text);
  const prose = <div class="miao-prose" ref={ref}>
    {blocks.some(block => block.type === "quote") ? blocks.map((block, i) => {
      if (block.type !== "quote") return block.text;
      // Hand-typed Markdown quotes are ordinary prose. Only sourced chips jump.
      return <blockquote class="miao-sent-quote is-typed" key={i}>{block.text}</blockquote>;
    }) : text}
  </div>;
  if (!foldable) return prose;
  return <>
    <div class={"miao-user-body" + (tall && !expanded ? " is-folded" : "")}>{prose}</div>
    {tall && <button type="button" class="miao-user-fold-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? tr("收起", "Show less") : tr("展开全部", "Show more")}
    </button>}
  </>;
}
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
  if (!(event.target as Element).closest(".miao-work-toggle, .miao-trace-summary summary, .miao-change-toggle, .miao-live-activity, .miao-user-fold-toggle, .miao-shell-more")) return;
  nearBottom.current = false;
  el.ownerDocument.defaultView?.requestAnimationFrame(() => {
    if (el.isConnected) nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
  });
}

export function lastActivity(segments: LiveChatSegment[]): number {
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]?.type !== "text") return i;
  }
  return -1;
}

function hasText(segment: LiveChatSegment): segment is { type: "text"; text: string } {
  return segment.type === "text" && !!segment.text.trim();
}

export function processLength(segments: LiveChatSegment[]): number {
  const last = lastActivity(segments);
  if (last < 0) return 0;
  if (segments.slice(last + 1).some(hasText)) return last + 1;
  let textAt = -1;
  for (let i = last - 1; i >= 0; i--) {
    if (hasText(segments[i]!)) { textAt = i; break; }
  }
  if (textAt < 0) return last + 1;
  for (let i = textAt; i >= 0; i--) {
    if (segments[i]?.type !== "text") return i + 1;
  }
  return 0;
}

export function workLength(segments: LiveChatSegment[]): number {
  const last = lastActivity(segments);
  return last < 0 ? 0 : last + 1;
}

function turnLabel(message: Message, live: boolean, activeSubagents: number) {
  if (live) return <>
    {Number.isFinite(message.at) ? <>{tr("处理中 ", "Working for ")}<Elapsed at={message.at} /></> : tr("处理中…", "Working…")}
    {activeSubagents > 0 && " · " + tr(`${activeSubagents} 个子任务`, activeSubagents === 1 ? "1 active agent" : `${activeSubagents} active agents`)}
  </>;
  const duration = message.durationMs != null ? elapsedText(message.durationMs) : "";
  if (message.status === "stopped") return duration ? tr(`已停下 · ${duration}`, `Stopped after ${duration}`) : tr("已停下", "Stopped");
  if (message.status === "error") return duration ? tr(`未能完成 · ${duration}`, `Couldn’t finish · ${duration}`) : tr("未能完成", "Couldn’t finish");
  return duration ? tr(`用时 ${duration}`, `Worked for ${duration}`) : tr("思考与步骤", "Worked");
}

export function WorkProcess({ message, count, hideFrom, live, actions, source, showTime, hasBody }: {
  message: Message; count: number; hideFrom: number; live: boolean; actions: UIActions; source: string;
  showTime?: boolean; hasBody: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const segments = message.segments ?? [];
  const liveInfo = live && !expanded && liveActivityInfo(segments, message.text, message[agentStatus], message[waitingForResponse], message.retrying);
  const toggle = useRef<HTMLButtonElement>(null);
  const activeSubagents = live ? activeSubagentCount(segments) : 0;
  const label = <span class="miao-progress-name">{turnLabel(message, live, activeSubagents)}</span>;
  const activity = liveInfo && <>
    <Icon name={liveInfo.icon} size={14} />
    <span class={"miao-live-activity-text miao-shimmer" + (liveInfo.isThought ? " is-thought" : "")}>{liveInfo.label}</span>
  </>;
  return <div class="miao-turn-fold" data-status={live ? "running" : message.status} data-has-body={hasBody ? "true" : "false"}>
    <div class="miao-turn-fold-head">
      {count > 0 ? <button ref={toggle} type="button" class="miao-work-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {label}<Icon name="chevron" size={13} />
      </button> : <div class="miao-run-status">{label}</div>}
      {showTime && Number.isFinite(message.at) && <MessageTime at={message.at} />}
    </div>
    {activity && (count > 0
      ? <button type="button" class="miao-live-activity is-clickable" onClick={() => {
        setExpanded(true);
        toggle.current?.focus({ preventScroll: true });
      }}>{activity}</button>
      : <div class="miao-live-activity">{activity}</div>)}
    {expanded && count > 0 && <div class="miao-work-content">
      {segments.slice(0, count).map((segment, index) => {
        if (segment.type === "tools") return <TraceGroup key={index} segment={segment} finished={!live} actions={actions} />;
        if (segment.type === "text" && (index >= hideFrom || !hasText(segment))) return null;
        const content = <LiveParagraph text={segment.text} source={source} open={actions.openLink} />;
        if (segment.type === "text") return <div key={index} class="miao-work-note">{content}</div>;
        return <div key={index} class="miao-thought">
          <div class="miao-thought-title"><Icon name="brain" size={13} />{tr("思路", "Thought")}</div>
          {content}
        </div>;
      })}
    </div>}
  </div>;
}

function ChangeUndo({ reversible, undo, undoDisabled, multi }: {
  multi?: boolean;
  reversible: FileUndo[]; undo?: () => void; undoDisabled?: boolean;
}) {
  if (!reversible.length) return null;
  const pending = reversible.filter(item => !item.reverted);
  if (!pending.length) return <small>{tr(`已撤销 ${reversible.length} 个文件`, reversible.length === 1 ? "Undid changes to 1 file" : `Undid changes to ${reversible.length} files`)}</small>;
  const partial = pending.length < reversible.length;
  const label = partial ? tr(`已撤销 ${reversible.length - pending.length}/${reversible.length} · 重试`, `Undone ${reversible.length - pending.length}/${reversible.length} · Retry`)
    : multi ? tr(`撤销 ${pending.length} 个文件`, pending.length === 1 ? "Undo 1 file" : `Undo ${pending.length} files`) : tr("撤销", "Undo");
  const reason = undoDisabled ? tr("正在回复或撤销，稍后再试", "Wait for the reply or undo to finish, then try again.") : [tr("撤销对以下笔记的修改", "Undo changes to these notes"), ...pending.map(item => item.path)].join("\n");
  return <button class="miao-text-button miao-change-undo" type="button"
    aria-label={reason}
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
      aria-label={file.oldPath ? file.oldPath + " → " + file.path : file.path}
      disabled={file.kind === "delete" || (edit?.before === null && !!edit.reverted) || !openFile}
      onClick={() => openFile?.(file.path)}>
      <Icon name="file" size={13} /><span>{label}</span>
      {(edit?.reverted || file.kind !== "modify") && <small>{edit?.reverted ? tr("已撤销", "Undone") : CHANGE_KIND[file.kind]()}</small>}
    </button>
    {edit && count > 0 && <button type="button" class="miao-text-button miao-change-jump"
      aria-label={tr(`${file.path} · 查看第 ${next + 1}/${count} 处修改`, `${file.path} · View change ${next + 1}/${count}`)}
      onClick={() => { setIndex(next); openFile?.(file.path, edit, next); }}>
      {index < 0 ? tr(`查看 ${count} 处`, count === 1 ? "View change" : `View ${count} changes`) : tr(`${index + 1}/${count} 处`, `${index + 1}/${count}`)}
    </button>}
  </div>;
}

const ChangeList = memo(function ChangeList({ changes, reversible, openFile, undo, undoDisabled }: {
  changes: FileChange[]; reversible: FileUndo[]; openFile?: OpenFile; undo?: () => void; undoDisabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const multi = changes.length > 1;
  const showFiles = !multi || open;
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
        aria-label={open ? tr("收起文件列表", "Collapse file list") : tr("展开文件列表", "Expand file list")} onClick={() => setOpen(value => !value)}>
        <Icon name="chevron" size={12} /><span>{tr(`${changes.length} 个文件有改动`, `${changes.length} files changed`)}</span>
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
  const start = processLength(segments);
  const last = lastActivity(segments);
  const visible = last >= 0 && !segments.slice(last + 1).some(hasText)
    ? segments.slice(start, last)
    : segments.slice(start);
  const text = visible.map(s => hasText(s) ? s.text : "").join("");
  return text || (message.text.trim() ? message.text : "");
}

export function ReplyBody({ chatRow, chatActions, isLatest, compact, message, source, actions, streaming = false, openFile, undo, undoDisabled, header, tools }: {
  chatRow?: boolean; chatActions?: { quote: (text: string) => void; retry: () => void; resend?: () => void };
  header?: boolean; tools?: ComponentChildren; isLatest?: boolean; compact?: boolean;
  message: Message; source: string; actions: UIActions; streaming?: boolean; openFile?: OpenFile; undo?: () => void; undoDisabled?: boolean;
}) {
  const segments = message.segments ?? [];
  const reversible = message.fileUndo?.filter(verifiedEdit) ?? [];
  const live = streaming && message.role === "assistant" && !message.status;
  const body = (text: string) => {
    if (message.role === "user") return <UserText text={text} foldable={!!chatRow} />;
    if (live && !chatRow) return <div class="miao-prose">{text}</div>;
    return <MarkdownBlock live={live} lazy={!!chatRow && !live && typeof IntersectionObserver !== "undefined"} text={text} source={message.sourcePath ?? source} actions={actions} />;
  };
  const count = message.role === "assistant" ? processLength(segments) : 0;
  const work = message.role === "assistant" ? workLength(segments) : 0;
  const last = lastActivity(segments);
  const hasPostText = last >= 0 && segments.slice(last + 1).some(hasText);
  const visible = last >= 0 && !hasPostText ? segments.slice(count, last) : segments.slice(count);
  const answer = !chatRow ? message.text : live ? "" : answerText(message);
  const interrupted = message.status === "stopped" || message.status === "error";
  const fold = message.role === "assistant" && (work > 0 || live || interrupted);
  const hasBody = !!(message.attachments?.length || message.error || message.notice || message.changes?.length || message.editRecord ||
    (segments.length ? visible.some(hasText) : message.text.trim()));
  return <>
    {header && <div class="miao-message-label">
      <strong>{message.role === "user" ? tr("你", "You") : <><AgentIcon agent={message.agent ?? "pi"} size={16} />{AGENT_LABELS[message.agent ?? "pi"]}</>}</strong>
      {(!fold || compact || !chatRow) && <MessageTime at={message.at} />}
      {message.background && <span class="miao-follow-badge">{tr("主动跟进", "Follow-up")}</span>}
      {message.editedAt != null && <time class="miao-comment-edited" aria-label={new Date(message.editedAt).toLocaleString(tr("zh-CN", "en-US"))}>{tr("已编辑", "Edited")}</time>}
      <span class="miao-message-actions">{!chatActions && <CopyMessage text={answer} actions={actions} />}{tools}</span>
    </div>}
    {fold && <WorkProcess message={message} count={work} hideFrom={count} live={live} actions={actions}
      source={message.sourcePath ?? source} showTime={chatRow && header && !compact} hasBody={hasBody} />}
    {segments.length ? visible.map((segment, index) => hasText(segment) &&
      <div class="miao-reply-segment" key={index + count}>{body(segment.text)}</div>
    ) : message.text ? body(message.text) : null}
    {!!message.attachments?.length && <Attachments files={message.attachments} preview={actions.preview} />}
    {(message.error || message.notice) && <div class="miao-error" role="status">{message.error || message.notice}</div>}
    {message.notice && message.error && <div class="miao-notice" role="status">{message.notice}</div>}
    {chatActions && <div class={"miao-answer-tools" + (isLatest || interrupted ? " is-always" : "")}>
      {answer && <><CopyMessage text={answer} actions={actions} />
        <button type="button" class="miao-icon-button" aria-label={tr("引用回答", "Quote reply")} onClick={() => chatActions.quote(answer)}><Icon name="quote" size={14} /></button></>}
      {interrupted && <>
        {chatActions.resend && <button type="button" class="miao-text-button" aria-label={tr("重试", "Retry")} onClick={chatActions.resend}>{tr("重试", "Retry")}</button>}
        <button type="button" class="miao-text-button" aria-label={tr("编辑后重发", "Edit and resend")} onClick={chatActions.retry}>{tr("编辑后重发", "Edit and resend")}</button>
      </>}
    </div>}
    {!!message.changes?.length && <ChangeList changes={message.changes} reversible={reversible}
      openFile={openFile} undo={undo} undoDisabled={undoDisabled} />}
  </>;
}
