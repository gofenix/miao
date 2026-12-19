import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AGENT_DISPLAY, AGENT_ORDER, effortLabel, type AgentKind, type RuntimeSelection
} from "../runtime/runtimeSelection";
import type { Settings } from "../settingsModel";
import { buildModelLabels, modelMatchesQuery, modelPathParts } from "./modelLabels";
import { MenuItem } from "./popover";
import { Icon, useObservable } from "./shared";

function rowSummary(settings: Settings, agent: AgentKind): string {
  const def = settings.defaults[agent];
  const model = def?.model ? modelPathParts(def.model).leaf : "CLI 默认";
  const thinking = def?.thinking ? effortLabel(def.thinking) : "CLI 默认";
  return model + " · " + thinking;
}

export type AgentAvailability =
  | { status: "unknown" }
  | { status: "checking" }
  | { status: "ready"; version: string; binary: string }
  | { status: "unavailable"; detail: string }
  | { status: "disabled" };

export type SettingsAgentsHost = {
  preferences: Settings;
  runtime: RuntimeSelection;
  availability: Record<AgentKind, AgentAvailability>;
  enabledCount: number;
  expanded: Partial<Record<AgentKind, boolean>>;
  setExpanded: (agent: AgentKind, open: boolean) => void;
  change: () => void;
  redrawEntries: () => void;
  setEnabled: (agent: AgentKind, on: boolean) => void;
  setPath: (agent: AgentKind, path: string) => void;
  detect: (agent: AgentKind) => Promise<void>;
  setDefault: (agent: AgentKind, patch: { model?: string; thinking?: string }) => void;
};

function statusText(state: AgentAvailability): string {
  switch (state.status) {
    case "unknown": return "未检测";
    case "checking": return "正在检测…";
    case "ready": return "v" + state.version;
    case "unavailable": return "不可用";
    case "disabled": return "已停用";
  }
}

function ModelPicker({ agent, host, efforts }: {
  agent: AgentKind; host: SettingsAgentsHost; efforts: string[];
}) {
  useObservable(host.runtime);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const def = host.preferences.defaults[agent] ?? { model: "", thinking: "" };
  const catalog = host.runtime.catalog(agent);
  const loading = host.runtime.loading.has(agent);
  const labels = useMemo(() => buildModelLabels(catalog.models), [catalog.models]);
  const selected = def.model ? labels.get(def.model) : undefined;
  const short = selected?.short || (def.model ? modelPathParts(def.model).leaf + "（已保存）" : "CLI 默认");
  const filtered = useMemo(() => {
    if (!query.trim()) return catalog.models;
    return catalog.models.filter(entry => modelMatchesQuery(entry, query));
  }, [catalog.models, query]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      close();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, close]);
  return <div class="miao-settings-model">
    <div class="miao-settings-model-controls">
      <button type="button" class="dropdown miao-settings-select"
        aria-haspopup="dialog" aria-expanded={open} title={selected?.title || def.model || "CLI 默认"}
        onClick={() => {
          setQuery("");
          setOpen(value => !value);
          if (!open && !host.runtime.hasCatalog(agent)) void host.runtime.load(false, agent);
        }}>
        <span>{short}</span>
      </button>
      {!!efforts.length && <select class="dropdown" value={def.thinking} aria-label="默认思考强度"
        onChange={event => host.setDefault(agent, { thinking: event.currentTarget.value })}>
        <option value="">思考强度 · CLI 默认</option>
        {efforts.map(level => <option key={level} value={level}>思考强度 · {effortLabel(level)}</option>)}
      </select>}
    </div>
    {open && <div class="miao-settings-model-panel" ref={panel} role="dialog" aria-label="默认模型">
      {(catalog.models.length > 8 || loading) && <input class="miao-model-search" type="search" placeholder="搜索模型或提供商" value={query}
        ref={el => el?.focus({ preventScroll: true })} onInput={event => setQuery(event.currentTarget.value)} />}
      <MenuItem text="CLI 默认" checked={!def.model} onClick={() => { host.setDefault(agent, { model: "" }); close(); }} />
      <div class="miao-model-list">
        {filtered.map(entry => {
          const label = labels.get(entry.id)!;
          return <MenuItem key={entry.id} text={label.primary} subtext={label.secondary || undefined} wrap
            title={label.title} checked={entry.id === def.model}
            onClick={() => { host.setDefault(agent, { model: entry.id }); close(); }} />;
        })}
        {!filtered.length && <div class="miao-menu-empty">{loading ? "正在获取模型…" : query ? "未找到匹配的模型" : "未能获取模型列表，可继续使用 CLI 默认"}</div>}
      </div>
      <div class="miao-menu-divider" />
      <MenuItem text={loading ? "正在获取模型…" : "刷新模型列表"} disabled={loading}
        onClick={() => void host.runtime.load(true, agent)} />
    </div>}
  </div>;
}

function AgentRow({ agent, host, expanded, toggle }: {
  agent: AgentKind; host: SettingsAgentsHost; expanded: boolean; toggle: () => void;
}) {
  useObservable(host.runtime);
  const enabled = host.preferences.enabled[agent] !== false;
  const pathKey = `${agent}Path` as const;
  const path = host.preferences[pathKey];
  const state = !enabled ? { status: "disabled" as const } : host.availability[agent];
  const def = host.preferences.defaults[agent] ?? { model: "", thinking: "" };
  const efforts = (() => {
    if (!host.runtime.hasCatalog(agent)) return def.thinking ? [def.thinking] : [];
    const catalog = host.runtime.catalog(agent);
    return (def.model ? catalog.models.find(item => item.id === def.model)?.efforts : undefined) ?? catalog.defaultEfforts;
  })();
  const alone = enabled && host.enabledCount <= 1;
  const meta = [statusText(state), rowSummary(host.preferences, agent)].filter(Boolean).join(" · ");
  return <div class={"miao-agent-row" + (enabled ? "" : " is-disabled") + (expanded ? " is-open" : "")}>
    <div class="miao-agent-row-head">
      <button type="button" class="miao-agent-toggle" aria-expanded={expanded} onClick={toggle}>
        <Icon name="chevron" size={12} />
        <span class="miao-agent-copy">
          <strong>{AGENT_DISPLAY[agent]}</strong>
          <small title={state.status === "unavailable" ? state.detail : state.status === "ready" ? state.binary : undefined}>{meta}</small>
        </span>
      </button>
      <div class="setting-item-control miao-agent-switch" title={alone ? "需至少启用一个 Agent" : (enabled ? "停用此 Agent" : "启用此 Agent")}>
        <input type="checkbox" class="checkbox-style" role="switch" checked={enabled} disabled={alone}
          onChange={event => host.setEnabled(agent, event.currentTarget.checked)}
          onClick={event => event.stopPropagation()} />
      </div>
    </div>
    {expanded && <div class="miao-agent-row-body">
      <div class="miao-settings-field">
        <div class="miao-settings-path">
          <input type="text" spellcheck={false} placeholder="留空则自动查找，或输入绝对路径"
            value={path} onChange={event => host.setPath(agent, event.currentTarget.value)} />
          <button type="button" class="mod-cta miao-settings-btn" disabled={state.status === "checking" || !enabled}
            onClick={() => void host.detect(agent)}>{state.status === "checking" ? "检测中…" : "检测"}</button>
        </div>
        <small>{state.status === "ready" ? state.binary + " · " + state.version
          : state.status === "unavailable" ? state.detail
            : "仅检测可执行文件与版本，不会验证登录状态。"}</small>
      </div>
      <div class="miao-settings-field">
        <ModelPicker agent={agent} host={host} efforts={efforts} />
      </div>
    </div>}
  </div>;
}

export function SettingsAgentsPanel({ host }: { host: SettingsAgentsHost }) {
  return <div class="miao-agent-list">
    {AGENT_ORDER.map(agent => <AgentRow key={agent} agent={agent} host={host}
      expanded={!!host.expanded[agent]}
      toggle={() => host.setExpanded(agent, !host.expanded[agent])} />)}
  </div>;
}
