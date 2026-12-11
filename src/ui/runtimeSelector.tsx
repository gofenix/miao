import { useCallback, useRef, useState } from "preact/hooks";
import { uid } from "../core/types";
import { AGENT_LABELS, effortLabel, type RuntimeSelection } from "../runtime/runtimeSelection";
import { MenuItem, Popover } from "./popover";
import { Icon, useObservable } from "./shared";

type Page = "root" | "agent" | "model" | "thinking";
const labels = { root: "运行引擎", agent: "Harness", model: "模型", thinking: "思考强度" };
export function RuntimeSelector({ runtime, comment = false }: { runtime: RuntimeSelection; comment?: boolean }) {
  useObservable(runtime);
  const [page, setPage] = useState<Page>();
  const [query, setQuery] = useState("");
  const [searchLabelId] = useState(uid);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setPage(undefined), []);
  const { agent, model, thinking } = runtime.value;
  const { models } = runtime.catalog();
  const efforts = runtime.efforts();
  const loading = runtime.loading.has(agent);
  const name = models.find(entry => entry.id === model)?.name ?? model;
  const subtitle = [AGENT_LABELS[agent], name, effortLabel(thinking)].filter(Boolean).join(" · ");
  const filtered = models.filter(entry => [entry.id, entry.name, entry.provider].some(value => value?.toLowerCase().includes(query.trim().toLowerCase())));
  const finish = () => { close(); trigger.current?.focus({ preventScroll: true }); };
  return <div class="miao-runtime-selector">
    <button type="button" class="miao-pill" ref={trigger} aria-label={(comment ? "发给 " : "运行引擎 · ") + subtitle} aria-haspopup="dialog" aria-expanded={!!page}
      onClick={() => { setQuery(""); setPage(page ? undefined : "root"); }}>
      <span>{comment ? "发给 " : ""}{subtitle}</span><Icon name="down" size={12} />
    </button>
    {page && <Popover anchor={trigger} close={close} label={labels[page]}>
      {page !== "root" && <div class="miao-menu-heading"><button type="button" class="miao-icon-button" aria-label="返回" onClick={() => setPage("root")}><Icon name="back" size={13} /></button>{labels[page]}</div>}
      {page === "root" && <>
        <MenuItem text="Harness" hint={AGENT_LABELS[agent]} next onClick={() => setPage("agent")} />
        <MenuItem text="模型" hint={name || "CLI 默认"} next onClick={() => { setQuery(""); setPage("model"); }} />
        {!!efforts.length && <MenuItem text="思考强度" hint={effortLabel(thinking) || "CLI 默认"} next onClick={() => setPage("thinking")} />}
        <div class="miao-menu-divider" />
        <MenuItem text={loading ? "正在探测模型…" : "刷新模型列表"} disabled={loading} onClick={() => void runtime.load(true)} />
      </>}
      {page === "agent" && runtime.agents.map(kind => <MenuItem key={kind} text={AGENT_LABELS[kind]} checked={kind === agent}
        onClick={() => { runtime.select({ agent: kind }); finish(); }} />)}
      {page === "model" && <>
        {models.length > 8 && <>
          <span id={searchLabelId} hidden>搜索模型或 provider</span>
          <input class="miao-model-search" type="search" aria-labelledby={searchLabelId} placeholder="搜索模型或 provider" value={query}
            ref={el => el?.focus({ preventScroll: true })} onInput={event => setQuery(event.currentTarget.value)} />
        </>}
        <MenuItem text="CLI 默认" checked={!model} onClick={() => { runtime.select({ model: "" }); finish(); }} />
        <div class="miao-model-list">
          {filtered.map(entry => <MenuItem key={entry.id} text={entry.name} hint={entry.name === entry.id ? entry.provider : undefined} checked={entry.id === model}
            onClick={() => { runtime.select({ model: entry.id }); finish(); }} />)}
          {!filtered.length && <div class="miao-menu-empty">{loading ? "正在探测模型…" : query ? "没有匹配的模型" : "未读到模型列表，可继续使用 CLI 默认"}</div>}
        </div>
      </>}
      {page === "thinking" && <>
        <MenuItem text="CLI 默认" checked={!thinking} onClick={() => { runtime.select({ thinking: "" }); finish(); }} />
        {efforts.map(effort => <MenuItem key={effort} text={effortLabel(effort)} checked={effort === thinking} onClick={() => { runtime.select({ thinking: effort }); finish(); }} />)}
      </>}
    </Popover>}
  </div>;
}
