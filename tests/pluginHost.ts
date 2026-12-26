import { build } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

// Obsidian ships declarations only. Load the real plugin entry with just its
// host base classes replaced, leaving receipt callbacks and observers intact.
export async function loadPlugin(language = "zh") {
  const root = await mkdtemp(path.join(os.tmpdir(), "miao-host-"));
  try {
    const stub = path.join(root, "host.cjs"), outfile = path.join(root, "plugin.cjs");
    await writeFile(stub, `class MarkdownView {}
    class TFile {}
    module.exports = {
      getLanguage: () => ${JSON.stringify(language)},
      FileSystemAdapter: class {},
      requireApiVersion: () => true,
      Plugin: class { static MarkdownView = MarkdownView; static TFile = TFile; }, MarkdownView, TFile, ItemView: class {}, PluginSettingTab: class {}, Modal: class { constructor() {} open() {} close() {} },
      Notice: class {
        constructor(message) {
          this.el = document.createElement("div");
          this.el.append(message);
          document.body.append(this.el);
        }
        hide() { this.el.remove(); }
      }
    };`);
    await build({ bundle: true, platform: "node", entryPoints: ["src/main.ts"], outfile, alias: { obsidian: stub } });
    return createRequire(import.meta.url)(outfile).default;
  } finally { await rm(root, { recursive: true, force: true }); }
}
