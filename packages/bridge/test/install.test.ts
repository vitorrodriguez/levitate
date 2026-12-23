import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { isBuiltin } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildVbs, scheduledTaskState } from '../src/autostart.js';
import { createBridgeDaemon, type BridgeDaemon } from '../src/daemon.js';
import { formatDoctor, runDoctor } from '../src/doctor.js';
import { createAgySessionManager } from '../src/agy-runner.js';
import { createRealContext, isProgramInstalled, parseInstallArgs, type InstallContext } from '../src/install-context.js';
import { listAgyModels } from '../src/models.js';
import { probePort, stopDaemon } from '../src/install-daemon.js';
import { runSetup } from '../src/setup.js';
import { runUninstall } from '../src/uninstall.js';
import { TOKEN, comDaemon } from './helpers.js';

const pastas: string[] = [];
const daemons: BridgeDaemon[] = [];
after(async () => {
  for (const d of daemons) await d.stop().catch(() => {});
  for (const p of pastas) fs.rmSync(p, { recursive: true, force: true });
});

const portaLivre = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const ler = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
const gravar = (file: string, data: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`);
};

/**
 * Temporary profile with accented characters and spaces, fake `agy` and `claude` and a real in-process
 * daemon.
 */
async function perfil() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-instalação '));
  pastas.push(base);
  const root = path.join(base, 'Área de Trabalho', 'levitate');
  const homeDir = path.join(base, 'João da Silva');
  const chamadas: string[][] = [];
  const registro = new Map<string, string>();
  const agyConfig = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
  const ctx: InstallContext = {
    platform: 'win32',
    homeDir,
    configDir: path.join(homeDir, '.agy-chrome-bridge'),
    claudeJsonPath: path.join(homeDir, '.claude.json'),
    agyConfigPath: agyConfig,
    startupDir: path.join(homeDir, 'Inicializar'),
    opencodeDirs: [path.join(homeDir, '.config', 'opencode')],
    codexHome: path.join(homeDir, '.codex'),
    cliPath: path.join(root, 'packages', 'bridge', 'dist', 'src', 'cli.js'),
    nodePath: process.execPath,
    nodeVersion: '22.0.0',
    extensionDir: path.join(root, 'extension'),
    port: await portaLivre(),
    nativeHost: { name: 'com.levitate.bridge', registryRoot: 'HKCU\\Software\\Teste' },
    registry: {
      get: async (key) => registro.get(key) ?? null,
      set: async (key, value) => Boolean(registro.set(key, value)),
      remove: async (key) => registro.delete(key),
    },
    findProgram: (name) => (name === 'agy' || name === 'claude' ? name : null),
    run: async (file, args) => {
      chamadas.push([file, ...args]);
      const cfg = fs.existsSync(agyConfig) ? ler(agyConfig) : { mcpServers: {} };
      const [, action, ...rest] = args;
      const env: Record<string, string> = {};
      while (rest[0] === '--env') {
        const [k, v] = rest.splice(0, 2)[1]!.split('=');
        env[k!] = v!;
      }
      const [name, command, ...cmdArgs] = rest;
      if (action === 'add') {
        cfg.mcpServers[name!] = { command, args: cmdArgs, ...(Object.keys(env).length ? { env } : {}) };
      } else delete cfg.mcpServers[name!];
      gravar(agyConfig, cfg);
      return { code: 0, stdout: '' };
    },
    spawnDaemon: () => {
      const config = ler(path.join(ctx.configDir, 'config.json')) as any;
      const daemon: BridgeDaemon = createBridgeDaemon(config, {
        auditFilePath: path.join(ctx.configDir, 'audit.jsonl'),
        onShutdownRequest: () => void daemon.stop(),
      });
      daemons.push(daemon);
      void daemon.start();
    },
  };
  gravar(path.join(ctx.extensionDir, 'manifest.json'), { key: Buffer.from('chave').toString('base64') });
  return { ctx, chamadas, registro };
}

const vbs = (ctx: InstallContext) => path.join(ctx.startupDir, 'Levitate Daemon.vbs');
const foto = (ctx: InstallContext) =>
  [ctx.claudeJsonPath, ctx.agyConfigPath, path.join(ctx.configDir, 'config.json'), vbs(ctx)].map((f) =>
    fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : null
  );

describe('setup, doctor and uninstall in a temporary profile', () => {
  it('preserves what exists, repeats without changing anything and uninstall restores the previous state', async () => {
    const { ctx, chamadas, registro } = await perfil();
    const claude = { theme: 'dark', mcpServers: { outro: { command: 'x', args: [] } } };
    const agy = { mcpServers: { outro: { command: 'y', args: [] } } };
    const config = { token: TOKEN, port: ctx.port, meuCampo: 1 };
    gravar(ctx.claudeJsonPath, claude);
    gravar(ctx.agyConfigPath, agy);
    gravar(path.join(ctx.configDir, 'config.json'), config);

    const primeira = await runSetup(ctx, {});
    assert.equal(primeira.ok, true, primeira.lines.join('\n'));
    const depois = foto(ctx);
    const salvo = ler(path.join(ctx.configDir, 'config.json'));
    assert.equal(salvo.token, TOKEN);
    assert.equal(salvo.meuCampo, 1);
    assert.equal(salvo.autoPair, undefined);
    assert.equal(salvo.allowedExtensionId.length, 1);
    assert.match(salvo.allowedExtensionId[0], /^[a-p]{32}$/);
    const chave = 'HKCU\\Software\\Teste\\com.levitate.bridge';
    const manifesto = ler(registro.get(chave)!);
    assert.deepEqual(manifesto.allowed_origins, [`chrome-extension://${salvo.allowedExtensionId[0]}/`]);
    assert.ok(!JSON.stringify(manifesto).includes(TOKEN) && !fs.readFileSync(manifesto.path, 'utf8').includes(TOKEN));
    assert.deepEqual(ler(ctx.claudeJsonPath).mcpServers.outro, claude.mcpServers.outro);
    assert.equal(ler(ctx.claudeJsonPath).theme, 'dark');
    assert.deepEqual(ler(ctx.claudeJsonPath).mcpServers['agy-chrome-bridge'].args, [ctx.cliPath, 'mcp']);
    assert.deepEqual(ler(ctx.agyConfigPath).mcpServers['agy-chrome-bridge'].args, [ctx.cliPath, 'mcp']);
    assert.ok(!primeira.lines.join('\n').includes(TOKEN));

    const adds = chamadas.length;
    const segunda = await runSetup(ctx, {});
    assert.equal(segunda.ok, true);
    assert.deepEqual(foto(ctx), depois);
    assert.equal(chamadas.length, adds);
    assert.ok(!segunda.lines.some((l) => l.startsWith('[done]')), segunda.lines.join('\n'));

    const relatorio = await runDoctor(ctx);
    assert.equal(relatorio.ok, true, formatDoctor(relatorio));
    assert.ok(!formatDoctor(relatorio).includes(TOKEN));
    assert.ok(!JSON.stringify(relatorio).includes(TOKEN));

    const saida = await runUninstall(ctx, {});
    assert.equal(saida.ok, true, saida.lines.join('\n'));
    assert.deepEqual(ler(ctx.claudeJsonPath), claude);
    assert.deepEqual(ler(ctx.agyConfigPath), agy);
    assert.deepEqual(ler(path.join(ctx.configDir, 'config.json')), { ...config, ...{
      host: '127.0.0.1',
      workspaceDir: salvo.workspaceDir,
      autoLaunchChrome: true,
    } });
    assert.equal(fs.existsSync(vbs(ctx)), false);
    assert.equal(registro.size, 0);
    assert.equal(fs.existsSync(manifesto.path), false);
    assert.equal(await probePort({ host: '127.0.0.1', port: ctx.port!, token: TOKEN }), 'offline');
  });

  it('adds the new ID to the old ones, and uninstall restores the registration and the list that were there', async () => {
    const { ctx, registro } = await perfil();
    const antigo = 'c'.repeat(32);
    const chave = 'HKCU\\Software\\Teste\\com.levitate.bridge';
    const alheio = 'D:\\outra cópia\\com.levitate.bridge.json';
    registro.set(chave, alheio);
    gravar(path.join(ctx.configDir, 'config.json'), { token: TOKEN, port: ctx.port, allowedExtensionId: antigo, autoPair: true });
    const res = await runSetup(ctx, { noDaemon: true, noAgy: true, noClaude: true, noAutostart: true });
    assert.equal(res.ok, true, res.lines.join('\n'));
    const ids = ler(path.join(ctx.configDir, 'config.json')).allowedExtensionId as string[];
    assert.equal(ids[0], antigo);
    assert.equal(ids.length, 2);
    assert.equal(ler(registro.get(chave)!).allowed_origins.length, 2);

    // Another copy of Levitate with the same configuration folder is not touched.
    const outra = { ...ctx, cliPath: path.join(ctx.homeDir, 'outra', 'cli.js') };
    await runUninstall(outra, { dryRun: true });
    assert.ok((await runUninstall(outra, { dryRun: true })).lines.some((l) => l.includes('another installation')));

    await runUninstall(ctx, {});
    assert.equal(registro.get(chave), alheio);
    assert.equal(ler(path.join(ctx.configDir, 'config.json')).allowedExtensionId, antigo);
  });

  it('--no-native-host registers nothing in Chrome and asks to paste the token', async () => {
    const { ctx, registro } = await perfil();
    const res = await runSetup(ctx, { noNativeHost: true, noDaemon: true });
    assert.equal(res.ok, true, res.lines.join('\n'));
    assert.equal(registro.size, 0);
    assert.ok(res.lines.some((l) => l.includes('Paste the token')));
    assert.throws(() => parseInstallArgs('setup', ['--extension-id', 'abc']), /Invalid extension ID/);
  });

  /** Windows with a scheduled task, that answers in the code page of the console. */
  const comTarefa = (ctx: InstallContext, cli: string, { encode = (t: string) => t, denied = false, exact = true } = {}) => {
    const tarefa = { ligada: true, mudancas: [] as string[] };
    const { findProgram, run } = ctx;
    ctx.findProgram = (name) => (name === 'schtasks' ? 'schtasks' : findProgram(name));
    ctx.run = async (file, args) => {
      const whole = /powershell/i.test(file) && args.join(' ').includes('Schedule.Service');
      if (file !== 'schtasks' && !whole) return run(file, args);
      if (whole && !exact) return { code: 1, stdout: '' };
      if (args[0] === '/Change') {
        if (denied) return { code: 1, stdout: '' };
        tarefa.mudancas.push(args.at(-1)!);
        tarefa.ligada = args.at(-1) === '/ENABLE';
        return { code: 0, stdout: '' };
      }
      const escaped = cli.replace(/&/g, '&amp;');
      const xml = `<?xml version="1.0"?><Task><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers><Settings><Hidden>true</Hidden>${tarefa.ligada ? '' : '<Enabled>false</Enabled>'}</Settings><Actions Context="Author"><Exec><Command>conhost.exe</Command><Arguments>--headless "node.exe" "${escaped}" daemon</Arguments></Exec></Actions></Task>`;
      return { code: 0, stdout: whole ? xml : encode(xml) };
    };
    return tarefa;
  };
  const cliDe = (...partes: string[]) => path.join(...partes, 'packages', 'bridge', 'dist', 'src', 'cli.js');

  it('tells a scheduled task of this installation from the one of another, whatever the code page does to the accents', async () => {
    const { ctx } = await perfil();
    // UTF-8 read as such; code page 850 read as UTF-8; accents lost; the closest letter without accent.
    const plain = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    for (const encode of [(t: string) => t, (t: string) => t.replace(/[^\x00-\x7f]/g, '\uFFFD'), (t: string) => t.replace(/[^\x00-\x7f]+/g, '\u01C7'), plain]) {
      comTarefa(ctx, ctx.cliPath, { encode });
      assert.equal(await scheduledTaskState(ctx), 'here');
      comTarefa(ctx, cliDe(ctx.homeDir, 'Área', 'antiga'), { encode });
      assert.equal(await scheduledTaskState(ctx), 'other');
      // A folder that only differs in an accent is another one.
      const twin = ctx.cliPath.replace(/[^\x00-\x7f]/, '\u00e2');
      assert.notEqual(twin, ctx.cliPath);
      comTarefa(ctx, twin, { encode });
      assert.equal(await scheduledTaskState(ctx), 'other');
      // Without the exact text there is no telling: nobody turns off what may be our own.
      if (encode('\u00e2') !== '\u00e2') {
        for (const cli of [twin, ctx.cliPath]) {
          const tarefa = comTarefa(ctx, cli, { encode, exact: false });
          assert.equal(await scheduledTaskState(ctx), 'unknown');
          assert.equal((await runSetup(ctx, { noDaemon: true, noAgy: true, noClaude: true, dryRun: true })).lines.some((l) => /Turn off/.test(l)), false);
          assert.deepEqual(tarefa.mudancas, []);
        }
      }
    }
    ctx.cliPath = cliDe(ctx.homeDir, 'R&D');
    comTarefa(ctx, ctx.cliPath);
    assert.equal(await scheduledTaskState(ctx), 'here');
    // The task does not carry the configuration folder: what it starts is the default one.
    assert.equal(await scheduledTaskState({ ...ctx, configDir: path.join(ctx.homeDir, 'other') }), 'other');
    comTarefa(ctx, 'C:\\tools\\backup.js');
    assert.equal(await scheduledTaskState(ctx), 'unknown');
    comTarefa(ctx, ctx.cliPath).ligada = false;
    assert.equal(await scheduledTaskState(ctx), 'missing');
    assert.equal(await scheduledTaskState({ ...ctx, platform: 'linux' }), 'missing');
  });

  it('turns off the task that starts another installation, says so in doctor, and uninstall turns it on again', async () => {
    const { ctx } = await perfil();
    const opts = { noDaemon: true, noAgy: true, noClaude: true };
    const tarefa = comTarefa(ctx, cliDe(ctx.homeDir, 'antiga'));
    const autostart = async () => (await runDoctor(ctx)).checks.find((c) => c.id === 'autostart')!;
    assert.equal((await autostart()).level, 'warn');
    assert.match((await autostart()).message, /another installation/);

    const ensaio = await runSetup(ctx, { ...opts, dryRun: true });
    assert.ok(ensaio.lines.some((l) => l.startsWith('[would] Turn off the scheduled task')));
    assert.deepEqual(tarefa.mudancas, []);

    assert.equal((await runSetup(ctx, opts)).ok, true);
    assert.deepEqual(tarefa.mudancas, ['/DISABLE']);
    assert.ok(fs.readFileSync(vbs(ctx)).equals(buildVbs(ctx)));
    assert.equal((await autostart()).level, 'ok');
    const segunda = await runSetup(ctx, opts);
    assert.ok(!segunda.lines.some((l) => l.startsWith('[done]')), segunda.lines.join('\n'));

    assert.equal((await runUninstall(ctx, {})).ok, true);
    assert.deepEqual(tarefa.mudancas, ['/DISABLE', '/ENABLE']);
    assert.equal(fs.existsSync(vbs(ctx)), false);
  });

  it('gives the command when Windows refuses to turn the task off, and does not promise to turn it on', async () => {
    const { ctx } = await perfil();
    comTarefa(ctx, cliDe(ctx.homeDir, 'antiga'), { denied: true });
    const res = await runSetup(ctx, { noDaemon: true, noAgy: true, noClaude: true });
    assert.equal(res.ok, true);
    assert.ok(res.lines.some((l) => l.includes('schtasks /Change /TN "Levitate Daemon" /DISABLE')), res.lines.join('\n'));
    assert.equal(ler(path.join(ctx.configDir, 'install-receipt.json')).taskDisabled, undefined);
    assert.ok(fs.existsSync(vbs(ctx)));
  });

  it('leaves the task alone when it starts this installation, or when this one has its own configuration folder', async () => {
    const { ctx } = await perfil();
    const opts = { noDaemon: true, noAgy: true, noClaude: true };
    const daqui = comTarefa(ctx, ctx.cliPath);
    const res = await runSetup(ctx, opts);
    assert.ok(res.lines.includes('[ok]    Already starts with the system, by a scheduled task'));
    assert.equal(fs.existsSync(vbs(ctx)), false);

    const separada = path.join(ctx.homeDir, 'separada');
    const outra: InstallContext = { ...ctx, configDir: separada, configDirOverride: separada };
    assert.equal((await runSetup(outra, opts)).ok, true);
    assert.ok(fs.readFileSync(vbs(ctx)).equals(buildVbs(outra)));
    assert.deepEqual(daqui.mudancas, []);
    assert.equal((await runDoctor(outra)).checks.find((c) => c.id === 'autostart')!.level, 'ok');
  });

  it('two installations of the same program, each with its folder, do not undo each other', async () => {
    const { ctx } = await perfil();
    const opts = { noDaemon: true };
    gravar(ctx.cliPath, '');
    const separada = path.join(ctx.homeDir, 'separada');
    const teste: InstallContext = { ...ctx, configDir: separada, configDirOverride: separada, port: await portaLivre() };
    const entradas = () => [ler(ctx.claudeJsonPath), ler(ctx.agyConfigPath)].map((f) => f.mcpServers['agy-chrome-bridge']);

    assert.equal((await runSetup(teste, opts)).ok, true);
    assert.deepEqual(entradas().map((e) => e.env.AGY_BRIDGE_CONFIG_DIR), [separada, separada]);

    // The normal one takes over: it does not carry the folder of the other.
    assert.equal((await runSetup(ctx, opts)).ok, true);
    assert.deepEqual(entradas().map((e) => e.env?.AGY_BRIDGE_CONFIG_DIR), [undefined, undefined]);
    assert.ok(fs.readFileSync(vbs(ctx)).equals(buildVbs(ctx)));
    const nivel = async (c: InstallContext) => (await runDoctor(c)).checks.filter((x) => x.id.startsWith('mcp-')).map((x) => x.level);
    assert.deepEqual(await nivel(ctx), ['ok', 'ok']);
    assert.deepEqual(await nivel(teste), ['warn', 'warn']);

    // Removing the test one now leaves the normal one as it is.
    const antes = foto(ctx);
    const saida = await runUninstall(teste, {});
    assert.equal(saida.ok, true, saida.lines.join('\n'));
    assert.deepEqual(foto(ctx), antes);
  });

  it('/rpc/shutdown does not accept Bearer', async () => {
    const { ctx } = await perfil();
    await runSetup(ctx, { noAgy: true, noClaude: true, noAutostart: true });
    const token = ler(path.join(ctx.configDir, 'config.json')).token as string;
    const res = await fetch(`http://127.0.0.1:${ctx.port}/rpc/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Connection: 'close' },
    });
    assert.equal(res.status, 404);
    assert.equal(await probePort({ host: '127.0.0.1', port: ctx.port!, token }), 'ready');
  });

  it('in an empty profile leaves no registration behind and --purge deletes the folder', async () => {
    const { ctx } = await perfil();
    assert.equal((await runSetup(ctx, {})).ok, true);
    assert.equal((await runUninstall(ctx, { purge: true })).ok, true);
    assert.equal(fs.existsSync(ctx.claudeJsonPath), false);
    assert.equal(fs.existsSync(ctx.configDir), false);
  });

  it('--dry-run writes and runs nothing', async () => {
    const { ctx, chamadas, registro } = await perfil();
    const res = await runSetup(ctx, { dryRun: true });
    assert.equal(registro.size, 0);
    assert.equal(res.ok, true);
    assert.ok(res.lines.some((l) => l.startsWith('[would]')));
    assert.equal(fs.existsSync(ctx.homeDir), false);
    assert.equal(chamadas.length, 0);
    assert.throws(() => parseInstallArgs('setup', ['--dryrun']), /Unknown option/);
  });

  it('replaces the old "levitate" registration only when it points to Levitate', async () => {
    const { ctx } = await perfil();
    const nosso = { command: 'node', args: [ctx.cliPath, 'mcp'] };
    const alheio = { command: 'node', args: ['C:\\outro\\server.js', 'mcp'] };
    gravar(ctx.claudeJsonPath, { mcpServers: { levitate: nosso } });
    gravar(ctx.agyConfigPath, { mcpServers: { levitate: alheio } });
    await runSetup(ctx, { noDaemon: true });
    assert.deepEqual(Object.keys(ler(ctx.claudeJsonPath).mcpServers), ['agy-chrome-bridge']);
    assert.deepEqual(ler(ctx.agyConfigPath).mcpServers.levitate, alheio);
  });

  it('does not overwrite an invalid .claude.json or config.json, and does not quote the content', async () => {
    const { ctx } = await perfil();
    const lixo = `{ "segredo": ${TOKEN}`;
    gravar(ctx.claudeJsonPath, lixo);
    const res = await runSetup(ctx, { noDaemon: true });
    assert.equal(res.ok, false);
    assert.equal(fs.readFileSync(ctx.claudeJsonPath, 'utf8'), lixo);
    assert.ok(!res.lines.join('\n').includes(TOKEN));

    gravar(path.join(ctx.configDir, 'config.json'), lixo);
    const outra = await runSetup(ctx, {});
    const doctor = await runDoctor(ctx);
    assert.equal(outra.ok, false);
    assert.equal(doctor.ok, false);
    assert.equal(fs.readFileSync(path.join(ctx.configDir, 'config.json'), 'utf8'), lixo);
    assert.ok(!`${outra.lines.join('\n')}${formatDoctor(doctor)}`.includes(TOKEN));
  });

  it('a settings file that was kept aside is shown by doctor and erased by uninstall --purge', async () => {
    const { ctx } = await perfil();
    assert.equal((await runSetup(ctx, { noDaemon: true })).ok, true);
    const kept = path.join(ctx.configDir, 'unreadable-config', 'config-20261222-1.json');
    fs.mkdirSync(path.dirname(kept));
    fs.writeFileSync(kept, `{"token":"${TOKEN}`);
    const text = formatDoctor(await runDoctor(ctx));
    assert.ok(text.includes(kept), text);
    assert.ok(!text.includes(TOKEN));
    await runUninstall(ctx, { purge: true });
    assert.ok(!fs.existsSync(ctx.configDir), String(fs.existsSync(ctx.configDir) && fs.readdirSync(ctx.configDir)));
  });

  for (const [nome, criar] of [
    ['HTTP que responde 404', () => http.createServer((_q, r) => void r.writeHead(404).end())],
    ['TCP mudo', () => net.createServer(() => {})],
  ] as const) {
    it(`port taken by ${nome}: does not shut down and warns`, async () => {
      const { ctx } = await perfil();
      const server: net.Server = criar();
      const sockets = new Set<net.Socket>();
      server.on('connection', (s) => sockets.add(s));
      await new Promise<void>((r) => server.listen(ctx.port, '127.0.0.1', r));
      try {
        const res = await runSetup(ctx, {});
        assert.equal(res.ok, false, res.lines.join('\n'));
        assert.ok(res.lines.some((l) => l.includes('was not closed')));
        assert.equal((await runDoctor(ctx)).ok, false);
        assert.equal(server.listening, true);
      } finally {
        sockets.forEach((s) => s.destroy());
        server.close();
      }
    });
  }

  it('a daemon with another token is not shut down', async () => {
    const { ctx } = await perfil();
    await comDaemon(async ({ port }) => {
      const alvo = { host: '127.0.0.1' as const, port, token: 'b'.repeat(64) };
      assert.equal(await stopDaemon(ctx, alvo), false);
      assert.equal(await probePort({ ...alvo, token: TOKEN }), 'ready');
    });
  });

  it('old daemon, without the route: only shuts down if the command line is that of this CLI', { skip: process.platform !== 'win32' }, async () => {
    const { ctx } = await perfil();
    const real = createRealContext();
    ctx.findProgram = real.findProgram;
    ctx.run = real.run;
    // Imitates a daemon of another version: answers 404 and lacks the shutdown route.
    gravar(ctx.cliPath, `require('node:http').createServer((q, r) => r.writeHead(404).end()).listen(${ctx.port}, '127.0.0.1');`);
    const filho = spawn(process.execPath, [ctx.cliPath, 'daemon'], { stdio: 'ignore' });
    const alvo = { host: '127.0.0.1' as const, port: ctx.port!, token: TOKEN };
    try {
      for (let i = 0; i < 100 && (await probePort(alvo)) !== 'outdated'; i += 1) await new Promise((r) => setTimeout(r, 100));
      const outra = { ...ctx, cliPath: path.join(ctx.homeDir, 'outra', 'cli.js') };
      assert.equal(await stopDaemon(outra, alvo), false);
      assert.equal(filho.exitCode, null);
      assert.equal(await stopDaemon(ctx, alvo), true);
    } finally {
      filho.kill();
    }
  });

  it('the .vbs runs with accented characters and spaces in the path', { skip: process.platform !== 'win32' }, async () => {
    const { ctx } = await perfil();
    const marca = path.join(ctx.homeDir, 'rodou.txt');
    gravar(ctx.cliPath, `require('node:fs').writeFileSync(${JSON.stringify(marca)}, process.argv[2]);`);
    const arquivo = path.join(ctx.homeDir, 'início.vbs');
    fs.mkdirSync(ctx.homeDir, { recursive: true });
    fs.writeFileSync(arquivo, buildVbs(ctx));
    execFileSync('cscript.exe', ['//nologo', arquivo], { timeout: 20_000 });
    for (let i = 0; i < 100 && !fs.existsSync(marca); i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.equal(fs.readFileSync(marca, 'utf8'), 'daemon');
  });
});

// ------------------------------------------------------------------ code from outside the installation

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/**
 * Windows lets any account create a folder at the root of the disk, and Node looks for a missing
 * module in every parent folder. `<disk>` stands for that root: each optional module that the
 * dependencies ask for and the package does not bring is planted there, and none may run.
 */
async function plantedDisk(): Promise<{ app: string; planted: string[]; ran: () => string[] }> {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-disk '));
  pastas.push(disk);
  const app = path.join(disk, 'Users', 'someone', 'Levitate');
  const { collectApp } = (await import(pathToFileURL(path.join(REPO, 'scripts/release/build-test-package.mjs')).href)) as {
    collectApp(): { app: Map<string, Buffer> };
  };
  const { app: files } = collectApp();
  const wanted = new Set<string>();
  for (const [name, data] of files) {
    fs.mkdirSync(path.dirname(path.join(app, name)), { recursive: true });
    fs.writeFileSync(path.join(app, name), data);
    if (!/\.[cm]?js$/.test(name) || name.startsWith('extension/')) continue;
    for (const [, spec] of data.toString('utf8').matchAll(/(?:\brequire\(|\bimport\(|\bfrom\s+|\bimport\s+)\s*['"]([^'"\n]+)['"]/g)) {
      const pkg = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?=$|\/)/i.exec(spec!)?.[0];
      if (!pkg || spec!.includes(':') || isBuiltin(pkg)) continue;
      let dir = path.posix.dirname(name);
      while (dir !== '.' && !files.has(`${dir}/node_modules/${pkg}/package.json`)) dir = path.posix.dirname(dir);
      if (!files.has(path.posix.join(dir, 'node_modules', pkg, 'package.json'))) wanted.add(spec!);
    }
  }
  const log = path.join(disk, 'ran.txt');
  const code = `require('node:fs').appendFileSync(${JSON.stringify(log)}, __filename + '\\n');`;
  for (const spec of wanted) {
    const target = path.join(disk, 'node_modules', spec);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'index.js'), code);
  }
  return { app, planted: [...wanted], ran: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

describe('module planted in a parent folder', () => {
  it('no command of the program loads it, nor does the check of a new version', async () => {
    const { app, planted, ran } = await plantedDisk();
    assert.ok(planted.includes('bufferutil') && planted.includes('utf-8-validate'), planted.join());
    const src = path.join(app, 'packages/bridge/dist/src');
    const configDir = path.join(app, '..', 'config');
    const port = await portaLivre();
    const EXTENSION = 'a'.repeat(32);
    gravar(path.join(configDir, 'config.json'), {
      host: '127.0.0.1', port, token: TOKEN, autoLaunchChrome: false, agyBinary: 'agy-inexistente', allowedExtensionId: EXTENSION,
      workspaceDir: path.join(configDir, 'workspace'),
    });
    // Newer versions of Node bring these two and `ws` stops asking for the modules: here it always asks.
    const olderNode = path.join(app, '..', 'older-node.cjs');
    fs.writeFileSync(olderNode, `require('http').websocketMask = undefined; require('buffer').isUtf8 = undefined;`);
    const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: configDir, HOME: configDir, AGY_BRIDGE_CONFIG_DIR: configDir };
    delete env.WS_NO_BUFFER_UTIL;
    delete env.WS_NO_UTF_8_VALIDATE;
    const node = (file: string, args: string[], input?: string | Buffer) =>
      spawnSync(process.execPath, ['--require', olderNode, path.join(src, file), ...args], { env, input, timeout: 30_000 });

    const daemon = spawn(process.execPath, ['--require', olderNode, path.join(src, 'cli.js'), 'daemon'], { env, stdio: 'ignore' });
    try {
      const target = { host: '127.0.0.1' as const, port, token: TOKEN };
      for (let i = 0; i < 150 && (await probePort(target)) !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 100));
      assert.equal(await probePort(target), 'ready');
      assert.equal(node('self-check.js', []).status, 0);
      assert.equal(node('cli.js', ['status']).status, 0);
      const request = Buffer.from(JSON.stringify({ type: 'connect' }));
      const size = Buffer.alloc(4);
      size.writeUInt32LE(request.length);
      const host = node('cli.js', ['native-host', `chrome-extension://${EXTENSION}/`], Buffer.concat([size, request]));
      assert.match(host.stdout.toString(), /"server":"running"/);
      const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '1' } } };
      const mcp = node('cli.js', ['mcp'], `${JSON.stringify(hello)}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      assert.match(mcp.stdout.toString(), /chrome_dom_action/);
      assert.deepEqual(ran(), []);
    } finally {
      daemon.kill();
      await new Promise((r) => (daemon.exitCode === null && daemon.signalCode === null ? daemon.once('exit', r) : r(null)));
    }
  });
});

// ------------------------------------------------------------------ programs found by the current folder

/** Runs in the child before our code: writes down each program it would start, and starts none. */
const RECORDER = `
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
for (const name of ['spawn', 'execFile', 'exec', 'fork', 'spawnSync', 'execFileSync', 'execSync']) {
  cp[name] = (file, args, options, ...rest) => {
    require('node:fs').appendFileSync(process.env.TEST_RECORD, JSON.stringify({ file, args: Array.isArray(args) ? args : [], cwd: options?.cwd ?? null }) + '\\n');
    const done = [args, options, ...rest].find((arg) => typeof arg === 'function');
    if (done) setImmediate(done, null, process.env.TEST_TASK_XML, '');
    return Object.assign(new EventEmitter(), { unref() {}, kill() {} });
  };
}
require('node:module').syncBuiltinESMExports();
`;

/**
 * The agent opens our MCP server with the project folder as the current one. That folder may be hostile.
 */
describe('program planted in the current folder', () => {
  const windows = process.platform === 'win32';
  const withoutGuard = (): NodeJS.ProcessEnv =>
    Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:NoDefaultCurrentDirectoryInExePath|AGY_BRIDGE_CONFIG_DIR|PATH)$/i.test(name)));

  for (const daqui of [true, false]) it(`the MCP server starts ${daqui ? 'the task and the daemon' : 'only the daemon when the task is of another installation'}, by full path, away from the project folder`, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-project '));
    pastas.push(base);
    const home = path.join(base, 'home');
    const project = path.join(base, 'project');
    const recorder = path.join(base, 'recorder.cjs');
    const record = path.join(base, 'record.txt');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(recorder, RECORDER);
    const configDir = path.join(home, '.agy-chrome-bridge');
    gravar(path.join(configDir, 'config.json'), { host: '127.0.0.1', port: await portaLivre(), token: TOKEN, autoLaunchChrome: false });
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.js');
    const xml = `<Actions><Exec><Arguments>"${daqui ? path.resolve(cli) : 'C:\\old\\packages\\bridge\\dist\\src\\cli.js'}" daemon</Arguments></Exec></Actions>`;
    const expected = windows ? [['/Query'], ...(daqui ? [['/Run']] : []), [path.resolve(cli)]] : [[path.resolve(cli)]];
    const mcp = spawn(process.execPath, ['--require', recorder, cli, 'mcp'], {
      cwd: project,
      env: { ...withoutGuard(), USERPROFILE: home, HOME: home, PATH: ['.', '', path.dirname(process.execPath)].join(path.delimiter), TEST_RECORD: record, TEST_TASK_XML: xml },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const started = (): Array<{ file: string; args: string[]; cwd: string | null }> =>
      fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    try {
      for (let i = 0; i < 150 && started().length < expected.length; i += 1) await new Promise((r) => setTimeout(r, 100));
    } finally {
      mcp.kill();
    }
    assert.deepEqual(started().map(({ args }) => [args[0]]), expected, JSON.stringify(started()));
    for (const { file } of started()) assert.ok(path.isAbsolute(file), file);
    if (windows) assert.match(started()[0]!.file, /\\System32\\schtasks\.exe$/i);
    assert.equal(started().at(-1)!.cwd, configDir);
  });

  it('the agy of the PATH is found, and never one from the current or the work folder', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-agy '));
    pastas.push(base);
    const project = path.join(base, 'project');
    const workspace = path.join(base, 'config', 'workspace');
    const installed = path.join(base, 'installed');
    const shims = path.join(base, 'shims');
    const plant = (dir: string) => {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, windows ? 'agy.exe' : 'agy');
      // On Windows only a real program runs: Node itself, that then looks for the file "models" beside it.
      if (windows) fs.copyFileSync(process.execPath, file);
      // Without `dirname`: the PATH of this test does not have the programs of the system.
      else fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "\${0%/*}/models"\n`, { mode: 0o755 });
    };
    const script = (name: string) =>
      `require('node:fs').appendFileSync(${JSON.stringify(path.join(base, 'ran.txt'))}, ${JSON.stringify(`${name}\n`)}); console.log('${name}\\tModel');`;
    for (const dir of [project, workspace]) {
      plant(dir);
      fs.writeFileSync(path.join(dir, 'models'), script('planted'));
    }
    const saved = { cwd: process.cwd(), env: { ...process.env } };
    process.env.AGY_BRIDGE_CONFIG_DIR = path.dirname(workspace);
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const setPath = (...dirs: string[]) => (process.env.PATH = dirs.join(path.delimiter));
    try {
      process.chdir(project);
      setPath('.', '', 'project');
      assert.equal(isProgramInstalled('agy'), false);
      assert.deepEqual((await listAgyModels('agy', 10_000)).models, []);
      const events: Array<{ type: string; message?: string }> = [];
      const sessions = createAgySessionManager();
      const turn = (agyBinary: string) =>
        sessions.runTurn({ turnId: 't', prompt: 'x', workspaceDir: workspace, agyBinary, onEvent: (e) => events.push(e) });
      for (const name of ['agy', windows ? '.\\agy.exe' : './agy']) {
        await turn(name);
        assert.match(events.at(-1)!.message ?? '', /not found/, name);
      }
      sessions.dispose();

      // The real one is still found, even after a folder that only has a launcher Node cannot start.
      plant(installed);
      fs.mkdirSync(shims, { recursive: true });
      fs.writeFileSync(path.join(shims, 'agy.cmd'), '@exit /b 0');
      fs.writeFileSync(path.join(path.dirname(workspace), 'models'), script('installed'));
      if (!windows) fs.writeFileSync(path.join(installed, 'models'), script('installed'));
      setPath('.', shims, installed);
      assert.equal(isProgramInstalled('agy'), true);
      assert.deepEqual((await listAgyModels('agy', 10_000)).models.map((m) => m.id), ['installed']);
      assert.equal(fs.readFileSync(path.join(base, 'ran.txt'), 'utf8'), 'installed\n');
    } finally {
      process.chdir(saved.cwd);
      for (const name of Object.keys(process.env)) if (!(name in saved.env)) delete process.env[name];
      Object.assign(process.env, saved.env);
    }
  });

  it('the commands of Windows come from its own folder, whatever the PATH says', { skip: !windows }, () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-path '));
    pastas.push(base);
    for (const name of ['reg', 'schtasks', 'powershell', 'other']) fs.writeFileSync(path.join(base, `${name}.exe`), '');
    const ctx = createRealContext({}, { ...withoutGuard(), PATH: `"${base}";relative;.` });
    for (const name of ['reg', 'schtasks', 'powershell']) assert.match(ctx.findProgram(name) ?? '', /^[A-Z]:\\.*\\System32\\/i, name);
    assert.equal(ctx.findProgram('other'), path.join(base, 'other.exe'));
    assert.equal(ctx.findProgram('missing'), null);
  });

  it('what is registered in the agents and in Chrome has no program without its folder', async () => {
    const { ctx } = await perfil();
    // An earlier version registered "node" alone, which the agent looks for in the project folder.
    gravar(ctx.claudeJsonPath, { mcpServers: { 'agy-chrome-bridge': { command: 'node', args: [ctx.cliPath, 'mcp'] } } });
    assert.ok((await runDoctor(ctx)).checks.some((c) => c.id === 'mcp-claude' && c.level === 'warn'));
    await runSetup(ctx, { noDaemon: true });
    assert.equal(ler(ctx.claudeJsonPath).mcpServers['agy-chrome-bridge'].command, process.execPath);
    const launcher = fs.readFileSync(path.join(ctx.configDir, 'native-host', 'levitate-host.bat'), 'utf8');
    assert.ok(!/^\s*(?:chcp|node)\b/im.test(launcher), launcher);
  });
});
