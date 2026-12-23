import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { personEnv } from './install-context.js';

export interface ChromeLaunchResult {
  launched: boolean;
  executable?: string;
  error?: string;
}

function getCandidateChromePaths(): string[] {
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env.LOCALAPPDATA || '';
    return [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localApp
        ? [path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe')]
        : []),
    ];
  }

  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }

  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
}

export function findChromeExecutable(overridePath?: string): string | null {
  const chosen = overridePath?.trim();
  if (chosen && path.isAbsolute(chosen) && fs.existsSync(chosen)) {
    return chosen;
  }
  for (const candidate of getCandidateChromePaths()) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function launchChrome(overridePath?: string): ChromeLaunchResult {
  const executable = findChromeExecutable(overridePath);
  if (!executable) {
    return {
      launched: false,
      error:
        'Google Chrome executable not found. Open Chrome manually or set "chromePath" in ~/.agy-chrome-bridge/config.json.',
    };
  }

  try {
    const child = spawn(executable, ['--new-window', 'about:blank'], {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
      env: personEnv(),
    });
    child.on('error', () => {});
    child.unref();
    return { launched: true, executable };
  } catch (err) {
    return {
      launched: false,
      executable,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
