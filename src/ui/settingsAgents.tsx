import { tr } from "../i18n";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AGENT_DISPLAY, AGENT_ORDER, effortLabel, type AgentKind, type RuntimeSelection
} from "../runtime/runtimeSelection";
import { agentConfigSummary, type DefaultShape, type Settings } from "../settingsModel";
import { RuntimeSelector } from "./runtimeSelector";
import { AgentIcon } from "./agentIcon";
import { buildModelLabels, modelMatchesQuery, modelPathParts } from "./modelLabels";
import { MenuItem, Popover } from "./popover";
import { Icon, useObservable } from "./shared";

export type AgentAvailability =
  | { status: "unknown" }
  | { status: "checking" }
  | { status: "ready"; version: string; binary: string }
  | { status: "missing" }
  | { status: "unavailable"; detail: string }
  | { status: "disabled" };

export type SettingsAgentsHost = {
  issueEnvironment: string;
  fullAccess: boolean;
  setFullAccess: (enabled: boolean) => void;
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
    case "unknown": return "";
    case "checking": return tr("正在检测…", "Checking…");
    case "ready": {
      const version = state.version.match(/\b[vV]?(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)/);
      return version ? "v" + version[1] : state.version;
    }
    case "missing": return tr("未安装", "Not installed");
    case "unavailable": return tr("检测失败", "Check failed");
    case "disabled": return "";
  }
}

function ModelPicker({ agent, host, efforts }: {
  agent: AgentKind; host: SettingsAgentsHost; efforts: string[];
}) {
  useObservable(host.runtime);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const def = host.preferences.defaults[agent] ?? { model: "", thinking: "" };
  const catalog = host.runtime.catalog(agent);
  const loading = host.runtime.loading.has(agent);
  const labels = useMemo(() => buildModelLabels(catalog.models), [catalog.models]);
  const selected = def.model ? labels.get(def.model) : undefined;
  const short = selected?.short || (def.model ? modelPathParts(def.model).leaf : tr("默认", "Default"));
  const filtered = useMemo(() => {
    if (!query.trim()) return catalog.models;
    return catalog.models.filter(entry => modelMatchesQuery(entry, query));
  }, [catalog.models, query]);
  const showDefault = !query.trim();
  const count = filtered.length + Number(showDefault);
  const pick = (model: string) => {
    host.setDefault(agent, { model });
    close();
    trigger.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!open) return;
    if (highlight && highlight >= count) { setHighlight(0); return; }
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, highlight, count, filtered]);
  return <div class="miao-settings-model">
    <div class="miao-settings-model-controls">
      <button type="button" ref={trigger} class="dropdown miao-settings-select"
        aria-haspopup="dialog" aria-expanded={open} aria-label={selected?.title || def.model || tr("默认", "Default")}
        onClick={() => {
          setQuery("");
          setHighlight(0);
          setOpen(value => !value);
          if (!open && !host.runtime.hasCatalog(agent)) void host.runtime.load(false, agent);
        }}>
        <span>{short}</span>
      </button>
      {!!efforts.length && <select class="dropdown" value={def.thinking} aria-label={tr("默认思考强度", "Default reasoning effort")}
        onChange={event => host.setDefault(agent, { thinking: event.currentTarget.value })}>
        <option value="">{tr("思考强度 · 默认", "Effort · Default")}</option>
        {efforts.map(level => <option key={level} value={level}>{tr("思考强度 · ", "Effort · ")}{effortLabel(level)}</option>)}
      </select>}
    </div>
    {open && <Popover anchor={trigger} close={close} label={tr("默认模型", "Default model")} width={320} className="miao-settings-model-panel">
      <input class="miao-model-search" type="search" placeholder={tr("搜索模型或提供商", "Search models or providers")} aria-label={tr("搜索模型或提供商", "Search models or providers")} value={query}
        onInput={event => { setQuery(event.currentTarget.value); setHighlight(0); }}
        onKeyDown={event => {
          if (event.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (count) setHighlight(index => (index + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
          } else if (event.key === "Enter") {
            event.preventDefault();
            const model = showDefault && highlight === 0 ? "" : filtered[highlight - Number(showDefault)]?.id;
            if (model !== undefined) pick(model);
          }
        }} />
      <div class="miao-model-list" ref={list}>
        {showDefault && <MenuItem text={tr("默认", "Default")} checked={!def.model} active={highlight === 0} onClick={() => pick("")} />}
        {filtered.map((entry, index) => {
          const label = labels.get(entry.id)!;
          return <MenuItem key={entry.id} text={label.primary} subtext={label.secondary || undefined} wrap
            title={label.title} checked={entry.id === def.model} active={highlight === index + Number(showDefault)}
            onClick={() => pick(entry.id)} />;
        })}
        {!filtered.length && <div class="miao-menu-empty">{loading ? tr("正在获取模型…", "Loading models…") : !showDefault ? tr("未找到匹配的模型", "No matching models") : tr("暂时没拉到模型列表，可以先用默认配置", "Can’t load models. You can still use the default.")}</div>}
      </div>
      <div class="miao-menu-divider" />
      <MenuItem text={loading ? tr("正在获取模型…", "Loading models…") : tr("刷新模型列表", "Refresh models")} disabled={loading}
        onClick={() => void host.runtime.load(true, agent)} />
    </Popover>}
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
  const alone = enabled && host.enabledCount <= 1;
  const meta = agentConfigSummary(host.preferences, agent);
  const status = statusText(state);
  const detail = state.status === "ready" ? state.binary : state.status === "unavailable" ? state.detail : undefined;
  return <div class={"miao-agent-row" + (enabled ? "" : " is-disabled") + (expanded ? " is-open" : "")}>
    <div class="miao-agent-row-head" onClick={event => {
      if (!(event.target as Element).closest('[role="switch"]')) toggle();
    }}>
      <button type="button" class="miao-agent-toggle" aria-expanded={expanded}>
        <strong><AgentIcon agent={agent} size={18} />{AGENT_DISPLAY[agent]}</strong>
        <small class="miao-agent-model" title={def.model || meta}>{def.model || def.thinking ? meta : ""}</small>
        {status && <small class="miao-check-state" data-status={state.status} title={detail}>{status}</small>}
      </button>
      <Switch label={tr("启用 ", "Enable ") + AGENT_DISPLAY[agent]} checked={enabled} disabled={alone}
        change={on => host.setEnabled(agent, on)} />
      <span class="miao-agent-chevron"><Icon name="chevron" size={14} /></span>
    </div>
    {expanded && <div class="miao-agent-row-body">
      <Row name={tr("默认模型", "Default model")} className="miao-model-row">
        <ModelPicker agent={agent} host={host} efforts={efforts} />
      </Row>
      <Row name={tr("CLI 路径", "CLI path")} className="miao-path-row" hint={detail}>
        <div class="miao-settings-path">
          <input type="text" spellcheck={false} placeholder={tr("自动查找", "Auto-detect")}
            aria-label={AGENT_DISPLAY[agent] + tr(" CLI 路径", " CLI path")} ref={pathInput} defaultValue={path}
            onBlur={event => {
              const trimmed = event.currentTarget.value.trim();
              event.currentTarget.value = trimmed;
              host.setPath(agent, trimmed);
            }}
            onKeyDown={event => { if (event.key === "Enter" && !event.isComposing) event.currentTarget.blur(); }} />
          <button type="button" class="miao-settings-btn" disabled={state.status === "checking" || !enabled}
            onClick={() => {
              if (pathInput.current) {
                const trimmed = pathInput.current.value.trim();
                pathInput.current.value = trimmed;
                host.setPath(agent, trimmed);
              }
              void host.detect(agent);
            }}>{state.status === "checking" ? tr("检测中…", "Checking…") : tr("检测", "Detect")}</button>
        </div>
      </Row>
    </div>}
  </div>;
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
    title={disabled ? tr("需至少启用一个 Agent", "Keep at least one agent enabled") : label} onClick={() => !disabled && change(!checked)} />;
}

function Row({ name, hint, children, className }: {
  name: string; hint?: string; className?: string; children: preact.ComponentChildren;
}) {
  return <div class={className ? "setting-item " + className : "setting-item"}>
    <div class="setting-item-info"><div class="setting-item-name">{name}</div>
      {hint && <div class="setting-item-description">{hint}</div>}</div>
    <div class="setting-item-control">{children}</div>
  </div>;
}

const shapeOptions = (): { value: DefaultShape; label: string }[] => [
  { value: "remember", label: tr("记住上次状态", "Last used") },
  { value: "minimized", label: tr("最小化胶囊", "Minimized") },
  { value: "expanded", label: tr("悬浮窗", "Floating") },
  { value: "docked", label: tr("右侧停靠栏", "Right sidebar") }
];

const issues = "https://github.com/gofenix/miao/issues";

function Feedback({ environment }: { environment: string }) {
  const bug = new URLSearchParams({ template: "bug.yml", environment });
  return <>
    <h3>{tr("反馈", "Feedback")}</h3>
    <section class="miao-setting-list">
      <div class="miao-feedback">
        <div class="setting-item-description">{tr(
          "GitHub Issues 公开可见。报告问题时，链接只附带 Miao 和 Obsidian 版本及操作系统名称，不包含笔记或对话。",
          "GitHub issues are public. The bug report link includes only your Miao and Obsidian versions and operating system name. It excludes notes and chats."
        )}</div>
        <div class="miao-feedback-links">
          <a href={`${issues}/new?${bug}`} target="_blank" rel="noopener noreferrer">{tr("报告问题", "Report a bug")}</a>
          <a href={`${issues}/new?template=feature.yml`} target="_blank" rel="noopener noreferrer">{tr("功能建议", "Request a feature")}</a>
          <a href={issues} target="_blank" rel="noopener noreferrer">{tr("查看反馈", "View issues")}</a>
        </div>
      </div>
    </section>
  </>;
}

export function SettingsPage({ host }: { host: SettingsAgentsHost }) {
  const prefs = host.preferences;
  useObservable(host.runtime);
  const entries = prefs.entryAgents;
  const summary = (["chat", "slash"] as const).flatMap(key => {
    const agent = entries[key];
    return agent === "inherit" ? [] : [(key === "chat" ? tr("对话", "Chat") : tr("AI 写作", "AI writing")) + " · " + AGENT_DISPLAY[agent]];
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
      {key === "comment" && <option value="personal">{tr("仅保存评论", "Save comment only")}</option>}
      <option value="inherit">{tr(`跟随默认（${AGENT_DISPLAY[prefs.agent]}）`, `Default (${AGENT_DISPLAY[prefs.agent]})`)}</option>
      {host.runtime.agents.map(agent => <option key={agent} value={agent}>{AGENT_DISPLAY[agent]}</option>)}
    </select>;
  const [width, setWidth] = useState(prefs.floatingThreshold);
  const checking = host.runtime.agents.some(a => host.availability[a].status === "checking");
  const probed = host.runtime.agents.some(a => host.availability[a].status !== "unknown");
  return <>
    <h3>{tr("协作", "Collaboration")}</h3>
    <section class="miao-setting-list">
      <Row name={tr("默认 Agent", "Default agent")} hint={tr("对话、评论和 AI 写作会记住你最近选过的搭档和模型。", "Chat, comments, and AI writing remember your last agent and model.")}>
        <RuntimeSelector runtime={host.runtime} settings />
      </Row>
      <Row name={tr("新建评论", "New comments")} hint={entries.comment === "personal"
        ? tr("先记在这篇笔记里，之后仍可单独发给某位搭档。", "Save a private comment now. You can send it to an agent later.")
        : tr("选中文字后，会把这段交给当前搭档一起看。", "Share the selected passage with the current agent when you send your comment.")}>
        {entry("comment", tr("新建评论", "New comments"))}
      </Row>
      <details class="miao-entry-settings">
        <summary><Icon name="chevron" size={14} /><span>{tr("按场景指定 Agent", "Agents by task")}</span><small>{summary.join(tr("、", ", ")) || tr("跟随默认", "Use default")}</small></summary>
        <Row name={tr("对话", "Chat")}>{entry("chat", tr("对话", "Chat"))}</Row>
        <Row name={tr("AI 写作", "AI writing")}>{entry("slash", tr("AI 写作", "AI writing"))}</Row>
      </details>
    </section>
    <div class="miao-agent-heading"><h3>{tr("Agent", "Agents")}</h3>
      <button type="button" title={probed ? tr("重新检测已启用的 Agent", "Recheck enabled agents") : tr("检测已启用的 Agent", "Detect enabled agents")} disabled={checking} onClick={() => {
        for (const agent of host.runtime.agents) void host.detect(agent);
      }}><Icon name="refresh" size={14} />{checking ? tr("检测中…", "Checking…") : probed ? tr("重新检测", "Recheck") : tr("检测", "Detect")}</button>
    </div>
    <div class="miao-agent-list">
      {AGENT_ORDER.map(agent => <AgentRow key={agent} agent={agent} host={host}
        expanded={host.expanded === agent} toggle={() => host.setExpanded(agent, host.expanded !== agent)} />)}
    </div>
    <h3>{tr("界面", "Appearance")}</h3>
    <section class="miao-setting-list">
      <Row name={tr("默认对话窗口", "Chat window")} hint={tr("下次启动 Obsidian 时生效。", "Applies the next time you start Obsidian.")}>
        <select class="dropdown miao-chat-window" aria-label={tr("默认对话窗口", "Chat window")} value={prefs.defaultShape} onChange={event => {
          const value = event.currentTarget.value;
          prefs.defaultShape = value === "remember" || value === "minimized" || value === "docked" ? value : "expanded";
          host.change();
        }}>{shapeOptions().map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
      </Row>
      <Row name={tr("在段落前显示作者", "Show paragraph authors")}><Switch checked={prefs.showAuthors} label={tr("在段落前显示作者", "Show paragraph authors")} change={host.setShowAuthors} /></Row>
      <Row name={tr("评论栏自动收起宽度", "Collapse comments below")} hint={tr("窗口窄于这个宽度时，评论会先收成细条，避免挡住正文。", "When the window is narrower than this, comments collapse to keep your note visible.")}>
        <output>{width} px</output>
        <input type="range" class="slider" aria-label={tr("评论栏自动收起宽度", "Collapse comments below")} min="640" max="1600" step="20"
          value={width} onInput={event => setWidth(event.currentTarget.valueAsNumber)}
          onChange={event => { prefs.floatingThreshold = event.currentTarget.valueAsNumber; host.change(); }} />
      </Row>
    </section>
    <h3>{tr("权限与数据", "Permissions and data")}</h3>
    <section class="miao-setting-list">
      <Row name={tr("完全访问权限", "Full Access")} hint={host.fullAccess
        ? tr("搭档可以按本机配置执行命令、读写文件。只对这台设备上的当前库生效，下一次发送时应用。", "Agents can run commands and access files outside your vault, subject to local permissions. Applies to this vault on this device from your next message.")
        : tr("搭档仍可阅读笔记、留下评论和安排跟进；写入文件或运行命令会受限制。", "Agents can still read notes, leave comments, and schedule follow-ups. File writes and commands are restricted.")}>
        <Switch label={tr("完全访问权限", "Full Access")} checked={host.fullAccess} change={host.setFullAccess} />
      </Row>
      <details class="miao-permissions">
        <summary><Icon name="chevron" size={14} /><span>{tr("数据与隐私说明", "Data and privacy")}</span></summary>
        <p>{tr("对话、评论、附件和编辑历史保存在库内的插件目录。任务结束后清理临时笔记副本。", "Chats, comments, attachments, and edit history are stored in the plugin folder in your vault. Temporary note copies are removed after each task.")}</p>
        <p>{tr("切换搭档时会传递部分问答和修改记录，不含个人评论。", "When you switch agents, Miao shares some conversation and edit history. Private comments are excluded.")}</p>
      </details>
    </section>
    <Feedback environment={host.issueEnvironment} />
  </>;
}
