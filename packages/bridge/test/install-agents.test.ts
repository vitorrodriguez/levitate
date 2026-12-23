import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentNameOf } from '@agy-chrome/shared';
import { formatDoctor, runDoctor } from '../src/doctor.js';
import { createRealContext, type InstallContext, type InstallOptions } from '../src/install-context.js';
import { addProperty, parseJsonc, removeProperty } from '../src/jsonc.js';
import { formatMcpConfig } from '../src/mcp-config.js';
import { runSetup } from '../src/setup.js';
import { runUninstall } from '../src/uninstall.js';
import { TOKEN } from './helpers.js';

const folders: string[] = [];
after(() => {
  for (const f of folders) fs.rmSync(f, { recursive: true, force: true });
});

const NAME = 'agy-chrome-bridge';
const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
/** Only OpenCode and Codex: the other parts of `setup` have their own tests. */
const ONLY: InstallOptions = { noAgy: true, noClaude: true, noAutostart: true, noDaemon: true, noNativeHost: true };

const OPENCODE = `{
  // my servers
  "model": "a/b",
  "mcp": {
    "mine": { "type": "local", "command": ["x"] } /* keep */
  }
}
`;
const CODEX = `# my settings
model = "m"

[mcp_servers.mine]
command = "x" # keep
`;

/** Fake programs that change the files as `mcp add`, `get` and `remove` of the real ones do. */
function profile({ installed = ['opencode', 'codex'], v2 = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-agentes ção '));
  folders.push(base);
  const home = path.join(base, 'Antônio Silva');
  const root = path.join(base, 'Área de Trabalho', 'levitate');
  const calls: string[][] = [];
  const opencodeDir = path.join(home, '.config', 'opencode');
  const codexHome = path.join(home, '.codex');
  const opencodeFile = path.join(opencodeDir, 'opencode.json');
  const codexFile = path.join(codexHome, 'config.toml');

  const table = () => new RegExp(`\\[mcp_servers\\.${NAME}(\\.env)?\\]\\n(?:(?!\\[).*\\n?)*`, 'g');
  const codex = (args: string[]) => {
    const [, action] = args;
    const text = read(codexFile) ?? '';
    const without = () => {
      const lines = text.split('\n');
      let ours = false;
      return lines.filter((l) => (l.startsWith('[') ? !(ours = l.startsWith(`[mcp_servers.${NAME}`)) : !ours)).join('\n');
    };
    if (action === 'add') {
      const dash = args.indexOf('--');
      const [command, ...rest] = args.slice(dash + 1);
      const env = args.slice(0, dash).flatMap((a, i) => (args[i - 1] === '--env' ? [a.split(/=(.*)/s)] : []));
      const envText = env.length ? `\n[mcp_servers.${NAME}.env]\n${env.map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n` : '';
      write(codexFile, `${without()}\n[mcp_servers.${NAME}]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(rest)}\n${envText}`);
    } else if (action === 'remove') write(codexFile, without().replace(/\n\n$/, '\n'));
    else if (action === 'get') {
      const found = text.match(table());
      if (!found) return { code: 1, stdout: '', stderr: `Error: No MCP server named '${NAME}' found.` };
      const section = found.join('');
      const value = (key: string) => JSON.parse(new RegExp(`^${key} = (.*)$`, 'm').exec(section)![1]!);
      const env: Record<string, string> = {};
      for (const m of section.split('.env]')[1]?.matchAll(/^(\w+) = (.*)$/gm) ?? []) env[m[1]!] = JSON.parse(m[2]!);
      return {
        code: 0,
        stdout: JSON.stringify({
          enabled: true,
          tool_timeout_sec: Number(/^tool_timeout_sec = (.*)$/m.exec(section)?.[1]) || null,
          transport: { type: 'stdio', command: value('command'), args: value('args'), env },
        }),
      };
    }
    return { code: 0, stdout: '' };
  };

  const opencode = (args: string[]) => {
    if (args.includes('--help')) return { code: 0, stdout: v2 ? '  --global  Write to the global config' : '  --env' };
    const dash = args.indexOf('--');
    const env = Object.fromEntries(args.slice(0, dash).flatMap((a, i) => (args[i - 1] === '--env' ? [a.split(/=(.*)/s)] : [])));
    const server = { type: 'local', command: args.slice(dash + 1), ...(Object.keys(env).length ? { environment: env } : {}) };
    const at = v2 ? ['mcp', 'servers'] : ['mcp'];
    let text = read(opencodeFile) ?? '{}';
    if (parseJsonc(text)!.mcp === undefined) text = text.replace('{', `{\n  "mcp": {}${text.trim() === '{}' ? '' : ','}`);
    if (v2 && !(parseJsonc(text)!.mcp as any).servers) text = addProperty(text, ['mcp'], 'servers', {})!;
    text = removeProperty(text, [...at, NAME]) ?? text;
    write(opencodeFile, addProperty(text, at, NAME, server)!);
    return { code: 0, stdout: '' };
  };

  const ctx: InstallContext = {
    platform: 'win32',
    homeDir: home,
    configDir: path.join(home, '.agy-chrome-bridge'),
    claudeJsonPath: path.join(home, '.claude.json'),
    agyConfigPath: path.join(home, '.gemini', 'config', 'mcp_config.json'),
    startupDir: path.join(home, 'Startup'),
    opencodeDirs: [opencodeDir],
    codexHome,
    cliPath: path.join(root, 'packages', 'bridge', 'dist', 'src', 'cli.js'),
    nodePath: process.execPath,
    nodeVersion: '22.0.0',
    extensionDir: path.join(root, 'extension'),
    nativeHost: { name: 'com.levitate.bridge', registryRoot: 'HKCU\\Software\\Test' },
    registry: { get: async () => null, set: async () => true, remove: async () => true },
    findProgram: (name) => (installed.includes(name) ? name : null),
    run: async (file, args) => {
      calls.push([file, ...args]);
      return file === 'codex' ? codex(args) : opencode(args);
    },
    spawnDaemon: () => assert.fail('no daemon here'),
  };
  const receipt = () => JSON.parse(read(path.join(ctx.configDir, 'install-receipt.json')) ?? '{}');
  const changed = () => calls.filter((c) => !c.includes('get') && !c.includes('--help'));
  return { ctx, calls, changed, opencodeFile, codexFile, receipt, root };
}

const ok = (res: { ok: boolean; lines: string[] }) => {
  assert.equal(res.ok, true, res.lines.join('\n'));
  return res.lines.join('\n');
};

describe('OpenCode and Codex in setup, doctor and uninstall', () => {
  it('says nothing is there and creates nothing when neither program is installed', async () => {
    const p = profile({ installed: [] });
    const out = ok(await runSetup(p.ctx, ONLY));
    assert.match(out, /OpenCode not found/);
    assert.match(out, /Codex not found/);
    assert.deepEqual([read(p.opencodeFile), read(p.codexFile), p.calls], [null, null, []]);
    assert.ok(!(await runDoctor(p.ctx)).checks.some((c) => /opencode|codex/.test(c.id)));
    assert.doesNotMatch(ok(await runUninstall(p.ctx, {})), /OpenCode|Codex/);
  });

  for (const only of ['opencode', 'codex'] as const) {
    it(`with only ${only} installed, registers in it alone`, async () => {
      const p = profile({ installed: [only] });
      ok(await runSetup(p.ctx, ONLY));
      assert.ok(p.calls.every((c) => c[0] === only));
      assert.equal(read(only === 'codex' ? p.opencodeFile : p.codexFile), null);
      assert.ok(read(only === 'codex' ? p.codexFile : p.opencodeFile)!.includes(NAME));
    });
  }

  it('registers, repeats without changing, checks and undoes, keeping what was there with its comments', async () => {
    const p = profile();
    write(p.opencodeFile, OPENCODE);
    write(p.codexFile, CODEX);
    ok(await runSetup(p.ctx, ONLY));
    const after = [read(p.opencodeFile)!, read(p.codexFile)!];
    const entry = (parseJsonc(after[0]!)!.mcp as any)[NAME];
    assert.deepEqual(entry.command, [p.ctx.nodePath, p.ctx.cliPath, 'mcp']);
    assert.equal(entry.timeout, 180_000);
    // Who it is, for the versions that connect under a generic name.
    assert.equal(agentNameOf('cli', entry.environment.LEVITATE_CALLER), 'opencode');
    assert.ok(after[0]!.includes('// my servers') && after[0]!.includes('/* keep */'));
    assert.match(after[1]!, new RegExp(`\\[mcp_servers\\.${NAME}\\]\ntool_timeout_sec = 180\ncommand = `));
    assert.ok(after[1]!.startsWith('# my settings') && after[1]!.includes('command = "x" # keep'));
    // Each program got the command after `--`, whole, accents and spaces included.
    for (const call of p.changed()) assert.deepEqual(call.slice(call.indexOf('--') + 1), [p.ctx.nodePath, p.ctx.cliPath, 'mcp']);

    const changes = p.changed().length;
    assert.doesNotMatch(ok(await runSetup(p.ctx, ONLY)), /\[done\]/);
    assert.equal(p.changed().length, changes);
    assert.deepEqual([read(p.opencodeFile), read(p.codexFile)], after);

    const report = await runDoctor(p.ctx);
    for (const id of ['mcp-opencode', 'mcp-codex']) {
      assert.equal(report.checks.find((c) => c.id === id)?.level, 'ok', formatDoctor(report));
    }

    const untouched = ok(await runUninstall(p.ctx, { dryRun: true }));
    assert.match(untouched, /\[would\] OpenCode: Remove/);
    assert.match(untouched, /\[would\] Codex: Remove/);
    assert.deepEqual([read(p.opencodeFile), read(p.codexFile)], after);

    ok(await runUninstall(p.ctx, {}));
    assert.equal(read(p.opencodeFile), OPENCODE);
    assert.equal(read(p.codexFile)!.trim(), CODEX.trim());
  });

  it('removes the "mcp" it made and leaves the rest of the file', async () => {
    const p = profile({ installed: ['opencode'] });
    write(p.opencodeFile, '{\n  "model": "a/b"\n}\n');
    ok(await runSetup(p.ctx, ONLY));
    ok(await runUninstall(p.ctx, {}));
    assert.deepEqual(parseJsonc(read(p.opencodeFile)!), { model: 'a/b' });
  });

  it('--no-opencode, --no-codex and --dry-run run nothing that writes', async () => {
    const p = profile();
    write(p.opencodeFile, OPENCODE);
    write(p.codexFile, CODEX);
    ok(await runSetup(p.ctx, { ...ONLY, noOpencode: true, noCodex: true }));
    assert.deepEqual(p.calls, []);
    const dry = ok(await runSetup(p.ctx, { ...ONLY, dryRun: true }));
    assert.match(dry, /\[would\] OpenCode: Register/);
    assert.match(dry, /\[would\] Codex: Register/);
    assert.deepEqual(p.calls, []);
    assert.deepEqual([read(p.opencodeFile), read(p.codexFile)], [OPENCODE, CODEX]);
  });

  it('takes over from another installation and gives it back; a copy it does not point to keeps it', async () => {
    const p = profile();
    const other = { ...p.ctx, cliPath: path.join(p.root, '..', 'other', 'packages', 'bridge', 'dist', 'src', 'cli.js') };
    write(p.opencodeFile, OPENCODE);
    write(p.codexFile, CODEX);
    ok(await runSetup({ ...other, configDir: p.ctx.configDir }, ONLY));
    fs.rmSync(path.join(p.ctx.configDir, 'install-receipt.json'));
    // The other one, as added by its own setup: the time limit we set does not count as a change by hand.
    ok(await runSetup(p.ctx, ONLY));
    assert.equal(p.receipt().cli.opencode.previous.args[0], other.cliPath);
    assert.equal(p.receipt().cli.codex.previous.args[0], other.cliPath);

    const kept = ok(await runUninstall(other, { dryRun: true }));
    assert.match(kept, /OpenCode: "agy-chrome-bridge" points somewhere else/);
    assert.match(kept, /Codex: "agy-chrome-bridge" points somewhere else/);

    ok(await runUninstall(p.ctx, {}));
    assert.deepEqual((parseJsonc(read(p.opencodeFile)!)!.mcp as any)[NAME].command[1], other.cliPath);
    assert.ok(read(p.codexFile)!.includes(JSON.stringify(other.cliPath)));
  });

  for (const v2 of [false, true]) {
    it(`gives back the whole entry of another installation, its setting included (OpenCode ${v2 ? 2 : 1})`, async () => {
      const p = profile({ installed: [v2 ? 'opencode2' : 'opencode'], v2 });
      const cliPath = path.join(p.root, '..', 'other', 'packages', 'bridge', 'dist', 'src', 'cli.js');
      const other = { ...p.ctx, cliPath, configDir: p.ctx.configDir };
      ok(await runSetup(other, ONLY));
      const theirs = parseJsonc(read(p.opencodeFile)!);
      fs.rmSync(path.join(p.ctx.configDir, 'install-receipt.json'));
      ok(await runSetup(p.ctx, ONLY));
      assert.notDeepEqual(parseJsonc(read(p.opencodeFile)!), theirs);
      ok(await runUninstall(p.ctx, {}));
      assert.deepEqual(parseJsonc(read(p.opencodeFile)!), theirs);
    });
  }

  it('only warns when the program is gone, and purges', async () => {
    const p = profile();
    ok(await runSetup(p.ctx, ONLY));
    const gone = { ...p.ctx, findProgram: () => null };
    const out = ok(await runUninstall(gone, { purge: true }));
    assert.match(out, /\[warn\]\s+Codex: its configuration could not be read/);
    assert.match(out, /OpenCode: Remove/);
    assert.ok(!read(p.opencodeFile)!.includes(NAME));
    assert.equal(fs.existsSync(path.join(p.ctx.configDir, 'install-receipt.json')), false);
  });

  it('does not touch an entry with settings of the person, nor one that is not Levitate', async () => {
    const theirs = [
      { type: 'local', command: ['node', path.join('D:', 'old', 'packages', 'bridge', 'dist', 'src', 'cli.js'), 'mcp'], timeout: 5 },
      { type: 'local', command: ['something-else'] },
    ];
    for (const server of theirs) {
      const p = profile({ installed: ['opencode', 'codex'] });
      const opencode = `${JSON.stringify({ mcp: { [NAME]: server } })}\n`;
      const [command, ...args] = server.command;
      const codex = `[mcp_servers.${NAME}]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\ntool_timeout_sec = 5\n`;
      write(p.opencodeFile, opencode);
      write(p.codexFile, codex);
      const out = ok(await runSetup(p.ctx, ONLY));
      assert.match(out, /\[warn\]\s+OpenCode/);
      assert.match(out, /\[warn\]\s+Codex/);
      assert.deepEqual([read(p.opencodeFile), read(p.codexFile), p.changed()], [opencode, codex, []]);
      ok(await runUninstall(p.ctx, {}));
      assert.deepEqual([read(p.opencodeFile), read(p.codexFile)], [opencode, codex]);
    }
  });

  it('keeps an entry added by hand, and fails without writing on a file it cannot read', async () => {
    const p = profile({ installed: ['opencode'] });
    write(p.opencodeFile, formatMcpConfig(p.ctx, ['--format', 'opencode']));
    ok(await runSetup(p.ctx, ONLY));
    assert.match(ok(await runUninstall(p.ctx, {})), /was not registered by setup/);
    assert.ok(read(p.opencodeFile)!.includes(NAME));

    write(p.opencodeFile, '{ "mcp": {');
    const res = await runSetup(p.ctx, ONLY);
    assert.equal(res.ok, false);
    assert.equal(read(p.opencodeFile), '{ "mcp": {');
    assert.deepEqual(p.changed(), []);
  });

  it('with version 2 writes under "mcp.servers", asks for --global and undoes it', async () => {
    const p = profile({ installed: ['opencode2'], v2: true });
    write(p.opencodeFile, '{\n  // mine\n  "model": "a/b"\n}\n');
    ok(await runSetup(p.ctx, ONLY));
    assert.ok(p.changed()[0]!.includes('--global'));
    // A number as time limit would make version 2 skip the server.
    const entry = (parseJsonc(read(p.opencodeFile)!)!.mcp as any).servers[NAME];
    assert.deepEqual([entry.timeout, entry.codemode], [undefined, false]);
    assert.equal((await runDoctor(p.ctx)).checks.find((c) => c.id === 'mcp-opencode')?.level, 'ok');
    ok(await runUninstall(p.ctx, {}));
    assert.deepEqual(parseJsonc(read(p.opencodeFile)!), { model: 'a/b' });
    assert.ok(read(p.opencodeFile)!.includes('// mine'));

    // With servers of the person in the format of version 1: "servers" was made by setup and goes too.
    write(p.opencodeFile, OPENCODE);
    ok(await runSetup(p.ctx, ONLY));
    ok(await runUninstall(p.ctx, {}));
    assert.deepEqual(parseJsonc(read(p.opencodeFile)!), parseJsonc(OPENCODE));
  });
});

describe('when undoing or registering does not go as expected', () => {
  const otherCli = (p: { root: string }) => path.join(p.root, '..', 'other', 'packages', 'bridge', 'dist', 'src', 'cli.js');
  /** Both programs registered by another installation, and taken over by this one. */
  const takenOver = async (settings = true) => {
    const p = profile();
    const other = { ...p.ctx, cliPath: otherCli(p) };
    if (settings) ok(await runSetup(other, ONLY));
    else {
      const command = [process.execPath, other.cliPath, 'mcp'];
      write(p.opencodeFile, JSON.stringify({ mcp: { [NAME]: { type: 'local', command } } }));
      write(p.codexFile, `[mcp_servers.${NAME}]\ncommand = ${JSON.stringify(command[0])}\nargs = ${JSON.stringify(command.slice(1))}\n`);
    }
    fs.rmSync(path.join(p.ctx.configDir, 'install-receipt.json'), { force: true });
    const theirs = [read(p.opencodeFile), read(p.codexFile)];
    ok(await runSetup(p.ctx, ONLY));
    return { p, theirs };
  };

  for (const settings of [true, false]) {
    it(`gives Codex back the entry of the other installation ${settings ? 'with' : 'without'} its time limit`, async () => {
      const { p, theirs } = await takenOver(settings);
      assert.match(read(p.codexFile)!, /^tool_timeout_sec = 180$/m);
      ok(await runUninstall(p.ctx, {}));
      assert.equal(read(p.codexFile)!.trim(), theirs[1]!.trim());
    });
  }

  for (const purge of [false, true]) {
    it(`program gone${purge ? ', with --purge' : ''}: does not say it restored, and keeps what is needed to restore later`, async () => {
      const { p, theirs } = await takenOver();
      const ours = [read(p.opencodeFile), read(p.codexFile)];
      const gone = { ...p.ctx, findProgram: () => null };
      for (const res of [await runUninstall(gone, { dryRun: true, purge }), await runUninstall(gone, { purge })]) {
        const out = ok(res);
        assert.doesNotMatch(out, /(OpenCode|Codex): (Restore|Remove)/);
        assert.match(out, /\[warn\]\s+OpenCode: not found, and only it can put back/);
        assert.match(out, /\[warn\]\s+Codex: not found, and only it can put back/);
      }
      assert.deepEqual([read(p.opencodeFile), read(p.codexFile)], ours);
      assert.deepEqual(Object.keys(p.receipt()), ['mcp', 'cli'], 'kept more than what is still to undo');
      // With the program back, a second time finishes it.
      ok(await runUninstall(p.ctx, { purge }));
      assert.deepEqual(parseJsonc(read(p.opencodeFile)!), parseJsonc(theirs[0]!));
      assert.equal(read(p.codexFile)!.trim(), theirs[1]!.trim());
      assert.deepEqual(p.receipt(), {});
    });
  }

  it('"mcp add" that writes and then fails: what is in the file counts, and the entry from before can come back', async () => {
    const p = profile();
    const theirs = JSON.stringify({ mcp: { [NAME]: { type: 'local', command: ['node', otherCli(p), 'mcp'] } } });
    write(p.opencodeFile, theirs);
    const { run } = p.ctx;
    p.ctx.run = async (file, args) => {
      const res = await run(file, args);
      return args[1] === 'add' && !args.includes('--help') ? { ...res, code: 1 } : res;
    };
    ok(await runSetup(p.ctx, ONLY));
    assert.equal(p.receipt().cli.opencode.previous.args[0], otherCli(p));
    p.ctx.run = run;
    ok(await runUninstall(p.ctx, {}));
    assert.deepEqual(parseJsonc(read(p.opencodeFile)!), JSON.parse(theirs));
  });

  it('"mcp add" that leaves the file broken keeps the record; one that writes nothing leaves none', async () => {
    const p = profile({ installed: ['opencode'] });
    const theirs = JSON.stringify({ mcp: { [NAME]: { type: 'local', command: ['node', otherCli(p), 'mcp'] } } });
    write(p.opencodeFile, theirs);
    const { run } = p.ctx;
    const adds = (what: () => void): InstallContext['run'] => async (file, args) => {
      if (args[1] !== 'add' || args.includes('--help')) return run(file, args);
      what();
      return { code: 1, stdout: '' };
    };
    p.ctx.run = adds(() => {});
    assert.equal((await runSetup(p.ctx, ONLY)).ok, false);
    assert.equal(p.receipt().cli.opencode, undefined);
    p.ctx.run = adds(() => write(p.opencodeFile, '{ "mcp": {'));
    assert.equal((await runSetup(p.ctx, ONLY)).ok, false);
    assert.equal(p.receipt().cli.opencode.previous.args[0], otherCli(p));
  });

  it('writes through a link, which goes on being one', async (t) => {
    const p = profile({ installed: ['opencode'] });
    const real = path.join(p.root, 'dotfiles', 'opencode.json');
    write(real, OPENCODE);
    fs.mkdirSync(path.dirname(p.opencodeFile), { recursive: true });
    try {
      fs.symlinkSync(real, p.opencodeFile, 'file');
    } catch {
      return t.skip('this account cannot create links');
    }
    ok(await runSetup(p.ctx, ONLY));
    assert.ok(fs.lstatSync(p.opencodeFile).isSymbolicLink());
    assert.equal((parseJsonc(read(real)!)!.mcp as any)[NAME].timeout, 180_000);
    ok(await runUninstall(p.ctx, {}));
    assert.ok(fs.lstatSync(p.opencodeFile).isSymbolicLink());
    assert.equal(read(real), OPENCODE);
  });

  it('refuses a file that is not UTF-8 before anybody writes to it', async () => {
    const p = profile();
    const bytes = [OPENCODE.replace('my servers', 'configura\xe7\xe3o'), CODEX.replace('my settings', 'configura\xe7\xe3o')].map((s) => Buffer.from(s, 'latin1'));
    write(p.opencodeFile, '');
    write(p.codexFile, '');
    fs.writeFileSync(p.opencodeFile, bytes[0]!);
    fs.writeFileSync(p.codexFile, bytes[1]!);
    const res = await runSetup(p.ctx, ONLY);
    assert.equal(res.ok, false);
    assert.match(res.lines.join('\n'), /OpenCode: its MCP configuration could not be read[\s\S]*Codex: its MCP configuration could not be read/);
    assert.deepEqual(p.changed(), []);
    assert.ok(fs.readFileSync(p.opencodeFile).equals(bytes[0]!) && fs.readFileSync(p.codexFile).equals(bytes[1]!));
  });

  it('Codex: puts the file back when the time limit was not understood, and doctor says what to add', async () => {
    const p = profile({ installed: ['codex'] });
    write(p.codexFile, CODEX);
    const { run } = p.ctx;
    // A version that does not know the setting.
    p.ctx.run = async (file, args) => {
      const res = await run(file, args);
      return args[1] === 'get' ? { ...res, stdout: res.stdout.replace('"tool_timeout_sec":180', '"tool_timeout_sec":null') } : res;
    };
    assert.match(ok(await runSetup(p.ctx, ONLY)), /\[warn\]\s+Codex: add tool_timeout_sec = 180 under/);
    assert.doesNotMatch(read(p.codexFile)!, /tool_timeout_sec/);
    const check = (await runDoctor(p.ctx)).checks.find((c) => c.id === 'mcp-codex')!;
    assert.equal(check.level, 'warn');
    assert.match(`${check.message} ${check.fix}`, /give up before an approval.*Add tool_timeout_sec = 180/);
  });
});

describe('editing a file of the person', () => {
  const take = (text: string) => removeProperty(text, ['m', 'x']);

  it('takes out one property wherever it is, with comments, trailing commas and CRLF', () => {
    assert.equal(take('{"m":{"x":1,"y":2}}'), '{"m":{"y":2}}');
    assert.equal(take('{"m":{"y":2,"x":1}}'), '{"m":{"y":2}}');
    assert.equal(take('{"m":{"x":{"a":[1,{"b":"}"}]}}}'), '{"m":{}}');
    assert.equal(
      take('{\r\n  "m": {\r\n    // y stays\r\n    "y": 2,\r\n    "x": 1,\r\n  },\r\n}\r\n'),
      '{\r\n  "m": {\r\n    // y stays\r\n    "y": 2,\r\n  },\r\n}\r\n'
    );
    assert.equal(take('{"m":{"y":"//", /* c */ "x":1 /* d */}}'), '{"m":{"y":"//" /* c */  /* d */}}');
    for (const bad of ['{"m":{}}', '{"m":', '{"m":{"x":1}} junk', '', '{"m":{"x":1}} /*']) assert.equal(take(bad), null, bad);
  });
});

describe('mcp-config', () => {
  it('prints each format without the token, with the configuration folder only when it is not the default', () => {
    const { ctx } = profile();
    write(path.join(ctx.configDir, 'config.json'), JSON.stringify({ token: TOKEN }));
    const plain = formatMcpConfig(ctx, []);
    assert.deepEqual(JSON.parse(plain).mcpServers[NAME], { command: ctx.nodePath, args: [ctx.cliPath, 'mcp'] });
    const own = { ...ctx, configDirOverride: path.join(ctx.homeDir, 'own folder') };
    for (const format of ['opencode', 'codex', 'vscode']) {
      const out = formatMcpConfig(own, ['--format', format]);
      assert.ok(out.includes('AGY_BRIDGE_CONFIG_DIR') && out.includes(JSON.stringify(ctx.cliPath)), out);
      assert.ok(!out.includes(TOKEN) && !plain.includes(TOKEN));
    }
    // Before the table of variables, or it would be one of them.
    assert.match(formatMcpConfig(own, ['--format', 'codex']), /\ntool_timeout_sec = 180\n\n\[mcp_servers\.agy-chrome-bridge\.env\]/);
    assert.throws(() => formatMcpConfig(ctx, ['--format', 'xml']), /Usage/);
    assert.throws(() => formatMcpConfig(ctx, ['--dry-run']), /Usage/);
  });
});

describe('a program installed by npm on Windows', { skip: process.platform !== 'win32' }, () => {
  it('receives paths with accents and spaces whole through its .cmd', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-cmd Antônio '));
    folders.push(base);
    write(path.join(base, 'echo.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    // As npm writes it: the arguments go on in `%*`.
    write(path.join(base, 'fake.cmd'), `@ECHO off\r\n"${process.execPath}" "%~dp0echo.js" %*\r\n`);
    const args = ['mcp', 'add', NAME, '--env', `A=${base} & x`, '--env', 'B=C:\\t\\', '--env', 'C=\\\\server\\\\', '--', path.join(base, 'Antônio & co', 'cli.js'), 'mcp'];
    const res = await createRealContext().run(path.join(base, 'fake.cmd'), args, base);
    assert.deepEqual(JSON.parse(res.stdout), args);
  });
});

describe('names of other programs', () => {
  it('knows the ones confirmed in their source, and only exact ones', () => {
    const known: [string, string][] = [
      ['opencode', 'opencode'],
      ['codex-mcp-client', 'codex'],
      ['Visual Studio Code', 'vscode'],
      ['gemini-cli-mcp-client', 'gemini'],
      ['Cline', 'cline'],
      ['@cline/core', 'cline'],
      ['Zed', 'zed'],
    ];
    for (const [name, agent] of known) assert.equal(agentNameOf(name), agent, name);
    for (const name of ['opencode \u202ex', 'codex2', 'cursor-vscode', 'constructor']) assert.equal(agentNameOf(name), 'other', name);
  });
});
