/**
 * The main recording: the agent fills in a long form of six steps, attaches 18 files and stops to ask
 * before paying. Everything is in real time; the score comes from the notes of the page itself.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { FIELD_COUNT, FILE_COUNT, STEPS, idOf } from '../demo-form.mjs';
import { until } from '../lab.mjs';
import { J, OUT, ROOT, option, sleep } from './common.mjs';
import { compose, screencast } from './montage.mjs';
import { nextTurn } from './scene.mjs';
import { MARKET } from './shop.mjs';
import { refuse } from './story.mjs';

export const FORM = `http://${MARKET}/apply`;
export const HERO_SIZE = { page: { width: 573, height: 560 }, panel: { width: 360, height: 560 } };
const ASK = 'Use the vendor-application skill and fill in this form with the files in my folder.';
const VIDEOS = path.resolve(option('videos') || path.join(ROOT, '..', 'levitate-motions', 'gravacoes'));
const NOTE = 'Real time. Scripted agent: the clock measures<br>the browser, not the AI thinking.';

// ---------------------------------------------------------------- the invented files

function pdf(title) {
  const stream = `BT /F1 20 Tf 60 760 Td (${title}) Tj 0 -30 Td /F1 12 Tf (Invented document, for a recording.) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let text = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const at = text.length;
    text += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(at).padStart(10, '0');
  });
  const xref = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${o} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

/** A flat square of one colour. */
function png(red, green, blue) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const side = 64;
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 2], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: side }, () => [red, green, blue]).flat())]);
  const pixels = zlib.deflateSync(Buffer.concat(Array.from({ length: side }, () => row)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}

/** One file for each place of the form, in a temporary folder. Only the names appear on screen. */
function inventFiles(folder) {
  const step = STEPS.findIndex(([, fields]) => fields[0].file);
  return STEPS[step][1].map(({ name }, i) => {
    const image = /photo|logo/i.test(name);
    const file = path.join(folder, `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.${image ? 'png' : 'pdf'}`);
    fs.writeFileSync(file, image ? png(40 + i * 9, 110, 160 - i * 6) : pdf(name));
    return { selector: `#${idOf(step, i)}`, paths: [file] };
  });
}

// ---------------------------------------------------------------- the run

async function typeAsPerson(scene, text) {
  for (let i = 2; i < text.length + 2; i += 2) {
    await scene.js(`(() => { const f = document.getElementById('chat-input'); f.value = ${J(text.slice(0, i))}; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(55);
  }
}

/** Fills the form once, recording. The approval request is refused only after the recording ends. */
async function run(scene) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor-documents-'));
  try {
    const files = inventFiles(folder);
    await scene.inTab(`(location.href = ${J(FORM)}, true)`);
    await scene.click('#btn-new-chat');
    await sleep(900);
    await until('the form', () => scene.inTab(`Boolean(document.getElementById('next'))`));
    await scene.inTab(`(window.__clicks = 0, addEventListener('click', (e) => { if (e.isTrusted || e.target.id === 'next') __clicks += 1; }, true), true)`);
    const recording = { page: await screencast(scene.tab), panel: await screencast(scene.panel) };
    await sleep(700);
    await typeAsPerson(scene, ASK);
    await sleep(300);
    const started = await scene.js(`(() => {
      const banner = document.getElementById('approval-banner');
      window.__asked = 0;
      new MutationObserver((_, o) => { if (!banner.classList.contains('hidden')) { window.__asked = Date.now(); o.disconnect(); } }).observe(banner, { attributes: true });
      const now = Date.now();
      document.getElementById('chat-form').requestSubmit();
      return now;
    })()`);
    const turn = await nextTurn();
    const calls = [];
    const use = async (step, tool, args, mayFail) => {
      const at = Date.now();
      const res = await turn.use(tool, { tabId: scene.tabId, ...args }, mayFail);
      // A call that may fail is the payment: its time is the wait for the person, not work of the browser.
      calls.push({ step, tool, steps: args.actions?.length ?? args.items?.length ?? 0, ms: Date.now() - at, ...(mayFail ? { held: true } : {}) });
      return res;
    };
    const next = { action: 'click', selector: '#next' };
    let pay;
    for (const [i, [name, fields]] of STEPS.entries()) {
      await use(name, 'chrome_dom_query', { mode: 'page_state' });
      const last = i === STEPS.length - 1;
      if (fields[0].file) {
        await use(name, 'chrome_upload_file', { items: files });
        await use(name, 'chrome_dom_action', { actions: [next] });
        continue;
      }
      const fill = fields.map((f, n) => ({ action: f.options ? 'select' : 'fill', selector: `#${idOf(i, n)}`, value: f.value }));
      await use(name, 'chrome_dom_action', { actions: last ? fill : [...fill, next] });
      // The payment is a call of its own: the whole call waits for the person.
      if (last) pay = use(name, 'chrome_dom_action', { actions: [next] }, true);
    }
    await scene.approval();
    await sleep(2_600);
    await recording.page.stop();
    await recording.panel.stop();
    const asked = await scene.js('window.__asked');
    const { log, clicks } = await scene.inTab('({ log: window.__log, clicks: window.__clicks })');
    const shown = await scene.js('document.body.innerText');
    // Each step on its own, as it was on screen: nothing cut off and no scrolling.
    const { cut, height } = await scene.inTab(`(() => {
      const all = [...document.querySelectorAll('section')];
      const sizes = all.map((one) => {
        all.forEach((s) => (s.style.display = s === one ? 'block' : 'none'));
        return { height: document.querySelector('footer').getBoundingClientRect().bottom,
          cut: [...one.querySelectorAll('input:not([type=file]), .file span, .file em')].filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.value || e.textContent) };
      });
      return { cut: sizes.flatMap((s) => s.cut), height: Math.max(...sizes.map((s) => s.height)) };
    })()`);
    await refuse(scene, { turn, click: pay });
    const count = (kind) => log.filter((e) => e[1] === kind).length;
    if (count('field') !== FIELD_COUNT || count('file') !== FILE_COUNT) throw new Error(`the page got ${count('field')} fields and ${count('file')} files`);
    if (!asked) throw new Error('no time of the approval request');
    if (cut.length) throw new Error(`cut off on the form: ${cut.join(', ')}`);
    if (height > scene.pageSize.height) throw new Error(`the form is ${height} px tall and would need scrolling`);
    if (shown.includes(os.homedir()) || shown.includes(folder)) throw new Error('a path of this machine is on screen');
    return { recording, started, asked, log, clicks, calls };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

export async function hero(scene, theme) {
  await scene.theme(theme);
  const { recording, started, asked, log, clicks, calls } = await run(scene);
  const recorded = { page: recording.page.frames, panel: recording.panel.frames };
  const from = started / 1000 - 3.4;
  const to = asked / 1000 + 2.5;
  const stat = (label, value, of) => `<div class="stat" style="min-width:${of ? 118 : 100}px"><span>${label}</span><b>${value}${of ? `<small> / ${of}</small>` : ''}</b></div>`;
  const film = await compose({
    theme,
    layout: { ...HERO_SIZE, score: true },
    recorded,
    from,
    to,
    fps: 30,
    at: (time, frame) => {
      // The score counts up to the moment of the page picture on screen, so both always agree.
      const count = (kind) => log.filter((e) => e[1] === kind && (e[2] ?? e[0]) <= frame.page.at * 1000).length;
      const clock = Math.max(0, Math.min(time * 1000, asked) - started) / 1000;
      return {
        title: 'Vendor application',
        url: `${MARKET}/apply`,
        score: `${stat('Fields filled', count('field'), FIELD_COUNT)}${stat('Files attached', count('file'), FILE_COUNT)}${stat('Time', `${clock.toFixed(1)} s`)}<div class="note">${NOTE}</div>`,
      };
    },
  });
  film.mp4(path.join(VIDEOS, `hero-${theme}.mp4`));
  film.gif(path.join(OUT, `hero-${theme}.gif`), { width: 1100, rate: 20 });
  film.remove();
  const numbers = {
    theme,
    fields: log.filter((e) => e[1] === 'field').length,
    files: log.filter((e) => e[1] === 'file').length,
    clicks,
    seconds: (asked - started) / 1000,
    video: { seconds: film.seconds, ...film.size },
    frames: { page: recorded.page.length, panel: recorded.panel.length },
    calls,
  };
  fs.writeFileSync(path.join(VIDEOS, `hero-${theme}.json`), `${JSON.stringify(numbers, null, 2)}\n`);
  console.log(`hero ${theme}: ${numbers.fields} fields, ${numbers.files} files, ${clicks} clicks, ${numbers.seconds.toFixed(2)} s from the request to the approval`);
  console.log(calls.map((c) => `  ${c.step.padEnd(10)} ${c.tool.replace('chrome_', '').padEnd(12)} ${String(c.steps || '').padStart(2)} ${String(c.ms).padStart(5)} ms${c.held ? ' (held for approval)' : ''}`).join('\n'));
}
