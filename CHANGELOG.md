# Changelog

What changes for people who use Levitate. The reasons are in [docs/DECISIONS.md](docs/DECISIONS.md).

## 0.9.0 (not released yet)

### A new look

- **New panel.** A yellow square means that the agent is there: it floats while the agent works and rests when it stops. The last steps stay in sight, joined by a line, and fold into one sentence at the end.
- **You choose the look:** three colors, light or dark, and three text sizes, in Settings, General.
- **On the page:** a thin frame with a soft glow, a pointer that leaves a short trail, and a notice that says what is being done and how far the batch has gone. It never says which field nor what was typed.
- "What the agent did" shows a long batch as one line that opens. What failed or was not approved stays in sight.
- Text at 200% zoom, narrow panels and "reduce motion" were checked on every screen.
- The font, Schibsted Grotesk, comes with the extension. Nothing is downloaded.

### Other programs

- `setup`, `doctor` and `uninstall` also cover OpenCode and Codex (`--no-opencode`, `--no-codex` skip them). See [Other programs and other models](docs/AGENTS_AND_MODELS.md), including what was not tested.
- New command `mcp-config`: the block to paste into another MCP program.
- The panel names OpenCode, Codex, VS Code, Gemini CLI, Cline and Zed.

### Security

- **Cancelling in the program now cancels in the browser.** When the program cancels, reaches its time limit or closes, the request leaves the panel and no other step starts. Before, approving it later still ran the action, and a repeated request could click twice. What was already done is not undone.
- Codex waits three minutes for a tool, enough for an approval. `setup` adds that limit and `doctor` says when it is missing.
- A page can no longer take down or multiply the notice with Stop, nor make every action fail by imitating it.

### Fixed

- `uninstall` no longer says that it restored an earlier OpenCode or Codex entry when the program is gone. It warns and keeps the record, to finish later.
- `setup` keeps the record of the earlier entry when `mcp add` writes and then fails, writes through a configuration file that is a link, and refuses one that is not UTF-8.
- A value that ends in `\` reaches a program installed by npm on Windows whole.
- Pressing Stop on the page no longer takes the focus, and some letters, from the field being filled in.
- A scheduled task in a folder that differs only in an accent counts as another installation. When that cannot be told, nothing is turned off.

## 0.8.1 (not released yet)

### Fixed

- **Two copies of Levitate on the same computer no longer get in each other's way.** `setup` turns off a scheduled task that would start another copy with Windows, and `uninstall` turns it on again. Before, the next restart could bring the old version back.
- `doctor` says when Windows starts another copy. Before, any scheduled task with that name counted as right.
- Two installations of the same program, each with its own configuration folder, are told apart. Before, removing one could remove the agents and the automatic start of the other.
- `setup`, `doctor` and `uninstall` speak only English. A few lines were still in Portuguese.

## 0.8.0 (not released yet)

The local program and the extension only talk to each other when both are 0.8. If you used an earlier version, update both.

### New

- **Install, check and remove with one command each:** `setup`, `doctor` and `uninstall`. The extension receives its key through Chrome, with nothing to paste.
- **The agent works in the background.** You can stay in another tab, window or program.
- **Stop means stop.** It interrupts a batch at the current step and typing at the current letter.
- **See agents from outside the panel.** When Antigravity or Claude Code uses your browser, the panel shows what it is doing and in which tabs, and you can stop only that one.
- **Several conversations at once,** each with its own tabs. Close the panel in the middle of an answer and open it again without losing anything.
- **Light and dark themes,** and a model picker with effort levels.
- **Update by a button** in "About", with signed versions, a way back and nothing installed without your click. It stays off until the project has a public address and a key.

### Better at the page

- The agent fills in dates: native fields, text fields in the format they ask for, and calendars. It only reports success if the field shows the date.
- It can choose from lists that the page hides from ordinary scripts, and from options that have no visible text.
- Pressing Enter after filling in a field really submits the form. Before, it could report success without submitting.
- When a site redraws the page, the agent acts on the same item or says that it is gone. Before, it could act on a similar one.
- Waiting ignores audience measurement and connections that were already open, so it ends sooner.
- An action can return the table or the button that it made appear, without another call.
- An upload that Chrome cannot read is no longer reported as done: a path that is too long, or a file that arrives empty.

### Security

- The key between the extension and the local program never travels over the network.
- An approval is for the button and the record you read. If they change while you decide, it asks again.
- Password, card and code fields are masked in every reading. The action log hides more, and rotates.
- Uploads are checked by the real path of the file.
- The panel agent reads only its own work folder.
- The local program checks who is calling, and its status page has no personal data.
- A double click or a key held down no longer approves a request you did not read.
- The approval card shows the file and the word that caused the question.
- A group name with `*` no longer takes over a personal tab group, and imported files are checked.
- Enter beside a "Pay" button asks first, even when the site does not use a form.
- Pages cannot reach what the extension stores.
- Programs and modules planted in the project folder or at the root of the disk are not run.
- A damaged `config.json` no longer stops Levitate. The old file is kept and you are told.
- `ws` is now 8.23.4, which fixes four flaws that could freeze or stop the local program.
- Very long typed texts no longer fill the memory.
- The "Working" notice on the page no longer swallows clicks the agent makes under it, and a page cannot use those clicks to press Stop.
- "Delete my account", "Cancel subscription" and similar phrases now ask first, in English and in Portuguese.

## 0.7.0

- Reading through Chrome's accessibility tree, ranked search for elements and screenshots with numbered marks.
- One batch of actions in `chrome_dom_action`, and a local performance report.
