import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const css = () => readFileSync("src/styles.css", "utf8");
const compact = (value: string) => value.replace(/\s+/g, " ");
const has = (snippet: string) => expect(compact(css())).toContain(compact(snippet));

it("keeps voice preview, recording capsule and idle mic on the T3 input spec", () => {
  has(".miao-voice-preview { display: block; width: 100%; height: 20px; max-height: 20px;");
  has("font-size: 14px; line-height: 20px; color: var(--text-muted);");
  has("white-space: nowrap; overflow: hidden; text-overflow: clip; scrollbar-width: none;");
  has(".miao-voice-preview-host { width: 100%; height: 20px; overflow: hidden; }");
  has("height: 32px; padding: 0 4px; border-radius: 16px;");
  has("background: var(--background-secondary); color: var(--text-normal);");
  has(".miao-voice-bars > i { display: block; width: 2px; min-height: 3px; border-radius: 1px; background: var(--text-normal); }");
  has(".miao-voice-time { font: 12px/1 var(--font-monospace, monospace);");
  has("width: 24px; height: 24px; flex: 0 0 24px;");
  has(".miao-composer .miao-composer-tools button.miao-icon-button.miao-voice-button { width: 26px; height: 26px; flex: 0 0 26px; background: transparent;");
  has("background: var(--background-modifier-hover); color: var(--text-normal); box-shadow: none;");
  has(".miao-composer .miao-voice-live button.miao-text-button { flex: none; height: 24px; min-height: 24px;");
  has(".miao-voice-error-text");
  has(".miao-voice-empty");
  has(".miao-composer .miao-voice-help");
  expect(css()).not.toMatch(/miao-voice-preview[^{]*\{[^}]*overflow-x:\s*auto/);
  expect(css()).not.toMatch(/miao-voice-button:hover[^{]*\{[^}]*background:\s*transparent/);
});

it("wraps recording only on narrow composer tools and keeps wide rows intact", () => {
  has(".miao-composer-tools button:is(.miao-send, .miao-stop)");
  has("flex-shrink: 0;");
  has(".miao-composer-tools:has(.miao-voice-live) > :is(.miao-send, .miao-stop, .miao-follow-toggle)");
  has(".miao-comment-card .miao-composer-tools button.miao-icon-button:not(.miao-voice-button, .miao-voice-stop, .miao-voice-cancel, .miao-voice-dismiss)");
  const source = compact(css());
  // Other controls already have order 0. Avoid matching every non-recording child.
  expect(source).not.toMatch(/\.miao-composer-tools:has\([^)]*\.miao-voice-live[^)]*\)\s*>\s*(?:\*|:not\()/);
  expect(source).not.toContain(".miao-composer-tools > .miao-voice-live { flex: 1 1 100%; }");
  const start = source.indexOf("@container miao-tools (max-width: 400px) {");
  expect(start).toBeGreaterThanOrEqual(0);
  const narrow = source.slice(start, source.indexOf(".miao-queue", start));
  expect(narrow).toContain(".miao-composer-leading:has(.miao-voice-live)");
  expect(narrow).toContain(".miao-composer-tools > .miao-voice-live");
  expect(narrow).toContain("flex: 1 1 100%");
  expect(narrow).toContain("order: 1");
});

it("keeps narrow chat recording model and send on the right", () => {
  has(".miao-chat .miao-composer-tools:has(.miao-voice-live) { justify-content: flex-end; }");
  has(".miao-composer-leading { display: flex; flex: 1 1 auto; align-items: center;");
});

const chrome = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser"
].find(existsSync);

it.skipIf(!chrome)("aligns nested and direct recording tools at 280/320/365/720", () => {
  const dir = mkdtempSync(join(tmpdir(), "miao-voice-chat-align-"));
  writeFileSync(join(dir, "styles.css"), css());
  writeFileSync(join(dir, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="styles.css">
<style>body{margin:0;font:13px/1.5 system-ui}svg{display:block;width:16px;height:16px}</style></head>
<body><div id="stage"></div><pre id="out">pending</pre>
<script>
const live='<span class="miao-voice-live"><span class="miao-voice-bars"><i></i><i></i><i></i><i></i><i></i></span><span class="miao-voice-time">00:03</span><button class="miao-icon-button miao-voice-stop"><svg></svg></button><button class="miao-icon-button miao-voice-cancel"><svg></svg></button></span>';
const html=w=>'<section data-w="'+w+'"><div class="miao-docked-view miao-chat" style="width:'+w+'px"><footer class="miao-chat-footer"><div class="miao-composer"><div class="miao-composer-tools"><div class="miao-composer-leading"><button class="miao-icon-button miao-add-image"><svg></svg></button>'+live+'</div><div class="miao-runtime-selector"><button class="miao-pill"><span>Pi</span></button></div><button class="miao-send"><svg></svg></button></div></div></footer></div></section>';
stage.innerHTML=[280,320,365,720].map(html).join("");
const out=[];
for (const w of [280,320,365,720]) {
  const root=document.querySelector('[data-w="'+w+'"]');
  const tools=root.querySelector(".miao-composer-tools").getBoundingClientRect();
  const lead=root.querySelector(".miao-composer-leading").getBoundingClientRect();
  const model=root.querySelector(".miao-runtime-selector").getBoundingClientRect();
  const send=root.querySelector(".miao-send").getBoundingClientRect();
  const attach=root.querySelector(".miao-add-image").getBoundingClientRect();
  const wrap=Math.abs((lead.top+lead.height/2)-(send.top+send.height/2))>8;
  // Comments and queued edits put the recording capsule directly before the action.
  const bar=root.querySelector(".miao-composer-tools");
  const capsule=root.querySelector(".miao-voice-live");
  const action=root.querySelector(".miao-send");
  bar.insertBefore(capsule,action);
  const direct=capsule.getBoundingClientRect();
  const button=action.getBoundingClientRect();
  out.push({
    w, wrap,
    orders:Array.from(bar.children, child=>Number(getComputedStyle(child).order)),
    directAfter:direct.top>=button.bottom,
    directBefore:direct.right<=button.left && direct.top<button.bottom && direct.bottom>button.top,
    attachLeft: attach.left-tools.left,
    sendRight: tools.right-send.right,
    modelSendGap: send.left-model.right,
    sameRow: Math.abs((model.top+model.height/2)-(send.top+send.height/2))<8
  });
}
document.getElementById("out").textContent=JSON.stringify(out);
</script></body></html>`);
  const dumped = execFileSync(chrome!, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${join(dir, "chrome")}`, "--allow-file-access-from-files",
    "--virtual-time-budget=3000", "--dump-dom", `file://${join(dir, "index.html")}`
  ], { encoding: "utf8" });
  const start = dumped.indexOf('<pre id="out">');
  const rows = JSON.parse(dumped.slice(start + 14, dumped.indexOf("</pre>", start))) as Array<{
    w: number; wrap: boolean; attachLeft: number; sendRight: number; modelSendGap: number; sameRow: boolean;
    orders: number[]; directAfter: boolean; directBefore: boolean;
  }>;
  expect(rows.map(row => row.w)).toEqual([280, 320, 365, 720]);
  for (const row of rows) {
    expect(row.sameRow, `${row.w} model/send row`).toBe(true);
    expect(row.attachLeft, `${row.w} leading left`).toBeLessThan(2);
    expect(row.sendRight, `${row.w} send right`).toBeLessThan(2);
    expect(row.modelSendGap, `${row.w} model next to send`).toBeLessThan(8);
    expect(row.wrap, `${row.w} wrap`).toBe(row.w !== 720);
    expect(row.orders, `${row.w} direct child order`).toEqual([0, 0, row.w === 720 ? 0 : 1, 0]);
    expect(row.directAfter, `${row.w} recording below actions`).toBe(row.w !== 720);
    expect(row.directBefore, `${row.w} recording before send`).toBe(row.w === 720);
  }
}, 20000);

