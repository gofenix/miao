import { tr } from "../i18n";
import { checkClaudeModel } from "./claudeAdapter";
import { rejectAgyModel } from "./agyModel";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promptWithHandoff } from "../core/handoff";
import { list, obj, str, Stdio, type Frame } from "./stdio";
import type { AgentKind, RuntimeConnection, RuntimeObserver, RuntimeRequest } from "./types";
import { AGENT_DISPLAY } from "./runtimeSelection";

const commands = { pi: ["pi-acp"], codex: ["codex-acp"], claude: ["claude-agent-acp", "claude-code-acp"] };
const prefix = "acp:";

async function discover(kind: keyof typeof commands, env: NodeJS.ProcessEnv) {
  const windows = process.platform === "win32";
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).map(dir => dir.replace(/^"|"$/g, "")).filter(path.isAbsolute);
  for (const dir of new Set(dirs)) for (const name of commands[kind]) {
    for (const suffix of windows ? [".exe", ".cmd"] : [""]) {
      const file = path.join(dir, name + suffix);
      try {
        await access(file, windows ? constants.F_OK : constants.X_OK);
        if ((await stat(file)).isFile()) return file;
      } catch { /* Try the next executable on PATH. */ }
    }
  }
}

async function servers(file?: string) {
  if (!file) return [];
  const config = obj(JSON.parse(await readFile(file, "utf8")));
  return Object.entries(obj(config.mcpServers)).map(([name, server]) => {
    const { command, args, env } = obj(server);
    if (!str(command)) throw new Error(tr("目前只支持本机命令行方式接入协作工具。", "Miao only supports locally installed command-line tools."));
    return { name, command, args: args ?? [], env: Object.entries(obj(env)).map(([name, value]) => ({ name, value })) };
  });
}

function emitUpdate(update: Frame, observer: RuntimeObserver) {
  const type = update.sessionUpdate;
  if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
    const delta = str(obj(update.content).text);
    if (delta) observer.event({ type: type === "agent_message_chunk" ? "text" : "thinking", delta });
    return;
  }
  const id = str(update.toolCallId);
  if (!id || (type !== "tool_call" && type !== "tool_call_update")) return;
  if (type === "tool_call") observer.event({ type: "tool-start", id, name: str(update.title) || str(update.kind),
    summary: JSON.stringify(update.rawInput ?? {}) });
  if (type === "tool_call_update" && str(update.title) && update.status !== "completed" && update.status !== "failed")
    observer.event({ type: "status", label: str(update.title) });
  if (update.status === "completed" || update.status === "failed") {
    const output = update.rawOutput ?? update.content ?? "";
    observer.event({ type: "tool-end", id, failed: update.status === "failed",
      summary: typeof output === "string" ? output : JSON.stringify(output) });
  }
}

function supportsEagerMcp(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3]);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 26)));
}

function configValues(option?: Frame): Frame[] {
  return list(option?.options).flatMap(group => group.options
    ? list(group.options).map(item => ({ ...item, provider: str(item.provider) || group.provider }))
    : [group]);
}

function noteReadPrompt(call: Frame, note?: string): boolean {
  const name = call.name;
  const read = name === "mcp_miao-history_miao_note_read";
  if (!read && name !== "mcp_miao-history_miao_history_location") return false;
  if (!note || (call.title && call.title !== "Run " + name && call.title !== name)) return false;
  if (call.locations != null && (!Array.isArray(call.locations) || call.locations.length)) return false;
  return [call.rawInput, call.args].every(input => input == null ||
    (typeof input === "object" && !Array.isArray(input) && Object.entries(input).every(([key, value]) =>
      (key === "toolSummary" && typeof value === "string") ||
      (read && key === "offset" && Number.isSafeInteger(value) && value >= 0))));
}

function partnerLabel(kind: AgentKind): string {
  return kind === "pi" || kind === "claude" || kind === "codex" || kind === "agy" || kind === "opencode"
    ? AGENT_DISPLAY[kind] : tr("搭档", "Agent");
}

function stopReasonText(reason: string, label: string): string {
  if (reason === "cancelled") return tr("已停止", "Stopped");
  if (reason === "max_tokens" || reason === "length") return label + tr(" 本轮输出被截断。", " reached the output limit.");
  if (reason === "refusal") return label + tr(" 拒绝了这次请求。", " declined this request.");
  if (reason === "max_turn_requests") return label + tr(" 达到了本轮步数上限。", " reached the step limit for this turn.");
  return label + tr(" 回复未完成。", " did not finish responding.");
}

const TOOL_COPY: Record<string, [string, string]> = {
  read: ["读取文件", "Read a file"], write: ["写入文件", "Write a file"], edit: ["修改文件", "Edit a file"], bash: ["运行命令", "Run a command"], shell: ["运行命令", "Run a command"],
  grep: ["搜索内容", "Search file contents"], glob: ["查找文件", "Find files"], list: ["列出目录", "List directory contents"], find: ["查找文件", "Find files"], ls: ["列出目录", "List directory contents"],
  webfetch: ["获取网页", "Fetch a web page"], websearch: ["搜索网页", "Search the web"], fetch: ["获取网页", "Fetch a web page"],
  todowrite: ["更新待办", "Update tasks"], todoread: ["查看待办", "View tasks"],
  mcp_miao_history_miao_note_read: ["读取当前笔记", "Read the current note"],
  mcp_miao_history_miao_history_location: ["查看笔记位置", "Locate the note"],
  mcp_miao_history_miao_conversation_history: ["查询对话记录", "Search conversation history"],
  mcp_miao_history_miao_comment: ["留下评论", "Add a comment"],
  mcp_miao_history_miao_follow_up: ["安排跟进", "Schedule a follow-up"],
};

export type PermissionAsk = {
  agent: string;
  title: string;
  summary: string;
  raw: string;
};

export type ConfirmTool = (ask: PermissionAsk) => boolean | Promise<boolean>;

function describeAsk(kind: AgentKind, call: Frame, note?: string): PermissionAsk {
  const name = str(call.name);
  const title = str(call.title);
  const label = partnerLabel(kind);
  if (kind === "agy" && noteReadPrompt(call, note)) {
    if (name === "mcp_miao-history_miao_history_location") {
      return {
        agent: label, title: tr(`查看「${note}」的位置`, `Locate “${note}”`),
        summary: tr("获取笔记路径、选区位置和工具路径，不读取正文。", "Get the note path, selection position, and tool path without reading the note."),
        raw: JSON.stringify({ name, rawInput: call.rawInput, args: call.args, locations: call.locations }, null, 2)
      };
    }
    return {
      agent: label, title: tr(`读取「${note}」`, `Read “${note}”`),
      summary: tr("仅限读取，包含尚未保存的修改。", "Read only, including unsaved edits."),
      raw: JSON.stringify({ name, rawInput: call.rawInput, args: call.args, locations: call.locations }, null, 2)
    };
  }
  const key = (name || title).replace(/^Run\s+/i, "");
  const tool = key.toLowerCase().replace(/^mcp_miao-history_/, "mcp_miao_history_");
  const friendly = Object.hasOwn(TOOL_COPY, tool) ? tr(...TOOL_COPY[tool]!) : undefined;
  return {
    agent: label,
    title: friendly || title || name || label,
    summary: friendly
      ? tr(`${label} 想${friendly}。`, `${label} wants to ${friendly.toLowerCase()}.`)
      : tr(`${label} 请求执行一项操作。`, `${label} is requesting permission to perform an action.`),
    raw: JSON.stringify({ name: call.name, title: call.title, rawInput: call.rawInput, args: call.args, locations: call.locations }, null, 2)
  };
}

function pickAllowOption(options: Frame[]): string {
  return str(options.find(option => option.kind === "allow_once")?.optionId)
    || str(options.find(option => option.kind === "allow_always")?.optionId);
}

export class AcpRouter {
  constructor(private readonly confirmAgy?: ConfirmTool, private readonly confirmOpenCode?: ConfirmTool) {}

  private readonly io = new Stdio();
  readonly agy = this.direct("agy");
  readonly opencode = this.direct("opencode");
  private direct(kind: "agy" | "opencode"): RuntimeConnection {
    return {
      kind, acceptsSteering: false,
      run: (request, observer) => this.runAcp(kind, request, observer),
      stopAll: () => this.stopAll()
    };
  }
  private generation = 0;
  stopAll(): void { this.generation++; this.io.stopAll(); }

  async run(native: RuntimeConnection, request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    request.signal?.throwIfAborted();
    if (native.kind !== "agy") rejectAgyModel(request.model);
    // Other engines use ACP only for persisted legacy IDs.
    if (native.kind === "agy" || native.kind === "opencode" || !request.sessionId?.startsWith(prefix)) return native.run(request, observer);
    if (native.kind === "claude") await checkClaudeModel(request);
    return this.runAcp(native.kind, request, observer);
  }

  private async runAcp(kind: AgentKind, request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    request.signal?.throwIfAborted();
    let sessionId = request.sessionId?.slice(prefix.length);
    const label = partnerLabel(kind);
    if (request.sessionId != null && (!request.sessionId.startsWith(prefix) || !sessionId?.trim()))
      throw new Error(label + tr(" 的会话编号为空或格式无效。", " returned a missing or invalid session ID."));
    const generation = this.generation;
    const check = () => {
      if (generation !== this.generation || request.signal?.aborted) throw new DOMException(tr("已停止", "Stopped"), "AbortError");
    };
    let binary = request.binary;
    const direct = kind === "agy" || kind === "opencode";
    if (kind === "opencode") rejectAgyModel(request.model);
    if (!direct) {
      const adapter = await discover(kind, request.env ?? process.env);
      check();
      if (!adapter) throw new Error(tr(
        `找不到原会话所需的 ${label} 连接程序，请检查 ${commands[kind].join(" / ")}。`,
        `Could not find the ${label} adapter needed to resume this session. Check ${commands[kind].join(" / ")}.`
      ));
      binary = adapter;
    }

    const mcpServers = await servers(request.mcpConfigFile);
    const images = await Promise.all((request.images ?? []).map(async file => ({
      type: "image", data: (await readFile(file)).toString("base64"),
      mimeType: "image/" + path.extname(file).slice(1).toLowerCase().replace(/^jpg$/, "jpeg")
    })));
    check();
    // pi-acp 0.0.36 accepts MCP metadata but does not forward it to Pi.
    const tool = kind === "pi" && request.handoff && request.env?.MIAO_CONVERSATION
      ? 'node "$MIAO_HISTORY_CLI" conversation --query keyword' : undefined;
    const env = kind === "pi" ? { ...(request.env ?? process.env), PI_ACP_PI_COMMAND: request.binary } : request.env;
    let id = 1, prompting = false, denied = false, hasText = false;
    let pendingConfig: string | undefined;
    const settings = [["model", request.model], ["thought_level", request.thinking]] as const;
    let setting = 0;
    // Codex otherwise sends configuration warnings as assistant text, including on resume.
    const clientCapabilities = kind === "codex" ? { session: { notices: {} } } : {};
    const initial = { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: 1, clientCapabilities } };
    let startupInfo = "";
    // One outstanding request. Never replay on another transport after starting ACP.
    const args = direct ? ["acp"] : [];
    if (kind === "agy" && request.fullAccess) args.push("--dangerously-skip-permissions");
    const turn = { ...request, partner: label };
    await this.io.exchange<void>({ ...turn, binary, env }, args, initial, (frame, { send, done, started }) => {
      const call = (method: string, params: Frame) => send({ jsonrpc: "2.0", id: ++id, method, params });
      const finishPermission = (frameId: unknown, allow: boolean, optionId: string, live: boolean) => {
        if (live && !allow) denied = true;
        const outcome = allow ? { outcome: "selected", optionId } : { outcome: "cancelled" };
        send({ jsonrpc: "2.0", id: frameId, result: { outcome } });
      };
      if (frame.method) {
        if (frame.id != null) {
          if (frame.method !== "session/request_permission") {
            send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not supported" } });
            return;
          }
          const params = obj(frame.params);
          const active = (direct || request.fullAccess) && prompting && !request.signal?.aborted && generation === this.generation && params.sessionId === sessionId;
          const optionId = pickAllowOption(list(params.options));
          const toolCall = obj(params.toolCall);
          const confirm = kind === "opencode" ? this.confirmOpenCode : kind === "agy" ? this.confirmAgy : undefined;
          const ask = describeAsk(kind, toolCall, request.env?.MIAO_NOTE);
          const note = request.env?.MIAO_NOTE;
          const reading = kind === "agy" && noteReadPrompt(toolCall, note);
          if (!active || !optionId.trim()) {
            finishPermission(frame.id, false, optionId, !!active);
            return;
          }
          if (request.fullAccess) {
            // Full access grants even when the partner omitted a tool title or name.
            finishPermission(frame.id, true, optionId, true);
            return;
          }
          const decide = (ok: boolean) => finishPermission(frame.id, ok, optionId, true);
          const pending = reading || confirm
            ? confirm?.(ask)
            : false;
          if (pending && typeof (pending as Promise<boolean>).then === "function") {
            void Promise.resolve(pending).then(ok => {
              if (request.signal?.aborted || generation !== this.generation) decide(false);
              else decide(ok === true);
            }, () => decide(false));
            return;
          }
          decide(pending === true);
        } else if (prompting && frame.method === "session/update" && obj(frame.params).sessionId === sessionId) {
          const update = obj(obj(frame.params).update);
          // pi-acp echoes its exact startup banner (skills, extensions and upgrade notice)
          // in the first message chunk. Never match later text or filter by keywords.
          if (startupInfo && update.sessionUpdate === "agent_message_chunk") {
            const banner = startupInfo;
            startupInfo = "";
            if (obj(update.content).text === banner) return;
          }
          if (!hasText && update.sessionUpdate === "agent_message_chunk" && str(obj(update.content).text).trim()) hasText = true;
          emitUpdate(update, observer);
        }
        return;
      }
      if (frame.id !== id) return;
      if (frame.error) {
        const error = obj(frame.error);
        if (kind === "opencode" && /Free usage limit reached/i.test(str(error.message)))
          throw new Error(tr("OpenCode 免费额度已用尽，请稍后重试或选择其他模型（Free usage limit reached）。", "OpenCode has reached its free usage limit. Try again later or choose another model."));
        if (kind === "opencode" && error.code === -32000) throw new Error(tr("OpenCode 需要认证，请在终端检查 opencode auth login。", "OpenCode requires authentication. Run opencode auth login in your terminal."));
        if (kind === "agy" && error.code === -32000) throw new Error(tr("Antigravity 需要认证，请在终端检查 agy 登录状态。", "Antigravity requires authentication. Check your agy login in the terminal."));
        throw new Error(str(error.message) || label + tr(" 请求失败。", " request failed."));
      }
      const result = obj(frame.result);
      if (id === 1) {
        if (result.protocolVersion !== 1) throw new Error(label + tr(" 的连接方式不兼容。", " uses an incompatible protocol."));
        const caps = obj(result.agentCapabilities);
        if (images.length && !obj(caps.promptCapabilities).image) throw new Error(label + tr(" 目前不支持图片。", " does not support images."));
        const method = !sessionId ? "session/new" : obj(caps.sessionCapabilities).resume ? "session/resume"
          : caps.loadSession ? "session/load" : undefined;
        if (!method) throw new Error(label + tr(" 无法继续原会话。", " could not resume the session."));
        const params: Frame = { cwd: request.cwd, mcpServers };
        if (sessionId) params.sessionId = sessionId;
        if (kind === "agy" && mcpServers.some(server => server.name === "miao-history") &&
            supportsEagerMcp(str(obj(result.agentInfo).version))) {
          params._meta = { antigravity: { eagerMcpServers: ["miao-history"] } };
        }
        call(method, params);
        return;
      }
      if (prompting) {
        if (result.stopReason === "cancelled") throw new DOMException(tr("已停止", "Stopped"), "AbortError");
        if (result.stopReason !== "end_turn") throw new Error(stopReasonText(str(result.stopReason), label));
        if (denied && !hasText) throw new Error(tr(`未授权 ${label} 工具调用，本次没有收到回复。`, `The tool request from ${label} was denied. No reply was received.`));
        done();
        return;
      }
      if (id === 2) {
        sessionId ??= str(result.sessionId);
        if (!sessionId.trim()) throw new Error(tr(`未获得 ${label} 会话编号。`, `${label} did not return a session ID.`));
        if (kind === "pi") startupInfo = str(obj(obj(result._meta).piAcp).startupInfo);
      }
      // A model switch can change the available effort levels. Never reuse the prior list.
      const options = list(result.configOptions);
      // Effort responses may omit the model. Check the initial default before changing effort.
      if (kind !== "agy") {
        const model = options.find(item => (item.category ?? item.id) === "model");
        const models = obj(result.models);
        const current = str(model?.currentValue) || str(models.currentModelId);
        const target = !setting && request.model ? request.model : current;
        const selected = list(models.availableModels).find(item => item.modelId === target);
        const option = configValues(model).find(item => item.value === target);
        rejectAgyModel(target, str(selected?.provider) || str(option?.provider) || (current === target ? str(model?.provider) : ""));
      }
      if (setting > 0) {
        const [category, expected] = settings[setting - 1]!;
        const actual = pendingConfig
          ? options.find(item => item.id === pendingConfig)?.currentValue
          : obj(result.models).currentModelId;
        if (actual != null && actual !== expected)
          throw new Error(tr(
            `${label} 未应用所选${category === "model" ? "模型" : "思考强度"}：${expected}。`,
            `${label} did not apply the selected ${category === "model" ? "model" : "reasoning effort"}: ${expected}.`
          ));
      }
      while (setting < settings.length) {
        const [category, value] = settings[setting++]!;
        if (!value) continue;
        const option = options.find(item => (item.category ?? item.id) === category && item.type === "select");
        const models = obj(result.models);
        if (option?.currentValue === value || (category === "model" && models.currentModelId === value)) continue;
        const values = configValues(option);
        if (str(option?.id) && values.some(item => item.value === value)) {
          pendingConfig = str(option?.id);
          return call("session/set_config_option", { sessionId, configId: pendingConfig, value });
        }
        if (category === "model" && list(models.availableModels).some(item => item.modelId === value))
          return call("session/set_model", { sessionId, modelId: value });
        throw new Error(tr(
          `当前 ${label} 会话不支持所选${category === "model" ? "模型" : "思考强度"}：${value}。请重新选择或切换至默认配置。`,
          `This ${label} session does not support the selected ${category === "model" ? "model" : "reasoning effort"}: ${value}. Choose another option or use the default.`
        ));
      }
      prompting = true;
      started();
      call("session/prompt", { sessionId, prompt: [{ type: "text", text: promptWithHandoff(request, tool) }, ...images] });
      if (!request.scratch) observer.session(prefix + sessionId);
    });
    observer.event({ type: "completed" });
  }
}
