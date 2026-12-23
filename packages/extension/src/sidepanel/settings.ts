/**
 * Settings in three parts. Each field saves when it changes; only the key and the port, which change the
 * connection, wait for the "Save and reconnect" button.
 */
import { DEFAULT_BRIDGE_PORT, type SafetyMode, type TabGroupColor } from '@agy-chrome/shared';
import type { ImportSummary } from '../shared/backup.js';
import { connectionPatchFromForm } from '../shared/connection-settings.js';
import { isGroupTitle, type ExtensionSettings, type TextSize, type ThemeChoice, type ThemeColor } from '../shared/storage.js';
import { texts } from '../shared/texts.js';
import type { ExtensionStateSnapshot } from '../shared/ui-messages.js';
import { byId, commandLine, el, sendToBg } from './dom.js';

const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
const TABS = ['general', 'security', 'advanced'] as const;
export type SettingsTab = (typeof TABS)[number];

/**
 * Two sets of colours of the same screen: one melts into the other, unless the person asked for less motion.
 * Not for the text size: two layouts would show one over the other.
 */
function restyle(change: () => void): void {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) change();
  else document.startViewTransition(change);
}

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

export function createSettings() {
  const t = texts.settings;
  const theme = byId<HTMLSelectElement>('set-theme');
  const colors = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="theme-color"]'));
  const sizes = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="text-size"]'));
  const follow = byId<HTMLInputElement>('set-follow');
  const checkUpdates = byId<HTMLInputElement>('set-check-updates');
  const groupTitle = byId<HTMLInputElement>('set-group-title');
  const groupColor = byId<HTMLSelectElement>('set-group-color');
  const maxTabs = byId<HTMLInputElement>('set-max-tabs');
  const blocked = byId<HTMLTextAreaElement>('set-blocked');
  const sandbox = byId<HTMLInputElement>('set-sandbox');
  const turboPersist = byId<HTMLInputElement>('set-turbo-persist');
  const token = byId<HTMLInputElement>('set-token');
  const port = byId<HTMLInputElement>('set-port');
  const connection = byId<HTMLFormElement>('panel-advanced');
  const reconnect = byId<HTMLButtonElement>('btn-reconnect');
  const radios = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="safety"]'));
  const status = byId('settings-feedback');
  const grantStatus = byId('grant-status');
  const endGrant = byId<HTMLButtonElement>('btn-end-grant');
  const importFile = byId<HTMLInputElement>('import-file');
  const backupResult = byId('backup-result');
  /** Key and port the person touched and has not saved yet. */
  const edited = new Set<Field>();
  /** Writes on the way: a late state does not undo the choice. */
  let saving = 0;
  let latest: ExtensionStateSnapshot | null = null;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  function say(text: string, failed = false): void {
    clearTimeout(statusTimer);
    status.textContent = text;
    status.classList.toggle('error', failed);
    statusTimer = setTimeout(() => (status.textContent = ''), 4_000);
  }

  async function save(patch: Partial<ExtensionSettings>, done: string = t.saved): Promise<boolean> {
    saving += 1;
    const res = await sendToBg({ type: 'ui:save_settings', patch }).catch(() => ({ ok: false }));
    saving -= 1;
    say(res.ok ? done : t.saveFailed, !res.ok);
    return res.ok;
  }

  function show(tab: SettingsTab): void {
    for (const name of TABS) {
      const selected = name === tab;
      const control = byId(`tab-${name}`);
      control.setAttribute('aria-selected', String(selected));
      control.tabIndex = selected ? 0 : -1;
      byId(`panel-${name}`).classList.toggle('hidden', !selected);
    }
  }
  for (const [index, name] of TABS.entries()) {
    byId(`tab-${name}`).addEventListener('click', () => show(name));
    byId(`tab-${name}`).addEventListener('keydown', (e) => {
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      const next =
        e.key === 'Home' ? TABS[0] : e.key === 'End' ? TABS.at(-1)! : step ? TABS[(index + step + TABS.length) % TABS.length]! : null;
      if (!next) return;
      e.preventDefault();
      show(next);
      byId(`tab-${next}`).focus();
    });
  }

  // The theme applies before saving, so the screen responds right away.
  const look = () => ({
    theme: theme.value as ThemeChoice,
    themeColor: colors.find((input) => input.checked)?.value as ThemeColor | undefined,
    textSize: sizes.find((input) => input.checked)?.value as TextSize | undefined,
  });
  const showLook = (): void => {
    const { theme: choice, themeColor, textSize } = look();
    levitateApplyTheme(choice, themeColor, textSize);
  };
  for (const control of [theme, ...colors, ...sizes]) {
    control.addEventListener('change', () => {
      if (sizes.includes(control as HTMLInputElement)) showLook();
      else restyle(showLook);
      void save(look());
    });
  }
  follow.addEventListener('change', () => void save({ followActiveTab: follow.checked }));
  checkUpdates.addEventListener('change', () => void save({ checkUpdates: checkUpdates.checked }));
  groupTitle.addEventListener('change', () => {
    const title = groupTitle.value.trim() || 'Levitate';
    if (isGroupTitle(title)) return void save({ groupTitle: title });
    groupTitle.value = latest?.settings.groupTitle ?? '';
    say(t.groupNameRefused, true);
  });
  groupColor.addEventListener('change', () => void save({ groupColor: groupColor.value as TabGroupColor }));
  maxTabs.addEventListener('change', () => {
    const value = Math.min(15, Math.max(1, Math.round(Number(maxTabs.value) || 5)));
    maxTabs.value = String(value);
    void save({ maxGroupTabs: value });
  });
  blocked.addEventListener('change', () => {
    void save({ blockedDomains: blocked.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) });
  });
  sandbox.addEventListener('change', () => void save({ useSandbox: sandbox.checked }));
  turboPersist.addEventListener('change', () => void save({ turboPersist: turboPersist.checked }));
  for (const radio of radios) {
    radio.addEventListener('change', () => void save({ safetyMode: radio.value as SafetyMode }));
  }

  for (const field of [token, port]) {
    field.addEventListener('input', () => {
      edited.add(field);
      reconnect.disabled = false;
    });
  }
  byId('btn-toggle-token').addEventListener('click', (e) => {
    const hidden = token.type === 'password';
    token.type = hidden ? 'text' : 'password';
    (e.currentTarget as HTMLElement).textContent = hidden ? t.hide : t.show;
  });
  byId('token-command').append(commandLine('node packages/bridge/dist/src/cli.js token'));
  connection.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (edited.size === 0) return;
    const patch = connectionPatchFromForm({
      token: token.value,
      tokenEdited: edited.has(token),
      port: port.value,
      portEdited: edited.has(port),
      defaultPort: DEFAULT_BRIDGE_PORT,
    });
    if (await save(patch, t.reconnecting)) {
      edited.clear();
      reconnect.disabled = true;
    }
  });

  function renderGrant(): void {
    const left = Math.ceil(((latest?.grantUntil ?? 0) - Date.now()) / 1000);
    const active = left > 0;
    const text = active
      ? t.grantLeft(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`)
      : t.grantNone;
    if (grantStatus.textContent !== text) grantStatus.textContent = text;
    endGrant.classList.toggle('hidden', !active);
  }
  endGrant.addEventListener('click', () => void sendToBg({ type: 'ui:end_grants' }));
  setInterval(renderGrant, 1_000);

  function report(lines: string[], failed = false): void {
    backupResult.replaceChildren(...lines.map((line) => el('p', '', line)));
    backupResult.classList.toggle('error', failed);
    backupResult.classList.remove('hidden');
  }

  byId('btn-export').addEventListener('click', async () => {
    const res = await sendToBg<{ ok: boolean; data?: string }>({ type: 'ui:export_data' }).catch(() => null);
    if (!res?.ok || !res.data) return report([t.exportFailed], true);
    const url = URL.createObjectURL(new Blob([res.data], { type: 'application/json' }));
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    try {
      await chrome.downloads.download({ url, filename: `levitate-${new Date().toISOString().slice(0, 10)}.json` });
    } catch {
      return report([t.exportFailed], true);
    }
    report([t.exported]);
  });
  byId('btn-import').addEventListener('click', () => importFile.showPicker());
  importFile.addEventListener('change', async () => {
    const file = importFile.files?.[0];
    importFile.value = '';
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) return report([t.importTooBig], true);
    const res = await sendToBg<{ ok: boolean; error?: string; summary?: ImportSummary }>({
      type: 'ui:import_data',
      data: await file.text(),
    }).catch(() => null);
    if (!res?.ok || !res.summary) return report([res?.error || t.importFailed], true);
    const { sessions, refusedSessions, settings, skipped } = res.summary;
    const names = (keys: string[]) => keys.map((key) => (t.names as Record<string, string>)[key] ?? key).join(', ');
    report([
      t.imported(sessions),
      ...(settings.length > 0 ? [t.importedSettings(names(settings))] : []),
      ...(refusedSessions > 0 ? [t.refusedSessions(refusedSessions)] : []),
      ...(skipped.length > 0 ? [t.refusedSettings(names(skipped))] : []),
    ]);
  });

  return {
    show,
    sync(state: ExtensionStateSnapshot): void {
      latest = state;
      const s = state.settings;
      if (saving > 0) showLook();
      else levitateApplyTheme(s.theme, s.themeColor, s.textSize);
      renderGrant();
      // Without one-button update, the setting would have nothing to turn on.
      byId('field-check-updates').classList.toggle('hidden', state.update?.support !== 'ready');
      byId('ext-id-display').textContent = state.extensionId;
      /** A field the person is typing in is not replaced under them. */
      const fill = (field: Field, value: string) => {
        const typing = field === document.activeElement && !(field instanceof HTMLSelectElement);
        if (!typing && !edited.has(field) && field.value !== value) field.value = value;
      };
      fill(token, s.token);
      fill(port, String(s.bridgePort));
      if (saving > 0) return;
      fill(theme, s.theme);
      for (const input of colors) input.checked = input.value === s.themeColor;
      for (const input of sizes) input.checked = input.value === s.textSize;
      fill(groupTitle, s.groupTitle);
      fill(groupColor, s.groupColor);
      fill(maxTabs, String(s.maxGroupTabs));
      fill(blocked, s.blockedDomains.join('\n'));
      follow.checked = s.followActiveTab;
      checkUpdates.checked = s.checkUpdates;
      sandbox.checked = s.useSandbox;
      turboPersist.checked = s.turboPersist;
      for (const radio of radios) radio.checked = radio.value === s.safetyMode;
    },
  };
}
