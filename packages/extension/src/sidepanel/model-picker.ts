/**
 * Panel model picker: a button with the current model and a menu with families and effort levels. A menu in
 * the ARIA pattern: arrows move, Enter or space choose, Esc closes and returns focus.
 */
import type { AgyModelInfo, ModelListSource } from '@agy-chrome/shared';
import {
  EFFORTS,
  GROUPS,
  buildFamilies,
  findModel,
  idFor,
  nearestEffort,
  pushRecent,
  vanished,
  type Effort,
  type Family,
} from './model-catalog.js';
import { texts } from '../shared/texts.js';

const STORAGE_KEY = 'levitate_model_picker';
/** The local program gives up in 15 s. */
const REFRESH_TIMEOUT_MS = 20_000;

export interface ModelPicker {
  /** Id to send in the turn: '' is Automatic; `undefined` while the settings have not arrived. */
  value(): string | undefined;
  /** Name for the conversation history. */
  label(): string;
  /** Answers whether it was open. */
  close(restoreFocus: boolean): boolean;
  /** Follows the background state: saved model and connection with the local program. */
  sync(selected: string, connected: boolean): void;
  setModels(models: AgyModelInfo[], source?: ModelListSource, savedAt?: number): void;
}

export interface ModelPickerOptions {
  /** Where the button goes. */
  mount: HTMLElement;
  /** Positioned box above which the menu and the notice appear. */
  anchor: HTMLElement;
  save(id: string): Promise<unknown>;
  requestList(): Promise<{ ok: boolean } | undefined>;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createModelPicker({ mount, anchor, save, requestList }: ModelPickerOptions): ModelPicker {
  const t = texts.models;

  let models: AgyModelInfo[] = [];
  let families: Family[] = [];
  let source: ModelListSource | 'unknown' = 'unknown';
  let savedAt: number | undefined;
  let selected: string | null = null;
  /** Choice not yet saved: a late state does not undo it. */
  let pending: string | null = null;
  let effort: Effort = 'medium';
  let recent: string[] = [];
  let connected = false;
  let asked = false;
  let busy: ReturnType<typeof setTimeout> | null = null;

  const trigger = el('button', 'mp-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  const triggerText = el('span', 'mp-trigger-text');
  const caret = el('span', 'mp-caret');
  caret.setAttribute('aria-hidden', 'true');
  trigger.append(triggerText, caret);
  mount.append(trigger);

  const popover = el('div', 'mp-popover hidden');
  popover.id = 'model-menu';
  popover.setAttribute('role', 'menu');
  popover.setAttribute('aria-label', t.model);
  trigger.setAttribute('aria-controls', popover.id);

  /* The notice region is always rendered and empty: text put into a hidden element is not announced. */
  const notice = el('div', 'mp-notice');
  notice.setAttribute('role', 'status');
  const noticeText = el('span', 'mp-notice-text');
  const dismiss = el('button', 'mp-dismiss', '×');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', t.dismiss);
  dismiss.addEventListener('click', () => {
    announce('');
    trigger.focus();
  });
  notice.append(noticeText, dismiss);
  // The notice takes space in the flow, so as not to cover the approval card right above.
  anchor.prepend(notice);
  anchor.append(popover);

  function announce(text: string): void {
    notice.classList.toggle('on', text !== '');
    noticeText.textContent = text;
  }

  void chrome.storage.local.get(STORAGE_KEY).then((stored) => {
    const data = stored[STORAGE_KEY] as { effort?: unknown; recent?: unknown } | undefined;
    if (EFFORTS.includes(data?.effort as Effort)) effort = data!.effort as Effort;
    if (Array.isArray(data?.recent)) recent = data.recent.filter((r): r is string => typeof r === 'string').slice(0, 4);
    render();
  });

  function nameOf(id: string): string {
    if (!id) return t.auto;
    const found = findModel(families, id);
    if (!found) return id;
    return found.effort ? `${found.family.name} · ${t.efforts[found.effort]}` : found.family.name;
  }

  function choose(id: string): void {
    selected = id;
    pending = id;
    const level = findModel(families, id)?.effort;
    if (level) effort = level;
    recent = pushRecent(recent, id);
    void chrome.storage.local.set({ [STORAGE_KEY]: { effort, recent } });
    announce('');
    void save(id).finally(() => {
      if (pending === id) pending = null;
    });
  }

  function reconcile(): void {
    if (selected === null || source === 'unknown' || !vanished(selected, models, source)) return;
    const gone = selected;
    choose('');
    announce(t.gone(gone));
    // Menu open with focus inside: without returning it to the button, focus would fall on the page body.
    close(popover.contains(document.activeElement));
  }

  function stopBusy(): void {
    if (busy !== null) clearTimeout(busy);
    busy = null;
  }

  function refresh(): void {
    if (busy !== null) return;
    asked = true;
    const fail = () => {
      stopBusy();
      render();
    };
    busy = setTimeout(fail, REFRESH_TIMEOUT_MS);
    render();
    requestList().then((res) => {
      if (!res?.ok) fail();
    }, fail);
  }

  /* Each item has `data-key`, so focus survives when the list is redrawn. */
  function item(key: string, className: string, checked: boolean | null, onClick: () => void): HTMLButtonElement {
    const button = el('button', `mp-item ${className}`);
    button.type = 'button';
    button.tabIndex = -1;
    button.dataset.key = key;
    button.setAttribute('role', checked === null ? 'menuitem' : 'menuitemradio');
    if (checked !== null) button.setAttribute('aria-checked', String(checked));
    button.addEventListener('click', onClick);
    return button;
  }

  function pick(id: string): void {
    choose(id);
    close(true);
    render();
  }

  function group(title: string): HTMLDivElement {
    const box = el('div', 'mp-group');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', title);
    const heading = el('div', 'mp-heading', title);
    heading.setAttribute('aria-hidden', 'true');
    box.append(heading);
    return box;
  }

  function familyRow(family: Family): HTMLDivElement {
    const current = selected ? findModel([family], selected) : null;
    const row = el('div', 'mp-row');
    row.setAttribute('role', 'none');
    const level = nearestEffort(family, effort);
    // With levels, the level is what is marked; two marked on the same line would confuse the screen
    // reader.
    const name = item(`f:${family.key}`, 'mp-name', level ? null : current !== null, () => pick(idFor(family, effort)!));
    if (level && current) name.setAttribute('aria-current', 'true');
    name.textContent = family.name;
    name.title = family.name;
    if (level) name.setAttribute('aria-label', `${family.name}, ${t.effort} ${t.efforts[level]}`);
    row.append(name);
    for (const [column, e] of EFFORTS.entries()) {
      const id = family.levels[e];
      if (!id) continue;
      const chip = item(`e:${id}`, 'mp-chip', selected === id, () => pick(id));
      chip.textContent = t.efforts[e];
      chip.style.gridColumn = String(column + 2);
      chip.setAttribute('aria-label', `${family.name}, ${t.effort} ${t.efforts[e]}`);
      row.append(chip);
    }
    return row;
  }

  function statusText(): string {
    if (busy !== null && source === 'unknown') return t.loading;
    if (!connected) return t.offline;
    if (source === 'current' || source === 'unknown') return '';
    if (source === 'saved') {
      const when = savedAt
        ? new Intl.DateTimeFormat(texts.htmlLang, { dateStyle: 'short', timeStyle: 'short' }).format(savedAt)
        : '';
      return t.saved(when);
    }
    return selected ? `${t.none} ${t.keeps(nameOf(selected))}` : t.none;
  }

  function render(): void {
    // The current effort is that of the chosen model, whether the choice comes from the menu or the
    // settings.
    effort = (selected ? findModel(families, selected)?.effort : undefined) ?? effort;
    const label = selected === null ? '…' : nameOf(selected);
    triggerText.textContent = label;
    trigger.title = `${t.model}: ${label}`;
    trigger.setAttribute('aria-label', `${t.model}: ${label}`);
    if (popover.classList.contains('hidden')) return;

    const focused = (document.activeElement as HTMLElement | null)?.dataset.key;
    const hadFocus = popover.contains(document.activeElement);
    const scrollTop = popover.querySelector('.mp-scroll')?.scrollTop ?? 0;
    const scroll = el('div', 'mp-scroll');
    scroll.setAttribute('role', 'none');

    const auto = item('auto', 'mp-auto', selected === '', () => pick(''));
    auto.append(el('span', 'mp-auto-name', t.auto), el('span', 'mp-hint', t.autoHint));
    scroll.append(auto);

    const status = statusText();
    if (status) {
      const line = el('div', `mp-status${source === 'current' || busy !== null ? '' : ' warn'}`, status);
      line.setAttribute('role', 'none');
      popover.setAttribute('aria-description', status);
      scroll.append(line);
    } else {
      popover.removeAttribute('aria-description');
    }

    const used = recent.filter((id) => id !== selected && findModel(families, id)).slice(0, 3);
    if (used.length > 0) {
      const box = group(t.recent);
      const list = el('div', 'mp-recent');
      list.setAttribute('role', 'none');
      for (const id of used) {
        const button = item(`r:${id}`, 'mp-chip', false, () => pick(id));
        button.textContent = nameOf(id);
        list.append(button);
      }
      box.append(list);
      scroll.append(box);
    }

    for (const id of GROUPS) {
      const members = families.filter((f) => f.group === id);
      if (members.length === 0) continue;
      const box = group(t.groups[id]);
      box.append(...members.map(familyRow));
      scroll.append(box);
    }

    const again = item('refresh', 'mp-refresh', null, refresh);
    again.textContent = busy !== null ? t.refreshing : t.refresh;
    again.setAttribute('aria-disabled', String(busy !== null));
    popover.replaceChildren(scroll, again);
    scroll.scrollTop = scrollTop;
    if (hadFocus) focusKey(focused);
    else roveTo(checkedItem());
  }

  const items = (): HTMLButtonElement[] => Array.from(popover.querySelectorAll<HTMLButtonElement>('.mp-item'));
  const checkedItem = (): HTMLButtonElement | undefined =>
    popover.querySelector<HTMLButtonElement>('.mp-chip[aria-checked="true"]') ??
    popover.querySelector<HTMLButtonElement>('[aria-checked="true"]') ??
    items()[0];

  /** Only one item enters the Tab order; the arrows move that place. */
  function roveTo(target: HTMLButtonElement | undefined): void {
    for (const button of items()) button.tabIndex = button === target ? 0 : -1;
  }

  function focusItem(target: HTMLButtonElement | undefined): void {
    roveTo(target);
    target?.focus();
  }

  function focusKey(key: string | undefined): void {
    focusItem(items().find((b) => b.dataset.key === key) ?? checkedItem());
  }

  function open(where: 'checked' | 'last' = 'checked'): void {
    const top = anchor.getBoundingClientRect().top;
    popover.style.maxHeight = `${Math.max(120, top - 52)}px`;
    announce('');
    popover.classList.remove('hidden');
    trigger.setAttribute('aria-expanded', 'true');
    render();
    focusItem(where === 'last' ? items().at(-1) : checkedItem());
    popover.querySelector('[tabindex="0"]')?.scrollIntoView({ block: 'nearest' });
    // Each opening checks a list that is not the current one.
    if (connected && source !== 'current') refresh();
  }

  function close(restoreFocus: boolean): boolean {
    if (popover.classList.contains('hidden')) return false;
    popover.classList.add('hidden');
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus();
    return true;
  }

  /** Up and down change line keeping the column; left and right move within it. */
  function move(key: string): void {
    const rows: HTMLButtonElement[][] = [];
    let lastRow: Element | null = null;
    for (const button of items()) {
      const row = button.closest('.mp-row, .mp-recent');
      if (row && row === lastRow) rows.at(-1)!.push(button);
      else rows.push([button]);
      lastRow = row;
    }
    const active = document.activeElement as HTMLButtonElement;
    const at = rows.findIndex((r) => r.includes(active));
    if (at < 0) return focusItem(checkedItem());
    const row = rows[at]!;
    const column = row.indexOf(active);
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const step = key === 'ArrowRight' ? 1 : -1;
      return focusItem(row[(column + step + row.length) % row.length]);
    }
    const next =
      key === 'Home' ? 0 : key === 'End' ? rows.length - 1 : (at + (key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
    const target = rows[next]!;
    // In family lines the column is the level; on the name, stays on the name.
    const level = active.style.gridColumn;
    focusItem(
      (level && target.find((b) => b.style.gridColumn === level)) || target[Math.min(column, target.length - 1)]
    );
    (document.activeElement as HTMLElement).scrollIntoView({ block: 'nearest' });
  }

  trigger.addEventListener('click', () => {
    if (popover.classList.contains('hidden')) open();
    else close(true);
  });
  trigger.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    open(e.key === 'ArrowUp' ? 'last' : 'checked');
  });
  popover.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      // Focus returns to the button before Tab follows the page order.
      close(true);
    } else if (/^(Arrow(Up|Down|Left|Right)|Home|End)$/.test(e.key)) {
      e.preventDefault();
      move(e.key);
    }
  });
  document.addEventListener('pointerdown', (e) => {
    const target = e.target as Node;
    if (!popover.contains(target) && !trigger.contains(target)) close(false);
  });
  // Keyboard activation elsewhere in the panel does not go through the pointer.
  document.addEventListener('focusin', (e) => {
    const target = e.target as Node;
    if (!popover.contains(target) && !trigger.contains(target)) close(false);
  });

  render();

  return {
    value: () => selected ?? undefined,
    label: () => nameOf(selected ?? ''),
    close,
    sync(saved, isConnected) {
      const changed = isConnected !== connected;
      connected = isConnected;
      const next = pending ?? saved;
      if (!changed && next === selected) return;
      selected = next;
      if (!connected) {
        asked = false;
        stopBusy();
        // A list received before the drop is no longer proof of what exists now.
        if (source === 'current') source = 'saved';
      } else if (!asked) {
        refresh();
      }
      reconcile();
      render();
    },
    setModels(list, from, at) {
      stopBusy();
      asked = true;
      // An old local program does not say the source, and its list could be made up.
      source = from ?? (list.length > 0 ? 'saved' : 'none');
      models = list;
      families = buildFamilies(list);
      savedAt = at;
      reconcile();
      render();
    },
  };
}
