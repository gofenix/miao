<div align="center">
  <img src="assets/miao-animated.svg" alt="Miao" width="136">
  <h1>Miao</h1>
  <p><b>和 AI 一起写作的 Obsidian 插件</b></p>
  <p><a href="#安装使用">安装使用</a> · <a href="docs/guide.md">使用指南</a> · <a href="docs/guide.md#数据与执行边界">数据与权限</a> · <a href="https://github.com/gofenix/MiaoObsidian/issues">反馈问题</a></p>
</div>

一直觉得，和 AI 一起写东西，应该和同事一起编辑文档差不多。

可以在同一篇文档里各写各的，可以选中一段文字，@ 对方讨论几句，也可以直接动手修改。

Miao 就是这样一个小插件。

<img src="assets/co-writing.png" width="1040" alt="在 Obsidian 里选中《末班船》中的一句话，在旁边和 Claude 讨论怎么改。">

## 特点

- **行内写作**　输入 `/ai`，选「AI 写作」，从光标处续写或改写选中的段落。没开启斜杠命令时，也可以从命令面板打开。
- **评论**　选中文字，在旁边 `@Claude` 或 `@Codex`，可以在同一条评论里和它们讨论。选「仅保存评论」就只留给自己。
- **共同编辑**　AI 写的时候，你可以继续改别处。改动直接写进笔记。如果恰好改了同一段，Miao 会保留你的文字，把 AI 的修改存成草稿。想怎么改，接着在原处说就好。
- **查看修改**　段落旁会显示最后修改的人或 AI。把鼠标移到刚改过的地方，可以继续调整，也可以撤销这次修改。
- **笔记库对话**　点左侧的小猫，可以让 AI 查找旧笔记、整理资料，或同时修改几篇笔记。

## 安装使用

需要 Obsidian 桌面版 1.5.0 或更高版本。Miao 支持 Pi、Claude Code、Codex、Antigravity 和 OpenCode。安装前，先确认其中一个能在终端里正常对话。

> [!IMPORTANT]
> Miao 调用本机已登录的 AI 工具。它们可以执行命令，也可能读写笔记库以外的文件。原生 Claude Code 和 Codex 会跳过权限确认。建议先用测试库试用，详见[数据与权限](docs/guide.md#数据与执行边界)。

1. [下载 Miao](https://github.com/gofenix/MiaoObsidian/archive/refs/heads/main.zip)，解压后就能找到编译好的插件文件。
2. 在笔记库的 `.obsidian/plugins/` 里新建 `miao-obsidian` 文件夹，把下面五个文件放进去。

   ```text
   miao-obsidian/
   ├── manifest.json
   ├── main.js
   ├── styles.css
   ├── miao-history.cjs
   └── miao-history-pi.js
   ```

3. 重启 Obsidian，在「设置 → 第三方插件」里启用 Miao。打开「设置 → Miao」，点「检测已启用的 Agent」。

[使用指南](docs/guide.md) · [开发与验收](docs/guide.md#开发与验收) · [反馈问题](https://github.com/gofenix/MiaoObsidian/issues)
