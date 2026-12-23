/** What `setup` changed, so that `uninstall` can put back what was there before. */
import path from 'node:path';
import type { InstallContext } from './install-context.js';
import { isObject, readJsonFile } from './install-files.js';
import type { Agent, ServerEntry } from './install-mcp.js';

export interface Receipt {
  mcp: Partial<Record<Agent, { previous: ServerEntry | null }>>;
  claudeFileCreated?: boolean;
  claudeKeyCreated?: boolean;
  /** `previous` in base64. */
  autostart?: { previous: string | null };
  /** `allowedExtensionId` from before. */
  extensionIds?: { previous: unknown };
  /** The Native Messaging registration that was there instead of ours. */
  nativeHost?: { previous: string | null };
}

export const receiptPath = (ctx: InstallContext): string => path.join(ctx.configDir, 'install-receipt.json');

export function readReceipt(ctx: InstallContext): Receipt {
  const file = readJsonFile(receiptPath(ctx));
  const data = file.state === 'ok' ? (file.data as unknown as Receipt) : undefined;
  return { ...data, mcp: isObject(data?.mcp) ? data.mcp : {} };
}
