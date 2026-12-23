/**
 * New version: the discreet notice at the top and the "About" box, where the button is. What checks,
 * downloads and swaps is the server; here it only asks and shows. Without `state.update`, nothing appears.
 */
import type { UpdateState } from '@agy-chrome/shared';
import { texts } from '../shared/texts.js';
import type { ExtensionStateSnapshot, UiToBackgroundMessage } from '../shared/ui-messages.js';
import { button, byId, careful, commandLine, el, sendToBg } from './dom.js';

const SEEN_KEY = 'levitate_update_seen';
/** The result of a swap stops being news after a day. */
const RESULT_MS = 24 * 60 * 60_000;
/** The server limits it to one check a day; this only covers a panel left open for days. */
const RECHECK_MS = 6 * 60 * 60_000;

const CANCELLABLE = new Set<UpdateState['phase']>(['downloading', 'verifying', 'waiting']);

const recentResult = (update: UpdateState) =>
  update.result && Date.now() - update.result.at < RESULT_MS ? update.result : undefined;

/**
 * Permissions the new version asks for and the current one does not have. Chrome does not warn whoever
 * loaded the folder.
 */
function newPermissions(update: UpdateState): string[] {
  const { permissions = [], host_permissions = [], optional_permissions = [] } = chrome.runtime.getManifest();
  const known = new Set<string>([...permissions, ...host_permissions, ...optional_permissions]);
  return (update.available?.permissions ?? []).filter((name) => !known.has(name));
}

/** One line: what is new and the name of the one already dismissed. */
function noticeOf(update: UpdateState): { key: string; text: string; action: string; failed?: boolean } | null {
  const t = texts.update;
  const { phase, available, support } = update;
  if (support !== 'ready') return null;
  if (phase !== 'idle' && phase !== 'checking') return { key: '', text: t.phases[phase], action: t.follow };
  const result = recentResult(update);
  if (update.error && update.error !== 'nothing' && available) {
    return { key: `e:${update.error}`, text: t.failed, action: t.seeWhy, failed: true };
  }
  if (result) {
    const failed = result.kind === 'failed';
    const text = failed ? t.failed : result.kind === 'updated' ? t.updated(result.to) : t.rolledBack(result.to);
    // After the swap "About" no longer lists what is new: only the result and the button to go back.
    return { key: `r:${result.at}`, text, action: failed ? t.seeWhy : t.details, failed };
  }
  return available ? { key: `v:${available.version}`, text: t.available(available.version), action: t.see } : null;
}

export function createUpdate(notice: HTMLElement, openAbout: () => void) {
  const t = texts.update;
  const panel = el('section', 'update');
  panel.setAttribute('aria-live', 'polite');
  const menuItem = byId('menu-about');
  let state: ExtensionStateSnapshot | null = null;
  let seen: string[] = [];
  let shownNotice = '';
  let shownPanel = '';
  let asked = false;

  void chrome.storage.local.get(SEEN_KEY).then((stored) => {
    const value: unknown = stored[SEEN_KEY];
    if (Array.isArray(value)) seen = value.map(String);
    render();
  });

  const send = (msg: UiToBackgroundMessage): void => void sendToBg(msg).catch(() => {});
  /** The panel is redrawn at each answer, and this button can take the place of "check for updates". */
  const permission = (label: string, className: string, msg: UiToBackgroundMessage): HTMLButtonElement => {
    const node = button(className, label, () => send(msg));
    queueMicrotask(() => careful(node)(label, 'wait'));
    return node;
  };

  function dismiss(key: string): void {
    seen = [...seen.filter((other) => other !== key), key].slice(-6);
    void chrome.storage.local.set({ [SEEN_KEY]: seen });
    render();
  }

  function renderNotice(update: UpdateState | undefined): void {
    const item = update ? noticeOf(update) : null;
    const { available } = update ?? {};
    // Whoever went back from a version, or could not install it, already knows it exists.
    const known = update?.result && [update.result.from, update.result.to].includes(available?.version ?? '');
    const hidden = !item || seen.includes(item.key) || (item.key.startsWith('v:') && known);
    menuItem.textContent = available && update?.support === 'ready' ? t.menu(available.version) : texts.menu.about;
    const key = hidden ? '' : JSON.stringify(item);
    if (key === shownNotice) return;
    shownNotice = key;
    notice.classList.toggle('hidden', hidden);
    if (hidden) return notice.replaceChildren();
    notice.classList.toggle('failed', item.failed === true);
    const open = button('update-open', '', openAbout);
    open.append(el('span', 'update-text', item.text), el('span', 'update-action', item.action));
    notice.replaceChildren(open);
    if (!item.key) return;
    const close = button('icon-btn-sm update-close', '×', () => dismiss(item.key));
    close.title = t.dismiss;
    close.setAttribute('aria-label', t.dismiss);
    notice.append(close);
  }

  function availableBox(update: UpdateState): HTMLElement[] {
    const { available } = update;
    if (!available) return [];
    const notes = el('ul', 'update-notes');
    for (const line of available.notes[texts.htmlLang === 'pt-BR' ? 'pt' : 'en']) notes.append(el('li', '', line));
    const asks = newPermissions(update);
    return [
      el('h3', 'update-title', t.available(available.version)),
      ...(notes.childElementCount > 0 ? [notes] : []),
      ...(asks.length > 0 ? [el('p', 'approval-note strong', t.permissions(asks.join(', ')))] : []),
      el('p', 'hint', t.hint),
      permission(t.install(available.version), 'btn btn-primary', { type: 'ui:update_install' }),
    ];
  }

  function progressBox(update: UpdateState): HTMLElement[] {
    const label = el('p', '', t.phases[update.phase as keyof typeof t.phases]);
    label.id = 'update-phase';
    const bar = el('progress', 'update-bar');
    bar.setAttribute('aria-labelledby', label.id);
    if (update.phase === 'downloading') bar.value = update.progress ?? 0;
    const cancel = button('btn btn-ghost', t.cancel, () => send({ type: 'ui:update_cancel' }));
    return [label, bar, ...(CANCELLABLE.has(update.phase) ? [cancel] : [])];
  }

  function outcome(update: UpdateState): HTMLElement[] {
    const box = (text: string, detail: string, failed: boolean) => {
      const node = el('div', failed ? 'feedback error' : 'feedback');
      node.append(el('p', '', text), ...(detail ? [el('p', '', detail)] : []));
      return [node];
    };
    if (update.error) return box(t.errors[update.error], update.error === 'nothing' ? '' : t.stays(update.current), true);
    const result = recentResult(update);
    if (!result) return [];
    if (result.kind === 'updated') return box(t.updated(result.to), '', false);
    if (result.kind === 'rolled_back') return box(t.rolledBack(result.to), '', false);
    return box(t.errors[result.error ?? 'unknown'], t.stays(update.current), true);
  }

  function renderPanel(update: UpdateState | undefined): void {
    const { progress: _progress, ...rest } = update ?? {};
    const key = JSON.stringify(update ? rest : null);
    // Download progress only moves the bar: rebuilding the box would take focus from the button.
    if (key === shownPanel) {
      const bar = panel.querySelector('progress');
      if (bar && update?.phase === 'downloading') bar.value = update.progress ?? 0;
      return;
    }
    shownPanel = key;
    const focused = panel.contains(document.activeElement);
    panel.classList.toggle('hidden', !update);
    if (!update) return panel.replaceChildren();
    if (update.support === 'clone') {
      const steps = ['git pull', 'npm.cmd ci', 'npm.cmd run build', 'node packages/bridge/dist/src/cli.js setup --restart-daemon'];
      return panel.replaceChildren(el('p', 'hint', t.clone), ...steps.map(commandLine), el('p', 'hint', t.cloneAfter));
    }

    const working = update.phase !== 'idle';
    const parts = working ? progressBox(update) : [...outcome(update), ...availableBox(update)];
    if (!working) {
      const row = el('div', 'button-row update-more');
      if (!update.available) {
        const checked = update.lastCheckAt ? new Date(update.lastCheckAt).toLocaleString(texts.htmlLang, { dateStyle: 'short', timeStyle: 'short' }) : '';
        if (asked && !update.error) parts.push(el('p', '', t.latest));
        if (checked) parts.push(el('p', 'hint', t.checked(checked)));
        row.append(
          button('btn btn-ghost', t.check, () => {
            asked = true;
            send({ type: 'ui:update_check', reason: 'asked' });
          })
        );
      }
      const { previous } = update;
      if (previous) {
        row.append(permission(t.back(previous), 'btn btn-ghost', { type: 'ui:update_rollback' }));
      }
      if (row.childElementCount > 0) parts.push(row);
      if (previous) parts.push(el('p', 'hint', t.backHint));
    }
    panel.replaceChildren(...parts);
    if (focused) panel.querySelector<HTMLElement>('button')?.focus();
  }

  function render(): void {
    if (!state) return;
    renderNotice(state.update);
    renderPanel(state.update);
  }

  const checkAlone = (reason: 'auto' | 'about'): void => {
    if (state?.settings.checkUpdates) send({ type: 'ui:update_check', reason });
  };
  setInterval(() => checkAlone('auto'), RECHECK_MS);

  let started = false;
  return {
    /** The box "About" puts in its place. */
    panel,
    update(next: ExtensionStateSnapshot): void {
      state = next;
      render();
      if (started) return;
      started = true;
      checkAlone('auto');
    },
    aboutOpened(): void {
      asked = false;
      checkAlone('about');
    },
  };
}
