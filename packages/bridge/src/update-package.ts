/**
 * What a version package may contain. The zip is the same as the installer's: the update uses only the
 * `app/` folder, and the rest must be one of the installer's files.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { UpdateError } from './update-error.js';
import { assertSafeName, readZip, type ZipEntry, type ZipLimits } from './update-zip.js';

const LIMITS: ZipLimits = { maxFiles: 8_000, maxFileBytes: 16 * 1024 * 1024, maxTotalBytes: 120 * 1024 * 1024 };

/** List of everything in `app/`, with the SHA-256 in base64. */
export const FILE_LIST = 'files.json';
const INSTALLER_FILES = new Set([
  'Install Levitate.cmd',
  'Uninstall Levitate.cmd',
  'install.ps1',
  'uninstall.ps1',
  'README.txt',
  'levitate-release.json',
]);
/** Nothing the system runs on its own: no `.exe`, no `.dll`, no `.node`, no `.cmd`. */
const ALLOWED_FILE =
  /^(?:package\.json|(?:packages\/bridge|node_modules)\/.*(?:\.(?:js|mjs|cjs|json)|\/(?:licen[sc]e|notice|copying)[A-Za-z0-9.-]*)|extension\/.*\.(?:js|css|html|json|png)|extension\/fonts\/(?:[a-z-]+\.woff2|OFL\.txt))$/i;
const REQUIRED = [
  'package.json',
  'packages/bridge/package.json',
  'packages/bridge/dist/src/cli.js',
  'packages/bridge/dist/src/main.js',
  'packages/bridge/dist/src/self-check.js',
  'node_modules/@agy-chrome/shared/dist/src/index.js',
  'extension/manifest.json',
  'extension/background.js',
  'extension/page-guard.js',
  'extension/sidepanel.html',
];

const listSchema = z.object({
  version: z.string(),
  files: z.record(z.string(), z.tuple([z.number().int().min(0), z.string().length(44)])),
});
/** Path inside the version, size and SHA-256 in base64. */
export type FileList = z.infer<typeof listSchema>;

export const sha256 = (data: Uint8Array): string => crypto.createHash('sha256').update(data).digest('base64');

export function parseFileList(text: string): FileList | null {
  try {
    const parsed = listSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface UpdatePackage {
  /** Text of `files.json`, written as it came. */
  listText: string;
  files: Array<{ path: string; size: number; read(): Buffer }>;
  totalBytes: number;
}

export interface PackageExpectation {
  version: string;
  /**
   * `key` of the current manifest. A different one would give the extension another ID, without the
   * conversations or the token.
   */
  extensionKey: string;
  permissions: readonly string[];
}

const refuse = (why: string): never => {
  throw new UpdateError('damaged', `package refused: ${why}`);
};

function readJson(entry: ZipEntry | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(entry!.read().toString('utf8'));
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  } catch (err) {
    if (err instanceof UpdateError) throw err;
  }
  return refuse('invalid JSON');
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
export const manifestPermissions = (manifest: Record<string, unknown>): string[] =>
  ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions'].flatMap((k) => strings(manifest[k]));

/** Checks the whole zip before any file goes to disk. */
export function openPackage(zip: Buffer, expected: PackageExpectation): UpdatePackage {
  const root = `Levitate-${expected.version}`;
  const app = new Map<string, ZipEntry>();
  for (const entry of readZip(zip, LIMITS)) {
    const [folder = '', ...rest] = entry.name.split('/');
    if (folder !== root && folder !== `${root}-test`) refuse('folder of another version');
    if (rest[0] === 'app' && rest.length > 1) app.set(rest.slice(1).join('/'), entry);
    else if (rest.length !== 1 || !INSTALLER_FILES.has(rest[0]!)) refuse('file not in the list');
  }

  const listText = app.get(FILE_LIST)?.read().toString('utf8') ?? '';
  const list = parseFileList(listText);
  if (!list || list.version !== expected.version) return refuse('file list');
  app.delete(FILE_LIST);
  const listed = Object.entries(list.files);
  if (listed.length !== app.size) refuse('file not in the list');
  for (const name of REQUIRED) if (!app.has(name)) refuse(`missing ${name}`);

  let totalBytes = 0;
  const files = listed.map(([path, [size, hash]]) => {
    assertSafeName(path);
    const entry = app.get(path);
    if (!entry || !ALLOWED_FILE.test(path)) return refuse('file not in the list');
    if (entry.size !== size) refuse('size differs from the list');
    totalBytes += size;
    const read = (): Buffer => {
      const data = entry.read();
      return sha256(data) === hash ? data : refuse('content differs from the list');
    };
    return { path, size, read };
  });

  const manifest = readJson(app.get('extension/manifest.json'));
  if (manifest.manifest_version !== 3 || manifest.version !== expected.version) refuse('extension version');
  if (manifest.key !== expected.extensionKey) refuse('extension identity');
  // Chrome grants a new permission without telling whoever loaded the folder: the panel is what tells, and
  // it can only tell about what is in the signed manifest.
  if (manifestPermissions(manifest).some((p) => !expected.permissions.includes(p))) refuse('permission not announced');
  if (readJson(app.get('package.json')).version !== expected.version) refuse('program version');
  return { listText, files, totalBytes };
}
