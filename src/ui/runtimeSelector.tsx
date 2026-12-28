import { tr } from "../i18n";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { uid } from "../core/types";
import { AGENT_DISPLAY, AGENT_LABELS, effortLabel, type AgentKind, type RuntimeSelection } from "../runtime/runtimeSelection";
import { buildModelLabels, modelMatchesQuery, modelPathParts } from "./modelLabels";
import { MenuItem, Popover } from "./popover";
import { AgentIcon } from "./agentIcon";
import { Icon, useObservable } from "./shared";

const WIDE_MIN = 500;
const PANEL_WIDE = 440;

export function RuntimeSelector({ runtime, compact = false, settings = false, personal = false, onPersonal, persist = true, brief = false }: {
  runtime: RuntimeSelection; compact?: boolean; settings?: boolean;
  personal?: boolean; onPersonal?: (personal: boolean) => void; persist?: boolean; brief?: boolean;
}) {
  useObservable(runtime.pickerChanges);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [narrow, setNarrow] = useState(false);
  const [searchLabelId] = useState(uid);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const { agent, model, thinking } = runtime.value;
  const { models } = runtime.catalog();
  const catalogStatus = runtime.catalogStatus();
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
  const modelShort = selected?.short || (model ? modelPathParts(model).leaf : tr("默认", "Default"));
  const subtitle = [AGENT_LABELS[agent], model ? modelShort : "", thinking && effortLabel(thinking)].filter(Boolean).join(" · ");
  const details = [AGENT_LABELS[agent], selected?.title || model || tr("默认", "Default"), thinking && effortLabel(thinking)].filter(Boolean).join(" · ");
  const filtered = useMemo(() => {
    if (!query.trim()) return models;
    return models.filter(entry => modelMatchesQuery(entry, query));
  }, [models, query]);
  const searching = !!query.trim();
  const choices = useMemo(() => searching ? filtered.map(entry => entry.id) : ["", ...filtered.map(entry => entry.id)], [filtered, searching]);
  const refreshLabel = loading ? tr("正在获取模型…", "Loading models…") : tr("刷新模型列表", "Refresh models");
  const thinkingSupported = !!efforts.length;
  const emptyCopy = loading ? tr("正在获取模型…", "Loading models…") : query ? tr("未找到匹配的模型", "No matching models")
    : catalogStatus === "missing" ? tr("还没找到这位伙伴，请先安装或在设置里指定路径。", "Agent not found. Install it or set its path in settings.")
    : tr("暂时没拉到模型列表，可以先用默认配置", "Can’t load models. You can still use the default.");

  useLayoutEffect(() => {
    if (!open) return;
    const win = trigger.current?.ownerDocument.defaultView ?? window;
    const measure = () => setNarrow(win.innerWidth < WIDE_MIN);
    measure();
    win.addEventListener("resize", measure);
    return () => win.removeEventListener("resize", measure);
  }, [open]);

  const pick = (change: Parameters<RuntimeSelection["pick"]>[0]) =>
    settings || !persist ? runtime.select(change) : runtime.pick(change);
  const pickAgent = (kind: AgentKind) => {
    if (personal) onPersonal?.(false);
    if (kind === agent) return;
    pick({ agent: kind });
    setQuery("");
    setHighlight(0);
  };
  const restoreComposer = () => {
    const host = trigger.current?.closest(".miao-chat, .miao-comment-card, .miao-inline-block");
    (host?.querySelector<HTMLElement>(".miao-composer-input") ?? trigger.current)?.focus({ preventScroll: true });
  };
  const pickModel = (id: string, closeAfter = false) => {
    if (personal) onPersonal?.(false);
    pick({ model: id });
    if (closeAfter) {
      setOpen(false);
      restoreComposer();
    }
  };
  const pickThinking = (level: string) => {
    if (personal) onPersonal?.(false);
    pick({ thinking: level });
  };
  const triggerLabel = personal ? tr("仅保存评论", "Save only") : brief ? AGENT_LABELS[agent] : settings
    ? [AGENT_DISPLAY[agent], (model || thinking) && modelShort, thinking && effortLabel(thinking)].filter(Boolean).join(" · ")
    : subtitle;
  const triggerDetails = personal ? tr("仅保存评论", "Save comment only") : details;

  return <div class={"miao-runtime-selector" + (compact ? " is-compact" : "") + (personal ? " is-personal" : "")}>
    <button type="button" class={compact ? "miao-text-button miao-inline-runtime" : "miao-pill"} ref={trigger}
      aria-label={(compact && !personal ? tr("当前写作 · ", "Writing with · ") : tr("伙伴与模型 · ", "Agent and model · ")) + triggerDetails}
      aria-haspopup="dialog" aria-expanded={open}
      onClick={event => {
        event.preventDefault();
        event.stopPropagation();
        if (!open && !runtime.hasCatalog()) void runtime.load();
        setQuery("");
        setHighlight(0);
        setOpen(value => !value);
      }}>
      {personal ? <Icon name="messageSquare" size={16} /> : <AgentIcon agent={agent} size={16} />}
      <span>{triggerLabel}</span><Icon name="down" size={12} />
    </button>
    {open && <Popover anchor={trigger} close={close} label={tr("伙伴与模型", "Agent and model")} width={PANEL_WIDE}
      className={"miao-runtime-panel" + (narrow ? " is-narrow" : "") + (onPersonal ? " has-personal" : "")} maxHeight={onPersonal ? 386 : 346}>
      <div class="miao-runtime-header">
        <div class="miao-runtime-agents" role="listbox" aria-orientation="vertical" aria-label={tr("伙伴", "Agent")}>
          {runtime.agents.map(kind => {
            const label = AGENT_DISPLAY[kind];
            const active = !personal && kind === agent;
            return <button key={kind} type="button" role="option" class={"miao-runtime-agent" + (active ? " is-active" : "")}
              aria-selected={active} aria-label={label}
              onClick={() => pickAgent(kind)}>
              <AgentIcon agent={kind} />
            </button>;
          })}
        </div>
        <button type="button" class={"miao-runtime-refresh" + (loading ? " is-loading" : "")} disabled={loading}
          aria-label={refreshLabel} onClick={() => void runtime.load(true)}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8m0-6v6h-6m6 4a9 9 0 0 1-15 6.7L3 16m6 0H3v6" />
          </svg>
        </button>
      </div>
      <div class="miao-runtime-grid" role="group" aria-label={tr("选择模型与思考深度", "Choose a model and reasoning effort")}>
        <div class="miao-runtime-models">
          <div class="miao-runtime-partner">{AGENT_DISPLAY[agent]}</div>
          <div class="miao-menu-caption">
            <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
              stroke-width="2" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" /></svg>
            <span id={searchLabelId} hidden>{tr("搜索模型或提供商", "Search models or providers")}</span>
            <input class="miao-model-search" type="search" aria-labelledby={searchLabelId} placeholder={tr("搜索模型…", "Search models…")}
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
                  const id = choices[Math.min(highlight, choices.length - 1)] ?? "";
                  pickModel(id, true);
                }
              }} />
            {sharedSource && <span class="miao-runtime-source">{sharedSource}</span>}
          </div>
          <div class="miao-model-list" id={searchLabelId + "-models"} role="listbox" aria-label={tr("模型", "Model")}>
            {!searching && <ModelRow id={searchLabelId + "-model-0"} label={tr("默认", "Default")} checked={!model} active={highlight === 0} onClick={() => pickModel("")} />}
            {filtered.map((entry, index) => {
              const label = modelLabels.get(entry.id)!;
              const row = searching ? index : index + 1;
              return <ModelRow key={entry.id} id={searchLabelId + "-model-" + row} label={label.primary} source={sharedSource ? "" : label.secondary}
                title={label.title} checked={entry.id === model} active={highlight === row} onClick={() => pickModel(entry.id)} />;
            })}
            {!filtered.length && <div class="miao-menu-empty">{emptyCopy}</div>}
          </div>
        </div>
        <div class="miao-runtime-thinking">
          <div class="miao-menu-caption">{tr("思考深度", "Reasoning effort")}</div>
          <div class="miao-effort-list" role="listbox" aria-label={tr("思考深度", "Reasoning effort")}>
            {thinkingSupported ? <>
              <MenuItem text={tr("默认", "Default")} checked={!thinking} onClick={() => pickThinking("")} />
              {efforts.map(effort => <MenuItem key={effort} text={effortLabel(effort)} checked={effort === thinking}
                onClick={() => pickThinking(effort)} />)}
            </> : <div class="miao-menu-empty">{tr("当前模型无需单独设置思考深度", "This model has no reasoning effort settings.")}</div>}
          </div>
        </div>
      </div>
      {onPersonal && <div class="miao-runtime-personal">
        <MenuItem text={tr("仅保存评论", "Save comment only")} checked={personal} onClick={() => { onPersonal(true); close(); }} />
      </div>}
    </Popover>}
  </div>;
}

function ModelRow({ id, label, source, title = label, checked, active, onClick }: {
  id?: string; label: string; source?: string; title?: string; checked: boolean; active?: boolean; onClick: () => void;
}) {
  return <button type="button" id={id} role="option" class="miao-menu-item" aria-label={title} aria-pressed={checked} aria-selected={!!active} onClick={onClick}>
    <span class="miao-menu-copy"><span>{label}</span></span>
    {source && <small class="miao-menu-subtext">{source}</small>}
    {checked && <Icon name="check" size={14} />}
  </button>;
}
