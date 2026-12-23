# Contributing

Issues and pull requests are welcome. English is preferred; Portuguese is fine too.

## Where help is needed

Three things matter most. You do not need to finish one to help: a clear report of what happened is already a good start.

**1. Mac and Linux.** Levitate has only been tested on Windows.

- *Good start:* run `npm ci`, `npm run check`, then `node packages/bridge/dist/src/cli.js setup` and `doctor`, and open an issue with what worked and what did not. Remove your user name from the paths.
- Registering the program in Chrome is written for both systems, in `packages/bridge/src/native-host-install.ts`, but was never tried there.
- Starting with the system exists only on Windows, in `packages/bridge/src/autostart.ts`. On the others, `setup` only prints what to add by hand.
- The installer and the uninstaller are PowerShell: `scripts/release/install.ps1` and `scripts/release/uninstall.ps1`. The update button works only with that package, which `packages/bridge/src/update-package.ts` checks.

**2. An easier way to install.** Today it takes commands in PowerShell, and loading the extension by hand.

- *Good start:* follow the README on a computer that never had Levitate and write down every point where you stopped or had doubts.
- The steps are in `packages/bridge/src/setup.ts`. If you have an idea for a simpler path, open an issue before writing it.

**3. Security.** There has been no independent review. If you work with cybersecurity, this is where you can help the most.

- *Good start:* read the [residual risks](SECURITY.md#residual-risks), then run `npm run test:security` and try to get past one rule: the tab group, the approval request or the hiding of passwords. The code map lists [the files that enforce them](docs/CODE_MAP.md).
- Found a flaw? Use GitHub's private report, never a public issue. See [Reporting a vulnerability](SECURITY.md#reporting-a-vulnerability).

## Set up

You need Node.js 20 or newer. CI uses version 22.

```bash
npm ci
npm run check
```

In Windows PowerShell, use `npm.cmd` instead of `npm`. `check` builds the three packages, checks the types and runs the unit tests. It does not touch an installed Levitate.

## Live tests

They drive a real test browser in a lab with its own port, folder and profile, so your installation is left alone. Install the browser once with `npx playwright install chromium`, run `npm run build`, and then:

| Command | What it covers |
| :--- | :--- |
| `npm run test:pilot` | The tools, from end to end. |
| `npm run test:security` | Hostile pages against the approval, masking and isolation rules. |
| `npm run test:focus` | The agent never takes your tab or window. |
| `npm run test:panel` | The side panel, with a scripted agent. |
| `npm run test:performance` | Waiting time, number of calls and choice of target. |
| `npm run test:pairing` | Pairing through Chrome. Windows only. |
| `npm run test:update` | The update, with a crash at every step. Windows only. |

These have only been run on Windows. `npm run test:stress` is different: it uses the real `agy`, your account and your installation. Run it only if that is what you want.

## Proposing a change

1. For anything large, open an issue first.
2. Read [AGENTS.md](AGENTS.md) for the technical rules and [docs/DECISIONS.md](docs/DECISIONS.md) for what was already decided and why.
3. A change in behaviour comes with a test that fails without it.
4. A new file goes into [docs/CODE_MAP.md](docs/CODE_MAP.md). `check` tells you if you forgot.
5. If the agent can do something new, or something new leaves the computer, update [SECURITY.md](SECURITY.md), [PRIVACY.md](PRIVACY.md) and [docs/WARNINGS.md](docs/WARNINGS.md).
6. Keep personal data out: no tokens, `audit.jsonl`, paths from your computer or screenshots of real sites, in tests and images too. Use invented data and `.example` domains.

Code written with AI is welcome. Whoever opens the pull request answers for it, so read it and test it first.

Found a security problem? Do not open a public issue. See [Reporting a vulnerability](SECURITY.md#reporting-a-vulnerability).

By contributing, you agree to release your work under the project's [MIT license](LICENSE) and to follow the [code of conduct](CODE_OF_CONDUCT.md).
