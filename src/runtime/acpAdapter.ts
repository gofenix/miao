import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promptWithHandoff } from "../core/handoff";
import { list, obj, str, Stdio, type Frame } from "./stdio";
import type { AgentKind, RuntimeConnection, RuntimeObserver, RuntimeRequest } from "./types";

const commands = { pi: ["pi-acp"], codex: ["codex-acp"], claude: ["claude-agent-acp", "claude-code-acp"] };
const prefix = "acp:";

async function discover(kind: AgentKind, env: NodeJS.ProcessEnv) {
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
  if (update.status === "completed" || update.status === "failed") {
    const output = update.rawOutput ?? update.content ?? "";
    observer.event({ type: "tool-end", id, failed: update.status === "failed",
      summary: typeof output === "string" ? output : JSON.stringify(output) });
  }
}

// Apply only advertised selections. Model changes may replace the available effort levels.
function selection(options: Frame[], category: string, value?: string) {
  const option = options.find(item => (item.category ?? item.id) === category && item.type === "select");
  if (!value || !option || option.currentValue === value) return;
  const values = list(option.options).flatMap(item => item.options ? list(item.options) : [item]);
  if (values.some(item => item.value === value)) return { configId: option.id, value };
}

export class AcpRouter {
  private readonly io = new Stdio();
  private generation = 0;
  stopAll(): void { this.generation++; this.io.stopAll(); }

  async run(native: RuntimeConnection, request: RuntimeRequest, observer: RuntimeObserver): Promise<void> {
    request.signal?.throwIfAborted();
    if (request.sessionId && !request.sessionId.startsWith(prefix)) return native.run(request, observer);
    const generation = this.generation;
    const check = () => {
      if (generation !== this.generation || request.signal?.aborted) throw new DOMException("已停止", "AbortError");
    };
    const binary = await discover(native.kind, request.env ?? process.env);
    check();
    if (!binary) {
      if (request.sessionId) throw new Error("找不到原会话的 ACP 适配器，请检查 " + commands[native.kind].join(" / ") + "。");
      return native.run(request, observer);
    }

    const mcpServers = request.summaryOnly ? [] : await servers(request.mcpConfigFile);
    const images = await Promise.all((request.images ?? []).map(async file => ({
      type: "image", data: (await readFile(file)).toString("base64"),
      mimeType: "image/" + path.extname(file).slice(1).toLowerCase().replace(/^jpg$/, "jpeg")
    })));
    check();
    let sessionId = request.sessionId?.slice(prefix.length);
    if (request.sessionId && !sessionId) throw new Error("ACP 会话 ID 为空。");
    // pi-acp 0.0.36 accepts MCP metadata but does not forward it to Pi.
    const tool = native.kind === "pi" && request.handoff && request.env?.MIAO_CONVERSATION
      ? 'node "$MIAO_HISTORY_CLI" conversation --query 关键词' : undefined;
    const env = native.kind === "pi" ? { ...(request.env ?? process.env), PI_ACP_PI_COMMAND: request.binary } : request.env;
    let id = 1, prompting = false;
    let options: Frame[] = [];
    const settings = [["model", request.model], ["thought_level", request.thinking]] as const;
    let setting = 0;
    // Codex otherwise sends configuration warnings as assistant text, including on resume.
    const clientCapabilities = native.kind === "codex" ? { session: { notices: {} } } : {};
    const initial = { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: 1, clientCapabilities } };
    let startupInfo = "";
    // One outstanding request. Never replay on another transport after starting ACP.
    const fallback = await this.io.exchange<boolean>({ ...request, binary, env }, [], initial, (frame, { send, done }) => {
      const call = (method: string, params: Frame) => send({ jsonrpc: "2.0", id: ++id, method, params });
      if (frame.method) {
        if (frame.id != null) {
          const response = frame.method === "session/request_permission"
            ? { result: { outcome: { outcome: "cancelled" } } }
            : { error: { code: -32601, message: "Method not supported" } };
          send({ jsonrpc: "2.0", id: frame.id, ...response });
        } else if (prompting && frame.method === "session/update" && obj(frame.params).sessionId === sessionId) {
          const update = obj(obj(frame.params).update);
          // pi-acp echoes its exact startup banner (skills, extensions and upgrade notice)
          // in the first message chunk. Never match later text or filter by keywords.
          if (startupInfo && update.sessionUpdate === "agent_message_chunk") {
            const banner = startupInfo;
            startupInfo = "";
            if (obj(update.content).text === banner) return;
          }
          emitUpdate(update, observer);
        }
        return;
      }
      if (frame.id !== id) return;
      if (frame.error) throw new Error(str(obj(frame.error).message) || "ACP 请求失败。");
      const result = obj(frame.result);
      if (id === 1) {
        if (result.protocolVersion !== 1) throw new Error("ACP 协议版本不兼容。");
        const caps = obj(result.agentCapabilities);
        if (!sessionId && !obj(caps.sessionCapabilities).resume && !caps.loadSession) return done(true);
        if (images.length && !obj(caps.promptCapabilities).image) throw new Error("此 ACP 适配器不支持图片。");
        const method = !sessionId ? "session/new" : obj(caps.sessionCapabilities).resume ? "session/resume"
          : caps.loadSession ? "session/load" : undefined;
        if (!method) throw new Error("此 ACP 适配器不支持继续原会话。");
        call(method, { cwd: request.cwd, mcpServers, ...(sessionId ? { sessionId } : {}) });
        return;
      }
      if (prompting) {
        if (result.stopReason === "cancelled") throw new DOMException("已停止", "AbortError");
        if (result.stopReason !== "end_turn") throw new Error("ACP 回复未完成：" + str(result.stopReason));
        done(false);
        return;
      }
      if (id === 2) {
        if (native.kind === "pi") startupInfo = str(obj(obj(result._meta).piAcp).startupInfo);
        sessionId ??= str(result.sessionId);
        if (!sessionId) throw new Error("未获得 ACP 会话 ID。");
      }
      if (result.configOptions) options = list(result.configOptions);
      while (setting < settings.length) {
        const [category, value] = settings[setting++]!;
        const choice = selection(options, category, value);
        if (choice) return call("session/set_config_option", { sessionId, ...choice });
        const models = obj(result.models);
        if (category === "model" && value && models.currentModelId !== value &&
            list(models.availableModels).some(item => item.modelId === value))
          return call("session/set_model", { sessionId, modelId: value });
      }
      prompting = true;
      call("session/prompt", { sessionId, prompt: [{ type: "text", text: promptWithHandoff(request, tool) }, ...images] });
      if (!request.scratch) observer.session(prefix + sessionId);
    });
    if (fallback) {
      check();
      return native.run(request, observer);
    }
    observer.event({ type: "completed" });
  }
}
