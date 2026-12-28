import { tr } from "../i18n";
import { choiceEquals } from "../runtime/chatRuntimeBind";
import { mentionedAnyAgent, type RuntimeChoice } from "../runtime/runtimeSelection";
import { waitingForResponse, type Attachment, type Message } from "./types";
import type { Steering } from "../runtime/types";

export type QueuedAction = "steer" | "restart" | "send" | "busy" | undefined;
type Pending = {
  id: string; text: string; runtime?: RuntimeChoice; attachments?: unknown[]; correction?: boolean;
};
export type QueueTurn = {
  canSteer: boolean;
  abort: AbortController;
  steering: Steering;
  promoting?: { key: string; settled: Promise<void> };
  failedKeys?: Set<string>;
  restartKey?: string;
};

export function liveAction(active: QueueTurn, running: RuntimeChoice | undefined, item: Pending): QueuedAction {
  if (active.promoting) return active.promoting.key === item.id ? "busy" : undefined;
  if (!active.canSteer || active.abort.signal.aborted || item.correction || item.attachments?.length ||
      !item.text.trim() || !item.runtime || !running || !choiceEquals(running, item.runtime)) return;
  if (running.agent === "claude") return "restart";
  if (running.agent === "pi" || running.agent === "codex") return "steer";
}

export function liveBlockReason(active: QueueTurn, running: RuntimeChoice | undefined, item: Pending): string {
  if (active.promoting) return active.promoting.key === item.id ? tr("正在发送，请稍候", "Sending… Please wait") : tr("另一条正在插话，请稍候", "Sending other instructions. Please wait");
  if (item.correction) return tr("这条是停下后重发的，请等当前回复结束", "This message was resent after stopping. Wait for the current reply to finish");
  if (item.attachments?.length) return tr("含图片的消息需等当前回复结束", "Messages with images must wait for the current reply to finish");
  if (!item.text.trim()) return tr("先写一句再补充", "Enter some text first");
  if (active.abort.signal.aborted) return tr("当前回复正在停下", "Stopping the current reply");
  if (!active.canSteer) return tr("这位伙伴这轮没法中途补充", "This agent cannot take more instructions during this turn");
  if (!item.runtime || !running) return tr("还没确定发给谁", "No recipient selected yet");
  if (running.agent !== item.runtime.agent) return tr("这条要发给另一位伙伴，需等当前回复结束", "This message is for another agent. Wait for the current reply to finish");
  if (running.model !== item.runtime.model) return tr("模型和当前回复不同，需等这轮结束", "Different model. Wait for this turn to finish");
  if (running.thinking !== item.runtime.thinking) return tr("思考深度和当前回复不同，需等这轮结束", "Different reasoning level. Wait for this turn to finish");
  if (!choiceEquals(running, item.runtime)) return tr("发送设置和当前回复不同，需等这轮结束", "Different settings. Wait for this turn to finish");
  return tr("当前无法插话，请按回车加入队列", "Can’t interrupt now. Press Enter to queue");
}

/** Apply an edit and return the attachments it dropped. */
export function editPending(item: Pending | undefined, text: string, active?: QueueTurn, attachments?: Attachment[]): Attachment[] {
  if (!item || item.correction || active?.promoting?.key === item.id) throw new Error(tr("消息已发送或正在发送，无法编辑。", "This message was sent or is being sent and can no longer be edited."));
  const files = attachments ?? item.attachments;
  if (!text.trim() && !files?.length) throw new Error(tr("待发送消息不能为空。", "Queued messages cannot be empty."));
  let dropped: Attachment[] = [];
  if (attachments) {
    const kept = new Set(attachments.map(file => file.path));
    dropped = ((item.attachments ?? []) as Attachment[]).filter(file => !kept.has(file.path));
    item.attachments = [...attachments];
  }
  item.text = text;
  const mentioned = mentionedAnyAgent(text);
  if (mentioned && item.runtime && mentioned !== item.runtime.agent)
    item.runtime = { agent: mentioned, model: "", thinking: "" };
  return dropped;
}

/** Move `key` onto `target`'s position. Corrections stay pinned at the head. */
export function movePending<T extends Pending>(items: T[], key: string, target: string, active?: QueueTurn): T[] | undefined {
  const from = items.findIndex(item => item.id === key), to = items.findIndex(item => item.id === target);
  const item = items[from], other = items[to];
  if (!item || !other || from === to) return;
  if ([item, other].some(entry => entry.correction || active?.promoting?.key === entry.id)) return;
  const next = items.filter(entry => entry !== item);
  next.splice(to, 0, item);
  return next;
}

// Keep the original item in place until the adapter confirms delivery. The turn
// waits for this gate before saving its history cursor or draining the queue.
export async function promoteSteer(
  active: QueueTurn, item: Pending, send: () => Promise<void>, remove: () => void, publish: () => void
): Promise<void> {
  let release!: () => void;
  active.promoting = { key: item.id, settled: new Promise<void>(resolve => { release = resolve; }) };
  try {
    if (!active.steering.send) throw new Error(tr("当前暂无法补充说明，请稍后重试。", "Can’t add instructions right now. Try again later."));
    const receipt = send();
    publish();
    await receipt;
    remove();
    active.failedKeys?.delete(item.id);
  } catch (error) {
    (active.failedKeys ??= new Set()).add(item.id);
    throw error;
  } finally {
    delete active.promoting;
    release();
    publish();
  }
}

export function liveWaiting(reply: Message, publish: () => void) {
  let closed = false;
  const update = (waiting: boolean) => {
    if (closed || !!reply[waitingForResponse] === waiting) return;
    if (waiting) reply[waitingForResponse] = true;
    else delete reply[waitingForResponse];
    publish();
  };
  return { update, close: () => { closed = true; delete reply[waitingForResponse]; } };
}

export function finishSteering(active: QueueTurn): Promise<void> | undefined {
  active.canSteer = false;
  return active.promoting?.settled;
}
