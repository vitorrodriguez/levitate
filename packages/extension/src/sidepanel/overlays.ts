/**
 * Drawers and "⋯" menu. An open drawer makes the rest of the panel inert, traps Tab and returns focus to
 * whatever opened it when it closes. The menu moves with the arrows.
 */
import { byId } from './dom.js';

export type DrawerName = 'history' | 'activity' | 'settings' | 'about';

const NAMES: readonly DrawerName[] = ['history', 'activity', 'settings', 'about'];
const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select, textarea, a[href], summary, [tabindex="0"]';

export function createOverlays(onOpen: (name: DrawerName) => void) {
  const drawer = (name: DrawerName) => byId(`drawer-${name}`);
  const behind = [document.querySelector<HTMLElement>('.topbar')!, document.querySelector<HTMLElement>('main')!];
  const menu = byId('menu-popover');
  const menuBtn = byId<HTMLButtonElement>('btn-menu');
  let current: DrawerName | null = null;
  let opener: HTMLElement | null = null;

  const items = (): HTMLButtonElement[] =>
    Array.from(menu.querySelectorAll<HTMLButtonElement>('.menu-item:not(.hidden)'));

  /** Like `close`, answers whether it was open. */
  function closeMenu(restoreFocus = false): boolean {
    if (menu.classList.contains('hidden')) return false;
    menu.classList.add('hidden');
    menuBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) menuBtn.focus();
    return true;
  }

  function openMenu(at: 'first' | 'last' = 'first'): void {
    menu.classList.remove('hidden');
    menuBtn.setAttribute('aria-expanded', 'true');
    items().at(at === 'first' ? 0 : -1)?.focus();
  }

  function close(restoreFocus = true): boolean {
    if (!current) return false;
    const node = drawer(current);
    // A text field only reports the change when it loses focus: without this, Esc would lose what was
    // typed.
    if (node.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    node.classList.add('hidden');
    current = null;
    for (const part of behind) part.inert = false;
    if (restoreFocus) opener?.focus();
    opener = null;
    return true;
  }

  function open(name: DrawerName, from?: HTMLElement): void {
    const back = from ?? (menu.contains(document.activeElement) ? menuBtn : (document.activeElement as HTMLElement));
    closeMenu();
    close(false);
    current = name;
    opener = back;
    const node = drawer(name);
    node.classList.remove('hidden');
    for (const part of behind) part.inert = true;
    onOpen(name);
    node.querySelector<HTMLElement>('.drawer-close')!.focus();
  }

  menuBtn.addEventListener('click', () => (menu.classList.contains('hidden') ? openMenu() : closeMenu()));
  menuBtn.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    openMenu(e.key === 'ArrowDown' ? 'first' : 'last');
  });
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') return closeMenu(true);
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? -1 : null;
    if (next === null) return;
    e.preventDefault();
    list[(next + list.length) % list.length]?.focus();
  });
  document.addEventListener('click', (e) => {
    const target = e.target as Node;
    if (!menu.contains(target) && !menuBtn.contains(target)) closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!menu.classList.contains('hidden')) closeMenu(true);
      else close();
    } else if (e.key === 'Tab' && current) {
      const list = Array.from(drawer(current).querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (node) => node.tabIndex >= 0 && node.offsetParent !== null
      );
      const edge = e.shiftKey ? list[0] : list.at(-1);
      if (document.activeElement !== edge && drawer(current).contains(document.activeElement)) return;
      e.preventDefault();
      (e.shiftKey ? list.at(-1) : list[0])?.focus();
    }
  });
  for (const name of NAMES) {
    drawer(name).querySelector('.drawer-close')!.addEventListener('click', () => close());
  }

  return { open, close, closeMenu, current: () => current };
}
