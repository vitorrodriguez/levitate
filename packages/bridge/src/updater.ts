/**
 * One-button update: looks, downloads, verifies, waits for the agent to stop, swaps and restarts. Only
 * moves on a request from the panel, which does not choose address, version or folder. The rules of each
 * stage are in the `update-*.ts` files; here is their order.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  compareVersions,
  REPOSITORY_URL,
  UPDATE_PUBLIC_KEYS,
  type UpdateCheckReason,
  type UpdateErrorCode,
  type UpdatePhase,
  type UpdateState,
} from '@agy-chrome/shared';
import { readJsonFile, writeJsonFile } from './install-files.js';
import { baseVersion, currentVersion, hasMark, abandonCurrent, readPointer, setMark, writePointer } from './install-versions.js';
import { download, ENVELOPE_NAME, isRepositoryUrl } from './update-download.js';
import { toUpdateError, UpdateError } from './update-error.js';
import {
  assertPackageBytes,
  MAX_ENVELOPE_BYTES,
  openEnvelope,
  readPublicKey,
  type ReleaseManifest,
} from './update-manifest.js';
import { openPackage } from './update-package.js';
import { canReturnTo, keepBaseExtension, placeExtension, selfCheck, storeVersion, switchTo, unpackVersion } from './update-swap.js';
import type { Transport } from './update-transport.js';

const DAY_MS = 24 * 60 * 60_000;
/** Minimum interval between two checks, by reason. */
const CHECK_EVERY_MS: Record<UpdateCheckReason, number> = { auto: DAY_MS, about: 10 * 60_000, asked: 5_000 };
const PROGRESS_EVERY_MS = 200;

export interface UpdateTimings {
  /** How long it waits for the agent to finish before giving up. */
  busyMs: number;
  /** Time for the new extension to connect before going back to the previous one. */
  returnMs: number;
  pollMs: number;
}
const TIMINGS: UpdateTimings = { busyMs: 10 * 60_000, returnMs: 3 * 60_000, pollMs: 500 };

export interface UpdaterDeps {
  root: string;
  configDir: string;
  /** The agent is working, or has just been working. */
  isBusy(): boolean;
  /** Refuses new work while the change happens. */
  hold(on: boolean): void;
  notify(state: UpdateState): void;
  /**
   * Shuts down this server and starts that of the version that became current. If it does not come up,
   * calls `undo` and starts the old one.
   */
  restart(undo: () => Promise<void>): Promise<void>;
  log?(text: string): void;
  repositoryUrl?: string;
  publicKeys?: readonly string[];
  transport?: Transport;
  timings?: Partial<UpdateTimings>;
  now?(): number;
}

export class Updater {
  private readonly checkFile: string;
  private readonly support: UpdateState['support'];
  private readonly timings: UpdateTimings;
  private phase: UpdatePhase = 'idle';
  private progress: number | undefined;
  private error: UpdateErrorCode | undefined;
  /** Already verified manifest of the newest version. It is exactly what `install` will use. */
  private offered: ReleaseManifest | null = null;
  private cancelling: AbortController | null = null;
  private returnTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: UpdaterDeps & { repositoryUrl: string; publicKeys: readonly string[] }) {
    const { root, configDir } = deps;
    this.checkFile = path.join(configDir, 'update-check.json');
    // `.git` is a file, not a folder, in a `git worktree`.
    const packaged = fs.existsSync(path.join(root, 'extension', 'manifest.json')) && !fs.existsSync(path.join(root, '.git'));
    this.support = packaged ? 'ready' : 'clone';
    this.timings = { ...TIMINGS, ...deps.timings };
    if (this.support === 'ready') {
      try {
        this.offer(this.readCheck().envelope ?? '');
      } catch {
        // Nothing saved, or saved by a version with another key: the next check solves it.
      }
      this.watchReturn();
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(text: string): void {
    (this.deps.log ?? console.error)(`[levitate] Update: ${text}`);
  }

  state(): UpdateState {
    const { root } = this.deps;
    const pointer = readPointer(root);
    const { lastCheckAt } = this.readCheck();
    return {
      support: this.support,
      current: currentVersion(root),
      phase: this.phase,
      ...(this.phase === 'downloading' ? { progress: this.progress ?? 0 } : {}),
      ...(this.offered
        ? { available: { version: this.offered.version, notes: this.offered.notes, permissions: this.offered.permissions } }
        : {}),
      ...(canReturnTo(root, pointer?.previous) ? { previous: pointer!.previous } : {}),
      ...(lastCheckAt ? { lastCheckAt } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(pointer?.result ? { result: pointer.result } : {}),
    };
  }

  private enter(phase: UpdatePhase, progress?: number): void {
    this.phase = phase;
    this.progress = progress;
    this.deps.notify(this.state());
  }

  // ---------------------------------------------------------------- procurar

  private readCheck(): { lastCheckAt?: number; envelope?: string } {
    const file = readJsonFile(this.checkFile);
    if (file.state !== 'ok') return {};
    const { lastCheckAt, envelope } = file.data;
    return {
      ...(typeof lastCheckAt === 'number' && Number.isFinite(lastCheckAt) ? { lastCheckAt } : {}),
      ...(typeof envelope === 'string' && envelope.length <= MAX_ENVELOPE_BYTES ? { envelope } : {}),
    };
  }

  /** What was saved on disk goes through the same verification as what came from the network. */
  private offer(envelope: string): void {
    this.offered = null;
    const manifest = openEnvelope(envelope, this.deps.publicKeys);
    if (compareVersions(manifest.version, currentVersion(this.deps.root)) > 0) this.offered = manifest;
  }

  async check(reason: UpdateCheckReason): Promise<void> {
    if (this.support !== 'ready' || this.phase !== 'idle') return;
    const { lastCheckAt, envelope } = this.readCheck();
    const since = this.now() - (lastCheckAt ?? 0);
    // A clock that went back in time does not prolong the wait.
    if (lastCheckAt !== undefined && since >= 0 && since < CHECK_EVERY_MS[reason]) return this.deps.notify(this.state());
    // Before the request: without network, it is also one check per day.
    writeJsonFile(this.checkFile, { lastCheckAt: this.now(), ...(envelope ? { envelope } : {}) }, 0o600);
    this.error = undefined;
    this.enter('checking');
    try {
      const url = `${this.deps.repositoryUrl}/releases/latest/download/${ENVELOPE_NAME}`;
      const text = (await this.fetch(url, MAX_ENVELOPE_BYTES, 20_000)).toString('utf8');
      this.offer(text);
      writeJsonFile(this.checkFile, { lastCheckAt: this.now(), envelope: text }, 0o600);
    } catch (err) {
      const failure = toUpdateError(err);
      this.log(failure.message);
      // In the daily check nobody asked for anything: the reason only shows to whoever goes to look.
      if (reason !== 'auto') this.error = failure.code;
    }
    this.enter('idle');
  }

  private fetch(url: string, maxBytes: number, totalMs: number, onProgress?: (n: number) => void): Promise<Buffer> {
    const { transport } = this.deps;
    return download(url, { maxBytes, totalMs, onProgress, signal: this.cancelling?.signal, ...(transport ? { transport } : {}) });
  }

  // ---------------------------------------------------------------- instalar e voltar

  /** Installs the version the panel showed. */
  install(): Promise<void> {
    return this.run(async (signal) => {
      const manifest = this.offered;
      if (!manifest) throw new UpdateError('nothing');
      const { root } = this.deps;
      if (compareVersions(manifest.version, currentVersion(root)) <= 0) throw new UpdateError('not_newer');
      if (Number(process.versions.node.split('.')[0]) < manifest.minNode) throw new UpdateError('node');

      const zip = await this.fetchPackage(manifest);
      this.enter('verifying');
      assertPackageBytes(zip, manifest.package);
      const key = String((readManifest(root).key as string | undefined) ?? '');
      const pack = openPackage(zip, { version: manifest.version, extensionKey: key, permissions: manifest.permissions });
      const staging = await unpackVersion(root, pack, signal);
      try {
        await selfCheck(staging, manifest.version);
        signal.throwIfAborted();
        await keepBaseExtension(root);
        await storeVersion(root, staging, manifest.version);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      await this.apply(manifest.version, 'updated', signal);
    });
  }

  /** Goes back to the version kept on this computer, without network. */
  rollback(): Promise<void> {
    return this.run(async (signal) => {
      const previous = readPointer(this.deps.root)?.previous;
      if (!canReturnTo(this.deps.root, previous)) throw new UpdateError('nothing');
      await this.apply(previous, 'rolled_back', signal);
    });
  }

  /** Valid until the swap starts. */
  cancel(): void {
    this.cancelling?.abort(new Cancelled());
  }

  private async run(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.support !== 'ready' || this.phase !== 'idle') return;
    this.cancelling = new AbortController();
    this.error = undefined;
    try {
      await work(this.cancelling.signal);
    } catch (err) {
      if (!(err instanceof Cancelled)) {
        const failure = toUpdateError(err);
        this.log(failure.message);
        this.error = failure.code;
      }
      this.deps.hold(false);
      this.enter('idle');
    } finally {
      this.cancelling = null;
    }
  }

  private async fetchPackage(manifest: ReleaseManifest): Promise<Buffer> {
    const { name, size } = manifest.package;
    this.enter('downloading', 0);
    let shown = 0;
    // The name and the version passed the signed manifest's format: there is no slash or `..` in them.
    const url = `${this.deps.repositoryUrl}/releases/download/v${manifest.version}/${name}`;
    return this.fetch(url, size, 15 * 60_000, (received) => {
      if (this.now() - shown < PROGRESS_EVERY_MS) return;
      shown = this.now();
      this.enter('downloading', Math.min(1, received / size));
    });
  }

  private async apply(version: string, kind: 'updated' | 'rolled_back', signal: AbortSignal): Promise<void> {
    const { root, isBusy, hold } = this.deps;
    this.enter('waiting');
    const deadline = this.now() + this.timings.busyMs;
    while (isBusy()) {
      if (this.now() >= deadline) throw new UpdateError('busy');
      await sleep(this.timings.pollMs, undefined, { signal }).catch(() => signal.throwIfAborted());
    }
    signal.throwIfAborted();
    // From the check above to here nothing waits: no work starts in between.
    hold(true);
    this.cancelling = null;
    this.enter('applying');
    const before = readPointer(root);
    const from = currentVersion(root);
    await switchTo(root, version, kind);
    this.enter('restarting');
    await this.deps.restart(async () => {
      // The other version has already given up on its own and said why: undoing again would go back one
      // version too many.
      if (currentVersion(root) !== version) return;
      const result = { kind: 'failed', from, to: version, at: Date.now(), error: 'server_did_not_start' } as const;
      writePointer(root, { version: from, ...(before?.previous ? { previous: before.previous } : {}), result });
      await placeExtension(root, from);
    });
  }

  // ---------------------------------------------------------------- did the new extension come back?

  /**
   * Right after a swap, the new extension must connect. If it has a defect that keeps it from opening,
   * there will be no panel for the person to click "go back": the server goes back on its own.
   */
  private watchReturn(): void {
    const { root } = this.deps;
    const pointer = readPointer(root);
    if (pointer?.result?.kind !== 'updated' || hasMark(root, pointer.version, 'confirmed')) return;
    // An old swap is another story: Chrome may just be closed.
    if (Math.abs(this.now() - pointer.result.at) > this.timings.returnMs) return;
    this.returnTimer = setTimeout(() => void this.giveUpOnExtension(), this.timings.returnMs);
    this.returnTimer.unref();
    // The old extension still connects once before reloading: work started in it would be lost.
    this.deps.hold(true);
  }

  extensionConnected(version: string | null): void {
    const current = currentVersion(this.deps.root);
    if (version !== current) return;
    if (this.returnTimer) this.deps.hold(false);
    clearTimeout(this.returnTimer);
    this.returnTimer = undefined;
    if (this.support === 'ready') setMark(this.deps.root, current, 'confirmed');
  }

  private async giveUpOnExtension(): Promise<void> {
    const { root } = this.deps;
    if (this.phase !== 'idle') return;
    this.log('the new extension did not connect; going back to the previous version.');
    this.deps.hold(true);
    const back = readPointer(root)?.previous ?? baseVersion(root);
    try {
      await placeExtension(root, back);
      abandonCurrent(root, 'extension_did_not_return');
      this.enter('restarting');
      await this.deps.restart(async () => {});
    } catch (err) {
      this.log(toUpdateError(err).message);
      this.deps.hold(false);
    }
  }

  dispose(): void {
    clearTimeout(this.returnTimer);
    this.cancel();
  }
}

class Cancelled extends Error {}

function readManifest(root: string): Record<string, unknown> {
  const file = readJsonFile(path.join(root, 'extension', 'manifest.json'));
  return file.state === 'ok' ? file.data : {};
}

/** `null` with the address or the key missing or invalid: the feature does not exist and nothing shows. */
export function createUpdater(deps: UpdaterDeps): Updater | null {
  const { repositoryUrl = REPOSITORY_URL, publicKeys = UPDATE_PUBLIC_KEYS } = deps;
  if (!isRepositoryUrl(repositoryUrl) || !publicKeys.some((key) => readPublicKey(key))) return null;
  return new Updater({ ...deps, repositoryUrl, publicKeys });
}
