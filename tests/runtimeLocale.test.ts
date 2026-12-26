import { afterEach, expect, it } from "vitest";
import { runtimeFailure } from "../src/core/types";
import { setLanguage } from "../src/i18n";
import { classifyDetect, DEFAULT_SETTINGS, entrySummary } from "../src/settingsModel";
import { RuntimeDiscovery } from "../src/runtime/runtimeDiscovery";
import { MissingCliError, RuntimeSelection, effortLabel } from "../src/runtime/runtimeSelection";
import { runTurn } from "../src/runtime/runTurn";
import { parsePiEvent } from "../src/runtime/piProtocol";

afterEach(() => setLanguage("zh"));

it.each(["en", "zh"])("distinguishes missing CLIs from failed probes regardless of wording (%s)", async locale => {
  setLanguage(locale);
  const discovery = new RuntimeDiscovery({
    platform: "darwin", env: {}, executable: async () => false, directories: async () => []
  });
  const failure = await discovery.detect().catch(error => error);
  expect(failure).toBeInstanceOf(MissingCliError);
  expect(classifyDetect("", failure)).toEqual({ status: "missing" });
  expect(classifyDetect("/custom", failure)).toMatchObject({ status: "unavailable" });
  expect(classifyDetect("", new Error("未安装模型"))).toEqual({ status: "unavailable", detail: "未安装模型" });
  await expect(discovery.detect()).rejects.toThrow(locale === "zh" ? "未安装 Pi" : "Pi is not installed");
  const runtime = new RuntimeSelection({
    pi: async () => { await discovery.detect(); return { models: [], defaultEfforts: [] }; },
    claude: async () => { throw new Error("Model not found"); },
    codex: async () => { throw new Error("未安装模型"); }
  }, { agent: "pi", thinking: "", model: "" }, () => {});
  for (const agent of runtime.agents) await runtime.load(true, agent);
  expect(runtime.catalogStatus("pi")).toBe("missing");
  expect(runtime.catalogStatus("claude")).toBe("error");
  expect(runtime.catalogStatus("codex")).toBe("error");
  await expect(discovery.detect("/invalid/path")).rejects.not.toBeInstanceOf(MissingCliError);
});

it("selects localized labels at call time and preserves provider messages", () => {
  for (const locale of ["zh", "en", "zh"]) {
    setLanguage(locale);
    expect(entrySummary(DEFAULT_SETTINGS, "pi")).toBe(locale === "zh" ? "Pi · 默认" : "Pi · Default");
    expect(effortLabel("high")).toBe(locale === "zh" ? "高" : "High");
    expect(parsePiEvent({ type: "turn_end", message: { stopReason: "length" } })[0])
      .toMatchObject({ message: locale === "zh" ? "Pi 本轮输出被截断。" : "Pi reached the output limit." });
    expect(parsePiEvent({ type: "error", message: "来自 CLI" })[0]).toMatchObject({ message: "来自 CLI" });
  }
});

it.each(["en", "zh"])("uses structured session loss independently of locale (%s)", async locale => {
  setLanguage(locale);
  const run = (error: Error) => runTurn(async () => { throw error; },
    { signal: new AbortController().signal, prompt: "hello", images: [], sessionId: "abc" }, () => {});
  const lost = await run(runtimeFailure("ABC", { sessionMissing: true }));
  expect(lost.sessionLost).toBe(true);
  expect(lost.error).toContain(locale === "zh" ? "请重新发送" : "Send your message again");
  const blocked = await run(new Error("ABC"));
  expect(blocked.sessionId).toBe("abc");
  expect(blocked.error).toContain(locale === "zh" ? "无法接上" : "Could not resume");
  expect(blocked.error).not.toContain(locale === "zh" ? "请重新发送" : "Send your message again");
});
