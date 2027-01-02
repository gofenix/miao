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
export type VoicePhase = "idle" | "preparing" | "recording" | "transcribing" | "error" | "empty";

const DICTATION_LABEL = /start dictation|开始听写|開始聽寫|音声入力を開始|받아쓰기 시작|diktat starten|démarrer la dictée|iniciar dictado/i;
const BARS = 5;
const EMPTY_MS = 2500;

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

const idleBars = () => Array.from({ length: BARS }, () => 0.12);
const busyPhase = (phase: VoicePhase) => phase === "preparing" || phase === "recording" || phase === "transcribing";

const ownerListeners = new Set<() => void>();
let held: { owner: object; claim: number } | undefined;
let claimSeq = 0;

function notifyOwner() {
  for (const listener of ownerListeners) listener();
}

function claim(owner: object): number {
  if (held && held.owner !== owner) return 0;
  const id = ++claimSeq;
  held = { owner, claim: id };
  notifyOwner();
  return id;
}

function release(owner: object, id: number) {
  if (!id || held?.owner !== owner || held.claim !== id) return;
  held = undefined;
  notifyOwner();
}

function takenByOther(owner: object) {
  return !!held && held.owner !== owner;
}

export type VoiceInputOptions = {
  owner: unknown;
  disabled?: boolean;
  enabled?: boolean;
  focus: () => void;
  help: (text: string) => void;
  insert?: (text: string) => boolean | void;
  waitUntilReady?: () => void | Promise<void>;
  dictation?: Dictation | null;
};

export type VoiceInput = {
  local: boolean;
  phase: VoicePhase;
  bars: number[];
  elapsed: number;
  preview: string;
  error: string;
  fallback: boolean;
  subscribeMeter: (listener: () => void) => () => void;
  preparing: boolean;
  recording: boolean;
  transcribing: boolean;
  blocksSubmission: boolean;
  freezesEditor: boolean;
  sendPending: boolean;
  busyElsewhere: boolean;
  dictation?: Dictation;
  start: (doc?: Document) => void;
  stop: () => void;
  cancel: () => void;
  retry: () => void;
  dismiss: () => void;
  submitAfterDictation: (run: () => void | Promise<void>) => boolean;
  startDictation: (doc: Document) => void;
};

export function useVoiceInput(options: VoiceInputOptions): VoiceInput {
  const enabled = options.enabled !== false;
  const local = useMemo(() => enabled && hasLocalVoice(), [enabled]);
  const dictation = useMemo(() => options.dictation === undefined ? hostDictation() : options.dictation ?? undefined, [options.dictation]);
  const owner = useMemo(() => ({ key: options.owner }), [options.owner]);
  const rootDoc = useRef<Document>(typeof document === "undefined" ? undefined as unknown as Document : document);
  const target = useRef<Element | null>(null);
  const abort = useRef<AbortController>();
  const session = useRef<{ stop: () => Promise<string> }>();
  const generation = useRef(0);
  const alive = useRef(true);
  const finishing = useRef(false);
  const pending = useRef<(() => void | Promise<void>) | undefined>(undefined);
  const insertRef = useRef(options.insert);
  const helpRef = useRef(options.help);
  const focusRef = useRef(options.focus);
  const waitRef = useRef(options.waitUntilReady);
  insertRef.current = options.insert;
  helpRef.current = options.help;
  focusRef.current = options.focus;
  waitRef.current = options.waitUntilReady;
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [error, setError] = useState("");
  const [fallback, setFallback] = useState(false);
  const [sendPending, setSendPending] = useState(false);
  const [, setOwnerTick] = useState(0);
  const phaseRef = useRef(phase);
  const claimRef = useRef(0);
  const barsRef = useRef(idleBars());
  const elapsedRef = useRef(0);
  const previewRef = useRef("");
  const meterListeners = useRef(new Set<() => void>());
  const subscribeMeter = useRef((listener: () => void) => {
    meterListeners.current.add(listener);
    return () => { meterListeners.current.delete(listener); };
  }).current;
  const paintMeter = () => { for (const listener of meterListeners.current) listener(); };
  const resetMeter = () => {
    barsRef.current = idleBars();
    elapsedRef.current = 0;
    previewRef.current = "";
    paintMeter();
  };
  phaseRef.current = phase;

  const resetUi = (next: VoicePhase = "idle") => {
    setPhase(next);
    resetMeter();
    if (next !== "error") setError("");
    if (next === "idle") { setFallback(false); setSendPending(false); pending.current = undefined; }
  };
  const halt = (paint = true, keepError = false) => {
    generation.current++;
    finishing.current = false;
    pending.current = undefined;
    abort.current?.abort();
    abort.current = undefined;
    session.current = undefined;
    release(owner, claimRef.current);
    claimRef.current = 0;
    if (!paint || !alive.current) return;
    setSendPending(false);
    if (!keepError) resetUi("idle");
    else { setPhase("error"); resetMeter(); setSendPending(false); }
  };
  const endDictation = () => {
    const input = target.current;
    target.current = null;
    if (input && input.ownerDocument.activeElement === input && input.ownerDocument.hasFocus()) dictation?.stop();
  };

  const seenOwner = useRef(owner);
  useLayoutEffect(() => {
    const bump = () => setOwnerTick(tick => tick + 1);
    ownerListeners.add(bump);
    return () => { ownerListeners.delete(bump); };
  }, []);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; endDictation(); halt(false); }; }, [owner, dictation]);
  useLayoutEffect(() => {
    if (seenOwner.current === owner) return;
    seenOwner.current = owner;
    halt();
  }, [owner]);
  useLayoutEffect(() => { if (options.disabled) { endDictation(); halt(); } }, [options.disabled]);
  useLayoutEffect(() => {
    if (phase !== "recording") return;
    const started = Date.now();
    const tick = () => {
      const next = Math.floor((Date.now() - started) / 1000);
      if (next === elapsedRef.current) return;
      elapsedRef.current = next;
      paintMeter();
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [phase]);
  useLayoutEffect(() => {
    if (phase !== "empty") return;
    const timer = setTimeout(() => { if (alive.current) resetUi("idle"); }, EMPTY_MS);
    return () => clearTimeout(timer);
  }, [phase]);
  useLayoutEffect(() => {
    if (!busyPhase(phase)) return;
    const doc = rootDoc.current;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      halt();
    };
    doc.addEventListener("keydown", onKey, true);
    return () => doc.removeEventListener("keydown", onKey, true);
  }, [phase, owner]);

  const offerFallback = dictation ? tr("可改用系统听写。", " You can use system dictation instead.") : "";
  const fail = (reason: unknown, fallbackText: string) => {
    if (aborted(reason) || !alive.current) return;
    pending.current = undefined;
    setSendPending(false);
    setError(messageOf(reason, fallbackText) + offerFallback);
    if (dictation) setFallback(true);
    halt(true, true);
  };

  const finishLocal = async (submit: boolean) => {
    const current = session.current;
    const mine = generation.current;
    if (!current || finishing.current) return;
    finishing.current = true;
    if (submit) setSendPending(true);
    setPhase("transcribing");
    try {
      const text = (await current.stop()).trim();
      if (!alive.current || generation.current !== mine) return;
      await waitRef.current?.();
      if (!alive.current || generation.current !== mine) return;
      session.current = undefined;
      abort.current = undefined;
      release(owner, claimRef.current);
      claimRef.current = 0;
      finishing.current = false;
      if (!text) {
        pending.current = undefined;
        setSendPending(false);
        resetUi("empty");
        return;
      }
      const wrote = insertRef.current?.(text);
      if (wrote === false) {
        pending.current = undefined;
        setSendPending(false);
        resetUi("idle");
        return;
      }
      const run = pending.current;
      pending.current = undefined;
      if (run) {
        await waitRef.current?.();
        if (!alive.current || generation.current !== mine) return;
        try { await run(); }
        finally { if (alive.current && generation.current === mine) resetUi("idle"); }
        return;
      }
      resetUi("idle");
    } catch (reason) {
      if (!alive.current || generation.current !== mine) return;
      finishing.current = false;
      fail(reason, tr("语音识别失败。", "Speech recognition failed."));
    }
  };

  const beginLocal = async () => {
    if (!enabled || options.disabled || !local) return;
    if (takenByOther(owner)) return;
    halt(false);
    const claimed = claim(owner);
    if (!claimed) return;
    claimRef.current = claimed;
    setFallback(false);
    setError("");
    const mine = generation.current;
    const signal = (abort.current = new AbortController()).signal;
    setPhase("preparing");
    try {
      focusRef.current();
      const next = await startVoiceRecording(signal, level => {
        if (!alive.current || generation.current !== mine || signal.aborted) return;
        const value = Math.max(0.08, Math.min(1, Number.isFinite(level) ? level : 0));
        barsRef.current = [...barsRef.current.slice(1), value];
        paintMeter();
      }, text => {
        if (!alive.current || generation.current !== mine || signal.aborted) return;
        previewRef.current = text;
        paintMeter();
      }, reason => {
        if (!alive.current || generation.current !== mine) return;
        fail(reason, tr("语音识别失败。", "Speech recognition failed."));
      });
      if (!alive.current || generation.current !== mine || signal.aborted) {
        void next.stop().catch(() => {});
        release(owner, claimed);
        if (claimRef.current === claimed) claimRef.current = 0;
        return;
      }
      session.current = next;
      setPhase("recording");
    } catch (reason) {
      if (!alive.current || generation.current !== mine) return;
      fail(reason, tr("无法开始录音。", "Couldn’t start recording."));
    }
  };

  const startDictation = (doc: Document) => {
    rootDoc.current = doc;
    focusRef.current();
    if (!dictation) return helpRef.current(dictationHelp());
    try {
      dictation.start();
      const input = doc.activeElement;
      target.current = input !== doc.body ? input : null;
      setFallback(false);
    } catch { helpRef.current(dictationHelp()); }
  };

  const busyElsewhere = takenByOther(owner);
  return {
    local, phase, error, fallback, subscribeMeter,
    get bars() { return barsRef.current; },
    get elapsed() { return elapsedRef.current; },
    get preview() { return previewRef.current; },
    preparing: phase === "preparing",
    recording: phase === "recording",
    transcribing: phase === "transcribing",
    blocksSubmission: busyPhase(phase),
    freezesEditor: sendPending,
    sendPending, busyElsewhere, dictation,
    start: (doc?: Document) => { if (doc) rootDoc.current = doc; void beginLocal(); },
    stop: () => { void finishLocal(false); },
    cancel: () => halt(),
    retry: () => { halt(); void beginLocal(); },
    dismiss: () => halt(),
    submitAfterDictation: run => {
      const current = phaseRef.current;
      if (current === "preparing" || options.disabled) return false;
      if (current !== "recording" && current !== "transcribing") return false;
      if (pending.current) return true;
      pending.current = run;
      setSendPending(true);
      if (current === "recording") void finishLocal(true);
      return true;
    },
    startDictation
  };
}

function VoiceMeter({ voice, disabled = false, token, focus }: {
  voice: VoiceInput; disabled?: boolean; token?: unknown; focus?: () => void;
}) {
  const root = useRef<HTMLElement>(null);
  const [previewHost, setPreviewHost] = useState<HTMLElement | null>(null);
  const [, setMeterTick] = useState(0);
  useLayoutEffect(() => voice.subscribeMeter(() => setMeterTick(tick => tick + 1)), [voice.subscribeMeter]);
  useLayoutEffect(() => {
    if (!voice.preview || voice.phase === "idle") { setPreviewHost(null); return; }
    const tools = root.current?.closest(".miao-composer-tools");
    const parent = tools?.parentElement;
    if (!tools || !parent) { setPreviewHost(null); return; }
    const host = tools.ownerDocument.createElement("div");
    host.className = "miao-voice-preview-host";
    parent.insertBefore(host, tools);
    setPreviewHost(host);
    return () => { host.remove(); setPreviewHost(null); };
  }, [!!voice.preview, voice.phase, token]);

  const previewNode = voice.preview && voice.phase !== "idle" ? <PreviewLine text={voice.preview} /> : null;
  const live = voice.phase === "recording";
  const waiting = voice.phase === "preparing";
  if (voice.local && (busyPhase(voice.phase) || voice.phase === "error" || voice.phase === "empty")) {
    if (voice.phase === "empty") {
      return <span ref={root} class="miao-voice-live miao-voice-empty" role="status">{tr("没有听到语音", "No speech heard")}</span>;
    }
    if (voice.phase === "error") {
      return <span ref={root} class="miao-voice-live miao-voice-error" role="status">
        <span class="miao-voice-error-text">{voice.error}</span>
        <button type="button" class="miao-text-button miao-voice-retry" aria-label={tr("重新录音", "Record again")}
          title={tr("重新录音", "Record again")} onMouseDown={event => event.preventDefault()}
          onClick={() => voice.retry()}>{tr("重录", "Retry")}</button>
        <button type="button" class="miao-icon-button miao-voice-dismiss" aria-label={tr("关闭语音错误", "Dismiss voice error")}
          title={tr("关闭", "Dismiss")} onMouseDown={event => event.preventDefault()}
          onClick={() => voice.dismiss()}><Icon name="close" /></button>
        {voice.fallback && voice.dictation && <button type="button" class="miao-text-button miao-voice-fallback"
          aria-label={tr("改用系统听写", "Use system dictation")} title={tr("改用系统听写", "Use system dictation")}
          onMouseDown={event => event.preventDefault()}
          onClick={event => { const doc = event.currentTarget.ownerDocument; voice.dismiss(); voice.startDictation(doc); }}>{tr("改用系统听写", "Use system dictation")}</button>}
      </span>;
    }
    return <span ref={root} class="miao-voice-live" role="status" aria-live="polite"
      aria-label={waiting ? tr("等待麦克风…", "Waiting for microphone…") : live ? tr("正在录音", "Recording") : tr("转写中…", "Transcribing…")}>
      {previewHost ? createPortal(previewNode, previewHost) : previewNode}
      {live && <>
        <span class="miao-voice-bars" aria-hidden="true">
          {voice.bars.map((level, index) => <i key={index} style={{ height: Math.round(3 + level * 11) + "px" }} />)}
        </span>
        <span class="miao-voice-time">{clock(voice.elapsed)}</span>
        <button type="button" class="miao-icon-button miao-voice-stop" aria-label={tr("停止录音", "Stop recording")}
          title={tr("停止录音", "Stop recording")} onMouseDown={event => event.preventDefault()}
          onClick={() => voice.stop()}><Icon name="check" /></button>
      </>}
      {(waiting || !live) && <span class="miao-voice-status">{waiting ? tr("等待麦克风…", "Waiting for microphone…") : tr("转写中…", "Transcribing…")}</span>}
      <button type="button" class="miao-icon-button miao-voice-cancel" aria-label={tr("取消语音输入", "Cancel voice input")}
        title={tr("取消", "Cancel")} onMouseDown={event => event.preventDefault()}
        onClick={() => voice.cancel()}><Icon name="close" /></button>
    </span>;
  }

  const label = voice.local ? tr("开始语音输入", "Start voice input")
    : voice.dictation ? tr("开始系统听写", "Start system dictation") : tr("系统听写帮助", "System dictation help");
  return <span ref={root} class="miao-voice-idle">
    <button type="button" class={"miao-icon-button miao-voice-button" + (!voice.local && !voice.dictation ? " is-help" : "")}
      aria-label={label} title={label} disabled={disabled || voice.busyElsewhere}
      onMouseDown={event => event.preventDefault()}
      onClick={event => {
        const doc = event.currentTarget.ownerDocument;
        if (voice.local) { focus?.(); voice.start(doc); return; }
        voice.startDictation(doc);
      }}>
      <MicIcon />
    </button>
  </span>;
}

function StandaloneVoiceButton({ focus, help, disabled = false, dictation, insert, token, waitUntilReady }: {
  focus: () => void; help: (text: string) => void; disabled?: boolean; dictation?: Dictation | null;
  insert?: (text: string) => boolean | void; token?: unknown; waitUntilReady?: () => void | Promise<void>;
}) {
  const voice = useVoiceInput({ owner: token ?? "voice", disabled, focus, help, insert, waitUntilReady, dictation });
  return <VoiceMeter voice={voice} disabled={disabled} token={token} focus={focus} />;
}

export function VoiceButton({ focus, help, disabled = false, dictation, insert, token, waitUntilReady, session }: {
  focus?: () => void; help?: (text: string) => void; disabled?: boolean; dictation?: Dictation | null;
  insert?: (text: string) => boolean | void; token?: unknown; waitUntilReady?: () => void | Promise<void>; session?: VoiceInput;
}) {
  if (session) return <VoiceMeter voice={session} disabled={disabled} token={token} />;
  return <StandaloneVoiceButton focus={focus!} help={help!} disabled={disabled}
    dictation={dictation} insert={insert} token={token} waitUntilReady={waitUntilReady} />;
}
