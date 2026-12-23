# Technical decisions

What was decided and why, in one or two sentences each. The numbers are permanent: comments in the code cite them (D30, D64). A decision that replaces another says so. New ones go at the end.

Measurements come from the project's own lab, unless the text says otherwise.

## Foundations

| # | Decision |
| :--- | :--- |
| **D1** | **Hybrid mode, on the person's own account.** The panel talks to a local daemon that runs the `agy` program already installed; other agents come in through MCP. No external API key is used. |
| **D2** | **Independent open source under the MIT license, named Levitate.** No third-party brand in the name, and no personal path, token or private data in versioned files. |
| **D3** | **Everything happens in one tab group.** `assertTabInManagedGroup` refuses any other tab. Clicking the icon adds the current tab, and the group is found again by title after a reload. |
| **D4** | **Quiet panel, plain DOM.** Answers are drawn as DOM nodes, never `innerHTML`; the history stays on the computer; a virtual cursor shows where the agent acts. |
| **D5** | **Layered security without asking at every navigation.** Connections are checked by origin and token, passwords and destructive actions need approval, and the log hides sensitive keys. |
| **D6** | **Declarative DOM engine.** `chrome_dom_query` and `chrome_dom_action` replace page dumps and throwaway scripts with short queries and batches, without `eval`. |
| **D7** | **The panel agent uses the browser and little else.** Commands, URL reading and other browser servers are denied. File access is limited to its work folder (see D21). |
| **D8** | **No LaTeX in the panel.** Answers use Markdown and Unicode symbols, because the panel does not draw formulas. |
| **D9** | **File uploads and page changes go through fixed functions.** `chrome_upload_file` uses the debugger, and `chrome_dom_action` runs in the page's own world so that React and similar libraries notice the change, still without `eval`. |
| **D10** | **One call to understand a page, one call to act on it.** `page_state` maps any page, and a batch takes up to 25 steps, with waits and the resulting state in the same answer. |
| **D11** | **Labels are found the way people read them.** Forms without `<label for>`, hidden drawers and print dialogs are handled by general rules, not per site. |
| **D12** | **Smaller screenshots and metadata-only downloads.** Images are limited to 1280 pixels wide by default. The `downloads` permission reads only name, size and state. |
| **D13** | **Network reading is opt-in and read-only.** `chrome_network_json` captures nothing until the agent starts it on a tab of the group, and it redacts secrets. |

## Speed and precision

| # | Decision |
| :--- | :--- |
| **D14** | **Do not wait for a mouse move that Chrome will not deliver.** In a covered window, `mouseMoved` hangs. The click tries it for 60 ms and then skips it for 30 seconds on that tab. Slow clicks fell from 41.5% to 2.8% in real use. |
| **D15** | **A reference belongs to an element, not to its position.** `d*` references stay the same while the element exists, so a banner at the top of the page no longer renumbers everything. |
| **D16** | **One batch instead of many turns.** Typing, keys and the final reading fit in `chrome_dom_action`, because most of the time was spent between calls, not inside them. |
| **D17** | **Use the accessibility tree that Chrome already has.** It finds controls that CSS does not reach, with the debugger permission the extension already needs. |
| **D18** | **List options are compared loosely.** Punctuation and spacing do not count, and common components are recognized. When two options match equally, see D62. |
| **D19** | **Measure before and after.** Changes made for speed are compared with `npm run telemetry`, and long browsing tasks are best delegated to a small, fast model. |

## Local program

| # | Decision |
| :--- | :--- |
| **D20** | **`/health` says almost nothing, and the `Host` header is checked.** Any local process could read tab titles there, and a site could reach the daemon by DNS rebinding. Never add personal data to it. |
| **D21** | **The panel agent reads only its work folder, with no option to widen it.** `agy` obeys denials for exact paths but ignores patterns such as `*.env`, so opening the disk would leave secrets exposed. |
| **D22** | **Uploads are judged by the real path.** The path is resolved and checked again, so a link cannot hide a sensitive folder. "Common document" is a closed list; an unknown type is not one. |
| **D23** | **The action log rotates and is redacted.** It keeps three files of 5 MB, drops the query part of addresses, and a failure to write it never breaks a tool. |
| **D24** | **Sensitive options start off.** "Open in Antigravity" reads another program's token and uses an undocumented API, so it needs `experimentalHandoff: true` written by hand. The old `autoPair` option is gone (D48). |
| **D25** | **`zod` 4 with `jitless`.** It fixes a memory flaw present before 4.6.6. Without `jitless` it would try `new Function`, which the extension's policy forbids. |
| **D26** | **The token is a key and never travels.** Extension and daemon prove to each other that they know it (HMAC-SHA256). Before that, whoever took the port received the token and could command the browser. |
| **D27** | **Every outside message is checked against a schema.** Nothing in a message can bring the daemon down. Connections that have not identified themselves are limited in number, time and size. |
| **D28** | **One list of secret names.** `packages/shared/src/secret-names.ts` serves the page, the network reading and the log. Three separate lists had drifted apart and let secrets out. |
| **D29** | **The panel's prompt cites only the tab number and its site.** Title and path are written by the page, and used to reach the agent as if they were trusted text. |

## Approvals and clicks

| # | Decision |
| :--- | :--- |
| **D30** | **The guard gives the click, and everything that ends in a click is judged as one.** The page could answer in the guard's place, and opening a list or choosing an option could press "Pay". Outside Turbo, `page/guard.ts` checks and clicks in the same instant. |
| **D31** | **Emergency stop is a counter.** Each call remembers how many stops there had been and checks before every click, key and file. A yes/no flag would be erased by the next call. |
| **D32** | **What the guard cannot see is treated as opaque.** Frames from other sites, `object`, `embed` and rotated or scaled frames ask for approval. The frame that Levitate draws on the page is not hidden during the check, because the page could notice. |
| **D33** | **An approval is for one element, during one call.** Changed by D36. A frame that cannot be inspected is approved once per call, and the request says so. |
| **D34** | **Only the first 120 characters of a link count, and 400 of a button.** A product card is often one long link, and asking because it mentions "pay" teaches people to approve without reading. Cost: a serious word after the limit does not ask. |
| **D35** | **Secret fields on the page use the list of D28; CPF and CNPJ stay readable.** The person has to check the document number that was filled in. |
| **D36** | **The approval is for the record the person read** (changes D33). The request shows the text around the button. If the row changed while the person was deciding, it asks again: a list that reuses rows could otherwise delete someone else. |
| **D37** | **Whoever receives the same click is judged together.** A button around the target, or linked to it by a `<label>`, counts too. |
| **D38** | **Text is read in the order of the screen, through slots and shadow DOM.** For Enter, if the submit button is missing, hidden or unnamed, the buttons the person sees in the form are judged. |
| **D39** | **Custom components are clicked with the real mouse** (completes D30). The guard cannot see a component's own `click()`. If the mouse cannot reach it, the step fails instead of answering `ok`. |
| **D40** | **A frame that loads another page loses its approval** (completes D32). Known limit: a page that never finishes loading, or an outer page that hides the event, keeps it. |
| **D41** | **"Pass" is secret only in the right company; "session" can be a time slot** (changes D35). `boarding pass` and the session of a cinema are readable; session identifiers and cookies are not. |

## Working in the background

| # | Decision |
| :--- | :--- |
| **D42** | **A hidden page is kept awake.** Focus is emulated and frames are forced by a 16-pixel screencast that nobody reads. Without both, timers slow down and clicks miss. |
| **D43** | **Only `showTab` changes the visible tab, and never takes the person's place.** It acts when someone asks to see the tab, or when Chrome refuses to let a page work hidden and the window already shows a tab of the group. |
| **D44** | **Without a `tabId`, the target is the last tab that conversation used.** The active tab is the one the person is looking at, not the agent's. |
| **D45** | **When a page opens a tab, the person goes back to theirs.** Chrome shows the new tab and that cannot be prevented. Limit: a separate window still appears on screen. |
| **D46** | **Browser dialogs are answered to the agent, not to the page.** The person decides on `confirm` and `prompt`, and unsaved changes are never thrown away without them. |
| **D47** | **The agent does not open the right-click menu or the file window on the person's screen.** Limit: a site that stops the event without cancelling it still lets Chrome's menu open. |

## Installing and pairing

| # | Decision |
| :--- | :--- |
| **D48** | **The token reaches the extension only through Chrome, or pasted by hand** (replaces part of D24 and D26). On the local network any program can pretend to be the extension; Chrome only starts the native program for the listed IDs. |
| **D49** | **The extension has a fixed ID, from a public key; the accepted IDs are a list.** The key is not a secret, so another extension could use the same ID. An invalid value refuses everyone. |
| **D50** | **512 places for connections that have not identified themselves** (they were 8 in D27). With 8, a local program could keep the extension out; with 512 it got in 37 times out of 40. |
| **D51** | **A stopped daemon comes back while the extension is loaded.** That is what makes an open terminal unnecessary. To keep it stopped, disable the extension or run `uninstall`. |
| **D52** | **`uninstall` undoes what points to this installation and restores what was there before.** A receipt keeps the previous state. Configuration and log stay unless `--purge` is given. |

## Panel

| # | Decision |
| :--- | :--- |
| **D53** | **A conversation belongs to whoever started it, and the service worker owns it.** Changing tabs no longer changes the conversation. Several can work at once, one message at a time in each. |
| **D54** | **The agent stays on the conversation's tab and is only told which one the person sees** (completes D44). The title and address of a tab outside the group are never sent. |
| **D55** | **A step is structured data without the typed value; the sentence is written in the panel.** Names that come from the page are cut and cleaned, and typed text that reappears in a name is hidden. |
| **D56** | **Turns are numbered so that the extension can catch up.** Chrome may end the service worker at any time, and `agy` goes on. Events are kept in memory for up to 10 minutes. |
| **D57** | **Stop, in the panel, stops only that conversation.** The Stop on the page and "Stop everything" still stop all of them. |

## Actions on the page

| # | Decision |
| :--- | :--- |
| **D58** | **The Enter of `fill` is a real key.** A simulated one does not submit ordinary forms, and the step answered `ok` anyway: 2 of 4 forms before, 4 of 4 now. |
| **D59** | **Waiting ignores what the agent is not waiting for.** Analytics services and connections opened before the batch do not count. A slow answer to the agent's own action always does. |
| **D60** | **A batch can end with the table or the control that it made appear** (completes D16). It saves the extra call that only read the result. |
| **D61** | **A redrawn element is the same one or none.** The old search took the first with the same label and acted on the wrong one in 5 of 8 cases. When in doubt it answers "not found", and the agent reads again. |
| **D62** | **An option the DOM does not show comes from the accessibility tree.** Lists in closed shadow DOM went from 0 of 3 to 3 of 3. Between two equal options it does not choose. |
| **D63** | **`set_date` receives an ISO date and answers `ok` only if the field shows it.** If day and month could be swapped and nothing settles it, it refuses. Tested on pages that imitate common calendars, not on the real libraries. |
| **D64** | **The approval request shows the page text; it hides only what went into a secret field** (corrects D55). People were approving without reading the name of the plan or account. |

## Updates

| # | Decision |
| :--- | :--- |
| **D65** | **Versions sit side by side, behind a fixed launcher.** Renaming one small file is the only moment of change, so a crash leaves the old version or the new one, complete. |
| **D66** | **The package brings its dependencies.** Running `npm` on the person's computer would fetch code that the signature does not cover. Packages with compiled binaries are refused. |
| **D67** | **Releases are signed by hand, outside CI, with a main and a spare key.** A checksum beside the file does not protect against whoever took the GitHub account. Whoever has both the key and the account can install anything on those who click. |
| **D68** | **The native program stops the daemon in one case only.** The person clicked "Restart the program", the daemon proved that it knows the token, and it is another version and idle. |
| **D69** | **The extension accepts panel messages only from the panel.** The code that runs inside pages can only ask to stop. That keeps a page from asking for an update or a reload. |

## Agents outside the panel

| # | Decision |
| :--- | :--- |
| **D70** | **An outside agent appears in the panel with its actions only, and only in memory.** The person sees who is moving the tabs. The text of that agent's conversation is not shown, stored or exported. |
| **D71** | **Stopping an outside agent lasts until the person lets it continue.** A refused agent tries again, so a stop with a time limit would stop nothing. |
| **D72** | **Being the panel's conversation takes proof; the name of an outside agent does not.** The daemon gives a key to the `agy` that it starts. A name is only what the program says it is, chosen from a fixed list for display. |
| **D73** | **No Node module is loaded from outside the installation.** The `ws` library looks for two optional modules, and Node climbs folder by folder up to the root of the disk, where any Windows account can create a folder. Both are switched off before anything else is loaded. |
| **D74** | **An outside program is started only by its full path.** On Windows, Node and `cmd` look first in the current folder, which is the project opened in the agent. A program that is not found is an error, never a bare name. |
| **D75** | **A button that gives permission only accepts a click made for what it says now.** Approval, continue and update buttons wait 700 ms in sight, without changing, before they answer. Behind a drawer or a list the time does not count. The rest of a double click that began before the current request does not count either. Stop and Don't approve never wait, and insisting on Stop works. |
| **D76** | **Only the open group with exactly the saved name belongs to Levitate.** Chrome reads `*` and `?` in a title as wildcards, so a name such as `*` took over a personal group. The name is compared letter by letter, `*`, `?` and `\` are refused, and an imported file cannot choose it. |
| **D77** | **The approval card shows what caused the question.** Files that are not common documents come first, with a count of the ones not listed, and a long label is cut around the word that made Levitate ask. Characters that draw nothing cannot push that word out of sight. |
| **D78** | **Only the extension's own pages read what it stores.** By default, Chrome also gives `chrome.storage` to the code that runs inside pages, so a page that took over its own process could read the pairing key. |
| **D79** | **Enter in a field outside a form is judged by the grave button near it.** Many sites do not use `<form>`, and Enter beside "Pay" paid without a question. The button can be a link, a plain block, in the next row of a table or in the page itself, if the page is small. Searches, filters, fields with suggestions, fields with their own button and a "Delete" in the row of the field do not count. |
| **D80** | **A `config.json` that cannot be read is kept and made again, and the person is told.** What is whole in it is used again, the key included. A lost list of extensions becomes this extension only, never any. Each save goes to a file beside it first. |
| **D81** | **The leak gate also reads each file with no separators.** It only found a term written exactly the same, on one line. Now it finds it glued, split between lines, marked up, in another order or in base64. |
| **D82** | **The Stop on the page only answers to the person.** A page could put it, unseen, under a click of the agent and stop every conversation. A click or key that Levitate itself made does not count. The page can still hide the notice, so the Stop that always works is the one in the panel. |
| **D83** | **Compressed files pass in Turbo, and an upload that did not arrive is a failure.** Turbo is for work without interruptions, and portals ask for `.zip` and `.rar`; Auto still asks. Chrome accepts paths of 260 characters or more and sends nothing, so the local program refuses them and says why. |
| **D84** | **Yellow is the agent, and only the agent.** The look before said nothing about what Levitate is. A square above a line is now the mark, the step, the approval card, the notice on the page and the icon. The yellow is the same in the three colours, and never text nor a button. See [DESIGN.md](../DESIGN.md). |
| **D85** | **The notice on the page does not say that an approval is pending.** The page can read it, and knowing the moment helps a hostile page to change what is around the button. The notice has only the action and the count. The panel says the rest. |
| **D86** | **Other agents come in through MCP, with their own account and program.** Levitate keeps no API key, reads no credential and is no proxy for a model. `setup` registers it with the command of each program and keeps a record, to undo it as it was. |
| **D87** | **Whoever asked gave up: the browser gives up too.** Cancelling used to stop at the local program, so approving the old request still clicked, and an agent that asked again could pay twice. Now a cancel, a time limit or a closed program takes the request away and no other step starts. What was already done is not undone. |
| **D88** | **The presentation says only what was measured, and the recording says that it is scripted.** Recordings run in real time, and the time of the AI is not in them. The real use is beside them, with its whole time. What is missing, from Mac to an independent review, is said in the same page. |
