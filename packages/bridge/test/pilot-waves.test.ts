import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { autenticar } from './helpers.js';
import { loadOrCreateConfig } from '../src/config.js';
import { createBridgeDaemon } from '../src/daemon.js';
import { AuditLogger } from '../src/audit.js';
import { buildInitialPrompt } from '../src/agy-runner.js';
import { BrowserToolNames } from '@agy-chrome/shared';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-pilot-'));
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

import http from 'node:http';

describe('Pilot Waves deterministic integration tests', () => {
  it('Wave 1: forwards chrome_screenshot maxWidth/selector and chrome_dom_action x/y steps through daemon RPC', async () => {
    const tmpDir = createTempDir();
    const prevEnv = process.env.AGY_BRIDGE_CONFIG_DIR;
    process.env.AGY_BRIDGE_CONFIG_DIR = tmpDir;

    const config = loadOrCreateConfig();
    config.port = 0;
    config.autoLaunchChrome = false;
    const auditFile = path.join(tmpDir, 'audit.jsonl');
    const daemon = createBridgeDaemon(config, { auditFilePath: auditFile });
    const port = await daemon.start();
    const validOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    try {
      const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Origin: validOrigin },
      });

      const seenRequests: Array<{ tool: string; args: Record<string, unknown> }> = [];

      await new Promise<void>((resolve, reject) => {
        extWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as {
            type: string;
            requestId?: string;
            tool?: string;
            args?: Record<string, unknown>;
          };
          if (msg.type === 'auth:ok') {
            resolve();
          } else if (msg.type === 'rpc:request' && msg.requestId && msg.tool) {
            seenRequests.push({ tool: msg.tool, args: msg.args ?? {} });
            extWs.send(
              JSON.stringify({
                type: 'rpc:response',
                requestId: msg.requestId,
                result: {
                  ok: true,
                  summary: `Simulated ${msg.tool}`,
                  data: { simulated: true },
                },
              })
            );
          }
        });
        autenticar(extWs, config.token);
        extWs.on('error', reject);
      });

      const shotRes = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_screenshot',
          args: { maxWidth: 1024, selector: '#chart-card' },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(shotRes.status, 200);
      assert.equal(shotRes.json.ok, true);

      const batchRes = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_dom_action',
          args: {
            actions: [
              { action: 'click', x: 250, y: 140, coordSpace: 'normalized_1000' },
              { action: 'wait', ms: 600 },
            ],
            returnStateAfter: 'page_summary',
          },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(batchRes.status, 200);
      assert.equal(batchRes.json.ok, true);

      assert.equal(seenRequests.length, 2);
      assert.equal(seenRequests[0]?.args.maxWidth, 1024);
      assert.equal(seenRequests[0]?.args.selector, '#chart-card');
      const actions = seenRequests[1]?.args.actions as Array<Record<string, unknown>>;
      assert.equal(actions[0]?.x, 250);
      assert.equal(actions[0]?.y, 140);
      assert.equal(actions[0]?.coordSpace, 'normalized_1000');

      extWs.close();
    } finally {
      await daemon.stop();
      if (prevEnv === undefined) delete process.env.AGY_BRIDGE_CONFIG_DIR;
      else process.env.AGY_BRIDGE_CONFIG_DIR = prevEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Wave 2: AuditLogger accounts for image tokens when image is returned, 0 when omitted, and preserves diff/wait telemetry', () => {
    const tmpDir = createTempDir();
    const auditFile = path.join(tmpDir, 'audit.jsonl');
    const logger = new AuditLogger(auditFile);

    try {
      const fakeImg = Buffer.alloc(12_000, 1).toString('base64');
      logger.logToolCall({
        source: 'mcp',
        tool: 'chrome_screenshot',
        args: { maxWidth: 1280 },
        durationMs: 250,
        result: {
          ok: true,
          summary: 'Captured JPEG screenshot',
          image: { base64: fakeImg, mimeType: 'image/jpeg' },
          telemetry: { imageWidth: 1280, imageHeight: 720, imageScale: 0.67 },
        },
      });

      logger.logToolCall({
        source: 'mcp',
        tool: 'chrome_screenshot',
        args: { savePath: 'C:\\tmp\\out.jpg', returnImage: false },
        durationMs: 210,
        result: {
          ok: true,
          summary: 'Saved screenshot to disk',
          telemetry: { imageWidth: 1920, imageHeight: 1080, imageScale: 1 },
        },
      });

      logger.logToolCall({
        source: 'mcp',
        tool: 'chrome_dom_action',
        args: { actions: [{ action: 'wait', ms: 1500 }], returnStateAfter: 'page_summary' },
        durationMs: 420,
        result: {
          ok: true,
          summary: 'Executed 1/1',
          telemetry: {
            domMs: 40,
            diffMode: 'diff',
            diffSavedLines: 22,
            waitedMs: 360,
            waitEarlyCount: 1,
          },
        },
      });

      const lines = fs
        .readFileSync(auditFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(lines.length, 3);

      const shotWithImg = lines[0]!;
      assert.ok((shotWithImg.estimatedImageTokens as number) > 500);
      assert.equal(
        shotWithImg.estimatedTokens,
        (shotWithImg.estimatedTextTokens as number) + (shotWithImg.estimatedImageTokens as number)
      );

      const shotSaved = lines[1]!;
      assert.equal(shotSaved.estimatedImageTokens, 0);

      const batchRec = lines[2]!;
      const tel = batchRec.telemetry as Record<string, unknown>;
      assert.equal(tel.diffMode, 'diff');
      assert.equal(tel.diffSavedLines, 22);
      assert.equal(tel.waitedMs, 360);
      assert.equal(tel.waitEarlyCount, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Wave 3: forwards chrome_network_json through daemon RPC and includes all 18 tools in agy-runner cheatsheet', async () => {
    const prompt = buildInitialPrompt('test', os.tmpdir());
    for (const toolName of BrowserToolNames) {
      assert.ok(prompt.includes(toolName), `Expected ${toolName} in buildInitialPrompt cheatsheet`);
    }

    const tmpDir = createTempDir();
    const prevEnv = process.env.AGY_BRIDGE_CONFIG_DIR;
    process.env.AGY_BRIDGE_CONFIG_DIR = tmpDir;

    const config = loadOrCreateConfig();
    config.port = 0;
    config.autoLaunchChrome = false;
    const daemon = createBridgeDaemon(config, { auditFilePath: path.join(tmpDir, 'audit.jsonl') });
    const port = await daemon.start();
    const validOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    try {
      const extWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Origin: validOrigin },
      });

      const seen: Array<{ tool: string; args: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        extWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as {
            type: string;
            requestId?: string;
            tool?: string;
            args?: Record<string, unknown>;
          };
          if (msg.type === 'auth:ok') resolve();
          else if (msg.type === 'rpc:request' && msg.requestId && msg.tool) {
            seen.push({ tool: msg.tool, args: msg.args ?? {} });
            extWs.send(
              JSON.stringify({
                type: 'rpc:response',
                requestId: msg.requestId,
                result: { ok: true, summary: 'Read sanitized JSON', data: '{"series":[1,2,3]}' },
              })
            );
          }
        });
        autenticar(extWs, config.token);
        extWs.on('error', reject);
      });

      const netRes = await httpPost(
        port,
        '/rpc/tool',
        {
          tool: 'chrome_network_json',
          args: { action: 'read', urlContains: '/api/chart-data', jsonPath: 'data.series', maxChars: 4000 },
        },
        { Authorization: `Bearer ${config.token}` }
      );
      assert.equal(netRes.status, 200);
      assert.equal(netRes.json.ok, true);
      assert.equal(seen[0]?.tool, 'chrome_network_json');
      assert.equal(seen[0]?.args.action, 'read');
      assert.equal(seen[0]?.args.jsonPath, 'data.series');
      extWs.close();
    } finally {
      await daemon.stop();
      if (prevEnv === undefined) delete process.env.AGY_BRIDGE_CONFIG_DIR;
      else process.env.AGY_BRIDGE_CONFIG_DIR = prevEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
