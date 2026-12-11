# MiaoObsidian

在 Obsidian 桌面端使用本机 Pi。Vault Agent 可以围绕整个知识库对话。选区评论可以只做个人批注，也可以交给 Pi 协作。无冲突的修改会直接写回，原处可看 Diff 和撤销。

## 安装

1. 安装 [Pi CLI](https://pi.dev/) 并在终端完成模型配置。运行 `pi --version` 确认 CLI 可用。
2. 将 `manifest.json`、`main.js` 和 `styles.css` 复制到 Vault 的 `.obsidian/plugins/miao-obsidian/`。如果 Vault 使用自定义配置目录，在对应目录下安装。
3. 在 Obsidian 的「第三方插件」启用 MiaoObsidian。设置页的「检测 CLI」会显示探测到的路径和版本。可以填写绝对路径覆盖自动探测。

## 使用

- **Vault Agent** 从左侧功能区或命令面板打开。悬浮窗能在最小胶囊、快捷输入与展开之间切换，始终保持同一右下角锚点，也可以停靠到右侧。对话中用一个按钮发送或停止。
- **引擎选择** 在聊天框或评论框点击引擎名称，选择 Harness、模型与思考强度。目前仅注册 Pi。模型列表由本机 `pi --list-models` 实时探测，缓存 5 分钟，长列表可搜索。选择会保存，留空则使用 CLI 默认配置。
- **附带当前笔记** 默认关闭。点亮笔记名称可发送标题、路径与元数据摘要。Vault Agent 在 Vault 根目录运行。消息下方可跳转到变更文件，并一键撤销有可核验基线的 Pi Markdown 写入。撤销不会覆盖后续冲突，不会回滚无法归因的脚本、同步或手工改动。
- **文档评论** 划选文字，点击「评论」。取消勾选「发给 Pi」可保存个人批注，输入 `@` 仍可主动提及 Harness。宽编辑区使用右侧浮动卡片，窄编辑区使用行侧徽标和侧栏。阅读模式也可通过「打开当前笔记评论」查看或回复。
- **Pi 改写** 无冲突直接写回。编辑模式会保留原生 `Cmd/Ctrl+Z`，阅读模式或笔记未打开时走 Vault 原子写入。评论内展开 Diff 可以查看并撤销这次修改。若你和 Pi 同时改了同一段，笔记不会被覆盖，可以在卡片中采用 AI 版本、保留当前或重试。

聊天和评论支持粘贴或拖入 PNG、JPEG、WebP、GIF，每张最大 20 MB。贴图只在插件的输入框中处理，不拦截编辑器粘贴。

## 数据与执行边界

- Obsidian 插件目录中的 `data.json` 保存设置，`chats/` 和 `comments/` 保存会话与评论，`comments-index.json` 维护笔记路径映射，`attachments/` 保存图片，`pi-sessions/` 保存 Pi 的原生会话。笔记移动或改名不改变评论记录 ID，不与 MiaoDoc 的 `.miaodoc/` 共用存储。
- Vault Agent 用本机 Pi 的身份和工具配置运行。评论运行的工作目录是 `miao-obsidian-run-*` 临时目录，其中有 `before.md`、`target.md`、`context.json` 和本次图片附件副本。**工作目录隔离和“限制 Pi 工具”都不等于操作系统沙箱。**
- Pi 连续 180 秒无输出会停止。不支持对正在执行的 Pi 请求插话。上次会话无法恢复且尚未产生正文或执行工具时，自动带本地对话重试一次。
- 包含 Obsidian 工作区交互的验收使用真实 CM6 和共享插件界面的浏览器预览，预览的 Pi 为模拟源。真实 Pi 冒烟独立验证 CLI 协议。Windows 路径探测有注入式单测，未在 Windows 桌面实机运行。

## 开发与验收

需要 Node.js 20+。真实 Pi 冒烟要求 Pi 已配置可用模型，默认使用本机 `/opt/homebrew/bin/pi`。

```sh
rtk npm ci
rtk npm run typecheck
rtk npm run build
rtk npm test
rtk npm run smoke:pi
rtk npm run build:preview
```

`npm run build` 生成根目录的 `main.js`、`styles.css`，并校验 Obsidian 和 CodeMirror 依赖未打入正式包。用 `npm run preview` 构建模拟工作区，完成后直接在浏览器打开 `preview/dist/index.html`，无需服务或模型凭证。

预览中可以点「模拟 Vault 对话」查看交错时间线、切换文件和撤销本轮笔记改动。点引擎菜单的「模型」可搜索模拟模型或 provider。划选一行并评论，勾选「发给 Pi」后提交改写请求，可以看到正文自动写回和行内 Diff。要演示冲突，在模拟回复结束前编辑同一行。右上角可切换主题和停靠形态。
