import { getLanguage, tr } from "../i18n";
import { spawn, type ChildProcess } from "node:child_process";
import { hasSpeechHelper, speechHelperPath } from "./speechHelper";

const kids = new Set<ChildProcess>();
let live = 0, armed = false;

function abortError() { return new DOMException(tr("已停止", "Stopped"), "AbortError"); }

/** Native Apple speech helper is available on this machine. */
export function hasLocalVoice(): boolean { return hasSpeechHelper(); }

function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill("SIGTERM"); } catch { /* gone */ }
}
function wipe() {
  for (const child of kids) kill(child);
  kids.clear();
}
function arm() {
  if (armed) return;
  armed = true;
  process.on("exit", wipe);
}
function disarm() {
  if (!armed || live || kids.size) return;
  armed = false;
  process.off("exit", wipe);
}

function tagOf(value: string): string { return value.replace(/_/g, "-"); }

function simplifiedChinese(tag: string): boolean {
  return /^zh(?:-Hans(?:-|$)|-CN$|-SG$|$)/i.test(tag);
}

function traditionalChinese(ui: string, nav: { languages?: readonly string[]; language?: string } | undefined): string | undefined {
  if (!/^zh(?:-Hant(?:-|$)|-TW$|-HK$|-MO$)/i.test(ui)) return;
  if (/-(TW|HK|MO)$/i.test(ui)) return "zh-" + ui.slice(-2).toUpperCase();
  const pool = [...(nav?.languages ?? []), nav?.language ?? ""].map(tagOf);
  const hit = pool.find(tag => /^zh(?:-Hant)?-(TW|HK|MO)$/i.test(tag) || /^zh-(TW|HK|MO)$/i.test(tag));
  if (hit) return "zh-" + hit.slice(-2).toUpperCase();
  return "zh-TW";
}

/** Chinese Obsidian UI overrides the system list; otherwise keep the preferred system language. */
export function speechLocale(
  nav: { languages?: readonly string[]; language?: string } | undefined = globalThis.navigator,
  ui: string = getLanguage()
): string {
  const uiTag = tagOf(ui || "");
  if (simplifiedChinese(uiTag)) return "zh-CN";
  const traditional = traditionalChinese(uiTag, nav);
  if (traditional) return traditional;
  const preferred = (nav?.languages?.length ? nav.languages[0] : "") || nav?.language || "en-US";
  const tag = tagOf(preferred);
  if (/^zh-Hans(?:-|$)/i.test(tag) || /^zh$/i.test(tag)) return "zh-CN";
  return tag;
}

function pcm16(input: Float32Array, fromRate: number): Buffer {
  const ratio = fromRate / 16000;
  const length = Math.max(0, Math.floor(input.length / ratio));
  const buf = Buffer.allocUnsafe(length * 2);
  for (let i = 0; i < length; i++) {
    const sample = input[Math.min(input.length - 1, Math.floor(i * ratio))] ?? 0;
    const value = Math.max(-1, Math.min(1, sample));
    buf.writeInt16LE(value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff), i * 2);
  }
  return buf;
}

function rms(input: Float32Array): number {
  let sum = 0;
  for (const sample of input) sum += sample * sample;
  return Math.min(1, Math.sqrt(sum / Math.max(1, input.length)) * 3);
}

function audioContext(): AudioContext {
  const Ctor = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) throw new Error(tr("当前环境不能录音。", "Recording is not available in this environment."));
  try { return new Ctor({ sampleRate: 16000 }); }
  catch { return new Ctor(); }
}

type HelperEvent = { partial?: string; final?: string; error?: string };

function helperMessage(raw: string): string {
  const text = raw.trim();
  if (/^locale not installed$/i.test(text)) return tr("未安装该语言的系统语音资源。", "The system speech language pack is not installed.");
  if (/^unsupported locale$/i.test(text)) return tr("不支持该系统语言。", "This system language is not supported.");
  return text;
}

/** Stream 16 kHz mono PCM to the Apple speech helper and return the final text. */
export async function startVoiceRecording(
  signal: AbortSignal,
  onLevel: (level: number) => void,
  onPartial?: (text: string) => void,
  onError?: (error: unknown) => void
): Promise<{ stop: () => Promise<string> }> {
  if (!hasSpeechHelper()) throw new Error(tr("当前环境不能使用原生语音识别。", "Native speech recognition is not available."));
  if (signal.aborted) throw abortError();
  const media = globalThis.navigator?.mediaDevices;
  if (!media?.getUserMedia) throw new Error(tr("当前环境不能录音。", "Recording is not available in this environment."));

  const helper = await speechHelperPath();
  if (signal.aborted) throw abortError();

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
  const onEarlyAbort = () => { for (const track of stream!.getTracks()) track.stop(); };
  signal.addEventListener("abort", onEarlyAbort, { once: true });

  let child: ChildProcess | undefined;
  let ctx: AudioContext | undefined;
  let processor: ScriptProcessorNode | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let mute: GainNode | undefined;
  let fail: unknown, settled = false, ending = false, lastLevel = 0, partial = "", final: string | undefined, stdout = "", stderr = "";
  let finish: ((error?: unknown) => void) | undefined;
  const ended = new Promise<void>((resolve, reject) => {
    finish = error => { if (settled) return; settled = true; error ? reject(error) : resolve(); };
  });

  const report = (error: unknown) => {
    if (fail || signal.aborted) return;
    fail = error;
    onError?.(error);
    release();
    finish?.(error);
  };

  const onAbort = () => { release(); finish?.(abortError()); };
  const release = () => {
    if (released) return;
    released = true;
    try { processor && (processor.onaudioprocess = null); } catch { /* already gone */ }
    try { source?.disconnect(); } catch { /* already gone */ }
    try { processor?.disconnect(); } catch { /* already gone */ }
    try { mute?.disconnect(); } catch { /* already gone */ }
    void ctx?.close().catch(() => {});
    for (const track of stream!.getTracks()) track.stop();
    try { child?.stdin?.end(); } catch { /* already closed */ }
    if (child) { kill(child); kids.delete(child); }
    signal.removeEventListener("abort", onAbort);
    signal.removeEventListener("abort", onEarlyAbort);
    live = Math.max(0, live - 1);
    disarm();
  };

  const takeLine = (line: string) => {
    if (!line) return;
    let event: HelperEvent;
    try { event = JSON.parse(line) as HelperEvent; }
    catch { return; }
    if (typeof event.error === "string" && event.error.trim()) {
      report(new Error(helperMessage(event.error)));
      return;
    }
    if (typeof event.partial === "string") {
      partial = event.partial;
      if (!released) onPartial?.(partial);
    }
    if (typeof event.final === "string") final = event.final;
  };

  live++;
  arm();
  try {
    child = spawn(helper, [speechLocale()], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    kids.add(child);
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      let cut: number;
      while ((cut = stdout.indexOf("\n")) >= 0) {
        takeLine(stdout.slice(0, cut).trim());
        stdout = stdout.slice(cut + 1);
      }
    });
    child.on("error", error => report(error));
    child.on("close", code => {
      if (stdout.trim()) takeLine(stdout.trim());
      stdout = "";
      kids.delete(child!);
      if (released || signal.aborted) { finish?.(signal.aborted ? abortError() : undefined); return; }
      if (fail) { finish?.(fail); return; }
      if (code || final === undefined) {
        report(new Error(tr("语音识别失败。", "Speech recognition failed.") + (stderr.trim() ? " " + helperMessage(stderr.trim()).slice(-500) : "")));
        return;
      }
      finish?.();
    });
    child.stdin?.on("error", () => {
      if (!ending && !released) report(new Error(tr("语音识别失败。", "Speech recognition failed.")));
    });

    ctx = audioContext();
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    source = ctx.createMediaStreamSource(stream);
    processor = ctx.createScriptProcessor(1024, 1, 1);
    mute = ctx.createGain();
    mute.gain.value = 0;
    processor.onaudioprocess = event => {
      if (released || signal.aborted || !child?.stdin?.writable) return;
      const input = event.inputBuffer.getChannelData(0);
      const now = Date.now();
      if (now - lastLevel >= 50) { lastLevel = now; onLevel(rms(input)); }
      try { child.stdin.write(pcm16(input, ctx!.sampleRate)); }
      catch { if (!ending) report(new Error(tr("语音识别失败。", "Speech recognition failed."))); }
    };
    source.connect(processor);
    processor.connect(mute);
    mute.connect(ctx.destination);
    signal.removeEventListener("abort", onEarlyAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) { onAbort(); throw abortError(); }
    void ended.catch(() => {});
  } catch (error) {
    signal.removeEventListener("abort", onEarlyAbort);
    release();
    throw error;
  }

  let stopping: Promise<string> | undefined;
  return { stop: () => stopping ??= (async () => {
    try {
      if (signal.aborted) throw abortError();
      if (fail) throw fail;
      ending = true;
      try { processor && (processor.onaudioprocess = null); } catch { /* already gone */ }
      try { source?.disconnect(); } catch { /* already gone */ }
      try { processor?.disconnect(); } catch { /* already gone */ }
      for (const track of stream!.getTracks()) track.stop();
      try { child?.stdin?.end(); } catch { /* already closed */ }
      await ended;
      if (fail) throw fail;
      if (signal.aborted) throw abortError();
      if (final === undefined) throw new Error(tr("语音识别失败。", "Speech recognition failed."));
      release();
      return final.trim();
    } catch (error) {
      release();
      throw error;
    }
  })() };
}
