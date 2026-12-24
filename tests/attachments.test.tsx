/** @vitest-environment happy-dom */
import { render } from "preact";
import { afterEach, expect, it, vi } from "vitest";
import { Attachments } from "../src/ui/attachments";

const files = ["a", "b"].map(id => ({ path: "attachments/" + id + ".png", name: "image.png" }));
const preview = vi.fn((path: string) => "app://local/" + path);
const host = document.body.appendChild(document.createElement("div"));
const viewer = () => document.querySelector<HTMLDialogElement>("dialog.miao-image-viewer");
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
afterEach(() => { render(null, host); preview.mockClear(); });

it("opens same-name images by path, switches by keyboard and resets zoom", async () => {
  render(<Attachments files={files} preview={preview} />, host);
  expect(viewer()).toBeNull();
  expect(host.querySelectorAll("img[loading=lazy]")).toHaveLength(2);
  host.querySelectorAll("button")[1]!.click();
  await tick();
  const dialog = viewer()!;
  expect(dialog.open).toBe(true);
  expect(dialog.querySelector("img")?.src).toContain("attachments/b.png");
  dialog.querySelector("img")!.click();
  await tick();
  expect(dialog.querySelector(".is-zoomed")).toBeTruthy();
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  await tick();
  expect(dialog.querySelector("img")?.src).toContain("attachments/a.png");
  expect(dialog.querySelector(".is-zoomed")).toBeNull();
  render(<Attachments files={files} preview={preview} />, host);
  expect(preview).toHaveBeenCalledTimes(2);
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  expect(viewer()).toBeNull();
});

it("keeps draft removal separate from preview and handles missing files", async () => {
  const remove = vi.fn();
  render(<Attachments files={files} preview={preview} remove={remove} size="draft" />, host);
  host.querySelector<HTMLButtonElement>(".miao-thumbnail")!.click();
  await tick();
  viewer()!.querySelector("img")!.dispatchEvent(new Event("error"));
  await tick();
  expect(viewer()?.textContent).toContain("无法打开图片");
  viewer()!.querySelector<HTMLButtonElement>('[aria-label="关闭预览"]')!.click();
  await tick();
  expect(remove).not.toHaveBeenCalled();
  host.querySelector<HTMLButtonElement>(".miao-remove-image")!.click();
  expect(remove).toHaveBeenCalledWith(files[0]);
  expect(viewer()).toBeNull();
});

it("shows a +N badge for extra queue images and focuses the viewer dialog", async () => {
  render(<Attachments files={files} preview={preview} size="queue" />, host);
  expect(host.querySelector(".miao-thumb-more")?.textContent).toBe("+1");
  host.querySelector<HTMLButtonElement>(".miao-thumbnail")!.click();
  await tick();
  expect(viewer()?.tabIndex).toBe(-1);
});
