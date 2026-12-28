import { tr } from "../i18n";
import { Attachments } from "./attachments";
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Observable } from "../core/observable";
import type { QueuedAction } from "../core/queuedTurn";
import type { Attachment, QueuedFollowUp } from "../core/types";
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
  edit: (id: string, text: string, attachments?: Attachment[]) => void;
  remove: (id: string) => void;
  move?: (id: string, target: string) => void;
  /** `edit` accepts a replacement attachment list. */
  editableMedia?: boolean;
  resume?: () => void;
  hidden?: boolean;
};

/** Staged attachments for one queue edit. Originals stay owned by the queue until commit. */
export class QueueMedia extends Observable {
  files: Attachment[];
  pending = 0;
  private readonly added = new Set<string>();
  private closed = false;
  constructor(readonly id: string, original: Attachment[] | undefined, private readonly actions: UIActions) {
    super();
    this.files = [...original ?? []];
  }
  get open(): boolean { return !this.closed; }
  private release(path: string): void { void Promise.resolve(this.actions.remove(path)).catch(this.actions.report); }
  async attach(files: File[]): Promise<void> {
    if (this.closed || !files.length) return;
    this.pending++;
    this.publish();
    try {
      const results = await Promise.allSettled(files.map(file => this.actions.attach(file)));
      for (const result of results) {
        if (result.status === "rejected") { if (!this.closed) this.actions.report(result.reason); continue; }
        if (this.closed) { this.release(result.value.path); continue; }
        this.added.add(result.value.path);
        this.files = [...this.files, result.value];
      }
    } finally {
      this.pending--;
      this.publish();
    }
  }
  remove(file: Attachment): void {
    if (this.closed) return;
    this.files = this.files.filter(item => item.path !== file.path);
    if (this.added.delete(file.path)) this.release(file.path);
    this.publish();
  }
  commit(): void {
    this.closed = true;
    this.added.clear();
  }
  discard(): void {
    if (this.closed) return;
    this.closed = true;
    for (const path of this.added) this.release(path);
    this.added.clear();
    this.files = [];
    this.publish();
  }
}

export function useQueueMedia(media: QueueMedia | undefined): QueueMedia | undefined {
  const [, tick] = useState(0);
  useLayoutEffect(() => media?.subscribe(() => tick(n => n + 1)), [media]);
  return media?.open ? media : undefined;
}

export function QueueAttachButton({ media, disabled }: { media: QueueMedia; disabled?: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  const label = tr("添加图片", "Add image");
  return <>
    <button type="button" class="miao-icon-button miao-add-image" aria-label={label} title={label} disabled={disabled}
      onClick={() => picker.current?.click()}><Icon name="image" /></button>
    <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden ref={picker}
      onChange={event => { void media.attach(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
  </>;
}

const hints = {
  steer: () => tr("现在插话补充", "Send follow-up now"),
  restart: () => tr("先停下，改说这条", "Stop and send this instead"),
  send: () => tr("立即发送", "Send now"),
  busy: () => tr("正在发送，请稍候", "Sending…")
};

function Grip() {
  return <svg width={14} height={14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    {[6, 12, 18].flatMap(y => [9, 15].map(x => <circle key={x + "-" + y} cx={x} cy={y} r="1.6" />))}
  </svg>;
}

export function Queued({ preview, queue, editing, editor, onEdit, onPromote }: {
  preview?: UIActions["preview"];
  editor?: { id: string; node: ComponentChildren };
  queue: ComposerQueue; editing: boolean; onEdit: (item: QueueRow) => void; onPromote: (item: QueueRow) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [drag, setDrag] = useState<{ id: string; target: string }>();
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef(queue);
  latest.current = queue;
  const stopDrag = useRef<() => void>();
  useLayoutEffect(() => () => stopDrag.current?.(), []);
  const { items } = queue;
  const foldable = !editor && items.length > 3;
  const movable = (item: QueueRow) => !item.correction && latest.current.action(item.id) !== "busy";
  const sortable = !!queue.move && items.length > 1;
  const startDrag = (event: PointerEvent, item: QueueRow) => {
    const host = root.current;
    if (!host || event.button !== 0 || editing || !movable(item)) return;
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    stopDrag.current?.();
    const doc = host.ownerDocument;
    let target = item.id;
    const move = (next: PointerEvent) => {
      const rows = [...host.querySelectorAll<HTMLElement>(":scope > .miao-queue-item[data-queue-id]")];
      const row = rows.find(entry => next.clientY < entry.getBoundingClientRect().bottom) ?? rows.at(-1);
      const id = row?.dataset.queueId;
      const over = id && latest.current.items.find(entry => entry.id === id);
      if (!over || over.id === target || !movable(over)) return;
      target = over.id;
      setDrag({ id: item.id, target });
    };
    const end = () => {
      doc.removeEventListener("pointermove", move, true);
      doc.removeEventListener("pointerup", drop, true);
      doc.removeEventListener("pointercancel", cancel, true);
      stopDrag.current = undefined;
    };
    const cancel = () => { end(); setDrag(undefined); };
    const drop = () => {
      cancel();
      if (target !== item.id) latest.current.move?.(item.id, target);
    };
    doc.addEventListener("pointermove", move, true);
    doc.addEventListener("pointerup", drop, true);
    doc.addEventListener("pointercancel", cancel, true);
    stopDrag.current = end;
    setDrag({ id: item.id, target });
  };
  const from = drag ? items.findIndex(item => item.id === drag.id) : -1;
  const to = drag ? items.findIndex(item => item.id === drag.target) : -1;
  return <div class="miao-queue" ref={root}>
    {queue.resume && <button type="button" class="miao-text-button" disabled={editing} onClick={queue.resume}>{tr(`后续消息已暂停 · 继续发这 ${items.length} 条`, `Queue paused · Resume (${items.length})`)}</button>}
    {(foldable && !expanded ? items.slice(0, 2) : items).map(item => {
      const action = queue.action(item.id);
      const disabled = editing || action === "busy";
      const hint = editing ? tr("请先结束编辑", "Finish editing first") : queue.reason?.(item.id) ?? (action ? hints[action]() : item.attachments?.length
        ? tr("含图片的消息需等当前回复结束", "Messages with images must wait for the current reply to finish.") : tr("当前无法插话，请按回车加入队列", "Can’t interrupt now. Press Enter to queue your message."));
      const label = AGENT_LABELS[item.runtime?.agent ?? "pi"] + " · " + (item.text || item.attachments?.[0]?.name || "");
      const grip = sortable && !disabled && !item.correction;
      const state = !drag ? "" : drag.id === item.id ? " is-dragging"
        : drag.target === item.id ? (to < from ? " is-drop-before" : " is-drop-after") : "";
      return <div key={item.id} class={"miao-queue-item" + state} data-queue-id={item.id}>
        {grip && <span class="miao-queue-grip" tabIndex={0} role="img" aria-label={tr("拖动调整顺序", "Drag to reorder")}
          title={tr("拖动调整顺序", "Drag to reorder")} onPointerDown={event => startDrag(event, item)}><Grip /></span>}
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
