// Signs a ready version. The owner runs it on their computer, with the zip downloaded from CI and checked:
//
//   node scripts/release/sign-package.mjs --key <file.pem> --zip <package.zip> --notes <notes.json>
//
// Notes: { "pt": ["O que mudou, em uma linha"], "en": ["What changed, in one line"] }. Writes
// `levitate-update.json` next to the zip. The two go together in the release. Step by step in SIGNING.md.
// --change-key: only when the new version brings another key in place of this one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertOutsideRepository, assertOwnComputer, readPassphrase, runScript } from './key.mjs';

// The same code each person's computer uses to check: if it refuses, there is nothing to sign.
const BUILT = '../../packages/bridge/dist/src';
const load = async () => {
  try {
    const [manifest, pack, zip, { ENVELOPE_NAME }] = await Promise.all([
      import(`${BUILT}/update-manifest.js`),
      import(`${BUILT}/update-package.js`),
      import(`${BUILT}/update-zip.js`),
      import(`${BUILT}/update-download.js`),
    ]);
    return { ...manifest, ...pack, ...zip, ENVELOPE_NAME };
  } catch {
    throw new Error('run npm run build first');
  }
};

const EXTENSION_KEY = JSON.parse(fs.readFileSync(new URL('./extension-key.json', import.meta.url), 'utf8')).key;
const publicOf = (privateKey) =>
  crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');

/** Text of `levitate-update.json`, already checked as the person's installation would check it. */
export async function signPackage({ zip, name, notes, privateKey, changingKey = false }) {
  const kit = await load();
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('the key is not Ed25519');
  const version = /^Levitate-(\d+\.\d+\.\d+)(?:-test)?\.zip$/.exec(name)?.[1];
  if (!version) throw new Error('the zip name is not Levitate-<version>.zip');

  const entries = kit.readZip(zip, { maxFiles: 8_000, maxFileBytes: 2 ** 24, maxTotalBytes: 2 ** 27 });
  const read = (file) => {
    const entry = entries.find((e) => e.name.endsWith(`/app/${file}`));
    if (!entry) throw new Error(`falta ${file} no zip`);
    return entry.read().toString('utf8');
  };
  const permissions = [...new Set(kit.manifestPermissions(JSON.parse(read('extension/manifest.json'))))];
  const minNode = Number(/>=\s*(\d+)/.exec(JSON.parse(read('package.json')).engines?.node ?? '')?.[1]);
  kit.openPackage(zip, { version, extensionKey: EXTENSION_KEY, permissions }).files.forEach((file) => file.read());

  const publicKey = publicOf(privateKey);
  const constants = read('node_modules/@agy-chrome/shared/dist/src/release.js');
  // Without the key inside it, this version would be the last one people can receive through the button.
  if (!constants.includes(publicKey) && !changingKey) throw new Error('the version in the zip does not carry the public key of this key');
  if (!/REPOSITORY_URL = '\S+'/.test(constants)) throw new Error('the version in the zip does not have the repository address');

  const manifest = JSON.stringify({
    version,
    package: { name, size: zip.length, sha256: crypto.createHash('sha256').update(zip).digest('hex') },
    minNode,
    permissions,
    notes: { pt: notes.pt, en: notes.en },
  });
  const envelope = kit.sealEnvelope(manifest, privateKey);
  kit.assertPackageBytes(zip, kit.openEnvelope(envelope, [publicKey]).package);
  return { envelope, version, permissions, fileName: kit.ENVELOPE_NAME };
}

async function main(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--change-key') options.changingKey = true;
    else if (['--key', '--zip', '--notes'].includes(argv[i]) && argv[i + 1]) options[argv[i].slice(2)] = path.resolve(argv[(i += 1)]);
    else throw new Error(`unknown option, or without a value: ${argv[i]}`);
  }
  if (!options.key || !options.zip || !options.notes) throw new Error('usage: --key <file.pem> --zip <package.zip> --notes <notes.json>');
  assertOwnComputer();
  assertOutsideRepository(options.key);
  const pem = fs.readFileSync(options.key);
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey({ key: pem, passphrase: await readPassphrase() });
  } catch {
    throw new Error('could not open the key: wrong passphrase or invalid file');
  }
  const signed = await signPackage({
    zip: fs.readFileSync(options.zip),
    name: path.basename(options.zip),
    notes: JSON.parse(fs.readFileSync(options.notes, 'utf8')),
    privateKey,
    changingKey: options.changingKey,
  });
  const target = path.join(path.dirname(options.zip), signed.fileName);
  fs.writeFileSync(target, signed.envelope);
  console.log(`Version ${signed.version} signed: ${target}`);
  console.log(`Permissions it asks Chrome for: ${signed.permissions.join(', ')}`);
}

runScript(import.meta.url, main);
