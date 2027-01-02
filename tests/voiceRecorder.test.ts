import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const roots: string[] = [];
const env = { HOME: process.env.HOME, PATH: process.env.PATH, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
afterEach(async () => {
  process.env.HOME = env.HOME;
  process.env.PATH = env.PATH;
  if (env.XDG_CACHE_HOME === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = env.XDG_CACHE_HOME;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function load() { return import("../src/ui/voiceRecorder"); }
async function temps() {
  try { return (await readdir(tmpdir())).filter(name => /^miao-voice-[A-Za-z0-9]+$/.test(name)); }
  catch { return []; }
}
async function fakeHome(options: { whisper?: string; ffmpeg?: boolean; model?: string } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "miao-voice-home-"));
  roots.push(home);
  const bin = path.join(home, "bin");
  await mkdir(bin, { recursive: true });
  await mkdir(path.join(home, ".cache", "whisper"), { recursive: true });
  if (options.model !== "") await writeFile(path.join(home, ".cache", "whisper", options.model ?? "large-v3-turbo.pt"), "model");
  if (options.ffmpeg !== false) {
    const ffmpeg = path.join(bin, "ffmpeg");
    await writeFile(ffmpeg, "#!/bin/sh\nexit 0\n");
    await chmod(ffmpeg, 0o755);
  }
  if (options.whisper !== "") {
    const whisper = path.join(bin, "whisper");
    await writeFile(whisper, options.whisper ?? `#!/bin/sh
outdir=.
audio=
model=
while [ $# -gt 0 ]; do
  case "$1" in
    --output_dir) outdir=$2; shift 2 ;;
    --model) model=$2; shift 2 ;;
    --output_format|--verbose|--fp16|--task|--language) shift 2 ;;
    --*) shift ;;
    *) audio=$1; shift ;;
  esac
done
test -n "$audio" && test -f "$audio"
case "$model" in /*) ;; *) echo "model path must be absolute" >&2; exit 2 ;; esac
test -f "$model"
command -v ffmpeg >/dev/null
base=$(basename "$audio" .webm)
printf 'transcribed' > "$outdir/$base.txt"
`);
    await chmod(whisper, 0o755);
  }
  process.env.HOME = home;
  process.env.PATH = bin;
  delete process.env.XDG_CACHE_HOME;
  return { home, bin, model: path.join(home, ".cache", "whisper", options.model || "large-v3-turbo.pt") };
}

function tracks() {
  const stop = vi.fn();
  return { stop, stream: { getTracks: () => [{ stop }] } as unknown as MediaStream };
}

function stubMedia(options: { blob?: Blob; delay?: Promise<MediaStream>; deny?: Error; ctor?: boolean; start?: boolean; fail?: boolean } = {}) {
  const mic = tracks();
  const getUserMedia = vi.fn(async () => {
    if (options.deny) throw options.deny;
    if (options.delay) return options.delay;
    return mic.stream;
  });
  class FakeRecorder {
    state = "inactive";
    mimeType = "audio/webm";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { if (options.ctor) throw new Error("recorder"); }
    start() {
      if (options.start) throw new Error("start");
      this.state = "recording";
      if (options.fail) queueMicrotask(() => this.onerror?.());
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: options.blob ?? new Blob(["webm"], { type: "audio/webm" }) });
      this.onstop?.();
    }
    static isTypeSupported() { return true; }
  }
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("AudioContext", undefined);
  return { getUserMedia, mic };
}

it("caches local voice capability from fake tools and models only", async () => {
  await fakeHome({ whisper: "", ffmpeg: false, model: "" });
  let voice = await load();
  expect(voice.hasLocalVoice()).toBe(false);
  expect(voice.hasLocalVoice()).toBe(false);

  const fake = await fakeHome();
  voice = await load();
  expect(voice.hasLocalVoice()).toBe(true);
  await rm(fake.model);
  expect(voice.hasLocalVoice()).toBe(true);
});

it("rejects start when local tools are missing or the signal is already aborted", async () => {
  await fakeHome({ model: "" });
  const voice = await load();
  await expect(voice.startVoiceRecording(new AbortController().signal, vi.fn())).rejects.toThrow(/whisper|ffmpeg|模型|model/i);
  await fakeHome();
  stubMedia();
  const aborted = new AbortController();
  aborted.abort();
  await expect((await load()).startVoiceRecording(aborted.signal, vi.fn())).rejects.toMatchObject({ name: "AbortError" });
});

it("records, transcribes with an absolute model path, and removes the private temp dir", async () => {
  await fakeHome();
  const media = stubMedia();
  const before = await temps();
  const levels: number[] = [];
  const session = await (await load()).startVoiceRecording(new AbortController().signal, level => levels.push(level));
  expect(media.getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
  await expect(session.stop()).resolves.toBe("transcribed");
  expect(media.mic.stop).toHaveBeenCalled();
  expect(await temps()).toEqual(before);
  await expect(session.stop()).resolves.toBe("transcribed");
});

it("releases the microphone when permission is denied or the request is aborted", async () => {
  await fakeHome();
  stubMedia({ deny: new DOMException("Permission denied", "NotAllowedError") });
  await expect((await load()).startVoiceRecording(new AbortController().signal, vi.fn())).rejects.toMatchObject({ name: "NotAllowedError" });

  let resolveStream!: (stream: MediaStream) => void;
  const delayed = new Promise<MediaStream>(resolve => { resolveStream = resolve; });
  const media = stubMedia({ delay: delayed });
  const signal = new AbortController();
  const started = (await load()).startVoiceRecording(signal.signal, vi.fn());
  signal.abort();
  await expect(started).rejects.toMatchObject({ name: "AbortError" });
  resolveStream(media.mic.stream);
  await vi.waitFor(() => expect(media.mic.stop).toHaveBeenCalled());
});

it("stops tracks and skips transcription when recording is cancelled", async () => {
  await fakeHome({ whisper: "#!/bin/sh\nsleep 30\n" });
  const media = stubMedia();
  const signal = new AbortController();
  const session = await (await load()).startVoiceRecording(signal.signal, vi.fn());
  signal.abort();
  await expect(session.stop()).rejects.toMatchObject({ name: "AbortError" });
  expect(media.mic.stop).toHaveBeenCalled();
});

it("kills whisper and cleans up when transcription is aborted", async () => {
  await fakeHome({ whisper: "#!/bin/sh\nsleep 30\n" });
  stubMedia();
  const signal = new AbortController();
  const before = await temps();
  const session = await (await load()).startVoiceRecording(signal.signal, vi.fn());
  const pending = session.stop();
  await vi.waitFor(async () => expect((await temps()).length).toBeGreaterThan(before.length));
  signal.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(async () => expect(await temps()).toEqual(before));
});

it("releases the microphone when MediaRecorder construction or start fails", async () => {
  await fakeHome();
  const ctor = stubMedia({ ctor: true });
  await expect((await load()).startVoiceRecording(new AbortController().signal, vi.fn())).rejects.toThrow("recorder");
  expect(ctor.mic.stop).toHaveBeenCalled();
  const start = stubMedia({ start: true });
  await expect((await load()).startVoiceRecording(new AbortController().signal, vi.fn())).rejects.toThrow("start");
  expect(start.mic.stop).toHaveBeenCalled();
});

it("releases the microphone on recorder error before stop and does not leave an unhandled rejection", async () => {
  await fakeHome();
  const media = stubMedia({ fail: true });
  const leaked: unknown[] = [];
  const onUnhandled = (reason: unknown) => leaked.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const session = await (await load()).startVoiceRecording(new AbortController().signal, vi.fn());
    await vi.waitFor(() => expect(media.mic.stop).toHaveBeenCalled());
    await expect(session.stop()).rejects.toThrow(/录音失败|Recording failed/);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(leaked).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

it("does not keep a process exit listener after load or after a finished session, and drains whisper stdout", async () => {
  await fakeHome({ whisper: `#!/bin/sh
outdir=.
audio=
model=
while [ $# -gt 0 ]; do
  case "$1" in
    --output_dir) outdir=$2; shift 2 ;;
    --model) model=$2; shift 2 ;;
    --output_format|--verbose|--fp16|--task|--language) shift 2 ;;
    --*) shift ;;
    *) audio=$1; shift ;;
  esac
done
dd if=/dev/zero bs=1024 count=256 2>/dev/null | tr '\\0' 'x'
case "$model" in /*) ;; *) exit 2 ;; esac
base=$(basename "$audio" .webm)
printf 'transcribed' > "$outdir/$base.txt"
` });
  stubMedia();
  const idle = process.listenerCount("exit");
  const voice = await load();
  expect(process.listenerCount("exit")).toBe(idle);
  const session = await voice.startVoiceRecording(new AbortController().signal, vi.fn());
  expect(process.listenerCount("exit")).toBeGreaterThan(idle);
  await expect(session.stop()).resolves.toBe("transcribed");
  expect(process.listenerCount("exit")).toBe(idle);
});

it("cleans leftover temp dirs when the process exits", async () => {
  const { home, bin } = await fakeHome({ whisper: "#!/bin/sh\nsleep 30\n" });
  const outfile = path.join(home, "voiceRecorder.cjs");
  const { build } = await import("esbuild");
  await build({ entryPoints: [path.resolve("src/ui/voiceRecorder.ts")], outfile, bundle: true, platform: "node", format: "cjs" });
  const runner = path.join(home, "exit-child.cjs");
  await writeFile(runner, `
    const { startVoiceRecording } = require(${JSON.stringify(outfile)});
    const stream = { getTracks: () => [{ stop() {} }] };
    Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: { getUserMedia: async () => stream } }, configurable: true });
    globalThis.MediaRecorder = class {
      state = "inactive"; mimeType = "audio/webm";
      start() { this.state = "recording"; }
      stop() { this.state = "inactive"; this.ondataavailable?.({ data: new Blob(["webm"]) }); this.onstop?.(); }
      static isTypeSupported() { return true; }
    };
    startVoiceRecording(new AbortController().signal, () => {}).then(session => {
      void session.stop();
      setTimeout(() => process.exit(0), 400);
    });
  `);
  const before = await temps();
  const child = spawn(process.execPath, [runner], { env: { ...process.env, HOME: home, PATH: bin + ":/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", chunk => { stderr += chunk; });
  const code = await new Promise<number>((resolve, reject) => { child.on("error", reject); child.on("close", value => resolve(value ?? 1)); });
  expect(code, stderr).toBe(0);
  expect(await temps()).toEqual(before);
});

it.skipIf(process.platform !== "darwin" || process.env.MIAO_LIVE_VOICE !== "1")("transcribes say+ffmpeg speech locally in English and Chinese", async () => {
  process.env.HOME = env.HOME;
  process.env.PATH = env.PATH ?? "/usr/bin:/bin";
  const voice = await load();
  expect(voice.hasLocalVoice()).toBe(true);
  const dir = await mkdtemp(path.join(tmpdir(), "miao-voice-say-"));
  roots.push(dir);
  const speak = async (file: string, voiceName: string | undefined, text: string) => {
    await new Promise<void>((resolve, reject) => {
      const args = [...(voiceName ? ["-v", voiceName] : []), "-o", file, text];
      const child = spawn("say", args, { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve() : reject(new Error("say failed")));
    });
  };
  const encode = async (input: string, output: string) => {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", input, "-c:a", "libopus", output], { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve() : reject(new Error("ffmpeg failed")));
    });
  };
  const transcribeBlob = async (webm: string) => {
    const { readFile } = await import("node:fs/promises");
    stubMedia({ blob: new Blob([await readFile(webm)], { type: "audio/webm" }) });
    const session = await voice.startVoiceRecording(new AbortController().signal, vi.fn());
    return session.stop();
  };

  const englishAiff = path.join(dir, "en.aiff"), englishWebm = path.join(dir, "en.webm");
  await speak(englishAiff, undefined, "The local voice transcription test is working.");
  await encode(englishAiff, englishWebm);
  const english = (await transcribeBlob(englishWebm)).toLowerCase();
  expect(english).toMatch(/voice|transcription|working|local/);

  const chineseAiff = path.join(dir, "zh.aiff"), chineseWebm = path.join(dir, "zh.webm");
  await speak(chineseAiff, "Tingting", "这是本地语音转写测试。");
  await encode(chineseAiff, chineseWebm);
  const chinese = await transcribeBlob(chineseWebm);
  expect(chinese).toMatch(/本地|语音|转写|测试/);
}, 420_000);
