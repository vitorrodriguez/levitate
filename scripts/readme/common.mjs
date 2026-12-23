/** Options and small helpers shared by the parts of `readme-images.mjs`. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=') || '';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OUT = path.resolve(option('out') || path.join(ROOT, 'docs', 'images'));
export const KEEP = option('keep');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const J = JSON.stringify;
/** Pixels for each point, so that the text stays sharp on dense screens. */
export const SCALE = 2;

