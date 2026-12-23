# Architecture

Levitate (`agy-chrome-bridge`, v0.8) has three parts: an extension inside Chrome, a local program (the daemon) and an MCP server for coding agents. The daemon sits in the middle, so the side panel and any number of agents can share the same group of tabs.

For what each file does, see the [code map](docs/CODE_MAP.md). For what the parts enforce, see [SECURITY.md](SECURITY.md). For why, see the [decisions](docs/DECISIONS.md).

```text
+-------------------------------------------+
|        Google Chrome (extension)          |
|  - Side panel: conversations, approvals   |
|  - Tab group: the only tabs it touches    |
|  - Reading, actions and the safety gate   |
+---------------------+---------------------+
                      |
                      |  ws://127.0.0.1:27841/ws
                      |  Both sides prove that they know
                      |  the token. It is never sent.
                      v
+-------------------------------------------+
|          Local program (daemon)           |
|  - HTTP and WebSocket on 127.0.0.1 only   |
|  - Panel conversations, action log        |
+----------+---------------------+----------+
           |                     |
           | stdio (JSON lines)  | HTTP, signed requests
           v                     v
+-------------------+  +--------------------+
|  `agy`            |  |  MCP server        |
|  the panel agent  |  |  18 chrome_* tools |
|                   |  |  one per agent     |
+-------------------+  +---------+----------+
                                 | stdio
                                 v
                       +--------------------+
                       |  Antigravity,      |
                       |  Claude Code       |
                       +--------------------+
```

The panel agent also reaches the browser through the MCP server, like the others. The difference is that the daemon starts it, and gives it a key that says which panel conversation it belongs to.

## The path of an action

1. An agent calls a tool, such as `chrome_dom_action`. The MCP server checks the arguments and sends a signed request to the daemon.
2. The daemon refuses it if the person stopped that agent, checks the path of any upload, and passes the call to the extension.
3. `executor.ts` confirms that the tab is in the group and wakes the page if it is hidden (`tab-wake.ts`).
4. `safety.ts` and `page/guard.ts` judge the element at that moment. If it needs approval, the panel asks.
5. The action happens. In `chrome_dom_action`, outside Turbo, the guard itself gives the click, so the page cannot run code between the check and the click.
6. The result goes back inside `<untrusted_web_content>`, the daemon writes the redacted log line, and the panel shows the step.

## Packages

### `packages/shared`

Used by the other two.

- `protocol.ts`: versions, the messages between the parts and the chat events.
- `tools.ts`: names, schemas and descriptions of the 18 tools, and which ones change something.
- `security.ts` and `secret-names.ts`: address, path and approval rules, the untrusted content wrapper and the names that count as secret.
- `steps.ts`: turns a tool call into a step for the panel, without the typed value.
- `release.ts`: the repository address and the update keys. While they are empty, the update button does not exist.

### `packages/bridge`

The local program. It has no window.

- **`cli.ts` and `main.ts`:** `cli.ts` is a small launcher whose path is stored in the agents, in Chrome and in the login startup, so an update never replaces it. It reads `current.json` and loads the `main.js` of the version in use. `main.ts` has the commands.
- **`daemon.ts`:** the hub. It serves the extension, the MCP servers and the CLI, opens Chrome when an agent calls and it is closed, and writes the log through `audit.ts`.
- **`mcp-server.ts`:** offers the tools to an agent over stdio, and starts the daemon when it is stopped.
- **`agy-runner.ts`:** keeps one `agy` process for each panel conversation, with permissions written for it, and turns its output into text and steps.
- **`chat-turns.ts`:** numbers what each answer produced and keeps it in memory, so an extension that Chrome restarted can ask for the rest.
- **`agent-sessions.ts`:** the agents outside the panel. It keeps their name, notices when they end and refuses the calls of the ones the person stopped.
- **`native-host.ts`:** the program that Chrome starts through native messaging. It answers one request with the token and the port, starts the daemon if it is stopped, and exits.
- **`setup.ts`, `doctor.ts`, `uninstall.ts`:** install, diagnose and undo. `install-receipt.ts` remembers what was there before.
- **`updater.ts`, `update-*.ts`, `install-versions.ts`:** see [Updates](#updates).

### `packages/extension`

**In the service worker (`background/`)**

- **`tab-group.ts`:** keeps every tool inside the group, and finds the group again after a reload. Its `showTab` is the only place where the agent's work changes the visible tab.
- **`ws-client.ts` and `native-pairing.ts`:** the connection, with proof on both sides, and the request for the token.
- **`executor.ts` and `safety.ts`:** run the tools and decide what asks for approval.
- **`dom-actions.ts`:** the functions that run inside the page to read and act. Each one is self-contained, because Chrome sends it alone.
- **`debugger.ts`:** real mouse and keyboard, uploads and screenshots, through `chrome.debugger`.
- **`tab-wake.ts`:** keeps a hidden page focused and drawing while a tool uses it.
- **`opened-tabs.ts`:** when a page opens another tab, takes the person back to theirs and points the agent to the new one.
- **`chats.ts`:** owns the panel conversations. Panels receive only what changed, with a revision number, and read everything again if they miss one.
- **`agents.ts` and `live-step.ts`:** what the outside agents are doing, in memory only, and the step running now.
- **`version-sync.ts`:** reloads the extension once, after an update the person asked for, carrying the drafts and the conversation of each window.

**In the page (`page/`)**

- **`guard.ts`** runs in a world that the page cannot reach. It masks secret fields, judges the element right before each action, gives the click and remembers what identifies each element that received a reference.
- **`date-field.ts`** decides what to write, or where to click next, in a date field.

**In the side panel (`sidepanel/`)**

Plain TypeScript and DOM nodes, without a framework. Every sentence is in `shared/texts.ts`, in English and Portuguese, chosen by the language of the browser. Every colour is in `tokens.css` ([DESIGN.md](DESIGN.md)).

### Two ways of naming an element

`chrome_dom_query` gives each element a reference: `d*` when it comes from the DOM, `ax*` when it comes from the accessibility tree of Chrome. `chrome_snapshot` gives `e*`. A reference belongs to the element, not to its position. If the site redraws the element, it is found again only when it is certain to be the same one, of the same record. Otherwise the agent is told to read again.

## Updates

```text
<root>/packages, node_modules     what the installer copied; never changed
<root>/extension                  the folder Chrome knows; always the valid version
<root>/versions/<version>/        each version brought by the button, complete
<root>/current.json               which one is valid; without it, the installer's
```

1. `updater.ts` asks `update-download.ts` for the signed notice, `update-manifest.ts` checks the signature, and the panel shows the version. Nothing else happens until the click.
2. After the click: download, `update-zip.ts` and `update-package.ts` check every file, `update-swap.ts` writes the version to a staging folder, `self-check.ts` loads it in another process, and every stored file is read back. Reading here, and not after the switch, also takes the first antivirus scan while the old daemon still works: it cut the time without a daemon from 8.6 s to 2.7 s.
3. The daemon waits for the agent (10 s of silence, up to 10 min), refuses new work, switches `extension` and then renames `current.json`. That rename is the only commit point.
4. The old daemon frees the port, starts the launcher and waits for a daemon that proves the token and says it is `settled`: 20 s for someone to take the port, 60 s once it is taken. With no answer it undoes the switch. If the new version gave up by itself, there is nothing left to undo.
5. The new daemon checks the installation before it accepts the extension (`settleInstall`), so the extension never reloads from a half-switched folder. It repairs `extension` if it does not match `current.json`. Meanwhile it answers agents with `UPDATING`.
6. The extension connects, sees other files on disk and reloads. If it does not come back in 3 minutes, the daemon returns to the previous version.

A version that fails three starts loses its turn, and a process of a new version that does not answer within a minute ends by itself. `npm run test:update` runs all of this live, with two or more real packages and a crash at each step.

## Why a local server, and not only native messaging

Native messaging delivers the token and starts the daemon. Everything else goes through the WebSocket, because Chrome ties one native process to one extension. A local server allows:

- a conversation in the panel with no agent open outside it;
- several Antigravity and Claude Code sessions on the same Chrome;
- a start from either side: the MCP server starts the daemon when an agent calls first, and the extension starts it when it finds it stopped.
