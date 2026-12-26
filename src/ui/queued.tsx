import { tr } from "../i18n";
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
  reason?: (id: string) => string;
  promote: (id: string) => Promise<void>;
  edit: (id: string, text: string) => void;
  remove: (id: string) => void;
  resume?: () => void;
  hidden?: boolean;
};

const hints = {
  steer: () => tr("现在插话补充", "Send follow-up now"),
  restart: () => tr("先停下，改说这条", "Stop and send this instead"),
  send: () => tr("立即发送", "Send now"),
  busy: () => tr("正在发送，请稍候", "Sending…")
};

export function Queued({ preview, queue, editing, editor, onEdit, onPromote }: {
  preview?: UIActions["preview"];
  editor?: { id: string; node: ComponentChildren };
  queue: ComposerQueue; editing: boolean; onEdit: (item: QueueRow) => void; onPromote: (item: QueueRow) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { items } = queue;
  const foldable = !editor && items.length > 3;
  return <div class="miao-queue">
    {queue.resume && <button type="button" class="miao-text-button" disabled={editing} onClick={queue.resume}>{tr(`后续消息已暂停 · 继续发这 ${items.length} 条`, `Queue paused · Resume (${items.length})`)}</button>}
    {(foldable && !expanded ? items.slice(0, 2) : items).map(item => {
      const action = queue.action(item.id);
      const disabled = editing || action === "busy";
      const hint = editing ? tr("请先结束编辑", "Finish editing first") : queue.reason?.(item.id) ?? (action ? hints[action]() : item.attachments?.length
        ? tr("含图片的消息需等当前回复结束", "Messages with images must wait for the current reply to finish.") : tr("当前无法插话，请按回车加入队列", "Can’t interrupt now. Press Enter to queue your message."));
      const label = AGENT_LABELS[item.runtime?.agent ?? "pi"] + " · " + (item.text || item.attachments?.[0]?.name || "");
      return <div key={item.id} class="miao-queue-item">
        {editor?.id === item.id ? editor.node : <span aria-label={label}>{label}</span>}
        {preview && !!item.attachments?.length && <Attachments files={item.attachments} size="queue" preview={preview} />}
        <button class="miao-queue-send" type="button" disabled={disabled || !action} aria-label={hint}
          onClick={() => onPromote(item)}><Icon name="send" size={14} /></button>
        <button type="button" disabled={disabled || item.correction} aria-label={item.correction ? tr("停止后重发的消息无法编辑", "You can’t edit a message being resent after stopping.") : tr("编辑待发送消息", "Edit queued message")} onClick={() => onEdit(item)}>
          <Icon name="pencil" size={14} />
        </button>
        <button type="button" disabled={disabled} aria-label={tr("移除待发送消息", "Remove queued message")}
          onClick={() => queue.remove(item.id)}><Icon name="close" size={14} /></button>
      </div>;
    })}
    {foldable && <button type="button" class="miao-text-button" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? tr("收起", "Collapse") : tr(`展开其余 ${items.length - 2} 条`, `Show ${items.length - 2} more`)}</button>}
  </div>;
}
