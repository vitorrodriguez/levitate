import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { autenticar, hello, lerMensagens } from './helpers.js';
import { BRIDGE_VERSION } from '@agy-chrome/shared';
import { installClaudeMcpConfig } from '../src/claude-setup.js';
import { loadOrCreateConfig } from '../src/config.js';
import { createBridgeDaemon, handoffConversationToAntigravity } from '../src/daemon.js';
import {
  buildTelemetryReport,
  formatTelemetryReport,
  resolveSinceIso,
} from '../src/telemetry-report.js';

function createTempConfigDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-test-'));
}

function httpGet(
  port: number,
  urlPath: string
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode ?? 500,
          json: JSON.parse(txt) as Record<string, unknown>,
        });
      });
    });
    req.on('error', reject);
  });
}

function httpPost(
  port: number,
  urlPath: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: urlPath,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(data)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const txt = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 500,
            json: JSON.parse(txt) as Record<string, unknown>,
          });
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

describe('Bridge Daemon security & RPC roundtrip', () => {
  it('blocks non-extension WS origins, rejects bad tokens, protects HTTP RPC, and redacts typed text in audit logs', async () => {
    const tmpDir = createTempConfigDir();
    const prevEnv = process.env.AGY_BRIDGE_CONFIG_DIR;
    process.env.AGY_BRIDGE_CONFIG_DIR = tmpDir;

    const config = loadOrCreateConfig();
    config.port = 0; // Ephemeral port for test isolation
    config.autoLaunchChrome = false;
    const auditFile = path.join(tmpDir, 'audit.jsonl');
    const daemon = createBridgeDaemon(config, { auditFilePath: auditFile });
    const port = await daemon.start();

    try {
      // 1. CSWSH check: web origin must be rejected at WS upgrade (403)
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { Origin: 'https://evil.example' },
        });
        ws.on('open', () => {
          ws.close();
          reject(new Error('Expected web origin WS connection to fail'));
        });
        ws.on('unexpected-response', (_req, res) => {
          assert.equal(res.statusCode, 403);
          resolve();
        });
        ws.on('error', () => {
          // unexpected-response already handles assertion
        });
      });

      // 2. A wrong proof must be rejected with code 4001
      const validOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { Origin: validOrigin },
        });
        ws.on('open', () => ws.send(hello()));
        ws.once('message', () => ws.send(JSON.stringify({ type: 'auth:proof', proof: '0'.repeat(64) })));
        ws.on('close', (code) => {
          assert.equal(code, 4001);
          resolve();
        });
        ws.on('error', reject);
      });

      // 3. HTTP RPC rejects missing Bearer token (401) and any Origin header (403)
      const noAuth = await httpPost(port, '/rpc/tool', { tool: 'chrome_group_status', args: {} });
      assert.equal(noAuth.status, 401);

      const withOrigin = await httpPost(
        port,
        '/rpc/tool',
        { tool: 'chrome_group_status', args: {} },
        {
          Authorization: `Bearer ${config.token}`,
          Origin: validOrigin,
        }
      );
      assert.equal(withOrigin.status, 403);

      // 4. Authenticated extension roundtrip + audit log redaction
      const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Origin: validOrigin },
      });

      await new Promise<void>((resolve, reject) => {
        extWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as {
            type: string;
            requestId?: string;
            tool?: string;
          };
          if (msg.type === 'auth:ok') {
            resolve();
            return;
          }
          if (msg.type === 'rpc:request' && msg.requestId) {
            if (msg.tool === 'chrome_dom_query') {
              extWs.send(
                JSON.stringify({
                  type: 'rpc:response',
                  requestId: msg.requestId,
                  result: {
                    ok: true,
                    summary: 'DOM query ok',
                    data: 'mode=page_state returned=3',
                    telemetry: { domMs: 14, scannedNodes: 420, shadowRoots: 0 },
                  },
                })
              );
              return;
            }
            if (msg.tool === 'chrome_screenshot') {
              extWs.send(
                JSON.stringify({
                  type: 'rpc:response',
                  requestId: msg.requestId,
                  result: {
                    ok: true,
                    summary: 'Captured screenshot',
                    image: { base64: 'AAAA', mimeType: 'image/png' },
                  },
                })
              );
              return;
            }
            extWs.send(
              JSON.stringify({
                type: 'rpc:response',
                requestId: msg.requestId,
                result: {
                  ok: true,
                  summary: `Handled ${msg.tool}`,
                },
              })
            );
          }
        });
        autenticar(extWs, config.token, { extensionVersion: BRIDGE_VERSION });
        extWs.on('error', reject);
      });

      const healthRes = await httpGet(port, '/health');
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.json.bridgeVersion, BRIDGE_VERSION);
      assert.equal(healthRes.json.extensionVersion, BRIDGE_VERSION);

      const shotRes = await httpPost(
        port,
        '/rpc/tool',
        { tool: 'chrome_screenshot', args: { format: 'png' } },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(shotRes.status, 200);
      assert.equal(shotRes.json.ok, true);

      const typeRes = await httpPost(
        port,
        '/rpc/tool',
        { tool: 'chrome_type', args: { text: 'super-secret-password-123' } },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(typeRes.status, 200);
      assert.equal(typeRes.json.ok, true);

      const domActionRes = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_dom_action',
          args: {
            actions: [
              { action: 'fill', selector: '#secret-field', value: 'nested-secret-value-456' },
            ],
          },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(domActionRes.status, 200);
      assert.equal(domActionRes.json.ok, true);

      const auditText = fs.readFileSync(auditFile, 'utf8');
      assert.ok(!auditText.includes('super-secret-password-123'));
      assert.ok(auditText.includes('[REDACTED len=25]'));
      assert.ok(!auditText.includes('nested-secret-value-456'));
      assert.ok(auditText.includes('[REDACTED len=23]'));

      // 5. chrome_upload_file daemon path guards + forwarding resolved file path
      const blockedEnv = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_upload_file',
          args: { selector: 'input[type="file"]', paths: [path.join(tmpDir, '.env')] },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(blockedEnv.status, 200);
      assert.equal(blockedEnv.json.ok, false);
      assert.equal(blockedEnv.json.error, 'UPLOAD_PATH_BLOCKED');

      const blockedBridgeConfig = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_upload_file',
          args: {
            selector: 'input[type="file"]',
            paths: ['C:\\Users\\test\\.agy-chrome-bridge\\config.json'],
          },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(blockedBridgeConfig.json.ok, false);
      assert.equal(blockedBridgeConfig.json.error, 'UPLOAD_PATH_BLOCKED');

      const missingFile = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_upload_file',
          args: { selector: 'input[type="file"]', paths: [path.join(tmpDir, 'nao-existe.pdf')] },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(missingFile.json.ok, false);
      assert.equal(missingFile.json.error, 'FILE_NOT_FOUND');

      const dirUpload = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_upload_file',
          args: { selector: 'input[type="file"]', paths: [tmpDir] },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(dirUpload.json.ok, false);
      assert.equal(dirUpload.json.error, 'NOT_A_FILE');

      const validPdf = path.join(tmpDir, 'RT-assinado.pdf');
      fs.writeFileSync(validPdf, '%PDF-1.4\n', 'utf8');
      const okUpload = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_upload_file',
          args: { selector: 'input[type="file"]', paths: [validPdf] },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(okUpload.status, 200);
      assert.equal(okUpload.json.ok, true);
      assert.equal(okUpload.json.summary, 'Handled chrome_upload_file');

      extWs.close();
    } finally {
      await daemon.stop();
      if (prevEnv === undefined) {
        delete process.env.AGY_BRIDGE_CONFIG_DIR;
      } else {
        process.env.AGY_BRIDGE_CONFIG_DIR = prevEnv;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('accepts only the listed extension IDs, and never sends the token over the network', async () => {
    const tmpDir = createTempConfigDir();
    const prevEnv = process.env.AGY_BRIDGE_CONFIG_DIR;
    process.env.AGY_BRIDGE_CONFIG_DIR = tmpDir;

    const pinnedId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const config = loadOrCreateConfig();
    config.port = 0;
    config.autoLaunchChrome = false;
    config.allowedExtensionId = ['d'.repeat(32), pinnedId];
    // Old option, from a config written before 0.8: it no longer has any effect.
    (config as unknown as Record<string, unknown>).autoPair = true;
    const daemon = createBridgeDaemon(config, {
      auditFilePath: path.join(tmpDir, 'audit.jsonl'),
    });
    const port = await daemon.start();

    try {
      // Another extension ID is refused at the upgrade (403).
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { Origin: 'chrome-extension://cccccccccccccccccccccccccccccccc' },
        });
        ws.on('open', () => {
          ws.close();
          reject(new Error('Expected foreign extension origin to be refused'));
        });
        ws.on('unexpected-response', (_req, res) => {
          assert.equal(res.statusCode, 403);
          resolve();
        });
        ws.on('error', () => {});
      });

      // Asking for the token gets a challenge, like any other hello.
      const received: Array<Record<string, unknown>> = [];
      const origin = { headers: { Origin: `chrome-extension://${pinnedId}` } };
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin);
        ws.on('open', () => ws.send(hello({ pairing: true })));
        lerMensagens(ws, (msg) => {
          received.push(msg);
          ws.close();
        });
        ws.on('close', () => resolve());
        ws.on('error', reject);
      });
      assert.deepEqual(received.map((m) => m.type), ['auth:challenge']);
      assert.ok(!JSON.stringify(received).includes(config.token));

      // Who has the token connects.
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin);
        autenticar(ws, config.token, { extensionId: pinnedId });
        lerMensagens(ws, (msg) => {
          if (msg.type !== 'auth:ok') return;
          ws.close();
          resolve();
        });
        ws.on('error', reject);
      });
    } finally {
      await daemon.stop();
      if (prevEnv === undefined) {
        delete process.env.AGY_BRIDGE_CONFIG_DIR;
      } else {
        process.env.AGY_BRIDGE_CONFIG_DIR = prevEnv;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-launches Chrome when disconnected and completes RPC once extension connects', async () => {
    const tmpDir = createTempConfigDir();
    const prevEnv = process.env.AGY_BRIDGE_CONFIG_DIR;
    process.env.AGY_BRIDGE_CONFIG_DIR = tmpDir;

    const config = loadOrCreateConfig();
    config.port = 0;
    config.autoLaunchChrome = true;
    const auditFile = path.join(tmpDir, 'audit.jsonl');

    let launchedCount = 0;
    let simulatedExtWs: WebSocket | null = null;
    let boundPort = 0;

    const daemon = createBridgeDaemon(config, {
      auditFilePath: auditFile,
      autoLaunchWaitMs: 5000,
      chromeLauncher: () => {
        launchedCount += 1;
        setTimeout(() => {
          const validOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
          const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws`, {
            headers: { Origin: validOrigin },
          });
          simulatedExtWs = ws;
          autenticar(ws, config.token);
          ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString('utf8')) as {
              type: string;
              requestId?: string;
            };
            if (msg.type === 'rpc:request' && msg.requestId) {
              ws.send(
                JSON.stringify({
                  type: 'rpc:response',
                  requestId: msg.requestId,
                  result: { ok: true, summary: 'Auto-launched and connected!' },
                })
              );
            }
          });
        }, 60);
        return { launched: true, executable: 'mock-chrome.exe' };
      },
    });

    boundPort = await daemon.start();

    try {
      const rpcRes = await httpPost(
        boundPort,
        '/rpc/tool',
        { tool: 'chrome_group_status', args: {} },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(launchedCount, 1);
      assert.equal(rpcRes.status, 200);
      assert.equal(rpcRes.json.ok, true);
      assert.equal(rpcRes.json.summary, 'Auto-launched and connected!');
    } finally {
      (simulatedExtWs as WebSocket | null)?.close();
      await daemon.stop();
      if (prevEnv === undefined) {
        delete process.env.AGY_BRIDGE_CONFIG_DIR;
      } else {
        process.env.AGY_BRIDGE_CONFIG_DIR = prevEnv;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('MCP stdio server', () => {
  it('initializes over stdio and advertises all 18 chrome_* tools', async () => {
    const tmpDir = createTempConfigDir();
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const cliEntry = path.resolve(currentDir, '../src/cli.js');

    const child = spawn(process.execPath, [cliEntry, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGY_BRIDGE_CONFIG_DIR: tmpDir },
      windowsHide: true,
    });

    const responses: Array<Record<string, unknown>> = [];
    let stdoutBuffer = '';

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('MCP server timed out'));
      }, 10000);

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuffer += chunk.toString('utf8');
        let idx = stdoutBuffer.indexOf('\n');
        while (idx >= 0) {
          const line = stdoutBuffer.slice(0, idx).trim();
          stdoutBuffer = stdoutBuffer.slice(idx + 1);
          if (line) {
            const msg = JSON.parse(line) as Record<string, unknown>;
            responses.push(msg);
            if (msg.id === 2) {
              clearTimeout(timer);
              resolve();
            }
          }
          idx = stdoutBuffer.indexOf('\n');
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      const initReq = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '0.1.0' },
        },
      };
      const initNotif = {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      };
      const listReq = {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      };

      child.stdin.write(`${JSON.stringify(initReq)}\n`);
      child.stdin.write(`${JSON.stringify(initNotif)}\n`);
      child.stdin.write(`${JSON.stringify(listReq)}\n`);
    });

    child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });

    const initResp = responses.find((r) => r.id === 1) as
      | { result?: { instructions?: string } }
      | undefined;
    assert.ok(initResp?.result?.instructions);
    assert.ok(initResp.result.instructions.includes('page_state'));
    assert.ok(initResp.result.instructions.includes('choose_option'));

    const listResp = responses.find((r) => r.id === 2) as
      | { result?: { tools?: Array<{ name: string }> } }
      | undefined;
    assert.ok(listResp?.result?.tools);
    assert.equal(listResp.result.tools.length, 18);
    assert.ok(listResp.result.tools.some((t) => t.name === 'chrome_open_tab'));
    assert.ok(listResp.result.tools.some((t) => t.name === 'chrome_dom_query'));
    assert.ok(listResp.result.tools.some((t) => t.name === 'chrome_dom_action'));
    assert.ok(listResp.result.tools.some((t) => t.name === 'chrome_upload_file'));
    assert.ok(listResp.result.tools.some((t) => t.name === 'chrome_screenshot'));
    assert.ok(listResp.result.tools.some((t) => t.name === 'chrome_click'));
  });
});

describe('Levitate v0.6.0 daemon features (savePath & batch upload validation)', () => {
  it('saves chrome_screenshot to disk, omits image when returnImage is unset, retains image when returnImage=true, and validates upload items', async () => {
    const tmpDir = createTempConfigDir();
    const prevEnv = process.env.AGY_BRIDGE_CONFIG_DIR;
    process.env.AGY_BRIDGE_CONFIG_DIR = tmpDir;

    const config = loadOrCreateConfig();
    config.port = 0;
    config.autoLaunchChrome = false;
    const daemon = createBridgeDaemon(config, {
      auditFilePath: path.join(tmpDir, 'audit.jsonl'),
    });
    const port = await daemon.start();

    const validOrigin = 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Origin: validOrigin },
    });

    const sampleBytes = Buffer.from('levitate-v06-jpeg-payload');
    const sampleB64 = sampleBytes.toString('base64');

    try {
      await new Promise<void>((resolve, reject) => {
        extWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as {
            type: string;
            requestId?: string;
            tool?: string;
          };
          if (msg.type === 'auth:ok') {
            resolve();
            return;
          }
          if (msg.type === 'rpc:request' && msg.requestId) {
            if (msg.tool === 'chrome_dom_query') {
              extWs.send(
                JSON.stringify({
                  type: 'rpc:response',
                  requestId: msg.requestId,
                  result: {
                    ok: true,
                    summary: 'DOM query ok',
                    data: 'mode=page_state returned=3',
                    telemetry: { domMs: 14, scannedNodes: 420, shadowRoots: 0 },
                  },
                })
              );
              return;
            }
            if (msg.tool === 'chrome_screenshot') {
              extWs.send(
                JSON.stringify({
                  type: 'rpc:response',
                  requestId: msg.requestId,
                  result: {
                    ok: true,
                    summary: 'Captured JPEG screenshot.',
                    data: { tabId: 42 },
                    image: { base64: sampleB64, mimeType: 'image/jpeg' },
                  },
                })
              );
              return;
            }
            extWs.send(
              JSON.stringify({
                type: 'rpc:response',
                requestId: msg.requestId,
                result: { ok: true, summary: `Handled ${msg.tool}` },
              })
            );
          }
        });
        autenticar(extWs, config.token, { extensionId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', extensionVersion: BRIDGE_VERSION });
        extWs.on('error', reject);
      });

      const shotPath1 = path.join(tmpDir, 'prints', '01_tela.jpg');
      const resSaveOnly = await httpPost(
        port,
        '/rpc/tool',
        { tool: 'chrome_screenshot', args: { tabId: 42, savePath: shotPath1 } },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(resSaveOnly.status, 200);
      assert.equal(resSaveOnly.json.ok, true);
      assert.equal(resSaveOnly.json.image, undefined);
      assert.equal(
        (resSaveOnly.json.data as Record<string, unknown>).savedPath,
        path.resolve(shotPath1)
      );
      assert.equal(
        (resSaveOnly.json.data as Record<string, unknown>).bytes,
        sampleBytes.length
      );
      assert.deepEqual(fs.readFileSync(shotPath1), sampleBytes);

      const shotPath2 = path.join(tmpDir, 'prints', '02_with_img.png');
      const resSaveAndReturn = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_screenshot',
          args: { tabId: 42, format: 'png', savePath: shotPath2, returnImage: true },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(resSaveAndReturn.status, 200);
      assert.equal(resSaveAndReturn.json.ok, true);
      assert.ok(resSaveAndReturn.json.image);
      assert.deepEqual(fs.readFileSync(shotPath2), sampleBytes);

      const badExtShot = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_screenshot',
          args: { savePath: path.join(tmpDir, 'bad.txt') },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(badExtShot.json.ok, false);
      assert.equal(badExtShot.json.error, 'SCREENSHOT_PATH_BLOCKED');

      const uploadA = path.join(tmpDir, 'docA.pdf');
      const uploadB = path.join(tmpDir, 'docB.pdf');
      fs.writeFileSync(uploadA, '%PDF-1.4 A');
      fs.writeFileSync(uploadB, '%PDF-1.4 B');

      const batchOk = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_upload_file',
          args: {
            items: [
              { textMatch: 'Doc A', paths: [uploadA] },
              { selector: 'main input[type="file"]', index: 1, paths: [uploadB] },
            ],
          },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(batchOk.json.ok, true);

      const batchBad = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_upload_file',
          args: {
            items: [
              { textMatch: 'Doc A', paths: [uploadA] },
              { textMatch: 'Missing', paths: [path.join(tmpDir, 'missing.pdf')] },
            ],
          },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(batchBad.json.ok, false);
      assert.equal(batchBad.json.error, 'FILE_NOT_FOUND');

      const batchSensitive = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_upload_file',
          args: {
            items: [{ textMatch: 'Key', paths: ['C:\\Users\\test\\.ssh\\id_rsa'] }],
          },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(batchSensitive.json.ok, false);
      assert.equal(batchSensitive.json.error, 'UPLOAD_PATH_BLOCKED');

      // Validate chrome_open_tab / chrome_navigate fast flags (waitUntil + returnStateAfter + afterStateSelector)
      const fastOpenRes = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_open_tab',
          args: {
            url: 'https://www.mercadolivre.com.br',
            waitUntil: 'domcontentloaded',
            returnStateAfter: 'page_summary',
            afterStateSelector: 'main',
          },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(fastOpenRes.status, 200);
      assert.equal(fastOpenRes.json.ok, true);

      const fastNavRes = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_navigate',
          args: {
            tabId: 42,
            url: 'https://lista.example.com/produto',
            waitUntil: 'domcontentloaded',
            returnStateAfter: 'lists',
            afterStateSelector: 'main',
          },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(fastNavRes.status, 200);
      assert.equal(fastNavRes.json.ok, true);

      const telemetryQueryRes = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_dom_query',
          args: { mode: 'page_state' },
          caller: 'claude',
          sessionId: 'sess-claude-1',
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(telemetryQueryRes.status, 200);
      assert.equal(telemetryQueryRes.json.ok, true);
      // Rich telemetry must NOT be leaked into the LLM-facing RPC response (0 extra tokens)
      assert.equal(telemetryQueryRes.json.telemetry, undefined);

      const auditLines = fs
        .readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const lastAudit = auditLines.find((r) => r.tool === 'chrome_dom_query');
      assert.ok(lastAudit);
      assert.equal(lastAudit.caller, 'claude');
      assert.equal(lastAudit.sessionId, 'sess-claude-1');
      assert.equal(typeof lastAudit.responseBytes, 'number');
      assert.ok((lastAudit.responseBytes as number) > 0);
      assert.equal(typeof lastAudit.estimatedTokens, 'number');
      assert.ok((lastAudit.estimatedTokens as number) > 0);
      assert.deepEqual(lastAudit.telemetry, { domMs: 14, scannedNodes: 420, shadowRoots: 0 });
    } finally {
      extWs.close();
      await daemon.stop();
      if (prevEnv === undefined) {
        delete process.env.AGY_BRIDGE_CONFIG_DIR;
      } else {
        process.env.AGY_BRIDGE_CONFIG_DIR = prevEnv;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('handoffConversationToAntigravity', () => {
  it('discovers running Antigravity hub, creates conversation via ConversationService, and falls back to clipboard when absent', async () => {
    const tmpRoot = createTempConfigDir();
    let appLaunched = false;
    let createdPayload: Record<string, unknown> | null = null;
    let receivedCsrf = '';

    const mockServer = http.createServer((req, res) => {
      receivedCsrf = String(req.headers['x-antigravity-csrf-token'] || '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
          string,
          unknown
        >;
        if (req.url?.endsWith('/ListConversations')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversations: [] }));
          return;
        }
        if (req.url?.endsWith('/CreateConversation')) {
          createdPayload = body;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: { id: 'conv-handoff-123456' } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    try {
      await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
      const addr = mockServer.address();
      assert.ok(addr && typeof addr === 'object');

      fs.writeFileSync(
        path.join(tmpRoot, `hub_${addr.port}.json`),
        JSON.stringify({
          pid: process.pid,
          httpPort: addr.port,
          csrfToken: 'test-csrf-token',
        }),
        'utf8'
      );

      const okRes = await handoffConversationToAntigravity(
        {
          title: 'Loja Exemplo Cotacao',
          enabled: true,
          conversationId: 'cli-conv-1',
          workspaceDir: 'C:\\workspace',
          activeTab: {
            tabId: 42,
            title: 'Loja Exemplo',
            url: 'https://loja.example/catalogo/item',
            active: true,
            windowId: 1,
          },
          messages: [
            { role: 'user', text: 'Faca o orcamento na Loja Exemplo' },
            { role: 'assistant', text: 'Fiquei travado na tela de estrutura.', steps: ['chrome_dom_query'] },
          ],
        },
        {
          daemonDir: tmpRoot,
          env: {},
          isPidAlive: () => true,
          launchApp: () => {
            appLaunched = true;
          },
        }
      );

      assert.equal(okRes.ok, true);
      assert.equal(okRes.method, 'language_server');
      assert.equal(okRes.antigravityConversationId, 'conv-handoff-123456');
      assert.equal(appLaunched, true);
      assert.equal(receivedCsrf, 'test-csrf-token');
      assert.ok(createdPayload);
      assert.equal((createdPayload as Record<string, unknown>).title, 'Levitate: Loja Exemplo Cotacao');
      assert.match(okRes.fallbackPrompt, /tabId=42/);
      assert.match(okRes.fallbackPrompt, /origin=https:\/\/loja\.example$/m);

      const emptyDir = createTempConfigDir();
      try {
        const missRes = await handoffConversationToAntigravity(
          {
            title: 'Offline test',
            enabled: true,
            workspaceDir: 'C:\\workspace',
            messages: [{ role: 'user', text: 'Hello' }],
          },
          {
            daemonDir: emptyDir,
            env: {},
          }
        );
        assert.equal(missRes.ok, false);
        assert.equal(missRes.method, 'clipboard');
        assert.match(missRes.fallbackPrompt, /Hello/);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('installClaudeMcpConfig', () => {
  it('registers agy-chrome-bridge in .claude.json while preserving existing keys and MCP servers', () => {
    const tmpDir = createTempConfigDir();
    try {
      const fakeClaudeJson = path.join(tmpDir, '.claude.json');
      const fakeCliPath = path.join(tmpDir, 'cli.js');
      fs.writeFileSync(
        fakeClaudeJson,
        JSON.stringify(
          {
            numStartups: 42,
            theme: 'dark',
            mcpServers: {
              outroServidor: {
                type: 'stdio',
                command: 'outro-cli.exe',
                args: ['mcp'],
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const res = installClaudeMcpConfig({
        claudeJsonPath: fakeClaudeJson,
        cliEntryPath: fakeCliPath,
      });

      assert.equal(res.updated, true);
      const saved = JSON.parse(fs.readFileSync(fakeClaudeJson, 'utf8')) as {
        numStartups: number;
        theme: string;
        mcpServers: Record<string, { type: string; command: string; args: string[]; env?: Record<string, string> }>;
      };
      assert.equal(saved.numStartups, 42);
      assert.equal(saved.theme, 'dark');
      assert.ok(saved.mcpServers.outroServidor);
      assert.deepEqual(saved.mcpServers['agy-chrome-bridge'], {
        type: 'stdio',
        // Alone, "node" would be looked for in the project folder first.
        command: process.execPath,
        args: [path.resolve(fakeCliPath), 'mcp'],
        env: { LEVITATE_CALLER: 'claude' },
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('buildTelemetryReport (v0.7.0)', () => {
  it('computes tool percentiles, diff rate, wait reasons, fast-paths, fragmented turns, and bursts', () => {
    const tmpDir = createTempConfigDir();
    try {
      const fakeAudit = path.join(tmpDir, 'audit.jsonl');
      const baseTs = Date.parse('2026-12-19T12:00:00.000Z');
      const entries = [
        {
          timestamp: new Date(baseTs).toISOString(),
          source: 'mcp',
          caller: 'mcp',
          sessionId: 'mcp-test1',
          tool: 'chrome_open_tab',
          args: { url: 'https://example.com' },
          ok: true,
          durationMs: 1200,
          summary: 'Opened tab',
          estimatedTextTokens: 320,
          estimatedImageTokens: 0,
        },
        {
          timestamp: new Date(baseTs + 3500).toISOString(),
          source: 'mcp',
          caller: 'mcp',
          sessionId: 'mcp-test1',
          tool: 'chrome_dom_action',
          args: { actions: [{ action: 'fill', ref: 'd1', value: '[REDACTED]' }] },
          ok: true,
          durationMs: 420,
          summary: 'Executed 1/1',
          estimatedTextTokens: 110,
          estimatedImageTokens: 0,
          telemetry: {
            diffMode: 'diff',
            waitedMs: 190,
            waitEarlyCount: 1,
            waitReason: 'settled',
            autoMaskFallbacks: 1,
            backendFastPath: 2,
          },
        },
        {
          timestamp: new Date(baseTs + 7000).toISOString(),
          source: 'mcp',
          caller: 'mcp',
          sessionId: 'mcp-test1',
          tool: 'chrome_read_page',
          args: {},
          ok: true,
          durationMs: 8,
          summary: 'Read text',
          estimatedTextTokens: 200,
          estimatedImageTokens: 0,
        },
        {
          timestamp: new Date(baseTs + 10000).toISOString(),
          source: 'mcp',
          caller: 'mcp',
          sessionId: 'mcp-test1',
          tool: 'chrome_dom_action',
          args: { actions: [{ action: 'choose_option', ref: 'd2', value: '[REDACTED]' }] },
          ok: false,
          durationMs: 3010,
          summary: 'Failed',
          error: 'Option "X" not found',
          estimatedTextTokens: 180,
          estimatedImageTokens: 0,
          telemetry: { diffMode: 'full', cdpMs: 380, backgroundFallback: 'person_tab' },
        },
      ];
      fs.writeFileSync(fakeAudit, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

      const iso24h = resolveSinceIso('24h', baseTs + 20_000);
      assert.ok(iso24h && iso24h < entries[0]!.timestamp);

      const rep = buildTelemetryReport({ auditFilePath: fakeAudit, caller: 'mcp' });
      assert.equal(rep.totalCalls, 4);
      assert.equal(rep.totalErrors, 1);
      assert.equal(rep.efficiency.diffCount, 1);
      assert.equal(rep.efficiency.fullCount, 1);
      assert.equal(rep.efficiency.diffRatePct, 50);
      assert.equal(rep.efficiency.waitEarlyCalls, 1);
      assert.equal(rep.efficiency.waitReasons.settled, 1);
      assert.equal(rep.efficiency.autoMaskFallbacks, 1);
      assert.equal(rep.efficiency.backendFastPathSteps, 2);
      assert.equal(rep.efficiency.cdpSlowClicks350Ms, 1);
      assert.deepEqual(rep.efficiency.backgroundFallbacks, { shown: 0, personTab: 1 });
      assert.equal(rep.efficiency.fragmentedTurns.domActionThenReadPage, 1);
      assert.equal(rep.bursts.length, 1);
      assert.equal(rep.topErrors[0]?.count, 1);

      const formatted = formatTelemetryReport(rep);
      assert.match(formatted, /Levitate Telemetry Report/);
      assert.match(formatted, /backendNodeId=2/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
