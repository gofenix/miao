import { tr } from "../i18n";
import type { LiveChatSegment, ToolStep } from "../core/types";

export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? hours + tr(" 小时 ", "h ") + rest + tr(" 分", "m") : hours + tr(" 小时", "h");
  }
  return minutes ? minutes + tr(" 分 ", "m ") + seconds % 60 + tr(" 秒", "s") : seconds + tr(" 秒", "s");
}

export function toolLabel(name: string): string {
  if (!name) return tr("步骤", "Step");
  const tail = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name.slice(name.lastIndexOf("/") + 1);
  switch (tail) {
    case "read": case "Read": case "read_file": case "ReadFile": return tr("阅读", "Read");
    case "write": case "Write": case "write_file": return tr("写入", "Write");
    case "edit": case "Edit": case "apply_patch": case "ApplyPatch": return tr("编辑", "Edit");
    case "bash": case "Bash": case "commandExecution": case "Shell": case "shell": return tr("命令", "Command");
    case "grep": case "Grep": case "search": return tr("搜索", "Search");
    case "glob": case "Glob": case "find": return tr("查找文件", "Find files");
    case "ls": case "list_dir": case "ListDir": return tr("列出文件", "List files");
    case "webfetch": case "WebFetch": case "fetch": return tr("打开网页", "Open page");
    case "websearch": case "WebSearch": return tr("搜索网页", "Search the web");
    case "miao_note_read": return tr("阅读笔记", "Read note");
    case "miao_comment": return tr("写下批注", "Add comment");
    case "miao_follow_up": return tr("安排跟进", "Schedule follow-up");
    case "miao_history_list": case "miao_history_show": return tr("查看历史", "View history");
    case "miao_history_restore": return tr("恢复历史", "Restore version");
    case "miao_history_location": return tr("定位历史", "Locate version");
    case "miao_conversation_history": return tr("查看对话", "View chat");
    default: return name;
  }
}

/** Do not infer a task from prose, tool arguments or names. No provider label means
 * the visible response and elapsed clock are sufficient once output has started. */
export function liveStatus(segments: LiveChatSegment[] | undefined, text: string, native?: string, waiting?: boolean, retrying?: boolean) {
  if (waiting) return tr("还在想…", "Still thinking…");
  if (retrying) return tr("重新连一下…", "Reconnecting…");
  if (native) return native;
  const tool = pendingToolName(segments);
  if (tool) return toolLabel(tool);
  return segments?.length || text ? "" : tr("在想…", "Thinking…");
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
    const key = toolLabel(step.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = Array.from(counts, ([name, n]) => n > 1 ? name + " × " + n : name);
  if (failed) parts.push(failed + tr(" 项失败", " failed"));
  if (pending) parts.push(pending + (finished ? tr(" 项未完成", " incomplete") : tr(" 项进行中", " running")));
  return { label: parts.join(" · "), failed, running: !finished && pending > 0, icon: "tool" as const };
}
