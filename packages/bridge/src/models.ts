/**
 * Model list from `agy models`. The last good list stays in the configuration folder: when the program
 * fails, the panel receives the saved list (or none), never a made-up one.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgyModelInfo, ModelListSource } from '@agy-chrome/shared';
import { agyCommand } from './agy-runner.js';
import { getConfigDir } from './config.js';

export const MODELS_CACHE_FILE = 'models-cache.json';

const MAX_MODELS = 100;
const MAX_LABEL = 60;
/** Goes as an argument of `--model`: it cannot start with `-` or contain spaces. */
const MODEL_ID = /^[A-Za-z0-9][\w.:/@+-]{0,127}$/;

export interface ModelList {
  models: AgyModelInfo[];
  source: ModelListSource;
  /** When the list was obtained from the program (only for `saved`). */
  savedAt?: number;
}

/** The label is outside text: no control or direction characters, and limited in size. */
function cleanModel(id: unknown, label: unknown): AgyModelInfo | null {
  if (typeof id !== 'string' || typeof label !== 'string' || !MODEL_ID.test(id)) return null;
  const text = label.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return text ? { id, label: Array.from(text).slice(0, MAX_LABEL).join('') } : null;
}

function cleanList(entries: Array<[unknown, unknown]>): AgyModelInfo[] {
  const byId = new Map<string, AgyModelInfo>();
  for (const [id, label] of entries) {
    const model = cleanModel(id, label);
    if (model && !byId.has(model.id) && byId.size < MAX_MODELS) byId.set(model.id, model);
  }
  return [...byId.values()];
}

/** One line per model: id, tab, label. A line out of format is ignored. */
export function parseAgyModels(stdout: string): AgyModelInfo[] {
  return cleanList(
    stdout.split(/\r?\n/).flatMap((line): Array<[string, string]> => {
      const tab = line.indexOf('\t');
      return tab > 0 ? [[line.slice(0, tab).trim(), line.slice(tab + 1)]] : [];
    })
  );
}

/** `null` on any failure: program missing, timeout, error exit or no valid line. */
function runAgyModels(agyBinary: string, timeoutMs: number): Promise<AgyModelInfo[] | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let child;
    try {
      child = spawn(...agyCommand(agyBinary, ['models']), {
        cwd: getConfigDir(),
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const models = code === 0 ? parseAgyModels(Buffer.concat(chunks).toString('utf8')) : [];
      resolve(models.length > 0 ? models : null);
    });
  });
}

function readCache(file: string): ModelList {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { savedAt?: unknown; models?: unknown };
    const models = cleanList(
      (Array.isArray(raw.models) ? raw.models : []).map(
        (m): [unknown, unknown] => [m?.id, m?.label]
      )
    );
    if (models.length > 0) {
      return { models, source: 'saved', savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : undefined };
    }
  } catch {
    // No file or a damaged file: there is no list.
  }
  return { models: [], source: 'none' };
}

function writeCache(file: string, models: AgyModelInfo[]): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ savedAt: Date.now(), models }), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch {
    // Failing to save the list must not prevent delivering the one that just arrived.
  }
}

const running = new Map<string, Promise<ModelList>>();

/** Simultaneous requests (connection and panel) share a single run. */
export function listAgyModels(agyBinary = 'agy', timeoutMs = 15_000): Promise<ModelList> {
  const file = path.join(getConfigDir(), MODELS_CACHE_FILE);
  const key = `${agyBinary}\n${file}`;
  let pending = running.get(key);
  if (!pending) {
    pending = runAgyModels(agyBinary, timeoutMs)
      .then((models): ModelList => {
        if (!models) return readCache(file);
        writeCache(file, models);
        return { models, source: 'current' };
      })
      .finally(() => running.delete(key));
    running.set(key, pending);
  }
  return pending;
}
