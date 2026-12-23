/** Page pieces that more than one screen uses. */
import { texts } from '../shared/texts.js';
import type { UiToBackgroundMessage } from '../shared/ui-messages.js';

export async function sendToBg<T = { ok: boolean; error?: string }>(msg: UiToBackgroundMessage): Promise<T> {
  return (await chrome.runtime.sendMessage(msg)) as T;
}

export const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(className: string, label: string, onClick: () => void): HTMLButtonElement {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

/**
 * How long a button that approves something has to be on screen, saying the same thing in the same
 * place, before it takes a click. Longer than the usual double-click (500 ms), shorter than reading.
 */
const SETTLE_MS = 700;
const CHECK_MS = 200;
const MOVED_PX = 4;

/** When the current run of quick clicks began. The system says how many there were: `detail`. */
let runStart = 0;
/** When the panel was last uncovered: what is on it was not being read until then. */
let visibleSince = 0;
let watching = false;
const isPressKey = (e: KeyboardEvent): boolean => e.key === 'Enter' || e.key === ' ';
function watchPresses(): void {
  if (watching) return;
  watching = true;
  document.addEventListener('mousedown', (e) => {
    if (e.detail <= 1) runStart = e.timeStamp;
  }, true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) visibleSince = performance.now();
  });
  // A key that is held repeats the click of the button, which by then may say another thing.
  document.addEventListener('keydown', (e) => {
    if (e.repeat && isPressKey(e) && (e.target as Element).closest('button')) e.preventDefault();
  }, true);
}

/**
 * - `wait`: takes a click only after `SETTLE_MS`, and shows that it is waiting. For what gives permission.
 * - `now`: takes it at once. For what refuses or removes, which cannot be late.
 * - `stop`: the same, and insisting works: after the second click of a double-click, every other one counts.
 */
export type ClickRule = 'wait' | 'now' | 'stop';

/** Behind a drawer or a menu: whoever clicks there aims at what is in front, which can go away with the click. */
function isCovered(node: Element, box: DOMRect): boolean {
  const front = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  return front !== null && !node.contains(front);
}

/**
 * A click on this button must have been meant for what it says now. The rest of a double-click that
 * began before that is never taken, and with `wait` neither is a click that comes too soon.
 * Call the result each time the button is drawn, already in its place: `meaning` tells what changed.
 */
export function careful(node: HTMLButtonElement): (meaning: string, rule: ClickRule) => void {
  watchPresses();
  let meaning: string | null = null;
  let rule: ClickRule = 'now';
  let since = 0;
  let pressed: number | null = null;
  let place = new DOMRect();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const readyAt = (): number => (rule === 'wait' ? Math.max(since, visibleSince) + SETTLE_MS : since);
  // `aria-disabled`, and not `disabled`, which would take the focus of who uses the keyboard.
  const show = (): void => {
    clearTimeout(timer);
    // It showed up, or something around it changed size: who was about to click aimed at another thing.
    const now = node.getBoundingClientRect();
    const isNew = now.width > 0 && (place.width === 0 || Math.hypot(now.x - place.x, now.y - place.y) > MOVED_PX);
    place = now;
    if (rule === 'wait' && (isNew || isCovered(node, now))) since = performance.now();
    const left = readyAt() - performance.now();
    if (left > 0) node.setAttribute('aria-disabled', 'true');
    else node.removeAttribute('aria-disabled');
    if (rule === 'wait' && now.width > 0) timer = setTimeout(show, left > 0 ? Math.min(left, CHECK_MS) : CHECK_MS);
  };
  // It can be drawn before its place is on screen, as in "About" while it is closed: starts when it shows up.
  new ResizeObserver(show).observe(node);

  // Leaving with the button held and coming back is still the same press. It ends when it is released, wherever
  // that is, and only after the click it may cause.
  const release = (): void => {
    const ended = pressed;
    setTimeout(() => {
      if (pressed === ended) pressed = null;
    });
  };
  node.addEventListener('pointerdown', (e) => {
    pressed = e.timeStamp;
    window.addEventListener('pointerup', release, { once: true, capture: true });
    window.addEventListener('pointercancel', release, { once: true, capture: true });
  });
  node.addEventListener('keydown', (e) => {
    if (isPressKey(e) && !e.repeat) pressed = e.timeStamp;
  });
  node.addEventListener(
    'click',
    (e) => {
      const began = pressed ?? e.timeStamp;
      pressed = null;
      if (rule === 'wait') show();
      const meantForThis = e.detail <= 1 || runStart >= since || (rule === 'stop' && e.detail > 2);
      if (began >= readyAt() && meantForThis) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );

  return (nextMeaning, nextRule) => {
    if (nextMeaning !== meaning) {
      meaning = nextMeaning;
      rule = nextRule;
      since = performance.now();
      place = node.getBoundingClientRect();
    }
    show();
  };
}

/** Command to paste in the terminal, with the copy button. */
export function commandLine(command: string): HTMLDivElement {
  const row = el('div', 'command');
  const code = el('code', '', command);
  const copy = button('btn btn-ghost btn-xs', texts.common.copy, () => {
    void navigator.clipboard.writeText(command).then(
      () => {
        copy.textContent = texts.common.copied;
        setTimeout(() => (copy.textContent = texts.common.copy), 2_000);
      },
      () => (copy.textContent = texts.common.copyFailed)
    );
  });
  row.append(code, copy);
  return row;
}

function lookup(path: string): string {
  let value: unknown = texts;
  for (const key of path.split('.')) value = (value as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value : '';
}

/**
 * Puts into the HTML the texts in the person's language. `data-t`: content; `data-t-label`: name and
 * tooltip; `data-t-aria`: name only; `data-t-ph`: placeholder inside the field.
 */
export function applyTexts(root: ParentNode): void {
  for (const node of root.querySelectorAll<HTMLElement>('[data-t]')) node.textContent = lookup(node.dataset.t!);
  for (const node of root.querySelectorAll<HTMLElement>('[data-t-label]')) {
    node.title = lookup(node.dataset.tLabel!);
    node.setAttribute('aria-label', node.title);
  }
  for (const node of root.querySelectorAll<HTMLElement>('[data-t-aria]')) {
    node.setAttribute('aria-label', lookup(node.dataset.tAria!));
  }
  for (const node of root.querySelectorAll<HTMLInputElement>('[data-t-ph]')) {
    node.placeholder = lookup(node.dataset.tPh!);
  }
}
