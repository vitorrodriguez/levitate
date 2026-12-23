import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from '@agy-chrome/shared';
import { findExtensionDir } from './install-context.js';
import { createFileAtomic, decodeText, isBusy, isObject, pause, whileBusy, writeFileAtomic, type JsonObject } from './install-files.js';
import { findInstallRoot, launcherOf } from './install-versions.js';
import { resolveExtensionId } from './pairing.js';

export interface BridgeConfig {
  host: '127.0.0.1';
  port: number;
  token: string;
  workspaceDir: string;
  /** Accepted extension IDs. Absent accepts any that proves the token; empty accepts nobody. */
  allowedExtensionId?: string[];
  /**
   * "Open in Antigravity" reads another application's token and calls an internal, undocumented API of it.
   * Stays off until someone writes `true` here by hand.
   */
  experimentalHandoff?: boolean;
  agyBinary: string;
  useSandbox: boolean;
  autoLaunchChrome: boolean;
  chromePath?: string;
}

const EXTENSION_ID_REGEX = /^[a-p]{32}$/;

/**
 * Reads the list and also the old single-ID format. A value that is present but has no valid ID becomes an
 * empty list: a typo must not open access to any extension.
 */
export function parseExtensionIds(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const list: unknown[] = Array.isArray(value) ? value : [value];
  const ids = list.map((id) => (typeof id === 'string' ? id.trim() : ''));
  return [...new Set(ids.filter((id) => EXTENSION_ID_REGEX.test(id)))];
}

export function getConfigDir(): string {
  const override = process.env.AGY_BRIDGE_CONFIG_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.agy-chrome-bridge');
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), 'config.json');
}

/** Settings files that could not be read, kept for the person. They may have the token. */
export const KEPT_CONFIGS = 'unreadable-config';

/** Full paths, from the oldest to the newest. */
export function listKeptConfigs(configDir: string): string[] {
  const dir = path.join(configDir, KEPT_CONFIGS);
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith('config-'))
      .map((name) => path.join(dir, name))
      .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
  } catch {
    return [];
  }
}

export function getAuditLogPath(): string {
  return path.join(getConfigDir(), 'audit.jsonl');
}

export function generatePairingToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function ensureSecureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
}

const asFile = (config: BridgeConfig): string => `${JSON.stringify({ ...config, host: DEFAULT_BRIDGE_HOST }, null, 2)}\n`;

export function saveConfig(config: BridgeConfig): void {
  ensureSecureDir(getConfigDir());
  ensureSecureDir(config.workspaceDir);
  writeFileAtomic(getConfigPath(), asFile(config), 0o600);
}

const READ_TRIES = 6;

/** Without `data`, the file is cut, empty or damaged. `null`: there is none. */
function readConfigFile(file: string): { bytes: Buffer; data?: JsonObject } | null {
  for (let tries = 1; ; tries += 1) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(file);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === 'ENOENT') return null;
      if (tries < READ_TRIES && isBusy(err)) {
        pause(50);
        continue;
      }
      // Not being allowed to read it says nothing about what is in it: nothing is replaced.
      throw new Error(`Could not read ${file} (${code}). It was not changed.`);
    }
    try {
      const data: unknown = JSON.parse(decodeText(bytes));
      if (isObject(data)) return { bytes, data };
    } catch {
      // The message quotes the file, and the token is in it.
    }
    // A version that did not replace the file at once may be in the middle of writing it.
    if (tries >= READ_TRIES) return { bytes };
    pause(50);
  }
}

/** What can still be read in a damaged file: only values that are whole. */
function salvage(raw: string): JsonObject {
  const found: JsonObject = {};
  for (const name of ['token', 'port', 'workspaceDir', 'allowedExtensionId', 'agyBinary', 'useSandbox', 'autoLaunchChrome', 'chromePath']) {
    const value = new RegExp(`"${name}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|\\[[^\\[\\]]*\\]|true|false|\\d+(?=\\s*[,}]))`).exec(raw)?.[1];
    if (value === undefined) continue;
    try {
      found[name] = JSON.parse(value);
    } catch {
      // Damaged inside.
    }
  }
  return found;
}

const shortHash = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);

/**
 * Puts `made` in the place of a file that has no key to use. Several processes can get here together, each
 * with a key of its own, and on Windows two of them can even rename the same file: the first to create
 * `next` decides, and the others use what is in it. Answers whether `made` is what stayed.
 *
 * `next` is read before the file is checked: it only goes away once the file was replaced, so a `next` made
 * by who arrived late never gets past the check.
 */
function replaceOnce(file: string, bad: Buffer, made: BridgeConfig, kept?: string): boolean {
  const dir = path.join(path.dirname(file), KEPT_CONFIGS);
  ensureSecureDir(dir);
  if (kept) createFileAtomic(kept, bad, 0o600);
  const next = path.join(dir, `next-${shortHash(bad)}.json`);
  createFileAtomic(next, asFile(made), 0o600);
  try {
    const decided = whileBusy(() => fs.readFileSync(next));
    if (whileBusy(() => fs.readFileSync(file)).equals(bad)) writeFileAtomic(file, decided, 0o600);
  } catch (err) {
    // Who removed `next` had already put it in place.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  whileBusy(() => fs.rmSync(next, { force: true }));
  return whileBusy(() => fs.readFileSync(file, 'utf8')) === asFile(made);
}

/** On stderr: stdout belongs to the MCP protocol and to the command that prints the token. */
function explain(what: string, kept: string, sameToken: boolean): void {
  console.error(
    [
      `[levitate] ${what} The old file was kept in ${kept}.`,
      sameToken
        ? '[levitate] The pairing key is the same: nothing needs to be done.'
        : '[levitate] There is a new pairing key. If the extension does not connect by itself, run "setup", or paste in the panel what "token" prints. A server that was already running has to be restarted.',
    ].join('\n')
  );
}

/** Values out of format fall back to the default. */
function readConfig(parsed: JsonObject): BridgeConfig {
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  return {
    host: DEFAULT_BRIDGE_HOST,
    port: typeof parsed.port === 'number' && parsed.port > 0 && parsed.port <= 65535 ? parsed.port : DEFAULT_BRIDGE_PORT,
    token: typeof parsed.token === 'string' && parsed.token.length >= 32 ? parsed.token : generatePairingToken(),
    workspaceDir:
      typeof parsed.workspaceDir === 'string' && parsed.workspaceDir.trim() ? parsed.workspaceDir : path.join(getConfigDir(), 'workspace'),
    allowedExtensionId: parseExtensionIds(parsed.allowedExtensionId),
    experimentalHandoff: parsed.experimentalHandoff === true ? true : undefined,
    agyBinary: text(parsed.agyBinary) ?? 'agy',
    useSandbox: typeof parsed.useSandbox === 'boolean' ? parsed.useSandbox : true,
    autoLaunchChrome: typeof parsed.autoLaunchChrome === 'boolean' ? parsed.autoLaunchChrome : true,
    chromePath: text(parsed.chromePath),
  };
}

/**
 * Settings of this installation, created on the first use. A file that cannot be read does not stop the
 * server: it is kept, what is whole in it goes to the new one, and the person is told.
 */
export function loadOrCreateConfig(): BridgeConfig {
  const file = getConfigPath();
  ensureSecureDir(getConfigDir());
  const found = readConfigFile(file);

  if (!found) {
    const first = readConfig({});
    ensureSecureDir(first.workspaceDir);
    // Two processes can start together: the settings of the one that comes first are the good ones.
    return createFileAtomic(file, asFile(first), 0o600) ? first : loadOrCreateConfig();
  }

  const { bytes, data } = found;
  const known = data ?? salvage(decodeText(bytes));
  const config = readConfig(known);
  if (data && data.token === config.token) {
    ensureSecureDir(config.workspaceDir);
    if (data.host !== DEFAULT_BRIDGE_HOST || typeof data.autoLaunchChrome !== 'boolean') saveConfig(config);
    return config;
  }
  // Nothing is lost in a good file that has no key yet.
  if (data && !data.token) {
    replaceOnce(file, bytes, config);
    return loadOrCreateConfig();
  }

  // Without a list, any extension with the token would get in: a damaged file cannot open that.
  if (!data && !config.allowedExtensionId?.length) {
    const own = resolveExtensionId(findExtensionDir(launcherOf(findInstallRoot(import.meta.url))));
    config.allowedExtensionId = own ? [own] : [];
  }
  const kept = path.join(getConfigDir(), KEPT_CONFIGS, `config-${shortHash(bytes)}.json`);
  if (replaceOnce(file, bytes, config, kept)) {
    const what = data ? 'The pairing key in config.json is too short to be used.' : 'config.json was cut or damaged, and was made again.';
    explain(what, kept, known.token === config.token);
  }
  return loadOrCreateConfig();
}

export function rotateToken(): BridgeConfig {
  const config = loadOrCreateConfig();
  config.token = generatePairingToken();
  saveConfig(config);
  return config;
}
