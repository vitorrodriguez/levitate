import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findInstallRoot, launcherOf } from './install-versions.js';

export interface InstallClaudeMcpOptions {
  claudeJsonPath?: string;
  cliEntryPath?: string;
  homeDir?: string;
}

export interface InstallClaudeMcpResult {
  claudeJsonPath: string;
  cliEntryPath: string;
  serverName: 'agy-chrome-bridge';
  updated: boolean;
}

export function installClaudeMcpConfig(
  options?: InstallClaudeMcpOptions
): InstallClaudeMcpResult {
  const homeDir = options?.homeDir ?? os.homedir();
  const claudeJsonPath = options?.claudeJsonPath ?? path.join(homeDir, '.claude.json');
  const cliEntryPath = path.resolve(options?.cliEntryPath ?? launcherOf(findInstallRoot(import.meta.url)));

  let root: Record<string, unknown> = {};
  if (fs.existsSync(claudeJsonPath)) {
    const raw = fs.readFileSync(claudeJsonPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Expected JSON object in ${claudeJsonPath}`);
      }
      root = parsed as Record<string, unknown>;
    }
  }

  const existingServers =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};

  existingServers['agy-chrome-bridge'] = {
    type: 'stdio',
    // By full path: the agent looks for a bare "node" in the project folder first.
    command: process.execPath,
    args: [cliEntryPath, 'mcp'],
    env: {
      LEVITATE_CALLER: 'claude',
    },
  };

  const nextRoot: Record<string, unknown> = {
    ...root,
    mcpServers: existingServers,
  };

  const dir = path.dirname(claudeJsonPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tmpPath = `${claudeJsonPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(nextRoot, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, claudeJsonPath);

  return {
    claudeJsonPath,
    cliEntryPath,
    serverName: 'agy-chrome-bridge',
    updated: true,
  };
}
