/**
 * Everything that `setup`, `doctor` and `uninstall` see of the computer comes in through here. Only
 * `createRealContext` looks at the real environment; the tests build the context with a temporary folder.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NATIVE_HOST_NAME } from '@agy-chrome/shared';
import { parseExtensionIds } from './config.js';
import { findInstallRoot, launcherOf } from './install-versions.js';

export interface RunResult {
  code: number;
  stdout: string;
  stderr?: string;
}

/** Default value of keys in HKCU. The name comes with the prefix: `HKCU\\Software\\...`. */
export interface RegistryAccess {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<boolean>;
  remove(key: string): Promise<boolean>;
}

export interface NativeHostPlace {
  name: string;
  /** Windows: the key where the browser looks for the programs. */
  registryRoot: string;
  /** macOS and Linux: the browser folder with the manifests. */
  manifestDir?: string;
}

export interface InstallContext {
  platform: NodeJS.Platform;
  homeDir: string;
  configDir: string;
  /** Filled when the folder is not the default one: the daemon and the agents need to receive it. */
  configDirOverride?: string;
  claudeJsonPath: string;
  agyConfigPath: string;
  startupDir: string;
  /** OpenCode's global folders, the one `mcp add` writes to last; Codex's folder. */
  opencodeDirs: string[];
  codexHome: string;
  cliPath: string;
  nodePath: string;
  nodeVersion: string;
  extensionDir: string;
  /** Port requested on the command line; without it the one in the configuration applies. */
  port?: number;
  nativeHost: NativeHostPlace;
  registry: RegistryAccess;
  findProgram(name: string): string | null;
  run(file: string, args: string[], cwd?: string): Promise<RunResult>;
  spawnDaemon(): void;
}

export const samePath = (a: string, b: string): boolean => {
  const norm = (p: string) => path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

export const defaultConfigDir = (homeDir: string): string => path.join(homeDir, '.agy-chrome-bridge');

/** `dir` is what a registration carries; without it, whatever it starts uses the default folder. */
export const sameConfigDir = (ctx: Pick<InstallContext, 'homeDir' | 'configDir'>, dir: unknown): boolean =>
  samePath(typeof dir === 'string' && dir.trim() ? dir.trim() : defaultConfigDir(ctx.homeDir), ctx.configDir);

export interface InstallOptions {
  dryRun?: boolean;
  json?: boolean;
  purge?: boolean;
  restartDaemon?: boolean;
  noClaude?: boolean;
  noAgy?: boolean;
  noOpencode?: boolean;
  noCodex?: boolean;
  noAutostart?: boolean;
  noDaemon?: boolean;
  noNativeHost?: boolean;
  extensionId?: string;
  extensionDir?: string;
  startupDir?: string;
  port?: number;
}

export interface CommandResult {
  ok: boolean;
  lines: string[];
}

const FLAGS: Record<string, keyof InstallOptions> = {
  '--dry-run': 'dryRun',
  '--json': 'json',
  '--purge': 'purge',
  '--restart-daemon': 'restartDaemon',
  '--no-claude': 'noClaude',
  '--no-agy': 'noAgy',
  '--no-opencode': 'noOpencode',
  '--no-codex': 'noCodex',
  '--no-autostart': 'noAutostart',
  '--no-daemon': 'noDaemon',
  '--no-native-host': 'noNativeHost',
};
const VALUES: Record<string, 'extensionId' | 'extensionDir' | 'startupDir' | 'port'> = {
  '--extension-id': 'extensionId',
  '--extension-dir': 'extensionDir',
  '--startup-dir': 'startupDir',
  '--port': 'port',
};

/** An unknown option is an error: a swallowed `--dryrun` would do the real installation. */
export function parseInstallArgs(command: string, args: string[]): InstallOptions {
  const opts: InstallOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const flag = FLAGS[arg];
    const key = VALUES[arg];
    if (flag) {
      (opts as Record<string, unknown>)[flag] = true;
    } else if (key && args[i + 1]) {
      const value = args[(i += 1)]!;
      if (key === 'port') {
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${value}`);
        opts.port = port;
      } else if (key === 'extensionId' && !parseExtensionIds(value)?.length) {
        throw new Error(`Invalid extension ID: ${value}`);
      } else opts[key] = value;
    } else {
      throw new Error(`Unknown option in "${command}": ${arg}`);
    }
  }
  return opts;
}

function isProgram(file: string, platform: NodeJS.Platform): boolean {
  try {
    // A program from the Microsoft Store is a link that `stat` cannot follow.
    if (platform === 'win32') return !fs.lstatSync(file).isDirectory();
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Full path, with the drive on Windows: `\\name` is in the current one. */
const isFullPath = (file: string, platform: NodeJS.Platform): boolean =>
  platform === 'win32' ? /^(?:[a-z]:[\\/]|\\\\)/i.test(file) : file.startsWith('/');

/** Only in the full paths of PATH: an empty or relative one means the current folder. */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exts: readonly string[] = platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
): string | null {
  const windows = platform === 'win32';
  for (const entry of (env.PATH ?? env.Path ?? '').split(windows ? ';' : ':')) {
    const dir = windows ? entry.replace(/"/g, '').trim() : entry;
    if (!isFullPath(dir, platform)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (isProgram(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * Full path of a program for `spawn`, or `null`. `spawn` must never get a name without its folder:
 * Windows would look for it in the current folder, and then in the one given in `cwd`.
 */
export function findProgramFile(program: string): string | null {
  const { platform } = process;
  if (isFullPath(program, platform)) return isProgram(program, platform) ? program : null;
  if (/[\\/]/.test(program)) return null;
  // Without a shell, `spawn` only opens `.exe` on Windows: an `agy.cmd` does not count.
  return platform === 'win32'
    ? findOnPath(program.replace(/\.exe$/i, ''), process.env, platform, ['.exe'])
    : findOnPath(program, process.env, platform);
}

export const isProgramInstalled = (program: string): boolean => findProgramFile(program) !== null;

const WINDOWS_TOOLS = {
  cmd: 'cmd.exe',
  powershell: 'WindowsPowerShell\\v1.0\\powershell.exe',
  reg: 'reg.exe',
  schtasks: 'schtasks.exe',
  taskkill: 'taskkill.exe',
} as const;

/** Programs of Windows itself: from its own folder, not from the first one with that name in PATH. */
export function windowsTool(name: keyof typeof WINDOWS_TOOLS, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.windir ?? '';
  return path.join(isFullPath(root, 'win32') ? root : 'C:\\Windows', 'System32', WINDOWS_TOOLS[name]);
}

/** Environment for a program that the person will use as their own: without the limit set for ours. */
export const personEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(name)));

function runProgram(file: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<RunResult> {
  // Node does not run .cmd without the interpreter; the quotes protect spaces and accented characters.
  const batch = /\.(cmd|bat)$/i.test(file);
  const command = batch ? windowsTool('cmd', env) : file;
  const finalArgs = batch
    ? // A slash at the end would escape the closing quote and join this value to the next one.
      ['/d', '/s', '/c', `"${[file, ...args].map((a) => `"${a.replace(/\\+$/, '$&$&')}"`).join(' ')}"`]
    : args;
  return new Promise((resolve) => {
    const child = execFile(
      command,
      finalArgs,
      { env, cwd, timeout: 30_000, windowsHide: true, windowsVerbatimArguments: batch },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      }
    );
    // Only for OpenCode and Codex, which get a folder: without input, one that stops to ask ends at once.
    if (cwd) child.stdin?.end();
  });
}

export function createRegistry(run: InstallContext['run']): RegistryAccess {
  const reg = async (args: string[]) => (await run(windowsTool('reg'), args)).code === 0;
  return {
    // `reg query` output comes in the console code page and mangles accented characters; PowerShell does
    // not.
    get: async (key) => {
      const script =
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' +
        `[Microsoft.Win32.Registry]::GetValue('${key.replace(/^HKCU/, 'HKEY_CURRENT_USER').replace(/'/g, "''")}', '', $null)`;
      const res = await run(windowsTool('powershell'), ['-NoProfile', '-NonInteractive', '-Command', script]);
      return res.stdout.replace(/^\uFEFF/, '').trim() || null;
    },
    set: (key, value) => reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f']),
    remove: (key) => reg(['delete', key, '/f']),
  };
}

function realNativeHost(platform: NodeJS.Platform, homeDir: string): NativeHostPlace {
  const manifestDir =
    platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts')
      : path.join(homeDir, '.config', 'google-chrome', 'NativeMessagingHosts');
  return {
    name: NATIVE_HOST_NAME,
    registryRoot: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
    ...(platform === 'win32' ? {} : { manifestDir }),
  };
}

/** `<raiz>/extension` in the package; `<raiz>/packages/extension/dist` in the source code. */
export function findExtensionDir(cliPath: string): string {
  const root = path.resolve(path.dirname(cliPath), '..', '..', '..', '..');
  const packaged = path.join(root, 'extension');
  return fs.existsSync(path.join(packaged, 'manifest.json'))
    ? packaged
    : path.join(root, 'packages', 'extension', 'dist');
}

export function createRealContext(
  opts: InstallOptions = {},
  env: NodeJS.ProcessEnv = process.env
): InstallContext {
  const platform = process.platform;
  const homeDir = os.homedir();
  const override = env.AGY_BRIDGE_CONFIG_DIR?.trim() ? path.resolve(env.AGY_BRIDGE_CONFIG_DIR.trim()) : undefined;
  const configDir = override ?? defaultConfigDir(homeDir);
  // The fixed path, even when this code runs from a version downloaded later.
  const cliPath = launcherOf(findInstallRoot(import.meta.url));
  const findProgram = (name: string) => {
    if (platform !== 'win32' || !Object.hasOwn(WINDOWS_TOOLS, name)) return findOnPath(name, env, platform);
    const tool = windowsTool(name as keyof typeof WINDOWS_TOOLS, env);
    return fs.existsSync(tool) ? tool : null;
  };
  const run = (file: string, args: string[], cwd?: string) => runProgram(file, args, env, cwd);
  const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  return {
    platform,
    homeDir,
    configDir,
    configDirOverride: override,
    claudeJsonPath: path.join(env.CLAUDE_CONFIG_DIR?.trim() || homeDir, '.claude.json'),
    agyConfigPath: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    opencodeDirs: [
      path.join(env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config'), 'opencode'),
      ...(env.OPENCODE_CONFIG_DIR?.trim() ? [path.resolve(env.OPENCODE_CONFIG_DIR.trim())] : []),
    ],
    codexHome: env.CODEX_HOME?.trim() || path.join(homeDir, '.codex'),
    startupDir:
      opts.startupDir ?? path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
    cliPath,
    nodePath: process.execPath,
    nodeVersion: process.versions.node,
    extensionDir: opts.extensionDir ? path.resolve(opts.extensionDir) : findExtensionDir(cliPath),
    port: opts.port,
    nativeHost: realNativeHost(platform, homeDir),
    registry: createRegistry(run),
    findProgram,
    run,
    spawnDaemon: () => {
      spawn(process.execPath, [cliPath, 'daemon'], {
        // Not the current folder: it stays the one of the daemon, and may be anyone's project.
        cwd: configDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: override ? { ...env, AGY_BRIDGE_CONFIG_DIR: override } : env,
      })
        // Whoever asked sees that nobody answers on the port.
        .on('error', () => {})
        .unref();
    },
  };
}
