# Security model

This is the technical document. For the same risks in plain words, read [Warnings and precautions](docs/WARNINGS.md). To report a problem, go to [Reporting a vulnerability](#reporting-a-vulnerability).

It applies to **Levitate v0.9** (`agy-chrome-bridge`), which exposes **18 `chrome_*` tools**. **There has been no independent security review.** The checks so far were made by the project itself, with AI. Help from people who work in security is welcome, through the [private report of GitHub](#reporting-a-vulnerability).

Levitate lets an AI agent read and operate tabs of your real, signed-in Chrome. No setting makes that free of risk. This document says what the code enforces, against whom, and what is left over. Read [Residual risks](#residual-risks) before using it on accounts that matter.

## Components

| Component | Runs as | Talks to |
| :--- | :--- | :--- |
| Daemon (`packages/bridge`) | Your user, on `127.0.0.1` only | Extension (WebSocket), MCP server and CLI (HTTP) |
| MCP server (`packages/bridge`) | Child process of your coding agent (stdio) | Daemon, with requests signed by the pairing token |
| Extension (`packages/extension`) | Chrome, Manifest V3 | Daemon; native messaging host; the tabs of the managed group |
| Native messaging host (`packages/bridge`, command `native-host`) | Child process of Chrome, as your user, for one request | Extension (stdio); daemon, only to check the port and start it |
| Side panel agent (`agy` CLI) | Child process of the daemon | Your Antigravity account; Levitate through MCP |

## Threat model

| Adversary | What it can try | What stops it | What does not |
| :--- | :--- | :--- | :--- |
| **Hostile web page** | Call the daemon with `fetch` or WebSocket, DNS rebinding, write text that instructs the agent | `Origin` and `Host` checks, pairing token, no CORS headers; the side panel agent is denied files outside its workspace | Prompt injection is reduced, not solved |
| **Local process of another user** | Connect to the loopback port | 256-bit token kept in your user folder and never sent over the network (see [Pairing](#pairing)); malformed messages do not stop the daemon; `/health` returns no personal data; no module is loaded from folders above the installation, such as `C:\node_modules` | It can see that Levitate is running and its versions, and can occupy the port, which stops Levitate from working |
| **Malicious extension** | Connect to `/ws` | Token; list of accepted extension IDs, checked by the daemon, by Chrome and by the native messaging host | An extension with broad permissions already controls your browser without Levitate |
| **Deceived agent** | Upload a secret, read local files, write rules for the next session | Upload path rules, workspace-only permissions, audit log | It can still act on the pages you gave it |
| **Someone who takes over the GitHub account of the project** | Publish a fake version, swap the zip or the notes | Every version is signed with a key that was never on GitHub or in CI (see [Updates](#updates)) | They can delete releases or hide a new version |
| **Process running as you** | Read the token file | Nothing. It is out of scope: it already has your files and your browser profile | |

## What the daemon enforces

### Network surface

- Binds to `127.0.0.1` and rejects any non-loopback peer. The `host` value in the config file is ignored.
- **`Host` header:** every HTTP request and every WebSocket upgrade must carry `127.0.0.1`, `localhost` or `[::1]` with the exact port. Anything else gets an empty `403`. This is the defense against DNS rebinding.
- **`Origin` header:** any HTTP request that carries one is refused. A WebSocket upgrade must carry `chrome-extension://<32-letter id>`, and must be in `allowedExtensionId` when it is set. The value is a list; a single ID, as older versions wrote it, is still read. A value without any valid ID refuses every extension.
- No `Access-Control-Allow-*` header is ever sent.
- **`GET /health`** needs no token and returns only `ok`, `bridgeVersion`, `extensionVersion`, `protocolVersion` and `extensionConnected`. Tab titles, URLs and group state are only in `GET /rpc/status`, which needs authentication.
- **`GET /auth/challenge`** needs no authentication and returns only a random value and the proof that the daemon knows the token.
- **`POST /rpc/shutdown`** stops the daemon, for `setup` and `uninstall`. It accepts only a signed request, not `Bearer`. Before ending a process by its PID (a daemon without this route), the CLI requires its command line to be this installation's CLI followed by `daemon`. A program that only occupies the port is left running.
- **WebSocket messages** are checked against a schema before and after authentication; anything malformed is refused or ignored. Before authentication there are at most 512 connections (the oldest gives way), 3 seconds to finish and 8 KB per connection. With 8 connections, a local program that opened about 2,800 per second kept the extension out in 40 of 40 attempts; with 512 it got in in 37 of 40.
- **Other programs are started by full path:** Windows tools from the system folder, and `agy` only from absolute entries of `PATH`. The current folder, which may be a project you downloaded, is never searched.

### Pairing

- The token is 32 random bytes, stored in `config.json` in the Levitate folder of your user. It is used as a key and never travels over the network.
- **How the extension gets it:** by [Chrome native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging). `setup` registers a small program, `com.levitate.bridge`, for your user only. Chrome starts it, connects to it through a private pipe, and only does so for the extension IDs listed in its manifest. The program checks the origin given by Chrome against `allowedExtensionId` again, accepts one request of at most 1 KB with one exact format, and answers with the token, the port and whether the daemon is running. If nothing answers on the port, it starts the daemon. If you press "Restart the program" in the panel, it also stops the daemon on the port, but only when that daemon proves it knows the token, runs another version and is idle. It does nothing else: it does not write the configuration or run commands.
- The extension asks for it when it has no token, when the daemon does not answer and when the proof of identity fails. It asks once per reason and then waits longer each time (30 seconds to 30 minutes). A token received any other way than native messaging or the Settings field is ignored. Without a token the extension does not even open the port.
- Without native messaging (`setup --no-native-host`), paste the token in Settings, Advanced.
- **WebSocket:** both sides prove that they know the token with HMAC-SHA256 over two random values, the extension ID, the port and a label for each direction. The extension checks the proof of the daemon first. Until then it sends only its version and a random value, and ignores any command. Each proof is valid for one connection.
- **HTTP (MCP server and CLI):** each call asks the daemon for its proof and, on the same TCP connection, sends a request signed over the method, path, body and a single-use random value. A program without the token receives neither the token nor the content of the request.
- The daemon still accepts `Authorization: Bearer` for local scripts. A script that uses it sends the token to whatever answers on the port.
- **Mixed versions** are refused with a message to update the local server and reload the extension. There is no fallback to sending the token.
- `rotate-token` saves the new token and stops the daemon that uses the old one. The extension gets the new token from Chrome. Restart the agents, which keep the old one in memory. Without native messaging, paste the new token in Settings.
- After a refusal the extension tries again by itself, first after 10 seconds and then up to a minute apart, so that it recovers when the cause is gone. Each attempt sends only its version and a random value.
- `autoPair`, from earlier builds, handed the token to any local program that claimed to be the extension. It was removed. A configuration that still has it is read, and the option does nothing.
- A `config.json` that is cut or damaged is moved to `unreadable-config` and made again with what is still whole in it. A lost list of extensions becomes this extension only. The kept file may contain the key; the panel agent cannot read it, `doctor` reports it and `uninstall --purge` deletes it.

### Uploads (`chrome_upload_file`)

- The path is checked as text, resolved with `realpath`, and checked again. The **resolved** path is what goes to Chrome, so a symlink or junction does not hide the real target.
- Refused: network (UNC) paths, device paths (`\\?\`, `\\.\`, `NUL`), alternate data streams, folders, anything that is not a regular file, and files over 100 MB.
- On Windows, a path of 260 characters or more is refused with the reason: Chrome says it took such a file, but the site receives nothing. A file that reaches the page with 0 bytes is reported as a failure.
- Refused as sensitive: folders of SSH, GPG, cloud, container and GitHub CLI credentials; `.gemini`, `.claude` and `.agy-chrome-bridge`; profiles of Chrome, Edge, Brave, Firefox and similar browsers; password manager data; Windows `Credentials`, `Vault` and `Protect`; and names or extensions such as `.env`, `*.pem`, `*.key`, `*.kdbx`, `id_rsa` and `credentials.json`.

### Screenshots saved to disk (`savePath`)

Only `.jpg`, `.jpeg` and `.png` are accepted. Network and device paths, system folders and the main credential folders are refused. Any other folder you can write to is accepted, and the check does not resolve links.

### Side panel agent

The daemon starts `agy` with a settings file created for that conversation, `--disable-slash-commands`, and `--sandbox` unless `useSandbox` is `false`.

- **Reading:** only inside the workspace folder. Every file, folder and drive found around it when the conversation starts is denied, even if your global Antigravity permissions allow reading any file. There is no option to widen this.
- **Writing:** allowed in `draft-skills` and `notes` inside the workspace. Everything else that already exists in the workspace is denied, and so are `AGENTS.md`, `GEMINI.md`, `.agents`, `.gemini` and `.git` even if they do not exist yet, because `agy` could load them by itself in a later session. A new name directly in the workspace has no rule of its own: it is written only if your global Antigravity permissions allow it.
- **Commands, URL reading and other browser MCP servers:** denied (`command(*)`, `read_url(*)`, `execute_url(*)` and the `chrome_devtools` server). Levitate's own MCP server is not affected.
- **Web search of `agy` (`search_web`):** cannot be denied. See [Residual risks](#residual-risks).
- If the daemon cannot list the folders around the workspace, all reading and writing is denied. If it cannot write the settings file, the conversation does not start.

Why there is no "allow local files" option: measured on `agy` 1.6.1, a deny rule matches an exact file or folder and what is below it, and beats any allow rule, even `read_file(*)`, including through `..` and junctions. This holds for whole drives and for names with parentheses. Rules by name or wildcard (`*.env`, `**/name`) are silently ignored. It would be impossible to open the disk and still protect every `.env`.

These limits apply to the side panel only. An agent that uses Levitate through MCP (Antigravity, Claude Code, OpenCode, Codex or another) runs with the file permissions you gave to that agent.

### Open in Antigravity

This feature reads the token of another application and calls an undocumented internal API. It is off unless you write `"experimentalHandoff": true` in `config.json`. When off, the daemon does not look for the other application and returns the conversation as text to copy.

### Updates

The update button exists only in the packaged version, and only if `REPOSITORY_URL` and `UPDATE_PUBLIC_KEYS` are filled in `packages/shared/src/release.ts`. They are constants: no environment variable, option or file changes the address or the key of an installation.

- **Nothing is installed without a click in the panel.** Only the authenticated extension can ask, over the WebSocket, and the message carries no address, version or path. There is no HTTP route, command or tool for it. The code that the extension runs inside pages is refused by the extension itself.
- **Signature first.** The local program downloads `levitate-update.json` and checks its Ed25519 signature before it reads the content. A copy kept on disk goes through the same check.
- **Only forward.** A signed version equal to or older than the current one is refused. The only way back is the copy already on the computer, by a button.
- **Only GitHub.** HTTPS to three GitHub hosts, checked again on every redirect, with limits of size, total time and silence.
- **Strict package.** The zip must have the signed size and SHA-256. The reader accepts only the format that the project writes: no links, repeated names, names that leave the folder, extra bytes or data larger than announced. Every file must be on a closed list, and none can be something that the system runs by itself. Dependencies come inside; nothing is fetched from npm.
- **Same extension, known permissions.** The package must have the same extension key. A Chrome permission that the signed notice does not announce is refused, and the panel shows the new ones before the click, because Chrome does not ask for a folder loaded in developer mode.
- **Try before switching.** The new version is loaded in a separate process first. Then the program waits for the agent to finish, switches the extension folder and, last, one small file that says which version is valid. A crash at any point leaves the old version or the new one, complete.
- **Way back.** If the new server does not take the port in 20 seconds, or takes it and does not get ready in a minute, or the new extension does not connect in 3 minutes, the previous version returns.

### Audit log

- `audit.jsonl` records tool, arguments, result summary and duration. It rotates at 5 MB and keeps 3 files.
- Values under `text`, `value` and any secret name are replaced by `[REDACTED]`, at any depth. So is a key that types a character; Enter, Tab and arrows are kept. The list of secret names (`packages/shared/src/secret-names.ts`) covers passwords, tokens, keys, cookies, sessions, cards, one-time codes and the Brazilian ID numbers CPF and CNPJ, in any spelling, such as `accessToken`, `client_secret` or `novaSenha`. `chrome_network_json` uses the same list, including for each key of `jsonPath`.
- URLs are stored without query string, fragment or `user:password@`. Summaries and errors go through the same cleaning, which also removes bearer tokens, JWTs and formatted CPF, CNPJ and card numbers.
- On macOS and Linux the files are created with mode `0600`. On Windows they rely on the permissions of your user folder.
- It is a plain file for diagnosis. Whoever runs as you can change it.

## What the extension enforces

Each item below is covered by a unit test (`packages/extension/test`, `packages/shared/test`) or by a hostile page in `scripts/security-e2e.mjs`, which runs against a real browser.

### Tabs and addresses

- Every tool checks that the tab is in the managed group before it touches it. A batch checks again before each step, and an approved action checks again after the answer.
- Titles and addresses of tabs outside the group are not returned. Network activity and downloads of those tabs are dropped.
- Only `http` and `https` pages and blank tabs are accepted. Chrome pages, local files, `javascript:`, `data:` and the extension store are refused.
- **Blocked domains** are compared with the address that the browser would open, not with the text: a final dot, a port, `%77` in the path and repeated slashes do not get around a rule. A rule with a port is valid for that port only. If a click leads to a blocked page, nothing of it is read; the tab can only be closed or sent elsewhere.
- **The tab the person is using is never replaced.** Tabs of the agent work in the background. A tab is only brought forward when the person or the agent asks for it (`focusWindow`, "Follow the tab in use"), or when Chrome does not let the page work hidden and the window is already showing a tab of the group.
- **Browser dialogs are left to the person.** `confirm` and `prompt` are never answered by the extension. "Leave site?" is only ever answered with "stay".
- **Only the open group with exactly the name in Settings is used.** `*`, `?` and `\` are refused in that name. An imported file cannot choose the name, turn off the notice of new versions, remove or change your conversations, or pass options to the agent. It can only add conversations, or messages at the end of one that you already have.

### Approval

| Mode | Asks before |
| :--- | :--- |
| **Auto** (`confirm_sensitive`, the default) | Clicking something whose label matches the list of high-impact words; filling a field recognized as password or CVV; a key that would trigger such a button; acting inside a frame that cannot be inspected; uploading a file that is not a common document |
| **Always ask** (`confirm_all`) | Every action on the page or on tabs, and reading network responses |
| **Turbo** (`group_auto`) and the 15-minute approval | Uploading a file that is neither a common document nor a compressed file (`.zip`, `.rar`, `.7z`) |

- **Turbo and the 15-minute approval skip the question, and nothing else.** The group, blocked domains and upload rules stay the same. The 15-minute approval is kept in memory, is valid for one conversation (for an outside agent, one connection process) and ends with Stop.
- **The element is judged at the moment of the action**, in the isolated world of the extension, by what the person would read: visible text, accessible name, title, image text and the text of components, both inside shadow DOM (open or closed) and passed to them through `<slot>`. It does not matter how the agent found it, or if the page changed the label after the request.
- **Buttons that receive the same click are judged together.** If the target is inside a button, or is a label linked to one, the name of that button counts, and the request shows it. Around a link or an element with the role of button, a name counts only if it has at most 60 characters: longer than that it is the text of a card or a row.
- **Everything that ends in a click is judged as a click:** opening a list, choosing an option (also in a `<select>`), and marking a switch or a custom checkbox. Only a real checkbox or radio button uses a shorter list of words.
- **In `chrome_dom_action`, the click is given by the check itself.** Code of the page cannot run between the two, and cannot get a click by answering in its place. `chrome_click`, clicks by coordinate, `javascript:` addresses and components that may replace their own `click()` use the real mouse, checked before pressing and again before releasing. If the mouse cannot reach one of these last two, the step fails instead of reporting success.
- **Keys:** Enter and Space are judged by what they would trigger: the focused button, the submit button of the form and the marked option of a suggestion list. If that submit button does not exist, is hidden or has no name, the buttons that the person sees in the form are judged. A character typed with `chrome_press_key` in a password field counts as typing the password. In a field, list or check box outside a form, a high-impact button near it is judged, also when it is a link or a block with the hand cursor. These are not judged: searches, filters, fields with suggestions, fields with several lines, boxes with more than 6 buttons, a page with more than 12 buttons and links in place of a box, and a field that has its own button, such as "Apply" beside a coupon. A page can avoid this check, for example by naming the field "search".
- **An approval is for one element** during that call: another button with the same label asks again. The request shows up to 80 characters of the text around the button, so that the person knows which record it belongs to.
- **What is around the button is compared after the answer**, even if the button is still the same: the text, the text of links and images, and the visible values of fields that are not secret, in the first 300 characters of the closest block that says something (the row, in a table or list; if the row is longer than that, the block next to the button counts too). If they changed, it asks again. In a row that fits in that limit, or that sits beside others like it, the text is compared again at each later step of the call. A clock or countdown that only moved by the time that passed is not a change; in a row this needs seconds (`01:02:10`), because `09:00` there is the name of an appointment.
- If the page redraws the button while the person decides, the new one is accepted only if it is the only one with that label, destination and form, in the same place, and the approval was not used yet.
- **Frames that cannot be inspected** are those of another site, `object`, `embed`, and frames that are scaled or rotated. They ask once per call, and again if the frame finishes loading another page. The request says that the answer covers every step of the call in that frame. It shows only the site from which the page opened the frame, and says that the frame may show another page by then.
- There are at most 8 requests per call. With no answer in about two minutes the action is not done. A tool that is not in the list of known actions asks in every mode.
- **A button that gives permission waits 700 ms in sight before it accepts a click,** and looks dimmed until then. The time starts again if the button moves or something covers it. The rest of a double click, or a key held down, never answers a request that came after it. Stop and Don't approve never wait, and clicking Stop again and again works.
- **The card shows the reason.** Files that are not common documents come first, with a count of the files not listed. A long label is cut around the word that caused the question.

### Content that leaves the page

- Page text, including labels, file names, addresses and error messages, goes to the agent inside `<untrusted_web_content>` with a random identifier. Attempts to close that block from inside are neutralized.
- The value of fields recognized as password, CVV, one-time code, card, session or token is returned as `***` by every reading tool, in every mode. A `<textarea>` is masked also when only its container is read. **CPF and CNPJ are not masked**, so that the person can check what was filled in. Screenshots are not masked.
- `chrome_network_json` reads nothing until the agent starts it on a tab. It ignores bodies above 512 KB and redacts secret names, also in pairs such as `{"name": "password", "value": "..."}`.

### Emergency stop

- Stop interrupts what is running: a batch stops at the current step, typing at the current character, uploads at the current file, and waits end. It is checked right before every click and key, in every mode, and a new call does not undo it for the old one.
- Pending requests are denied and the 15-minute approval ends. The agent is told that the person stopped it and how much had already been done.
- The stop button of the message box ends one conversation: its calls, its pending requests and its agent turn. Other conversations keep going. The Stop drawn on the page and "Stop everything", in the menu, end everything. A page can hide or imitate the notice drawn on it, but it cannot press its Stop, not even with a click of the agent. The Stop of the panel does not depend on the page.
- **Stop on an outside agent** (Antigravity, Claude Code, OpenCode, Codex or any other MCP client) ends its current call and its pending request, removes its 15-minute approval, and refuses its next calls with `STOPPED`, both in the local program and in the extension. It has no time limit: it ends when the person chooses "Let it continue", or when the agent is opened again, which is a new session. It survives a restart of the extension or of the local program, but not of both at the same time. Only the authenticated extension can stop or release an agent. No tool and no HTTP route does it. "Stop everything" does not refuse later calls.

### When the program stops waiting

- **A cancelled call starts nothing else.** The MCP server closes its connection when the program cancels, reaches its time limit or ends. The daemon then sends `rpc:cancel` to the extension, as it does at its own limit of 150 seconds. The extension removes the request from the screen and refuses the next steps, with the same check as Stop. A lost connection between the daemon and the extension has the same effect.
- **The first decision counts.** A request already removed cannot be approved. A cancellation right after an approval stops the action only if it has not started.
- It does not undo what was done. A program that stops waiting without cancelling or closing the connection cannot be noticed.

### What the panel shows about each action

- The bridge and the extension send a structured step: type, target name, site and position in the batch. The typed value is never part of it, and neither is a target whose name is on the list of secret names.
- The target name comes from the page, so it is treated as hostile: control and direction characters are removed, it is cut at 40 characters and shown as text. A text that the agent typed is replaced if it shows up in a name, in any conversation. The last 1,000 typed texts, up to 2,000 characters of each, are kept only in memory, in the extension and in the local program, which hands them back on each authenticated connection because Chrome restarts the extension often. If both restart, they are forgotten, and a page that repeats an old typed value in a button name can show it. If a longer text shows up in a name, everything after its beginning is hidden.
- The conversation, the answer in progress and the list of tabs are kept in extension storage, which only the extension's own pages can read, not even the extension code that runs inside web pages. The answer in progress is in `chrome.storage.session`, which Chrome keeps in memory.
- **Agents outside the panel:** the panel shows the steps, the site and the tab of each one, in this same format, without the text of its conversation. This exists only in memory: nothing goes to extension storage, to disk or to the export. It keeps at most 300 lines for each session and 20 sessions. The action log records these calls as well.
- **The name of an outside agent is what it says it is.** Only exact names of a fixed list are shown (Antigravity, Claude Code, OpenCode, Codex, VS Code, Gemini CLI, Cline, Zed). Anything else is "An outside agent", and what it wrote is not repeated. A program that already has the pairing token can lie and pass as one of them.
- **An outside agent cannot pass as a conversation of the panel.** The local program gives the `agy` that it starts a key for that conversation (`LEVITATE_PANEL_KEY`). Without it a call is from outside, with an identifier that the local program calculates. It does not inherit the tab or the 15-minute approval of a conversation, and one agent is not told about the others.

### Code

- No `eval`, `new Function`, `innerHTML` or `Runtime.evaluate`, and a content security policy that only lets the extension run its own files.

### Known limits of these checks

- **A page in use believes it is visible and in focus**, during the call and for up to 2 minutes after. Sites that react to that may mark messages as read. The debugger is used for this, so Chrome shows its warning bar in every session where the agent acts, not only in those with real clicks.
- **The default mode recognizes words**, in Portuguese and English. A dangerous button with other words ("Delete repository", "Sign contract") or with only an unlabeled icon does not ask. Sending a message and publishing do not ask either. Use "Always ask" when that matters.
- **A label says nothing about what the button does.** A page can attach a payment to "Continue".
- In links and large blocks only the first 120 characters are judged, because a product card is often one long link. In buttons, 400.
- **Text drawn by CSS, or in an image without a description, is not read.**
- What happens inside a frame that cannot be inspected is approved blindly. The browser only tells the extension that the frame changed when the new page finishes loading: until then the approval is still valid, and the page around the frame can hide that notice.
- **Only what is close to the button is compared.** A hidden field, the address of a link beside the button, a value in another part of the form, or a name written far from the button can change during the request without a new question. Outside a row, neither is compared again after the answer.
- **A counter that is not a clock** (visitors, price, percentage), or a `09:58` countdown inside a row, in the same block as the button makes the request repeat each time it changes, up to the limit of 8.
- **`<select>`:** the value is changed by code that runs in the page. A page that fakes the answer of the check gets the option chosen without a request. It could already do that by itself.
- With the real mouse and keyboard, a few milliseconds pass between the last check and the action. A page that changes the target exactly then is not caught.
- The page can notice the automation: it sees the frame drawn on it, a temporary attribute on the element and events that did not come from a person. It can also make a step look done without any effect. Read the page again when the result matters.
- **Stop does not undo anything** and does not turn Turbo off. A page that was already loading keeps loading, and an outside agent can send a new action after "Stop everything". To keep one from continuing, stop that agent.

## Residual risks

- **Prompt injection.** A page can contain text written to steer the agent. Marking content as untrusted helps the model, but guarantees nothing. Keep only the tabs the task needs in the group, and review sensitive actions.
- **Common documents can be uploaded.** The rules block secrets by folder, name and type. A PDF or spreadsheet with private data looks like any other document.
- **Other MCP servers.** Servers you allowed globally in Antigravity remain available to the side panel agent. Levitate cannot remove them.
- **Workspace isolation depends on `agy`.** It was measured on version 1.6.1 on Windows, and other versions may behave differently. The list of denied folders is taken when the conversation starts: a folder created later beside the workspace, or beside one of its parent folders, is not on it, and can be read only if your global Antigravity permissions allow it. Reading from network shares was not measured.
- **Web search stays available.** `agy` 1.6.1 has no permission that covers `search_web`: it ran with every deny rule in place. A deceived agent can put page data into a search query, which leaves your computer.
- **Browser subagent of `agy`.** If a `chrome_devtools` MCP server is configured in Antigravity, `agy` lists its pages and takes a snapshot by itself when the subagent starts, before any permission check. Navigation was denied, but that snapshot can bring a page from outside the Levitate group into the conversation. Without that server the subagent has no browser.
- **Workflows and scheduling of `agy`** (`run_workflow`, `schedule`). No permission name is known for them, so no rule is sent. What they can do from the side panel was not measured.
- **The signing key.** Whoever has the project's private key and its GitHub account can install any program on the computer of whoever clicks to update. A key cannot be cancelled remotely: each installation trusts the ones it came with.
- **A new extension that is broken.** The local program and the files go back by themselves, but Chrome keeps the broken extension in memory until you reopen Chrome or click Reload in `chrome://extensions`. No code of the project is running to do it for you.
- **Updates were measured on Windows, with Chromium.** Crashes were simulated by killing the process at each step. A real power cut, macOS and Linux were not tested.
- **The installation folder is yours.** A program that runs as you can change the installed files directly, without the update.
- **Port squatting.** Another process can take the port before the daemon. It does not receive the token, cannot send commands and does not see requests, but Levitate stops working until the port is free, and then reconnects by itself. The extension, the MCP server and the CLI refuse it with an error: either that it did not prove that it knows the token, or, if it answers like an older version, that the local server must be updated.
- **The extension ID is public.** It comes from a public key in the manifest, so anyone can build another extension with the same ID. Chrome would let it start the native messaging host and get the token. That extension must first be loaded in your browser, in developer mode or by a program that already runs as you.
- **The host starts the daemon.** While the extension is loaded, a daemon that you stop comes back within about a minute. To keep it stopped, disable the extension or run `uninstall`.
- **Connection floods.** A local program that opens connections without stopping can delay the extension, and one that uses up the ports of the system stops every local connection, not only this one. Levitate recovers when it stops.
- **Authentication covers the start of the connection.** Messages after it are not signed one by one. That relies on the operating system not letting another user take over an open loopback connection.
- **Links and races.** A hard link has no "real path" to resolve, and a file can be swapped between the check and the upload. Both need a process already running as you.
- **Mapped drives.** A network share mapped to a drive letter can be used in uploads.
- **Older audit lines.** Lines written before v0.8 keep the older, weaker redaction until they rotate out. Delete the file if that matters.
- **Redaction works by name and pattern.** A secret with no recognizable name or format stays in the log and in the result of `chrome_network_json`.

## Reporting a vulnerability

Report vulnerabilities in private, through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability** ([direct link](../../security/advisories/new)). Do not open a public issue, pull request or discussion.

Say what you did, what happened and the version, using invented data. This is a volunteer project: there is no promised response time and no reward.

Never send tokens, `config.json` or `audit.jsonl`, not even in a private report.
