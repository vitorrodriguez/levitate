import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const FIXTURE_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>Levitate Pilot Portal (Ant Design / SPA Fixture)</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; display: flex; min-height: 100vh; }
    aside { width: 220px; background: #001529; color: #fff; padding: 16px; }
    main { flex: 1; padding: 24px; }
    .ant-segmented { display: inline-flex; gap: 4px; background: #f0f0f0; padding: 4px; border-radius: 6px; }
    .ant-segmented-item { padding: 6px 14px; cursor: pointer; border-radius: 4px; }
    .ant-segmented-item-selected { background: #fff; font-weight: 600; }
    .ant-radio-wrapper, .ant-checkbox-wrapper { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; margin-right: 12px; }
    .ant-picker-dropdown { position: fixed; top: 240px; left: 260px; background: #fff; border: 1px solid #d9d9d9; padding: 8px; display: none; grid-template-columns: repeat(3, 64px); gap: 6px; }
    .ant-picker-dropdown.open { display: grid; }
    .ant-picker-cell-in-view { padding: 6px; text-align: center; cursor: pointer; border: 1px solid #eee; }
    #chart-card { width: 420px; height: 180px; border: 1px solid #ccc; padding: 12px; margin-top: 16px; }
    ng-select { display: inline-block; width: 280px; border: 1px solid #aaa; border-radius: 4px; padding: 4px 8px; margin-top: 12px; cursor: pointer; }
    .ng-dropdown-panel { position: fixed; top: 310px; left: 260px; background: #fff; border: 1px solid #ccc; display: none; z-index: 1000; }
    .ng-dropdown-panel.open { display: block; }
    .ng-option { padding: 6px 12px; cursor: pointer; }
    table { border-collapse: collapse; margin-top: 16px; width: 100%; }
    th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
  </style>
</head>
<body>
  <aside>
    <ul class="ant-menu ant-menu-inline" role="menu">
      <li role="menuitem">Dashboard</li>
      <li role="menuitem">Pedidos</li>
      <li role="menuitem">Relatórios</li>
      <li role="menuitem">Configurações</li>
    </ul>
  </aside>
  <main>
    <h1>Portal Piloto</h1>
    <div class="ant-segmented" role="tablist">
      <div class="ant-segmented-item ant-segmented-item-selected" role="tab" aria-selected="true" onclick="selectSeg(this)">Week</div>
      <div class="ant-segmented-item" role="tab" aria-selected="false" onclick="selectSeg(this)">Month</div>
      <div class="ant-segmented-item" role="tab" aria-selected="false" onclick="selectSeg(this)">Year</div>
    </div>

    <div style="margin-top: 16px;">
      <label class="ant-radio-wrapper">
        <span class="ant-radio"><input type="radio" name="reportMode" value="energia" /></span>
        <span>Total Mensal</span>
      </label>
      <label class="ant-checkbox-wrapper">
        <span class="ant-checkbox"><input type="checkbox" name="includeZero" /></span>
        <span>Incluir dias zerados</span>
      </label>
    </div>

    <div class="ant-picker" style="margin-top: 16px;" onclick="document.getElementById('picker-drop').classList.toggle('open')">
      <div class="ant-picker-input">
        <input id="month-input" placeholder="Selecionar mês" readonly />
      </div>
    </div>
    <div id="picker-drop" class="ant-picker-dropdown">
      <div class="ant-picker-cell ant-picker-cell-in-view" onclick="pickMonth('Jan')"><div class="ant-picker-cell-inner">Jan</div></div>
      <div class="ant-picker-cell ant-picker-cell-in-view" onclick="pickMonth('Fev')"><div class="ant-picker-cell-inner">Fev</div></div>
      <div class="ant-picker-cell ant-picker-cell-in-view" onclick="pickMonth('Mar')"><div class="ant-picker-cell-inner">Mar</div></div>
    </div>

    <div style="margin-top: 14px; display:flex; align-items:center; gap: 12px;">
      <ng-select id="product-model-select">
        <div class="ng-select-container" onclick="document.getElementById('ng-drop').classList.toggle('open')">
          <span class="ng-placeholder">Modelo do produto</span>
          <span class="ng-value-label" id="ng-val"></span>
          <div class="ng-input"><input role="combobox" type="text" /></div>
        </div>
      </ng-select>
      <input id="strict-cep" placeholder="CEP entrega" maxlength="9" />
      <button id="cart-icon-btn" aria-label="Ver carrinho" onclick="openCartModal()"><mat-icon>shopping_cart</mat-icon></button>
    </div>
    <div id="ng-drop" class="ng-dropdown-panel" role="listbox">
      <div class="ng-option" role="option" onclick="pickNg('QX100*200-M-50-ZB-900W')">QX100*200-M-50-ZB-900W</div>
      <div class="ng-option" role="option" onclick="pickNg('BYD-585W-NTYPE')">BYD-585W-NTYPE</div>
    </div>
    <div id="cart-modal" role="dialog" aria-modal="true" style="display:none; position:fixed; top:120px; left:300px; background:#fff; border:2px solid #333; padding:16px; z-index:2000;">
      <h3>Resumo do Pedido</h3>
      <p id="modal-freight">Frete calculado: R$ 0,00</p>
      <button aria-label="Fechar" class="close" onclick="document.getElementById('cart-modal').style.display='none'"><mat-icon>close</mat-icon></button>
    </div>

    <table>
      <thead>
        <tr><th>Selecionar</th><th>Total Mensal</th><th>Loja</th></tr>
      </thead>
      <tbody>
        <tr>
          <td><input type="radio" name="plantRow" value="u1" /></td>
          <td>1.420 un</td>
          <td>Loja Norte</td>
        </tr>
      </tbody>
    </table>

    <div id="chart-card">
      <h3>Gráfico de Volume</h3>
      <canvas id="gen-chart" width="380" height="100"></canvas>
      <div style="margin-top:8px;">
        <button id="fetch-chart-btn" onclick="fetch('/api/chart-data').then(r=>r.json()).then(d=>{ document.getElementById('chart-status').textContent='loaded:'+d.data.series.length; })">Carregar Gráfico</button>
        <span id="chart-status"></span>
        <a id="dl-link" href="/download-test" style="margin-left:12px;">Baixar CSV Piloto</a>
      </div>
    </div>
    <div style="height: 1200px;"></div>
    <h2 id="offscreen-heading">Resumo Anual Consolidado</h2>
    <p id="long-prose">${'Linha de texto técnico para teste de paginação. '.repeat(200)}</p>
  </main>
  <script>
    function selectSeg(el) {
      document.querySelectorAll('.ant-segmented-item').forEach(x => {
        x.classList.remove('ant-segmented-item-selected');
        x.setAttribute('aria-selected', 'false');
      });
      el.classList.add('ant-segmented-item-selected');
      el.setAttribute('aria-selected', 'true');
    }
    function pickMonth(m) {
      document.getElementById('month-input').value = m;
      document.getElementById('picker-drop').classList.remove('open');
    }
    function pickNg(val) {
      document.getElementById('ng-val').textContent = val;
      document.getElementById('ng-drop').classList.remove('open');
    }
    function openCartModal() {
      const b = document.createElement('div');
      b.className = 'alert';
      b.textContent = 'Item adicionado!';
      document.querySelector('main').prepend(b);
      document.getElementById('cart-modal').style.display = 'block';
    }
    // Strict JS mask simulation: rejects direct assignment without hyphens unless typed char-by-char
    const cepEl = document.getElementById('strict-cep');
    cepEl.addEventListener('input', (ev) => {
      if (!ev.isTrusted && !cepEl.value.includes('-') && cepEl.value.length > 5) {
        cepEl.value = '';
      } else {
        const d = cepEl.value.replace(/\\D/g, '').slice(0, 8);
        cepEl.value = d.length > 5 ? d.slice(0, 5) + '-' + d.slice(5) : d;
      }
    });
  </script>
</body>
</html>`;

export function createPilotFixtureServer() {
  return http.createServer((req, res) => {
    const url = req.url || '/';
    if (url === '/' || url.startsWith('/portal')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(FIXTURE_HTML);
      return;
    }
    if (url.startsWith('/spa-spinner')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>SPA Spinner</title></head><body>
        <div id="root"><div class="spinner" aria-busy="true">Carregando...</div></div>
        <script>
          setTimeout(() => {
            document.getElementById('root').innerHTML = '<main><h2>SPA Carregada</h2><button id="ok-btn">Continuar</button></main>';
          }, 550);
        </script>
      </body></html>`);
      return;
    }
    if (url.startsWith('/download-test')) {
      const payload = 'loja,total\nNorte,1420\n';
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="relatorio-piloto.csv"',
      });
      res.end(payload);
      return;
    }
    if (url.startsWith('/api/chart-data')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          data: {
            series: [120, 145, 160, 190],
            labels: ['Jan', 'Fev', 'Mar', 'Abr'],
          },
          access_token: ['synthetic', 'pilot', 'secret', 'token'].join('-'),
        })
      );
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
}

async function runFixtureCheck() {
  const srv = createPilotFixtureServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const resp = await fetch(`${baseUrl}/portal`);
    const html = await resp.text();
    assert.equal(resp.status, 200);
    assert.ok(html.includes('ant-radio-wrapper'));
    assert.ok(html.includes('ant-segmented-item'));
    assert.ok(html.includes('ant-picker-dropdown'));
    assert.ok(html.includes('id="chart-card"'));

    const spaResp = await fetch(`${baseUrl}/spa-spinner`);
    assert.equal(spaResp.status, 200);
    assert.ok((await spaResp.text()).includes('aria-busy="true"'));

    const dlResp = await fetch(`${baseUrl}/download-test`);
    assert.equal(dlResp.status, 200);
    assert.ok((dlResp.headers.get('content-disposition') || '').includes('relatorio-piloto.csv'));

    const apiResp = await fetch(`${baseUrl}/api/chart-data`);
    assert.equal(apiResp.status, 200);
    const apiJson = await apiResp.json();
    assert.deepEqual(apiJson.data.series, [120, 145, 160, 190]);
    assert.ok(html.includes('Resumo Anual Consolidado'));

    console.log(`[pilot-e2e] Fixture check OK (${baseUrl}, portal + spa-spinner + download-test + api/chart-data).`);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

async function runLivePilot() {
  const requireLive = process.argv.includes('--require-live');
  const configDir = process.env.AGY_BRIDGE_CONFIG_DIR?.trim();
  if (!configDir && !process.argv.includes('--use-real-chrome')) {
    console.log(
      '[pilot-e2e] No lab: run `npm run test:pilot`. To use the real Chrome, pass --use-real-chrome.'
    );
    await runFixtureCheck();
    return;
  }
  const bridgeDir = configDir ? path.resolve(configDir) : path.join(os.homedir(), '.agy-chrome-bridge');
  const cfgPath = path.join(bridgeDir, 'config.json');
  if (!fs.existsSync(cfgPath)) {
    if (requireLive) throw new Error('[pilot-e2e] Daemon config not found.');
    console.log('[pilot-e2e] Daemon config not found; falling back to --fixture-check.');
    await runFixtureCheck();
    return;
  }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const health = await fetch(`http://${cfg.host || '127.0.0.1'}:${cfg.port || 27841}/health`)
    .then((r) => r.json())
    .catch(() => null);
  if (!health || !health.extensionConnected) {
    if (requireLive) throw new Error('[pilot-e2e] Chrome extension not connected to daemon.');
    console.log('[pilot-e2e] Chrome extension not connected to daemon; running --fixture-check only.');
    await runFixtureCheck();
    return;
  }

  const srv = createPilotFixtureServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const sessionId = `pilot-${Date.now()}`;
  const rpc = async (tool, args) => {
    const r = await fetch(`http://${cfg.host || '127.0.0.1'}:${cfg.port || 27841}/rpc/tool`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify({ tool, args, caller: 'pilot-e2e', sessionId }),
    });
    return r.json();
  };

  // The daemon keeps the telemetry only in audit.jsonl; the public response does not carry it.
  const lastTelemetry = (tool) => {
    const records = fs
      .readFileSync(path.join(bridgeDir, 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.sessionId === sessionId && r.tool === tool);
    return records.at(-1)?.telemetry;
  };

  const runCase = async (name, fn) => {
    const t0 = Date.now();
    await fn();
    console.log(`[pilot-e2e] PASS (${Date.now() - t0}ms): ${name}`);
  };

  let tabId;
  let downloadedPath;
  try {
    await runCase('1. page_state on Ant Design, no false OPEN OPTIONS', async () => {
      const open = await rpc('chrome_open_tab', { url: `${baseUrl}/portal`, returnStateAfter: 'page_summary' });
      assert.equal(open.ok, true, open.error);
      tabId = open.data.tabId;
      const state = open.data.afterState || '';
      assert.ok(state.includes('Total Mensal'), 'Expected radio label Total Mensal in page_state');
      assert.ok(state.includes('Incluir dias zerados'), 'Expected checkbox label in page_state');
      assert.ok(state.includes('Loja Norte') || state.includes('1.420 un'), 'Expected table row radio label in page_state');
      assert.ok(state.includes('Week') && state.includes('Month') && state.includes('Year'), 'Expected segmented tabs in page_state');
      assert.ok(state.includes('selected'), 'Expected selected state on active segmented tab');
      assert.ok(!state.includes('[OPEN OPTIONS'), 'Sidebar role=menu must not trigger [OPEN OPTIONS]');
    });

    await runCase('2. click(textMatch) prefers the radio over the <th> and reports checked=true', async () => {
      const res = await rpc('chrome_dom_action', {
        tabId,
        actions: [{ action: 'click', textMatch: 'Total Mensal' }],
      });
      assert.equal(res.ok, true, res.error);
      const val = String(res.data?.steps?.[0]?.value || '');
      assert.ok(val.includes('checked=true') && !val.includes('<th>'), `Unexpected click feedback: ${val}`);
    });

    await runCase('3. segmented tab and Ant Picker with choose_option', async () => {
      const res = await rpc('chrome_dom_action', {
        tabId,
        actions: [
          { action: 'click', textMatch: 'Month' },
          { action: 'choose_option', selector: '#month-input', value: 'Fev' },
          { action: 'get_value', selector: '#month-input' },
        ],
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.data?.steps?.[2]?.value, 'Fev');
    });

    await runCase('4. resized screenshot (maxWidth<=1280) and crop by selector (#chart-card)', async () => {
      const crop = await rpc('chrome_screenshot', { tabId, selector: '#chart-card' });
      assert.equal(crop.ok, true, crop.error);
      assert.ok(crop.image?.base64, 'Expected base64 image on crop');
      assert.ok(crop.data.imageWidth <= 460 && crop.data.imageHeight <= 240, `Unexpected crop dims: ${crop.data.imageWidth}x${crop.data.imageHeight}`);

      const full = await rpc('chrome_screenshot', { tabId });
      assert.equal(full.ok, true, full.error);
      assert.ok(full.data.imageWidth <= 1280 && full.data.imageScale <= 1, `Unexpected full dims: ${full.data.imageWidth}`);
    });

    await runCase('5. x/y click in a chrome_dom_action batch, with diff', async () => {
      const res = await rpc('chrome_dom_action', {
        tabId,
        actions: [
          { action: 'click', x: 500, y: 120, coordSpace: 'normalized_1000' },
          { action: 'wait', ms: 400 },
        ],
        returnStateAfter: 'page_summary',
      });
      assert.equal(res.ok, true, res.error);
      assert.ok(String(res.data?.afterState || '').includes('mode=page_state_diff'), 'Expected page_state_diff');
    });

    await runCase('6. short chrome_read_page (5000 by default, with a hint when cut)', async () => {
      const res = await rpc('chrome_read_page', { tabId });
      assert.equal(res.ok, true, res.error);
      assert.ok(res.summary.includes('truncated=true'), `Expected truncated=true in: ${res.summary}`);
      assert.ok(res.summary.includes('Tip: narrow with selector/filterText'), `Expected tip in: ${res.summary}`);
    });

    await runCase('7. scroll_into_view(textMatch) on a heading that is not interactive', async () => {
      const res = await rpc('chrome_dom_action', {
        tabId,
        actions: [{ action: 'scroll_into_view', textMatch: 'Resumo Anual Consolidado' }],
      });
      assert.equal(res.ok, true, res.error);
    });

    await runCase('8. opt-in chrome_network_json hides a made-up token', async () => {
      const started = await rpc('chrome_network_json', { tabId, action: 'start' });
      assert.equal(started.ok, true, started.error);

      const triggered = await rpc('chrome_dom_action', {
        tabId,
        actions: [
          { action: 'click', selector: '#fetch-chart-btn' },
          { action: 'wait', textMatch: 'loaded:4', timeoutMs: 4000 },
        ],
      });
      assert.equal(triggered.ok, true, triggered.error);

      const listed = await rpc('chrome_network_json', { tabId, action: 'list', urlContains: '/api/chart-data' });
      assert.equal(listed.ok, true, listed.error);
      assert.ok(String(listed.data || '').includes('/api/chart-data'), 'Expected /api/chart-data in list');

      const read = await rpc('chrome_network_json', { tabId, action: 'read', urlContains: '/api/chart-data' });
      assert.equal(read.ok, true, read.error);
      const body = String(read.data || '');
      assert.ok(body.includes('[120,145,160,190]'), 'Expected chart series in read');
      assert.ok(body.includes('[REDACTED]'), 'Expected [REDACTED] for access_token');
      assert.ok(!body.includes(['synthetic', 'pilot', 'secret', 'token'].join('-')), 'Secret token leaked!');

      const stopped = await rpc('chrome_network_json', { tabId, action: 'stop' });
      assert.equal(stopped.ok, true, stopped.error);
    });

    await runCase('9. download detected by Chrome (chrome_wait download=true)', async () => {
      const res = await rpc('chrome_dom_action', {
        tabId,
        actions: [
          { action: 'click', selector: '#dl-link', realClick: true },
          { action: 'wait', download: true, timeoutMs: 8000 },
        ],
      });
      assert.equal(res.ok, true, res.error);
      const dl = res.data?.steps?.[1]?.value;
      assert.ok(dl && String(dl.filename || '').includes('relatorio-piloto'), `Unexpected download step: ${JSON.stringify(dl)}`);
      assert.equal(dl.state, 'complete');
      if (dl.path) downloadedPath = dl.path;
    });

    await runCase('10. ng-select with a loose match (space or hyphen), fill on a masked field, diff_and_text', async () => {
      const findCart = await rpc('chrome_dom_query', {
        tabId,
        mode: 'find',
        containsText: 'shopping_cart',
      });
      assert.equal(findCart.ok, true, findCart.error);
      const findPayload = String(findCart.data || '');
      assert.ok(findPayload.includes('Ver carrinho'), `Expected icon match in find: ${findPayload}`);
      const refMatch = /\|\s*(d\d+)\s*\|\s*button\s*\|\s*Ver carrinho/.exec(findPayload);
      assert.ok(refMatch, `Expected stable d* ref in find output: ${findPayload}`);
      const cartRef = refMatch[1];

      const batch = await rpc('chrome_dom_action', {
        tabId,
        returnStateAfter: 'diff_and_text',
        afterStateSelector: '#cart-modal',
        actions: [
          {
            action: 'choose_option',
            selector: 'ng-select#product-model-select',
            value: 'QX100*200-M-50-ZB 900W',
          },
          { action: 'fill', selector: '#strict-cep', value: '12345000', pressTab: true },
          { action: 'click', ref: cartRef },
          { action: 'wait', ms: 600 },
        ],
      });
      assert.equal(batch.ok, true, batch.error);
      const batchTelemetry = lastTelemetry('chrome_dom_action');
      assert.equal(batchTelemetry?.autoMaskFallbacks, 1, 'Expected autoMaskFallback on strict CEP input');
      assert.ok(String(batch.data?.afterText || '').includes('Frete calculado'), 'Expected inline modal text');
      assert.equal(batchTelemetry?.diffMode, 'diff', 'Expected semantic diff even after prepending banner!');

      // Close modal using English "Close" alias against Portuguese aria-label="Fechar"
      const closeRes = await rpc('chrome_dom_action', {
        tabId,
        actions: [{ action: 'click', textMatch: 'Close' }],
      });
      assert.equal(closeRes.ok, true, closeRes.error);
    });

    await runCase('11. accessibility tree (mode=ax_tree, ax* refs) and marks on the screenshot (annotate=true)', async () => {
      const ax = await rpc('chrome_dom_query', {
        tabId,
        mode: 'ax_tree',
        containsText: 'Year',
      });
      assert.equal(ax.ok, true, ax.error);
      const axText = String(ax.data || '');
      const axMatch = /\|\s*(ax\d+)\s*\|\s*tab\s*\|\s*Year/.exec(axText);
      assert.ok(axMatch, `Expected ax* ref for Year tab: ${axText}`);
      const clickAx = await rpc('chrome_dom_action', {
        tabId,
        actions: [{ action: 'click', ref: axMatch[1] }],
      });
      assert.equal(clickAx.ok, true, clickAx.error);
      assert.equal(lastTelemetry('chrome_dom_action')?.backendFastPath, 1);

      const som = await rpc('chrome_screenshot', { tabId, annotate: true, maxWidth: 960 });
      assert.equal(som.ok, true, som.error);
      assert.ok((lastTelemetry('chrome_screenshot')?.annotatedRefs ?? 0) > 3, 'Expected Set-of-Marks annotatedRefs');
      assert.ok(String(som.data?.somLegend || '').includes('[SET-OF-MARKS REFS'), 'Expected somLegend');
    });

    await runCase('12. chrome_navigate returns page_summary by default, after the page settles', async () => {
      const nav = await rpc('chrome_navigate', { tabId, url: `${baseUrl}/spa-spinner` });
      assert.equal(nav.ok, true, nav.error);
      const state = String(nav.data?.afterState || '');
      assert.ok(state.includes('SPA Carregada') && state.includes('Continuar'), `SPA did not settle: ${state}`);
    });

    await runCase('13. real numbers in audit.jsonl (image and diff)', async () => {
      const auditPath = path.join(bridgeDir, 'audit.jsonl');
      const lines = fs
        .readFileSync(auditPath, 'utf8')
        .trim()
        .split('\n')
        .slice(-50)
        .map((l) => JSON.parse(l))
        .filter((r) => r.sessionId === sessionId);
      const shotRec = lines.find((r) => r.tool === 'chrome_screenshot');
      assert.ok(shotRec && shotRec.estimatedImageTokens > 0, 'Expected estimatedImageTokens > 0');
      assert.equal(shotRec.estimatedTokens, shotRec.estimatedTextTokens + shotRec.estimatedImageTokens);
      const diffRec = lines.find((r) => r.tool === 'chrome_dom_action' && r.telemetry?.diffMode === 'diff');
      assert.ok(diffRec, 'Expected diffMode=diff in audit telemetry');
    });

    console.log('[pilot-e2e] ALL 13 LIVE PILOT SCENARIOS PASSED!');
  } finally {
    if (downloadedPath && fs.existsSync(downloadedPath)) {
      fs.rmSync(downloadedPath, { force: true });
    }
    if (tabId) await rpc('chrome_close_tab', { tabId }).catch(() => {});
    await new Promise((r) => srv.close(r));
  }
}

if (process.argv.includes('--fixture-check')) {
  runFixtureCheck().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  runLivePilot().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
