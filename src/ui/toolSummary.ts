import type { IconName } from "./shared";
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

const priority = ["edit", "command", "subagent", "read", "search", "web", "image", "note", "memory", "other"] as const;
export type ToolActionKind = typeof priority[number];

const icons: Record<ToolActionKind, IconName> = {
  command: "terminal", read: "eye", edit: "pencil", search: "search", web: "globe",
  image: "image", subagent: "bot", memory: "brain", note: "messageSquare", other: "tool"
};

function tail(name: string) {
  return name.trim().split(/__|\//).at(-1)!.toLowerCase();
}

function isExternalMcpServer(name: string, server?: string): boolean {
  // Prefer an explicit server, then MCP namespaces, then a server/tool prefix.
  const source = server?.trim() || /(?:^|\/)(?:mcp__)?([^/]+)__/i.exec(name.trim())?.[1]?.trim()
    || /^([^/]+)\//.exec(name.trim())?.[1]?.trim();
  return !!source && !["miao", "t3", "t3-code"].includes(source.toLowerCase());
}

export function toolAction(name: string, server?: string): ToolActionKind {
  switch (tail(name)) {
    case "bash": case "command": case "commandexecution": case "shell": case "run_command": case "exec_command": case "execute": return "command";
    case "read": case "read_file": case "readfile": case "view_file": case "cat": case "ls": case "list_dir": case "listdir":
    case "miao_note_read": case "miao_conversation_history": case "miao_history_list": case "miao_history_show": case "miao_history_location": return "read";
    case "write": case "write_file": case "edit": case "edit_file": case "apply_patch": case "applypatch":
    case "filechange": case "replace_file_content": case "multi_replace_file_content": case "miao_history_restore": return "edit";
    case "grep": case "search": case "glob": case "find": case "find_by_name": case "grep_search": case "ripgrep": case "rg": return "search";
    case "webfetch": case "fetch": case "websearch": case "web_search": case "search_web": case "read_url_content": return "web";
    case "imageview": case "view_image": case "image_view": case "read_image": return "image";
    case "subagentactivity": case "collabagenttoolcall": case "wait": case "agent": case "spawn_agent": case "delegate_task":
    case "spawnagent": case "sendinput": case "resumeagent": case "closeagent":
    case "invoke_subagent": case "wait_agent": case "close_agent": case "task":
    case "send_message":
      return isExternalMcpServer(name, server) ? "other" : "subagent";
    case "memory_search": case "memory_save": case "memory_context": case "memory_forget": return "memory";
    case "miao_comment": case "miao_follow_up": return "note";
    default: return "other";
  }
}

export function toolIcon(name: string, server?: string): IconName {
  return icons[toolAction(name, server)];
}

export function toolLabel(name: string, server?: string): string {
  if (!name) return tr("步骤", "Step");
  const kind = toolAction(name, server);
  if (kind === "other") return name;
  switch (tail(name)) {
    case "write": case "write_file": return tr("写入", "Write");
    case "filechange": return tr("修改文件", "Edit file");
    case "glob": case "find": case "find_by_name": return tr("查找文件", "Find files");
    case "ls": case "list_dir": case "listdir": return tr("列出文件", "List files");
    case "websearch": case "web_search": case "search_web": return tr("搜索网页", "Search the web");
    case "spawnagent": case "spawn_agent": return tr("启动子任务", "Start subagent");
    case "sendinput": return tr("通知子任务", "Message subagent");
    case "resumeagent": return tr("恢复子任务", "Resume subagent");
    case "closeagent": case "close_agent": return tr("结束子任务", "Close subagent");
    case "wait": case "wait_agent": return tr("等待子任务", "Wait for subagent");
    case "memory_search": return tr("检索记忆", "Search memory");
    case "memory_context": return tr("读取记忆", "Memory context");
    case "memory_forget": return tr("遗忘记忆", "Forget memory");
    case "memory_save": return tr("保存记忆", "Save memory");
    case "miao_note_read": return tr("阅读笔记", "Read note");
    case "miao_comment": return tr("写下批注", "Add comment");
    case "miao_follow_up": return tr("安排跟进", "Schedule follow-up");
    case "miao_history_list": case "miao_history_show": return tr("查看历史", "View history");
    case "miao_history_restore": return tr("恢复历史", "Restore version");
    case "miao_history_location": return tr("定位历史", "Locate version");
    case "miao_conversation_history": return tr("查看对话", "View chat");
  }
  switch (kind) {
    case "command": return tr("命令", "Command");
    case "read": return tr("阅读", "Read");
    case "edit": return tr("编辑", "Edit");
    case "search": return tr("搜索", "Search");
    case "web": return tr("打开网页", "Open page");
    case "image": return tr("查看图片", "View image");
    case "subagent": return tr("子任务", "Subagent");
    default: return name;
  }
}

function plainInput(raw: string) {
  return /^[{\[]/.test(raw.trimStart()) ? "" : raw.trim();
}

function fields(raw: string): Record<string, unknown> {
  if (!/^[{\[]/.test(raw.trimStart())) return {};
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data) ? { changes: data } : data;
  } catch { return {}; }
}

function firstString(data: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function unwrapCommand(cmd: string) {
  const prefix = /^(?:(?:\/[^\s/]+)*\/)?(?:z|ba|da)?sh\s+-[a-z]*c\s+/.exec(cmd);
  if (!prefix) return cmd;
  const arg = cmd.slice(prefix[0].length);
  // Codex can concatenate quoted segments. Only unwrap one complete shell word.
  let result = "", quote = "";
  let hasWord = false;
  for (let i = 0; i < arg.length; i++) {
    const char = arg[i]!;
    if (char === quote) {
      quote = "";
    } else if (char === "\\" && quote !== "'") {
      if (i + 1 === arg.length) return cmd;
      const next = arg[++i]!;
      if (next === "\n") continue;
      hasWord = true;
      result += quote && !'"\\$\x60'.includes(next) ? "\\" + next : next;
    } else if (quote) {
      result += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      hasWord = true;
    } else return cmd;
  }
  return hasWord && !quote ? result : cmd;
}

export function displayCommand(raw: string): string {
  const input = raw.trim();
  if (input === "{}") return "";
  return unwrapCommand(firstString(fields(input), "command", "cmd", "CommandLine") || input);
}

function shortLine(value: string) {
  const line = value.trim().replace(/\s+/g, " ");
  return line.length > 140 ? line.slice(0, 139) + "…" : line;
}

function filePaths(step: ToolStep, data = fields(step.input)) {
  const paths = new Set<string>();
  if (Array.isArray(data.changes)) {
    for (const change of data.changes) {
      if (!change || typeof change !== "object") continue;
      const path = firstString(change, "path", "file", "filePath");
      if (path) paths.add(path);
    }
  }
  if (!paths.size) {
    const path = plainInput(step.target ?? "") || firstString(data, "path", "file_path", "filePath", "target");
    if (path) paths.add(path);
  }
  return [...paths];
}

function isWait(name: string) {
  return ["wait", "wait_agent"].includes(tail(name));
}

export function activeSubagentCount(segments: LiveChatSegment[]) {
  let active = 0, waiting = false;
  for (const segment of segments) {
    if (segment.type !== "tools") continue;
    for (const step of segment.steps) {
      if (step.failed || step.output !== undefined || toolAction(step.name, step.server) !== "subagent") continue;
      if (isWait(step.name)) waiting = true;
      else active++;
    }
  }
  // Multiple waits can refer to the same outstanding work.
  return active || Number(waiting);
}

export function stepLabel(step: ToolStep): string {
  if (toolAction(step.name, step.server) === "subagent") {
    const data = fields(step.input);
    if (data.kind === "started") return tr("启动子任务", "Started subagent");
    if (data.kind === "completed") return tr("子任务完成", "Subagent completed");
    if (data.kind === "interacted") return tr("通知子任务", "Updated subagent");
    if (typeof data.tool === "string" && isWait(data.tool)) return tr("等待子任务", "Wait for subagent");
  }
  return toolLabel(step.name, step.server);
}

export function stepSummaryText(step: ToolStep): string {
  const kind = toolAction(step.name, step.server);
  const data = fields(step.input);
  const description = firstString(data, "description", "prompt", "message").split(/\r?\n/, 1)[0]!;
  if (kind === "subagent") {
    const agent = firstString(data, "agentPath", "agent_path", "agent").replace(/^\/(?:root\/)?/, "");
    return shortLine(description || agent || plainInput(step.target || step.input).split("\n", 1)[0]!);
  }
  const paths = filePaths(step, data);
  const path = paths.length > 1 ? paths[0] + " +" + (paths.length - 1) : paths[0];
  const command = firstString(data, "command", "cmd", "CommandLine");
  const query = firstString(data, "query", "pattern", "glob");
  const url = firstString(data, "url", "href");
  const raw = plainInput(step.input);
  if (kind === "command" && (command || raw)) return shortLine(unwrapCommand(command || raw));
  if (kind === "search" && query) return shortLine(query);
  if (kind === "web" && (url || query)) return shortLine(url || query);
  if ((kind === "read" || kind === "edit" || kind === "image") && path) return shortLine(path);
  return shortLine(command || path || query || url || description || raw);
}

export function liveThoughtLine(detail: string): string {
  let heading = "", firstLine = "";
  // The latest heading wins, so read backwards and stop at the first match.
  for (let end = detail.length; end >= 0 && !heading;) {
    const newline = end ? detail.lastIndexOf("\n", end - 1) : -1;
    const match = /^(?:#{1,6}\s+(.+)|\*\*(.+?)\*\*\s*)$/.exec(detail.slice(newline + 1, end).trim());
    if (match) heading = match[1] || match[2]!;
    end = newline;
  }
  if (!heading) {
    const trimmed = detail.trimStart(), newline = trimmed.indexOf("\n");
    firstLine = newline < 0 ? trimmed : trimmed.slice(0, newline);
  }
  const plain = (heading || firstLine)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[\x60*]/g, "");
  const sentence = heading ? plain : plain.match(/^(?:\d+\.\s+)?.*?(?:[。！？]|[.?!](?=\s|$)|$)/)?.[0] ?? plain;
  return shortLine(sentence);
}

// Only the latest group describes current activity. Earlier groups can have
// incomplete records even after prose has started streaming.
function pendingTool(segments: LiveChatSegment[] | undefined) {
  const group = segments?.at(-1);
  if (group?.type !== "tools") return;
  for (let j = group.steps.length - 1; j >= 0; j--) {
    const step = group.steps[j]!;
    if (step.output === undefined && !step.failed) return step;
  }
}

/** Inline progress shows the provider label or tool name, never its arguments. */
export function liveStatus(segments: LiveChatSegment[] | undefined, text: string, native?: string, waiting?: boolean, retrying?: boolean) {
  if (waiting) return tr("还在想…", "Still thinking…");
  if (retrying) return tr("重新连一下…", "Reconnecting…");
  if (native) return native;
  const tool = pendingTool(segments);
  if (tool?.name) return toolLabel(tool.name, tool.server);
  return segments?.length || text ? "" : tr("在想…", "Thinking…");
}

function liveStepLabel(step: ToolStep) {
  const kind = toolAction(step.name, step.server);
  switch (kind) {
    case "command": {
      const cmd = stepSummaryText(step);
      return cmd ? tr("运行 ", "Running ") + cmd : tr("正在运行命令…", "Running command…");
    }
    case "read": case "edit": {
      const target = stepSummaryText(step);
      const name = target.split(/[\\/]/).at(-1);
      if (kind === "read") return name ? tr("阅读 ", "Reading ") + name : tr("正在阅读…", "Reading…");
      return name ? tr("修改 ", "Editing ") + name : tr("正在修改…", "Editing…");
    }
    case "search": return tr("正在搜索…", "Searching…");
    case "subagent": return tr("正在协作子任务…", "Working with subagents…");
    case "web": return tr("正在查阅网页…", "Checking web…");
    case "image": return tr("正在查看图片…", "Viewing image…");
    default: return toolLabel(step.name, step.server);
  }
}

export function liveActivityInfo(segments: LiveChatSegment[] | undefined, text: string, native?: string, waiting?: boolean, retrying?: boolean):
  { icon: IconName; label: string; isThought: boolean } | null {
  if (waiting) return { icon: "brain", label: tr("还在想…", "Still thinking…"), isThought: true };
  if (retrying) return { icon: "refresh", label: tr("重新连一下…", "Reconnecting…"), isThought: false };
  if (native) return { icon: "spark", label: native, isThought: false };
  const step = pendingTool(segments);
  if (step) return { icon: toolIcon(step.name, step.server), label: liveStepLabel(step), isThought: false };
  const last = segments?.at(-1);
  if (last?.type === "thinking" || (!last && !text)) {
    return { icon: "brain", label: (last && liveThoughtLine(last.text)) || tr("正在思考…", "Thinking…"), isThought: true };
  }
  return null;
}

type Bucket = { kind: ToolActionKind; name: string; n: number; index: number };

function clause({ kind, name, n }: Bucket, files: number) {
  switch (kind) {
    case "command": return tr(`执行了 ${n} 条命令`, n === 1 ? "Ran 1 command" : `Ran ${n} commands`);
    case "read": return tr(`阅读了 ${n} 处内容`, n === 1 ? "Read 1 file" : `Read ${n} files`);
    case "edit": return files
      ? tr(`修改了 ${files} 个文件`, files === 1 ? "Edited 1 file" : `Edited ${files} files`)
      : tr(`修改了 ${n} 处`, n === 1 ? "1 edit" : `${n} edits`);
    case "search": return tr(`搜索了 ${n} 次`, n === 1 ? "1 search" : `${n} searches`);
    case "subagent": return tr("协作了子任务", n === 1 ? "Worked with subagent" : "Worked with subagents");
    case "web": return tr(`查阅了 ${n} 个网页`, n === 1 ? "Checked 1 web page" : `Checked ${n} web pages`);
    case "image": return tr(`查看了 ${n} 张图片`, n === 1 ? "Viewed 1 image" : `Viewed ${n} images`);
    case "memory": return tr("访问了记忆", "Used memory");
    case "note": return tr(`处理了 ${n} 条笔记协作`, n === 1 ? "1 note action" : `${n} note actions`);
    case "other": return n > 1 ? `${name} × ${n}` : name;
  }
}

export function toolSummary(steps: ToolStep[], finished: boolean) {
  const buckets = new Map<string, Bucket>();
  let edited: Set<string> | undefined = new Set();
  let pending = 0, failed = 0;
  for (const step of steps) {
    const kind = toolAction(step.name, step.server);
    if (step.failed) failed++;
    else if (step.output === undefined) pending++;
    if (kind === "edit" && edited) {
      const paths = filePaths(step);
      // If any step lacks a target, a file count would omit part of the work.
      if (!paths.length) edited = undefined;
      else for (const path of paths) edited.add(path);
    }
    const name = kind === "other" ? toolLabel(step.name, step.server) : "";
    const key = kind + ":" + name;
    const bucket = buckets.get(key);
    if (bucket) bucket.n++;
    else buckets.set(key, { kind, name, n: 1, index: buckets.size });
  }
  const selected = [...buckets.values()].sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind)).slice(0, 2);
  const icon = icons[selected[0]?.kind ?? "other"];
  const rest = steps.length - selected.reduce((sum, bucket) => sum + bucket.n, 0);
  let label = selected.sort((a, b) => a.index - b.index).map((bucket, index) => {
    const text = clause(bucket, edited?.size ?? 0);
    if (index === 0 || bucket.kind === "other") return text;
    return tr(text, text.charAt(0).toLowerCase() + text.slice(1));
  }).join(tr("、", ", "));
  if (rest) label += tr(` 等 ${steps.length} 步`, `, +${rest} more`);
  const running = !finished && pending > 0;
  let ariaLabel = label;
  if (failed) ariaLabel += tr(`（${failed} 项失败）`, ` (${failed} failed)`);
  if (running) ariaLabel += tr(`（${pending} 项进行中）`, ` (${pending} running)`);
  return { label, ariaLabel, failed, pending, running, icon, activeSubagents: pending ? activeSubagentCount([{ type: "tools", steps }]) : 0 };
}
