/** @vitest-environment happy-dom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { mentionedAnyAgent, RuntimeSelection } from "../src/runtime/runtimeSelection";
import { Composer } from "../src/ui/composer";
import { CONTEXT_FILE_ACCEPT, DOCUMENT_LIMITS, decodeDocument, readDocument, readDocuments, splitFiles } from "../src/ui/documentContext";
import { documentName, pasteCount, pastePreview, splitSent } from "../src/ui/quoteDraft";
import { Draft, DraftStore, type UIActions } from "../src/ui/shared";

const host = document.body.appendChild(document.createElement("div"));
afterEach(() => act(() => render(null, host)));
const text = (body: string, name: string) => new File([body], name);
const actions = (): UIActions => ({
  attach: vi.fn(async (file: File) => ({ path: "attachments/x.png", name: file.name })),
  remove: vi.fn(async () => {}),
  report: vi.fn()
});

it("reads common text formats into fenced blocks", async () => {
  for (const name of ["a.md", "b.txt", "c.CSV", "d.json"]) {
    const block = await readDocument(text("hello\r\nworld", name));
    expect(documentName(block)).toBe(name);
    expect(block).toContain("hello\nworld");
    expect(pastePreview(block)).toBe(name);
    expect(pasteCount(block)).toBe("2 行");
  }
  expect(decodeDocument(new Uint8Array([0xff, 0xfe, 0x68, 0, 0x69, 0]), "w.txt")).toBe("hi");
  expect(decodeDocument(new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]), "g.csv")).toBe("你好");
});

it("rejects binary, unsupported, empty and oversized files", async () => {
  await expect(readDocument(text("x", "a.pdf"))).rejects.toThrow("不是可读取的文本文件");
  await expect(readDocument(new File([new Uint8Array([0x50, 0x4b, 3, 4, 1])], "a.txt"))).rejects.toThrow("二进制");
  await expect(readDocument(new File([new Uint8Array([65, 0, 66])], "a.json"))).rejects.toThrow("二进制");
  await expect(readDocument(new File([new Uint8Array([1, 2, 3, 4, 5, 6])], "a.csv"))).rejects.toThrow("二进制");
  await expect(readDocument(text("  ", "a.md"))).rejects.toThrow("空文件");
  await expect(readDocument(text("x".repeat(DOCUMENT_LIMITS.fileBytes + 1), "big.txt"))).rejects.toThrow("128 KB");
});

it("enforces duplicates and the total limit", async () => {
  const report = vi.fn();
  const chunk = "x".repeat(100 * 1024);
  const blocks = await readDocuments([text(chunk, "1.txt"), text(chunk, "1.txt"), text(chunk, "2.txt"), text(chunk, "3.txt")], [], report);
  expect(blocks.map(documentName)).toEqual(["1.txt", "2.txt"]);
  expect(report.mock.calls.map(([error]) => (error as Error).message)).toEqual([
    expect.stringContaining("已经添加过了"), expect.stringContaining("256 KB")]);
});

it("keeps @Agent and quote lines inside files out of routing", async () => {
  const block = await readDocument(text("@Claude\n> quoted\n```js\nx\n```", "me @codex.md"));
  const message = "总结一下" + block + "谢谢";
  expect(mentionedAnyAgent(message)).toBeUndefined();
  expect(mentionedAnyAgent(message + " @Pi")).toBe("pi");
  expect(splitSent(message).map(part => part.type)).toEqual(["text"]);
});

it("adds dropped files as removable, persisted paste blocks", async () => {
  let saved: unknown = null;
  const storage = { load: () => saved && JSON.parse(JSON.stringify(saved)), save: (data: unknown) => { saved = data; } };
  const ui = actions(), store = new DraftStore(storage, ui);
  const draft = store.open("chat:a", new Draft("总结"));
  const runtime = new RuntimeSelection({}, { agent: "pi", model: "", thinking: "" }, vi.fn());
  const submit = vi.fn();
  act(() => render(<Composer draft={draft} runtime={runtime} submit={submit} actions={ui} placeholder="输入" />, host));
  expect(host.querySelector<HTMLInputElement>('input[type="file"]')!.accept).toBe(CONTEXT_FILE_ACCEPT);
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], files: [text("@Claude body", "notes.md"), new File(["i"], "p.png", { type: "image/png" })] } });
  act(() => { host.querySelector(".miao-composer")!.dispatchEvent(drop); });
  expect(drop.defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(host.querySelector("[data-miao-pasted] .miao-quote-chip-label")?.textContent).toBe("notes.md"));
  expect(ui.attach).toHaveBeenCalledOnce();
  expect(draft.attachments).toHaveLength(1);
  store.flush();
  const restored = new DraftStore(storage, ui).open("chat:a", new Draft());
  expect(restored.chips[0]?.pasted).toBe(true);
  expect(documentName(restored.chips[0]!.text)).toBe("notes.md");
  act(() => host.querySelector<HTMLButtonElement>("[data-miao-quote-remove]")!.click());
  expect(draft.chips).toHaveLength(0);
  expect(splitFiles([text("a", "a.txt")]).documents).toHaveLength(1);
});
