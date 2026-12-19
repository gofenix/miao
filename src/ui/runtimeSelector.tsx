import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { uid } from "../core/types";
import { AGENT_DISPLAY, AGENT_LABELS, effortLabel, type AgentKind, type RuntimeSelection } from "../runtime/runtimeSelection";
import { buildModelLabels, modelMatchesQuery, modelPathParts } from "./modelLabels";
import { MenuItem, Popover } from "./popover";
import { Icon, useObservable } from "./shared";

const WIDE_MIN = 460;
const PANEL_WIDE = 450;

export function RuntimeSelector({ runtime, comment = false, compact = false }: {
  runtime: RuntimeSelection; comment?: boolean; compact?: boolean;
}) {
  useObservable(runtime);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [narrow, setNarrow] = useState(false);
  const [searchLabelId] = useState(uid);
  const trigger = useRef<HTMLButtonElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  // A bottom-anchored menu must keep its tabs under the pointer when the list changes.
  const holdPanelHeight = () => {
    const panel = grid.current?.parentElement;
    if (panel?.style.bottom && !panel.style.height && panel.offsetHeight) panel.style.height = panel.offsetHeight + "px";
  };
  const close = useCallback(() => setOpen(false), []);
  const { agent, model, thinking } = runtime.value;
  const { models } = runtime.catalog();
  const efforts = runtime.efforts();
  const loading = runtime.loading.has(agent);
  const modelLabels = useMemo(() => buildModelLabels(models), [models]);
  const sharedSource = useMemo(() => {
    if (modelLabels.size < 2) return "";
    let source = "";
    for (const { secondary } of modelLabels.values()) {
      if (!secondary || (source && source !== secondary)) return "";
      source = secondary;
    }
    return source;
  }, [modelLabels]);
  const selected = model ? modelLabels.get(model) : undefined;
  const modelShort = selected?.short || (model ? modelPathParts(model).leaf : "CLI 默认");
  const subtitle = compact
    ? [AGENT_LABELS[agent], modelShort].filter(Boolean).join(" · ")
    : [AGENT_LABELS[agent], modelShort, thinking ? effortLabel(thinking) : undefined].filter(Boolean).join(" · ");
  const details = selected?.title || comment
    ? (comment ? "发送给 " : "") + [AGENT_LABELS[agent], selected?.title || model || "CLI 默认", thinking ? effortLabel(thinking) : undefined].filter(Boolean).join(" · ")
    : undefined;
  const filtered = useMemo(() => {
    if (!query.trim()) return models;
    return models.filter(entry => modelMatchesQuery(entry, query));
  }, [models, query]);
  const showSearch = models.length > 8 || !!query.trim();
  const refreshLabel = loading ? "正在获取模型…" : "刷新模型列表";
  const thinkingSupported = !!efforts.length;

  useLayoutEffect(() => {
    if (!open) return;
    const win = trigger.current?.ownerDocument.defaultView ?? window;
    const measure = () => setNarrow(win.innerWidth < WIDE_MIN);
    measure();
    win.addEventListener("resize", measure);
    return () => win.removeEventListener("resize", measure);
  }, [open]);

  const pickAgent = (kind: AgentKind) => {
    if (kind === agent) return;
    holdPanelHeight();
    runtime.select({ agent: kind });
    setQuery("");
  };
  const pickModel = (id: string) => {
    holdPanelHeight();
    runtime.select({ model: id });
  };
  const pickThinking = (level: string) => {
    runtime.select({ thinking: level });
  };

  return <div class={"miao-runtime-selector" + (compact ? " is-compact" : "")}>
    <button type="button" class={compact ? "miao-text-button miao-inline-runtime" : "miao-pill"} ref={trigger}
      aria-label={comment ? details : (compact ? "当前写作 · " : "Agent 与模型 · ") + subtitle}
      title={details}
      aria-haspopup="dialog" aria-expanded={open}
      onClick={event => {
        event.preventDefault();
        event.stopPropagation();
        if (!open && !models.length) void runtime.load();
        setQuery("");
        setOpen(value => !value);
      }}>
      <span>{comment ? "发送给 " + AGENT_LABELS[agent] : subtitle}</span>{!compact && <Icon name="down" size={12} />}
    </button>
    {open && <Popover anchor={trigger} close={close} label="Agent 与模型" width={PANEL_WIDE}
      className={"miao-runtime-panel" + (narrow ? " is-narrow" : "")} maxHeight={370}>
      <div class="miao-runtime-header">
        <div class="miao-runtime-agents" role="listbox" aria-orientation="horizontal" aria-label="引擎">
          {runtime.agents.map(kind => {
            const label = kind === "claude" ? AGENT_DISPLAY.claude : AGENT_LABELS[kind];
            const active = kind === agent;
            return <button key={kind} type="button" role="option" class={"miao-runtime-agent" + (active ? " is-active" : "")}
              aria-selected={active} aria-label={label} title={label}
              onClick={() => pickAgent(kind)}>
              {AGENT_LABELS[kind]}
            </button>;
          })}
        </div>
        {sharedSource && <span class="miao-runtime-source" title={sharedSource}>{sharedSource}</span>}
        <button type="button" class="miao-runtime-refresh" disabled={loading}
          aria-label={refreshLabel} title={refreshLabel} onClick={() => { holdPanelHeight(); void runtime.load(true); }}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8m0-6v6h-6m6 4a9 9 0 0 1-15 6.7L3 16m6 0H3v6" />
          </svg>
        </button>
      </div>
      <div ref={grid} class="miao-runtime-grid" role="group" aria-label="选择模型与思考强度">
        <div class="miao-runtime-models">
          <div class="miao-menu-caption">{showSearch ? <>
            <span id={searchLabelId} hidden>搜索模型或提供商</span>
            <input class="miao-model-search" type="search" aria-labelledby={searchLabelId} placeholder="搜索模型…"
              value={query} onInput={event => { holdPanelHeight(); setQuery(event.currentTarget.value); }}
              onKeyDown={event => {
                if (event.key === "Escape") { event.stopPropagation(); close(); }
              }} />
          </> : "模型"}</div>
          <div class="miao-model-list" role="listbox" aria-label="模型">
            <MenuItem text="CLI 默认" checked={!model} title="CLI 默认" onClick={() => pickModel("")} />
            {filtered.map(entry => {
              const label = modelLabels.get(entry.id)!;
              return <MenuItem key={entry.id} text={label.primary} subtext={sharedSource ? undefined : label.secondary || undefined} wrap
                title={label.title} checked={entry.id === model}
                onClick={() => pickModel(entry.id)} />;
            })}
            {!filtered.length && <div class="miao-menu-empty">{loading ? "正在获取模型…" : query ? "未找到匹配的模型" : "未能获取模型列表，可继续使用 CLI 默认"}</div>}
          </div>
        </div>
        <div class="miao-runtime-thinking">
          <div class="miao-menu-caption">思考强度</div>
          <div class="miao-effort-list" role="listbox" aria-label="思考强度">
            {thinkingSupported ? <>
              <MenuItem text="CLI 默认" checked={!thinking} onClick={() => pickThinking("")} />
              {efforts.map(effort => <MenuItem key={effort} text={effortLabel(effort)} checked={effort === thinking}
                onClick={() => pickThinking(effort)} />)}
            </> : <div class="miao-menu-empty">该模型未提供思考强度选项，将使用 CLI 默认</div>}
          </div>
        </div>
      </div>
    </Popover>}
  </div>;
}
