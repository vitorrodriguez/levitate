# How the panel looks

A work tool that stays open beside the site all day: dense, familiar and quiet. Light, Dark and System (the default), from 320 to 560 px wide.

## Where to change it

- **Colours:** only in `packages/extension/src/sidepanel/tokens.css`. Everywhere else, `var(--role)`. `packages/extension/test/theme.test.ts` fails on a fixed colour outside that file.
- **Theme:** `packages/extension/public/theme-boot.js` sets `data-theme="light|dark"` on `<html>` before the CSS loads. The setting lives in `chrome.storage.local`; `localStorage` keeps the copy that is read when the panel opens.
- **A new role:** define it in both themes and add it to the contrast table of the test (text 4.5; icons, field borders and focus 3, over every surface where it appears).
- **Text in controls:** the panel font, 11 px at least (`0.786rem`, since the root is 14 px). `font:` with `inherit` in the middle is invalid, and the test fails on it.

## Tokens

| Token | What it is for |
| :--- | :--- |
| `--bg` | Background of the panel and the drawers |
| `--card` | Bar, message box, history and activity cards |
| `--menu` | Drop-down menu and native list |
| `--field`, `--code-bg`, `--table-bg` | Settings fields, code blocks, tables |
| `--info-bg`, `--warn-bg` | Handoff card and approval card |
| `--text`, `--text-strong` | Text; headings and bold |
| `--text-secondary` | Labels, button icons, metadata |
| `--text-muted` | Placeholder and faint detail. Only over `--bg`, `--card` and `--field` |
| `--on-fill` | Text over an accent, success or danger fill |
| `--line`, `--line-strong` | Dividers and decorative outlines |
| `--field-line` | Field border (it reaches 3:1; `--line` does not) |
| `--hover`, `--hover-strong` | Layer under the pointer; also the stripes of tables |
| `--accent`, `--accent-hover` | Main action, links, focus |
| `--accent-soft`, `--accent-line`, `--accent-ring` | Background, border and halo of the accent |
| `--lavender`, `--lavender-soft`, `--lavender-line`, `--code-inline` | Turbo, 15-minute approval, inline code |
| `--success`, `--warn`, `--danger`, with `-soft` and `-line`, and `--danger-text` | States |
| `--idle` | Status dot when off |
| `--glow-accent`, `--glow-lavender`, `--glow-end`, `--bg-clear` | Background gradient and the fade of the conversation |
| `--dot-glow`, `--shadow-card`, `--shadow-menu` | Glow of the connected dot, and shadows |

In the light theme, depth comes from white cards over a bluish background, a translucent dark-blue line and a short bluish shadow. In the dark theme, from cards lighter than the background.

## Effects

- One static radial gradient in the background (`--stage`). It reaches zero before the top of the conversation; if that edge moves down, a band shows.
- No `backdrop-filter` and no `mask-image` in the area that scrolls. The fade is two `sticky` pseudo-elements, and the conversation has its own layer (`will-change`).
- Animate only `opacity` and `transform`: `--dur-press` (150 ms) and `--dur` (180 ms), with `--ease-crit`. Colour, border and shadow change at once.
- One continuous animation: the opacity pulse (1.6 s) on the status of the message in progress. One at a time.
- `prefers-reduced-motion`: no entrance, no pulse, no shrinking on click. `prefers-reduced-transparency`: no background glow. `prefers-contrast: more`: no glow, stronger lines and faint text, per theme.
- Preference selectors in `tokens.css` need the same specificity as the themes (`:root:root`), or they lose.

## The notice inside pages

The frame, the Stop pill and the cursor drawn on the page (`packages/extension/src/background/dom-actions.ts`) still have their own fixed colours. When they move to the roles above: `--card` for the pill, `--text`, `--accent` for the frame and cursor, and `--danger` with `--on-fill` for Stop. The panel theme says nothing about someone else's site, so the pill stays dark and the outline is double (the dark theme's `--accent` plus a dark thread), to show over light and dark pages.
