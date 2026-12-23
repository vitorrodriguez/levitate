/**
 * Extension and server on the same version. The update replaces the files on disk, and Chrome goes on with
 * the old extension in memory until someone reloads it: here it finds out which of the two fell behind and
 * reloads carrying what Chrome would erase.
 */
import { compareVersions } from '@agy-chrome/shared';
import type { LinkStatus } from '../shared/ui-messages.js';

const TICKET_KEY = 'levitate_update_reload';
const CARRY_KEY = 'levitate_update_carry';
const TICKET_MS = 10 * 60_000;
/** Reloading takes a second. Past this, Chrome closed in the middle, and the session was another one. */
const CARRY_MS = 2 * 60_000;
/** The token fetch intervals restart: server and extension are different ones. */
const NOT_CARRIED = new Set(['levitate_native_pairing']);

const fresh = (at: unknown, ms: number): boolean => typeof at === 'number' && Math.abs(Date.now() - at) < ms;

/** Version of the files on disk. `getManifest` says the one in memory. */
export async function readDiskVersion(): Promise<string | null> {
  try {
    const res = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' });
    const { version } = (await res.json()) as { version?: unknown };
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/**
 * Which one fell behind. `null` with different versions: neither reloading nor restarting solves it,
 * because the extension came from another folder.
 */
export function chooseFix(input: {
  own: string;
  disk: string | null;
  server: string | null;
  /** The server speaks another protocol version, and so did not even say its own. */
  refused: boolean;
  /** The Chrome program has already said that the running server is that of the installed version. */
  serverIsCurrent: boolean;
}): { mismatch: boolean; fix: LinkStatus['fix'] } {
  const { own, disk, server, refused, serverIsCurrent } = input;
  if (disk && disk !== own) return { mismatch: true, fix: 'reload' };
  if (!refused && (!server || server === own)) return { mismatch: false, fix: undefined };
  const older = server ? compareVersions(server, own) < 0 : true;
  return { mismatch: true, fix: older && !serverIsCurrent ? 'restart' : undefined };
}

/** The swap started, at the person's request: the next connection may reload the extension once. */
export const allowReload = (): Promise<void> => chrome.storage.local.set({ [TICKET_KEY]: Date.now() });
export const forgetReload = (): Promise<void> => chrome.storage.local.remove(TICKET_KEY);

export async function reloadExtension(): Promise<void> {
  const all = await chrome.storage.session.get(null).catch(() => ({}));
  const data = Object.fromEntries(Object.entries(all).filter(([key]) => !NOT_CARRIED.has(key)));
  // No space to carry it, reload anyway: a draft is lost, not the history.
  await chrome.storage.local.set({ [CARRY_KEY]: { at: Date.now(), data } }).catch(() => {});
  chrome.runtime.reload();
}

/**
 * Reloads if it was the person who asked for the swap and the files are already different. Once per
 * request.
 */
export async function reloadIfAllowed(disk: string | null): Promise<boolean> {
  if (!disk || disk === chrome.runtime.getManifest().version) return false;
  const ticket = (await chrome.storage.local.get(TICKET_KEY))[TICKET_KEY];
  await forgetReload();
  if (!fresh(ticket, TICKET_MS)) return false;
  await reloadExtension();
  return true;
}

/** Restores drafts, each window's conversation and the session's Turbo, which Chrome erases on reload. */
async function restoreSession(): Promise<void> {
  const carried = (await chrome.storage.local.get(CARRY_KEY))[CARRY_KEY] as { at?: unknown; data?: object } | undefined;
  if (!carried) return;
  await chrome.storage.local.remove(CARRY_KEY);
  if (fresh(carried.at, CARRY_MS) && carried.data) await chrome.storage.session.set(carried.data);
}

/** Whoever reads `storage.session` on startup waits for this. */
export const sessionReady: Promise<void> = restoreSession().catch(() => {});
