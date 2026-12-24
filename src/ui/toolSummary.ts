import type { LiveChatSegment, ToolStep } from "../core/types";

export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? hours + " 小时 " + rest + " 分" : hours + " 小时";
  }
  return minutes ? minutes + " 分 " + seconds % 60 + " 秒" : seconds + " 秒";
}

const TOOL_NAMES: Record<string, string> = {
  read: "阅读", Read: "阅读", read_file: "阅读", ReadFile: "阅读",
  write: "写入", Write: "写入", write_file: "写入",
  edit: "编辑", Edit: "编辑", apply_patch: "编辑", ApplyPatch: "编辑",
  bash: "命令", Bash: "命令", commandExecution: "命令", Shell: "命令", shell: "命令",
  grep: "搜索", Grep: "搜索", search: "搜索",
  glob: "查找文件", Glob: "查找文件", find: "查找文件",
  ls: "列出文件", list_dir: "列出文件", ListDir: "列出文件",
  webfetch: "打开网页", WebFetch: "打开网页", fetch: "打开网页",
  websearch: "搜索网页", WebSearch: "搜索网页",
  miao_note_read: "阅读笔记", miao_comment: "写下批注", miao_follow_up: "安排跟进",
  miao_history_list: "查看历史", miao_history_show: "查看历史",
  miao_history_restore: "恢复历史", miao_history_location: "定位历史",
  miao_conversation_history: "查看对话"
};

export function toolLabel(name: string): string {
  if (!name) return "步骤";
  if (TOOL_NAMES[name]) return TOOL_NAMES[name]!;
  const tail = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
  return TOOL_NAMES[tail] ?? name;
}

/** Do not infer a task from prose, tool arguments or names. No provider label means
 * the visible response and elapsed clock are sufficient once output has started. */
export function liveStatus(segments: LiveChatSegment[] | undefined, text: string, native?: string, waiting?: boolean, retrying?: boolean) {
  if (waiting) return "还在想…";
  if (retrying) return "重新连一下…";
  if (native) return native;
  const tool = pendingToolName(segments);
  if (tool) return toolLabel(tool);
  return segments?.length || text ? "" : "在想…";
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
    const key = toolLabel(step.name || "步骤");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = Array.from(counts, ([name, n]) => n > 1 ? name + " × " + n : name);
  if (failed) parts.push(failed + " 项失败");
  if (pending) parts.push(pending + (finished ? " 项未完成" : " 项进行中"));
  return { label: parts.join(" · "), failed, running: !finished && pending > 0, icon: "tool" as const };
}
