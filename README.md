# MiaoObsidian

在 Obsidian 桌面端使用 Pi、Claude Code、Codex 或 Antigravity（Agy）。Vault Agent 可以围绕整个知识库对话。选区评论可以只做个人批注，也可以交给所选引擎处理。无冲突的修改会直接写回，原处可看 Diff 和撤销。

## 安装

1. 至少安装一个 CLI（`pi`、`claude`、`codex` 或 `agy`），在终端完成登录与模型配置。Antigravity 通过 `agy acp` 启动，其他引擎的新会话使用原生 CLI，权限范围见[数据与执行边界](#数据与执行边界)。仅在继续旧版 ACP 会话时，插件才从 `PATH` 查找对应适配器（`pi-acp`、`codex-acp`、`claude-agent-acp` 或 `claude-code-acp`）。无法恢复时会报错，不会改用原生 CLI 重发。
2. 将 `manifest.json`、`main.js`、`styles.css`、`miao-history.cjs` 和 `miao-history-pi.js` 复制到 Vault 的 `.obsidian/plugins/miao-obsidian/`。如果 Vault 使用自定义配置目录，在对应目录下安装。
3. 在 Obsidian 的「第三方插件」启用 MiaoObsidian。设置页的「检测」会显示探测到的路径和版本。可以填写绝对路径覆盖自动探测。

## 使用

- **Vault Agent** 从左侧功能区或命令面板打开。悬浮窗能在最小胶囊、快捷输入与展开之间切换，始终保持同一右下角锚点，也可以停靠到右侧。运行中可继续输入并回车排队，或点停止。
- **引擎选择** 在聊天框或评论框点击引擎名称，选择 Harness、模型与思考强度。Pi 从 `pi --list-models` 加载模型，Claude Code 读取本机配置的模型选项和别名，Codex 通过 app-server 的 `model/list` 获取模型和思考强度。Antigravity 通过 `agy models` 获取模型。各引擎分别记住选择，留空使用 CLI 默认配置。聊天和评论里输入 `@Pi`、`@Claude`（或 `@CC`）、`@Codex`、`@Agy`（或 `@Antigravity`）均可切换。
- **附带当前笔记** 默认开启，点击笔记名称可以取消。插件通过工具提供笔记路径和正文临时副本。编辑模式下，副本和光标或选区位置取自提交时的编辑器。没有可用编辑器时，从磁盘读取正文。Vault Agent 在 Vault 根目录运行。消息下方可跳转到变更文件，并一键撤销能核验写入结果的 Markdown 改动。撤销不会覆盖后续冲突，不会回滚无法归因的脚本、同步或手工改动。
- **文档评论** 划选文字，点击「评论」。取消勾选「发给…」可保存个人批注，输入 `@` 提及引擎仍会发送。编辑和阅读模式均可在正文右侧查看评论，收起后点行侧数字可重新展开。侧栏只显示已解决的历史评论。
- **接着讨论** 每条评论独立记住发送对象。可放大当前讨论，点击引号引用本笔记其他评论的文字。保存个人批注本身不会调用 Agent。
- **执行中输入** 回车排队。聊天保留提交时的编辑器快照和位置，评论在执行时读取最新正文。Antigravity 和旧版 ACP 会话运行时可排队，不支持直接补充指令。使用原生 CLI 时，点击 Steer 或按 Cmd/Ctrl+Enter 向当前 Codex 或 Pi 补充文字指令，Pi 在工具调用结束后处理。Claude Code 显示「停止并重跑」，会在原进程退出后继续，已发生的外部操作不会回滚。图片或更换引擎请用 Queue。手动停止后剩余队列暂停，评论遇到错误或冲突也会暂停。队列仅在当前运行期间保留。
- **评论改写** 无冲突直接写回。编辑模式会保留原生 `Cmd/Ctrl+Z`，阅读模式或笔记未打开时走 Vault 原子写入。评论内展开 Diff 可以查看并撤销这次修改。若你和 Agent 同时改了同一段，笔记不会被覆盖，可以在卡片中采用 AI 版本、保留当前或重试。

聊天和评论支持粘贴或拖入 PNG、JPEG、WebP、GIF，每张最大 20 MB。贴图只在插件的输入框中处理，不拦截编辑器粘贴。

## 数据与执行边界

- Obsidian 插件目录中的 `data.json` 保存设置，`chats/` 和 `comments/` 保存会话与评论，`comments-index.json` 维护笔记路径映射，`attachments/` 保存图片，`pi-sessions/` 保存 Pi 的原生会话。笔记移动或改名不改变评论记录 ID，不与 MiaoDoc 的 `.miaodoc/` 共用存储。
- Vault Agent 使用所选 CLI 的本机身份。Antigravity 执行任务时，只有在它发起权限请求且支持「仅允许一次」时，插件才会询问你是否授权。生成交接摘要时不会批准权限请求，其他引擎的旧版 ACP 会话默认取消权限请求。使用原生 CLI 时，Pi 沿用本机工具配置，Claude Code 使用 bypassPermissions，Codex 使用 danger-full-access 和 never。插件不禁用 MCP。各引擎都可能执行命令，访问笔记库之外的文件和已登录服务，本机策略和服务端权限仍然有效。
- 悬浮对话、评论和行内任务各自按引擎保存原生会话 ID。切回某个引擎时，插件会尝试续接它在当前对话里的原生会话，不扫描 CLI 的私人会话。
- **跨引擎交接** 在同一对话中切换引擎时，若上一个引擎有可恢复的会话 ID，插件会额外调用它一次生成摘要，随本轮请求发送给新引擎。摘要最多 1,200 个字符。生成失败或超过 20 秒时，本轮请求不附带历史。
- **按需查询** 引擎可通过 `miao_conversation_history` 按关键词或分页查询当前对话的历史文字、编辑状态和变更路径，包括同一讨论中的个人批注和旧版评论。查询结果不包含图片、思考过程或原始工具输出。摘要和查询结果可能保留在引擎会话中。
- **Pi ACP 兼容性** `pi-acp` 0.0.36 不转交 MCP 配置。启用命令执行时，Pi 可在本轮环境中运行 `node "$MIAO_HISTORY_CLI" conversation --query "关键词" --offset 0 --limit 10` 查询同一份历史。三个参数均可省略。
- 评论使用独立临时目录，内含当前正文、标题、选区位置和图片副本。同一讨论每轮在相同路径重新创建空目录。临时目录只用于生成差异和撤销，不限制工具权限。工具参数和返回内容会随会话保存在本地，请避免在命令或输出中包含密钥。
- CLI 连续 180 秒无输出会停止。上次原生会话无法恢复时会明确报错，不会静默新开会话或重放本轮，以免重复写入。重新发送后才会开始新的原生会话。
- 包含 Obsidian 工作区交互的验收使用真实 CM6 和共享插件界面的浏览器预览，预览中的引擎均为模拟源。真实 Pi 冒烟独立验证 CLI 协议。Windows 路径探测有注入式单测，未在 Windows 桌面实机运行。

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

`npm run build` 生成根目录的 `main.js`、`styles.css`、`miao-history.cjs`（并保留同级的 `miao-history-pi.js`），并校验 Obsidian 和 CodeMirror 依赖未打入正式包。用 `npm run preview` 构建模拟工作区，完成后直接在浏览器打开 `preview/dist/index.html`，无需服务或模型凭证。

预览中可以点「模拟 Vault 对话」查看交错时间线、切换文件和撤销本轮笔记改动。点引擎菜单的「模型」可搜索模拟模型或 provider。划选一行并评论，勾选「发给 Pi」后提交改写请求，可以看到正文自动写回和行内 Diff。要演示冲突，在模拟回复结束前编辑同一行。右上角可切换主题和停靠形态。
