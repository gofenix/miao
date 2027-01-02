<div align="center">
  <img src="assets/miao-animated.svg" alt="Miao" width="136">
  <h1>Miao</h1>
  <p><b>在 Obsidian 里和 AI 一起写作、改稿</b></p>
  <p><a href="README.md">English</a> | 中文 · <a href="#安装使用">安装使用</a> · <a href="#当前形态与路线图">路线图</a> · <a href="docs/guide.md">使用指南</a> · <a href="docs/guide.md#数据与执行边界">数据与权限</a> · <a href="https://github.com/gofenix/miao/issues/new/choose">反馈与建议</a></p>
  <p><a href="https://community.obsidian.md/plugins/miao"><b>从 Obsidian 社区插件商店安装 Miao</b></a></p>
</div>

Miao 是一款开源的 Obsidian 写作插件，让你和 Claude Code、Codex、Pi、Antigravity、OpenCode 一起写 Markdown 笔记。

选中一句话，在旁边的评论里 `@Claude` 或 `@Codex`，问问这句怎么改。想直接改写，输入 `/ai` 就能在原处修改。打开笔记库对话，还可以查找相关笔记，一起修改多篇文档。

AI 改稿时，你可以接着写同一篇笔记。如果两边的修改有冲突，Miao 会保留你的文字，把 AI 的版本存成草稿。Miao 沿用本机命令行工具（CLI）的登录和模型设置，无需另注册账号或配置代理。

<img src="assets/co-writing.zh-CN.png" width="1040" alt="选中《末班船》中的一句话，在旁边和 Codex 讨论怎么改。">

[查看在 Obsidian 中添加评论的实录](docs/promo/media/zh.gif)

**界面语言**　从 0.1.3 起，Miao 跟随 Obsidian 的语言设置。中文环境显示简体中文，其他语言环境显示英文。

## 特点

- **行内写作**　输入 `/ai`，选「AI 写作」，从光标处续写或改写选中的段落。没开启斜杠命令时，也可以从命令面板打开。
- **评论**　选中文字，在旁边 `@Claude` 或 `@Codex`，可以在同一条评论里和它们讨论。选「仅保存评论」就只留给自己。
- **共同编辑**　AI 写的时候，你可以继续改别处。改动直接写进笔记。如果恰好改了同一段，Miao 会保留你的文字，把 AI 的修改存成草稿。想怎么改，接着在原处说就好。
- **查看修改**　段落旁会显示最后修改的人或 AI。把鼠标移到刚改过的地方，可以继续调整，也可以撤销这次修改。
- **笔记库对话**　点左侧的小猫，可以让 AI 查找旧笔记、整理资料，或同时修改几篇笔记。
- **让同事接着看**　有新回复时小猫会轻轻示意。你也可以请搭档在之后几天帮你盯着某篇笔记，有变化再回来告诉你。

## 当前形态与路线图

- **现已可用 — Obsidian 桌面版（0.1.17）**：完整支持上述能力，适用于 Obsidian 1.8.7 及以上版本。
- **下一步 — 独立桌面版**：直接打开任意本地 Markdown 目录（天然兼容现有 Obsidian Vault，零迁移成本），复用同一套与宿主解耦的核心与 Agent 运行时。

## 安装使用

需要 Obsidian 桌面版 1.8.7 或更高版本。Miao 支持 Pi、Claude Code、Codex、Antigravity 和 OpenCode。安装前，先确认其中一个能在终端里正常对话。

> [!NOTE]
> Miao 直接调用你在本机已登录的 Coding Agent CLI。**「完全访问权限」默认开启**，搭档可以直接执行命令、读写笔记库外的文件，无需你逐次确认。需要收紧权限时，随时可以在「设置 → Miao」底部关闭。CLI 可能会把提示词和相关笔记内容发给你配置的模型服务商。详见[数据与权限](docs/guide.md#数据与执行边界)。

### 从 Obsidian 社区插件商店安装（推荐）

1. 在 Obsidian 中打开「设置 → 第三方插件 → 浏览」，搜索 **Miao**（或直接访问 [Obsidian 社区商店页面](https://community.obsidian.md/plugins/miao)）。
2. 点击「安装」，完成后启用 **Miao**。
3. 打开「设置 → Miao」，确认已探测到本机 CLI（或手动指定路径）。

<details>
<summary>手动安装</summary>

1. 打开 [Miao 的 GitHub 仓库](https://github.com/gofenix/miao)，到 [Releases](https://github.com/gofenix/miao/releases) 下载最新版本的三个文件，也可以下载代码压缩包自行解压获取。
2. 在笔记库的 `.obsidian/plugins/` 里新建 `miao` 文件夹，把下面三个文件放进去。旧版用户请先[迁移原目录](docs/guide.md#从旧版升级)。

   ```text
   miao/
   ├── manifest.json
   ├── main.js
   └── styles.css
   ```

3. 重启 Obsidian，在「设置 → 第三方插件」里启用 Miao，打开「设置 → Miao」检查本机 CLI 探测结果。

</details>

[使用指南](docs/guide.md) · [开发与验收](docs/guide.md#开发与验收) · [反馈与建议](https://github.com/gofenix/miao/issues/new/choose)

## 网络、账号与本地访问说明

- **网络通信与账号**：Miao 本身不发起任何直接外部网络请求，也不包含遥测或埋点。它只调用你本机安装的 AI CLI（`Pi`、`Claude Code`、`Codex`、`Antigravity` 或 `OpenCode`），由对应 CLI 使用你自己的账号或 API 凭据，将提示词与相关笔记上下文发送到你配置的模型服务商。
- **笔记库外文件访问**：除了开启「完全访问权限」（可在设置页底部关闭）时 Agent 可能执行的命令与文件读写外，Miao 会将内置辅助工具（`miao-history.cjs`、`miao-history-pi.js`，以及受支持 Mac 上的 Apple 语音工具）释放到 `~/.config/miao/helpers/`，并在系统临时目录创建临时文件夹用于差异比对、撤销及单轮 MCP 工具通信。
- **可选本地语音**：在 macOS 26 或更高版本的 Apple 芯片 Mac 上，Miao 可用 Apple 语音在本机转写麦克风音频。语音工具已包含在插件内，首次使用时复制到你的私人辅助目录；它只读取 Miao 提供的音频，不保存录音。Apple 语音使用 macOS 提供的语言资源；若缺少所需语言包，系统可能提示下载。Miao 自己不会下载语音模型。若当前环境不能使用 Apple 语音，则改用系统听写或听写帮助，其过程由系统处理。点停止只把转写填回草稿；发送、排队或补充会等待终稿写入后再提交一次。安装插件不需要 Xcode 或其他命令行工具。

## 致谢

感谢 [T3 Code](https://github.com/pingdotgg/t3code) 带来的灵感——直接复用本机已登录的 AI CLI、在同一工作区里让多个 Agent 协同工作的设计思路，直接启发了 Miao。

## License

[MIT](LICENSE)
