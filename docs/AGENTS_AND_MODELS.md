# Other programs and other models

[Em português](AGENTS_AND_MODELS.pt-BR.md)

Levitate gives its browser tools to any program that speaks MCP. Antigravity and Claude Code are the two it was made with. This page is about the others, and about using other models through them.

## Read this first

- **What the page shows goes to the company behind the model you choose.** Text, form contents and screenshots. Its terms apply, not those of Antigravity or Claude Code.
- **A weaker model resists a hostile page less.** A page can write orders for the agent. The panel still asks before sensitive actions, in the modes that ask, but it cannot make the model careful.
- **Files and terminal belong to the other program.** Levitate only controls the browser. What the program may do with your files or commands is set there, and no approval in the Levitate panel covers it. OpenCode allows most actions without asking by default. Change that before letting it read pages you do not trust.
- **Your API key stays in OpenCode or Codex.** You configure it there. Levitate never asks for it, receives it or stores it.
- **A model without vision works by text.** The `page_state` reading lists the fields and buttons, so most tasks need no screenshot.

## OpenCode

1. Install [OpenCode](https://opencode.ai) and connect your provider there.
2. Install Levitate as the [README](../README.md) says, or run `setup` again.
3. Restart OpenCode and ask it to use the browser.

`setup` registers Levitate with `opencode mcp add`, then adds one setting to that entry: a time limit of three minutes on OpenCode 1, so that it waits for your approval, or `"codemode": false` on OpenCode 2, so that the model gets the tools. It keeps your comments and your other servers. `opencode mcp add` itself may lay out the other servers on more lines.

`uninstall` takes out only the entry `setup` made. If you added settings to an entry of another installation, `setup` leaves it and tells you.

## Codex

1. Install [Codex](https://github.com/openai/codex) and sign in, or configure your provider there.
2. Install Levitate, or run `setup` again.
3. Restart Codex.

`setup` uses `codex mcp add`, and `uninstall` uses `codex mcp remove`. The configuration is `config.toml` in the `.codex` folder of your user, or in `CODEX_HOME`.

**Codex also asks, on its own, before using a tool of another program.** On its screen, you answer there. In `codex exec`, which has no screen, it cancels the call instead of asking. To let it through, you can add `default_tools_approval_mode = "approve"` to the Levitate entry in `config.toml`. Then only Levitate asks, by the mode you chose in it, and in Turbo almost nothing does. `setup` does not make this change for you.

Codex gives up on a tool after 60 seconds, and an approval waits for two minutes. The command has no option for that, so `setup` adds one line to the entry it made, `tool_timeout_sec = 180`, and checks that Codex reads it. If you registered Levitate by hand, `doctor` says when the line is missing.

To skip either program, run `setup` with `--no-opencode` or `--no-codex`. To see what would change, add `--dry-run`. `doctor` checks both.

## Another program with MCP

Run `mcp-config` in the source folder to get the block to paste into the program. It carries no key.

```powershell
node packages/bridge/dist/src/cli.js mcp-config
```

The default is the common `mcpServers` form. `--format vscode` prints the form of the VS Code `mcp.json`. `--format opencode` and `--format codex` print what goes into their files, if you prefer to do it by hand. The OpenCode form is for version 1. On OpenCode 2, add `"codemode": false` to it.

In the Windows package, the program is `node "$env:LOCALAPPDATA\Levitate\packages\bridge\dist\src\cli.js" mcp-config`, in PowerShell.

If the program gives up on a tool in less than two minutes, raise that limit: an approval waits that long.

## When the program cancels or gives up

When the program cancels a call, reaches its own time limit or closes, Levitate takes the request off the panel and starts nothing else from that call.

- **What was already done stays done.** A batch may have run some of its steps, and the step in progress may still finish.
- **Repeating a request can repeat an action already done,** such as a payment. Look at the page before you ask again.
- A program that stops waiting without cancelling or closing the connection gives no sign. The request then stays on screen until its two minutes end, and approving it still runs the action.

## What was tested

"Tested" means run on Windows 11, with the real program and a **fake model** that asked for fixed actions. No real model was called.

| Program | Tested | Not tested |
|---|---|---|
| OpenCode 1.19.6 | `setup`, `doctor`, `uninstall`; opening a page, reading it, filling two fields and a click that asked for approval, approved after 65 seconds; the panel said "OpenCode" | Real models; the desktop app; macOS and Linux |
| OpenCode 2 beta (0.0.0-beta-19271) | The same, with `opencode2 run`. The tools were not there in the first turn of that command | Real models; the interactive screen; its "code mode", where the tools were not listed |
| Codex 0.180.0 | The same as OpenCode, with `codex exec`; the panel said "Codex". Undoing it left the configuration file exactly as it was | Real models; its interactive screen, where it asks before each tool; the desktop app; macOS and Linux |
| VS Code, Gemini CLI, Cline, Zed | Nothing. The panel names them from what their source says they send | Everything |
| Cursor, Windsurf and others | Nothing. The panel calls them "An outside agent" | Everything |

The 18 tools were also checked against the rules of APIs in the OpenAI format, which DeepSeek follows. No request was made to any of them.

## Terms of use

This is what we read on 23 December 2026, not legal advice.

- Levitate does not read or copy the sign-in credential of any program.
- Antigravity and Claude Code use Levitate through MCP, the way each one offers for adding tools.
- The chat in the side panel runs the official `agy` program, with your own sign-in.
- The [Antigravity terms](https://antigravity.google/terms), section 6, forbid using its credentials in third-party programs outside the official runtime. They allow the CLI in [headless mode](https://antigravity.google/docs/cli/headless) and MCP servers.
- The [Claude Code page on legal matters](https://code.claude.com/docs/en/legal-and-compliance) says who may use its sign-in and for what.

Neither company mentions Levitate, and terms change. Read them yourself, along with those of any other program or model you use.
