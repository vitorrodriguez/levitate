/**
 * Registration of the Native Messaging program: the launcher and the manifest are in
 * `<configuration>/native-host`. On Windows, a key in HKCU points to the manifest.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { InstallContext } from './install-context.js';
import { isObject, readJsonFile, writeFileAtomic, writeJsonFile } from './install-files.js';

const hostDir = (ctx: InstallContext): string => path.join(ctx.configDir, 'native-host');

const launcherPath = (ctx: InstallContext): string =>
  path.join(hostDir(ctx), ctx.platform === 'win32' ? 'levitate-host.bat' : 'levitate-host.sh');

/** On macOS and Linux, Chrome only reads the manifest from its own folder. */
export const manifestPath = (ctx: InstallContext): string =>
  path.join(ctx.nativeHost.manifestDir ?? hostDir(ctx), `${ctx.nativeHost.name}.json`);

export const registryKey = (ctx: InstallContext): string => `${ctx.nativeHost.registryRoot}\\${ctx.nativeHost.name}`;

const quote = (ctx: InstallContext, text: string): string =>
  ctx.platform === 'win32' ? `"${text.replace(/%/g, '%%')}"` : `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * `.bat` in UTF-8 with `chcp 65001`: measured on Chromium 159, with accented characters, spaces and `%` in
 * the paths. The configuration folder comes from `%~dp0`. Nothing but the reply may go to standard output.
 */
export function buildLauncher(ctx: InstallContext): string {
  const command = `${quote(ctx, ctx.nodePath)} ${quote(ctx, ctx.cliPath)} native-host`;
  return ctx.platform === 'win32'
    ? ['@echo off', '"%SystemRoot%\\System32\\chcp.com" 65001 >nul', 'set "AGY_BRIDGE_CONFIG_DIR=%~dp0.."', `${command} %*`, ''].join('\r\n')
    : ['#!/bin/sh', `export AGY_BRIDGE_CONFIG_DIR=${quote(ctx, ctx.configDir)}`, `exec ${command} "$@"`, ''].join('\n');
}

function buildManifest(ctx: InstallContext, extensionIds: string[]): Record<string, unknown> {
  return {
    name: ctx.nativeHost.name,
    description: 'Levitate: gives the token to the extension and starts the daemon',
    path: launcherPath(ctx),
    type: 'stdio',
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
  };
}

export type NativeHostState = 'ok' | 'missing' | 'stale' | 'other';

/**
 * `stale`: it belongs to this installation and is incomplete or old. `other`: points to another
 * installation.
 */
export async function nativeHostState(ctx: InstallContext, extensionIds: string[]): Promise<NativeHostState> {
  const place = await readPlace(ctx);
  if (place === null) return 'missing';
  if (!isOwnPlace(ctx, place)) return 'other';
  const launcher = launcherPath(ctx);
  const text = fs.existsSync(launcher) ? fs.readFileSync(launcher, 'utf8') : '';
  // Another copy of Levitate with the same configuration folder.
  if (text && !text.includes(quote(ctx, ctx.cliPath))) return 'other';
  const file = readJsonFile(manifestPath(ctx));
  const current =
    text === buildLauncher(ctx) &&
    file.state === 'ok' &&
    JSON.stringify(file.data) === JSON.stringify(buildManifest(ctx, extensionIds));
  return current ? 'ok' : 'stale';
}

/** What is in the registration's place: the manifest path (Windows) or the manifest itself. */
async function readPlace(ctx: InstallContext): Promise<string | null> {
  if (ctx.platform === 'win32') return ctx.registry.get(registryKey(ctx));
  const file = readJsonFile(manifestPath(ctx));
  return file.state === 'missing' ? null : JSON.stringify(file.state === 'ok' ? file.data : {});
}

function isOwnPlace(ctx: InstallContext, place: string): boolean {
  if (ctx.platform !== 'win32') return (JSON.parse(place) as { path?: unknown }).path === launcherPath(ctx);
  return path.resolve(place).toLowerCase() === manifestPath(ctx).toLowerCase();
}

/** Another installation's registration, for `uninstall` to put back. */
export async function readForeignHost(ctx: InstallContext): Promise<string | null> {
  const place = await readPlace(ctx);
  return place !== null && !isOwnPlace(ctx, place) ? place : null;
}

export async function writeNativeHost(ctx: InstallContext, extensionIds: string[]): Promise<boolean> {
  writeFileAtomic(launcherPath(ctx), buildLauncher(ctx), 0o700);
  writeJsonFile(manifestPath(ctx), buildManifest(ctx, extensionIds));
  return ctx.platform !== 'win32' || ctx.registry.set(registryKey(ctx), manifestPath(ctx));
}

/** Returns `false` if the registration could not be changed; the files are only removed after it. */
export async function removeNativeHost(ctx: InstallContext, previous: string | null): Promise<boolean> {
  if (ctx.platform === 'win32') {
    const key = registryKey(ctx);
    const done = previous === null ? await ctx.registry.remove(key) : await ctx.registry.set(key, previous);
    if (!done) return false;
  } else {
    const parsed: unknown = previous === null ? null : JSON.parse(previous);
    if (isObject(parsed)) writeJsonFile(manifestPath(ctx), parsed);
    else fs.rmSync(manifestPath(ctx), { force: true });
  }
  fs.rmSync(hostDir(ctx), { recursive: true, force: true });
  return true;
}
