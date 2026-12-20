import { choiceEquals } from "../runtime/chatRuntimeBind";
import { mentionedAnyAgent, type RuntimeChoice } from "../runtime/runtimeSelection";
import { waitingForResponse, type Message } from "./types";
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

export function editPending(item: Pending | undefined, text: string, active?: QueueTurn): void {
  if (!item || item.correction || active?.promoting?.key === item.id) throw new Error("消息已发送或正在发送，无法编辑。");
  if (!text.trim() && !item.attachments?.length) throw new Error("待发送消息不能为空。");
  const mentioned = mentionedAnyAgent(text);
  if (mentioned && mentioned !== item.runtime?.agent) throw new Error("待发送消息的引擎已确定，请移除后重新发送。");
  item.text = text;
}

// Keep the original item in place until the adapter confirms delivery. The turn
// waits for this gate before saving its history cursor or draining the queue.
export async function promoteSteer(
  active: QueueTurn, item: Pending, send: () => Promise<void>, remove: () => void, publish: () => void
): Promise<void> {
  let release!: () => void;
  active.promoting = { key: item.id, settled: new Promise<void>(resolve => { release = resolve; }) };
  try {
    if (!active.steering.send) throw new Error("当前暂无法补充说明，请稍后重试。");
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
