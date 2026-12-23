# Rules for editing Levitate

For any coding agent (Claude Code, Antigravity or another) and for people. How to contribute is in `CONTRIBUTING.md`, the security model in `SECURITY.md`, the parts and how they connect in `ARCHITECTURE.md`, and what each file does in `docs/CODE_MAP.md`. Read `docs/DECISIONS.md` before changing a behaviour: comments in the code cite those decisions by number (D30, D64).

## Overview

- An **npm monorepo** with three workspaces: `@agy-chrome/shared`, `@agy-chrome/bridge` and `@agy-chrome/extension`.
- **18 `chrome_*` tools** (reading, batches of actions, screenshots, uploads, network JSON), defined in `packages/shared/src/tools.ts`.
- The side panel talks to the `agy` installed on the person's computer. The MCP server serves Antigravity and Claude Code. Levitate uses no API key.

## Packages, and what must change together

| Package | Responsible for | After editing |
| :--- | :--- | :--- |
| `packages/shared` | Message contracts (`protocol.ts`), tool schemas and descriptions (`tools.ts`), security rules (`security.ts`, `secret-names.ts`), steps shown in the panel (`steps.ts`) | Rebuild everything |
| `packages/bridge` | HTTP and WebSocket daemon (`daemon.ts`), MCP server (`mcp-server.ts`), `agy` runner (`agy-runner.ts`), log (`audit.ts`), installation (`setup.ts`, `doctor.ts`, `uninstall.ts`) and update (`updater.ts`, `update-*.ts`) | Rebuild, then restart the `cli.js daemon` process |
| `packages/extension` | Service worker (`background/`), page guard (`page/`), side panel (`sidepanel/`) | Rebuild, then Reload in `chrome://extensions` |
| `scripts/` | Live tests, lab, icons, packaging | Keep it portable and working from PowerShell |

**A new `chrome_*` tool, or a changed parameter,** touches all of these:

1. `packages/shared/src/tools.ts`: `BrowserToolNames`, `TOOL_INPUT_SHAPES`, `TOOL_SCHEMAS`, `TOOL_DESCRIPTIONS` and `MUTATING_TOOLS`.
2. `packages/extension/src/background/executor.ts` (execution and `SafetyGate`), and `dom-actions.ts` or `debugger.ts`.
3. `packages/bridge/src/agy-runner.ts`: `MCP_TOOL_CHEATSHEET`.
4. `packages/shared/src/steps.ts` (`describeToolCall`, the step without the typed value) and `packages/extension/src/shared/texts.ts` (the sentence, in English **and** Portuguese).
5. `packages/bridge/test/daemon-and-mcp.test.ts` and `packages/shared/test/security.test.ts`.

## Technical rules and known traps

- **Windows PowerShell:** use `npm.cmd` and `npx.cmd`. `npm.ps1` may be blocked by the execution policy.
- **`chrome.scripting.executeScript({ func })`:** the function has to be **self-contained**, with every helper declared inside it. A reference to something outside fails in Chrome with `ReferenceError`.
- **No generated code:** no `eval`, `new Function`, unsanitized `innerHTML` or arbitrary `Runtime.evaluate`. Build DOM nodes as `markdown.ts` does. The page is reached only through declarative DOM functions, with fixed signatures when they run in `world: 'MAIN'`, and through the debugger functions in `debugger.ts`.
- **Tab group:** every operation on a tab goes through `assertTabInManagedGroup(tabId)` first. Never read, list or touch tabs outside the group.
- **The person's focus:** no tool activates a tab or raises a window. Only `showTab` (`tab-group.ts`) does, under the conditions of D43, and a test counts the places. A page in use goes through `useTab` (`executor.ts`), which keeps it awake. Anything that waits for a frame, an animation or a timer must work in a background tab: check with `npm run test:focus`.
- **Approval and log:** a tool that changes something belongs in `MUTATING_TOOLS` and passes through `SafetyGate` and `classifyActionSensitivity`. `audit.ts` must keep redacting secret keys at any depth. Text from a page always leaves inside `wrapUntrustedWebContent(...)`.
- **Panel agent:** keep commands and file writing blocked in the settings that `agy-runner.ts` creates.
- **Panel texts and colours:** every sentence goes in `texts.ts`, in both languages. Every colour goes in `tokens.css`. Tests fail otherwise; `DESIGN.md` explains the roles.
- **Versions:** keep the number equal in the four `package.json` files, `packages/shared/src/protocol.ts` and `packages/extension/public/manifest.json`.
- **Git:** an AI agent does not commit unless the person asks. Never commit personal paths, pairing tokens (`~/.agy-chrome-bridge/config.json`) or logs (`audit.jsonl`).

## Before opening a pull request

```bash
npm run check
```

It builds, checks types and tests the three packages, and checks the documents. In PowerShell, use `npm.cmd`. If you changed what happens in the browser, run the live test for that area too (see `CONTRIBUTING.md`).
