import type { RuntimeModel } from "../runtime/runtimeSelection";

export type ModelLabel = {
  id: string;
  primary: string;
  secondary: string;
  short: string;
  title: string;
};

/** Split a model id into leaf name and leading path (no peer scan; O(1) per id). */
export function modelPathParts(id: string): { leaf: string; path: string } {
  const slash = id.lastIndexOf("/");
  if (slash <= 0 || slash === id.length - 1) return { leaf: id, path: "" };
  return { leaf: id.slice(slash + 1), path: id.slice(0, slash) };
}

/**
 * Prefer a human `name` when catalog already shortened it; otherwise the path leaf.
 * Version / suffix stay on the leaf so long relay ids stay distinguishable without the prefix.
 */
export function modelPrimary(entry: Pick<RuntimeModel, "id" | "name">): string {
  const { leaf } = modelPathParts(entry.id);
  const name = entry.name?.trim();
  if (!name || name === entry.id) return leaf;
  if (name.includes("/")) return leaf;
  const cut = name.indexOf(" · ");
  if (cut > 0) {
    const head = name.slice(0, cut).trim();
    return head || leaf;
  }
  return name;
}

export function modelSecondary(entry: Pick<RuntimeModel, "id" | "provider">, path = modelPathParts(entry.id).path): string {
  const parts: string[] = [];
  if (entry.provider) parts.push(entry.provider);
  if (path && path !== entry.provider) parts.push(path);
  return parts.join(" · ");
}

/** Stable labels from the full catalog once; search/filter only looks up by id. */
export function buildModelLabels(models: readonly RuntimeModel[]): Map<string, ModelLabel> {
  const labels = new Map<string, ModelLabel>();
  for (const entry of models) {
    const { leaf, path } = modelPathParts(entry.id);
    const primary = modelPrimary(entry);
    const secondary = modelSecondary(entry, path);
    const short = primary || leaf || entry.id;
    labels.set(entry.id, {
      id: entry.id,
      primary: short,
      secondary,
      short,
      title: entry.id
    });
  }
  return labels;
}

export function modelMatchesQuery(entry: Pick<RuntimeModel, "id" | "name" | "provider">, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [entry.id, entry.name, entry.provider].some(value => value?.toLowerCase().includes(needle));
}
