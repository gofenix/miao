import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { Message, ToolStep } from "../core/types";
import { Icon, type UIActions } from "./shared";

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
function MarkdownBlock({ text, actions, source }: { text: string; actions: UIActions; source: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const markdown = actions.markdown;
  useEffect(() => {
    const host = ref.current;
    if (!host || !markdown) return;
    const segment = host.ownerDocument.createElement("div");
    host.appendChild(segment);
    const dispose = markdown(text, segment, source);
    return () => { dispose(); segment.remove(); };
  }, [markdown, text, source]);
  return markdown ? <div class="miao-markdown markdown-rendered" ref={ref} /> : <PreviewMarkdown text={text} source={source} open={actions.openLink} />;
}
const verbs: Record<string, string> = { read: "阅读", edit: "编辑", write: "写入", grep: "搜索", find: "查找", bash: "运行", ls: "查看目录" };
function toolName(step: ToolStep): string {
  const file = step.target ?? (/^[^\n{}]{1,100}\.md$/i.test(step.input) ? step.input : undefined);
  return [verbs[step.name] ?? step.name, file?.split(/[/\\]/).at(-1)].filter(Boolean).join(" ");
}
export function Elapsed({ at }: { at?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (at == null) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [at]);
  return <span class="miao-elapsed">{Math.max(0, Math.floor((now - (at ?? now)) / 1000))}s</span>;
}
function ToolTrack({ steps }: { steps: ToolStep[] }) {
  return <div class="miao-tool-track">{steps.map((step, i) => <div class="miao-tool-step" key={step.id + i}>
    <span>{toolName(step)}</span><small>{step.failed ? "失败" : step.output !== undefined ? step.durationMs != null ? (step.durationMs / 1000).toFixed(1) + "s" : "完成" : "运行中"}</small>
    {step.input && <pre>{step.input}</pre>}{step.output && <pre>{step.output}</pre>}
  </div>)}</div>;
}
export function ReplyBody({ message, source, actions, openFile, undo, undoDisabled, compactTrace = false }: {
  message: Message; source: string; actions: UIActions; openFile?: (path: string) => void; undo?: () => void; undoDisabled?: boolean; compactTrace?: boolean;
}) {
  const segments = message.segments ?? [];
  const tools = segments.reduce((n, segment) => n + (segment.type === "tools" ? segment.steps.length : 0), 0);
  const trace = compactTrace ? segments.filter(segment => segment.type !== "text") : [];
  const hasTrace = !!trace.length;
  const reversible = message.fileUndo ?? [];
  const body = (text: string) => message.role === "assistant"
    ? <MarkdownBlock text={text} source={message.sourcePath ?? source} actions={actions} />
    : <div class="miao-prose">{text}</div>;
  return <>
    {hasTrace && <details class="miao-trace-summary">
      <summary>{!message.status ? <><i class="miao-pulse" /> 正在思考…{tools > 0 && ` · ${tools} 步`} <Elapsed at={message.at} /></> : <>
        {message.status === "stopped" ? "已停止" : message.status === "error" ? "运行失败" :
          message.durationMs == null ? tools > 0 ? "已完成" : "思考过程" : `已思考 ${Math.floor(message.durationMs / 1000)}s`}
        {tools > 0 && ` · 执行 ${tools} 步`}
      </>}</summary>
      {trace.map((segment, index) => segment.type === "tools" ? <ToolTrack steps={segment.steps} key={index} /> :
        <div key={index} class="miao-tool-track miao-prose">{segment.text}</div>)}
    </details>}
    {segments.length ? segments.map((segment, index) => {
      if (compactTrace && segment.type !== "text") return null;
      if (segment.type === "tools") return <details class="miao-tools" key={index}>
        <summary>执行 {segment.steps.length} 步{segment.steps[0] && " · " + toolName(segment.steps[0])}</summary>
        <ToolTrack steps={segment.steps} />
      </details>;
      if (segment.type === "thinking") return <details key={index} class="miao-thinking"><summary>思考过程</summary><div class="miao-tool-track miao-prose">{segment.text}</div></details>;
      return <div class="miao-reply-segment" key={index}>{body(segment.text)}</div>;
    }) : message.text ? body(message.text) : null}
    {!!message.attachments?.length && <div class="miao-files">{message.attachments.map(file => <span key={file.path}><Icon name="clip" size={13} />{file.name}</span>)}</div>}
    {!hasTrace && message.role === "assistant" && !message.status && <div class="miao-run-status" role="status"><i class="miao-pulse" /> 正在思考… <Elapsed at={message.at} /></div>}
    {!hasTrace && message.status === "done" && message.durationMs != null && <div class="miao-run-status">已思考 {Math.floor(message.durationMs / 1000)}s{tools ? " · " + tools + " 步" : ""}</div>}
    {!hasTrace && message.status === "stopped" && <div class="miao-run-status">已停止</div>}
    {message.error && <div class="miao-error" role="status">{message.error}</div>}
    {!!message.changes?.length && <div class="miao-change-list">
      <div class="miao-change-head"><strong>运行期间的文件变更 · {message.changes.length}</strong>
        {!!reversible.length && (reversible.every(item => item.reverted) ? <small>已撤销可回退的变更</small> :
          <button class="miao-text-button" type="button" title="仅撤销已核验的 Pi 文件写入" disabled={undoDisabled || !undo} onClick={undo}>撤销</button>)}
      </div>
      {message.changes.map(file => {
        const edit = reversible.find(item => item.path === file.path);
        return <button class="miao-change-file" key={file.path} type="button" title={file.oldPath ? file.oldPath + " → " + file.path : file.path}
          disabled={file.kind === "delete" || (edit?.before === null && edit.reverted) || !openFile} onClick={() => openFile?.(file.path)}>
          <Icon name="file" size={13} /><span>{file.path}</span><small>{edit?.reverted ? "已撤销" : { create: "新增", modify: "修改", rename: "重命名", delete: "已删除" }[file.kind]}</small>
        </button>;
      })}
    </div>}
  </>;
}
