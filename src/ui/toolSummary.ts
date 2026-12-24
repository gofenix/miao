import type { LiveChatSegment, ToolStep } from "../core/types";

export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? minutes + " 分 " + seconds % 60 + " 秒" : seconds + " 秒";
}

/** Do not infer a task from prose, tool arguments or names. No provider label means
 * the visible response and elapsed clock are sufficient once output has started. */
export function liveStatus(segments: LiveChatSegment[] | undefined, text: string, native?: string, waiting?: boolean, retrying?: boolean) {
  if (waiting) return "仍在等待响应";
  if (retrying) return "重试中";
  if (native) return native;
  const tool = pendingToolName(segments);
  if (tool) return tool;
  return segments?.length || text ? "" : "等待响应";
}

function pendingToolName(segments: LiveChatSegment[] | undefined): string {
  // Only the latest group describes current activity. Earlier groups may
  // have incomplete tool records, and scanning them on each token is costly.
  const group = segments?.at(-1);
  if (group?.type !== "tools") return "";
  for (let j = group.steps.length - 1; j >= 0; j--) {
    const step = group.steps[j]!;
    if (step.output === undefined && !step.failed) return step.name;
  }
  return "";
}

export function toolSummary(steps: ToolStep[], finished: boolean) {
  const counts = new Map<string, number>();
  let pending = 0, failed = 0;
  for (const step of steps) {
    if (step.failed) failed++;
    else if (step.output === undefined) pending++;
    const key = step.name || "工具";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = Array.from(counts, ([name, n]) => n > 1 ? name + " × " + n : name);
  if (failed) parts.push(failed + " 项失败");
  if (pending) parts.push(pending + (finished ? " 项未完成" : " 项进行中"));
  return { label: parts.join(" · "), failed, running: !finished && pending > 0, icon: "tool" as const };
}
