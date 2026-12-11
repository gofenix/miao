# MiaoObsidian

在 Obsidian 桌面端使用本机 Pi。Vault Agent 可以围绕整个知识库对话。选区评论则让 Pi 在临时目录提出修改，由你审阅后写回笔记。

## 安装

1. 安装 [Pi CLI](https://pi.dev/) 并在终端完成模型配置。运行 `pi --version` 确认 CLI 可用。
2. 将 `manifest.json`、`main.js` 和 `styles.css` 复制到 Vault 的 `.obsidian/plugins/miao-obsidian/`。如果 Vault 使用自定义配置目录，在对应目录下安装。
3. 在 Obsidian 的「第三方插件」启用 MiaoObsidian。设置页的「检测 CLI」会显示探测到的路径和版本。可以填写绝对路径覆盖自动探测。

## 使用

- **Vault Agent** 从左侧功能区或命令面板打开。支持右下角胶囊、底部输入条、可拖动和缩放的悬浮窗、原生右侧停靠栏。消息发送后可以继续输入，Pi 会依次处理。未发送的排队项可以单独取消。
- **附带当前笔记** 默认关闭。开启后给 Pi 提供笔记的标题、路径与元数据摘要。Vault Agent 的工作目录始终是 Vault 根目录。回复下方列出运行期间 Obsidian 观察到的文件变更，仍存在的文件可以点击打开。
- **文档评论** 在编辑器中划选文本，选择「添加评论」或「问 Pi」。窄编辑区把浮动卡片收成行侧徽标。阅读模式可通过「打开当前笔记评论」查看和回复，包括已无法定位的锚点。
- **Pi 改写** 在评论输入框中键入 `@` 可用方向键和回车选择 `@Pi`。Pi 的提案不会自动写回。查看 Diff 后在编辑模式应用，可以用 `Cmd/Ctrl+Z` 撤销。并发修改无冲突时保留两边的编辑，冲突时对比原始、当前与提案三版后再决定。

聊天和评论支持粘贴或拖入 PNG、JPEG、WebP、GIF，每张最大 20 MB。贴图只在插件的输入框中处理，不拦截编辑器粘贴。

## 数据与执行边界

- Obsidian 插件目录中的 `data.json` 保存设置，`chats/` 和 `comments/` 保存会话与评论，`comments-index.json` 维护笔记路径映射，`attachments/` 保存图片，`pi-sessions/` 保存 Pi 的原生会话。笔记移动或改名不改变评论记录 ID，不与 MiaoDoc 的 `.miaodoc/` 共用存储。
- Vault Agent 用本机 Pi 的身份和工具配置运行。评论运行的工作目录是 `miao-obsidian-run-*` 临时目录，其中有 `before.md`、`target.md`、`context.json` 和本次图片附件副本。**工作目录隔离和“限制 Pi 工具”都不等于操作系统沙箱。**
- Pi 连续 180 秒无输出会停止。不支持对正在执行的 Pi 请求插话。上次会话无法恢复且尚未产生正文或执行工具时，自动带本地对话重试一次。
- 包含 Obsidian 工作区交互的验收使用真实 CM6 和共享插件界面的浏览器预览，预览的 Pi 为模拟源。真实 Pi 冒烟独立验证 CLI 协议。Windows 路径探测有注入式单测，未在 Windows 桌面实机运行。

## 开发与验收

需要 Node.js 20+。真实 Pi 冒烟要求 Pi 已配置可用模型，默认使用本机 `/opt/homebrew/bin/pi`。

```sh
npm ci
npm run typecheck
npm run build
npm test
npm run smoke:pi
npm run build:preview
```

`npm run build` 生成根目录的 `main.js`、`styles.css`，并校验 Obsidian 和 CodeMirror 依赖未打入正式包。用 `npm run preview` 构建模拟工作区，完成后直接在浏览器打开 `preview/dist/index.html`，无需服务或模型凭证。

预览中可以点「模拟 Vault 对话」验证工具步骤、排队和文件跳转。划选一行并「问 Pi」，发送后在评论卡片点「查看 Diff」，应用后用撤销检查写回行为。若想演示冲突，在收到提案后、应用前先手动改动同一行。右上角可切换主题和停靠形态。
