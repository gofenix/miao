import { useEffect, useRef, useState } from "preact/hooks";
import { remainingChecks, type Companion, type Finding, type Watch } from "../core/companion";
import { errorText } from "../core/types";
import { AGENT_DISPLAY } from "../runtime/runtimeSelection";
import { MenuItem } from "./popover";

function terms(w: Watch) {
  const when = w.trigger === "once" ? "现在检查一次" :
    (w.trigger === "daily" ? "每 " + (w.intervalHours ?? 24) + " 小时" : "更新后 15 分钟 · 每 24 小时最多一次") + " · " + new Date(w.expires).toLocaleDateString() + " 到期 · 最多再检查 " + remainingChecks(w) + " 次";
  return [AGENT_DISPLAY[w.runtime.agent], w.runtime.model || "CLI 默认", w.runtime.thinking, when].filter(Boolean).join(" · ");
}

function WatchLine({ board, w, open, focusFinding }: { board: Companion; w: Watch; open?: boolean; focusFinding?: string }) {
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const done = !w.running && (w.used >= w.limit || w.expires <= Date.now());
  const state = done ? "已结束" : w.paused ? "已暂停" : w.running ? "正在查看" : "正在跟进";
  const reports = board.data.findings.filter(f => f.kind === "watch" && f.target === w.id);
  const opened = useRef<string>();
  useEffect(() => {
    if (!focusFinding || opened.current === focusFinding) return;
    const hit = reports.find(f => f.id === focusFinding && !f.read);
    if (hit) {
      opened.current = focusFinding;
      board.seen(hit);
    }
  }, [focusFinding, board, reports]);
  return <details class="miao-follow-line" open={open || undefined}>
    <summary>{AGENT_DISPLAY[w.runtime.agent]} {state} · {w.question.slice(0, 42)}</summary>
    <div>{w.paths.join("、")} · {terms(w)} · 已检查 {w.used} 次</div>
    {w.question.length > 42 && <div>{w.question}</div>}
    {w.reason && !reports.length && <div>{w.reason}</div>}
    {reports.map(f => <details key={f.id} open={focusFinding === f.id || undefined} onToggle={e => { if (e.currentTarget.open) board.seen(f); }}>
      <summary>{f.read ? "" : "未读 · "}{new Date(f.at).toLocaleString()}</summary>
      <div class="miao-follow-result">{f.text}</div>
    </details>)}
    {!done && !w.invalid && <button type="button" onClick={() => {
      try { setError(""); if (w.paused) board.resume(w); else board.pause(w); }
      catch (e) { setError(errorText(e)); }
    }}>{w.paused ? "继续跟进" : "暂停"}</button>}
    <button type="button" onClick={() => reports.length && !confirm ? setConfirm(true) : board.cancel(w)}>{reports.length ? confirm ? "确认删除本机结果" : "移除" : done ? "移除" : "停止跟进"}</button>
    {error && <div role="alert">{error}</div>}
  </details>;
}

export function FollowMenu({ board, jump, focusWatch }: {
  board: Companion; jump: (f: Finding) => void;
  focusWatch?: { watchId: string; findingId?: string };
}) {
  const unread = board.unread.filter(f => f.kind !== "watch");
  return <>
    {!!unread.length && <details class="miao-follow-line"><summary>未读回复与修改 · {unread.length}</summary>
      {unread.map(f => <MenuItem key={f.id} text={f.title} subtext={f.path} onClick={() => jump(f)} />)}
      <button type="button" onClick={() => board.markRepliesRead()}>全部标为已读</button>
    </details>}
    {!!board.data.watches.length && <details class="miao-follow-line" open={!!focusWatch || undefined}><summary>跟进记录{board.unread.some(f => f.kind === "watch") ? " · 有更新" : ""}</summary>
      {board.data.watches.map(w => <WatchLine board={board} w={w} key={w.id}
        open={focusWatch?.watchId === w.id} focusFinding={focusWatch?.watchId === w.id ? focusWatch.findingId : undefined} />)}
    </details>}
  </>;
}
