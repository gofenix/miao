import { promptWithHandoff } from "../src/core/handoff";
import { Stdio, responseWatch } from "../src/runtime/stdio";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTurn, type TurnExecutor } from "../src/runtime/runTurn";
import { PiAdapter, piArguments } from "../src/runtime/piAdapter";
const request = { binary: fileURLToPath(new URL("./fixtures/pi-stub.cjs", import.meta.url)), cwd: process.cwd(), prompt: "ok" };
const observer = () => ({ event: vi.fn(), session: vi.fn() });
// Keep real child I/O, but advance the idle clock only once the tool has started.
function quietTool() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const events = observer();
  events.event.mockImplementation(event => {
    if (event.type === "tool-start") vi.advanceTimersByTime(360_001);
  });
  return events;
}
afterEach(() => vi.useRealTimers());

it("keeps the startup deadline separate from idle notifications after dispatch", () => {
  vi.useFakeTimers();
  const onWaiting = vi.fn(), timeout = vi.fn();
  const watch = responseWatch({ ...request, onWaiting }, 180_000, timeout);
  vi.advanceTimersByTime(120_000);
  expect(timeout).not.toHaveBeenCalled();
  expect(onWaiting).not.toHaveBeenCalled();
  watch.started();
  vi.advanceTimersByTime(59_999);
  expect(onWaiting).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(onWaiting.mock.calls).toEqual([[true]]);
  vi.advanceTimersByTime(180_000);
  watch.touch();
  expect(onWaiting.mock.calls).toEqual([[true], [false]]);
  expect(timeout).not.toHaveBeenCalled();
  watch.clear();
  expect(vi.getTimerCount()).toBe(0);
});

it("builds the Pi argument vector without shell interpolation or system-prompt injection", () => {
  expect(piArguments({ ...request, sessionId: "sid", sessionDir: "/session dir", model: " model ", thinking: "high",
    instructions: " system ", piExtension: "/ext.js",
    images: ["/img one.png", "/img two.jpg"], prompt: "-a $(ignored)" })).toEqual([
    "-p", "--mode", "json",
    "--session-dir", "/session dir", "--session", "sid", "--model", "model", "--thinking", "high",
    "--extension", "/ext.js", "@/img one.png", "@/img two.jpg", "--", "-a $(ignored)"
  ]);
  expect(piArguments({ ...request, model: " ", instructions: "  " })).toEqual(["-p", "--mode", "json", "--", "ok"]);
  expect(piArguments({ ...request, prompt: "@Pi 请帮我改写这段" })).toEqual(["-p", "--mode", "json", "--", " @Pi 请帮我改写这段"]);
});
describe.skipIf(process.platform === "win32")("PiAdapter real child lifecycle", () => {
  it("waits for process close after tool and final rounds", async () => {
    const events = observer();
    const adapter = new PiAdapter(2000);
    expect(adapter.acceptsSteering).toBe(true);
    await adapter.run(request, events);
    expect(events.session).toHaveBeenCalledWith("test-session");
    expect(events.event.mock.calls.map(([event]) => event.type)).toEqual(["tool-start", "tool-end", "text", "completed"]);
  });
  it.each([["exit", "missing model"], ["incomplete", "未完成"], ["bad", "不是有效数据"], ["late failure", "9"]])("reports %s", async (prompt, error) => {
    await expect(new PiAdapter(2000).run({ ...request, prompt }, observer())).rejects.toThrow(error);
  });
  it("enforces startup timeout before receiving any frames", async () => {
    await expect(new PiAdapter(60).run({ ...request, prompt: "idle" }, observer())).rejects.toThrow("未返回");
  });
  it("clears waiting on exit and reports the real exit code", async () => {
    const onWaiting = vi.fn();
    await expect(new PiAdapter().run({ ...request, prompt: "slow-exit", onWaiting }, quietTool())).rejects.toThrow("4");
    expect(onWaiting.mock.calls).toEqual([[true], [false]]);
  });

  it.each(["abort", "stopAll"])("clears waiting after %s", async mode => {
    const adapter = new PiAdapter(), signal = new AbortController();
    const onWaiting = vi.fn((waiting: boolean) => {
      if (waiting) mode === "abort" ? signal.abort() : adapter.stopAll();
    });
    await expect(adapter.run({ ...request, signal: signal.signal, prompt: "stuck-tool", onWaiting }, quietTool()))
      .rejects.toHaveProperty("name", "AbortError");
    expect(onWaiting.mock.calls).toEqual([[true], [false]]);
  });

  it("honors both AbortSignal and stopAll for concurrent children", async () => {
    const adapter = new PiAdapter(2000);
    const signal = new AbortController();
    const one = expect(adapter.run({ ...request, prompt: "idle", signal: signal.signal }, observer())).rejects.toHaveProperty("name", "AbortError");
    const two = expect(adapter.run({ ...request, prompt: "idle" }, observer())).rejects.toHaveProperty("name", "AbortError");
    signal.abort();
    adapter.stopAll();
    await Promise.all([one, two]);
    await expect(adapter.run({ ...request, signal: signal.signal }, observer())).rejects.toHaveProperty("name", "AbortError");
  });
});

it.skipIf(process.platform === "win32")("sends steer through Pi RPC and waits for agent_end", async () => {
  const steering: import("../src/runtime/types").Steering = {};
  const events = observer();
  const task = new PiAdapter(3000).run({ ...request, steering }, events);
  await vi.waitFor(() => expect(steering.send).toBeDefined());
  await steering.send!("corrected");
  await task;
  expect(events.event).toHaveBeenCalledWith({ type: "text", delta: "corrected" });
  expect(steering.send).toBeUndefined();
});

describe.skipIf(process.platform === "win32")("Pi first response", () => {
  const input = { prompt: "silent", signal: new AbortController().signal, instructions: "", images: [], steering: {} };
  it("reports silence and lets the user stop without replaying the request", async () => {
    const adapter = new PiAdapter(800);
    const execute = vi.fn<TurnExecutor>((turn, events) => adapter.run({ ...request, ...turn }, events));
    const controller = new AbortController();
    const onWaiting = vi.fn((waiting: boolean) => { if (waiting) controller.abort(); });
    const update = vi.fn();
    const result = await runTurn(execute, { ...input, signal: controller.signal, onWaiting }, update);
    expect(result.status).toBe("stopped");
    expect(onWaiting.mock.calls).toEqual([[true], [false]]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(update.mock.calls.some(call => call[2])).toBe(false);
  });
  it.each(["rpc", "json"])("reports a quiet %s tool once, then resumes after both deadlines", async mode => {
    const adapter = new PiAdapter(), onWaiting = vi.fn();
    await adapter.run({ ...request, steering: mode === "rpc" ? {} : undefined, prompt: "slow-tool", onWaiting }, quietTool());
    expect(onWaiting.mock.calls).toEqual([[true], [false]]);
  });
  it("never replays after steering or thinking on a resumed session", async () => {
    for (const used of [true, false]) {
      const execute = vi.fn<TurnExecutor>(async (_, events) => {
        if (!used) events.event({ type: "thinking", delta: "started" });
        throw new Error("connection lost");
      });
      await runTurn(execute, { ...input, steering: { used }, sessionId: "previous" }, vi.fn());
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });
});

it("restricts Pi tools on resumed JSON and RPC turns, including the plugin's explicit extension", async () => {
  const turn = { ...request, sessionId: "existing", fullAccess: false, piExtension: "/ext.js", steering: {} };
  const options = ["--session", "existing", "--tools", "read,grep,find,ls", "--extension", "/ext.js"];
  expect(piArguments(turn)).toEqual(["-p", "--mode", "json", ...options, "--", "ok"]);
  const exchange = vi.spyOn(Stdio.prototype, "exchange").mockResolvedValue(undefined);
  try {
    await new PiAdapter().run(turn, observer());
    expect(exchange.mock.calls[0]![1]).toEqual(["--mode", "rpc", ...options]);
  } finally {
    exchange.mockRestore();
  }
});

it("sends the handoff once in Pi CLI and RPC user inputs only", async () => {
  const turn = { ...request, handoff: "prior dialogue", steering: {} };
  const text = promptWithHandoff(turn);
  expect(piArguments(turn)).toEqual(["-p", "--mode", "json", "--", text]);
  const send = vi.fn();
  const exchange = vi.spyOn(Stdio.prototype, "exchange").mockImplementation(async (_, args, initial, handle) => {
    expect(args).toEqual(["--mode", "rpc"]);
    expect(initial).toEqual({ type: "get_state" });
    const channel = { send, done: vi.fn(), started: vi.fn() };
    handle({ type: "response", command: "get_state", success: true }, channel);
    handle({ type: "agent_end" }, channel);
  });
  try {
    await new PiAdapter().run(turn, observer());
    expect(send.mock.calls).toEqual([[{ type: "prompt", message: text, images: [] }]]);
  } finally {
    exchange.mockRestore();
  }
});

describe.skipIf(process.platform === "win32")("Pi RPC missing session diagnostic", () => {
  const sessionId = "01234567-0123-4567-89ab-0123456789ab";
  const expected = "No session found matching '" + sessionId + "'\n";
  it.each([
    [expected, true],
    [expected.replace("01234567-", "99999999-"), false],
    ["secret " + expected, false],
    [expected + "secret".repeat(100), false]
  ] as const)("classifies only the exact requested ID (case %#)", async (stderr, lost) => {
    const adapter = new PiAdapter(2000);
    const execute = vi.fn<TurnExecutor>((turn, events) =>
      adapter.run({ ...request, ...turn, env: { ...process.env, MIAO_TEST_STDERR: stderr } }, events));
    const result = await runTurn(execute, {
      sessionId, steering: {}, prompt: "ok", signal: new AbortController().signal, images: []
    }, () => {});
    expect(execute).toHaveBeenCalledTimes(1);
    expect(!!result.sessionLost).toBe(lost);
    expect(result.sessionId).toBe(lost ? undefined : sessionId);
    expect(result.error).not.toMatch(/secret|01234567|99999999/);
  });
  it("ignores identical stderr from an unrelated transport", async () => {
    const io = new Stdio();
    await expect(io.exchange({ ...request, sessionId, env: { ...process.env, MIAO_TEST_STDERR: expected } },
      [], {}, () => {})).rejects.toThrow("未完成回复");
  });
});

it.skipIf(process.platform === "win32")("waits for the stopped JSON session writer to exit before allowing resume", async () => {
  const controller = new AbortController();
  let pid = 0;
  await expect(new PiAdapter(2000).run({ ...request, prompt: "slow-stop", signal: controller.signal }, {
    session: vi.fn(),
    event(event) {
      if (event.type === "text") {
        pid = Number(event.delta);
        controller.abort();
      }
    }
  })).rejects.toHaveProperty("name", "AbortError");
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow();
});
