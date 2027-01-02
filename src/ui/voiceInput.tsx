import { tr } from "../i18n";
import { createPortal } from "preact/compat";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Icon } from "./shared";
import { hasLocalVoice, startVoiceRecording } from "./voiceRecorder";

type NativeItem = { label?: string; enabled?: boolean; submenu?: { items?: NativeItem[] } | null; click?: (event?: unknown, win?: unknown, contents?: unknown) => void };
type NativeRemote = {
  Menu?: { getApplicationMenu?: () => { items?: NativeItem[] } | null; sendActionToFirstResponder?: (action: string) => void };
  systemPreferences?: { getUserDefault?: (key: string, type: string) => unknown };
  getCurrentWindow?: () => unknown;
  getCurrentWebContents?: () => unknown;
};
export type Dictation = { start: () => void; stop: () => void };

const DICTATION_LABEL = /start dictation|开始听写|開始聽寫|音声入力を開始|받아쓰기 시작|diktat starten|démarrer la dictée|iniciar dictado/i;
const BARS = 5;

function findItem(items: readonly NativeItem[] | undefined): NativeItem | undefined {
  for (const item of items ?? []) {
    if (item.enabled !== false && item.click && DICTATION_LABEL.test(item.label ?? "")) return item;
    const nested = findItem(item.submenu?.items);
    if (nested) return nested;
  }
}

function electronRemote(win: Window): NativeRemote | undefined {
  const load = (win as Window & { require?: (id: string) => unknown }).require;
  if (typeof load !== "function") return;
  try {
    const remote = (load("electron") as { remote?: NativeRemote } | undefined)?.remote;
    if (remote?.Menu) return remote;
  } catch { /* not an Electron renderer */ }
  try { return load("@electron/remote") as NativeRemote; } catch { return undefined; }
}

function platformOf(win: Window): string {
  if (typeof process !== "undefined" && process.platform) return process.platform;
  const agent = win.navigator?.userAgent ?? "";
  return /Mac/.test(agent) ? "darwin" : /Win/.test(agent) ? "win32" : "linux";
}

/** macOS system dictation through Electron's native menu, when reachable. */
export function findDictation(win: Window = window, platform = platformOf(win)): Dictation | undefined {
  if (platform !== "darwin") return;
  try {
    const remote = electronRemote(win);
    const Menu = remote?.Menu;
    if (!remote || !Menu) return;
    try { if (remote.systemPreferences?.getUserDefault?.("NSDisabledDictationMenuItem", "boolean") === true) return; } catch { /* unknown */ }
    const send = typeof Menu.sendActionToFirstResponder === "function" ? (action: string) => Menu.sendActionToFirstResponder!(action) : undefined;
    const stop = () => { try { send?.("stopDictation:"); } catch { /* already gone */ } };
    // AppKit inserts "Start Dictation" natively, so it is absent from Menu.items; send the same action.
    if (send) return { start: () => send("startDictation:"), stop };
    const item = findItem(Menu.getApplicationMenu?.()?.items);
    if (item) return { start: () => item.click!({}, remote.getCurrentWindow?.(), remote.getCurrentWebContents?.()), stop };
  } catch { /* fall back to help */ }
}

export function dictationHelp(platform = platformOf(window)): string {
  if (platform === "darwin") return tr("系统听写帮助：输入框已聚焦，按两下 Fn（🌐）键或选择菜单栏「编辑 → 开始听写」。",
    "System dictation help: the input is focused. Press Fn (🌐) twice or choose Edit → Start Dictation.");
  if (platform === "win32") return tr("系统听写帮助：输入框已聚焦，按 Win + H 开始语音输入。",
    "System dictation help: the input is focused. Press Win + H to start voice typing.");
  return tr("系统听写帮助：当前系统没有可直接启动的听写，请使用输入法自带的语音输入。",
    "System dictation help: this system has no dictation to start. Use your input method’s voice input.");
}

let cached: { value: Dictation | undefined } | undefined;
const hostDictation = () => (cached ??= { value: typeof window === "undefined" ? undefined : findDictation(window) }).value;

/** Dictation help that lasts only while the input and its target stay as they were when opened. */
export function useVoiceHelp(context: readonly unknown[]) {
  const [shown, setShown] = useState<{ text: string; context: readonly unknown[] }>();
  const stale = !!shown && (shown.context.length !== context.length || shown.context.some((value, i) => !Object.is(value, context[i])));
  useLayoutEffect(() => { if (stale) setShown(undefined); }, [stale]);
  return {
    text: shown && !stale ? shown.text : "",
    show: (text: string) => setShown(text ? { text, context } : undefined),
    hide: () => { if (shown) setShown(undefined); }
  };
}

function clock(seconds: number): string {
  const m = Math.floor(seconds / 60), s = seconds % 60;
  return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
}

function aborted(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { name?: string }).name === "AbortError";
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function MicIcon() {
  return <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11a7 7 0 0 0 14 0M12 18v3" />
  </svg>;
}

function PreviewLine({ text }: { text: string }) {
  const line = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (line.current) line.current.scrollLeft = line.current.scrollWidth; }, [text]);
  return <div ref={line} class="miao-voice-preview" role="status">{text}</div>;
}

export function VoiceButton({ focus, help, disabled = false, dictation: given, insert, token }: {
  focus: () => void; help: (text: string) => void; disabled?: boolean; dictation?: Dictation | null;
  insert?: (text: string) => void; token?: unknown;
}) {
  const local = useMemo(() => hasLocalVoice(), []);
  const dictation = useMemo(() => given === undefined ? hostDictation() : given ?? undefined, [given]);
  const target = useRef<Element | null>(null);
  const root = useRef<HTMLElement>(null);
  const abort = useRef<AbortController>();
  const session = useRef<{ stop: () => Promise<string> }>();
  const generation = useRef(0);
  const alive = useRef(true);
  const insertRef = useRef(insert);
  const helpRef = useRef(help);
  insertRef.current = insert;
  helpRef.current = help;
  const [phase, setPhase] = useState<"idle" | "starting" | "recording" | "transcribing">("idle");
  const [bars, setBars] = useState(() => Array.from({ length: BARS }, () => 0.12));
  const [elapsed, setElapsed] = useState(0);
  const [preview, setPreview] = useState("");
  const [fallback, setFallback] = useState(false);
  const [previewHost, setPreviewHost] = useState<HTMLElement | null>(null);
  const endDictation = () => {
    const input = target.current;
    target.current = null;
    if (input && input.ownerDocument.activeElement === input && input.ownerDocument.hasFocus()) dictation?.stop();
  };
  const halt = (paint = true) => {
    generation.current++;
    abort.current?.abort();
    abort.current = undefined;
    session.current = undefined;
    if (!paint || !alive.current) return;
    setPhase("idle");
    setElapsed(0);
    setPreview("");
    setBars(Array.from({ length: BARS }, () => 0.12));
  };
  useLayoutEffect(() => endDictation, [dictation]);
  useLayoutEffect(() => { if (disabled) { endDictation(); halt(); } }, [disabled]);
  useLayoutEffect(() => {
    alive.current = true;
    setPhase("idle");
    setElapsed(0);
    setPreview("");
    setFallback(false);
    setBars(Array.from({ length: BARS }, () => 0.12));
    return () => { alive.current = false; endDictation(); halt(false); };
  }, [token]);
  useLayoutEffect(() => {
    if (phase !== "recording") return;
    const started = Date.now();
    const tick = () => setElapsed(Math.floor((Date.now() - started) / 1000));
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [phase]);
  useLayoutEffect(() => {
    if (!preview || phase === "idle") { setPreviewHost(null); return; }
    const tools = root.current?.closest(".miao-composer-tools");
    const parent = tools?.parentElement;
    if (!tools || !parent) { setPreviewHost(null); return; }
    const host = tools.ownerDocument.createElement("div");
    host.className = "miao-voice-preview-host";
    parent.insertBefore(host, tools);
    setPreviewHost(host);
    return () => { host.remove(); setPreviewHost(null); };
  }, [!!preview, phase, token]);

  const offerFallback = dictation ? tr("可改用系统听写。", " You can use system dictation instead.") : "";
  const fail = (error: unknown, fallbackText: string) => {
    if (aborted(error)) return;
    helpRef.current(messageOf(error, fallbackText) + offerFallback);
    if (dictation) setFallback(true);
  };

  const startDictation = (doc: Document) => {
    focus();
    if (!dictation) return help(dictationHelp());
    try {
      dictation.start();
      const input = doc.activeElement;
      target.current = input !== doc.body ? input : null;
      setFallback(false);
    } catch { help(dictationHelp()); }
  };

  const beginLocal = async () => {
    halt();
    setFallback(false);
    const mine = generation.current;
    const signal = (abort.current = new AbortController()).signal;
    setPhase("starting");
    try {
      const next = await startVoiceRecording(signal, level => {
        if (!alive.current || generation.current !== mine || signal.aborted) return;
        const value = Math.max(0.08, Math.min(1, Number.isFinite(level) ? level : 0));
        setBars(prev => [...prev.slice(1), value]);
      }, text => {
        if (!alive.current || generation.current !== mine || signal.aborted) return;
        setPreview(text);
      }, error => {
        if (!alive.current || generation.current !== mine) return;
        halt();
        fail(error, tr("语音识别失败。", "Speech recognition failed."));
      });
      if (!alive.current || generation.current !== mine || signal.aborted) {
        void next.stop().catch(() => {});
        return;
      }
      session.current = next;
      setPhase("recording");
    } catch (error) {
      if (!alive.current || generation.current !== mine) return;
      halt();
      fail(error, tr("无法开始录音。", "Couldn’t start recording."));
    }
  };

  const finishLocal = async () => {
    const current = session.current;
    const mine = generation.current;
    if (!current) return;
    setPhase("transcribing");
    try {
      const text = (await current.stop()).trim();
      if (!alive.current || generation.current !== mine) return;
      const write = insertRef.current;
      halt();
      if (!alive.current) return;
      if (text) write?.(text);
      else helpRef.current(tr("没有识别到语音。", "No speech recognized."));
    } catch (error) {
      if (!alive.current || generation.current !== mine) return;
      halt();
      fail(error, tr("语音识别失败。", "Speech recognition failed."));
    }
  };

  const previewNode = preview && phase !== "idle" ? <PreviewLine text={preview} /> : null;

  if (local && phase !== "idle") {
    const live = phase === "recording";
    const waiting = phase === "starting";
    return <span ref={root} class="miao-voice-live" role="status" aria-live="polite"
      aria-label={waiting ? tr("等待麦克风…", "Waiting for microphone…") : live ? tr("正在录音", "Recording") : tr("转写中…", "Transcribing…")}>
      {previewHost ? createPortal(previewNode, previewHost) : previewNode}
      {live && <>
        <span class="miao-voice-dot" aria-hidden="true" />
        <span class="miao-voice-bars" aria-hidden="true">
          {bars.map((level, index) => <i key={index} style={{ height: Math.round(3 + level * 11) + "px" }} />)}
        </span>
        <span class="miao-voice-time">{clock(elapsed)}</span>
        <button type="button" class="miao-icon-button miao-voice-stop" aria-label={tr("停止并填入", "Stop and insert")}
          title={tr("停止并填入", "Stop and insert")} onMouseDown={event => event.preventDefault()}
          onClick={() => void finishLocal()}><Icon name="check" /></button>
      </>}
      {(waiting || !live) && <span class="miao-voice-status">{waiting ? tr("等待麦克风…", "Waiting for microphone…") : tr("转写中…", "Transcribing…")}</span>}
      <button type="button" class="miao-icon-button miao-voice-cancel" aria-label={tr("取消语音输入", "Cancel voice input")}
        title={tr("取消", "Cancel")} onMouseDown={event => event.preventDefault()}
        onClick={() => halt()}><Icon name="close" /></button>
    </span>;
  }

  const label = local ? tr("开始语音输入", "Start voice input")
    : dictation ? tr("开始系统听写", "Start system dictation") : tr("系统听写帮助", "System dictation help");
  return <span ref={root} class="miao-voice-idle">
    <button type="button" class={"miao-icon-button miao-voice-button" + (!local && !dictation ? " is-help" : "")}
      aria-label={label} title={label} disabled={disabled}
      onMouseDown={event => event.preventDefault()}
      onClick={event => {
        const doc = event.currentTarget.ownerDocument;
        focus();
        if (local) { void beginLocal(); return; }
        if (!dictation) return help(dictationHelp());
        try {
          dictation.start();
          const input = doc.activeElement;
          target.current = input !== doc.body ? input : null;
        } catch { help(dictationHelp()); }
      }}>
      <MicIcon />
    </button>
    {fallback && dictation && <button type="button" class="miao-text-button miao-voice-fallback"
      aria-label={tr("改用系统听写", "Use system dictation")} title={tr("改用系统听写", "Use system dictation")}
      onMouseDown={event => event.preventDefault()}
      onClick={event => startDictation(event.currentTarget.ownerDocument)}>{tr("改用系统听写", "Use system dictation")}</button>}
  </span>;
}
