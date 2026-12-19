import type { ToolStep } from "../core/types";

export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? minutes + " 分 " + seconds % 60 + " 秒" : seconds + " 秒";
}

function category(step: ToolStep): string {
  const server = step.server || /^mcp__(.+?)__/.exec(step.name)?.[1];
  if (server) return server + " 集成";
  switch (step.name.toLowerCase()) {
    case "bash": case "commandexecution": case "shell": return "命令";
    case "read": case "read_file": return "读取文件";
    case "grep": case "glob": case "find": case "websearch": return "搜索";
    case "edit": case "write": case "multiedit": case "filechange": return "文件变更";
    case "skill": return "技能";
    default: return step.name || "工具";
  }
}

export function toolSummary(steps: ToolStep[], finished: boolean) {
  const counts = new Map<string, number>();
  let pending = 0, failed = 0;
  for (const step of steps) {
    if (step.failed) { failed++; continue; }
    if (step.output === undefined) { pending++; continue; }
    const key = category(step);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const mixed = counts.size > 1 || pending + failed > 0;
  const parts = Array.from(counts, ([key, n]) => {
    if (mixed) {
      if (key === "命令") return n + " 条命令";
      return key + " " + n + " 次";
    }
    switch (key) {
      case "命令": return "已运行 " + n + " 条命令";
      case "读取文件": return "已读取文件 " + n + " 次";
      case "搜索": return "已搜索 " + n + " 次";
      case "文件变更": return "已执行 " + n + " 次文件变更";
      default: return "已调用 " + key + " " + n + " 次";
    }
  });
  if (pending) parts.unshift(pending + (finished ? " 项未完成" : " 项进行中"));
  if (failed) parts.unshift(failed + " 项失败");
  return { label: parts.join(" · "), failed, running: !finished && pending > 0,
    icon: counts.size === 1 && counts.has("命令") ? "terminal" as const : "tool" as const };
}
