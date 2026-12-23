# How Levitate looks

A work tool that stays open beside the site all day: dense, familiar and quiet. One idea runs through all of it: **a yellow square is the agent, and the line under it is the ground.** The square floats while the agent works and rests when it stops. It is in the name, in the steps, in the approval card, on the page and in the icon.

## The rules that hold it together

- **Yellow (`--agent`) is the agent and nothing else.** Never a decoration, never a button, never text. It is the same in the three colours of the panel and on the page.
- **Grey and one accent do the rest.** The main action is dark on light and light on dark, or the colour the person chose.
- **Orange (`--warn`) is for what asks for care, red (`--danger`) for errors, refusals and what deletes.** Neither is used to call attention to anything else. Turbo has the soft yellow behind it: there, the agent acts alone.
- **A state is never only a colour.** There is always a word or a shape with it.
- **Text says what happened, in plain words.** The text of the panel lives in `packages/extension/src/shared/texts.ts`, in English and Portuguese.

## Where to change it

- **Colours:** only in `packages/extension/src/sidepanel/tokens.css`. Everywhere else, `var(--role)`.
- **Sizes, corners and times:** at the top of `packages/extension/src/sidepanel/styles.css`.
- **Theme, colour and text size:** `packages/extension/public/theme-boot.js` sets `data-theme` (`light`, `dark`), `data-hue` (`signal`, `bottle`, `plum`) and `data-text` (`compact`, `normal`, `large`) on `<html>` before the CSS loads. The setting lives in `chrome.storage.local`; `localStorage` keeps the copy that is read when the panel opens.
- **A new role:** define it in both themes and add it to the contrast table of the test (text 4.5; icons, field borders and focus 3, over every surface where it appears).
- **The icon:** `scripts/generate-icons.mjs` draws the three sizes. No image editor.

`packages/extension/test/theme.test.ts` checks most of this page: contrast in every colour and theme, no colour outside `tokens.css`, the corners, the sizes, the weights and what may be animated. `npm run test:panel` opens every screen in Chromium at 320, 360 and 560 px, with the three text sizes and with 200% zoom.

## Colours

| Token | What it is for |
| :--- | :--- |
| `--bg`, `--card`, `--menu` | Background; cards and message box; menus |
| `--field`, `--code-bg`, `--table-bg`, `--info-bg` | Fields, code, tables, handoff card |
| `--text`, `--text-strong` | Text; headings and bold |
| `--text-secondary`, `--text-muted` | Labels and details; placeholder |
| `--on-fill` | Text over an accent, success or danger fill |
| `--line`, `--line-strong`, `--field-line` | Dividers; outlines; field border (it reaches 3:1, `--line` does not) |
| `--hover`, `--hover-strong` | Layer under the pointer; also the stripes of tables |
| `--accent`, with `-hover`, `-soft`, `-line` and `-ring` | Main action, links, focus. Changes with the colour chosen |
| `--agent`, with `-edge`, `-soft` and `-line` | The agent. `-edge` is the outline that makes it reach 3:1 on light |
| `--success`, `--warn`, `--danger`, with `-soft` and `-line`; `--warn-bg`, `--danger-text` | States |
| `--idle` | Status when off |
| `--wash`, `--wash-end`, `--bg-clear` | The light gradient at the top, and the fade of the conversation |
| `--swatch-signal`, `--swatch-bottle`, `--swatch-plum` | The three samples in the settings |
| `--shadow-card`, `--shadow-menu` | Shadows |

## Type and shape

- **Schibsted Grotesk**, in the extension (`packages/extension/public/fonts`, with its licence, OFL). Nothing is downloaded. On the page the notice uses the font of the system: offering ours to the sites would let any of them find out that the extension is there.
- Five sizes, `--fs-meta` to `--fs-hero`, all in `rem`, so that the text size chosen in the settings moves everything. Three weights: 400, 600 and 700.
- Three corners: 4 px for marks, 8 px for controls, 12 px for what floats.

## Movement

- Only `opacity` and `transform` move, for 150 ms (`--dur-press`) or 180 ms (`--dur`), with `--ease-crit`. Colour, border and shadow change at once.
- One continuous movement: the square, floating while the agent works. One at a time.
- No blur and no mask in the area that scrolls.
- `prefers-reduced-motion`: the square is lifted, but still, and nothing slides. `prefers-reduced-transparency`: no gradient at the top. `prefers-contrast: more`: stronger lines and text.
- Preference selectors in `tokens.css` need more specificity than the themes (`:root:root:root`), or they lose.

## On the page

A thin frame, a glow that breathes, a pointer with a short trail, and a notice with the action, how far the batch has gone and Stop. All of it is in `packages/extension/src/background/dom-actions.ts`.

- It has fixed colours, the yellow and the dark theme, whatever the page is. Each piece has a light and a dark outline, so one of the two always stands out.
- **The page can read it.** So it never says which field, what was typed, the name of the agent or that an approval is being waited for. Only the panel says those.
- It moves only while something is being done: 10 seconds after the last action the page is still again.
- It never takes the focus from the field.
