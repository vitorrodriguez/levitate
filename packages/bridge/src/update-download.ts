/** Downloads from GitHub and nowhere else: HTTPS, servers from a list, with a size and time cap. */
import type { IncomingMessage } from 'node:http';
import { UpdateError } from './update-error.js';
import { openUrl, type Transport } from './update-transport.js';

/**
 * GitHub answers on `github.com` and redirects to one of these two for the file. Measured on 22/12/2026.
 */
const HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const REPOSITORY = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const MAX_REDIRECTS = 5;
/** Gives up after receiving nothing for this long. */
const IDLE_MS = 30_000;

/** Fixed name: GitHub takes `releases/latest/download/<nome>` to the latest version. */
export const ENVELOPE_NAME = 'levitate-update.json';

export const isRepositoryUrl = (url: string): boolean => REPOSITORY.test(url) && !/\/\.{1,2}$/.test(url);

export function assertAllowedUrl(url: URL): void {
  const plain = url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '';
  if (!plain || !HOSTS.has(url.hostname)) throw new UpdateError('server', `address refused: ${url.protocol}//${url.host}`);
}

export interface DownloadOptions {
  maxBytes: number;
  totalMs: number;
  transport?: Transport;
  signal?: AbortSignal;
  onProgress?: (received: number) => void;
  idleMs?: number;
}

export async function download(address: string, options: DownloadOptions): Promise<Buffer> {
  const { maxBytes, totalMs, transport = openUrl, idleMs = IDLE_MS } = options;
  const limit = AbortSignal.timeout(totalMs);
  const signal = options.signal ? AbortSignal.any([limit, options.signal]) : limit;
  const fail = (err: unknown): never => {
    if (err instanceof UpdateError) throw err;
    if (options.signal?.aborted) throw options.signal.reason;
    if (limit.aborted) throw new UpdateError('too_slow');
    throw new UpdateError('offline', err instanceof Error ? err.message : String(err));
  };

  let url = new URL(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    assertAllowedUrl(url);
    const res = await transport(url, signal).catch(fail);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      res.destroy();
      if (!res.headers.location) throw new UpdateError('server', `redirect without a destination (${status})`);
      try {
        url = new URL(res.headers.location, url);
      } catch {
        throw new UpdateError('server', 'invalid redirect');
      }
      continue;
    }
    if (status !== 200) {
      res.destroy();
      throw new UpdateError('server', `answer ${status}`);
    }
    return await readBody(res, maxBytes, idleMs, options.onProgress).catch(fail);
  }
  throw new UpdateError('server', 'too many redirects');
}

function readBody(
  res: IncomingMessage,
  maxBytes: number,
  idleMs: number,
  onProgress?: (received: number) => void
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    const give = (err: Error) => {
      clearTimeout(idle);
      reject(err);
      res.destroy();
    };
    let idle = setTimeout(() => give(new UpdateError('too_slow')), idleMs);
    // The announced size only serves to give up early: what counts is the bytes that arrive.
    if (Number(res.headers['content-length'] ?? 0) > maxBytes) return give(new UpdateError('damaged', 'larger than allowed'));
    res.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBytes) return give(new UpdateError('damaged', 'larger than allowed'));
      chunks.push(chunk);
      clearTimeout(idle);
      idle = setTimeout(() => give(new UpdateError('too_slow')), idleMs);
      onProgress?.(received);
    });
    res.once('error', give);
    res.once('close', () => {
      if (!res.complete) give(new Error('connection interrupted'));
    });
    res.once('end', () => {
      clearTimeout(idle);
      resolve(Buffer.concat(chunks));
    });
  });
}
