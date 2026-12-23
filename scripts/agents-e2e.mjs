/**
 * Live test with the real OpenCode and the real Codex, and a fake model: `setup` registers Levitate in the
 * program, the program drives the lab browser, the panel asks for approval and names it, and `uninstall` puts
 * its configuration back.
 *
 *   npm run test:agents           tests each one found in PATH (`opencode`, `opencode2`, `codex`), or in
 *                                 LEVITATE_OPENCODE=<program> and LEVITATE_CODEX=<program>
 *   node scripts/agents-e2e.mjs --quick  answers the approval at once instead of after more than a minute
 *   node scripts/agents-e2e.mjs --only=codex
 *
 * Each program runs with every folder of its own inside the lab: the person's configuration and account are
 * never read, and no real model is called.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.LEVITATE_LAB_PORT ||= '28401';
process.env.LEVITATE_LAB_CDP_PORT ||= '28411';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUICK = process.argv.includes('--quick');
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
const WINDOWS = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function find(variable, names) {
  if (process.env[variable]) return path.resolve(process.env[variable]);
  for (const name of names) {
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d))) {
      for (const ext of WINDOWS ? ['.exe', '.cmd'] : ['']) {
        if (fs.existsSync(path.join(dir, name + ext))) return path.join(dir, name + ext);
      }
    }
  }
  return null;
}

const programs = {
  opencode: find('LEVITATE_OPENCODE', ['opencode', 'opencode2']),
  codex: find('LEVITATE_CODEX', ['codex']),
};
for (const [id, file] of Object.entries(programs)) {
  if (ONLY && ONLY !== id) delete programs[id];
  else if (!file) {
    console.log(`[agents] SKIPPED: ${id} is not installed. Install it, or set LEVITATE_${id.toUpperCase()} to its program.`);
    delete programs[id];
  }
}
if (!Object.keys(programs).length) process.exit(0);
const { startLab, until, evaluateIn } = await import('./lab.mjs');

const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Agents fixture</title></head><body>
<h1>Account</h1>
<label>Name <input id="name"></label>
<label>City <input id="city"></label>
<button id="save" onclick="window.saved=(window.saved||0)+1">Save draft</button>
<button id="delete" onclick="window.deleted=(window.deleted||0)+1;this.textContent='Deleted'">Delete account</button>
</body></html>`;

/** What the fake model saw, to check that the tool results really reached it. */
let seen;

const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((p) => p.text ?? '').join('\n'));

/** What the fake model asks for, one call per turn. */
const scriptFor = (pageUrl) => [
  ['chrome_open_tab', { url: pageUrl }],
  ['chrome_dom_query', { mode: 'page_state' }],
  [
    'chrome_dom_action',
    {
      actions: [
        { action: 'fill', selector: '#name', value: 'Ada Lovelace' },
        { action: 'fill', selector: '#city', value: 'London' },
        { action: 'click', selector: '#delete' },
      ],
    },
  ],
];

/** OpenAI-format chat completions, streamed, for OpenCode. */
function chatModel(script) {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) return res.writeHead(404).end();
      const ask = JSON.parse(body);
      const names = (ask.tools ?? []).map((t) => t.function.name);
      let ours = names.filter((n) => n.includes('chrome_'));
      // Version 2 keeps MCP tools behind one `execute` tool, which runs code that calls them.
      const codeMode = !ours.length && names.includes('execute');
      if (codeMode) ours = ['execute'];
      let delta = { role: 'assistant', content: 'Agents test.' };
      let finish = 'stop';
      // Requests without our tools are OpenCode's own, such as the title of the conversation.
      if (ours.length) {
        seen.requests += 1;
        seen.codeMode = codeMode;
        seen.tools = ask.tools.filter((t) => t.function.name.includes('chrome_'));
        const results = ask.messages.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
        seen.results = results;
        // Version 2 offers the tools of an MCP server only once it has listed them, which may be after the first
        // turn, and in code mode their path has to be searched for.
        const searches = results.filter((r) => r.includes('"items"'));
        const done = results.length - searches.length;
        const found = searches.map((r) => /"path": "(tools[^"]*?)chrome_/.exec(r)?.[1]).find(Boolean);
        const step = codeMode && !found && searches.length < 3 ? ['search', { query: 'chrome_open_tab' }] : script[done];
        if (step) {
          const name = codeMode ? 'execute' : ours.find((n) => n.endsWith(step[0]));
          const call = `${step[0]}(${JSON.stringify(step[1])})`;
          const args = codeMode ? { code: `return await ${step[0] === 'search' ? '' : found}${call};` } : step[1];
          delta = {
            role: 'assistant',
            tool_calls: [{ index: 0, id: `call_${results.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
          };
          finish = 'tool_calls';
        } else delta.content = 'DONE';
      }
      const chunk = (choice, extra = {}) =>
        `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: ask.model, choices: [choice], ...extra })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ index: 0, delta, finish_reason: null }));
      res.write(chunk({ index: 0, delta: {}, finish_reason: finish }, { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      res.end('data: [DONE]\n\n');
    });
  });
}

/** OpenAI-format responses, streamed, for Codex. */
function responsesModel(script) {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end();
      const ask = JSON.parse(body);
      // Codex groups the tools of an MCP server under a name of its own, and the call says which group.
      const offered = (ask.tools ?? []).flatMap((t) => (t.tools ? t.tools.map((tool) => ({ ...tool, namespace: t.name })) : [t]));
      const ours = offered.filter((t) => t.name?.includes('chrome_'));
      const results = (ask.input ?? []).filter((i) => i.type === 'function_call_output').map((i) => textOf(i.output));
      Object.assign(seen, { requests: seen.requests + 1, results, tools: ours.map((t) => ({ function: { name: t.name, parameters: t.parameters } })) });
      if (process.env.LEVITATE_AGENTS_DEBUG) console.log(JSON.stringify({ tools: (ask.tools ?? []).map((t) => [t.type, t.name, t.tools?.length]), results }).slice(0, 3000));
      const step = script[results.length];
      const tool = step && ours.find((t) => t.name.endsWith(step[0]));
      const item = tool
        ? { type: 'function_call', id: `fc_${results.length}`, call_id: `call_${results.length}`, name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: JSON.stringify(step[1]) }
        : { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: step ? 'NO TOOLS' : 'DONE' }] };
      const event = (type, extra) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
      const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(event('response.created', { response: { id: 'r' } }));
      res.write(event('response.output_item.done', { output_index: 0, item }));
      res.end(event('response.completed', { response: { id: 'r', usage } }));
    });
  });
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

/** The environment of the program and of `setup`: every folder of a person, inside the lab. */
function isolated(lab, outside, file) {
  // Outside the real home folder: OpenCode also looks for skills and instructions in every folder above
  // the one it runs in.
  const home = path.join(outside, 'person é ç');
  const env = {};
  for (const name of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'LANG']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const system = WINDOWS ? [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot] : ['/usr/bin', '/bin'];
  Object.assign(env, {
    PATH: [path.dirname(file), path.dirname(process.execPath), ...system].join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    CODEX_HOME: path.join(home, '.codex'),
    AGY_BRIDGE_CONFIG_DIR: lab.env.AGY_BRIDGE_CONFIG_DIR,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  });
  const work = path.join(home, 'work');
  fs.mkdirSync(work, { recursive: true });
  return { home, work, env };
}

function program(file, args, { env, cwd, timeout = 120_000 }) {
  const batch = /\.(cmd|bat)$/i.test(file);
  const command = batch ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : file;
  const finalArgs = batch ? ['/d', '/s', '/c', `"${[file, ...args].map((a) => `"${a}"`).join(' ')}"`] : args;
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(command, finalArgs, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: batch });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => {
      if (WINDOWS) execFile(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], () => {});
      else child.kill('SIGKILL');
    }, timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
    child.on('error', (err) => resolve({ code: 1, out: String(err) }));
  });
}

const AGENTS = {
  opencode: {
    name: 'OpenCode',
    others: ['--no-codex'],
    config: ['.config', 'opencode', 'opencode.jsonc'],
    mine: `{
  // kept: my own server
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "mine": { "type": "local", "command": ["node", "-e", ""], "enabled": false }
  }
}
`,
    model: chatModel,
    checkRegistered(text, file) {
      // Version 1 needs the time limit; in the format of version 2 a number would make it skip the server, and
      // without "codemode": false its model does not get the tools.
      if (/opencode2/i.test(file)) {
        assert.match(text, /"codemode": ?false/);
        assert.doesNotMatch(text, /"timeout"/);
      } else assert.match(text, /"timeout": ?180000/);
    },
    conversation(port, dir, file) {
      // The fake provider goes in a file of its own: the registered one stays as `setup` left it.
      const provider = path.join(dir, 'fake-provider.json');
      const fake = {
        npm: '@ai-sdk/openai-compatible',
        name: 'Fake',
        options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'not-a-key' },
        models: { 'fake-model': { name: 'Fake model' } },
      };
      fs.writeFileSync(provider, JSON.stringify({ provider: { fake }, model: 'fake/fake-model', small_model: 'fake/fake-model' }));
      return {
        args: ['run', ...(/opencode2/i.test(file) ? ['--standalone'] : []), '-m', 'fake/fake-model', 'Run the agents test'],
        extraEnv: { OPENCODE_CONFIG: provider },
      };
    },
    async checkRestored(after, before) {
      // Not byte for byte: `opencode mcp add` itself lays out the servers that were there again.
      const { parseJsonc } = await import('../packages/bridge/dist/src/jsonc.js');
      assert.deepEqual(parseJsonc(after), parseJsonc(before), `uninstall did not give the settings back:\n${after}`);
      assert.ok(after.includes('// kept: my own server'), after);
    },
  },
  codex: {
    name: 'Codex',
    others: ['--no-opencode'],
    config: ['.codex', 'config.toml'],
    mine: '# kept: my own server\n[mcp_servers.mine]\ncommand = "node"\nargs = ["-e", ""]\nenabled = false\n',
    model: responsesModel,
    checkRegistered: (text) => assert.match(text, /tool_timeout_sec = 180/),
    conversation(port) {
      // The fake provider goes in the command: the registered file stays as `setup` left it.
      const settings = {
        model_provider: 'fake',
        'model_providers.fake.name': 'Fake',
        'model_providers.fake.base_url': `http://127.0.0.1:${port}/v1`,
        'model_providers.fake.wire_api': 'responses',
        // Codex asks before each tool of an MCP server, and without its window it cancels. This is the person
        // answering yes to Codex; the approval of Levitate still comes.
        'mcp_servers.agy-chrome-bridge.default_tools_approval_mode': 'approve',
      };
      const args = ['exec', '--skip-git-repo-check', '-m', 'fake-model'];
      for (const [key, value] of Object.entries(settings)) args.push('-c', `${key}=${value}`);
      return { args: [...args, 'Run the agents test'], extraEnv: {} };
    },
    checkRestored: (after, before) => assert.equal(after, before, 'uninstall did not give the settings back'),
  },
};

async function test(id, file) {
  const agent = AGENTS[id];
  seen = { tools: [], results: [], requests: 0, codeMode: false };
  const outside = fs.mkdtempSync(path.join(process.env.PUBLIC || '/tmp', 'levitate-agents-'));
const lab = await startLab({ safety: 'confirm_sensitive', lang: 'en-US' });
const pages = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(FIXTURE));
let model;
let failed = false;
try {
  const pageUrl = `http://127.0.0.1:${await listen(pages)}/`;
  model = agent.model(scriptFor(pageUrl));
  const modelPort = await listen(model);
  const { home, work, env } = isolated(lab, outside, file);
  const cli = path.join(ROOT, 'packages/bridge/dist/src/cli.js');
  // Only this one: nothing in the registry, in autostart or in another agent.
  const setupArgs = ['--no-claude', '--no-agy', ...agent.others, '--no-autostart', '--no-daemon', '--no-native-host'];
  const levitate = (...args) => program(process.execPath, [cli, ...args], { env, cwd: work });

  const version = (await program(file, ['--version'], { env, cwd: work })).out.trim().split('\n').at(-1).replace(/^\D+/, '');
  console.log(`[agents] ${agent.name} ${version} (${path.extname(file) || 'binary'})`);

  // What the person already had, with a comment.
  const configFile = path.join(home, ...agent.config);
  const { mine } = agent;
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, mine);

  const dry = await levitate('setup', ...setupArgs, '--dry-run');
  assert.match(dry.out, new RegExp(`\\[would\\] ${agent.name}: Register`), dry.out);
  assert.equal(fs.readFileSync(configFile, 'utf8'), mine, '--dry-run changed the file');

  const setup = await levitate('setup', ...setupArgs);
  assert.equal(setup.code, 0, setup.out);
  assert.match(setup.out, new RegExp(`\\[done\\]\\s+${agent.name}: Register`), setup.out);
  const registered = fs.readFileSync(configFile, 'utf8');
  assert.ok(registered.includes('kept: my own server') && registered.includes('agy-chrome-bridge'), registered);
  agent.checkRegistered(registered, file);
  const again = await levitate('setup', ...setupArgs);
  assert.match(again.out, new RegExp(`${agent.name}: MCP "agy-chrome-bridge" is already registered`), again.out);
  assert.equal(fs.readFileSync(configFile, 'utf8'), registered);
  console.log('[agents] ok  setup registers with "mcp add", keeps the comment and the other server, and repeats');

  const doctor = JSON.parse((await levitate('doctor', '--json')).out);
  assert.equal(doctor.checks.find((c) => c.id === `mcp-${id}`)?.level, 'ok', JSON.stringify(doctor.checks));
  console.log('[agents] ok  doctor finds the registration');

  const { args, extraEnv } = agent.conversation(modelPort, lab.dir, file);

  const panel = (expression) => evaluateIn(lab.panel.webSocketDebuggerUrl, `(async () => (${expression}))()`);
  const send = (msg) => panel(`await chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
  const state = async () => (await send({ type: 'ui:get_state' })).state;

  let finished = false;
  const conversation = program(file, args, {
    env: { ...env, ...extraEnv },
    cwd: work,
    timeout: 300_000,
  }).then((r) => {
    finished = true;
    return r;
  });
  const asked = await until(
    'the approval request',
    async () => {
      if (finished) throw new Error(`the conversation ended without asking; last tool result:\n${seen.results.at(-1)?.slice(0, 2500)}`);
      return (await state()).pendingApprovals[0];
    },
    150_000
  ).catch(async (err) => {
    const { out } = await Promise.race([conversation, sleep(1).then(() => ({ out: '' }))]);
    throw new Error(`${err.message}\n${out.slice(-2000)}\nmodel requests: ${seen.requests}; results: ${seen.results.join(' | ').slice(0, 800)}`);
  });
  assert.equal(asked.agent?.agent, id, JSON.stringify(asked.agent));
  const shown = await until(`the panel to name ${agent.name}`, () => panel(`document.querySelector('.approval-by')?.textContent || null`));
  assert.match(shown, new RegExp(agent.name));
  assert.equal((await state()).agents?.[0]?.agent, id);
  console.log(`[agents] ok  approval asked, and the panel says: "${shown}"`);

  // More than the minute the program would wait without the time limit that `setup` set.
  const waited = QUICK ? 0 : 65_000;
  await sleep(waited);
  await send({ type: 'ui:approval_decision', requestId: asked.requestId, approved: true });
  const { code, out } = await conversation;
  assert.equal(code, 0, out.slice(-3000));
  const results = seen.results.filter((r) => !r.includes('"items"'));
  assert.equal(results.length, 3, seen.results.join('\n---\n'));
  assert.match(results[1], /Delete account/, 'page_state did not reach the model');
  assert.doesNotMatch(results[2], /timed out|timeout/i, results[2]);

  const targets = await (await fetch(`${lab.cdp}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && t.url === pageUrl);
  const values = await evaluateIn(
    page.webSocketDebuggerUrl,
    `JSON.stringify([document.querySelector('#name').value, document.querySelector('#city').value, window.deleted || 0])`
  );
  assert.deepEqual(JSON.parse(values), ['Ada Lovelace', 'London', 1]);
  if (!seen.codeMode) {
    assert.equal(seen.tools.length, 18, seen.tools.map((t) => t.function.name).join(' '));
    assert.ok(seen.tools.every((t) => t.function.parameters.type === 'object'));
  }
  const offered = seen.codeMode ? 'tools reached through code mode' : '18 tools offered to the model';
  console.log(`[agents] ok  ${offered}; page_state read, batch filled and clicked after ${waited / 1000} s of waiting`);

  const undone = await levitate('uninstall');
  assert.match(undone.out, new RegExp(`\\[done\\]\\s+${agent.name}: Remove "agy-chrome-bridge"`), undone.out);
  const after = fs.readFileSync(configFile, 'utf8');
  await agent.checkRestored(after, mine);
  console.log('[agents] ok  uninstall takes only Levitate out: same settings and comment as before');
  console.log(`[agents] PASSED: ${agent.name}`);
} catch (err) {
  failed = true;
  console.error(`[agents] FAILED: ${err.stack || err.message}`);
} finally {
  pages.closeAllConnections();
  pages.close();
  model?.closeAllConnections();
  model?.close();
  await lab.stop();
  fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
return !failed;
}

let passed = true;
for (const [id, file] of Object.entries(programs)) passed = (await test(id, file)) && passed;
process.exit(passed ? 0 : 1);
