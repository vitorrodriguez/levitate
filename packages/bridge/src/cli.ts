#!/usr/bin/env node
/**
 * Launcher. This path is recorded in the agents, in Chrome and in autostart, and the update does not change
 * it: it only finds out which version is current and loads that version's `main.js` in this same process.
 */
import { pathToFileURL } from 'node:url';
import { chooseAfterFailure, chooseProgram, findInstallRoot, hasAnswered, mainOf } from './install-versions.js';

/** Generous: on a slow computer, the new version takes a few seconds to check itself on the first start. */
const START_LIMIT_MS = 60_000;

type Program = { main: () => Promise<void> };
const load = (dir: string): Promise<Program> => import(pathToFileURL(mainOf(dir)).href) as Promise<Program>;

async function start(): Promise<void> {
  const root = findInstallRoot(import.meta.url);
  const command = process.argv[2] || 'daemon';
  const chosen = chooseProgram(root, command);
  let running = chosen;
  // A version that loads and never serves would sit in memory: whoever started it may already be gone.
  if (command === 'daemon' && chosen !== root) {
    setTimeout(() => {
      if (running !== root && !hasAnswered(running)) process.exit(1);
    }, START_LIMIT_MS).unref();
  }
  const program = await load(chosen).catch((err: unknown) => {
    const other = chosen === root ? root : chooseAfterFailure(root, command);
    if (other === chosen) throw err;
    console.error('[levitate] The new version did not load; using the previous one.', err);
    running = other;
    return load(other);
  });
  await program.main();
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
