/** What `setup` changed, so that `uninstall` can put back what was there before. */
import path from 'node:path';
import type { CliAgent } from './install-cli-agents.js';
import type { InstallContext } from './install-context.js';
import { isObject, readJsonFile } from './install-files.js';
import type { Agent, ServerEntry } from './install-mcp.js';

export interface Receipt {
  mcp: Partial<Record<Agent, { previous: ServerEntry | null }>>;
  /**
   * OpenCode and Codex. `had`, only OpenCode: the objects for servers its configuration already had.
   * `hadSetting`: whether the previous entry had the setting `setup` adds.
   */
  cli?: Partial<Record<CliAgent, { previous: ServerEntry | null; had?: string[]; hadSetting?: boolean }>>;
  claudeFileCreated?: boolean;
  claudeKeyCreated?: boolean;
  /** `previous` in base64. */
  autostart?: { previous: string | null };
  /** The scheduled task of another installation, which `setup` turned off. */
  taskDisabled?: boolean;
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
