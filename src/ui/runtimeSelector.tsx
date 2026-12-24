import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { uid } from "../core/types";
import { AGENT_DISPLAY, AGENT_LABELS, effortLabel, type AgentKind, type RuntimeSelection } from "../runtime/runtimeSelection";
import { buildModelLabels, modelMatchesQuery, modelPathParts } from "./modelLabels";
import { MenuItem, Popover } from "./popover";
import { AgentIcon } from "./agentIcon";
import { Icon, useObservable } from "./shared";

const WIDE_MIN = 568;
const PANEL_WIDE = 552;

export function RuntimeSelector({ runtime, compact = false, settings = false, personal = false, onPersonal }: {
  runtime: RuntimeSelection; compact?: boolean; settings?: boolean;
  personal?: boolean; onPersonal?: (personal: boolean) => void;
}) {
  useObservable(runtime);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [narrow, setNarrow] = useState(false);
  const [searchLabelId] = useState(uid);
  const trigger = useRef<HTMLButtonElement>(null);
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
  const subtitle = [compact && model && AGENT_LABELS[agent], model ? modelShort : AGENT_LABELS[agent], thinking && effortLabel(thinking)].filter(Boolean).join(" · ");
  const details = [AGENT_LABELS[agent], selected?.title || model || "CLI 默认", thinking && effortLabel(thinking)].filter(Boolean).join(" · ");
  const filtered = useMemo(() => {
    if (!query.trim()) return models;
    return models.filter(entry => modelMatchesQuery(entry, query));
  }, [models, query]);
  const choices = useMemo(() => ["", ...filtered.map(entry => entry.id)], [filtered]);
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

  const pick = (change: Parameters<RuntimeSelection["pick"]>[0]) =>
    settings ? runtime.select(change) : runtime.pick(change);
  const pickAgent = (kind: AgentKind) => {
    if (personal) onPersonal?.(false);
    if (kind === agent) return;
    pick({ agent: kind });
    setQuery("");
  };
  const pickModel = (id: string) => {
    if (personal) onPersonal?.(false);
    pick({ model: id });
  };
  const pickThinking = (level: string) => {
    if (personal) onPersonal?.(false);
    pick({ thinking: level });
  };
  const triggerLabel = personal ? "仅保存评论" : settings
    ? [AGENT_DISPLAY[agent], (model || thinking) && modelShort, thinking && effortLabel(thinking)].filter(Boolean).join(" · ")
    : subtitle;
  const triggerDetails = personal ? "仅保存评论" : details;

  return <div class={"miao-runtime-selector" + (compact ? " is-compact" : "") + (personal ? " is-personal" : "")}>
    <button type="button" class={compact ? "miao-text-button miao-inline-runtime" : "miao-pill"} ref={trigger}
      aria-label={(compact && !personal ? "当前写作 · " : "Agent 与模型 · ") + triggerDetails}
      title={triggerDetails}
      aria-haspopup="dialog" aria-expanded={open}
      onClick={event => {
        event.preventDefault();
        event.stopPropagation();
        if (!open && !models.length) void runtime.load();
        setQuery("");
        setHighlight(0);
        setOpen(value => !value);
      }}>
      {personal ? <Icon name="messageSquare" size={16} /> : <AgentIcon agent={agent} size={16} />}
      <span>{triggerLabel}</span><Icon name="down" size={12} />
    </button>
    {open && <Popover anchor={trigger} close={close} label="Agent 与模型" width={PANEL_WIDE}
      className={"miao-runtime-panel" + (narrow ? " is-narrow" : "") + (onPersonal ? " has-personal" : "")} maxHeight={onPersonal ? 386 : 346}>
      <div class="miao-runtime-header">
        <div class="miao-runtime-agents" role="listbox" aria-orientation="vertical" aria-label="引擎">
          {runtime.agents.map(kind => {
            const label = AGENT_DISPLAY[kind];
            const active = !personal && kind === agent;
            return <button key={kind} type="button" role="option" class={"miao-runtime-agent" + (active ? " is-active" : "")}
              aria-selected={active} aria-label={label} title={label}
              onClick={() => pickAgent(kind)}>
              <AgentIcon agent={kind} />
            </button>;
          })}
        </div>
        <button type="button" class="miao-runtime-refresh" disabled={loading}
          aria-label={refreshLabel} title={refreshLabel} onClick={() => void runtime.load(true)}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8m0-6v6h-6m6 4a9 9 0 0 1-15 6.7L3 16m6 0H3v6" />
          </svg>
        </button>
      </div>
      <div class="miao-runtime-grid" role="group" aria-label="选择模型与思考强度">
        <div class="miao-runtime-models">
          <div class="miao-menu-caption">
            <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" /></svg>
            <span id={searchLabelId} hidden>搜索模型或提供商</span>
            <input class="miao-model-search" type="search" aria-labelledby={searchLabelId} placeholder="搜索模型…"
              value={query} aria-controls={searchLabelId + "-models"} aria-activedescendant={choices.length ? searchLabelId + "-model-" + highlight : undefined}
              onInput={event => { setQuery(event.currentTarget.value); setHighlight(0); }}
              onKeyDown={event => {
                if (event.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape") { event.stopPropagation(); close(); return; }
                if (!choices.length) return;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setHighlight(index => (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  pickModel(choices[Math.min(highlight, choices.length - 1)] ?? "");
                }
              }} />
            {sharedSource && <span class="miao-runtime-source" title={sharedSource}>{sharedSource}</span>}
          </div>
          <div class="miao-model-list" id={searchLabelId + "-models"} role="listbox" aria-label="模型">
            <ModelRow id={searchLabelId + "-model-0"} agent={agent} label="CLI 默认" checked={!model} active={highlight === 0} onClick={() => pickModel("")} />
            {filtered.map((entry, index) => {
              const label = modelLabels.get(entry.id)!;
              return <ModelRow key={entry.id} id={searchLabelId + "-model-" + (index + 1)} agent={agent} label={label.primary} source={sharedSource ? "" : label.secondary}
                title={label.title} checked={entry.id === model} active={highlight === index + 1} onClick={() => pickModel(entry.id)} />;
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
      {onPersonal && <div class="miao-runtime-personal">
        <MenuItem text="仅保存评论" checked={personal} onClick={() => { onPersonal(true); close(); }} />
      </div>}
    </Popover>}
  </div>;
}

function ModelRow({ id, agent, label, source, title = label, checked, active, onClick }: {
  id?: string; agent: AgentKind; label: string; source?: string; title?: string; checked: boolean; active?: boolean; onClick: () => void;
}) {
  return <button type="button" id={id} class="miao-menu-item" title={title} aria-label={title} aria-pressed={checked} aria-selected={!!active} onClick={onClick}>
    <AgentIcon agent={agent} size={16} />
    <span class="miao-menu-copy"><span>{label}</span></span>
    {source && <small class="miao-menu-subtext">{source}</small>}
    {checked && <Icon name="check" size={14} />}
  </button>;
}
