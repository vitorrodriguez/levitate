import fs from 'node:fs';
import { listAuditFiles, type AuditRecord } from './audit.js';
import { getAuditLogPath } from './config.js';

export interface TelemetryFilterOptions {
  auditFilePath?: string;
  since?: string;
  caller?: string;
  maxBursts?: number;
}

export interface ToolMetricRow {
  tool: string;
  count: number;
  errors: number;
  errorRatePct: number;
  sumMs: number;
  p50Ms: number;
  p90Ms: number;
  maxMs: number;
  textTokens: number;
  imageTokens: number;
}

export interface BurstSummaryRow {
  startedAt: string;
  caller: string;
  sessionId?: string;
  calls: number;
  errors: number;
  wallSec: number;
  toolSec: number;
  thinkSec: number;
  thinkP50Sec: number;
  toolSharePct: number;
  textTokens: number;
  imageTokens: number;
  topTools: string;
}

export interface TelemetryReport {
  auditFilePath: string;
  sinceIso?: string;
  callerFilter?: string;
  totalCalls: number;
  totalErrors: number;
  errorRatePct: number;
  totalDurationMs: number;
  totalTextTokens: number;
  totalImageTokens: number;
  byCaller: Record<string, number>;
  tools: ToolMetricRow[];
  bursts: BurstSummaryRow[];
  efficiency: {
    diffCount: number;
    fullCount: number;
    diffRatePct: number;
    waitedCalls: number;
    waitedMsSum: number;
    waitEarlyCalls: number;
    waitReasons: Record<string, number>;
    cdpSlowClicks350Ms: number;
    backendFastPathSteps: number;
    autoMaskFallbacks: number;
    annotatedScreenshots: number;
    /** Times the page did not work in the background: tab shown, or blocked by the person's tab. */
    backgroundFallbacks: { shown: number; personTab: number };
    fragmentedTurns: {
      isolatedType: number;
      isolatedWait: number;
      domActionThenReadPage: number;
      domActionThenDomQuery: number;
      openTabThenDomQuery: number;
    };
  };
  topErrors: Array<{ count: number; tool: string; error: string }>;
}

export function resolveSinceIso(rawSince: string | undefined, nowMs = Date.now()): string | undefined {
  if (!rawSince || !rawSince.trim()) return undefined;
  const s = rawSince.trim();
  const rel = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d|day|days)$/i.exec(s);
  if (rel) {
    const num = Number(rel[1]);
    const unit = (rel[2] || 'h').toLowerCase();
    const mult = unit.startsWith('m')
      ? 60_000
      : unit.startsWith('h')
        ? 3_600_000
        : 86_400_000;
    return new Date(nowMs - Math.round(num * mult)).toISOString();
  }
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }
  return s;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return sorted[idx] ?? 0;
}

export function buildTelemetryReport(options: TelemetryFilterOptions = {}): TelemetryReport {
  const filePath = options.auditFilePath ?? getAuditLogPath();
  const sinceIso = resolveSinceIso(options.since);
  const callerFilter = options.caller?.trim() || undefined;
  const maxBursts = options.maxBursts ?? 15;

  const rows: AuditRecord[] = [];
  for (const auditFile of listAuditFiles(filePath)) {
    const raw = fs.readFileSync(auditFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as AuditRecord;
        if (sinceIso && (rec.timestamp || '') < sinceIso) continue;
        const effectiveCaller = rec.caller || rec.source;
        if (callerFilter && effectiveCaller !== callerFilter && rec.source !== callerFilter) {
          continue;
        }
        rows.push(rec);
      } catch {
        // Ignore malformed line
      }
    }
  }

  const byCaller: Record<string, number> = {};
  const byTool = new Map<string, AuditRecord[]>();
  let totalErrors = 0;
  let totalDurationMs = 0;
  let totalTextTokens = 0;
  let totalImageTokens = 0;

  let diffCount = 0;
  let fullCount = 0;
  let waitedCalls = 0;
  let waitedMsSum = 0;
  let waitEarlyCalls = 0;
  const waitReasons: Record<string, number> = {};
  let cdpSlowClicks350Ms = 0;
  let backendFastPathSteps = 0;
  let autoMaskFallbacks = 0;
  let annotatedScreenshots = 0;
  const backgroundFallbacks = { shown: 0, personTab: 0 };
  let isolatedType = 0;
  let isolatedWait = 0;

  const errCounts = new Map<string, { count: number; tool: string; error: string }>();

  for (const r of rows) {
    const cKey = r.caller || r.source || 'unknown';
    byCaller[cKey] = (byCaller[cKey] ?? 0) + 1;

    const list = byTool.get(r.tool) ?? [];
    list.push(r);
    byTool.set(r.tool, list);

    if (!r.ok) {
      totalErrors += 1;
      // The envelope carries a random id per call; without this, identical errors do not group together.
      const errMsg = (r.error || r.summary || 'unknown error')
        .replace(/(<\/?untrusted_web_content) id="[^"]*"/g, '$1')
        .slice(0, 110);
      const eKey = `${r.tool}|${errMsg}`;
      const prev = errCounts.get(eKey);
      if (prev) prev.count += 1;
      else errCounts.set(eKey, { count: 1, tool: r.tool, error: errMsg });
    }

    totalDurationMs += r.durationMs || 0;
    const txtTok = r.estimatedTextTokens ?? r.estimatedTokens ?? 0;
    const imgTok = r.estimatedImageTokens ?? 0;
    totalTextTokens += txtTok;
    totalImageTokens += imgTok;

    if (r.tool === 'chrome_type') isolatedType += 1;
    if (r.tool === 'chrome_wait') isolatedWait += 1;

    const tel = r.telemetry;
    if (tel) {
      if (tel.diffMode === 'diff') diffCount += 1;
      else if (tel.diffMode === 'full') fullCount += 1;
      if (typeof tel.waitedMs === 'number' && tel.waitedMs > 0) {
        waitedCalls += 1;
        waitedMsSum += tel.waitedMs;
      }
      if (typeof tel.waitEarlyCount === 'number' && tel.waitEarlyCount > 0) {
        waitEarlyCalls += 1;
      }
      if (tel.waitReason) {
        waitReasons[tel.waitReason] = (waitReasons[tel.waitReason] ?? 0) + 1;
      }
      if (
        (r.tool === 'chrome_click' || r.tool === 'chrome_dom_action') &&
        typeof tel.cdpMs === 'number' &&
        tel.cdpMs >= 350
      ) {
        cdpSlowClicks350Ms += 1;
      }
      if (typeof tel.backendFastPath === 'number') {
        backendFastPathSteps += tel.backendFastPath;
      }
      if (typeof tel.autoMaskFallbacks === 'number') {
        autoMaskFallbacks += tel.autoMaskFallbacks;
      }
      if (typeof tel.annotatedRefs === 'number' && tel.annotatedRefs > 0) {
        annotatedScreenshots += 1;
      }
      if (tel.backgroundFallback === 'shown') backgroundFallbacks.shown += 1;
      if (tel.backgroundFallback === 'person_tab') backgroundFallbacks.personTab += 1;
    }
  }

  const tools: ToolMetricRow[] = [];
  for (const [tool, items] of byTool.entries()) {
    const durs = items.map((x) => x.durationMs || 0).sort((a, b) => a - b);
    const errs = items.filter((x) => !x.ok).length;
    const sumMs = durs.reduce((acc, v) => acc + v, 0);
    const textTokens = items.reduce(
      (acc, x) => acc + (x.estimatedTextTokens ?? x.estimatedTokens ?? 0),
      0
    );
    const imageTokens = items.reduce((acc, x) => acc + (x.estimatedImageTokens ?? 0), 0);
    tools.push({
      tool,
      count: items.length,
      errors: errs,
      errorRatePct: Number(((100 * errs) / Math.max(1, items.length)).toFixed(1)),
      sumMs,
      p50Ms: percentile(durs, 0.5),
      p90Ms: percentile(durs, 0.9),
      maxMs: durs[durs.length - 1] ?? 0,
      textTokens,
      imageTokens,
    });
  }
  tools.sort((a, b) => b.sumMs - a.sumMs);

  // Fragmented turn transitions within same session (< 90s gap)
  let domActionThenReadPage = 0;
  let domActionThenDomQuery = 0;
  let openTabThenDomQuery = 0;
  const bySession = new Map<string, AuditRecord[]>();
  for (const r of rows) {
    const sid = r.sessionId || `${r.source}-${r.caller || 'default'}`;
    const arr = bySession.get(sid) ?? [];
    arr.push(r);
    bySession.set(sid, arr);
  }
  for (const srows of bySession.values()) {
    for (let i = 0; i + 1 < srows.length; i += 1) {
      const a = srows[i]!;
      const b = srows[i + 1]!;
      const gapMs = Date.parse(b.timestamp) - Date.parse(a.timestamp);
      if (Number.isNaN(gapMs) || gapMs > 90_000) continue;
      if (a.tool === 'chrome_dom_action' && b.tool === 'chrome_read_page') {
        domActionThenReadPage += 1;
      } else if (a.tool === 'chrome_dom_action' && b.tool === 'chrome_dom_query') {
        domActionThenDomQuery += 1;
      } else if (a.tool === 'chrome_open_tab' && b.tool === 'chrome_dom_query') {
        openTabThenDomQuery += 1;
      }
    }
  }

  // Group into activity bursts (gap > 180s or different sessionId)
  const rawBursts: AuditRecord[][] = [];
  let currentBurst: AuditRecord[] = [];
  for (const r of rows) {
    if (currentBurst.length === 0) {
      currentBurst = [r];
      continue;
    }
    const prev = currentBurst[currentBurst.length - 1]!;
    const gapSec = (Date.parse(r.timestamp) - Date.parse(prev.timestamp)) / 1000;
    if (gapSec > 180 || (r.sessionId || '') !== (prev.sessionId || '')) {
      rawBursts.push(currentBurst);
      currentBurst = [r];
    } else {
      currentBurst.push(r);
    }
  }
  if (currentBurst.length > 0) rawBursts.push(currentBurst);

  const bursts: BurstSummaryRow[] = rawBursts.slice(-maxBursts).map((b) => {
    const first = b[0]!;
    const last = b[b.length - 1]!;
    const t0 = Date.parse(first.timestamp);
    const t1 = Date.parse(last.timestamp);
    const wallSec = Math.max(0.01, (t1 - t0) / 1000 + (last.durationMs || 0) / 1000);
    const toolSec = b.reduce((acc, x) => acc + (x.durationMs || 0), 0) / 1000;
    const thinkSec = Math.max(0, wallSec - toolSec);
    const thinkGaps: number[] = [];
    for (let i = 0; i + 1 < b.length; i += 1) {
      const prev = b[i]!;
      const next = b[i + 1]!;
      const delta =
        (Date.parse(next.timestamp) - Date.parse(prev.timestamp)) / 1000 -
        (prev.durationMs || 0) / 1000;
      thinkGaps.push(Math.max(0, delta));
    }
    thinkGaps.sort((a, c) => a - c);

    const toolCounts = new Map<string, number>();
    for (const x of b) {
      toolCounts.set(x.tool, (toolCounts.get(x.tool) ?? 0) + 1);
    }
    const topTools = [...toolCounts.entries()]
      .sort((a, c) => c[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => `${k.replace(/^chrome_/, '')}:${v}`)
      .join(', ');

    return {
      startedAt: first.timestamp.slice(0, 19),
      caller: first.caller || first.source,
      sessionId: first.sessionId,
      calls: b.length,
      errors: b.filter((x) => !x.ok).length,
      wallSec: Number(wallSec.toFixed(1)),
      toolSec: Number(toolSec.toFixed(1)),
      thinkSec: Number(thinkSec.toFixed(1)),
      thinkP50Sec: Number(percentile(thinkGaps, 0.5).toFixed(1)),
      toolSharePct: Number(((100 * toolSec) / wallSec).toFixed(1)),
      textTokens: b.reduce(
        (acc, x) => acc + (x.estimatedTextTokens ?? x.estimatedTokens ?? 0),
        0
      ),
      imageTokens: b.reduce((acc, x) => acc + (x.estimatedImageTokens ?? 0), 0),
      topTools,
    };
  });

  const topErrors = [...errCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const diffTotal = diffCount + fullCount;

  return {
    auditFilePath: filePath,
    sinceIso,
    callerFilter,
    totalCalls: rows.length,
    totalErrors,
    errorRatePct: Number(((100 * totalErrors) / Math.max(1, rows.length)).toFixed(1)),
    totalDurationMs,
    totalTextTokens,
    totalImageTokens,
    byCaller,
    tools,
    bursts,
    efficiency: {
      diffCount,
      fullCount,
      diffRatePct: diffTotal > 0 ? Number(((100 * diffCount) / diffTotal).toFixed(1)) : 0,
      waitedCalls,
      waitedMsSum,
      waitEarlyCalls,
      waitReasons,
      cdpSlowClicks350Ms,
      backendFastPathSteps,
      autoMaskFallbacks,
      annotatedScreenshots,
      backgroundFallbacks,
      fragmentedTurns: {
        isolatedType,
        isolatedWait,
        domActionThenReadPage,
        domActionThenDomQuery,
        openTabThenDomQuery,
      },
    },
    topErrors,
  };
}

export function formatTelemetryReport(report: TelemetryReport): string {
  const lines: string[] = [];
  lines.push(
    `=== Levitate Telemetry Report (calls=${report.totalCalls}, errors=${report.totalErrors} [${report.errorRatePct}%]) ===`
  );
  if (report.sinceIso || report.callerFilter) {
    lines.push(
      `Filters: ${report.sinceIso ? `since=${report.sinceIso}` : 'all-time'}${report.callerFilter ? ` caller=${report.callerFilter}` : ''}`
    );
  }
  lines.push(
    `Totals: toolTime=${(report.totalDurationMs / 1000).toFixed(1)}s | textTokens=${report.totalTextTokens} | imageTokens=${report.totalImageTokens} | byCaller=${JSON.stringify(report.byCaller)}`
  );

  if (report.tools.length > 0) {
    lines.push('');
    lines.push(
      `${'Tool'.padEnd(22)} ${'N'.padStart(5)} ${'Err%'.padStart(6)} ${'SumMs'.padStart(9)} ${'P50ms'.padStart(7)} ${'P90ms'.padStart(7)} ${'TokTxt'.padStart(8)} ${'TokImg'.padStart(7)}`
    );
    for (const t of report.tools) {
      lines.push(
        `${t.tool.padEnd(22)} ${String(t.count).padStart(5)} ${`${t.errorRatePct.toFixed(1)}%`.padStart(6)} ${String(t.sumMs).padStart(9)} ${String(t.p50Ms).padStart(7)} ${String(t.p90Ms).padStart(7)} ${String(t.textTokens).padStart(8)} ${String(t.imageTokens).padStart(7)}`
      );
    }
  }

  const eff = report.efficiency;
  lines.push('');
  lines.push(
    `Efficiency: diff=${eff.diffCount}/${eff.diffCount + eff.fullCount} (${eff.diffRatePct}%) | smartWait=${eff.waitEarlyCalls}/${eff.waitedCalls} early (waited=${(eff.waitedMsSum / 1000).toFixed(1)}s, reasons=${JSON.stringify(eff.waitReasons)})`
  );
  lines.push(
    `FastPaths: cdp>=350ms=${eff.cdpSlowClicks350Ms} | backendNodeId=${eff.backendFastPathSteps} | autoMaskFallbacks=${eff.autoMaskFallbacks} | SoM_shots=${eff.annotatedScreenshots} | bgFallback=shown:${eff.backgroundFallbacks.shown},personTab:${eff.backgroundFallbacks.personTab}`
  );
  const frag = eff.fragmentedTurns;
  lines.push(
    `TurnFragmentation: isolatedType=${frag.isolatedType} | isolatedWait=${frag.isolatedWait} | action->read_page=${frag.domActionThenReadPage} | action->dom_query=${frag.domActionThenDomQuery} | open_tab->dom_query=${frag.openTabThenDomQuery}`
  );

  if (report.bursts.length > 0) {
    lines.push('');
    lines.push(
      `${'StartedAt(UTC)'.padEnd(20)} ${'Caller'.padEnd(10)} ${'Calls'.padStart(5)} ${'Err'.padStart(3)} ${'WallS'.padStart(7)} ${'ToolS'.padStart(7)} ${'ThinkP50'.padStart(8)} ${'Tool%'.padStart(6)} ${'TokTxt'.padStart(7)}  TopTools`
    );
    for (const b of report.bursts) {
      lines.push(
        `${b.startedAt.padEnd(20)} ${b.caller.padEnd(10)} ${String(b.calls).padStart(5)} ${String(b.errors).padStart(3)} ${b.wallSec.toFixed(1).padStart(7)} ${b.toolSec.toFixed(1).padStart(7)} ${`${b.thinkP50Sec.toFixed(1)}s`.padStart(8)} ${`${b.toolSharePct.toFixed(1)}%`.padStart(6)} ${String(b.textTokens).padStart(7)}  ${b.topTools}`
      );
    }
  }

  if (report.topErrors.length > 0) {
    lines.push('');
    lines.push('Top Errors:');
    for (const e of report.topErrors) {
      lines.push(`  [${String(e.count).padStart(3)}x] ${e.tool}: ${e.error}`);
    }
  }

  return lines.join('\n');
}
