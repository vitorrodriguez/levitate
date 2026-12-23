// Builds release/Levitate-<version>-test.zip: the installer for testers and, in the app/ folder, what the
// one-button update uses. Run it after `npm run build` (`npm run package:test` runs the check first).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeZip } from './zip.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const releaseDir = path.join(root, 'scripts', 'release');
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));

function listFiles(dir, base = '') {
  return fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap((entry) => {
    const name = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Link no pacote: ${name}`);
    return entry.isDirectory() ? listFiles(dir, name) : [name];
  });
}

/** Code and license. Types, maps and documentation of dependencies do not run and are left out. */
const RUNTIME = /\.(?:js|mjs|cjs|json)$|(?:^|\/)(?:licen[sc]e|notice|copying)[A-Za-z0-9.-]*$/i;

/** Production dependencies, with the version and location package-lock.json says. */
function productionPackages() {
  return Object.entries(readJson('package-lock.json').packages)
    .filter(([dir, info]) => dir.startsWith('node_modules/') && !info.dev && !info.link && !info.devOptional)
    .map(([dir]) => dir);
}

/** Git may change the line endings of our files; the owner's zip must come out the same as CI's. */
const own = (name, data, from) =>
  from.startsWith('node_modules/') || /\.(?:png|woff2)$/.test(name) ? data : Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n'));

/** Everything that goes in `app/`, from path in the package to content. */
export function collectApp() {
  const app = new Map();
  const add = (from, to, keep = () => true) => {
    const source = path.join(root, from);
    if (!fs.existsSync(source)) throw new Error(`Missing ${from}: run npm run build first.`);
    for (const name of listFiles(source)) {
      if (keep(name)) app.set(`${to}/${name}`, own(name, fs.readFileSync(path.join(source, name)), from));
    }
  };
  const { name, version, license, engines } = readJson('package.json');
  app.set('package.json', Buffer.from(`${JSON.stringify({ name, version, private: true, type: 'module', license, engines }, null, 2)}\n`));
  // The `shared` package goes in as an ordinary folder: the link npm creates holds this machine's path.
  for (const [from, to] of [['bridge', 'packages/bridge'], ['shared', 'node_modules/@agy-chrome/shared']]) {
    app.set(`${to}/package.json`, own('package.json', fs.readFileSync(path.join(root, 'packages', from, 'package.json')), from));
    add(`packages/${from}/dist/src`, `${to}/dist/src`, (file) => file.endsWith('.js'));
  }
  for (const dir of productionPackages()) {
    add(dir, dir, (file) => RUNTIME.test(file) && !file.split('/').includes('node_modules'));
  }
  add('packages/extension/dist', 'extension', (file) => !file.endsWith('.map'));
  // Without the page guard the extension loads, but no click or read action works.
  for (const file of ['extension/page-guard.js', 'packages/bridge/dist/src/main.js']) {
    if (!app.has(file)) throw new Error(`Missing ${file}: run npm run build first.`);
  }
  const versions = [readJson('packages/extension/public/manifest.json').version, readJson('packages/bridge/package.json').version];
  if (versions.some((v) => v !== version)) throw new Error('The program and the extension have different versions.');
  return { version, app };
}

/** `files.json`: the update checks each file against it, on arrival and after a power cut. */
export function withFileList(version, app) {
  const names = [...app.keys()].sort();
  const files = Object.fromEntries(
    names.map((name) => {
      const data = app.get(name);
      return [name, [data.length, crypto.createHash('sha256').update(data).digest('base64')]];
    })
  );
  const list = Buffer.from(JSON.stringify({ version, files }));
  return [...names.map((name) => ({ name: `app/${name}`, data: app.get(name) })), { name: 'app/files.json', data: list }];
}

/** PowerShell 5.1 and Notepad only read accents in UTF-8 with BOM. */
const withBom = (text) => Buffer.from(`\uFEFF${text.replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n')}`, 'utf8');

function installerFiles(version) {
  const read = (file) => fs.readFileSync(path.join(releaseDir, file), 'utf8');
  const { extensionId } = JSON.parse(read('extension-key.json'));
  const starter = (script) =>
    Buffer.from(
      [
        '@echo off',
        // By full path: the zip may have been extracted into a folder full of downloads.
        '"%SystemRoot%\\System32\\chcp.com" 65001 >nul',
        `"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0${script}"`,
        'echo.',
        'pause',
        '',
      ].join('\r\n')
    );
  return [
    { name: 'Install Levitate.cmd', data: starter('install.ps1') },
    { name: 'Uninstall Levitate.cmd', data: starter('uninstall.ps1') },
    { name: 'install.ps1', data: withBom(read('install.ps1')) },
    { name: 'uninstall.ps1', data: withBom(read('uninstall.ps1')) },
    // The name in the zip is in the closed list of `update-package.ts`: it only changes together with it.
    { name: 'README.txt', data: withBom(read('README.txt').replaceAll('{{VERSION}}', version)) },
    { name: 'levitate-release.json', data: Buffer.from(`${JSON.stringify({ version, extensionId }, null, 2)}\n`) },
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version, app } = collectApp();
  const name = `Levitate-${version}-test`;
  const files = [...installerFiles(version), ...withFileList(version, app)];
  const zip = path.join(root, 'release', `${name}.zip`);
  fs.mkdirSync(path.dirname(zip), { recursive: true });
  fs.writeFileSync(zip, writeZip(files.map((file) => ({ ...file, name: `${name}/${file.name}` }))));
  console.log(`Test package ready: ${path.relative(root, zip)} (${files.length} files, ${(fs.statSync(zip).size / 1e6).toFixed(1)} MB)`);
}
