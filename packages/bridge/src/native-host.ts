/**
 * Program that Chrome starts to hand the token to the extension (Native Messaging). Serves one request and
 * exits. Only reads the configuration and starts the daemon if nobody answers on the port. Ends a process
 * in a single case: the person asked for `restart` and the daemon on the port is ours, of another version
 * and idle.
 */
import path from 'node:path';
import type { NativeHostResponse } from '@agy-chrome/shared';
import { BRIDGE_VERSION, DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from '@agy-chrome/shared';
import { getConfigDir, loadOrCreateConfig, parseExtensionIds } from './config.js';
import type { InstallContext } from './install-context.js';
import { requestDaemon } from './daemon-client.js';
import { probePort, startDaemon, stopDaemon, type Target } from './install-daemon.js';
import { isObject, readJsonFile } from './install-files.js';

/** The whole request is under 30 bytes. */
const MAX_REQUEST_BYTES = 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const ORIGIN = /^chrome-extension:\/\/([a-p]{32})\/$/;

/**
 * Reads one message: 4 bytes with the size, then the JSON. `null` for anything outside the format or the
 * limit.
 */
export function readRequest(input: NodeJS.ReadableStream, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve) => {
    let buffer = Buffer.alloc(0);
    const done = (value: unknown) => {
      clearTimeout(timer);
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.pause();
      resolve(value);
    };
    const onEnd = () => done(null);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const size = buffer.readUInt32LE(0);
      if (size === 0 || size > MAX_REQUEST_BYTES) return done(null);
      if (buffer.length < 4 + size) return;
      try {
        done(JSON.parse(buffer.subarray(4, 4 + size).toString('utf8')));
      } catch {
        done(null);
      }
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    input.on('data', onData);
    input.on('end', onEnd);
  });
}

export function encodeMessage(message: NativeHostResponse): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** Removes the daemon of another version from the port. Says why not, if it did not. */
async function removeOldDaemon(ctx: InstallContext, target: Target, ownVersion: string): Promise<'busy' | 'working' | null> {
  const state = await probePort(target);
  if (state === 'offline') return null;
  if (state === 'untrusted' || state === 'foreign') return 'busy';
  if (state === 'ready') {
    const res = await requestDaemon(target, { method: 'GET', path: '/rpc/status', timeoutMs: 2_000 }).catch(() => null);
    const status = isObject(res?.data) ? res.data : {};
    if (status.bridgeVersion === ownVersion) return null;
    if (status.working === true || status.activeChat === true) return 'working';
  }
  return (await stopDaemon(ctx, target)) ? null : 'busy';
}

/** Chrome only starts the program for the IDs in the manifest; here the origin is checked again. */
export async function answerNativeRequest(
  ctx: InstallContext,
  origin: string | undefined,
  request: unknown,
  ownVersion: string = BRIDGE_VERSION
): Promise<NativeHostResponse> {
  const file = readJsonFile(path.join(ctx.configDir, 'config.json'));
  if (file.state !== 'ok') return { ok: false, error: 'config' };
  const extensionId = ORIGIN.exec(origin ?? '')?.[1];
  if (!extensionId || !parseExtensionIds(file.data.allowedExtensionId)?.includes(extensionId)) {
    return { ok: false, error: 'origin' };
  }
  const known = isObject(request) && (request.type === 'connect' || request.type === 'restart');
  if (!known || Object.keys(request).length !== 1) return { ok: false, error: 'request' };
  const { token, port = DEFAULT_BRIDGE_PORT } = file.data;
  if (typeof token !== 'string' || token.length < 32) return { ok: false, error: 'config' };
  if (!Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535) return { ok: false, error: 'config' };

  const target = { host: DEFAULT_BRIDGE_HOST, port: Number(port), token } as const;
  if (request.type === 'restart') {
    const kept = await removeOldDaemon(ctx, target, ownVersion);
    if (kept) return { ok: true, token, port: target.port, server: kept };
  }
  const state = await probePort(target);
  const server =
    state === 'ready'
      ? 'running'
      : state !== 'offline'
        ? 'busy'
        : (await startDaemon(ctx, target))
          ? 'started'
          : 'failed';
  return { ok: true, token, port: target.port, server };
}

export async function runNativeHost(ctx: InstallContext, args: string[]): Promise<void> {
  // What starts it from Chrome is the `setup` launcher, which always says which configuration folder to
  // use.
  if (!ctx.configDirOverride) throw new Error('native-host is started by Chrome, not by hand.');
  const request = await readRequest(process.stdin);
  // Cut by a power failure, for example: the person who opens Chrome has no other way to see it fixed.
  if (readJsonFile(path.join(ctx.configDir, 'config.json')).state === 'invalid' && getConfigDir() === path.resolve(ctx.configDir)) loadOrCreateConfig();
  const answer = await answerNativeRequest(ctx, args[0], request);
  await new Promise<void>((resolve) => process.stdout.write(encodeMessage(answer), () => resolve()));
}
