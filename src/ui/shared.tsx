import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Observable } from "../core/observable";
import type { Attachment, Message } from "../core/types";
export type PiState = "checking" | "ready" | "unavailable";
export type UIActions = {
  attach: (file: File) => Promise<Attachment>;
  remove: (path: string) => Promise<void>;
  report: (error: unknown) => void;
};
export class Draft extends Observable {
  text: string;
  attachments: Attachment[] = [];
  pending = 0;
  private closed = false;
  constructor(text = "") { super(); this.text = text; }
  set(text: string): void { this.text = text; this.publish(); }
  async attach(files: File[], actions: UIActions): Promise<void> {
    this.pending++;
    this.publish();
    try {
      const added = await Promise.allSettled(files.map(actions.attach));
      for (const result of added) {
        if (result.status === "fulfilled") {
          if (this.closed) void actions.remove(result.value.path).catch(actions.report);
          else this.attachments = [...this.attachments, result.value];
        } else if (!this.closed) actions.report(result.reason);
      }
    } finally { this.pending--; this.publish(); }
  }
  remove(file: Attachment, actions: UIActions): void {
    this.attachments = this.attachments.filter(item => item !== file);
    void actions.remove(file.path).catch(actions.report);
    this.publish();
  }
  clear(): void { this.text = ""; this.attachments = []; this.publish(); }
  dispose(actions: UIActions): void {
    this.closed = true;
    for (const file of this.attachments) void actions.remove(file.path).catch(actions.report);
    this.clear();
  }
}
export function useObservable(value: Pick<Observable, "subscribe">): void {
  const [, tick] = useState(0);
  useEffect(() => {
    const update = () => tick(i => i + 1);
    const unsubscribe = value.subscribe(update);
    update();
    return unsubscribe;
  }, [value]);
}
const paths = {
  pi: "M3 7h18M7 7v12m10-12v9a3 3 0 0 0 3 3h1M5 4h14",
  panel: "M3 5h18v14H3zM15 5v14",
  expand: "M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4",
  minimize: "M4 12h16",
  close: "m6 6 12 12M18 6 6 18",
  plus: "M12 5v14M5 12h14",
  send: "M12 19V5m-6 6 6-6 6 6",
  square: "M6 6h12v12H6z",
  chat: "M21 11a8 8 0 0 1-8 8H5l1.2-4A8 8 0 1 1 21 11Z",
  file: "M13 3H5v18h14V9zm0 0v6h6M8 13h8m-8 4h6",
  clip: "m9 13 5-5a2 2 0 0 1 3 3l-7 7a4 4 0 0 1-6-6l8-8",
  chevron: "m9 6 6 6-6 6",
  more: "M5 12h.01m7 0h.01m7 0h.01",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13m-8 4v5m4-5v5",
  branch: "M6 3v16m0-8h8l4-4m-4 0h4v4"
} as const;
export type IconName = keyof typeof paths;
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
export function IconButton({ icon, title, onClick, disabled, className = "" }: {
  icon: IconName; title: string; onClick: () => void; disabled?: boolean; className?: string
}) {
  return <button type="button" class={"miao-icon-button " + className} title={title} aria-label={title} onClick={onClick} disabled={disabled}><Icon name={icon} /></button>;
}
export function PiBadge({ state }: { state: PiState }) {
  return <span class={"miao-pi-badge " + state}><i />{state === "ready" ? "Pi 可用" : state === "checking" ? "检测中" : "Pi 未就绪"}</span>;
}
export function ReplyBody({ message, openFile }: { message: Message; openFile?: (path: string) => void }) {
  return <>
    {message.segments?.length ? message.segments.map((segment, index) => {
      if (segment.type === "tools") return <details class="miao-tools" key={index}>
        <summary><Icon name="branch" /> 执行 {segment.steps.length} 步 · {segment.steps.map(step => step.name).slice(0, 3).join(" / ")}{segment.steps.length > 3 ? "…" : ""}</summary>
        {segment.steps.map((step, i) => <div class="miao-tool-step" key={step.id + i}>
          <span>{step.name}</span><span>{step.failed ? "失败" : step.output !== undefined ? step.durationMs != null ? (step.durationMs / 1000).toFixed(1) + "s" : "完成" : "运行中"}</span>
          {step.input && <pre>{step.input}</pre>}{step.output && <pre>{step.output}</pre>}
        </div>)}
      </details>;
      if (segment.type === "thinking") return <details key={index} class="miao-thinking"><summary>思考过程</summary><p>{segment.text}</p></details>;
      return <div class="miao-prose" key={index}>{segment.text}</div>;
    }) : message.text ? <div class="miao-prose">{message.text}</div> : null}
    {!!message.attachments?.length && <div class="miao-files">{message.attachments.map(file => <span key={file.path}><Icon name="clip" size={13} />{file.name}</span>)}</div>}
    {!message.status && message.role === "assistant" && !message.text && !message.segments?.length && <span class="miao-muted" role="status">Pi 正在想…</span>}
    {message.status === "stopped" && <div class="miao-muted">已停止生成</div>}
    {message.error && <div class="miao-error" role="status">{message.error}</div>}
    {!!message.changes?.length && <div class="miao-change-list">
      <strong>本轮文件变更 · {message.changes.length}</strong>
      {message.changes.map(file => <button key={file.path} type="button" title={file.oldPath ? file.oldPath + " → " + file.path : file.path}
        disabled={file.kind === "delete" || !openFile} onClick={() => openFile?.(file.path)}>
        <Icon name="file" size={14} /><span>{file.path}</span><small>{{ create: "新增", modify: "修改", rename: "重命名", delete: "已删除" }[file.kind]}</small>
      </button>)}
    </div>}
  </>;
}
export function EmptyState({ icon = "chat", children }: { icon?: IconName; children: ComponentChildren }) {
  return <div class="miao-empty"><div class="miao-emblem"><Icon name={icon} size={21} /></div>{children}</div>;
}
