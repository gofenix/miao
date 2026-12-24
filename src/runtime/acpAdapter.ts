import { checkClaudeModel } from "./claudeAdapter";
import { rejectAgyModel } from "./agyModel";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promptWithHandoff } from "../core/handoff";
import { list, obj, str, Stdio, type Frame } from "./stdio";
import type { AgentKind, RuntimeConnection, RuntimeObserver, RuntimeRequest } from "./types";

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
    if (!str(command)) throw new Error("ACP 仅支持本地 stdio MCP 配置。");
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

type ConfirmTool = (title: string, details: string) => boolean;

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
    if (request.sessionId != null && (!request.sessionId.startsWith(prefix) || !sessionId?.trim()))
      throw new Error("ACP 会话 ID 为空或格式无效。");
    const generation = this.generation;
    const check = () => {
      if (generation !== this.generation || request.signal?.aborted) throw new DOMException("已停止", "AbortError");
    };
    let binary = request.binary;
    const direct = kind === "agy" || kind === "opencode";
    const label = kind === "opencode" ? "OpenCode" : "Antigravity";
    if (kind === "opencode") rejectAgyModel(request.model);
    if (!direct) {
      const adapter = await discover(kind, request.env ?? process.env);
      check();
      if (!adapter) throw new Error("找不到原会话的 ACP 适配器，请检查 " + commands[kind].join(" / ") + "。");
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
      ? 'node "$MIAO_HISTORY_CLI" conversation --query 关键词' : undefined;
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
    await this.io.exchange<void>({ ...request, binary, env }, args, initial, (frame, { send, done, started }) => {
      const call = (method: string, params: Frame) => send({ jsonrpc: "2.0", id: ++id, method, params });
      if (frame.method) {
        if (frame.id != null) {
          if (frame.method !== "session/request_permission") {
            send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not supported" } });
            return;
          }
          const params = obj(frame.params);
          const active = (direct || request.fullAccess) && prompting && !request.signal?.aborted && generation === this.generation && params.sessionId === sessionId;
          const optionId = list(params.options).find(option => option.kind === "allow_once")?.optionId;
          const { title, name, rawInput, args, locations } = obj(params.toolCall);
          const confirm = kind === "opencode" ? this.confirmOpenCode : this.confirmAgy;
          const toolName = str(title) || str(name);
          const note = request.env?.MIAO_NOTE;
          const reading = kind === "agy" && noteReadPrompt(obj(params.toolCall), note);
          const allow = active && str(optionId).trim() && (kind !== "opencode" || toolName.trim()) &&
            (request.fullAccess ? !!toolName.trim() : reading
              ? name === "mcp_miao-history_miao_history_location"
                ? confirm?.("查看「" + note + "」的位置", "获取笔记路径、选区位置和工具路径，不读取正文。")
                : confirm?.("读取「" + note + "」", "仅限读取，包含尚未保存的修改。")
              : confirm?.(toolName || label, JSON.stringify({ name, rawInput, args, locations }, null, 2))) === true;
          if (active && !allow) denied = true;
          const outcome = allow ? { outcome: "selected", optionId } : { outcome: "cancelled" };
          send({ jsonrpc: "2.0", id: frame.id, result: { outcome } });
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
          throw new Error("OpenCode 免费额度已用尽，请稍后重试或选择其他模型（Free usage limit reached）。");
        if (kind === "opencode" && error.code === -32000) throw new Error("OpenCode 需要认证，请在终端检查 opencode auth login。");
        if (kind === "agy" && error.code === -32000) throw new Error("Antigravity 需要认证，请在终端检查 agy 登录状态。");
        throw new Error(str(error.message) || "ACP 请求失败。");
      }
      const result = obj(frame.result);
      if (id === 1) {
        if (result.protocolVersion !== 1) throw new Error("ACP 协议版本不兼容。");
        const caps = obj(result.agentCapabilities);
        if (images.length && !obj(caps.promptCapabilities).image) throw new Error("此 ACP 适配器不支持图片。");
        const method = !sessionId ? "session/new" : obj(caps.sessionCapabilities).resume ? "session/resume"
          : caps.loadSession ? "session/load" : undefined;
        if (!method) throw new Error("此 ACP 适配器不支持继续原会话。");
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
        if (result.stopReason === "cancelled") throw new DOMException("已停止", "AbortError");
        if (result.stopReason !== "end_turn") throw new Error("ACP 回复未完成：" + str(result.stopReason));
        if (denied && !hasText) throw new Error("未授权 " + label + " 工具调用，本次没有收到回复。");
        done();
        return;
      }
      if (id === 2) {
        sessionId ??= str(result.sessionId);
        if (!sessionId.trim()) throw new Error("未获得 ACP 会话 ID。");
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
          throw new Error("ACP 未应用所选" + (category === "model" ? "模型" : "思考强度") + "：" + expected + "。");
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
        throw new Error("当前 ACP 会话不支持所选" +
          (category === "model" ? "模型" : "思考强度") + "：" + value + "。请重新选择或切换至 CLI 默认。");
      }
      prompting = true;
      started();
      call("session/prompt", { sessionId, prompt: [{ type: "text", text: promptWithHandoff(request, tool) }, ...images] });
      if (!request.scratch) observer.session(prefix + sessionId);
    });
    observer.event({ type: "completed" });
  }
}
