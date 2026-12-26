import { expect, it } from "vitest";
import { loadPlugin } from "./pluginHost";

it.each([
  { language: undefined, error: "Miao 仅支持桌面端笔记库。", names: [
    "显示或隐藏对话", "切换悬浮窗与右侧停靠栏", "新建对话", "查看当前笔记评论", "评论选区"
  ] },
  { language: "en", error: "Miao only supports desktop vaults.", names: [
    "Toggle chat", "Switch between floating chat and the right sidebar", "New chat",
    "Show comments on the current note", "Comment on selection"
  ] }
])("uses the host language for startup errors and command names ($language)", async ({ language, error, names }) => {
  const Plugin = await loadPlugin(language);
  const host = new Plugin();
  // Stop at the first vault guard, before any filesystem or runtime setup.
  host.app = { vault: { adapter: {} } };
  await expect(host.onload()).rejects.toThrow(error);

  const commands: Record<string, string> = {};
  host.addCommand = ({ id, name }: { id: string; name: string }) => { commands[id] = name; };
  host.registerCoreCommands();
  expect(commands).toEqual({
    "toggle-vault-chat": names[0],
    "toggle-chat-dock": names[1],
    "new-vault-chat": names[2],
    "show-note-comments": names[3],
    "comment-on-selection": names[4]
  });
});
