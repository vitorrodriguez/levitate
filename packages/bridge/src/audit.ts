import fs from 'node:fs';
import path from 'node:path';
import { isSecretName, isTypedCharacter, type BrowserToolName, type ToolResult, type ToolTelemetry } from '@agy-chrome/shared';

export interface AuditRecord {
  timestamp: string;
  source: 'mcp' | 'sidepanel';
  caller?: string;
  sessionId?: string;
  safetyMode?: string;
  tool: BrowserToolName;
  args: Record<string, unknown>;
  ok: boolean;
  durationMs: number;
  summary: string;
  error?: string;
  responseBytes?: number;
  estimatedTokens?: number;
  estimatedTextTokens?: number;
  estimatedImageTokens?: number;
  telemetry?: ToolTelemetry;
}

const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
/** Total files kept: `audit.jsonl`, `audit.jsonl.1` and `audit.jsonl.2` (the oldest). */
const AUDIT_MAX_FILES = 3;
const ROTATION_LOCK_STALE_MS = 10_000;

/**
 * Audit log only: what the agent types. The secret names come from the single list in the shared package.
 */
const TYPED_TEXT_KEYS = new Set(['text', 'value']);

// The `{0,n}` limits keep the time linear even with hostile text coming from the page.
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s"<>`]+/gi;
const HEADER_SECRET = /\b(authorization|set-cookie|cookie)(["']?\s*[:=]\s*)[^\r\n]+/gi;
const BEARER_SECRET = /\bbearer\s+[^\s"',;]+/gi;
const JWT_SECRET = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
/** `nome: valor` or `nome=valor`, with up to two words in the name ("numero cartao: 4111"). */
const NAMED_VALUE =
  /((?:[\p{L}\w-]{1,40} )?[\p{L}\w-]{1,40})(["']?\s{0,5}[:=]\s{0,5})("[^"]*"|'[^']*'|[^\s"',;&)}\]]+)/gu;
const FORMATTED_ID =
  /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b|\b\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}\b/g;

/** Strips query string, fragment and `usuario:senha@` from a URL (absolute or not). */
function stripUrl(url: string): string {
  return url.replace(/[?#].*$/s, '').replace(/^([a-z][a-z0-9+.-]*:)?\/\/[^/\\]*@/i, '$1//');
}

function redactNamedValues(text: string): string {
  const re = new RegExp(NAMED_VALUE);
  let out = '';
  let copied = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const [match, name = '', separator = ''] = m;
    const valueStart = m.index + name.length + separator.length;
    if (isSecretName(name) || isSecretName(name.split(' ').pop()!)) {
      out += `${text.slice(copied, valueStart)}[REDACTED]`;
      copied = m.index + match.length;
    } else {
      // The value of an ordinary name is also examined: "Falhou: senha=...".
      re.lastIndex = valueStart;
    }
  }
  return out + text.slice(copied);
}

/** Cleans free text (summary, error, argument) before it goes to disk. */
export function sanitizeTextForAudit(text: string, maxChars = 300): string {
  const clean = text
    .slice(0, maxChars * 8)
    .replace(URL_IN_TEXT, stripUrl)
    .replace(HEADER_SECRET, '$1$2[REDACTED]')
    .replace(BEARER_SECRET, 'Bearer [REDACTED]')
    .replace(JWT_SECRET, '[REDACTED]');
  const redacted = redactNamedValues(clean).replace(FORMATTED_ID, '[REDACTED]');
  return redacted.length > maxChars || text.length > maxChars * 8
    ? `${redacted.slice(0, maxChars)}... [truncated len=${text.length}]`
    : redacted;
}

function sanitizeValue(key: string | undefined, value: unknown, depth = 0): unknown {
  if (depth > 6) {
    return '[truncated depth]';
  }
  if (key && value !== null && value !== undefined) {
    if (TYPED_TEXT_KEYS.has(key.toLowerCase()) || isSecretName(key)) {
      return typeof value === 'string' ? `[REDACTED len=${value.length}]` : '[REDACTED]';
    }
  }
  // A key that writes a character: in sequence, they spell out the password.
  if (key === 'key' && typeof value === 'string' && value !== ' ' && isTypedCharacter(value)) {
    return '[REDACTED len=1]';
  }
  if (typeof value === 'string') {
    return sanitizeTextForAudit(key && /url/i.test(key) ? stripUrl(value.trim()) : value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(undefined, item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const nested: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      nested[k] = sanitizeValue(k, v, depth + 1);
    }
    return nested;
  }
  return value;
}

export function sanitizeArgsForAudit(
  args: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    out[key] = sanitizeValue(key, value, 0);
  }
  return out;
}

/** Existing audit log files, oldest to newest. */
export function listAuditFiles(filePath: string): string[] {
  const files: string[] = [];
  for (let i = AUDIT_MAX_FILES - 1; i >= 1; i -= 1) files.push(`${filePath}.${i}`);
  files.push(filePath);
  return files.filter((f) => fs.existsSync(f));
}

export class AuditLogger {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private permissionsChecked = false;
  private failureReported = false;

  constructor(filePath: string, options: { maxBytes?: number } = {}) {
    this.filePath = filePath;
    this.maxBytes = options.maxBytes ?? AUDIT_MAX_BYTES;
  }

  private isOverLimit(incomingBytes: number): boolean {
    try {
      const { size } = fs.statSync(this.filePath);
      return size > 0 && size + incomingBytes > this.maxBytes;
    } catch {
      return false;
    }
  }

  /**
   * Swaps files by renaming, which neither copies nor loses lines: whoever already opened the current file
   * finishes writing to it, now named `.1`. The lock only prevents two processes from rotating at the same
   * time; one that cannot get it keeps writing to the current file, without waiting.
   */
  private rotateIfNeeded(incomingBytes: number): void {
    if (!this.isOverLimit(incomingBytes)) return;
    const lockPath = `${this.filePath}.lock`;
    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs > ROTATION_LOCK_STALE_MS) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // No old lock
    }

    try {
      fs.closeSync(fs.openSync(lockPath, 'wx', 0o600));
    } catch {
      return;
    }
    try {
      // Another process may have rotated it between the first measure and the lock.
      if (!this.isOverLimit(incomingBytes)) return;
      for (let i = AUDIT_MAX_FILES - 1; i >= 1; i -= 1) {
        const from = i === 1 ? this.filePath : `${this.filePath}.${i - 1}`;
        if (fs.existsSync(from)) fs.renameSync(from, `${this.filePath}.${i}`);
      }
    } catch {
      // File held by another program: stays on the current one and tries again on the next line.
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  }

  /** An audit log failure is reported once on the console and never brings down the tool in use. */
  private appendLine(line: string): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
      fs.appendFileSync(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      if (!this.permissionsChecked) {
        this.permissionsChecked = true;
        // On Windows, access comes from the user's folder; `chmod` there only affects read-only.
        if (process.platform !== 'win32') fs.chmodSync(this.filePath, 0o600);
      }
    } catch (err) {
      if (!this.failureReported) {
        this.failureReported = true;
        console.error('[levitate] Could not write the audit log:', (err as Error).message);
      }
    }
  }

  logToolCall(params: {
    source: 'mcp' | 'sidepanel';
    caller?: string;
    sessionId?: string;
    safetyMode?: string;
    tool: BrowserToolName;
    args: Record<string, unknown>;
    result: ToolResult;
    durationMs: number;
  }): void {
    let textBytes = Buffer.byteLength(params.result.summary || '', 'utf8');
    if (params.result.data !== undefined) {
      const serialized =
        typeof params.result.data === 'string'
          ? params.result.data
          : JSON.stringify(params.result.data);
      textBytes += Buffer.byteLength(serialized, 'utf8');
    }

    const estimatedTextTokens = Math.ceil(textBytes / 4);
    let imageBytes = 0;
    let estimatedImageTokens = 0;
    const rawB64 = params.result.image?.base64;
    if (typeof rawB64 === 'string' && rawB64.length > 0) {
      const cleanB64 =
        rawB64.includes(',') && rawB64.trimStart().startsWith('data:')
          ? rawB64.split(',', 2)[1] || ''
          : rawB64;
      imageBytes = Buffer.byteLength(cleanB64, 'base64');
      const w = params.result.telemetry?.imageWidth;
      const h = params.result.telemetry?.imageHeight;
      estimatedImageTokens =
        typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0
          ? Math.max(85, Math.ceil((w * h) / 750))
          : Math.max(256, Math.ceil(imageBytes / 180));
    }

    const mergedTelemetry: ToolTelemetry | undefined =
      params.result.telemetry || imageBytes > 0
        ? {
            ...(params.result.telemetry ?? {}),
            ...(imageBytes > 0 ? { imageBytes, estimatedImageTokens } : {}),
          }
        : undefined;

    const record: AuditRecord = {
      timestamp: new Date().toISOString(),
      source: params.source,
      ...(params.caller ? { caller: params.caller } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.safetyMode ? { safetyMode: params.safetyMode } : {}),
      tool: params.tool,
      args: sanitizeArgsForAudit(params.args),
      ok: params.result.ok,
      durationMs: params.durationMs,
      summary: sanitizeTextForAudit(params.result.summary || '', 1000),
      ...(params.result.error ? { error: sanitizeTextForAudit(params.result.error, 1000) } : {}),
      responseBytes: textBytes,
      estimatedTokens: estimatedTextTokens + estimatedImageTokens,
      estimatedTextTokens,
      estimatedImageTokens,
      ...(mergedTelemetry ? { telemetry: mergedTelemetry } : {}),
    };

    this.appendLine(`${JSON.stringify(record)}\n`);
  }
}
