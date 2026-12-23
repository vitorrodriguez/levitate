# Privacy

Levitate runs on your computer. The project has no server, account, usage analytics or crash reports: **the people who make Levitate receive nothing from you.** The AI agent you use does receive what it reads in the browser, and that agent is another company's service.

## What leaves your computer

| Where it goes | When | What |
| :--- | :--- | :--- |
| Google, through Antigravity (`agy`) | When you use the side panel, or Levitate inside Antigravity | Your messages, the number and site of the conversation's tab, and the results of the tools: page text and fields, addresses, titles, screenshots and the network responses the agent asks for. |
| Anthropic, through Claude Code | When you use Levitate inside Claude Code | The results of the tools the agent calls, of the same kinds. |
| The company behind the model you chose in OpenCode, Codex or another MCP program | When you use Levitate inside that program | The results of the tools the agent calls, of the same kinds. If the program goes through an intermediary, it receives them too. |
| The search engine used by `agy` | If the panel agent searches the web | The text of the search. Levitate cannot block this tool (see [SECURITY.md](SECURITY.md#residual-risks)). |
| Sites the agent opens | When it navigates, fills in or uploads | Whatever the agent types, clicks or attaches, as if it were you. |
| GitHub | Only in the Windows package. To know whether there is a new version: at most once a day while the panel is open, and when you open "About". Also when you click to look for a version or to update | An ordinary download request, with nothing about you, your computer or the installed version. **GitHub sees your IP address**, as any site does. To turn the automatic check off: Settings, General, "Tell me when there is a new version". |
| The npm registry | Only if you install from the source code | The download of the dependencies. The Windows package already includes them. |
| `winget` | If you let the Windows installer add Node.js | The download of Node.js. |

The terms and privacy policies of Google, Anthropic, the company of any other model you use and each site apply, according to your account. The values of fields recognized as password, card security code, one-time code, card, session or token reach the agent as `***`. **Screenshots and the Brazilian ID numbers CPF and CNPJ are not masked.**

## What stays on your computer

| Where | What |
| :--- | :--- |
| `~/.agy-chrome-bridge/config.json` | Pairing token, port and options. |
| `~/.agy-chrome-bridge/audit.jsonl` | Log of the actions: tool, arguments, summary of the result and duration. Recognized secrets become `[REDACTED]` and addresses lose the part after `?`, but it may contain pieces of pages and personal data. It rotates at 5 MB and keeps 3 files. |
| `~/.agy-chrome-bridge/models-cache.json` | The last list of models from `agy`. |
| `~/.agy-chrome-bridge/update-check.json` | When GitHub was last asked, and the signed notice of the newest version. |
| `~/.agy-chrome-bridge/workspace/` | Work folder of the panel agent, with the notes it writes. |
| `~/.agy-chrome-bridge/panel-settings/` | Permissions of the panel agent, by conversation. They mention the names of the folders around the work folder. |
| `~/.agy-chrome-bridge/install-receipt.json` | What `setup` changed, so that it can be undone. It keeps a copy of what was there before: the `levitate` entry of each agent, with any variables or headers it had, the startup file and the Chrome registration. |
| `~/.agy-chrome-bridge/native-host/`, and the Chrome registration of your user | The program that hands the token to the extension. On Windows there is a key under `HKCU`. |
| Installation folder, in `versions/` and `current.json` | Only in the Windows package: the version in use, the previous one and the result of the last change. |
| Windows startup folder | `Levitate Daemon.vbs`, which starts the local program when you sign in. |
| `~/.claude.json` and the settings of Antigravity, OpenCode and Codex | The Levitate entry for each agent. `setup`, `doctor` and `uninstall` read these files on your computer, and `setup` and `uninstall` change that entry. Nothing in them is sent anywhere. |
| Extension storage in Chrome | Settings, token and up to 30 panel conversations. During an update, for a few seconds, also the drafts and what was in session memory. They are deleted when the extension comes back. |
| Wherever the agent is asked to save | Screenshots saved with `savePath`, and browser downloads. |

`~` is your user folder. Antigravity, Claude Code and the other programs keep their own history, outside Levitate.

## What Levitate reaches in the browser

The permissions of the extension are broad: tabs, debugging, network, downloads and all sites. The code limits reading and acting to the tabs in the **Levitate** group. The titles and addresses of other tabs are not returned to the agent, and their network activity and downloads are dropped. The agent does not read cookies, saved passwords or your Chrome history.

## How to delete it

- **Conversations:** in the panel, "Clear" in "Recent conversations".
- **The installation:** the `uninstall` command undoes the entries in the agents and in Chrome, and the automatic start. With `--purge`, it also deletes what Levitate created in `~/.agy-chrome-bridge`, including the action log. If you only delete the folder by hand, those entries stay behind.
- **Extension data:** remove the extension in `chrome://extensions`.

[Warnings and precautions](docs/WARNINGS.md#how-to-uninstall-completely) has the steps, in order.
