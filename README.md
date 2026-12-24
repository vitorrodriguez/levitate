# Levitate Agent

[Em português](README.pt-BR.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/motion-intro-dark.gif">
  <img src="docs/images/motion-intro-light.gif" width="840" alt="The Levitate Agent name and its mark, a yellow square floating above a line, with the words: Your AI agent, in your own Chrome.">
</picture>

**The AI agent you already use, working in the Chrome you already use.** Made for long, repeated forms on sites where you sign in.

## Your own Chrome. Already signed in.

- **Up to 25 steps in one call, up to 30 files at once.** Less time and fewer tokens than one call for each step.
- **It works only in its own tab group and asks before sensitive actions.** Stop is on the page while it works.
- **See what every agent connected to it is doing, live.**
- **Chat in the side panel through Antigravity.** No API key.

**Turbo mode does not ask**, not even before paying or typing a password. The default mode, Auto, goes by words: it can miss a button, and it does not ask before sending a message.

## A long form, in real time

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.gif">
  <img src="docs/images/hero-light.gif" width="840" alt="A person asks in the side panel for an invented six-step vendor application to be filled in. Counters go up to 55 fields and 18 files. At the button that pays the fee, the agent stops and the panel asks for approval.">
</picture>

| | In this recording | In real use |
| :--- | :--- | :--- |
| **What** | An invented form: 55 fields, 18 files | Two real registrations, each with about 58 fields, 22 clicks and 18 files |
| **Time** | About 6 seconds, up to the approval request | From 3 min 13 s to 4 min 43 s each |
| **AI included?** | No. The agent is scripted, so this is browser time only | Yes. About 1 minute of it was the browser |

*Nothing is sped up. Both were measured on the author's computer, and the real use was in Turbo mode, with no approvals to wait for. Page and panel were captured separately and placed side by side, here and in the next recording.*

## You are in control

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/demo-dark.gif">
  <img src="docs/images/demo-light.gif" width="840" alt="In an invented coffee shop, the agent finds the cheapest dark roast and fills the cart. Told to place the order, it stops and shows an approval request.">
</picture>

- **Only the tabs in the group.** Click the Levitate icon in a tab, or drag the tab into the group, to hand it over. Drag it out to take it back.
- **You choose when it asks.** **Auto** asks before what looks like a payment, a deletion or a password. **Always ask** asks before every action. **Turbo** does almost everything without asking.
- **You can block sites.** The list, in Settings, Security, starts empty.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/presence-dark.gif">
  <img src="docs/images/presence-light.gif" width="720" alt="The agent fills in an invented supplier form. Levitate draws a frame, a pointer and a notice with a Stop button on the page. The person clicks Stop and the remaining fields stay empty.">
</picture>

**You see where it works, and you can stop it there.** Stop on the page stops everything. In the panel, you can stop only one conversation or one agent. What was already done is not undone.

## Bring your own agent

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/motion-prompt-dark.gif">
  <img src="docs/images/motion-prompt-light.gif" width="840" alt="Illustration: in Antigravity, a person writes a request that names a skill. The agent fills in the form and attaches the files in Chrome, and Levitate asks before paying the fee.">
</picture>

*Illustration: you ask in the program you already use, with your own skills, and follow the work in Chrome.*

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/motion-agents-dark.gif">
  <img src="docs/images/motion-agents-light.gif" width="720" alt="Illustration: a line connects Antigravity, Claude Code, OpenCode and Codex, one at a time, to the same browser window.">
</picture>

Levitate was made with **Antigravity** and **Claude Code**, and gives its 18 browser tools to any program that speaks MCP. The chat inside the panel is only for Antigravity. From the other programs, you ask there and follow in the panel.

- **OpenCode** and **Codex** were tested on Windows with a fake model that asked for fixed actions: reading a page, filling it in and waiting for an approval. No real model was tested in them.
- Codex also asks, on its own, before each tool. Other MCP programs were not tested.

See [Other programs and other models](docs/AGENTS_AND_MODELS.md) for the steps, the risks and the full list of tests.

## Make it yours

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/personalize-dark.gif">
  <img src="docs/images/personalize-light.gif" width="340" alt="In the settings, the person changes between light and dark, tries three theme colors and three text sizes, and the panel changes at once.">
</picture>

Light or dark, three colors, three text sizes. The panel speaks English and Portuguese.

## Before you install

> This project is unofficial and not affiliated with Google or Anthropic. AI wrote the code, directed by one person. It has automated tests, but nobody independent has audited its security, and it comes with no warranty.

**You should know**

- The agent uses those tabs signed in as you. Do not use it for banking, health or accounts that are not yours.
- A malicious page can try to give it orders. Levitate makes that harder, not impossible.
- What it reads goes to the company behind the AI model you use.
- By default it asks before what looks like a payment, a deletion or a password. It goes by words, so it can miss one, and **it does not ask before sending a message**.

Please read the [warnings and precautions](docs/WARNINGS.md) before installing. If you want to know what each file does, there is a [map of the code](docs/CODE_MAP.md).

**You need**

- **Windows.** It was tested on Windows 11, with Chromium, the open source base of Chrome. On the regular Google Chrome it filled long forms on a real site and attached 18 files at a time. The automatic connection of step 2 worked there, on a computer that already used Levitate; a first installation was not tested. On macOS and Linux only the automatic code tests ran; nobody has used it there.
- **[Google Chrome](https://www.google.com/chrome/)** and **[Node.js](https://nodejs.org/en/download) 20 or newer**.
- **At least one agent, installed and signed in:** the [Antigravity CLI](https://antigravity.google/docs/getting-started/?tab=cli) (`agy`), which the chat in the panel needs, or [Claude Code](https://code.claude.com/docs/en/setup). Levitate asks for no API key: it uses your account, with its limits.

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

This starts the local program and makes it start with Windows, registers it in Chrome for your user, and adds Levitate to Antigravity, Claude Code, OpenCode and Codex, if it finds them. To see the changes without making them, add `--dry-run`.

**You should see** a list of what was done and, at the end, the path of a folder. You will need it in the next step.

### 3. Load the extension

1. Open `chrome://extensions` and turn on **Developer mode**, at the top right.
2. Click **Load unpacked** and choose the folder from step 2. It ends in `packages\extension\dist`.
3. Go to any site and click the Levitate icon. It may be inside the puzzle-piece menu.

**You should see** the tab enter a group called "Levitate" and the panel open, with the word "Connected" beside the name. If something is missing, the panel says what it is and how to fix it.

If your agent was open, restart it. Load the extension in one Chrome profile only: with two, each one takes the connection from the other.

Now ask in the panel, or in your agent:

> Use Levitate to open example.com and tell me what the page says.

<details>
<summary><b>If something goes wrong</b></summary>

```powershell
node packages/bridge/dist/src/cli.js doctor
```

It changes nothing. It checks each part and says how to fix what is wrong. If the panel does not connect, open **Settings**, **Advanced**, paste the key that this command shows, and click **Save and reconnect**:

```powershell
node packages/bridge/dist/src/cli.js token
```

That key is a password: do not share it. `doctor` never shows it, but it shows folders with your user name: remove them before posting its result anywhere.

You can run `setup` again at any time, for example after installing another agent. It keeps what is right and repairs the rest.

</details>

<details>
<summary><b>Ready-made package for Windows</b></summary>

If there is a package in [Releases](../../releases), it replaces steps 1 and 2: extract the zip and open "Install Levitate.cmd". If that page is empty, there is none yet. The installer was not tested on a clean computer. To run `doctor` from the package:

```powershell
node "$env:LOCALAPPDATA\Levitate\packages\bridge\dist\src\cli.js" doctor
```

</details>

<details>
<summary><b>Update</b></summary>

If you installed from the source code, run this in the Levitate folder:

```powershell
git pull
npm.cmd ci
npm.cmd run build
node packages/bridge/dist/src/cli.js setup --restart-daemon
```

Without Git, download the ZIP again, extract it over the same folder and run the last three lines.

Then click the reload arrow on the Levitate card, in `chrome://extensions`, and restart your agents if they were open. The [changelog](CHANGELOG.md) says what is new.

</details>

<details>
<summary><b>Uninstall</b></summary>

1. Close the agents that use Levitate. If one is still open, it starts Levitate again.
2. Run the command below. If you used the Windows package, run "Uninstall Levitate.cmd" instead.
3. In `chrome://extensions`, click **Remove** on Levitate.
4. Delete the Levitate folder.

```powershell
node packages/bridge/dist/src/cli.js uninstall
```

Your settings and the log of actions stay in `.agy-chrome-bridge`, in your user folder. To delete them too, add `--purge` to the command.

</details>

## Who it is for

**For you, if** you fill in long forms again and again, on sites where you have your own account, and already use an AI agent. It also reads pages, compares tables and uploads files along the way. AI makes mistakes: check the result when it matters.

**Not for**

- banks, brokerages or health sites;
- accounts that are not yours;
- general browsing;
- scraping data.

## Roadmap

These are intentions, not promises, and they have no date.

- **Recipes.** The AI learns a form once. Levitate keeps the map of which data goes in which field, never the data itself, and next time calls the AI only where the page changed.
- **Check with proof.** After filling in, read the page again and compare each field with your data: right, different or empty.
- **Neutral.** Keep working with any agent, with one place to see and stop them all.

## Help wanted

Levitate needs help with three things:

1. **Mac and Linux.** It has only been tested on Windows. Starting with the system, the installer and the updater need to be adapted.
2. **An easier way to install.** Today it takes commands in PowerShell and loading the extension by hand.
3. **Security.** It needs people who know cybersecurity, and an **independent review. There has been none so far.**

[CONTRIBUTING.md](CONTRIBUTING.md#where-help-is-needed) shows a good place to start in each one. To talk or share an idea, use [Discussions](../../discussions). Report a security flaw [in private](SECURITY.md#reporting-a-vulnerability), never in a public issue.

## Why it exists

Vítor Rodrigues, an Antigravity user, had huge forms to fill in at work. He wanted Antigravity to do it in his own Chrome, where he is already signed in, because the sites he uses end the session all the time. He is not a programmer by profession, so he built it by talking to AI. If it inspires an official and safer version, even better. [Read his letter](docs/WHY.md).

## How it was made

This project was entirely vibecoded, with love, with Claude and Gemini (Claude Code and Antigravity), its main contributors. The font, the music and the sounds are in the [credits](docs/CREDITS.md).

## License

[MIT](LICENSE). Anyone can use it, change it and sell it, Google included, as long as the copyright notice stays.

[Privacy](PRIVACY.md) · [Security](SECURITY.md) · [Architecture](ARCHITECTURE.md) · [Decisions](docs/DECISIONS.md) · [Design](DESIGN.md) · [Code of conduct](CODE_OF_CONDUCT.md)

"Antigravity", "Claude", "Chrome" and the other product names belong to their owners.
