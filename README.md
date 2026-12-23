# Levitate

[Em português](README.pt-BR.md)

**A side panel for Chrome where an AI agent reads pages, clicks and fills in forms for you, only in the tabs you hand over, using the Antigravity or Claude Code you already have.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/demo-dark.gif">
  <img src="docs/images/demo-light.gif" width="840" alt="In an invented coffee shop, the person asks for two bags of the cheapest dark roast. The agent finds it, fills the cart and answers with a price table. Asked to place the order, it stops and shows an approval request.">
</picture>

*The shop is invented and the agent's lines were scripted for this recording. The panel, the clicks and the approval request are the real ones. Page and panel were captured separately and placed side by side.*

> This project was entirely vibecoded, with love, with Claude and Gemini (Claude Code and Antigravity), its main contributors.

In practice: AI wrote the code, directed by one person. It has automated tests, but nobody independent has audited its security, and it comes with no warranty. It is unofficial and not affiliated with Google or Anthropic.

## Before you install

**You need**

- **Windows.** It was tested on Windows 11, with Chromium, the open source base of Chrome. On the regular Google Chrome it filled long forms on a real site and attached 18 files at a time. The automatic connection of step 2 was not tested there yet. macOS and Linux were never tested.
- **[Google Chrome](https://www.google.com/chrome/)** and **[Node.js](https://nodejs.org/en/download) 20 or newer**.
- **At least one agent, installed and signed in:** the [Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) (`agy`) or [Claude Code](https://code.claude.com/docs/en/setup). The conversation in the side panel needs Antigravity. With only Claude Code, you give the orders there and follow them in the panel. Levitate asks for no API key: it uses your account, with its limits.

**You should know**

- The agent uses those tabs signed in as you. Do not use it for banking, health or accounts that are not yours.
- A malicious page can try to give it orders. Levitate makes that harder, not impossible.
- What it reads goes to the company behind the AI model you use.
- By default it asks before what looks like a payment, a deletion or a password. It goes by words, so it can miss one, and **it does not ask before sending a message**.

Please read the [warnings and precautions](docs/WARNINGS.md) before installing. If you want to know what each file does, there is a [map of the code](docs/CODE_MAP.md).

## Install

### 1. Get the code and build it

Choose a folder that you will keep, because Levitate runs from it. Open PowerShell there and run:

```powershell
git clone https://github.com/vitorrodriguez/levitate.git
cd levitate
npm.cmd ci
npm.cmd run build
```

Without Git, use **Code**, then **Download ZIP**, on this page. Extract it, open PowerShell in the extracted folder and run the last two lines.

**You should see** several lines of progress, and no error at the end. Lines that say `warn` are normal. If `npm.cmd` is not recognized, install Node.js, close PowerShell and open it again.

### 2. Connect it to Chrome and to your agents

```powershell
node packages/bridge/dist/src/cli.js setup
```

This starts the local program and makes it start with Windows, registers it in Chrome for your user, and adds Levitate to Antigravity and to Claude Code, if it finds them. To see the changes without making them, add `--dry-run`.

**You should see** a list of what was done and, at the end, the path of a folder. You will need it in the next step.

### 3. Load the extension

1. Open `chrome://extensions` and turn on **Developer mode**, at the top right.
2. Click **Load unpacked** and choose the folder from step 2. It ends in `packages\extension\dist`.
3. Go to any site and click the Levitate icon. It may be inside the puzzle-piece menu.

**You should see** the tab enter a group called "Levitate" and the panel open, with a green dot beside the name. If something is missing, the panel says what it is and how to fix it.

If Antigravity or Claude Code was open, restart it. Load the extension in one Chrome profile only: with two, each one takes the connection from the other.

### If something goes wrong

```powershell
node packages/bridge/dist/src/cli.js doctor
```

It changes nothing. It checks each part and says how to fix what is wrong. If the panel does not connect, open **Settings**, **Advanced**, paste the key that this command shows, and click **Save and reconnect**:

```powershell
node packages/bridge/dist/src/cli.js token
```

That key is a password: do not share it. `doctor` never shows it, but it shows folders with your user name: remove them before posting its result anywhere.

You can run `setup` again at any time. It keeps what is right and repairs the rest.

### Ready-made package for Windows

If there is a package in [Releases](../../releases), it replaces steps 1 and 2: extract the zip and open "Install Levitate.cmd". If that page is empty, there is none yet. The installer was not tested on a clean computer. To run `doctor` from the package:

```powershell
node "$env:LOCALAPPDATA\Levitate\packages\bridge\dist\src\cli.js" doctor
```

## What you can ask

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/ready-dark.png">
  <img src="docs/images/ready-light.png" width="380" alt="The side panel, ready, with three examples of what to ask.">
</picture>

Write as you would to a person. For example:

- "Summarize the page in this tab."
- "Compare the plans on this site and put the prices in a table."
- "Open these three stores and tell me which one has free shipping."
- "Fill in this form with sample data and stop before sending."
- "Go through the pages of this list and give me the names and dates."

It works in the background, so you can stay in another tab or program. It can also upload files, read tables and lists, choose dates and take screenshots. AI makes mistakes: check the result when it matters.

## You decide

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/approval-dark.png">
  <img src="docs/images/approval-light.png" width="380" alt="An approval request: click Place order on pinekettle.example, with the text around the button and three answers: Approve, Don't approve and Approve all for 15 min.">
</picture>

- **Only the tabs in the group.** To hand over a tab, click the Levitate icon in it or drag it into the group. To take it back, drag it out.
- **It asks first.** In Settings, Security, choose **Auto** (asks before what looks risky), **Always ask** (asks before every action) or **Turbo** (does almost everything without asking, even typing passwords and paying).
- **Stop.** The red button stops the conversation on screen. "Stop everything", in the panel menu, stops all of them.
- **Blocked sites.** In Settings, Security, list the sites that the agent must never open. The list starts empty.

## Use it from Antigravity or Claude Code

`setup` adds Levitate to both, under the name `agy-chrome-bridge`. Restart the agent and ask there:

> Use Levitate to open example.com and tell me what the page says.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/other-agent-dark.png">
  <img src="docs/images/other-agent-light.png" width="380" alt="The panel following Claude Code: each action it took on pinekettle.example, and a Stop button.">
</picture>

The panel shows what that agent is doing and in which tabs, and lets you stop only that one. If you install an agent later, run `setup` again.

The agent receives 18 tools, from reading a page to a batch of actions. They are described in [`packages/shared/src/tools.ts`](packages/shared/src/tools.ts), and [ARCHITECTURE.md](ARCHITECTURE.md) shows how the parts connect.

## Update

If you installed from the source code, run this in the Levitate folder:

```powershell
git pull
npm.cmd ci
npm.cmd run build
node packages/bridge/dist/src/cli.js setup --restart-daemon
```

Without Git, download the ZIP again, extract it over the same folder and run the last three lines.

Then click the reload arrow on the Levitate card, in `chrome://extensions`, and restart Antigravity or Claude Code if they were open. The [changelog](CHANGELOG.md) says what is new.

## Uninstall

1. Close Antigravity and Claude Code. If one is still open, it starts Levitate again.
2. Run:

```powershell
node packages/bridge/dist/src/cli.js uninstall
```

3. In `chrome://extensions`, click **Remove** on Levitate.
4. Delete the Levitate folder.

Your settings and the log of actions stay in `.agy-chrome-bridge`, in your user folder. To delete them too, add `--purge` to the command. If you used the Windows package, run "Uninstall Levitate.cmd" instead of step 2.

## Contributing

Ideas, bug reports and reviews are welcome, above all security reviews. Start with [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems in private, as explained in [SECURITY.md](SECURITY.md#reporting-a-vulnerability).

[Privacy](PRIVACY.md) · [Security](SECURITY.md) · [Decisions](docs/DECISIONS.md) · [Design](DESIGN.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](LICENSE)

"Antigravity", "Claude" and "Chrome" belong to their owners.
