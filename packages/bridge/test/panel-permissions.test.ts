import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildFollowUpPrompt,
  buildInitialPrompt,
  buildScopedSettings,
  listPathsOutsideWorkspace,
  runAgyTurn,
  writePanelSettings,
} from '../src/agy-runner.js';

type Settings = ReturnType<typeof buildScopedSettings>;

const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

/**
 * Imitates what was measured on agy 1.6.1: resolves links, matches a folder and everything below it, and
 * deny always wins. With no rule at all the access passes: it is the worst case, with a global grant from
 * the user.
 */
function isAllowed(settings: Settings, tool: 'read_file' | 'write_file', target: string): boolean {
  let real = path.resolve(target);
  const tail: string[] = [];
  while (!fs.existsSync(real)) {
    tail.unshift(path.basename(real));
    real = path.dirname(real);
  }
  real = fold(path.join(fs.realpathSync.native(real), ...tail));
  return !settings.permissions.deny.some((rule) => {
    if (rule === `${tool}(*)`) return true;
    if (!rule.startsWith(`${tool}(`)) return false;
    const denied = fold(rule.slice(tool.length + 1, -1));
    return real === denied || real.startsWith(denied.endsWith(path.sep) ? denied : denied + path.sep);
  });
}

async function withTree(run: (dir: { root: string; ws: string; home: string; cfg: string }) => unknown): Promise<void> {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-perm-')));
  const home = path.join(root, 'home');
  const cfg = path.join(home, '.agy-chrome-bridge');
  const ws = path.join(cfg, 'workspace');
  const prev = process.env.AGY_BRIDGE_CONFIG_DIR;
  process.env.AGY_BRIDGE_CONFIG_DIR = cfg;
  try {
    for (const file of [
      path.join(ws, 'ok.txt'),
      path.join(ws, 'notes', 'n.md'),
      path.join(cfg, 'config.json'),
      path.join(home, '.ssh', 'id'),
      path.join(home, 'projeto', '.env'),
      path.join(root, 'fora.txt'),
    ]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
    }
    await run({ root, ws, home, cfg });
  } finally {
    if (prev === undefined) delete process.env.AGY_BRIDGE_CONFIG_DIR;
    else process.env.AGY_BRIDGE_CONFIG_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('S4: panel agent permissions', () => {
  it('reads only the working folder, even with reading allowed in the agy global permissions', () =>
    withTree(({ root, ws, home, cfg }) => {
      const settings = buildScopedSettings(ws, { homeDir: home });
      assert.equal(settings.agentMode, '', 'Auto mode would read outside without asking');
      assert.ok(settings.permissions.allow.includes(`read_file(${ws})`));
      for (const bare of ['read_file', 'view_file', 'list_dir', 'find_by_name', 'grep_search']) {
        assert.ok(!settings.permissions.allow.includes(bare), `${bare} allowed without limit`);
      }

      assert.equal(isAllowed(settings, 'read_file', path.join(ws, 'ok.txt')), true);
      for (const outside of [
        path.join(cfg, 'config.json'),
        path.join(cfg, 'audit.jsonl'),
        path.join(cfg, 'audit.jsonl.2'),
        path.join(cfg, 'unreadable-config', 'config-20261222-1.json'),
        path.join(cfg, 'panel-settings', 'x.json'),
        path.join(home, '.ssh', 'id'),
        path.join(home, '.aws', 'credentials'),
        path.join(home, 'projeto', '.env'),
        path.join(root, 'fora.txt'),
        path.join(ws, '..', 'config.json'),
        path.parse(ws).root + (process.platform === 'win32' ? 'Windows' : 'etc'),
      ]) {
        assert.equal(isAllowed(settings, 'read_file', outside), false, outside);
      }
    }));

  it('a junction inside the working folder does not open what is outside', () =>
    withTree(({ root, ws, home }) => {
      fs.symlinkSync(path.join(home, 'projeto'), path.join(ws, 'atalho'), 'junction');
      // A junction to a folder above the workspace must not become a rule: it would close the workspace.
      fs.symlinkSync(home, path.join(root, 'home-antigo'), 'junction');
      const settings = buildScopedSettings(ws, { homeDir: home });
      assert.equal(isAllowed(settings, 'read_file', path.join(ws, 'atalho', '.env')), false);
      assert.equal(isAllowed(settings, 'read_file', path.join(root, 'home-antigo', '.ssh', 'id')), false);
      assert.ok(!settings.permissions.deny.includes(`read_file(${path.join(root, 'home-antigo')})`));
      assert.equal(isAllowed(settings, 'read_file', path.join(ws, 'ok.txt')), true);
    }));

  it('writes only to draft-skills and notes, never to the rules agy loads on its own', () =>
    withTree(({ ws, home, cfg }) => {
      const settings = buildScopedSettings(ws, { homeDir: home });
      const writeAllow = settings.permissions.allow.filter((r) => r.startsWith('write_file'));
      assert.deepEqual(writeAllow.sort(), [
        `write_file(${path.join(ws, 'draft-skills')})`,
        `write_file(${path.join(ws, 'notes')})`,
      ]);
      assert.equal(isAllowed(settings, 'write_file', path.join(ws, 'notes', 'n.md')), true);
      assert.equal(isAllowed(settings, 'write_file', path.join(ws, 'draft-skills', 'a', 'SKILL.md')), true);
      for (const denied of [
        path.join(ws, 'ok.txt'),
        path.join(ws, 'AGENTS.md'),
        path.join(ws, 'GEMINI.md'),
        path.join(ws, '.agents', 'hooks.json'),
        path.join(ws, '.gemini', 'settings.json'),
        path.join(cfg, 'config.json'),
        path.join(home, '.claude', 'CLAUDE.md'),
        path.join(home, 'projeto', 'novo.txt'),
      ]) {
        assert.equal(isAllowed(settings, 'write_file', denied), false, denied);
      }
    }));

  it('only sends rules agy recognizes, and denies command, URL and other browser MCPs', () =>
    withTree(({ ws, home }) => {
      const { allow, deny } = buildScopedSettings(ws, { homeDir: home }).permissions;
      // agy 1.6.1 ignores, with only a warning in the log, a bare tool name and an unknown action.
      const known = /^(?:command|read_url|execute_url|read_file|write_file|mcp)\(.+\)$/;
      assert.deepEqual([...allow, ...deny].filter((rule) => !known.test(rule)), []);
      for (const rule of ['command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(chrome_devtools/*)']) {
        assert.ok(deny.includes(rule), rule);
      }
      assert.ok(!deny.some((rule) => /^mcp\((?:agy-chrome-bridge|levitate|\*)/.test(rule)));
    }));

  it('if it cannot list the surroundings, denies all reading and writing', () =>
    withTree(({ root, home }) => {
      const missing = path.join(root, 'nao-existe', 'ws');
      assert.equal(listPathsOutsideWorkspace(missing), null);
      const settings = buildScopedSettings(missing, { homeDir: home });
      for (const tool of ['read_file', 'write_file']) {
        assert.ok(settings.permissions.deny.includes(`${tool}(*)`));
      }
    }));

  it('the permissions go in their own file, denied to the agent, deleted at the end of the conversation', () =>
    withTree(async ({ ws, home, cfg }) => {
      const file = writePanelSettings(ws);
      const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as Settings;
      assert.equal(path.dirname(file), path.join(cfg, 'panel-settings'));
      assert.equal(isAllowed(settings, 'read_file', file), false);
      assert.equal(isAllowed(settings, 'write_file', file), false);
      assert.equal(isAllowed(settings, 'read_file', path.join(home, 'projeto', '.env')), false);

      const old = new Date(Date.now() - 2 * 86_400_000);
      fs.utimesSync(file, old, old);
      const events: string[] = [];
      // node refuses the agy arguments and exits at once: enough to see the file cleanup.
      await runAgyTurn({
        turnId: 't1',
        prompt: 'oi',
        workspaceDir: ws,
        agyBinary: process.execPath,
        onEvent: (e) => events.push(e.type),
      });
      for (let i = 0; i < 100 && fs.readdirSync(path.dirname(file)).length > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
      assert.ok(events.includes('error'));
    }));

  it('the prompt no longer offers reading the PC', () => {
    const ws = path.join(os.tmpdir(), 'ws');
    const initial = buildInitialPrompt('oi', ws);
    assert.doesNotMatch(initial, /LOCAL COMPUTER EXCEPTION|inspect local files/);
    assert.match(initial, /read_file works ONLY inside/);
    assert.match(buildFollowUpPrompt('oi', ws), /read_file ONLY inside/);
  });
});
