import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n";

const helper = vi.hoisted(() => ({ ok: true, bin: "", wait: undefined as Promise<void> | undefined }));
vi.mock("../src/ui/speechHelper", () => ({
  hasSpeechHelper: () => helper.ok,
  speechHelperPath: async () => {
    if (helper.wait) await helper.wait;
    return helper.bin;
  }
}));

const roots: string[] = [];
afterEach(async () => {
  helper.ok = true;
  helper.bin = "";
  helper.wait = undefined;
  setLanguage("zh");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function load() { return import("../src/ui/voiceRecorder"); }

async function fakeHelper(script: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "miao-speech-"));
  roots.push(dir);
  const bin = path.join(dir, "helper");
  const log = path.join(dir, "log.json");
  await writeFile(bin, script.replaceAll("__LOG__", JSON.stringify(log)));
  await chmod(bin, 0o755);
  helper.bin = bin;
  helper.ok = true;
  return { dir, bin, log };
}

function tracks() {
  const stop = vi.fn();
  return { stop, stream: { getTracks: () => [{ stop }] } as unknown as MediaStream };
}

function stubAudio(options: { delay?: Promise<MediaStream>; deny?: Error; failContext?: boolean; languages?: string[] } = {}) {
  const mic = tracks();
  const buffers: number[] = [];
  const getUserMedia = vi.fn(async () => {
    if (options.deny) throw options.deny;
    if (options.delay) return options.delay;
    return mic.stream;
  });
  class FakeAudioContext {
    sampleRate = 16000;
    state = "running";
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createScriptProcessor(size: number) {
      buffers.push(size);
      const node = {
        onaudioprocess: null as ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null,
        connect() {},
        disconnect() {}
      };
      queueMicrotask(() => {
        const data = new Float32Array(160);
        data.fill(0.2);
        node.onaudioprocess?.({ inputBuffer: { getChannelData: () => data } });
      });
      return node;
    }
    close() { return Promise.resolve(); }
    resume() { return Promise.resolve(); }
  }
  const languages = options.languages ?? ["zh-Hans"];
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia },
    languages,
    language: languages[0]
  });
  vi.stubGlobal("AudioContext", options.failContext ? undefined : FakeAudioContext);
  return { getUserMedia, mic, buffers };
}

const echo = `#!/usr/bin/env node
const fs = require("fs");
const chunks = [];
process.stdin.on("data", chunk => {
  chunks.push(chunk);
  process.stdout.write(JSON.stringify({ partial: "你好" }) + "\\n");
});
process.stdin.on("end", () => {
  const pcm = Buffer.concat(chunks);
  fs.writeFileSync(__LOG__, JSON.stringify({ lang: process.argv[2], bytes: pcm.length, even: pcm.length % 2 === 0 }));
  process.stdout.write(JSON.stringify({ final: "你好世界" }) + "\\n");
});
`;

it("reports native helper availability without Whisper tools", async () => {
  helper.ok = false;
  expect((await load()).hasLocalVoice()).toBe(false);
  helper.ok = true;
  expect((await load()).hasLocalVoice()).toBe(true);
});

it("normalizes the preferred system language for the helper", async () => {
  const voice = await load();
  expect(voice.speechLocale({ languages: ["zh-Hans"], language: "en-US" }, "en")).toBe("zh-CN");
  expect(voice.speechLocale({ languages: ["zh-Hans-CN"] }, "en")).toBe("zh-CN");
  expect(voice.speechLocale({ languages: ["en-US"] }, "en")).toBe("en-US");
  expect(voice.speechLocale({ languages: ["en-SG", "zh-Hans-SG"], language: "en-SG" }, "zh")).toBe("zh-CN");
  expect(voice.speechLocale({ languages: ["en-SG"], language: "en-SG" }, "zh-TW")).toBe("zh-TW");
  expect(voice.speechLocale({ languages: ["zh-HK"] }, "zh-Hant")).toBe("zh-HK");
});

it("rejects start when the helper is missing or the signal is already aborted", async () => {
  helper.ok = false;
  await expect((await load()).startVoiceRecording(new AbortController().signal, vi.fn())).rejects.toThrow(/原生语音|Native speech/i);
  helper.ok = true;
  helper.bin = "/tmp/miao-missing-helper";
  stubAudio();
  const aborted = new AbortController();
  aborted.abort();
  await expect((await load()).startVoiceRecording(aborted.signal, vi.fn())).rejects.toMatchObject({ name: "AbortError" });
});

it("streams PCM to the helper, reports partials, and returns the final text", async () => {
  const fake = await fakeHelper(echo);
  const media = stubAudio();
  const partials: string[] = [];
  const levels: number[] = [];
  const session = await (await load()).startVoiceRecording(new AbortController().signal, level => levels.push(level), text => partials.push(text));
  expect(media.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
  await vi.waitFor(() => expect(partials).toContain("你好"));
  await expect(session.stop()).resolves.toBe("你好世界");
  expect(media.mic.stop).toHaveBeenCalled();
  expect(levels.length).toBeGreaterThan(0);
  const logged = JSON.parse(await readFile(fake.log, "utf8")) as { lang: string; bytes: number; even: boolean };
  expect(logged.lang).toBe("zh-CN");
  expect(logged.bytes).toBeGreaterThan(0);
  expect(logged.even).toBe(true);
  expect(media.buffers).toEqual([1024]);
  await expect(session.stop()).resolves.toBe("你好世界");
});

it("uses zh-CN when Obsidian is Chinese even if the system language is English", async () => {
  setLanguage("zh");
  const fake = await fakeHelper(echo);
  stubAudio({ languages: ["en-SG", "zh-Hans-SG"] });
  const session = await (await load()).startVoiceRecording(new AbortController().signal, vi.fn());
  await expect(session.stop()).resolves.toBe("你好世界");
  expect(JSON.parse(await readFile(fake.log, "utf8")).lang).toBe("zh-CN");
});

it("releases the microphone when permission is denied or the request is aborted", async () => {
  await fakeHelper("#!/bin/sh\nexit 0\n");
  stubAudio({ deny: new DOMException("Permission denied", "NotAllowedError") });
  await expect((await load()).startVoiceRecording(new AbortController().signal, vi.fn())).rejects.toMatchObject({ name: "NotAllowedError" });

  let resolveStream!: (stream: MediaStream) => void;
  const delayed = new Promise<MediaStream>(resolve => { resolveStream = resolve; });
  const media = stubAudio({ delay: delayed });
  const signal = new AbortController();
  const started = (await load()).startVoiceRecording(signal.signal, vi.fn());
  await vi.waitFor(() => expect(media.getUserMedia).toHaveBeenCalled());
  signal.abort();
  await expect(started).rejects.toMatchObject({ name: "AbortError" });
  resolveStream(media.mic.stream);
  await vi.waitFor(() => expect(media.mic.stop).toHaveBeenCalled());
});

it("does not open the microphone if cancelled while the helper path is still loading", async () => {
  await fakeHelper("#!/bin/sh\nexit 0\n");
  let resume!: () => void;
  helper.wait = new Promise<void>(resolve => { resume = resolve; });
  const media = stubAudio();
  const signal = new AbortController();
  const started = (await load()).startVoiceRecording(signal.signal, vi.fn());
  signal.abort();
  resume();
  await expect(started).rejects.toMatchObject({ name: "AbortError" });
  expect(media.getUserMedia).not.toHaveBeenCalled();
});

it("kills the helper and stops tracks when recording is cancelled", async () => {
  await fakeHelper(`#!/usr/bin/env node
process.stdin.resume();
setInterval(() => {}, 1000);
`);
  const media = stubAudio();
  const signal = new AbortController();
  const session = await (await load()).startVoiceRecording(signal.signal, vi.fn());
  signal.abort();
  await expect(session.stop()).rejects.toMatchObject({ name: "AbortError" });
  expect(media.mic.stop).toHaveBeenCalled();
});

it("does not fill a partial transcript when the helper exits without a final result", async () => {
  await fakeHelper(`#!/usr/bin/env node
process.stdin.on("data", () => process.stdout.write(JSON.stringify({ partial: "半成品" }) + "\\n"));
process.stdin.on("end", () => process.exit(0));
`);
  stubAudio();
  const partials: string[] = [];
  const session = await (await load()).startVoiceRecording(new AbortController().signal, vi.fn(), text => partials.push(text));
  await vi.waitFor(() => expect(partials).toContain("半成品"));
  await expect(session.stop()).rejects.toThrow(/语音识别失败|Speech recognition failed/);
});

it("localizes missing and unsupported helper locales", async () => {
  await fakeHelper(`#!/usr/bin/env node
process.stdout.write(JSON.stringify({ error: "locale not installed" }) + "\\n");
process.exit(1);
`);
  stubAudio();
  const missing: unknown[] = [];
  await (await load()).startVoiceRecording(new AbortController().signal, vi.fn(), undefined, error => missing.push(error));
  await vi.waitFor(() => expect(missing[0]).toMatchObject({ message: "未安装该语言的系统语音资源。" }));

  await fakeHelper(`#!/usr/bin/env node
process.stdout.write(JSON.stringify({ error: "unsupported locale" }) + "\\n");
process.exit(1);
`);
  stubAudio();
  const unsupported: unknown[] = [];
  await (await load()).startVoiceRecording(new AbortController().signal, vi.fn(), undefined, error => unsupported.push(error));
  await vi.waitFor(() => expect(unsupported[0]).toMatchObject({ message: "不支持该系统语言。" }));
});

it("surfaces helper errors promptly and releases the microphone", async () => {
  await fakeHelper(`#!/usr/bin/env node
process.stdout.write(JSON.stringify({ error: "缺少语言包" }) + "\\n");
process.exit(1);
`);
  const media = stubAudio();
  const errors: unknown[] = [];
  const session = await (await load()).startVoiceRecording(new AbortController().signal, vi.fn(), undefined, error => errors.push(error));
  await vi.waitFor(() => expect(errors[0]).toMatchObject({ message: "缺少语言包" }));
  await vi.waitFor(() => expect(media.mic.stop).toHaveBeenCalled());
  await expect(session.stop()).rejects.toThrow(/缺少语言包/);
});

it("releases the microphone when AudioContext is missing", async () => {
  await fakeHelper("#!/bin/sh\nexit 0\n");
  const media = stubAudio({ failContext: true });
  await expect((await load()).startVoiceRecording(new AbortController().signal, vi.fn())).rejects.toThrow(/不能录音|not available/i);
  expect(media.mic.stop).toHaveBeenCalled();
});

it("does not keep a process exit listener after a finished session", async () => {
  await fakeHelper(echo);
  stubAudio();
  const idle = process.listenerCount("exit");
  const voice = await load();
  expect(process.listenerCount("exit")).toBe(idle);
  const session = await voice.startVoiceRecording(new AbortController().signal, vi.fn());
  expect(process.listenerCount("exit")).toBeGreaterThan(idle);
  await expect(session.stop()).resolves.toBe("你好世界");
  expect(process.listenerCount("exit")).toBe(idle);
});
