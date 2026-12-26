import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n";
import { AcpRouter } from "../src/runtime/acpAdapter";
import { Stdio, type Frame } from "../src/runtime/stdio";
import type { RuntimeConnection, RuntimeRequest } from "../src/runtime/types";
import { promptWithHandoff } from "../src/core/handoff";

const router = new AcpRouter();
const native: RuntimeConnection = { kind: "codex", acceptsSteering: true, run: vi.fn(), stopAll: vi.fn() };
const observer = { session: vi.fn(), event: vi.fn() };
let cwd: string, request: RuntimeRequest;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "miao-acp-test-"));
  request = { cwd, binary: "codex", env: { PATH: cwd }, prompt: "hello", handoff: "summary", sessionId: "acp:x" };
  await writeFile(path.join(cwd, process.platform === "win32" ? "codex-acp.exe" : "codex-acp"), "", { mode: 0o700 });
});
afterEach(async () => {
  setLanguage("zh");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

function exchange(caps: Frame, run: (send: (frame: Frame) => void, calls: Frame[]) => void, directVersion?: string, fullAgy = false) {
  vi.spyOn(Stdio.prototype, "exchange").mockImplementation(async (_, args, initial, handle) => {
    expect(args).toEqual(fullAgy ? ["acp", "--dangerously-skip-permissions"] : directVersion ? ["acp"] : []);
    expect(initial).toMatchObject({ method: "initialize", params: { protocolVersion: 1 } });
    const calls: Frame[] = [];
    const channel = { send: (frame: Frame) => calls.push(frame), done: vi.fn(), started: vi.fn() };
    const receive = (frame: Frame) => handle(frame, channel);
    receive({ id: 1, result: { protocolVersion: 1, agentCapabilities: caps, agentInfo: { version: directVersion } } });
    expect(channel.started).not.toHaveBeenCalled();
    run(receive, calls);
    expect(channel.started).toHaveBeenCalledOnce();
    expect(channel.done).toHaveBeenCalledOnce();
    return channel.done.mock.calls[0]![0];
  });
}

it.each(["pi", "claude", "codex"] as const)("uses native %s for new sessions even when ACP is installed", async kind => {
  const command = kind === "claude" ? "claude-agent-acp" : kind + "-acp";
  await writeFile(path.join(cwd, command + (process.platform === "win32" ? ".exe" : "")), "", { mode: 0o700 });
  const stdio = vi.spyOn(Stdio.prototype, "exchange").mockRejectedValue(new Error("unexpected ACP request"));
  const connection = { ...native, kind };
  const fresh = { ...request, binary: kind, sessionId: undefined };
  const turns = [fresh, { ...fresh, scratch: true }, { ...fresh, sessionId: "native" }];
  for (const turn of turns) await router.run(connection, turn, observer);
  expect(native.run).toHaveBeenCalledTimes(turns.length);
  turns.forEach((turn, index) => expect(native.run).toHaveBeenNthCalledWith(index + 1, turn, observer));
  expect(stdio).not.toHaveBeenCalled();
});

it("rejects missing or invalid legacy ACP sessions without native replay", async () => {
  request.env = { PATH: "" };
  await expect(router.run(native, request, observer)).rejects.toThrow("找不到");
  await expect(router.run(native, { ...request, sessionId: "acp:" }, observer)).rejects.toThrow("会话编号为空");
  expect(native.run).not.toHaveBeenCalled();
});

it("rejects adapters that cannot continue a legacy session", async () => {
  exchange({}, () => { throw new Error("unexpected session call"); });
  await expect(router.run(native, request, observer)).rejects.toThrow("无法继续原会话");
  expect(native.run).not.toHaveBeenCalled();
});

it.each(["resume", "load"])("uses session/%s without replaying historical updates or granting permissions", async mode => {
  exchange(mode === "load" ? { loadSession: true } : { sessionCapabilities: { resume: {} }, loadSession: true }, (receive, calls) => {
    expect(calls[0]).toMatchObject({ method: "session/" + mode, params: { sessionId: "x", cwd, mcpServers: [] } });
    const update = (sessionUpdate: string, data: Frame) =>
      receive({ method: "session/update", params: { sessionId: "x", update: { sessionUpdate, ...data } } });
    update("agent_message_chunk", { content: { text: "past" } });
    receive({ id: 2, result: {} });
    expect(calls[1]).toMatchObject({ method: "session/prompt", params: { sessionId: "x", prompt: [{ text: promptWithHandoff(request) }] } });
    receive({ id: 3, method: "session/request_permission" });
    expect(calls[2]).toMatchObject({ id: 3, result: { outcome: { outcome: "cancelled" } } });
    update("agent_thought_chunk", { content: { text: "think" } });
    update("tool_call", { toolCallId: "t", title: "read" });
    update("tool_call_update", { toolCallId: "t", status: "completed" });
    update("agent_message_chunk", { content: { text: "new" } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  });
  await router.run(native, { ...request, sessionId: "acp:x" }, observer);
  expect(observer.session).toHaveBeenCalledWith("acp:x");
  expect(observer.event.mock.calls.map(([event]) => event.type)).toEqual(["thinking", "tool-start", "tool-end", "text", "completed"]);
});

it("binds stdio MCP, negotiates model and thought options, and sends images once", async () => {
  const mcpConfigFile = path.join(cwd, "mcp.json"), image = path.join(cwd, "a.png");
  await writeFile(mcpConfigFile, JSON.stringify({ mcpServers: { history: { command: "node", args: ["file"], env: { KEY: "val" } } } }));
  await writeFile(image, "abc");
  exchange({ loadSession: true, promptCapabilities: { image: true } }, (receive, calls) => {
    expect(calls[0]).toMatchObject({ method: "session/load", params: { sessionId: "x", mcpServers: [
      { name: "history", command: "node", args: ["file"], env: [{ name: "KEY", value: "val" }] }
    ] } });
    const option = (category: string, value: string) => ({ id: category, category, type: "select", options: [{ value }] });
    receive({ id: 2, result: { sessionId: "x", configOptions: [option("model", "m")] } });
    expect(calls[1]).toMatchObject({ method: "session/set_config_option", params: { configId: "model", value: "m" } });
    receive({ id: 3, result: { configOptions: [option("thought_level", "high")] } });
    expect(calls[2]).toMatchObject({ params: { configId: "thought_level", value: "high" } });
    receive({ id: 4, result: {} });
    expect(calls[3]).toMatchObject({ method: "session/prompt", params: { prompt: [
      { type: "text" }, { type: "image", mimeType: "image/png", data: "YWJj" }
    ] } });
    receive({ id: 5, result: { stopReason: "end_turn" } });
  });
  await router.run(native, { ...request, mcpConfigFile, images: [image], model: "m", thinking: "high" }, observer);
  expect(observer.session).toHaveBeenCalledWith("acp:x");
});

it("never retries an ACP prompt after an error", async () => {
  exchange({ loadSession: true }, receive => {
    receive({ id: 2, result: { sessionId: "x" } });
    receive({ id: 3, error: { message: "failure" } });
  });
  await expect(router.run(native, request, observer)).rejects.toThrow("failure");
  expect(native.run).not.toHaveBeenCalled();
});

it.each([true, false])("uses Pi's configured binary and only mentions local history on a handoff (%s)", async handoff => {
  const name = process.platform === "win32" ? "pi-acp.exe" : "pi-acp";
  await writeFile(path.join(cwd, name), "", { mode: 0o700 });
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: {} });
    const text = (calls[1]!.params as { prompt: { text: string }[] }).prompt[0]!.text;
    if (handoff) {
      expect(text).toContain('node "$MIAO_HISTORY_CLI" conversation --query keyword');
      expect(text).not.toContain("miao_conversation_history");
      expect(text).not.toContain("secret.json");
    } else expect(text).toBe(request.prompt);
    receive({ id: 3, result: { stopReason: "end_turn" } });
  });
  await router.run({ ...native, kind: "pi" }, { ...request, binary: "/custom/pi", sessionId: "acp:pi", handoff: handoff ? "summary" : undefined,
    env: { ...request.env, MIAO_CONVERSATION: "secret.json", MIAO_HISTORY_CLI: "local.cjs" } }, observer);
  expect(vi.mocked(Stdio.prototype.exchange).mock.calls[0]![0].env?.PI_ACP_PI_COMMAND).toBe("/custom/pi");
});

it.skipIf(process.platform === "win32").each(["legacy", "opencode"])("aborts an active %s worker without replay", async kind => {
  await writeFile(path.join(cwd, "codex-acp"), `#!${process.execPath}
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {method,id}=JSON.parse(line);
 if(method==="initialize") console.log(JSON.stringify({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}}));
 if(method==="session/load") console.log(JSON.stringify({id,result:{sessionId:"x"}}));
});
`);
  const controller = new AbortController();
  const onWaiting = vi.fn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  observer.session.mockImplementationOnce(() => {
    vi.advanceTimersByTime(360_001);
    if (kind === "opencode") router.opencode.stopAll();
    else controller.abort();
  });
  await expect(router.run(kind === "opencode" ? router.opencode : native,
    { ...request, binary: path.join(cwd, "codex-acp"), onWaiting, signal: controller.signal }, observer)).rejects.toHaveProperty("name", "AbortError");
  expect(onWaiting.mock.calls).toEqual([[true], [false]]);
  expect(native.run).not.toHaveBeenCalled();
});

it("keeps Codex configuration notices out of replies", async () => {
  exchange({ sessionCapabilities: { resume: {} } }, receive => {
    receive({ id: 2, result: {} });
    const update = (data: Frame) => receive({ method: "session/update", params: { sessionId: "x", update: data } });
    update({ sessionUpdate: "notice", severity: "warning", title: "Codex is ignoring 1 unrecognized configuration setting." });
    update({ sessionUpdate: "notice", severity: "warning", title: "Under-development features enabled: chronicle." });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Warning: keep this answer" } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  });
  await router.run(native, request, observer);
  expect(vi.mocked(Stdio.prototype.exchange).mock.calls[0]![2].params).toMatchObject({
    clientCapabilities: { session: { notices: {} } }
  });
  expect(observer.event.mock.calls).toEqual([[{ type: "text", delta: "Warning: keep this answer" }], [{ type: "completed" }]]);
});

it.each(["pi v1.6.0\n---\n\n## Skills\n- /private/skill\n\n## Extensions\n- /private/ext\n", "New version available: v1.10.0\n"])(
  "drops only Pi's advertised first banner chunk", async startupInfo => {
    await writeFile(path.join(cwd, process.platform === "win32" ? "pi-acp.exe" : "pi-acp"), "", { mode: 0o700 });
    exchange({ loadSession: true }, receive => {
      receive({ id: 2, result: { sessionId: "x", _meta: { piAcp: { startupInfo } } } });
      for (const text of [startupInfo, "收到", startupInfo]) {
        receive({ method: "session/update", params: { sessionId: "x",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      }
      receive({ id: 3, result: { stopReason: "end_turn" } });
    });
    await router.run({ ...native, kind: "pi" }, request, observer);
    expect(observer.event.mock.calls).toEqual([[{ type: "text", delta: "收到" }],
      [{ type: "text", delta: startupInfo }], [{ type: "completed" }]]);
  }
);

it("starts agy acp directly, configures the advertised model and effort, and persists only the returned session", async () => {
  const mcpConfigFile = path.join(cwd, "mcp.json");
  await writeFile(mcpConfigFile, JSON.stringify({ mcpServers: { "miao-history": { command: "node" } } }));
  const binary = path.join(cwd, "custom-agy");
  const input = { ...request, sessionId: undefined, mcpConfigFile, binary, model: "gemini-4-carbon", thinking: "low" };
  exchange({ sessionCapabilities: { resume: {} } }, (receive, calls) => {
    expect(calls[0]).toMatchObject({ method: "session/new", params: { cwd, mcpServers: [{ name: "miao-history" }],
      _meta: { antigravity: { eagerMcpServers: ["miao-history"] } } } });
    expect(calls[0]!.params).not.toHaveProperty("sessionId");
    const option = (id: string, value: string) => ({ id, category: id, type: "select", options: [{ value }] });
    receive({ id: 2, result: { sessionId: "fresh", configOptions: [option("model", input.model)] } });
    expect(calls[1]).toMatchObject({ method: "session/set_config_option", params: { sessionId: "fresh", configId: "model", value: input.model } });
    receive({ id: 3, result: { configOptions: [option("thought_level", input.thinking)] } });
    expect(calls[2]).toMatchObject({ method: "session/set_config_option", params: { configId: "thought_level", value: "low" } });
    receive({ id: 4, result: {} });
    expect(calls[3]).toMatchObject({ method: "session/prompt", params: { sessionId: "fresh", prompt: [{ text: promptWithHandoff(input) }] } });
    receive({ id: 200, method: "session/request_permission" });
    expect(calls[4]).toMatchObject({ id: 200, result: { outcome: { outcome: "cancelled" } } });
    receive({ id: 5, result: { stopReason: "end_turn" } });
  }, "1.6.1");
  expect(router.agy.acceptsSteering).toBe(false);
  await router.run(router.agy, input, observer);
  expect(vi.mocked(Stdio.prototype.exchange).mock.calls[0]![0].binary).toBe(binary);
  expect(observer.session).toHaveBeenCalledWith("acp:fresh");
});

it.each([
  ["1.5.25", "load", false],
  ["1.5.26", "resume", true],
  ["1.6.1", "load", true]
] as const)("gates eager history loading on agy %s during %s", async (version, method, eager) => {
  const mcpConfigFile = path.join(cwd, "mcp.json");
  await writeFile(mcpConfigFile, JSON.stringify({ mcpServers: { "miao-history": { command: "node" } } }));
  exchange(method === "resume" ? { sessionCapabilities: { resume: {} } } : { loadSession: true }, (receive, calls) => {
    expect(calls[0]).toMatchObject({ method: "session/" + method, params: { sessionId: "x" } });
    if (eager) expect(calls[0]!.params).toMatchObject({ _meta: { antigravity: { eagerMcpServers: ["miao-history"] } } });
    else expect(calls[0]!.params).not.toHaveProperty("_meta");
    receive({ id: 2, result: {} });
    expect(calls[1]).toMatchObject({ method: "session/prompt", params: { sessionId: "x" } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, version);
  await router.run(router.agy, { ...request, mcpConfigFile }, observer);
  expect(observer.session).toHaveBeenCalledWith("acp:x");
});

it("never starts a new agy session on a failed resume", async () => {
  exchange({ loadSession: true }, (receive, calls) => {
    expect(calls[0]!.params).toEqual({ sessionId: "x", cwd, mcpServers: [] });
    receive({ id: 2, error: { code: -32000, message: "Authentication required" } });
  }, "1.6.1");
  await expect(router.run(router.agy, request, observer)).rejects.toThrow("认证");
  expect(Stdio.prototype.exchange).toHaveBeenCalledOnce();
  expect(observer.session).not.toHaveBeenCalled();
});

it("rejects foreign agy IDs and missing new session IDs before prompting", async () => {
  exchange({}, (receive, calls) => {
    expect(calls[0]).toMatchObject({ method: "session/new", params: { cwd, mcpServers: [] } });
    expect(calls[0]!.params).not.toHaveProperty("_meta");
    receive({ id: 2, result: {} });
  }, "1.6.1");
  await expect(router.run(router.agy, { ...request, sessionId: "old" }, observer)).rejects.toThrow("格式无效");
  expect(Stdio.prototype.exchange).not.toHaveBeenCalled();
  await expect(router.run(router.agy, { ...request, sessionId: undefined }, observer)).rejects.toThrow("会话编号");
  expect(observer.session).not.toHaveBeenCalled();
});

const permission = {
  id: 201, method: "session/request_permission",
  params: { sessionId: "x", toolCall: { name: "read", title: "Run read", rawInput: { file: "a.md" },
    args: { lines: 4 }, locations: [{ path: "a.md" }] },
    options: [{ kind: "allow_always", optionId: "always" }, { kind: "allow_once", optionId: "single" }] }
};
const cancelled = { result: { outcome: { outcome: "cancelled" } } };

it("asks once per active agy tool request and preserves the answer after a later denial", async () => {
  const confirm = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const acp = new AcpRouter(confirm);
  exchange({ loadSession: true }, (receive, calls) => {
    receive(permission);
    expect(calls.at(-1)).toMatchObject(cancelled);
    receive({ id: 2, result: {} });
    receive({ ...permission, params: { ...permission.params, sessionId: "other" } });
    expect(calls.at(-1)).toMatchObject(cancelled);
    receive({ ...permission, params: { ...permission.params, options: permission.params.options.slice(0, 1) } });
    expect(calls.at(-1)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "always" } } });
    receive(permission);
    expect(calls.at(-1)).toMatchObject(cancelled);
    receive({ ...permission, id: 202 });
    expect(calls.at(-1)).toMatchObject(cancelled);
    receive({ method: "session/update", params: { sessionId: "x",
      update: { sessionUpdate: "agent_message_chunk", content: { text: "已停止读取" } } } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, "1.6.1");
  await acp.run(acp.agy, request, observer);
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(confirm.mock.calls[0]![0]).toMatchObject({ title: "读取文件", agent: "Antigravity" });
  expect(confirm.mock.calls[0]![0].raw).toContain("a.md");
});

it.each(["denied", "missing", "legacy"])("cancels %s permission without silently completing an empty agy reply", async mode => {
  const confirm = vi.fn(() => false);
  const acp = new AcpRouter(mode === "missing" ? undefined : confirm);
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: {} });
    receive(permission);
    expect(calls.at(-1)).toMatchObject(cancelled);
    receive({ method: "session/update", params: { sessionId: "x",
      update: { sessionUpdate: "agent_thought_chunk", content: { text: "thinking" } } } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, mode === "legacy" ? undefined : "1.6.1");
  const turn = acp.run(mode === "legacy" ? native : acp.agy, request, observer);
  if (mode === "legacy") await turn;
  else await expect(turn).rejects.toThrow("未授权 Antigravity 工具调用");
  expect(confirm).toHaveBeenCalledTimes(mode === "denied" ? 1 : 0);
});

it.each(["agy", "legacy"])("rejects explicit selections before prompting when %s cannot apply them", async kind => {
  const runtime = kind === "agy" ? router.agy : native;
  exchange({ loadSession: true }, receive => {
    receive({ id: 2, result: {} });
  }, kind === "agy" ? "1.6.1" : undefined);
  await expect(router.run(runtime, { ...request, model: "missing" }, observer)).rejects.toThrow("默认配置");
  expect(observer.session).not.toHaveBeenCalled();
});

it("checks thought levels against the new model and rejects conflicting acknowledgements", async () => {
  const model = { id: "family", category: "model", type: "select", options: [{ value: "carbon" }] };
  const level = { id: "thought_level", type: "select", options: [{ value: "xhigh" }] };
  const input = { ...request, model: "carbon", thinking: "xhigh" };
  for (const currentValue of ["neon", "carbon"]) {
    exchange({ loadSession: true }, (receive, calls) => {
      receive({ id: 2, result: { configOptions: [model, level] } });
      expect(calls[1]).toMatchObject({ method: "session/set_config_option", params: { configId: "family", value: "carbon" } });
      receive({ id: 3, result: { configOptions: [{ ...model, currentValue }, { ...level, options: [] }] } });
    }, "1.6.1");
    await expect(router.run(router.agy, input, observer)).rejects.toThrow(currentValue === "neon" ? "未应用所选模型" : "思考强度");
    expect(observer.session).not.toHaveBeenCalled();
  }
});

it("accepts an active model and effort even if absent from the selectable options", async () => {
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: { models: { currentModelId: "active" },
      configOptions: [{ id: "thought_level", type: "select", currentValue: "low" }] } });
    expect(calls[1]).toMatchObject({ method: "session/prompt" });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, "1.6.1");
  await router.run(router.agy, { ...request, model: "active", thinking: "low" }, observer);
});

it("keeps the legacy set_model fallback when the session advertises a matching ID", async () => {
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: { models: { currentModelId: "old", availableModels: [{ modelId: "new" }] } } });
    expect(calls[1]).toMatchObject({ method: "session/set_model", params: { sessionId: "x", modelId: "new" } });
    receive({ id: 3, result: {} });
    expect(calls[2]).toMatchObject({ method: "session/prompt", params: { sessionId: "x" } });
    receive({ id: 4, result: { stopReason: "end_turn" } });
  });
  await router.run(native, { ...request, model: "new" }, observer);
});

it("blocks explicit AGY routes before legacy ACP launch or prompt, allowing them on Antigravity", async () => {
  const input = { ...request, model: "agy-cli/gemini" };
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: { models: { currentModelId: input.model } } });
    expect(calls[1]).toMatchObject({ method: "session/prompt" });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, "1.6.1");
  for (const kind of ["pi", "claude", "codex"] as const)
    await expect(router.run({ ...native, kind }, input, observer)).rejects.toThrow("Antigravity");
  expect(Stdio.prototype.exchange).not.toHaveBeenCalled();
  await router.run(router.agy, input, observer);
});

it("checks the resumed ACP default before sending a prompt", async () => {
  exchange({ loadSession: true }, receive => {
    receive({ id: 2, result: { configOptions: [{ id: "model", currentValue: "agy-cli/claude" }] } });
  });
  await expect(router.run(native, request, observer)).rejects.toThrow("Antigravity");
  expect(observer.session).not.toHaveBeenCalled();
});

it("checks the legacy ACP model even when an effort change would replace the option list", async () => {
  exchange({ loadSession: true }, receive => {
    receive({ id: 2, result: {
      models: { currentModelId: "agy-cli/opus" },
      configOptions: [{ id: "thought_level", type: "select", options: [{ value: "high" }] }]
    } });
  });
  await expect(router.run(native, { ...request, thinking: "high" }, observer)).rejects.toThrow("Antigravity");
});

it("rejects a legacy ACP provider even when the selected model ID itself is unqualified", async () => {
  exchange({ loadSession: true }, receive => {
    receive({ id: 2, result: { models: { currentModelId: "gemini", availableModels: [
      { modelId: "gemini", provider: "google-antigravity" }
    ] } } });
  });
  await expect(router.run(native, { ...request, model: "gemini" }, observer)).rejects.toThrow("Antigravity");
});

it.each(["group", "item"])("rejects the AGY provider on a grouped legacy ACP %s before selection", async source => {
  exchange({ loadSession: true }, receive => {
    receive({ id: 2, result: { configOptions: [{
      id: "model", type: "select", currentValue: "other", options: [{
        provider: source === "group" ? "agy-cli" : undefined,
        options: [{ value: "gemini", provider: source === "item" ? "agy-cli" : undefined }]
      }]
    }] } });
  });
  await expect(router.run(native, { ...request, model: "gemini" }, observer)).rejects.toThrow("Antigravity");
});

it("runs OpenCode directly with MCP, refreshed effort options, and only explicit one-time approvals", async () => {
  const mcpConfigFile = path.join(cwd, "mcp.json");
  await writeFile(mcpConfigFile, JSON.stringify({ mcpServers: { "miao-history": { command: "node" } } }));
  const confirm = vi.fn(() => true), agy = vi.fn(), acp = new AcpRouter(agy, confirm);
  const input = { ...request, binary: "/custom/opencode", sessionId: undefined, mcpConfigFile, model: "openai/gpt-5.2", thinking: "high" };
  const model = { id: "model", category: "model", type: "select", options: [{ value: input.model }] };
  const effort = { id: "effort", category: "thought_level", type: "select", options: [{ value: "high" }] };
  exchange({ sessionCapabilities: { resume: {} } }, (receive, calls) => {
    expect(calls[0]).toEqual({ id: 2, jsonrpc: "2.0", method: "session/new", params: {
      cwd, mcpServers: [{ name: "miao-history", command: "node", args: [], env: [] }]
    } });
    receive({ id: 2, result: { sessionId: "x", configOptions: [model] } });
    expect(calls[1]).toMatchObject({ method: "session/set_config_option", params: { configId: "model", value: input.model } });
    const selected = { ...model, currentValue: input.model };
    receive({ id: 3, result: { configOptions: [selected, { ...effort, currentValue: "default" }] } });
    expect(calls[2]).toMatchObject({ method: "session/set_config_option", params: { configId: "effort", value: "high" } });
    receive({ id: 4, result: { configOptions: [selected, { ...effort, currentValue: "high" }] } });
    expect(calls[3]!.params).toEqual({ sessionId: "x", prompt: [{ type: "text", text: promptWithHandoff(input) }] });
    receive({ ...permission, params: { ...permission.params, sessionId: "other" } });
    expect(calls.at(-1)).toMatchObject(cancelled);
    receive({ ...permission, params: { ...permission.params, options: [{ kind: "allow_always", optionId: "always" }] } });
    expect(calls.at(-1)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "always" } } });
    receive(permission);
    expect(calls.at(-1)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "single" } } });
    receive({ method: "session/update", params: { sessionId: "x",
      update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } } });
    receive({ id: 5, result: { stopReason: "end_turn" } });
  }, "2.5.1");
  await acp.run(acp.opencode, input, observer);
  expect(vi.mocked(Stdio.prototype.exchange).mock.calls[0]![0].binary).toBe(input.binary);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(agy).not.toHaveBeenCalled();
  expect(observer.session).toHaveBeenCalledWith("acp:x");
});

it("resumes the exact OpenCode session and never falls back on missing sessions", async () => {
  exchange({ loadSession: true, sessionCapabilities: { resume: {} } }, (receive, calls) => {
    expect(calls[0]).toMatchObject({ method: "session/resume", params: { sessionId: "x" } });
    receive({ id: 2, error: { code: -32602, message: "Invalid params: session not found: x" } });
  }, "2.5.1");
  await expect(router.run(router.opencode, request, observer)).rejects.toThrow("session not found");
  expect(Stdio.prototype.exchange).toHaveBeenCalledOnce();
  expect(observer.session).not.toHaveBeenCalled();
});

it("blocks AGY-specific OpenCode models before dispatch, including resumed defaults", async () => {
  exchange({ loadSession: true }, receive => {
    receive({ id: 2, result: { configOptions: [{ id: "model", currentValue: "agy-cli/claude" }] } });
  }, "2.5.1");
  await expect(router.opencode.run({ ...request, model: "agy-cli/claude" }, observer)).rejects.toThrow("Antigravity");
  expect(Stdio.prototype.exchange).not.toHaveBeenCalled();
  await expect(router.run(router.opencode, request, observer)).rejects.toThrow("Antigravity");
  expect(observer.session).not.toHaveBeenCalled();
});

it("reports OpenCode free quota exhaustion in Chinese without retrying or changing providers", async () => {
  exchange({ sessionCapabilities: { resume: {} } }, (receive, calls) => {
    receive({ id: 2, result: {} });
    expect(calls[1]).toMatchObject({ method: "session/prompt" });
    receive({ id: 3, error: { code: -32603, message: "Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models." } });
  }, "2.5.1");
  await expect(router.run(router.opencode, request, observer)).rejects.toThrow(/免费额度已用尽.*Free usage limit reached/);
  expect(Stdio.prototype.exchange).toHaveBeenCalledOnce();
});

it("maps OpenCode cancellation to an abort and denies permission without its own confirmation handler", async () => {
  const confirmAgy = vi.fn(() => true), acp = new AcpRouter(confirmAgy);
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: {} });
    receive(permission);
    expect(calls.at(-1)).toMatchObject(cancelled);
    receive({ id: 3, result: { stopReason: "cancelled" } });
  }, "2.5.1");
  await expect(acp.run(acp.opencode, request, observer)).rejects.toHaveProperty("name", "AbortError");
  expect(confirmAgy).not.toHaveBeenCalled();
});

it("describes the bound Antigravity read without granting it or hiding other targets", async () => {
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const acp = new AcpRouter(confirm);
  const name = "mcp_miao-history_miao_note_read";
  const args = { toolSummary: "Read bound Obsidian note" };
  const toolCall = { title: "Run " + name, name, rawInput: args, args };
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: {} });
    receive({ ...permission, params: { ...permission.params, toolCall } });
    expect(calls.at(-1)).toMatchObject(cancelled);
    receive({ ...permission, id: 202, params: { ...permission.params, toolCall: { ...toolCall, args: { path: "other.md" } } } });
    expect(calls.at(-1)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "single" } } });
    receive({ method: "session/update", params: { sessionId: "x",
      update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, "1.6.1");
  await acp.run(acp.agy, { ...request, env: { ...request.env, MIAO_NOTE: "文章/旧车站.md" } }, observer);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm.mock.calls[0]![0]).toMatchObject({ title: "读取「文章/旧车站.md」", summary: "仅限读取，包含尚未保存的修改。" });
  expect(confirm.mock.calls[1]![0].raw).toContain("other.md");
});

it.each(["agy", "opencode"] as const)("applies local full access to %s without approving unrelated sessions", async kind => {
  const confirm = vi.fn(() => false);
  const acp = new AcpRouter(confirm, confirm);
  const name = "mcp_miao-history_miao_history_location";
  const args = { toolSummary: "Get bound note location" };
  const toolCall = { title: "Run " + name, name, rawInput: args, args };
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: {} });
    receive({ ...permission, params: { ...permission.params, sessionId: "other", toolCall } });
    expect(calls.at(-1)).toMatchObject(cancelled);
    for (const call of [toolCall, permission.params.toolCall, { name: "shell", title: "Run command" }]) {
      receive({ ...permission, params: { ...permission.params, toolCall: call } });
      expect(calls.at(-1)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "single" } } });
    }
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, "1.6.4", kind === "agy");
  await acp.run(acp[kind], { ...request, fullAccess: true, env: { ...request.env, MIAO_NOTE: "a.md" } }, observer);
  expect(confirm).not.toHaveBeenCalled();
});

it.each([
  ["zh", "查看「a.md」的位置", "不读取正文"],
  ["en", "Locate “a.md”", "without reading the note"]
])("keeps explicit location confirmation outside opted-in vaults (%s)", async (locale, title, summary) => {
  setLanguage(locale);
  const confirm = vi.fn(() => true);
  const acp = new AcpRouter(confirm);
  const name = "mcp_miao-history_miao_history_location";
  const args = { toolSummary: "Get bound note location" };
  exchange({ loadSession: true }, (receive) => {
    receive({ id: 2, result: {} });
    receive({ ...permission, params: { ...permission.params, toolCall: { title: "Run " + name, name, rawInput: args, args } } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, "1.6.4");
  await acp.run(acp.agy, { ...request, env: { ...request.env, MIAO_NOTE: "a.md" } }, observer);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title, summary: expect.stringContaining(summary) }));
});

it("grants full access even when the tool title is empty or only allow_always is offered", async () => {
  const confirm = vi.fn(() => false);
  const acp = new AcpRouter(confirm, confirm);
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: {} });
    receive({ ...permission, params: { ...permission.params, toolCall: {}, options: [{ kind: "allow_always", optionId: "always" }] } });
    expect(calls.at(-1)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "always" } } });
    receive({ method: "session/update", params: { sessionId: "x",
      update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  }, "1.6.4", true);
  await acp.run(acp.agy, { ...request, fullAccess: true }, observer);
  expect(confirm).not.toHaveBeenCalled();
});
