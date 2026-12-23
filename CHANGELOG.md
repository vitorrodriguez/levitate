# Changelog

What changes for people who use Levitate. The reasons are in [docs/DECISIONS.md](docs/DECISIONS.md).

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
