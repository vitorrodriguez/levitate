import fs from 'node:fs';
import path from 'node:path';

/** Copies a folder. `fs.cpSync` of Node 22.24 fails on Windows when the path has an accent. */
export function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [path.join(from, entry.name), path.join(to, entry.name)];
    if (entry.isDirectory()) copyTree(source, target);
    else fs.copyFileSync(source, target);
  }
}
