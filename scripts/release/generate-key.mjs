// Creates the key pair that signs Levitate versions. The owner runs it once, on their computer:
//
//   node scripts/release/generate-key.mjs <file.pem outside any repository>
//
// The private key stays only in that file, protected by a password. The public one is shown on screen and
// goes to `packages/shared/src/release.ts`. What to do if it is lost or leaks is in SIGNING.md.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertOutsideRepository, assertOwnComputer, readPassphrase, runScript } from './key.mjs';

const MIN_PASSPHRASE = 14;

export function createKey(file, passphrase) {
  assertOutsideRepository(file);
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`the passphrase needs at least ${MIN_PASSPHRASE} characters`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase });
  // `wx`: never writes over a key that already exists.
  fs.writeFileSync(file, pem, { flag: 'wx', mode: 0o600 });
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

async function main([file, ...rest]) {
  if (!file || rest.length > 0) throw new Error('uso: node scripts/release/generate-key.mjs <arquivo.pem>');
  assertOwnComputer();
  const target = path.resolve(file);
  assertOutsideRepository(target);
  if (/onedrive|dropbox|google drive|icloud/i.test(target)) {
    console.warn('WARNING: this folder seems to be copied to the cloud. Prefer a USB drive or a folder that stays on this computer.');
  }
  const publicKey = createKey(target, await readPassphrase({ confirm: true }));
  console.log(`Private key saved in ${target}. Keep an offline copy, and the passphrase in another place.`);
  console.log('Public key, for UPDATE_PUBLIC_KEYS in packages/shared/src/release.ts:');
  console.log(publicKey);
}

runScript(import.meta.url, main);
