LEVITATE {{VERSION}} - TEST VERSION
==================================

Levitate lets an AI agent (Antigravity or Claude Code) read and use tabs in your
Google Chrome, signed in as you, inside one tab group called "Levitate".

READ THIS BEFORE INSTALLING
  1. It is an unofficial project, written by AI, with no independent security audit
     and no warranty.
  2. A malicious page can try to give orders to the agent. The protections make this
     less likely, not impossible.
  3. The text of the pages and the screenshots go to the company behind the AI model
     you use.
  4. By default, Levitate asks before what it recognizes as sensitive, by words
     (password, pay, delete account and similar). A dangerous button with other words
     goes through without a question, and so does sending a message or publishing.
     To confirm every action, choose "Always ask" in Settings, Security.
  5. In Turbo mode, the agent types passwords and clicks buttons such as "Pay"
     without asking.
  6. This installer registers in your Chrome a local program that hands the pairing
     key to the extension and starts the Levitate server when it is stopped.
  7. Do not use it for banking, brokerage or health, or on accounts that are not
     yours.

YOU NEED
  - Windows 10 or 11 (it was tested only on Windows 11, and this installer was not
    tested on a clean computer)
  - Google Chrome
  - The Antigravity CLI (agy) or Claude Code, installed and signed in. The
    conversation in the side panel needs Antigravity.
  (If Node.js is missing, the installer asks before downloading and installing it.)

INSTALL OR UPDATE
  1. Extract this zip into any folder. Do not run it from inside the zip.
  2. Double-click "Install Levitate.cmd".
     If Windows warns that it protected your computer, check who gave you this file
     before you choose to run it anyway.
  3. At the end it opens Chrome at chrome://extensions. One step is by hand:
       a) Turn on "Developer mode" (top right).
       b) Click "Load unpacked" and paste the path with Ctrl+V. It is
          %LOCALAPPDATA%\Levitate\extension
       c) If the Levitate card is already there, just click its reload arrow.
  4. Restart Antigravity or Claude Code if they were open.

LATER UPDATES
  Get the zip of the new version and install it over this one. If this version has
  the update button, it is in "About Levitate", in the panel menu. Nothing is
  installed without your click.

TRY IT
    "Open example.com and tell me what the page says."

WHAT STAYS ON YOUR COMPUTER
  In %USERPROFILE%\.agy-chrome-bridge: the settings, with the pairing key, and the
  log of the agent's actions (audit.jsonl). The log hides the secrets it recognizes,
  but it can contain pieces of pages and shows what you did. DO NOT send these files
  to anyone.

UNINSTALL
  Close the agents, double-click "Uninstall Levitate.cmd", in this folder, and remove
  the extension in chrome://extensions.

PROBLEMS
  Open PowerShell and run:
      node "$env:LOCALAPPDATA\Levitate\packages\bridge\dist\src\cli.js" doctor
  It checks each part and says how to fix it. The output does not show the key, but it
  shows folders with your user name: review it before sending it to anyone.
