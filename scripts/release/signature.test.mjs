// Tests the owner's key scripts with keys created and deleted here. Needs `npm run build`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectApp, withFileList } from './build-test-package.mjs';
import { writeZip } from './zip.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-key-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const PASSPHRASE = 'frase inventada para o teste';
const env = { ...process.env, CI: '', GITHUB_ACTIONS: '' };
const run = (script, args, { input = `${PASSPHRASE}\n`, extra = {} } = {}) => {
  const res = spawnSync(process.execPath, [path.join(HERE, script), ...args], { input, encoding: 'utf8', env: { ...env, ...extra } });
  return { code: res.status, out: res.stdout + res.stderr };
};

const keyFile = path.join(dir, 'dono.pem');
const created = run('generate-key.mjs', [keyFile]);
const publicKey = /^MCowBQYDK2VwAyEA\S+$/m.exec(created.out)?.[0];

/** The real package, with the constants the owner will fill in before the first release. */
function packageWith({ key = publicKey, repository = 'https://github.com/exemplo/levitate', version } = {}) {
  const { version: current, app } = collectApp();
  const file = 'node_modules/@agy-chrome/shared/dist/src/release.js';
  const text = app
    .get(file)
    .toString()
    .replace("REPOSITORY_URL = ''", `REPOSITORY_URL = '${repository}'`)
    .replace('UPDATE_PUBLIC_KEYS = []', `UPDATE_PUBLIC_KEYS = ['${key}']`);
  app.set(file, Buffer.from(text));
  const zip = path.join(dir, `Levitate-${version ?? current}-test.zip`);
  fs.writeFileSync(zip, writeZip(withFileList(current, app).map((f) => ({ ...f, name: `Levitate-${current}-test/${f.name}` }))));
  return { zip, current };
}
const notes = path.join(dir, 'notes.json');
fs.writeFileSync(notes, JSON.stringify({ pt: ['Novidade de exemplo'], en: ['Sample change'] }));
const sign = (zip, args = [], options) => run('sign-package.mjs', ['--key', keyFile, '--zip', zip, '--notes', notes, ...args], options);

describe('owner\'s key', () => {
  it('is created outside the repository, with a password, and only the public one shows', () => {
    assert.equal(created.code, 0, created.out);
    assert.ok(publicKey);
    const pem = fs.readFileSync(keyFile, 'utf8');
    assert.match(pem, /BEGIN ENCRYPTED PRIVATE KEY/);
    assert.ok(!created.out.includes('PRIVATE KEY') && !created.out.includes(PASSPHRASE));
    assert.equal(crypto.createPrivateKey({ key: pem, passphrase: PASSPHRASE }).asymmetricKeyType, 'ed25519');
    assert.throws(() => crypto.createPrivateKey({ key: pem, passphrase: 'outra senha qualquer' }));
  });

  it('is not created inside a repository, not even through a link, not over another one', () => {
    const inside = path.join(HERE, 'nao-pode.pem');
    const other = path.join(dir, 'outro-repositorio');
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    const link = path.join(dir, 'atalho');
    fs.symlinkSync(HERE, link, 'junction');
    for (const file of [inside, path.join(other, 'x.pem'), path.join(link, 'nao-pode.pem')]) {
      const res = run('generate-key.mjs', [file]);
      assert.equal(res.code, 1, file);
      assert.match(res.out, /inside a repository/);
      assert.equal(fs.existsSync(file), false);
    }
    fs.unlinkSync(link);
    const before = fs.readFileSync(keyFile);
    assert.equal(run('generate-key.mjs', [keyFile]).code, 1);
    assert.ok(fs.readFileSync(keyFile).equals(before));
  });

  it('requires a long password and refuses an CI server', () => {
    const target = path.join(dir, 'curta.pem');
    assert.match(run('generate-key.mjs', [target], { input: 'curta\n' }).out, /passphrase needs/);
    assert.match(run('generate-key.mjs', [target], { extra: { CI: 'true' } }).out, /integration server/);
    assert.equal(fs.existsSync(target), false);
  });
});

describe('package signature', () => {
  const envelope = path.join(dir, 'levitate-update.json');

  it('signs the real package, and the installation accepts it', async () => {
    const { zip, current } = packageWith();
    const res = sign(zip);
    assert.equal(res.code, 0, res.out);
    const { openEnvelope, assertPackageBytes } = await import('../../packages/bridge/dist/src/update-manifest.js');
    const manifest = openEnvelope(fs.readFileSync(envelope, 'utf8'), [publicKey]);
    assertPackageBytes(fs.readFileSync(zip), manifest.package);
    assert.equal(manifest.version, current);
    assert.ok(manifest.permissions.includes('nativeMessaging'));
    fs.rmSync(envelope);
  });

  it('does not sign what the installation would refuse, nor a version that would not receive the next one', () => {
    const cases = [
      [{ key: 'outra' }, /does not carry the public key/],
      [{ repository: '' }, /does not have the repository address/],
      [{ version: '9.9.9' }, /another version/],
    ];
    for (const [change, reason] of cases) {
      const res = sign(packageWith(change).zip);
      assert.equal(res.code, 1);
      assert.match(res.out, reason);
      assert.equal(fs.existsSync(envelope), false);
    }
  });

  it('changing the key is a separate request', () => {
    const { zip } = packageWith({ key: 'a-new-key' });
    assert.equal(sign(zip, ['--change-key']).code, 0);
    fs.rmSync(envelope);
  });

  it('refuses a wrong password and an CI server', () => {
    const { zip } = packageWith();
    assert.match(sign(zip, [], { input: 'senha errada mesmo\n' }).out, /wrong passphrase/);
    assert.match(sign(zip, [], { extra: { GITHUB_ACTIONS: 'true' } }).out, /integration server/);
    assert.equal(fs.existsSync(envelope), false);
  });
});
