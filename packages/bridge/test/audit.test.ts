import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AuditLogger, sanitizeArgsForAudit, sanitizeTextForAudit } from '../src/audit.js';
import { buildTelemetryReport } from '../src/telemetry-report.js';

function withTempDir(run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-audit-'));
  return Promise.resolve(run(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function readRecords(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function log(logger: AuditLogger, args: Record<string, unknown>, result: { ok: boolean; summary: string; error?: string }) {
  logger.logToolCall({ source: 'mcp', tool: 'chrome_navigate', args, durationMs: 1, result });
}

describe('S12: audit log redaction', () => {
  it('redacts sensitive keys in any spelling, type and depth', () => {
    const secret = 'segredo-de-teste';
    const keys = [
      'text', 'value', 'password', 'secret', 'token', 'authorization',
      'senha', 'pwd', 'passwd', 'apikey', 'api_key', 'apiKey', 'API-KEY', 'cookie', 'set-cookie',
      'Set-Cookie', 'bearer', 'cpf', 'cnpj', 'card', 'cvv', 'otp', 'access_token', 'refreshToken',
      'accessToken', 'clientSecret', 'idToken', 'userPassword', 'novasenha', 'card_number', 'numeroCartao', 'pin', 'sessionId',
    ];
    for (const key of keys) {
      const out = JSON.stringify(sanitizeArgsForAudit({ a: [{ [key]: secret }], [key]: secret }));
      assert.ok(!out.includes(secret), key);
      assert.ok(out.includes(`[REDACTED len=${secret.length}]`), key);
    }
    const other = JSON.stringify(sanitizeArgsForAudit({ cvv: 987, password: [secret], card: { n: secret } }));
    assert.ok(!other.includes('987') && !other.includes(secret), other);
    assert.deepEqual(sanitizeArgsForAudit({ selector: '#senha', limit: 5 }), { selector: '#senha', limit: 5 });
  });

  it('a key that writes a character does not go in clear text; Enter, Tab and arrows do', () => {
    for (const key of ['A', '7', '#', 'é']) {
      const out = JSON.stringify(sanitizeArgsForAudit({ key, actions: [{ action: 'press_key', key }] }));
      assert.ok(!out.includes(`"${key}"`), out);
    }
    for (const key of ['Enter', 'Tab', 'ArrowDown', ' ', 'F5']) {
      assert.deepEqual(sanitizeArgsForAudit({ key, actions: [{ key }] }), { key, actions: [{ key }] });
    }
  });

  it('writes URLs without query string, fragment or user:password', () => {
    const cases: Array<[string, string]> = [
      ['https://a.example/p/x?token=abc&n=1#frag', 'https://a.example/p/x'],
      ['https://ana:s3nha@a.example/p', 'https://a.example/p'],
      ['https://ana:s3@nha@a.example:8443/p?x=@y', 'https://a.example:8443/p'],
      ['https://a.example/p#access_token=abc', 'https://a.example/p'],
      ['https://a.example/busca?q=nome completo da pessoa', 'https://a.example/busca'],
      ['a.example/p?x=1', 'a.example/p'],
      ['https://a.example/p', 'https://a.example/p'],
    ];
    for (const [input, expected] of cases) {
      assert.deepEqual(sanitizeArgsForAudit({ url: input }), { url: expected });
    }
    assert.equal(
      sanitizeTextForAudit('Abriu "https://u:p@a.example/x?s=1#f" e wss://b.example/y?k=2 em 3 ms'),
      'Abriu "https://a.example/x" e wss://b.example/y em 3 ms'
    );
  });

  it('cleans summary and error with the same rules', async () => {
    await withTempDir((dir) => {
      const file = path.join(dir, 'audit.jsonl');
      const logger = new AuditLogger(file);
      log(
        logger,
        { url: 'https://a.example/x?sessao=ABC123' },
        {
          ok: false,
          summary: 'Abriu https://a.example/x?sessao=ABC123 senha=ABC123 "api_key":"ABC123" CPF 123.456.789-09',
          error: 'Falhou\nAuthorization: Basic ABC123==\nCookie: a=ABC123; b=ABC123\nBearer ABC123 cvv: 321',
        }
      );
      const [rec] = readRecords(file);
      // The time is left out of the check: its milliseconds may be 321.
      const raw = fs.readFileSync(file, 'utf8').replace(String(rec!.timestamp), '');
      for (const leaked of ['ABC123', '123.456.789-09', '321']) assert.ok(!raw.includes(leaked), `${leaked}: ${raw}`);
      assert.match(String(rec!.summary), /^Abriu https:\/\/a\.example\/x /);
    });
  });

  it('in free text, uses the same list of names and preserves what is not a secret', () => {
    for (const nome of ['senha', 'novaSenha', 'client_secret', 'accessToken', 'cartão', 'numero cartao', 'card number', 'cpf', 'session_id']) {
      for (const texto of [`${nome}: ABC123`, `x ${nome}=ABC123 y`, `{"${nome}":"ABC123"}`, `${nome} = 'ABC123'`]) {
        assert.ok(!sanitizeTextForAudit(texto).includes('ABC123'), texto);
      }
    }
    // The secret may be the value of an ordinary name.
    for (const texto of ['Falhou: senha=ABC123', 'Error: token=ABC123', 'msg: "senha=ABC123"', '{a:{senha:ABC123}}', 'a=b=pin=ABC123']) {
      assert.ok(!sanitizeTextForAudit(texto).includes('ABC123'), texto);
    }
    const comum = 'mode=page_state max_tokens=500 tokenCount: 7 pinned: true shipping=12 resenha: boa';
    assert.equal(sanitizeTextForAudit(comum), comum);
  });

  it('does not hang on long, repetitive text', () => {
    const startedAt = Date.now();
    for (const unit of ['a', 'a-', 'a ', 'é ', 'a=', 'a:"', 'eyJ', 'a.a', 'pin_', 'x://']) sanitizeTextForAudit(unit.repeat(500_000), 1000);
    assert.ok(Date.now() - startedAt < 1500, `levou ${Date.now() - startedAt} ms`);
  });
});

describe('S12: audit log rotation', () => {
  it('rotates at the limit, keeps 3 files and telemetry reads them all in order', async () => {
    await withTempDir((dir) => {
      const file = path.join(dir, 'audit.jsonl');
      const logger = new AuditLogger(file, { maxBytes: 1200 });
      for (let i = 0; i < 12; i += 1) log(logger, { n: i }, { ok: true, summary: `chamada ${i}` });

      assert.deepEqual(fs.readdirSync(dir).sort(), ['audit.jsonl', 'audit.jsonl.1', 'audit.jsonl.2']);
      const order = ['.2', '.1', ''].flatMap((s) => readRecords(`${file}${s}`));
      assert.deepEqual(order.map((r) => (r.args as { n: number }).n), [...Array(12).keys()]);
      for (const s of ['.2', '.1', '']) assert.ok(fs.statSync(`${file}${s}`).size <= 1200);
      assert.equal(buildTelemetryReport({ auditFilePath: file }).totalCalls, 12);

      for (let i = 12; i < 60; i += 1) log(logger, { n: i }, { ok: true, summary: `chamada ${i}` });
      assert.deepEqual(fs.readdirSync(dir).sort(), ['audit.jsonl', 'audit.jsonl.1', 'audit.jsonl.2']);
      assert.equal((readRecords(file).at(-1)!.args as { n: number }).n, 59);
    });
  });

  it('uses 5 MB by default', async () => {
    await withTempDir((dir) => {
      const file = path.join(dir, 'audit.jsonl');
      const logger = new AuditLogger(file);
      fs.writeFileSync(file, `${'x'.repeat(4 * 1024 * 1024)}\n`);
      log(logger, {}, { ok: true, summary: 'abaixo do limite' });
      assert.ok(!fs.existsSync(`${file}.1`));
      fs.writeFileSync(file, `${'x'.repeat(5 * 1024 * 1024)}\n`);
      log(logger, {}, { ok: true, summary: 'acima do limite' });
      assert.ok(fs.existsSync(`${file}.1`));
      assert.equal(readRecords(file).length, 1);
    });
  });

  it('two processes writing and rotating at the same time do not lose or split lines', async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, 'audit.jsonl');
      const perProcess = 400;
      // Limit above half of the total: rotates at least once and nothing gets discarded.
      const child = `
        import { AuditLogger } from ${JSON.stringify(pathToFileURL(path.resolve('dist/src/audit.js')).href)};
        const [file, id] = process.argv.slice(1);
        const logger = new AuditLogger(file, { maxBytes: 100_000 });
        while (Date.now() < Number(process.argv[3])) {}
        for (let i = 0; i < ${perProcess}; i += 1) {
          logger.logToolCall({ source: 'mcp', tool: 'chrome_wait', args: { id, i }, durationMs: 1, result: { ok: true, summary: 'ok' } });
        }`;
      const startAt = String(Date.now() + 700);
      const codes = await Promise.all(
        ['a', 'b'].map(
          (id) =>
            new Promise((resolve) => {
              spawn(process.execPath, ['--input-type=module', '-e', child, file, id, startAt], { stdio: 'inherit' }).on(
                'exit',
                resolve
              );
            })
        )
      );
      assert.deepEqual(codes, [0, 0]);
      const files = fs.readdirSync(dir).sort();
      assert.ok(files.includes('audit.jsonl.1'), 'precisa ter girado');
      assert.ok(!files.includes('audit.jsonl.lock'));
      const seen = new Set(
        files.flatMap((f) => readRecords(path.join(dir, f))).map((r) => {
          const a = r.args as { id: string; i: number };
          return `${a.id}${a.i}`;
        })
      );
      assert.equal(seen.size, perProcess * 2);
    });
  });

  it('an abandoned lock does not prevent rotation; a lock in use does not hold back writing', async () => {
    await withTempDir((dir) => {
      const file = path.join(dir, 'audit.jsonl');
      const lock = `${file}.lock`;
      const logger = new AuditLogger(file, { maxBytes: 10 });
      fs.writeFileSync(lock, '');
      log(logger, {}, { ok: true, summary: '1' });
      log(logger, {}, { ok: true, summary: '2' });
      assert.equal(readRecords(file).length, 2);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(lock, old, old);
      log(logger, {}, { ok: true, summary: '3' });
      assert.equal(readRecords(file).length, 1);
      assert.equal(readRecords(`${file}.1`).length, 2);
      assert.ok(!fs.existsSync(lock));
    });
  });

  it('a write failure does not bring down the call', async (t) => {
    await withTempDir((dir) => {
      const errors = t.mock.method(console, 'error', () => {});
      const logger = new AuditLogger(dir); // the path is a folder: writing fails
      log(logger, {}, { ok: true, summary: 'a' });
      log(logger, {}, { ok: true, summary: 'b' });
      assert.equal(errors.mock.callCount(), 1);
    });
  });

  it('creates the file for the owner only', { skip: process.platform === 'win32' }, async () => {
    await withTempDir((dir) => {
      const file = path.join(dir, 'audit.jsonl');
      fs.writeFileSync(file, '', { mode: 0o644 });
      log(new AuditLogger(file), {}, { ok: true, summary: 'a' });
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    });
  });
});
