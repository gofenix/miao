import { describe, expect, it } from "vitest";
import type { RuntimeModel } from "../src/runtime/runtimeSelection";
import { buildModelLabels, modelMatchesQuery, modelPathParts, modelPrimary, modelSecondary } from "../src/ui/modelLabels";

const efforts = ["low", "medium", "high"];
function entry(id: string, provider?: string, name = id): RuntimeModel {
  return { id, name, provider, efforts };
}

describe("modelLabels", () => {
  it("collapses only matching provider and path labels without removing model keywords", () => {
    const labels = buildModelLabels([
      entry("studio/auto-coder", "Studio", "Studio Auto Coder"),
      entry("studio/research/code", "Studio", "Code"),
      entry("studio/first", "Studio", "Same"),
      entry("studio/second", "studio", "Same")
    ]);
    expect(labels.get("studio/auto-coder")).toMatchObject({ primary: "Studio Auto Coder", secondary: "Studio" });
    expect(labels.get("studio/research/code")?.secondary).toBe("Studio · studio/research");
    expect(labels.get("studio/first")?.secondary).toBe("studio/first");
    expect(labels.get("studio/second")?.secondary).toBe("studio/second");
  });

  it("keeps distinctive leaves for the same long relay prefix", () => {
    const models = [
      entry("relay/model_api/seed-serving-de-alpha", "magpie"),
      entry("relay/model_api/seed-serving-de-beta", "magpie"),
      entry("ark/deepseek-v4.1-flash", "ark")
    ];
    const labels = buildModelLabels(models);
    expect(labels.get(models[0]!.id)).toMatchObject({
      primary: "seed-serving-de-alpha",
      secondary: "magpie · relay/model_api",
      short: "seed-serving-de-alpha",
      title: models[0]!.id
    });
    expect(labels.get(models[1]!.id)?.primary).toBe("seed-serving-de-beta");
    expect(labels.get(models[0]!.id)?.primary).not.toBe(labels.get(models[1]!.id)?.primary);
    expect(labels.get(models[2]!.id)).toMatchObject({
      primary: "deepseek-v4.1-flash",
      secondary: "ark"
    });
  });

  it("separates same leaf names from different paths or providers on the secondary line", () => {
    const models = [
      entry("relay/model_api/shared-leaf", "magpie"),
      entry("relay/backup/shared-leaf", "magpie"),
      entry("alpha/shared model", "alpha", "shared model · alpha"),
      entry("beta/shared model", "beta", "shared model · beta")
    ];
    const labels = buildModelLabels(models);
    expect(labels.get(models[0]!.id)?.primary).toBe("shared-leaf");
    expect(labels.get(models[1]!.id)?.primary).toBe("shared-leaf");
    expect(labels.get(models[0]!.id)?.secondary).toBe("magpie · relay/model_api");
    expect(labels.get(models[1]!.id)?.secondary).toBe("magpie · relay/backup");
    expect(labels.get(models[2]!.id)).toMatchObject({ primary: "shared model", secondary: "alpha" });
    expect(labels.get(models[3]!.id)).toMatchObject({ primary: "shared model", secondary: "beta" });
  });

  it("keeps search matching full id, name and provider while labels stay short", () => {
    const models = [
      entry("relay/model_api/seed-serving-de-alpha", "magpie"),
      entry("relay/model_api/seed-serving-de-beta", "magpie"),
      entry("other/plain", "local", "Friendly Plain")
    ];
    const labels = buildModelLabels(models);
    const hits = models.filter(model => modelMatchesQuery(model, "seed-ser"));
    expect(hits.map(model => model.id)).toEqual([models[0]!.id, models[1]!.id]);
    expect(hits.map(model => labels.get(model.id)!.primary)).toEqual([
      "seed-serving-de-alpha",
      "seed-serving-de-beta"
    ]);
    expect(models.filter(model => modelMatchesQuery(model, "Friendly")).map(model => model.id)).toEqual([models[2]!.id]);
    expect(models.filter(model => modelMatchesQuery(model, "magpie"))).toHaveLength(2);
    expect(labels.get(models[2]!.id)?.primary).toBe("Friendly Plain");
  });

  it("exposes CLI-default short label separately from a real selection leaf", () => {
    const models = [entry("relay/model_api/seed-serving-de-alpha", "magpie")];
    const labels = buildModelLabels(models);
    const selected = "";
    const short = selected ? labels.get(selected)?.short ?? modelPathParts(selected).leaf : "CLI 默认";
    expect(short).toBe("CLI 默认");
    const real = models[0]!.id;
    expect(labels.get(real)?.short).toBe("seed-serving-de-alpha");
    expect(modelPrimary(models[0]!)).toBe("seed-serving-de-alpha");
    expect(modelSecondary(models[0]!)).toBe("magpie · relay/model_api");
  });

  it("builds labels in linear time without peer scans", () => {
    const models = Array.from({ length: 400 }, (_, index) =>
      entry(`relay/model_api/seed-serving-de-${index.toString(16).padStart(8, "0")}`, "magpie"));
    const started = performance.now();
    const labels = buildModelLabels(models);
    const elapsed = performance.now() - started;
    expect(labels.size).toBe(400);
    expect(labels.get(models[399]!.id)?.primary).toBe("seed-serving-de-0000018f");
    expect(elapsed).toBeLessThan(40);
    const filterStarted = performance.now();
    const filtered = models.filter(model => modelMatchesQuery(model, "000001"));
    const filterElapsed = performance.now() - filterStarted;
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every(model => labels.has(model.id))).toBe(true);
    expect(filterElapsed).toBeLessThan(20);
  });
});
