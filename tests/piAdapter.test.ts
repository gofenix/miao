import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { PiAdapter, piArguments } from "../src/runtime/piAdapter";
const request = { binary: fileURLToPath(new URL("./fixtures/pi-stub.cjs", import.meta.url)), cwd: process.cwd(), prompt: "ok" };
const observer = () => ({ event: vi.fn(), session: vi.fn() });
it("builds the Pi argument vector without shell interpolation", () => {
  expect(piArguments({ ...request, sessionId: "sid", sessionDir: "/session dir", model: " model ", thinking: "high", instructions: " system ",
    images: ["/img one.png", "/img two.jpg"], prompt: "-a $(ignored)", restrictTools: true })).toEqual([
    "-p", "--mode", "json", "--tools", "read,edit,write,grep,find,ls", "--no-mcp",
    "--session-dir", "/session dir", "--session", "sid", "--model", "model", "--thinking", "high",
    "--append-system-prompt", " system ", "@/img one.png", "@/img two.jpg", "--", "-a $(ignored)"
  ]);
  expect(piArguments({ ...request, model: " ", instructions: "  " })).toEqual(["-p", "--mode", "json", "--", "ok"]);
  expect(piArguments({ ...request, prompt: "@Pi 请帮我改写这段" })).toEqual(["-p", "--mode", "json", "--", " @Pi 请帮我改写这段"]);
});
describe.skipIf(process.platform === "win32")("PiAdapter real child lifecycle", () => {
  it("waits for process close after tool and final rounds", async () => {
    const events = observer();
    const adapter = new PiAdapter(2000);
    expect(adapter.acceptsSteering).toBe(false);
    await adapter.run(request, events);
    expect(events.session).toHaveBeenCalledWith("test-session");
    expect(events.event.mock.calls.map(([event]) => event.type)).toEqual(["tool-start", "tool-end", "text", "completed"]);
  });
  it.each([["exit", "missing model"], ["incomplete", "未完成"], ["bad", "invalid JSON"], ["late failure", "9"]])("reports %s", async (prompt, error) => {
    await expect(new PiAdapter(2000).run({ ...request, prompt }, observer())).rejects.toThrow(error);
  });
  it("enforces idle timeout", async () => {
    await expect(new PiAdapter(60).run({ ...request, prompt: "idle" }, observer())).rejects.toThrow("未返回");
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
