import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AcpRouter } from "../src/runtime/acpAdapter";
import { ClaudeAdapter } from "../src/runtime/claudeAdapter";
import { CodexAdapter } from "../src/runtime/codexAdapter";
import { piArguments } from "../src/runtime/piAdapter";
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
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

function exchange(caps: Frame, run: (send: (frame: Frame) => void, calls: Frame[]) => void) {
  vi.spyOn(Stdio.prototype, "exchange").mockImplementation(async (_, args, initial, handle) => {
    expect(args).toEqual([]);
    expect(initial).toMatchObject({ method: "initialize", params: { protocolVersion: 1 } });
    const calls: Frame[] = [];
    const channel = { send: (frame: Frame) => calls.push(frame), done: vi.fn() };
    const receive = (frame: Frame) => handle(frame, channel);
    receive({ id: 1, result: { protocolVersion: 1, agentCapabilities: caps } });
    run(receive, calls);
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
  const turns = [fresh, { ...fresh, scratch: true }, { ...fresh, sessionId: "native" },
    { ...fresh, summaryOnly: true, sessionId: "native" }];
  for (const turn of turns) await router.run(connection, turn, observer);
  expect(native.run).toHaveBeenCalledTimes(turns.length);
  turns.forEach((turn, index) => expect(native.run).toHaveBeenNthCalledWith(index + 1, turn, observer));
  expect(stdio).not.toHaveBeenCalled();
});

it("rejects missing or invalid legacy ACP sessions without native replay", async () => {
  request.env = { PATH: "" };
  await expect(router.run(native, request, observer)).rejects.toThrow("找不到");
  await expect(router.run(native, { ...request, sessionId: "acp:" }, observer)).rejects.toThrow("ID 为空");
  expect(native.run).not.toHaveBeenCalled();
});

it("rejects adapters that cannot continue a legacy session", async () => {
  exchange({}, () => { throw new Error("unexpected session call"); });
  await expect(router.run(native, request, observer)).rejects.toThrow("不支持继续原会话");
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

it("restricts native summary turns and excludes history bindings", async () => {
  const summary = { ...request, summaryOnly: true, sessionId: "sid", piExtension: "history.js", mcpConfigFile: "absent" };
  expect(piArguments(summary)).toContain("--no-tools");
  expect(piArguments(summary)).not.toContain("--extension");
  const claude = new ClaudeAdapter();
  const exchange = vi.spyOn(claude, "exchange").mockResolvedValue(undefined);
  await claude.run(summary, observer);
  const args = exchange.mock.calls[0]![1];
  expect(args.slice(args.indexOf("--tools"))).toEqual(expect.arrayContaining(["--tools", ""]));
  expect(args).not.toContain("bypassPermissions");
  expect(args).not.toContain("--mcp-config");
  const codex = new CodexAdapter();
  const send = vi.fn();
  vi.spyOn(codex, "exchange").mockImplementation(async (_, __, ___, handle) => {
    const channel = { send, done: vi.fn() };
    handle({ id: 1 }, channel);
    handle({ id: 2, result: { thread: { id: "sid" } } }, channel);
  });
  await codex.run(summary, observer);
  expect(send.mock.calls[1]![0].params.sandbox).toBe("read-only");
  expect(send.mock.calls[2]![0].params.sandboxPolicy.type).toBe("readOnly");
});

it.each([true, false])("uses Pi's configured binary and only mentions local history on a handoff (%s)", async handoff => {
  const name = process.platform === "win32" ? "pi-acp.exe" : "pi-acp";
  await writeFile(path.join(cwd, name), "", { mode: 0o700 });
  exchange({ loadSession: true }, (receive, calls) => {
    receive({ id: 2, result: {} });
    const text = (calls[1]!.params as { prompt: { text: string }[] }).prompt[0]!.text;
    if (handoff) {
      expect(text).toContain('node "$MIAO_HISTORY_CLI" conversation --query 关键词');
      expect(text).not.toContain("miao_conversation_history");
      expect(text).not.toContain("secret.json");
    } else expect(text).toBe(request.prompt);
    receive({ id: 3, result: { stopReason: "end_turn" } });
  });
  await router.run({ ...native, kind: "pi" }, { ...request, binary: "/custom/pi", sessionId: "acp:pi", handoff: handoff ? "summary" : undefined,
    env: { ...request.env, MIAO_CONVERSATION: "secret.json", MIAO_HISTORY_CLI: "local.cjs" } }, observer);
  expect(vi.mocked(Stdio.prototype.exchange).mock.calls[0]![0].env?.PI_ACP_PI_COMMAND).toBe("/custom/pi");
});

it.skipIf(process.platform === "win32")("aborts an active stdio worker without native replay", async () => {
  await writeFile(path.join(cwd, "codex-acp"), `#!${process.execPath}
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {method,id}=JSON.parse(line);
 if(method==="initialize") console.log(JSON.stringify({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}}));
 if(method==="session/load") console.log(JSON.stringify({id,result:{sessionId:"x"}}));
});
`);
  const controller = new AbortController();
  observer.session.mockImplementationOnce(() => controller.abort());
  await expect(router.run(native, { ...request, signal: controller.signal }, observer)).rejects.toHaveProperty("name", "AbortError");
  expect(native.run).not.toHaveBeenCalled();
});

it.each([true, false])("keeps Codex configuration notices out of replies and summaries (%s)", async summaryOnly => {
  exchange({ sessionCapabilities: { resume: {} } }, receive => {
    receive({ id: 2, result: {} });
    const update = (data: Frame) => receive({ method: "session/update", params: { sessionId: "x", update: data } });
    update({ sessionUpdate: "notice", severity: "warning", title: "Codex is ignoring 1 unrecognized configuration setting." });
    update({ sessionUpdate: "notice", severity: "warning", title: "Under-development features enabled: chronicle." });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Warning: keep this answer" } });
    receive({ id: 3, result: { stopReason: "end_turn" } });
  });
  await router.run(native, { ...request, sessionId: "acp:x", summaryOnly }, observer);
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
