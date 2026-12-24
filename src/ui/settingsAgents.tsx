import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AGENT_DISPLAY, AGENT_ORDER, effortLabel, type AgentKind, type RuntimeSelection
} from "../runtime/runtimeSelection";
import { agentConfigSummary, type Settings } from "../settingsModel";
import { RuntimeSelector } from "./runtimeSelector";
import { AgentIcon } from "./agentIcon";
import { buildModelLabels, modelMatchesQuery, modelPathParts } from "./modelLabels";
import { MenuItem } from "./popover";
import { Icon, useObservable } from "./shared";

export type AgentAvailability =
  | { status: "unknown" }
  | { status: "checking" }
  | { status: "ready"; version: string; binary: string }
  | { status: "unavailable"; detail: string }
  | { status: "disabled" };

export type SettingsAgentsHost = {
  fullAccess: (agent: AgentKind) => boolean;
  setFullAccess: (agent: AgentKind, enabled: boolean) => void;
  preferences: Settings;
  runtime: RuntimeSelection;
  availability: Record<AgentKind, AgentAvailability>;
  enabledCount: number;
  expanded?: AgentKind;
  setExpanded: (agent: AgentKind, open: boolean) => void;
  change: () => void;
  setShowAuthors: (value: boolean) => void;
  setEnabled: (agent: AgentKind, on: boolean) => void;
  setPath: (agent: AgentKind, path: string) => void;
  detect: (agent: AgentKind) => Promise<void>;
  setDefault: (agent: AgentKind, patch: { model?: string; thinking?: string }) => void;
};

function statusText(state: AgentAvailability): string {
  switch (state.status) {
    case "unknown": return "未检测";
    case "checking": return "正在检测…";
    case "ready": {
      const version = state.version.match(/\b[vV]?(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)/);
      return version ? "v" + version[1] : state.version;
    }
    case "unavailable": return "检测失败";
    case "disabled": return "已停用";
  }
}

function ModelPicker({ agent, host, efforts }: {
  agent: AgentKind; host: SettingsAgentsHost; efforts: string[];
}) {
  useObservable(host.runtime);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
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
  const choices = useMemo(() => ["", ...filtered.map(entry => entry.id)], [filtered]);
  const pick = (model: string) => { host.setDefault(agent, { model }); close(); };
  const onSearchKey = (event: { key: string; keyCode: number; isComposing?: boolean; preventDefault: () => void; stopPropagation: () => void }) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      close();
      return;
    }
    if (!choices.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight(index => (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      pick(choices[Math.min(highlight, choices.length - 1)] ?? "");
    }
  };
  useEffect(() => {
    if (!open) return;
    const root = panel.current;
    const search = root?.querySelector<HTMLInputElement>("input.miao-model-search");
    (search ?? root)?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.stopPropagation();
      event.preventDefault();
      close();
    };
    const doc = root?.ownerDocument ?? document;
    doc.addEventListener("keydown", onKey, true);
    return () => doc.removeEventListener("keydown", onKey, true);
  }, [open, close]);
  return <div class="miao-settings-model">
    <div class="miao-settings-model-controls">
      <button type="button" class="dropdown miao-settings-select"
        aria-haspopup="dialog" aria-expanded={open} title={selected?.title || def.model || "CLI 默认"}
        onClick={() => {
          setQuery("");
          setHighlight(0);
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
    {open && <div class="miao-settings-model-panel" ref={panel} role="dialog" aria-label="默认模型" tabIndex={-1}
      onKeyDown={onSearchKey}>
      {(catalog.models.length > 8 || loading) && <input class="miao-model-search" type="search" placeholder="搜索模型或提供商" value={query}
        onInput={event => { setQuery(event.currentTarget.value); setHighlight(0); }} />}
      <MenuItem text="CLI 默认" checked={!def.model} active={highlight === 0} onClick={() => pick("")} />
      <div class="miao-model-list">
        {filtered.map((entry, index) => {
          const label = labels.get(entry.id)!;
          return <MenuItem key={entry.id} text={label.primary} subtext={label.secondary || undefined} wrap
            title={label.title} checked={entry.id === def.model} active={highlight === index + 1}
            onClick={() => pick(entry.id)} />;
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
  const pathInput = useRef<HTMLInputElement>(null);
  const state = !enabled ? { status: "disabled" as const } : host.availability[agent];
  const def = host.preferences.defaults[agent] ?? { model: "", thinking: "" };
  const efforts = (() => {
    if (!host.runtime.hasCatalog(agent)) return def.thinking ? [def.thinking] : [];
    const catalog = host.runtime.catalog(agent);
    return (def.model ? catalog.models.find(item => item.id === def.model)?.efforts : undefined) ?? catalog.defaultEfforts;
  })();
  const fullAccess = host.fullAccess(agent);
  const alone = enabled && host.enabledCount <= 1;
  const meta = agentConfigSummary(host.preferences, agent);
  return <div class={"miao-agent-row" + (enabled ? "" : " is-disabled") + (expanded ? " is-open" : "")}>
    <div class="miao-agent-row-head">
      <button type="button" class="miao-agent-toggle" aria-expanded={expanded} onClick={toggle}>
        <Icon name="chevron" size={12} />
        <span class="miao-agent-copy">
          <strong><AgentIcon agent={agent} size={16} />{AGENT_DISPLAY[agent]}</strong>
          <small title={def.model || meta}>{meta}</small>
          <small class="miao-check-state" title={state.status === "unavailable" ? state.detail : state.status === "ready" ? state.binary : undefined}>{statusText(state)}</small>
        </span>
      </button>
      <Switch label={"启用 " + AGENT_DISPLAY[agent]} checked={enabled} disabled={alone}
        change={on => host.setEnabled(agent, on)} />
    </div>
    {expanded && <div class="miao-agent-row-body">
      <div class="miao-settings-field">
        <span>模型与思考强度</span>
        <ModelPicker agent={agent} host={host} efforts={efforts} />
      </div>
      <div class="miao-settings-field">
        <span>CLI 路径</span>
        <div class="miao-settings-path">
          <input type="text" spellcheck={false} placeholder="留空则自动查找，或输入绝对路径"
            aria-label={AGENT_DISPLAY[agent] + " CLI 路径"} ref={pathInput} defaultValue={path}
            onBlur={event => host.setPath(agent, event.currentTarget.value)}
            onKeyDown={event => { if (event.key === "Enter" && !event.isComposing) event.currentTarget.blur(); }} />
          <button type="button" class="miao-settings-btn" disabled={state.status === "checking" || !enabled}
            onClick={() => {
              if (pathInput.current) host.setPath(agent, pathInput.current.value);
              void host.detect(agent);
            }}>{state.status === "checking" ? "检测中…" : "检测"}</button>
        </div>
        <small>{state.status === "ready" ? state.binary + " · " + state.version
          : state.status === "unavailable" ? state.detail
            : "仅检测可执行文件与版本，不会验证登录状态。"}</small>
      </div>
      <Row name="完全访问权限" hint={permission(agent, fullAccess)}>
        <Switch label={AGENT_DISPLAY[agent] + " 完全访问权限"} checked={fullAccess} change={on => host.setFullAccess(agent, on)} />
      </Row>
    </div>}
  </div>;
}

function permission(agent: AgentKind, fullAccess: boolean) {
  if (fullAccess) return agent === "pi"
    ? "沿用 Pi 本机配置，可使用命令和文件工具。"
    : "可直接执行命令和修改库外文件，无需逐次确认。";
  switch (agent) {
    case "pi": return "仅启用只读工具，停用 MCP 和扩展，仍可读取库外文件。";
    case "codex": return "仅允许在工作区和临时目录等沙箱可写位置修改文件，不批准额外权限。";
    case "claude": return "沿用 Claude Code 已有授权，自动拒绝需要额外确认的请求。";
    default: return "沿用本机权限设置。工具请求授权时，可允许本次操作。";
  }
}

function Switch({ label, checked, disabled, change }: {
  label: string; checked: boolean; disabled?: boolean; change: (on: boolean) => void;
}) {
  return <div tabIndex={disabled ? -1 : 0} role="switch" aria-checked={checked} aria-label={label}
    class={"checkbox-container" + (checked ? " is-enabled" : "")} aria-disabled={!!disabled}
    onKeyDown={event => {
      if (!disabled && !event.repeat && (event.key === " " || event.key === "Enter")) {
        event.preventDefault();
        change(!checked);
      }
    }}
    title={disabled ? "需至少启用一个 Agent" : label} onClick={() => !disabled && change(!checked)} />;
}

function Row({ name, hint, children }: { name: string; hint?: string; children: preact.ComponentChildren }) {
  return <div class="setting-item">
    <div class="setting-item-info"><div class="setting-item-name">{name}</div>
      {hint && <div class="setting-item-description">{hint}</div>}</div>
    <div class="setting-item-control">{children}</div>
  </div>;
}

export function SettingsPage({ host }: { host: SettingsAgentsHost }) {
  const prefs = host.preferences;
  useObservable(host.runtime);
  const entries = prefs.entryAgents;
  const summary = (["chat", "slash"] as const).flatMap(key => {
    const agent = entries[key];
    return agent === "inherit" ? [] : [(key === "chat" ? "对话" : "AI 写作") + " · " + AGENT_DISPLAY[agent]];
  });
  const entry = (key: keyof typeof entries, label: string) =>
    <select class="dropdown" aria-label={label} value={entries[key]} onChange={event => {
      const value = event.currentTarget.value;
      if (key === "comment" && value === "personal") entries.comment = "personal";
      else if (value === "inherit") entries[key] = value;
      else {
        const agent = host.runtime.agents.find(a => a === value);
        if (!agent) return;
        entries[key] = agent;
      }
      host.change();
    }}>
      {key === "comment" && <option value="personal">仅保存评论</option>}
      <option value="inherit">跟随默认（{AGENT_DISPLAY[prefs.agent]}）</option>
      {host.runtime.agents.map(agent => <option key={agent} value={agent}>{AGENT_DISPLAY[agent]}</option>)}
    </select>;
  const [width, setWidth] = useState(prefs.floatingThreshold);
  const checking = host.runtime.agents.some(a => host.availability[a].status === "checking");
  return <>
    <h3>通用</h3>
    <Row name="默认 Agent" hint="新建时沿用你最近选择的 Agent 和模型。">
      <RuntimeSelector runtime={host.runtime} settings />
    </Row>
    <Row name="新建评论" hint={entries.comment === "personal" ? "仅保存在笔记库中。@Agent 可单独发送这条评论。" : "评论将发送给所选 Agent。"}>
      {entry("comment", "新建评论")}
    </Row>
    <details class="miao-entry-settings">
      <summary>分场景设置<small>{summary.join("、") || "对话和 AI 写作跟随默认"}</small></summary>
      <Row name="对话">{entry("chat", "对话")}</Row>
      <Row name="AI 写作">{entry("slash", "AI 写作")}</Row>
    </details>
    <Row name="默认对话窗口" hint="下次启动 Obsidian 时生效。">
      <select class="dropdown" aria-label="默认对话窗口" value={prefs.defaultShape} onChange={event => {
        prefs.defaultShape = event.currentTarget.value === "docked" ? "docked" : "expanded";
        host.change();
      }}><option value="expanded">悬浮窗</option><option value="docked">右侧停靠栏</option></select>
    </Row>
    <Row name="在段落前显示作者"><Switch checked={prefs.showAuthors} label="在段落前显示作者" change={host.setShowAuthors} /></Row>
    <Row name="评论栏自动收起宽度">
      <output>{width} px</output>
      <input type="range" class="slider" aria-label="评论栏自动收起宽度" min="640" max="1600" step="20"
        value={width} onInput={event => setWidth(event.currentTarget.valueAsNumber)}
        onChange={event => { prefs.floatingThreshold = event.currentTarget.valueAsNumber; host.change(); }} />
    </Row>
    <div class="miao-agent-heading"><h3>Agent</h3>
      <button type="button" disabled={checking} onClick={() => {
        for (const agent of host.runtime.agents) void host.detect(agent);
      }}>{checking ? "正在检测…" : "检测已启用的 Agent"}</button>
    </div>
    <div class="miao-agent-list">
      {AGENT_ORDER.map(agent => <AgentRow key={agent} agent={agent} host={host}
        expanded={host.expanded === agent} toggle={() => host.setExpanded(agent, host.expanded !== agent)} />)}
    </div>
    <details class="miao-permissions"><summary>权限与数据</summary>
      <p>各 Agent 的完全访问权限默认开启。展开对应 Agent 可单独关闭，仅对本机当前笔记库生效，从下一次发送起使用新设置。</p>
      <p>旧版关闭权限后未保留记录。如曾关闭，请在升级后重新关闭。</p>
      <p>插件将对话、评论、附件和编辑历史保存在当前笔记库的插件目录。评论和 AI 写作使用临时笔记副本，任务结束后清理。</p>
      <p>切换 Agent 时，会向新 Agent 发送部分问答和修改记录。仅保存的个人评论不参与交接。</p>
    </details>
  </>;
}
