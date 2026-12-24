# Code map

What every file in the repository is for. `scripts/check-code-map.mjs` fails the tests when a file is missing here.

## Folders

```text
levitate/
├── .github/                   CI, dependency updates and issue and PR templates
├── docs/                      warnings, decisions, this map and the images of the README
├── packages/
│   ├── shared/                rules and contracts used by the other two
│   │   ├── src/
│   │   └── test/
│   ├── bridge/                local program (daemon), MCP server and command line
│   │   ├── src/
│   │   └── test/
│   └── extension/             Chrome extension
│       ├── public/            manifest
│       ├── src/
│       │   ├── background/    what runs in the background
│       │   ├── page/          what runs alongside the page
│       │   ├── shared/        settings and internal messages
│       │   └── sidepanel/     side panel
│       └── test/
└── scripts/                   build, live tests and installation
    └── release/               test package for Windows
```

## Root and documents

| File | What it does |
| :--- | :--- |
| `README.md` | What Levitate is and how to install it. |
| `README.pt-BR.md` | The same, in Portuguese. |
| `ARCHITECTURE.md` | Architecture overview. |
| `SECURITY.md` | Security model: what is blocked and what remains. |
| `LICENSE` | MIT license. |
| `AGENTS.md` | Technical rules for AI agents, and people, who edit the code. |
| `DESIGN.md` | Panel colours, their roles and the rules for effects. |
| `package.json` | The three packages and the build, check and test commands. |
| `package-lock.json` | Exact dependency versions. |
| `tsconfig.base.json` | TypeScript options shared by the packages. |
| `.gitignore` | What git does not keep. |
| `docs/WARNINGS.md` | Risks, permissions and data, in plain words. Read it before installing. |
| `docs/WARNINGS.pt-BR.md` | The same, in Portuguese. |
| `docs/AGENTS_AND_MODELS.md` | Using OpenCode, Codex and other MCP programs and models: steps, warnings and what was tested. |
| `docs/AGENTS_AND_MODELS.pt-BR.md` | The same, in Portuguese. |
| `docs/DECISIONS.md` | Technical decisions and their reasons, by number (D1, D2 and so on). The code cites them. |
| `docs/CODE_MAP.md` | This map. |
| `docs/CREDITS.md` | Credits: font, music, voice and sounds. |
| `docs/CREDITS.pt-BR.md` | The same, in Portuguese. |
| `docs/WHY.md` | Letter from the author: why Levitate exists. |
| `docs/WHY.pt-BR.md` | The same, in Portuguese. |
| `docs/images/motion-intro-*.gif` | The animated name at the top of the README, in the light and dark themes. |
| `docs/images/motion-prompt-*.gif` | Illustration of a request that names a skill, and the agent carrying it out. |
| `docs/images/motion-agents-*.gif` | Illustration of several agents using the same browser. |
| `docs/images/demo-*.gif` | The recording of the approval request, in the invented shop. |
| `docs/images/hero-*.gif` | The main recording: a long form filled in real time, then the approval request. |
| `docs/images/presence-*.gif` | What Levitate draws on the page, and the person stopping it. |
| `docs/images/personalize-*.gif` | Theme, colour and text size in the settings. |
| `docs/images/*.png` | Still pictures of the panel. |
| `CLAUDE.md` | Makes Claude Code read the rules in `AGENTS.md`. |
| `CONTRIBUTING.md` | How to set up, test and propose changes. |
| `CODE_OF_CONDUCT.md` | Code of conduct. |
| `PRIVACY.md` | What stays on the computer, what leaves it and to whom. |
| `CHANGELOG.md` | Changes in each version. |
| `.gitleaks.toml` | gitleaks exception for the public extension key. |
| `.github/workflows/ci.yml` | Tests, `npm audit` and gitleaks on every push. |
| `.github/workflows/release.yml` | Builds the zip and checksum of a tag, without publishing. |
| `.github/dependabot.yml` | Weekly updates of dependencies and actions. |
| `.github/ISSUE_TEMPLATE/bug.yml` | Issue template for bugs. |
| `.github/ISSUE_TEMPLATE/idea.yml` | Issue template for ideas. |
| `.github/ISSUE_TEMPLATE/config.yml` | Turns off blank issues. |
| `.github/PULL_REQUEST_TEMPLATE.md` | Pull request template. |

## Package shared

| File | What it does |
| :--- | :--- |
| `packages/shared/package.json` | Package name, commands and dependencies. |
| `packages/shared/tsconfig.json` | TypeScript options of the package. |
| `packages/shared/src/index.ts` | Gathers what the package exports. |
| `packages/shared/src/protocol.ts` | Message formats, versions, port and default names. |
| `packages/shared/src/release.ts` | Where a new version comes from and the public keys of who signs it. |
| `packages/shared/src/tools.ts` | The `chrome_*` tools: parameters and descriptions. |
| `packages/shared/src/agents.ts` | Which outside agents the panel recognizes, and the answer to one the person stopped. |
| `packages/shared/src/steps.ts` | Describes what the agent is doing, in parts, without the typed value. |
| `packages/shared/src/security.ts` | Rules for addresses, files, sensitive actions and the untrusted content envelope. |
| `packages/shared/src/secret-names.ts` | Single list of the field names that hold a secret. |
| `packages/shared/test/security.test.ts` | Tests the security rules and schemas. |
| `packages/shared/test/secret-names.test.ts` | Tests the list of secret names and JSON redaction. |
| `packages/shared/test/steps.test.ts` | Tests that a step carries no typed value, secret name or hostile text. |
| `packages/shared/test/zod-no-eval.test.ts` | Tests that validation does not generate code at run time. |

## Package bridge

| File | What it does |
| :--- | :--- |
| `packages/bridge/package.json` | Package name, commands and dependencies. |
| `packages/bridge/tsconfig.json` | TypeScript options of the package. |
| `packages/bridge/src/cli.ts` | Launcher, at the fixed path the agents and Chrome know: loads the current version. |
| `packages/bridge/src/main.ts` | The terminal commands. |
| `packages/bridge/src/install-versions.ts` | Where each installed version lives and which one is current. |
| `packages/bridge/src/self-check.ts` | Loads the new version in a separate process before it becomes current. |
| `packages/bridge/src/updater.ts` | Update button: the order of the steps, going back, and when to look for a new version. |
| `packages/bridge/src/update-manifest.ts` | The owner's signature and the format of what is signed. |
| `packages/bridge/src/update-download.ts` | Downloads only from GitHub, with size, time and redirect limits. |
| `packages/bridge/src/update-transport.ts` | The only way out to the network for updates. |
| `packages/bridge/src/update-zip.ts` | Zip reader that refuses anything but plain files with simple names. |
| `packages/bridge/src/update-package.ts` | What a version package may and must contain. |
| `packages/bridge/src/update-swap.ts` | The version swap on disk and the repair after a crash. |
| `packages/bridge/src/update-error.ts` | Known reasons for an update to fail. |
| `packages/bridge/src/daemon.ts` | Local program that connects the extension to the agents. |
| `packages/bridge/src/ws-messages.ts` | Checks the format of every message that comes from the extension. |
| `packages/bridge/src/auth-proof.ts` | Creates and signs the proofs of knowing the token. |
| `packages/bridge/src/daemon-client.ts` | Checks the daemon and sends it signed requests. |
| `packages/bridge/src/mcp-server.ts` | MCP server that offers the tools to the agent. |
| `packages/bridge/src/agent-sessions.ts` | Sessions of outside agents: who is using it, when it ends and which ones the person stopped. |
| `packages/bridge/src/agy-runner.ts` | Runs the panel agent and defines its permissions. |
| `packages/bridge/src/chat-turns.ts` | Keeps in memory what each panel turn produced and sends what the extension missed. |
| `packages/bridge/src/models.ts` | Reads the agent model list and keeps the last good one. |
| `packages/bridge/src/config.ts` | Settings, token and user folder. |
| `packages/bridge/src/audit.ts` | Action log, with masking and rotation. |
| `packages/bridge/src/telemetry-report.ts` | Performance report from the local log. |
| `packages/bridge/src/chrome-launcher.ts` | Finds and opens Chrome. |
| `packages/bridge/src/claude-setup.ts` | Registers the MCP server in Claude Code. |
| `packages/bridge/src/install-context.ts` | Install context: folders, port, external programs and command line options. |
| `packages/bridge/src/install-files.ts` | Side-effect-free reads and atomic writes of the files touched by the install. |
| `packages/bridge/src/install-mcp.ts` | Registers the MCP server in Claude Code and Antigravity. |
| `packages/bridge/src/install-cli-agents.ts` | Registers, checks and removes it in OpenCode and Codex, with their own `mcp` commands. |
| `packages/bridge/src/jsonc.ts` | Takes out or adds one property of a JSON file with comments, leaving the rest as it is. |
| `packages/bridge/src/mcp-config.ts` | `mcp-config` command: the block to paste into another MCP program. |
| `packages/bridge/src/install-daemon.ts` | Checks who uses the port; starts and stops the daemon only with proof that it is ours. |
| `packages/bridge/src/install-receipt.ts` | Records what `setup` changed, so `uninstall` can undo it. |
| `packages/bridge/src/pairing.ts` | Extension ID from the manifest `key`, and the list of accepted IDs. |
| `packages/bridge/src/native-host.ts` | Program started by Chrome: checks the origin, hands over token and port and starts a stopped daemon. |
| `packages/bridge/src/native-host-install.ts` | Launcher, manifest and registration of that program in Chrome. |
| `packages/bridge/src/autostart.ts` | Daemon autostart at login. |
| `packages/bridge/src/setup.ts` | `setup` command: installs and can be run again. |
| `packages/bridge/src/doctor.ts` | `doctor` command: read-only diagnosis. |
| `packages/bridge/src/uninstall.ts` | `uninstall` command: undoes what `setup` did. |
| `packages/bridge/test/daemon-and-mcp.test.ts` | Tests the daemon, the MCP server and related functions. |
| `packages/bridge/test/server-security.test.ts` | Tests the daemon protections. |
| `packages/bridge/test/auth.test.ts` | Tests hostile messages and authentication on both sides. |
| `packages/bridge/test/http-client.test.ts` | Tests signed requests and a port taken by another program. |
| `packages/bridge/test/outside-agents.test.ts` | Outside agent: false name, end of session, Stop and who may order a stop. |
| `packages/bridge/test/chat-turns.test.ts` | Extension that drops and returns mid-turn, agent steps and the conversation tab. |
| `packages/bridge/test/install.test.ts` | Tests the install in a temporary profile. |
| `packages/bridge/test/install-agents.test.ts` | Tests OpenCode and Codex in a temporary profile, the file edits, `mcp-config` and the program names. |
| `packages/bridge/test/tool-schemas.test.ts` | Keeps the tool schemas acceptable to APIs in the OpenAI format. |
| `packages/bridge/test/native-host.test.ts` | Origin, format and size accepted by the program started by Chrome, and the ID list. |
| `packages/bridge/test/helpers.ts` | Fake daemon and extension used by the tests. |
| `packages/bridge/test/update-helpers.ts` | Fake installation, package and release server. |
| `packages/bridge/test/update-package.test.ts` | Signature, address, size, time and hostile zip. |
| `packages/bridge/test/update-swap.test.ts` | Crash at every step of the swap, repair, and going back to the previous version. |
| `packages/bridge/test/update-server.test.ts` | Who may ask for the update and what waits while it happens. |
| `packages/bridge/test/panel-permissions.test.ts` | Tests the panel agent permissions. |
| `packages/bridge/test/audit.test.ts` | Tests log masking and rotation. |
| `packages/bridge/test/pilot-waves.test.ts` | Integration tests of features delivered in stages. |
| `packages/bridge/test/models.test.ts` | Tests reading the model list and the saved list. |
| `packages/bridge/test/agy-models.txt` | Real `agy models` output, used by the tests. |

## Package extension

| File | What it does |
| :--- | :--- |
| `packages/extension/package.json` | Package name, commands and dependencies. |
| `packages/extension/tsconfig.json` | TypeScript options of the package. |
| `packages/extension/tsconfig.test.json` | TypeScript options for the tests. |
| `packages/extension/vite.config.ts` | Builds the extension. |
| `packages/extension/vite.guard.config.ts` | Builds the page guard as a single file. |
| `packages/extension/public/manifest.json` | Extension identity and permissions. |
| `packages/extension/public/fonts/*.woff2` | The panel font, Schibsted Grotesk, packed with the extension. |
| `packages/extension/public/fonts/OFL.txt` | License of the font. |
| `packages/extension/public/theme-boot.js` | Picks the theme before the first paint. |
| `packages/extension/sidepanel.html` | Side panel structure. |
| `packages/extension/src/sidepanel/main.ts` | Wires the panel screens together: chat, header, message box and draft. |
| `packages/extension/src/sidepanel/about.ts` | The About screen. |
| `packages/extension/src/sidepanel/update.ts` | New version notice and the update box in "About". |
| `packages/extension/src/sidepanel/activity.ts` | The "What the agent did" log. |
| `packages/extension/src/sidepanel/agents.css` | Look of the outside agent notice, list row and screen. |
| `packages/extension/src/sidepanel/agents.ts` | Outside agent in the panel: notice, row in the conversation list, session screen and Stop. |
| `packages/extension/src/sidepanel/approval.ts` | Approval card in plain words. |
| `packages/extension/src/sidepanel/dom.ts` | Shared page pieces and texts in the HTML. |
| `packages/extension/src/sidepanel/handoff.ts` | The "Open in Antigravity" card. |
| `packages/extension/src/sidepanel/overlays.ts` | Drawers and menu: focus, arrows and Esc. |
| `packages/extension/src/sidepanel/screens.css` | Look of settings, first run, approval and log. |
| `packages/extension/src/sidepanel/settings.ts` | Settings in three parts. |
| `packages/extension/src/sidepanel/setup.ts` | First run, dropped connection and examples. |
| `packages/extension/src/sidepanel/chat.ts` | Conversation this panel shows, updated by the service worker. |
| `packages/extension/src/sidepanel/conversation-view.ts` | Draws messages and status; redoes only what changed. |
| `packages/extension/src/sidepanel/tabs-and-history.ts` | "Tabs in use" strip and list of conversations. |
| `packages/extension/src/sidepanel/conversation.css` | Appearance of the conversation, the tab strip and the history. |
| `packages/extension/src/sidepanel/markdown.ts` | Formats answers without inserting raw HTML. |
| `packages/extension/src/sidepanel/model-catalog.ts` | Reads family and effort from each model id. |
| `packages/extension/src/sidepanel/model-picker.ts` | Model selection menu. |
| `packages/extension/src/sidepanel/model-picker.css` | Model menu appearance. |
| `packages/extension/src/sidepanel/styles.css` | Panel appearance. |
| `packages/extension/src/sidepanel/tokens.css` | Light and dark theme colours; the only place with colour values. |
| `packages/extension/src/shared/storage.ts` | Keeps settings and history in Chrome. |
| `packages/extension/src/shared/conversation.ts` | Format of a conversation and of its changes; reads steps from old versions. |
| `packages/extension/src/shared/texts.ts` | Portuguese and English texts of the panel and of the notice on the page. |
| `packages/extension/src/shared/ui-messages.ts` | Messages between the panel and the background. |
| `packages/extension/src/shared/connection-settings.ts` | Decides when a reconnection is needed. |
| `packages/extension/src/shared/backup.ts` | Exports and imports conversations and settings, without token or port. |
| `packages/extension/src/shared/handoff-text.ts` | Text to continue the chat in another app, with the tab origin only. |
| `packages/extension/src/shared/link-status.ts` | State of the server, the extension and the agent, for the panel. |
| `packages/extension/src/shared/links.ts` | The repository address, in one place. |
| `packages/extension/src/background/index.ts` | Entry point: wires the parts, the icon and stop-everything. |
| `packages/extension/src/background/ws-client.ts` | Connection to the daemon. |
| `packages/extension/src/background/native-pairing.ts` | Fetches token and port through Native Messaging, with growing intervals. |
| `packages/extension/src/background/version-sync.ts` | Tells whether the extension or the server is on another version, and reloads without losing drafts. |
| `packages/extension/src/background/executor.ts` | Runs each requested tool. |
| `packages/extension/src/background/agents.ts` | What each outside agent is doing, in memory only. |
| `packages/extension/src/background/live-step.ts` | Reports the progress of an action while it happens. |
| `packages/extension/src/background/chats.ts` | Keeps the panel conversations, even while the panel is closed. |
| `packages/extension/src/background/tab-group.ts` | Manages the tab group and blocks what is outside it. |
| `packages/extension/src/background/tab-wake.ts` | Keeps a page working in the background without showing its tab. |
| `packages/extension/src/background/group-members.ts` | In-memory list of the tabs in the group. |
| `packages/extension/src/background/blocked-domain.ts` | Checks blocked domains. |
| `packages/extension/src/background/safety.ts` | Asks for and waits for the person's approval. |
| `packages/extension/src/background/approval-policy.ts` | Says when each safety mode asks. |
| `packages/extension/src/background/approval-view.ts` | Turns an approval request into data for the panel to word. |
| `packages/extension/src/background/action-guard.ts` | Rechecks the target at the moment of the action. |
| `packages/extension/src/background/page-guard.ts` | Loads the guard into the page and calls it. |
| `packages/extension/src/background/egress.ts` | Single exit for answers, with an envelope around page text. |
| `packages/extension/src/background/dom-actions.ts` | Reads and acts on the page; draws the visual notice and cursor. |
| `packages/extension/src/background/ax-options.ts` | Picks the option of a list that only the accessibility tree shows. |
| `packages/extension/src/background/debugger.ts` | Uses Chrome debugging: clicks, keys, screenshots, files, network. |
| `packages/extension/src/background/visible-capture.ts` | Fallback screenshot, only of the right tab. |
| `packages/extension/src/background/network-tracker.ts` | Follows network requests of tabs in the group. |
| `packages/extension/src/background/opened-tabs.ts` | Returns the person to their tab when the agent's page opens another one. |
| `packages/extension/src/background/download-tracker.ts` | Follows downloads. |
| `packages/extension/src/background/download-attribution.ts` | Decides whether a download belongs to a tab in the group. |
| `packages/extension/src/page/guard.ts` | Page guard: masks secrets, judges the target and gives the click. |
| `packages/extension/src/page/date-field.ts` | Reads and writes dates: field format, next calendar click, and the final check. |
| `packages/extension/src/page/secret-fields.ts` | Recognizes password, card, code and token fields. |
| `packages/extension/src/page/target.ts` | Approval rule applied to the target element. |
| `packages/extension/test/date-field.test.ts` | Tests date formats and swapped day and month. |
| `packages/extension/test/ax-options.test.ts` | Tests the choice among similar or identical options. |
| `packages/extension/test/approval-policy.test.ts` | Tests the approval modes. |
| `packages/extension/test/approval-view.test.ts` | Tests what an approval request shows. |
| `packages/extension/test/backup.test.ts` | The token does not leave in the export, and the import does not loosen protection. |
| `packages/extension/test/chats.test.ts` | Conversations at the same time, service worker restart and steps from old versions. |
| `packages/extension/test/connection-settings.test.ts` | Tests when to reconnect. |
| `packages/extension/test/handoff-text.test.ts` | Tests that the copied text carries the tab origin only. |
| `packages/extension/test/opened-tabs.test.ts` | Tabs opened by the page while the agent works. |
| `packages/extension/test/native-pairing.test.ts` | Token fetch through Chrome, intervals, invalid answer and link state. |
| `packages/extension/test/egress.test.ts` | Tests the answer envelope. |
| `packages/extension/test/agents.test.ts` | Steps, limits and stops of outside agents in the service worker. |
| `packages/extension/test/live-step.test.ts` | Progress of an action and status phrases in both languages. |
| `packages/extension/test/group-trackers.test.ts` | Tests network and downloads restricted to the group. |
| `packages/extension/test/safety-gate.test.ts` | Tests that a request with no answer counts as a no. |
| `packages/extension/test/secret-fields.test.ts` | Tests secret field recognition. |
| `packages/extension/test/source-rules.test.ts` | Tests that the code uses no `eval` or raw HTML, and who may click. |
| `packages/extension/test/tab-group.test.ts` | Tests blocked domains in tab operations. |
| `packages/extension/test/debugger-detach.test.ts` | After a stop, the next action on the same tab works. |
| `packages/extension/test/tab-wake.test.ts` | When a background tab is woken and when it sleeps. |
| `packages/extension/test/texts.test.ts` | Fails on text outside `texts.ts`, languages with different keys and text below 11 px. |
| `packages/extension/test/target.test.ts` | Tests the decision about the target. |
| `packages/extension/test/theme.test.ts` | Tests contrast, hard-coded colours, missing variables, effects and theme choice. |
| `packages/extension/test/model-catalog.test.ts` | Tests families, effort levels and a model that left the list. |
| `packages/extension/test/turbo-persist.test.ts` | Tests how long Turbo lasts. |
| `packages/extension/test/version-sync.test.ts` | Tests which side fell behind, the one-time reload and what is carried through it. |
| `packages/extension/test/visible-capture.test.ts` | Tests the fallback screenshot. |
| `packages/extension/test/ws-client.test.ts` | Tests the connection against a program that took the port and against the daemon. |

## Scripts

| File | What it does |
| :--- | :--- |
| `scripts/check-code-map.mjs` | Checks this map against the repository files. |
| `scripts/check-docs.mjs` | Checks links, images and file names in the public documents, and that each translation follows the original. |
| `scripts/check-docs.test.mjs` | Plants one defect of each kind and checks that it is reported. |
| `scripts/readme-images.mjs` | Records the images of the README in the lab, with an invented shop. |
| `scripts/demo-form.mjs` | The long invented form of the main recording. |
| `scripts/readme/common.mjs` | Options and small helpers of the recordings. |
| `scripts/readme/shop.mjs` | The invented shop, served locally. |
| `scripts/readme/scene.mjs` | The scripted agent, and the lab with one tab and the side panel beside it. |
| `scripts/readme/story.mjs` | The short story told in the shop. |
| `scripts/readme/demo.mjs` | The animation of the approval request. |
| `scripts/readme/montage.mjs` | Records each side with the time of each frame and puts them together in a drawn window. |
| `scripts/readme/hero.mjs` | The main recording, with its score. |
| `scripts/readme/clips.mjs` | The short clips of the page and of the settings. |
| `scripts/readme/stills.mjs` | The still pictures of the panel. |
| `scripts/readme/review.mjs` | Every screen, theme and size, to look at. |
| `scripts/generate-icons.mjs` | Generates the extension icons. |
| `scripts/lab.mjs` | Starts a test environment isolated from the installation in use. |
| `scripts/pilot-e2e.mjs` | End-to-end live test. |
| `scripts/agents-e2e.mjs` | Live test with the real OpenCode and Codex, and a fake model (`npm run test:agents`). |
| `scripts/security-e2e.mjs` | Live test with a hostile page. |
| `scripts/focus-e2e.mjs` | Live test that the agent never switches the tab or window the person is using; also measures background timings. |
| `scripts/performance-e2e.mjs` | Live performance test (`npm run test:performance`): how long the agent waits for nothing, how many calls it spends, and how often it hits the right target. |
| `scripts/pairing-e2e.mjs` | Pairing through Chrome, live in the lab (`npm run test:pairing`, Windows only). |
| `scripts/update-e2e.mjs` | Update button, live: installs, switches, goes back and survives a crash at every step (`npm run test:update`, Windows only). |
| `scripts/update-versions.mjs` | The real versions and the fake GitHub used by the test above. |
| `scripts/panel-e2e.mjs` | Side panel conversation and status, live, with a fake agent (`npm run test:panel`); also measures the panel with 200 messages. |
| `scripts/copy-tree.mjs` | Copies a folder, for the lab and the packaging. |
| `scripts/fake-agent.mjs` | Fake agent that the lab uses in place of `agy`. |
| `scripts/stress-hydrogen-low.mjs` | Load test with a sample portal. |
| `scripts/setup.ps1` | Installs from source, on Windows. |
| `scripts/start-daemon.ps1` | Starts the daemon (PowerShell). |
| `scripts/start-daemon.bat` | Starts the daemon (double click). |
| `scripts/release/build-test-package.mjs` | Builds the test package. |
| `scripts/release/zip.mjs` | Writes the package zip, always with the same bytes. |
| `scripts/release/SIGNING.md` | The owner's steps to sign a version, and what to do if the key is lost or leaked. |
| `scripts/release/generate-key.mjs` | Creates the owner's key pair, outside the repository. |
| `scripts/release/sign-package.mjs` | Signs a version zip after checking it the way the installation does. |
| `scripts/release/key.mjs` | Where the owner's key may be and how the passphrase is read. |
| `scripts/release/signature.test.mjs` | Tests the key scripts with keys created and deleted there. |
| `scripts/release/install.ps1` | Installer of the test package. |
| `scripts/release/uninstall.ps1` | Uninstaller of the test package. |
| `scripts/release/README.txt` | Instructions shipped inside the Windows package. |
| `scripts/release/extension-key.json` | Public key that fixes the extension identifier, the same as in the manifest. |
| `scripts/release/leak-gate.mjs` | Guard against leaking secrets and personal data, on the folder and the zip. |
| `scripts/release/leak-gate.test.mjs` | Plants one leak of each kind and checks that the guard rejects it. |
| `scripts/release/leak-gate-author.json` | The author's name and the only files where the guard accepts it. |
| `scripts/release/leak-gate-exceptions.json` | Test values the guard accepts, per file. |

## The path of an action

1. **Agent request.** The agent picks a `chrome_*` tool. Parameters are in `packages/shared/src/tools.ts`. In the panel, the message leaves `packages/extension/src/sidepanel/main.ts`, `packages/extension/src/background/index.ts` picks the conversation's tab and the daemon runs the agent with `packages/bridge/src/agy-runner.ts`.
2. **MCP server.** `packages/bridge/src/mcp-server.ts` receives the request and starts the daemon if needed.
3. **Daemon.** `packages/bridge/src/daemon.ts` checks token and origin, validates files with `packages/shared/src/security.ts` and forwards to the extension.
4. **Extension.** `packages/extension/src/background/ws-client.ts` receives, `packages/extension/src/background/index.ts` routes and `packages/extension/src/background/executor.ts` runs it.
5. **Safety gate.** `packages/extension/src/background/tab-group.ts` checks the tab. `packages/extension/src/background/safety.ts` and `packages/extension/src/background/approval-policy.ts` decide whether to ask.
6. **Page.** `packages/extension/src/background/dom-actions.ts` and `packages/extension/src/background/debugger.ts` act. `packages/extension/src/page/guard.ts` rechecks the target right then and gives the click.
7. **Answer with envelope.** `packages/extension/src/background/egress.ts` marks page text as untrusted. The daemon logs it with `packages/bridge/src/audit.ts` and the MCP server hands it to the agent.

**The way back to the panel.** The agent's text and steps leave `packages/bridge/src/agy-runner.ts`, are numbered and kept by `packages/bridge/src/chat-turns.ts` and reach `packages/extension/src/background/chats.ts`, the owner of the conversation. The current step inside a batch comes from `packages/extension/src/background/live-step.ts`, because only the code that runs it knows where it is. The panel (`packages/extension/src/sidepanel/chat.ts`) receives only what changed, and `packages/extension/src/shared/texts.ts` turns the step into a sentence.

## Where the safety checks live

| Where | What it blocks |
| :--- | :--- |
| [`packages/bridge/src/daemon.ts`](../packages/bridge/src/daemon.ts) | Connections from outside the computer, wrong `Host` and `Origin` headers, wrong token, dangerous file paths. |
| [`packages/bridge/src/native-host.ts`](../packages/bridge/src/native-host.ts) | Handing the token to an extension that is not on the list, a request that is too large or malformed. |
| [`packages/shared/src/security.ts`](../packages/shared/src/security.ts) | Blocked addresses, sensitive files, high-impact actions, fake envelope closing. |
| [`packages/extension/src/background/tab-group.ts`](../packages/extension/src/background/tab-group.ts) | Tabs outside the group and blocked domains. |
| [`packages/extension/src/background/approval-policy.ts`](../packages/extension/src/background/approval-policy.ts) | Actions the current mode requires confirming. |
| [`packages/extension/src/background/safety.ts`](../packages/extension/src/background/safety.ts) | An action without the person's approval: asks, waits and denies if there is no answer. |
| [`packages/extension/src/background/action-guard.ts`](../packages/extension/src/background/action-guard.ts) | A target that changed or became sensitive. |
| [`packages/extension/src/page/guard.ts`](../packages/extension/src/page/guard.ts) | Reading the value of secret fields and triggering an unapproved target. |
| [`packages/extension/src/background/visible-capture.ts`](../packages/extension/src/background/visible-capture.ts) | A picture of a tab other than the requested one. |
| [`packages/extension/src/background/egress.ts`](../packages/extension/src/background/egress.ts) | Page text without the untrusted mark. |
| [`packages/bridge/src/agy-runner.ts`](../packages/bridge/src/agy-runner.ts) | Commands and files outside the work folder. |
| [`packages/bridge/src/audit.ts`](../packages/bridge/src/audit.ts) | Recognized secrets in the log. |

## Where to start reading

1. `README.md` and `SECURITY.md`.
2. `packages/shared/src/tools.ts`, to know what the agent can ask for.
3. `packages/shared/src/security.ts`, for the rules.
4. `packages/bridge/src/daemon.ts`.
5. `packages/extension/src/background/executor.ts`. Leave `packages/extension/src/background/dom-actions.ts` for last: it is the largest.
