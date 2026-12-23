/** Fake installation, package and release server, used by the update tests. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { storeOf } from '../src/install-versions.js';
import { ENVELOPE_NAME } from '../src/update-download.js';
import { sealEnvelope } from '../src/update-manifest.js';
import { openPackage, type UpdatePackage } from '../src/update-package.js';
import type { Transport } from '../src/update-transport.js';

const RELEASE_SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../scripts/release');
const load = (file: string) => import(pathToFileURL(path.join(RELEASE_SCRIPTS, file)).href);
const { writeZip } = (await load('zip.mjs')) as { writeZip(files: Arquivo[]): Buffer };
const { withFileList } = (await load('build-test-package.mjs')) as {
  withFileList(version: string, app: Map<string, Buffer>): Arquivo[];
};
export { writeZip };

export interface Arquivo {
  name: string;
  data: Buffer;
}

export const REPO = 'https://github.com/exemplo/levitate';
export const KEY = 'chave-publica-da-extensao';
export const PERMISSIONS = ['tabs', 'storage'];

export function parDeChaves(): { privateKey: crypto.KeyObject; publicKey: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

/** The smallest program that passes verification. Each file states the version, to expose mixing. */
export function programa(version: string): Map<string, Buffer> {
  const js = (name: string) => Buffer.from(`// ${name} ${version}\n`);
  const app = new Map<string, Buffer>([
    ['package.json', Buffer.from(JSON.stringify({ version, type: 'module' }))],
    ['packages/bridge/package.json', Buffer.from(JSON.stringify({ version, type: 'module' }))],
    ['extension/manifest.json', Buffer.from(JSON.stringify({ manifest_version: 3, version, key: KEY, permissions: PERMISSIONS }))],
    ['packages/bridge/dist/src/self-check.js', Buffer.from(`process.stdout.write('${version}')`)],
    ['node_modules/ws/LICENSE', Buffer.from('MIT')],
  ]);
  for (const name of [
    'packages/bridge/dist/src/cli.js',
    'packages/bridge/dist/src/main.js',
    'node_modules/@agy-chrome/shared/dist/src/index.js',
    'extension/background.js',
    'extension/page-guard.js',
    'extension/sidepanel.html',
  ]) {
    app.set(name, js(name));
  }
  return app;
}

export function arquivosDoPacote(version: string, app = programa(version)): Arquivo[] {
  const root = `Levitate-${version}-test`;
  return [{ name: 'install.ps1', data: Buffer.from('#') }, ...withFileList(version, app)].map((file) => ({
    ...file,
    name: `${root}/${file.name}`,
  }));
}
export const pacote = (version: string, app?: Map<string, Buffer>): Buffer => writeZip(arquivosDoPacote(version, app));

export const abrir = (zip: Buffer, version: string): UpdatePackage =>
  openPackage(zip, { version, extensionKey: KEY, permissions: PERMISSIONS });

export function manifesto(version: string, zip: Buffer, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version,
    package: {
      name: `Levitate-${version}-test.zip`,
      size: zip.length,
      sha256: crypto.createHash('sha256').update(zip).digest('hex'),
    },
    minNode: 20,
    permissions: PERMISSIONS,
    notes: { pt: ['Novidade de exemplo'], en: ['Sample change'] },
    ...extra,
  });
}

/**
 * Packaged installation in a temporary folder, with accented characters and spaces in the path, like many
 * people's.
 */
export function instalar(version: string): { root: string; configDir: string; apagar(): void } {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate atualização-'));
  const root = path.join(top, 'Levitate');
  for (const [name, data] of programa(version)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), data);
  }
  const configDir = path.join(top, 'config');
  fs.mkdirSync(configDir);
  return { root, configDir, apagar: () => fs.rmSync(top, { recursive: true, force: true }) };
}

/** Difference between what is in `dir` and the version's program, only within `prefixo`. */
export function diferencas(dir: string, version: string, prefixo = ''): string[] {
  return [...programa(version)]
    .filter(([name]) => name.startsWith(prefixo))
    .filter(([name, data]) => {
      const file = path.join(dir, name);
      return !fs.existsSync(file) || !fs.readFileSync(file).equals(data);
    })
    .map(([name]) => name);
}
export const pastaDaVersao = (root: string, version: string, base: string): string =>
  version === base ? root : storeOf(root, version);

/**
 * Local server in place of GitHub. The transport only swaps the connection's destination, never the address
 * check.
 */
export async function servidorDeRelease(handler: http.RequestListener): Promise<{
  transport: Transport;
  pedidos: string[];
  fechar(): Promise<void>;
}> {
  const pedidos: string[] = [];
  const server = http.createServer((req, res) => {
    pedidos.push(`${req.headers.host}${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    pedidos,
    transport: (url, signal) =>
      new Promise((resolve, reject) => {
        const options = { host: '127.0.0.1', port, path: url.pathname, signal, agent: false, headers: { Host: url.host } };
        http.request(options, resolve).on('error', reject).end();
      }),
    fechar: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Publishes a signed version as GitHub would. */
export function publicar(
  version: string,
  zip: Buffer,
  privateKey: crypto.KeyObject,
  text = manifesto(version, zip)
): http.RequestListener {
  const envelope = sealEnvelope(text, privateKey);
  return (req, res) => {
    if (req.url?.endsWith(`/${ENVELOPE_NAME}`)) res.end(envelope);
    else if (req.url?.endsWith('.zip')) res.end(zip);
    else res.writeHead(404).end();
  };
}
