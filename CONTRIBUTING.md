# Contributing

Issues and pull requests are welcome. English is preferred; Portuguese is fine too.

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
