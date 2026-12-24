import { Attachments } from "./attachments";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { QueuedAction } from "../core/queuedTurn";
import type { QueuedFollowUp } from "../core/types";
import { AGENT_LABELS } from "../runtime/runtimeSelection";
import { Icon, type UIActions } from "./shared";

export type QueueRow = Pick<QueuedFollowUp, "id" | "text" | "runtime"> & {
  attachments?: QueuedFollowUp["attachments"]; correction?: boolean;
};

export type ComposerQueue = {
  items: QueueRow[];
  action: (id: string) => QueuedAction;
  promote: (id: string) => Promise<void>;
  edit: (id: string, text: string) => void;
  remove: (id: string) => void;
  resume?: () => void;
  hidden?: boolean;
};

const hints = { steer: "立即补充到当前轮", restart: "停止当前轮并发送", send: "立即发送", busy: "正在发送，请稍候" };

export function Queued({ preview, queue, editing, editor, onEdit, onPromote }: {
  preview?: UIActions["preview"];
  editor?: { id: string; node: ComponentChildren };
  queue: ComposerQueue; editing: boolean; onEdit: (item: QueueRow) => void; onPromote: (item: QueueRow) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { items } = queue;
  const foldable = !editor && items.length > 3;
  return <div class="miao-queue">
    {queue.resume && <button type="button" class="miao-text-button" disabled={editing} onClick={queue.resume}>队列已暂停 · 继续发送 {items.length} 条</button>}
    {(foldable && !expanded ? items.slice(0, 2) : items).map(item => {
      const action = queue.action(item.id);
      const disabled = editing || action === "busy";
      const hint = editing ? "请先结束编辑" : action === "send" && queue.resume ? "优先发送这条并继续队列" : action ? hints[action] : item.attachments?.length
        ? "含图片的消息需等待当前轮结束" : "当前轮不支持立即补充，或引擎、模型、思考强度、附带笔记或选区不同";
      const label = AGENT_LABELS[item.runtime?.agent ?? "pi"] + " · " + (item.text || item.attachments?.[0]?.name || "");
      return <div key={item.id} class="miao-queue-item">
        {editor?.id === item.id ? editor.node : <span title={label}>{label}</span>}
        {preview && !!item.attachments?.length && <Attachments files={item.attachments} size="queue" preview={preview} />}
        <button class="miao-queue-send" type="button" disabled={disabled || !action} title={hint} aria-label={hint}
          onClick={() => onPromote(item)}><Icon name="send" size={14} /></button>
        <button type="button" disabled={disabled || item.correction} title={item.correction ? "停止后重发的消息无法编辑" : "编辑待发送消息"} aria-label="编辑待发送消息" onClick={() => onEdit(item)}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M17 3a2.83 2.83 0 0 1 4 4L7 21l-5 1 1-5Z M15 5l4 4" />
          </svg>
        </button>
        <button type="button" disabled={disabled} title="移除待发送消息" aria-label="移除待发送消息"
          onClick={() => queue.remove(item.id)}><Icon name="close" size={14} /></button>
      </div>;
    })}
    {foldable && <button type="button" class="miao-text-button" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开其余 " + (items.length - 2) + " 条"}</button>}
  </div>;
}
