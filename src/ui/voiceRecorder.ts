import { tr } from "../i18n";
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, rmSync, statSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

type Tools = { whisper: string; ffmpeg: string; model: string };
const MODELS = ["large-v3-turbo.pt", "turbo.pt", "large-v3.pt", "large-v2.pt", "large.pt", "large-v1.pt", "medium.pt", "small.pt", "base.pt", "tiny.pt", "medium.en.pt", "small.en.pt", "base.en.pt", "tiny.en.pt"];
const temps = new Set<string>();
const kids = new Set<ChildProcess>();
let memo: { key: string; found: Tools | null } | undefined;
let live = 0, armed = false;

function abortError() { return new DOMException(tr("已停止", "Stopped"), "AbortError"); }
function key() { return [process.platform, homedir(), process.env.PATH ?? process.env.Path ?? "", process.env.XDG_CACHE_HOME ?? ""].join("\0"); }
function executable(name: string): boolean {
  try { accessSync(name, process.platform === "win32" ? constants.F_OK : constants.X_OK); return statSync(name).isFile(); }
  catch { return false; }
}
function dirs(): string[] {
  const raw = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).map(dir => dir.replace(/^"|"$/g, "")).filter(dir => path.isAbsolute(dir));
  if (process.platform !== "win32") raw.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", path.join(homedir(), ".local/bin"));
  return [...new Set(raw)];
}
function findBin(name: string): string | undefined {
  for (const dir of dirs()) for (const fileName of process.platform === "win32" ? [name + ".exe", name] : [name]) {
    const bin = path.join(dir, fileName);
    if (executable(bin)) return bin;
  }
}
function findModel(): string | undefined {
  const roots = [...new Set([path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "whisper"), path.join(homedir(), ".cache", "whisper")])];
  for (const root of roots) for (const name of MODELS) {
    const model = path.join(root, name);
    try { if (statSync(model).isFile() && statSync(model).size > 0) return model; } catch { /* next */ }
  }
}
function tools(): Tools | null {
  const stamp = key();
  if (memo?.key === stamp) return memo.found;
  const whisper = findBin("whisper"), ffmpeg = findBin("ffmpeg"), model = findModel();
  memo = { key: stamp, found: whisper && ffmpeg && model ? { whisper, ffmpeg, model } : null };
  return memo.found;
}

/** Local OpenAI whisper + ffmpeg + an already-downloaded model. Never downloads. */
export function hasLocalVoice(): boolean { return tools() !== null; }

function kill(child: ChildProcess) {
  const pid = child.pid;
  if (pid == null) return;
  if (process.platform === "win32") { try { child.kill(); } catch { /* gone */ } return; }
  try { process.kill(-pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* gone */ } }
  const harder = setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }, 1200);
  harder.unref?.();
}
function wipe() {
  for (const child of kids) kill(child);
  kids.clear();
  for (const dir of temps) try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
  temps.clear();
}
function arm() {
  if (armed) return;
  armed = true;
  process.on("exit", wipe);
}
function disarm() {
  if (!armed || live || temps.size || kids.size) return;
  armed = false;
  process.off("exit", wipe);
}

function spawnEnv(found: Tools): NodeJS.ProcessEnv {
  const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === "PATH") ?? "PATH";
  const extra = [path.dirname(found.ffmpeg), path.dirname(found.whisper), ...dirs()];
  return { ...process.env, [pathKey]: [...new Set(extra)].join(path.delimiter) };
}

async function transcribe(audio: string, dir: string, found: Tools, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw abortError();
  const child = spawn(found.whisper, [audio, "--model", found.model, "--output_dir", dir, "--output_format", "txt", "--verbose", "False", "--fp16", "False", "--task", "transcribe"], {
    cwd: dir, env: spawnEnv(found), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32"
  });
  kids.add(child);
  arm();
  let stderr = "";
  child.stdout?.resume();
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
  const stop = () => kill(child);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", value => resolve(value ?? 1));
    });
    if (signal.aborted) throw abortError();
    if (code !== 0) throw new Error(tr("本地语音转写失败。", "Local speech transcription failed.") + (stderr.trim() ? " " + stderr.trim().slice(-500) : ""));
    const text = await readFile(path.join(dir, path.basename(audio, path.extname(audio)) + ".txt"), "utf8");
    return text.trim();
  } finally {
    signal.removeEventListener("abort", stop);
    kids.delete(child);
    disarm();
  }
}

function meter(stream: MediaStream, onLevel: (level: number) => void): () => void {
  const Ctor = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return () => {};
  let ctx: AudioContext | undefined, timer: ReturnType<typeof setInterval> | undefined, last = 0;
  try {
    ctx = new Ctor();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    timer = setInterval(() => {
      const now = Date.now();
      if (now - last < 50) return;
      last = now;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const sample of data) { const value = (sample - 128) / 128; sum += value * value; }
      onLevel(Math.min(1, Math.sqrt(sum / data.length) * 3));
    }, 50);
  } catch { /* levels optional */ }
  return () => { if (timer) clearInterval(timer); void ctx?.close().catch(() => {}); };
}

function mimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return;
  return ["audio/webm;codecs=opus", "audio/webm", "audio/webm;codecs=pcm"].find(type => MediaRecorder.isTypeSupported?.(type));
}

/** Capture microphone audio, then transcribe locally with whisper. */
export async function startVoiceRecording(signal: AbortSignal, onLevel: (level: number) => void): Promise<{ stop: () => Promise<string> }> {
  const found = tools();
  if (!found) throw new Error(tr("未找到本地 whisper、ffmpeg 或已下载的模型。", "Local whisper, ffmpeg, or a downloaded model was not found."));
  if (signal.aborted) throw abortError();
  const media = globalThis.navigator?.mediaDevices;
  if (!media?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error(tr("当前环境不能录音。", "Recording is not available in this environment."));

  let stream: MediaStream | undefined, released = false;
  const pending = media.getUserMedia({ audio: true, video: false });
  pending.then(got => { if (released || signal.aborted) for (const track of got.getTracks()) track.stop(); }).catch(() => {});
  let onWaitAbort: (() => void) | undefined;
  try {
    stream = await Promise.race([pending, new Promise<never>((_, reject) => {
      onWaitAbort = () => reject(abortError());
      if (signal.aborted) onWaitAbort();
      else signal.addEventListener("abort", onWaitAbort, { once: true });
    })]);
  } catch (error) {
    released = true;
    throw error;
  } finally {
    if (onWaitAbort) signal.removeEventListener("abort", onWaitAbort);
  }
  if (signal.aborted) { released = true; for (const track of stream.getTracks()) track.stop(); throw abortError(); }

  const chunks: Blob[] = [];
  let recorder: MediaRecorder | undefined, stopMeter = () => {}, fail: unknown, finish: (() => void) | undefined;
  const ended = new Promise<void>(resolve => { finish = resolve; });
  const onAbort = () => release();
  const release = () => {
    if (released) return;
    released = true;
    stopMeter();
    try { if (recorder && recorder.state !== "inactive") recorder.stop(); } catch { /* already stopped */ }
    for (const track of stream!.getTracks()) track.stop();
    signal.removeEventListener("abort", onAbort);
    finish?.();
    live = Math.max(0, live - 1);
    disarm();
  };
  live++;
  arm();
  try {
    const type = mimeType();
    recorder = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream);
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = () => finish?.();
    recorder.onerror = () => { fail = new Error(tr("录音失败。", "Recording failed.")); release(); };
    stopMeter = meter(stream, level => { if (!released) onLevel(level); });
    signal.addEventListener("abort", onAbort, { once: true });
    recorder.start(250);
  } catch (error) {
    release();
    throw error;
  }

  let stopping: Promise<string> | undefined;
  return { stop: () => stopping ??= (async () => {
    try {
      if (signal.aborted) throw abortError();
      if (fail) throw fail;
      if (recorder && recorder.state !== "inactive") recorder.stop();
      await ended;
      release();
      if (fail) throw fail;
      if (signal.aborted) throw abortError();
      const blob = new Blob(chunks, { type: recorder?.mimeType || "audio/webm" });
      if (!blob.size) return "";
      const dir = await mkdtemp(path.join(tmpdir(), "miao-voice-"));
      temps.add(dir);
      arm();
      await chmod(dir, 0o700);
      try {
        const audio = path.join(dir, "clip.webm");
        await writeFile(audio, Buffer.from(await blob.arrayBuffer()));
        return await transcribe(audio, dir, found, signal);
      } finally {
        temps.delete(dir);
        await rm(dir, { recursive: true, force: true });
        disarm();
      }
    } catch (error) {
      release();
      throw error;
    }
  })() };
}
