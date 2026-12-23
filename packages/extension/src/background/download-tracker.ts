import { DownloadAttribution, type DownloadWindowKind } from './download-attribution.js';
import { fromPage } from './egress.js';
import { groupMembers } from './group-members.js';
import { networkTracker } from './network-tracker.js';

function extractBaseName(fullPath: string): string {
  const clean = fullPath.replace(/\\/g, '/');
  return clean.split('/').pop() || fullPath;
}

const attribution = new DownloadAttribution((urls) => networkTracker.tabThatRequested(urls));
/** Owner of each accepted download. Stays out of what is returned to the agent. */
const ownerByDownload = new Map<number, number>();

groupMembers.subscribe({
  onLeave: (tabId) => {
    attribution.forgetTab(tabId);
    for (const [id, owner] of [...ownerByDownload]) {
      if (owner !== tabId) continue;
      ownerByDownload.delete(id);
      const idx = recentDownloads.findIndex((d) => d.id === id);
      if (idx >= 0) recentDownloads.splice(idx, 1);
    }
  },
});

/** Marks an action of ours on the tab, to recognize downloads that Chrome links to no tab. */
export function beginDownloadAction(
  tabId: number,
  tabUrl: string | undefined,
  kind: DownloadWindowKind = 'action'
): () => void {
  return attribution.beginAction(tabId, tabUrl, kind);
}

export interface TrackedDownloadInfo {
  id: number;
  filename: string;
  path: string;
  bytes: number;
  state: 'in_progress' | 'complete' | 'interrupted';
  mime?: string;
  startedAt: number;
  endedAt?: number;
  error?: string;
}

const MAX_TRACKED_DOWNLOADS = 30;
const recentDownloads: TrackedDownloadInfo[] = [];
let started = false;

function upsertDownload(item: chrome.downloads.DownloadItem): TrackedDownloadInfo {
  const fullPath = item.filename || '';
  const baseName = fullPath ? extractBaseName(fullPath) : `download-${item.id}`;
  const state: TrackedDownloadInfo['state'] =
    item.state === 'complete'
      ? 'complete'
      : item.state === 'interrupted'
        ? 'interrupted'
        : 'in_progress';
  const existing = recentDownloads.find((d) => d.id === item.id);
  const now = Date.now();
  if (existing) {
    if (fullPath) {
      existing.path = fullPath;
      existing.filename = baseName;
    }
    if (typeof item.totalBytes === 'number' && item.totalBytes > 0) {
      existing.bytes = item.totalBytes;
    } else if (typeof item.bytesReceived === 'number' && item.bytesReceived > existing.bytes) {
      existing.bytes = item.bytesReceived;
    }
    existing.state = state;
    if (item.mime) existing.mime = item.mime;
    if (state !== 'in_progress' && !existing.endedAt) {
      existing.endedAt = now;
    }
    if (item.error) existing.error = item.error;
    return existing;
  }

  const entry: TrackedDownloadInfo = {
    id: item.id,
    filename: baseName,
    path: fullPath,
    bytes:
      typeof item.totalBytes === 'number' && item.totalBytes > 0
        ? item.totalBytes
        : item.bytesReceived || 0,
    state,
    ...(item.mime ? { mime: item.mime } : {}),
    startedAt: item.startTime ? Date.parse(item.startTime) || now : now,
    ...(state !== 'in_progress' ? { endedAt: now } : {}),
    ...(item.error ? { error: item.error } : {}),
  };
  recentDownloads.unshift(entry);
  for (const dropped of recentDownloads.splice(MAX_TRACKED_DOWNLOADS)) {
    ownerByDownload.delete(dropped.id);
  }
  return entry;
}

export function startDownloadTracker(): void {
  if (started || typeof chrome === 'undefined' || !chrome.downloads) return;
  started = true;

  chrome.downloads.onCreated.addListener((item) => {
    const owner = attribution.ownerTab(item);
    if (owner === null) return; // download from another tab: not even stored
    ownerByDownload.set(item.id, owner);
    upsertDownload(item);
  });

  chrome.downloads.onChanged.addListener((delta) => {
    if (!ownerByDownload.has(delta.id)) return;
    const existing = recentDownloads.find((d) => d.id === delta.id);
    if (existing) {
      if (delta.filename?.current) {
        existing.path = delta.filename.current;
        existing.filename = extractBaseName(delta.filename.current);
      }
      if (delta.state?.current) {
        const st = delta.state.current;
        existing.state =
          st === 'complete' ? 'complete' : st === 'interrupted' ? 'interrupted' : 'in_progress';
        if (existing.state !== 'in_progress') {
          existing.endedAt = Date.now();
        }
      }
      if (delta.error?.current) {
        existing.error = delta.error.current;
      }
      if (delta.mime?.current) {
        existing.mime = delta.mime.current;
      }
      void chrome.downloads.search({ id: delta.id }).then((items) => {
        if (items[0]) upsertDownload(items[0]);
      }).catch(() => {});
    }
  });
}

export function getRecentDownloadsSince(sinceTs: number): TrackedDownloadInfo[] {
  return recentDownloads
    .filter((d) => d.startedAt >= sinceTs - 500 || (typeof d.endedAt === 'number' && d.endedAt >= sinceTs))
    .map((d) => ({ ...d }));
}

export async function waitForDownload(
  sinceTs: number,
  timeoutMs: number,
  isAborted: () => boolean
): Promise<{ ok: boolean; download?: TrackedDownloadInfo; error?: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isAborted()) {
      return { ok: false, error: 'Download wait aborted by user.' };
    }
    // Only downloads already recognized as ours are queried, never the browser's list.
    for (const pending of getRecentDownloadsSince(sinceTs).filter((d) => d.state === 'in_progress')) {
      const [item] = await chrome.downloads.search({ id: pending.id }).catch(() => []);
      if (item) upsertDownload(item);
    }
    const candidates = getRecentDownloadsSince(sinceTs);
    const finished = candidates.find((d) => d.state === 'complete' || d.state === 'interrupted');
    if (finished) {
      if (finished.state === 'interrupted') {
        return {
          ok: false,
          download: finished,
          error: `Download "${fromPage(finished.filename)}" interrupted (${finished.error || 'unknown'}).`,
        };
      }
      return { ok: true, download: finished };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const latest = getRecentDownloadsSince(sinceTs)[0];
  return {
    ok: false,
    ...(latest ? { download: latest } : {}),
    error: latest
      ? `Timed out after ${timeoutMs}ms waiting for download "${fromPage(latest.filename)}" (state=${latest.state}).`
      : `Timed out after ${timeoutMs}ms waiting for browser download.`,
  };
}
