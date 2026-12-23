/**
 * The tools as `tools/list` publishes them, against what APIs in the OpenAI format accept (DeepSeek and
 * others reached through OpenCode and Codex).
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BrowserToolNames } from '@agy-chrome/shared';
import { TOKEN } from './helpers.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-schemas-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Plain JSON Schema: no references and no combinators, which some of these APIs refuse. */
const ACCEPTED = new Set([
  '$schema', 'type', 'properties', 'required', 'items', 'enum', 'description', 'default', 'additionalProperties',
  'propertyNames', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength',
  'minItems', 'maxItems', 'pattern', 'format',
]);

function walk(schema: unknown, where: string): void {
  if (typeof schema !== 'object' || schema === null) return;
  for (const [key, value] of Object.entries(schema)) {
    assert.ok(ACCEPTED.has(key), `${where}: "${key}"`);
    if (key === 'properties') {
      for (const [name, child] of Object.entries(value as object)) walk(child, `${where}.${name}`);
    } else if (key === 'items' || key === 'additionalProperties' || key === 'propertyNames') walk(value, `${where}.${key}`);
    else if (key === 'type') assert.equal(typeof value, 'string', `${where}: a list of types`);
  }
}

describe('tool schemas for other model APIs', () => {
  it('every tool is an object schema in plain JSON Schema, with a name that fits with the server prefix', async () => {
    // Its own folder: the server must not look at the installation in use, nor start its daemon.
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 1, token: TOKEN, workspaceDir: dir }));
    const client = new Client({ name: 'schema-test', version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'mcp'],
        env: { ...(process.env as Record<string, string>), AGY_BRIDGE_CONFIG_DIR: dir },
        stderr: 'ignore',
      })
    );
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [...BrowserToolNames].sort());
      assert.equal(tools.length, 18);
      for (const tool of tools) {
        assert.equal(tool.inputSchema.type, 'object', tool.name);
        walk(tool.inputSchema, tool.name);
        // The strictest limit for a function name, after the longest prefix a client puts in front.
        assert.match(`mcp__agy-chrome-bridge__${tool.name}`, /^[a-zA-Z0-9_-]{1,64}$/);
      }
    } finally {
      await client.close();
    }
  });
});
