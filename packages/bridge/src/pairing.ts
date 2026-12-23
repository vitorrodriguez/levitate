/** Which extension may receive the token: the ID derived from the `key` in its manifest. */
import crypto from 'node:crypto';
import path from 'node:path';
import { parseExtensionIds } from './config.js';
import { readJsonFile, type JsonObject } from './install-files.js';

/** ID that Chrome gives the extension. Without `key`, it depends on the folder and cannot be known here. */
export function resolveExtensionId(extensionDir: string): string | null {
  const manifest = readJsonFile(path.join(extensionDir, 'manifest.json'));
  const key = manifest.state === 'ok' ? manifest.data.key : undefined;
  if (typeof key !== 'string') return null;
  const hex = crypto.createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

/** Adds the new IDs to those already there: in the migration, the old extension still gets in. */
export function mergeExtensionIds(config: JsonObject, ...ids: Array<string | null | undefined>): string[] {
  return parseExtensionIds([...(parseExtensionIds(config.allowedExtensionId) ?? []), ...ids]) ?? [];
}
