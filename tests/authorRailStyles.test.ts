import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { AUTHOR_RAIL_MIN_WIDTH } from "../src/editor/layout";

const chrome = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"
].find(existsSync);

it.skipIf(!chrome)("keeps authored text clear of the rail in editor and reading panes", () => {
  const dir = mkdtempSync(join(tmpdir(), "miao-author-rail-"));
  try {
    const page = join(dir, "index.html");
    writeFileSync(page, `<!doctype html><link rel="stylesheet" href="${pathToFileURL(resolve("src/styles.css"))}">
<style>
  * { box-sizing: border-box }
  body { margin: 0; --file-line-width: 600px }
  .cm-scroller, .markdown-preview-view { padding: 0 32px }
  .is-readable-line-width .text { max-width: var(--file-line-width); margin: auto }
  .text { height: 40px }
  .cm-scroller { display: flex }
  .cm-scroller .text { flex: 1 }
  .cm-gutters { flex: none; width: 32px }
</style>
<section class="markdown-source-view"><div class="cm-editor miao-authorship-enabled">
  <div class="cm-scroller"><div class="text"></div></div>
  <div class="miao-editor-layer"><aside class="miao-comment-rail"></aside></div>
</div></section>
<section class="markdown-preview-view miao-authorship-enabled">
  <div class="text"></div><div class="miao-editor-layer miao-reading-layer" style="width:100%"><aside class="miao-comment-rail"></aside></div>
</section>
<pre></pre>
<script>
const failures = [];
for (const pane of document.querySelectorAll("section")) {
  const editor = pane.querySelector(".cm-editor");
  const root = editor || pane, text = pane.querySelector(".text"), rail = pane.querySelector("aside");
  text.classList.add("miao-authored-line");
  text.dataset.miaoAuthor = "codex";
  text.dataset.miaoAuthorLabel = "Codex";
  const label = () => getComputedStyle(text, "::after").content;
  const gutter = document.createElement("div");
  gutter.className = "cm-gutters";
  gutter.textContent = "12";
  for (const readable of [false, true]) {
    pane.classList.toggle("is-readable-line-width", readable);
    for (const width of [320, 380, 480, 1100]) {
      document.body.style.width = width + "px";
      root.classList.add(editor ? "miao-editor-expanded" : "miao-reading-expanded");
      root.classList.toggle("miao-compact-authors", width < ${AUTHOR_RAIL_MIN_WIDTH});
      const rect = text.getBoundingClientRect(), side = rail.getBoundingClientRect();
      if (label() !== (width < 480 ? '""' : '"Codex"')) failures.push([pane.className, width, label()]);
      if (rect.width < 40 || rect.right > side.left + 1 || side.width < Math.min(272, width * .72) - 1)
        failures.push([pane.className, width, rect.width, side.width]);
      if (editor) {
        text.before(gutter);
        const numbered = text.getBoundingClientRect();
        if (numbered.width < 32 || numbered.right > side.left + 1)
          failures.push([pane.className, width, "numbered", numbered.width]);
        gutter.remove();
      }
      root.classList.remove(editor ? "miao-editor-expanded" : "miao-reading-expanded");
      root.classList.remove("miao-compact-authors");
      const left = text.getBoundingClientRect().left - pane.getBoundingClientRect().left;
      if (label() !== '"Codex"') failures.push([pane.className, width, "closed", label()]);
      if (width === 1100 && left !== (readable ? 250 : 108)) failures.push([pane.className, width, "closed", left]);
    }
  }
}
document.querySelector("pre").textContent = JSON.stringify(failures);
</script>`);
    const dom = execFileSync(chrome!, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--user-data-dir=" + join(dir, "profile"), "--dump-dom", pathToFileURL(page).href
    ], { encoding: "utf8" });
    expect(dom.match(/<pre>(.*?)<\/pre>/)?.[1]).toBe("[]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
