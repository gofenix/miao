# Miao user guide

[README](../README.md) · [中文指南](guide.md) · [Data and permissions](#data-and-permissions) · [Development](#development)

Miao lets you work with AI agents in Obsidian Desktop. Select a sentence to discuss it in the margin, use `/ai` to edit it in place, or open chat to work across files.

**Interface language.** Starting with 0.1.3, Miao follows Obsidian’s app language. All Chinese variants use Simplified Chinese. Other languages use English. Restart Obsidian when prompted after changing languages. Your notes and existing conversations stay as written.

## Installation

You need Obsidian Desktop 1.8.7 or later and at least one working CLI. Sign in and configure a model in your terminal first.

| Agent | Command | Mention |
| --- | --- | --- |
| Pi | `pi` | `@Pi` |
| Claude Code | `claude` | `@Claude` or `@CC` |
| Codex | `codex` | `@Codex` |
| Antigravity | `agy acp` | `@Antigravity` or `@Agy` |
| OpenCode | `opencode acp` | `@OpenCode` |

1. In **Settings → Community plugins → Browse**, search for [Miao](https://community.obsidian.md/plugins/miao). Install and enable it.
2. Open **Settings → Miao**. Select **Detect** (检测) or **Recheck** (重新检测) to see each CLI’s path and version. If an installed CLI shows **Not installed** (未安装), enter its absolute path and try again.
3. Before sending anything, review **Full Access** (完全访问权限) at the bottom of the settings page. **It is on by default.** Agents can run commands and read or write files outside your vault. Consider starting in a test vault and turning it off. [Restrictions vary by agent](#data-and-permissions).

For a manual install, copy `manifest.json`, `main.js`, and `styles.css` from the same [release](https://github.com/gofenix/miao/releases) or [local build](#development) to `.obsidian/plugins/miao/` in your vault. Substitute your custom configuration folder if needed. Restart Obsidian and enable Miao.

## Upgrading from miao-obsidian

If your plugin folder is already named `miao`, skip this section.

1. Wait for running tasks to finish. Disable the old plugin, quit Obsidian, and back up the entire `.obsidian/plugins/miao-obsidian/` folder outside your vault.
2. If a separate `miao` folder exists, back it up separately and move it out of the plugins directory first. Rename `miao-obsidian` to `miao`.
3. Replace **only** the three installation files listed above. Keep `data.json`, chats, comments, attachments, history, and sessions. The two old helper scripts can stay in place. New builds ignore them.
4. Reopen Obsidian, enable Miao, and check your settings, chats, and note history.

## Choose an agent

Click the agent name in chat, a comment, or the inline writing box to choose a model and reasoning effort. Leave either field blank to use the CLI default. Miao remembers your explicit choices per agent and vault, including a return to defaults.

New conversations use your most recent choice unless you have set an agent for that entry point in Settings. Reopening an older conversation restores its own choices. Changing defaults leaves existing conversations alone. Mentioning an agent routes just that message to it.

Pi lists models with `pi --list-models`. Claude Code uses local model options and aliases. Codex queries `model/list` through its app server. Antigravity uses `agy models` and OpenCode uses `opencode models`, preserving `provider/model` IDs. Models explicitly identified as Antigravity models require Antigravity. Miao reports unsupported model or effort selections.

## Discuss a passage

Select text and choose **Comment** (评论). Try asking `@Claude Can you show this with a gesture instead?` Then ask `@Codex Which version fits the next paragraph?` in the same thread. Each agent has its own session. An agent mentioning another agent in a reply does not start a new request.

- Choose **Save comment only** (仅保存评论) for a private annotation. Miao skips the agent call and excludes marked personal comments from agent context.
- At the start of each turn, including queued turns, Miao locates the passage again and prefixes the request with a short excerpt and line numbers. Title and whole-note comments identify their target. If the passage cannot be located, Miao sends just your message. The thread shows your original wording.
- Click the number beside a line to reopen a collapsed discussion in editing or reading mode. **History** (历史) shows resolved threads. Choose **Comments** or press Esc to return. You can also open history in the sidebar.
- Use the smiley to toggle a reaction, the quote button to cite another thread in this note, or **…** to edit your own message or remove a message with no linked edit. Miao refreshes the affected agent’s context on your next message. Editing or deleting a sent message cannot recall data already sent to a provider.

## Write in place

Type `/ai` or run **AI writing** (AI 写作) from the command palette. Place the cursor where you want to insert text, or select a passage to revise. You can ask for other edits in the same note. Further revisions stay focused on the original passage. Use chat for changes across files.

Press Enter to send. You can keep writing while the agent works. After a direct edit, hover over the change to review it, undo it, or ask for another revision. For a question without edits, continue in the writing box. Expand **Previous conversation** to see earlier replies.

**If edits overlap**, Miao tries to merge them. When it cannot, your text stays in the note and the agent’s version becomes a draft. You can ask the agent to combine the two. Stopping a turn or encountering an error also preserves recoverable, unapplied edits as drafts. Unsent text in the input box does not survive a plugin reload.

In editing mode, use **Review latest change** (查看最近修改) from the command palette or the note’s **…** menu. Click the position counter to cycle through changes. **Undo this turn** reverts the turn’s edits together. You can also use Cmd/Ctrl+Z in the editor. For changes across files, return to the original chat. Miao tracks up to 64 recent changes, typically for 30 minutes, and clears the list on reload.

Author labels show who last edited a paragraph or table row in editing, Live Preview, and reading modes. Adjacent edits by the same author share a label. Unknown authors are omitted. Toggle labels for the vault in the note menu or Settings. Hiding them leaves local edit tracking enabled. Labels never become part of your Markdown.

## Chat across your vault

Click the cat in the left ribbon to open chat. You can minimize the floating window, use quick input, expand it, or dock it in the right sidebar. Chat runs from the vault root.

The current note is attached by default. Click its name to detach it. When attached, Miao prefixes the request with the vault-relative path and any selected line numbers. The agent can read the note as needed. If the selection disappears or becomes ambiguous before a queued turn starts, Miao asks you to select it again.

Open changed files below a reply. Jump and undo are available for Markdown edits that Miao can verify. Undo will not overwrite conflicting changes or roll back unrelated scripts, sync updates, or manual edits.

Chat and comments accept pasted or dropped PNG, JPEG, WebP, and GIF images up to 20 MB each. Miao handles pastes only in its own inputs.

## Send, queue, and stop

| Shortcut | Action |
| --- | --- |
| Enter | Send a message, or queue it while the agent is working. |
| Shift+Enter | Insert a line break. |
| Cmd/Ctrl+Enter | Add text to the current turn where supported. With an empty input, promote the first queued message. On macOS, Ctrl+Enter also works with an empty input. |
| Cmd/Ctrl+Shift+Enter | Promote the first queued message, even while drafting another one. |
| Alt+↑ at the start of the input | Edit the last queued message. Enter saves and Esc cancels. |

Use Cmd on macOS and Ctrl on Windows or Linux. You can also click the pencil to edit a queued message, the up arrow to promote it, or × to remove it. Each queued message keeps its agent, model, and reasoning effort. The queue lives in memory. Stopping a turn pauses the remaining messages.

Native Pi and Codex can accept additional text during a turn with matching settings. Pi waits for tool calls to finish. Claude Code stops the current turn before sending the new message. Operations already performed are not rolled back. Images, different settings, Antigravity, OpenCode, and legacy ACP sessions require waiting for the current turn to finish. If the attached note, cursor, or selection has changed, your unsent text stays in the input. Press Enter to queue it.

After 60 seconds without CLI output, Miao shows a waiting status. You can stop the turn or wait for output to resume.

## Schedule follow-ups

In a chat with an attached note or a passage comment, ask Pi, Claude, or Codex to “Check this draft for inconsistent dates over the next three days.” The agent must call the scheduling tool. Check the chat title menu to confirm, pause, or stop the follow-up. Resolving or deleting a thread stops its follow-ups. Reopening it does not restart them.

A star on the cat indicates a new reply or change. An exclamation mark means something needs attention. Select an item in the chat title menu to open the relevant note or discussion.

- **On change**, Miao waits 15 minutes after the last save, then compares content locally. Unchanged notes cost no model call or check. Each such follow-up runs at most once per 24 hours.
- **On a schedule**, the first check runs immediately. Later checks run at the requested interval, at least one hour apart, even without changes. One-time checks are also available.
- **Limits** default to three checks over three days. The agent can set different positive limits. Miao keeps up to 16 follow-ups. Checks run only while this vault is open on this device with Miao enabled. Each has a three-minute limit. Failures and interruptions count. Moving or deleting a note pauses its follow-up.
- **Cost and context** apply even when the agent has nothing to report. Each check sends the question, relevant context, previous observation and reply summary, paths, and full saved note contents up to 64 KB total to the selected model. The full chat history is excluded. Stopping cannot recall a request already sent.
- **Background checks are read-only.** They use no tools, follow no links, and make no edits. CLI defaults are resolved at execution time. Claude Code runs in bare mode. Codex uses an ephemeral session with local file-based login, without personal configuration, plugins, or MCP. Models available only through personal configuration may be unavailable.

## Data and permissions

Miao uses the CLI accounts configured on your computer. Miao itself makes no direct external network requests and collects no analytics. Your CLI can send prompts, note contents, tool results, and attachments to its configured provider. Local Markdown storage does not guarantee local inference.

**Full Access** is on by default for each vault on each device. Changes apply from the next turn, including resumed sessions. Miao stores the choice separately under `~/.config/miao/permissions/`. Turning it off persists across upgrades. Check it again on another device or after moving your vault.

With Full Access on, Pi follows its local tool configuration. Native Claude Code and Codex skip permission prompts. Miao approves tool requests in the active Antigravity or OpenCode session. Agents can run commands, access files outside the vault, and use signed-in services, subject to local and provider policies.

**Turning Full Access off does not confine agents to the vault.** Miao’s read, comment, and follow-up tools remain available. Other permissions depend on the agent.

| Agent | With Full Access off |
| --- | --- |
| Pi | Only `read`, `grep`, `find`, and `ls` are enabled alongside Miao’s tools. File writes are unavailable. |
| Claude Code | Existing permissions apply. Operations requiring additional approval are denied. |
| Codex | Can write to the workspace and other sandbox-writable locations such as temporary directories. No extra privileges are approved. |
| Antigravity and OpenCode | Local policies apply. When prompted, choose **Allow once** or **Deny**. |
| Legacy ACP sessions for other agents | Permission requests are denied. |

### Files and temporary copies

The plugin directory contains `data.json` for preferences, `chats/`, `comments/`, `comments-index.json` for note mappings, `attachments/`, `history/`, `inline-drafts/`, and `pi-sessions/`. Renaming or moving a note preserves its comment IDs. Follow-up state stays on the device. Delivered replies are stored with the original discussion.

Miao extracts its bundled helpers to versioned directories under `~/.config/miao/helpers/` on first use. Comment turns use a temporary directory containing a note copy, title, selection information, and any images. Miao recreates it for each turn to compare edits and support undo. This directory does not sandbox the CLI. Tool inputs and outputs can remain in local history. Keep secrets out of commands and output.

### What agents can see

- In a user-initiated turn, compatible agents can use `miao_note_read` to read the attached note, including unsaved edits. Miao does not stream keystrokes. An agent can use `miao_comment` to leave a signed comment or reply using a quote, UTF-16 range, or thread ID. Posting a comment does not launch another agent.
- Each conversation keeps a session ID per agent. Miao does not scan unrelated CLI sessions. If a session is lost, Miao pauses the queue and waits for you to resend or resume it. It then rebuilds limited context from this discussion. Resuming old ACP sessions may require `pi-acp`, `codex-acp`, `claude-agent-acp`, or `claude-code-acp` on your `PATH`.
- Switching agents sends up to 8,192 UTF-8 bytes of relevant questions, replies, changed paths, and edit outcomes. This may include attachment names and excerpts from long messages. Returning agents receive intervening turns. Switching models within an agent does not trigger a handoff. Marked personal comments and detached source paths are excluded. Actual file changes can still appear.
- `miao_conversation_history` lets an agent search or page through the current discussion’s text, edit status, and changed paths. Results exclude marked personal comments, images, reasoning, and raw tool output. Older unmarked comments may be visible. Handoffs and search results may remain in provider sessions.
- `pi-acp` 0.0.36 does not forward MCP configuration. If command execution is enabled, Pi can use `node "$MIAO_HISTORY_CLI" conversation --query "keyword" --offset 0 --limit 10` or `node "$MIAO_HISTORY_CLI" comment --text "Suggestion" --quote "Original text"` during the turn.

## Feedback

[Report a bug or request a feature on GitHub](https://github.com/gofenix/miao/issues/new/choose). Starting with 0.1.5, you can also find these links under **Feedback** at the bottom of **Settings → Miao**.

The bug report link in settings sends only the Miao version, Obsidian version, and operating system name to GitHub to prefill the form. You can edit the form before submitting it. Issues are public. Remove secrets, private notes, chat history, and local paths from text and screenshots.

## Development

Pushing a stable tag matching the plugin version (such as `1.2.3`) triggers automatic publication. After checks, builds, and artifact attestations succeed, the workflow uploads `main.js`, `manifest.json`, and `styles.css` to a draft GitHub Release. It publishes the release only after all three uploads succeed. Prerelease tags such as `1.2.3-beta.1` stay in draft.

Use Node.js 20 or later. From the repository root, run the following commands.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

The build embeds the helpers in `main.js`, copies `styles.css`, and checks that Obsidian and CodeMirror remain external. Use the three files listed under [Installation](#installation) to test the build in a separate vault.

- `npm run build:preview` creates `preview/dist/index.html`. Open it in your browser to try the CodeMirror editor and shared UI with simulated agents. No server or model credentials are required.
- `npm run smoke:pi` uses a real configured Pi model and may incur charges. The default binary is `/opt/homebrew/bin/pi`. Windows path discovery has unit tests with simulated paths.
- `node src/cli/pi-usage.mjs "/path/to/pi-sessions/session.jsonl"` reads one or more local session files and prints counts without uploading or saving conversations. It counts all branches in append order. The cache hit percentage is cache reads divided by input plus cache reads and writes. Missing usage, zero usage, and malformed lines are reported separately. These counts cannot reconstruct a bill.
