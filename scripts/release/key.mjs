// What the two owner key scripts share: where it may be and how the password is read.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { insideRepository } from './leak-gate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Follows links before deciding: a link into the repository also counts. */
export function assertOutsideRepository(file) {
  const folder = path.dirname(path.resolve(file));
  if (!fs.existsSync(folder)) throw new Error('the folder of the key does not exist');
  const real = path.join(fs.realpathSync(folder), path.basename(file));
  const inProject = !path.relative(fs.realpathSync(ROOT), real).startsWith('..') && !path.isAbsolute(path.relative(fs.realpathSync(ROOT), real));
  if (inProject || insideRepository(real)) throw new Error('the key cannot be inside a repository');
}

/** On a CI server the key would be within reach of whoever took the GitHub account. */
export function assertOwnComputer() {
  if (process.env.CI || process.env.GITHUB_ACTIONS) throw new Error('the key of the owner is never used on an integration server');
}

/**
 * Through input, and not through argument or variable: both stay in history and visible to other programs.
 */
export async function readPassphrase({ confirm = false } = {}) {
  if (!process.stdin.isTTY) {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    return text.split(/\r?\n/)[0];
  }
  const ask = (question) =>
    new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      process.stdout.write(question);
      // Does not echo what is typed.
      rl._writeToOutput = () => {};
      rl.question('', (answer) => {
        rl.close();
        process.stdout.write('\n');
        resolve(answer);
      });
    });
  const passphrase = await ask('Passphrase of the key: ');
  if (confirm && (await ask('Repita a senha: ')) !== passphrase) throw new Error('the passphrases are different');
  return passphrase;
}

export function runScript(moduleUrl, main) {
  if (!process.argv[1] || path.resolve(process.argv[1]) !== fileURLToPath(moduleUrl)) return;
  main(process.argv.slice(2)).catch((err) => {
    console.error(`REPROVADO: ${err.detail || err.message}`);
    process.exitCode = 1;
  });
}
