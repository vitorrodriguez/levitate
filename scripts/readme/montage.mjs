/**
 * Puts the captures together. Each side is recorded with the time of each frame (`Page.startScreencast`),
 * and the picture of a given instant is drawn from the latest frame of each side at that instant, in a
 * window with the colours and the font of the panel. Nothing is sped up or cut.
 * Needs `ffmpeg` in the PATH.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { J, KEEP, ROOT, SCALE, sleep } from './common.mjs';
import { connect, lab, targets } from './scene.mjs';

const PUBLIC = path.join(ROOT, 'packages/extension');
const TOKENS = fs.readFileSync(path.join(PUBLIC, 'src/sidepanel/tokens.css'), 'utf8');
const FONT = fs.readFileSync(path.join(PUBLIC, 'public/fonts/schibsted-grotesk-latin.woff2')).toString('base64');
/** The background of GitHub, so that the picture has no edge there. */
const OUTSIDE = { light: '#ffffff', dark: '#0d1117' };
const MARGIN = 12;
const BAR = 72;
const SCORE = 66;
const CURSOR = '<svg width="22" height="28" viewBox="0 0 22 28"><path d="M2 2v21l5.5-5 3.6 8.4 4-1.7-3.6-8.3H19z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';

/** Every frame the target draws, with the time of the machine clock in seconds. */
export async function screencast(target) {
  const frames = [{ data: await target.shot({ format: 'jpeg', quality: 95 }), at: Date.now() / 1000 }];
  target.on['Page.screencastFrame'] = ({ data, metadata, sessionId }) => {
    frames.push({ data, at: metadata.timestamp });
    void target.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  };
  await target.send('Page.startScreencast', { format: 'jpeg', quality: 95, everyNthFrame: 1 });
  return { frames, stop: () => target.send('Page.stopScreencast') };
}

const latest = (frames, at) => {
  let i = 0;
  while (i + 1 < frames.length && frames[i + 1].at <= at) i += 1;
  return i;
};

/** Size of the picture, in points: a browser window with the page, the panel or both, and the score. */
function measure({ page, panel, score }) {
  const width = (page?.width ?? 0) + (panel?.width ?? 0) + (page && panel ? 1 : 0);
  const height = (page?.height ?? panel.height) + (page ? BAR : 0);
  const even = (n) => n + (n % 2);
  return { window: { width: width + 2, height: height + 2 }, width: even(width + 2 + MARGIN * 2), height: even(height + 2 + MARGIN * 2 + (score ? SCORE : 0)) };
}

function stage(theme, layout) {
  const { page, panel, score } = layout;
  const size = measure(layout);
  const box = (id, s) => `<div class="view" id="${id}" style="width:${s.width}px;height:${s.height}px"><img alt=""></div>`;
  return `<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><style>${TOKENS}
  @font-face{font-family:'Schibsted Grotesk';src:url(data:font/woff2;base64,${FONT}) format('woff2');font-weight:400 900}
  *{box-sizing:border-box}body{margin:0;width:${size.width}px;height:${size.height}px;overflow:hidden;background:${OUTSIDE[theme]};color:var(--text);font:13px 'Schibsted Grotesk',sans-serif}
  #window{position:absolute;left:${(size.width - size.window.width) / 2}px;top:${MARGIN}px;width:${size.window.width}px;height:${size.window.height}px;border:1px solid var(--line-strong);border-radius:12px;overflow:hidden;background:var(--bg)}
  .tabs{height:36px;display:flex;align-items:flex-end;gap:8px;padding:0 12px;background:var(--code-bg)}.chip{background:var(--accent);color:var(--on-fill);border-radius:4px;padding:2px 8px;font-weight:600;margin-bottom:6px}
  .tab{background:var(--card);border-radius:8px 8px 0 0;padding:7px 16px;min-width:190px}
  .bar{height:36px;background:var(--card);display:flex;align-items:center;gap:14px;padding:0 14px;color:var(--text-secondary);border-bottom:1px solid var(--line)}
  .url{flex:1;background:var(--field);border:1px solid var(--line);border-radius:8px;padding:3px 12px;color:var(--text)}
  .body{display:flex}.view{overflow:hidden;position:relative}.view img{display:block;position:absolute;left:0;top:0;width:100%}#page+#panel{border-left:1px solid var(--line-strong);box-sizing:content-box}
  #score{position:absolute;left:${MARGIN + 6}px;right:${MARGIN + 6}px;bottom:12px;height:${SCORE - 18}px;display:flex;align-items:center;gap:30px}
  .stat span{display:block;color:var(--text-secondary);font-size:13px;line-height:16px}.stat b{display:block;font-size:26px;line-height:30px;font-weight:700;color:var(--text-strong)}.stat b small{font-size:16px;font-weight:600;color:var(--text-secondary)}
  .note{margin-left:auto;text-align:right;color:var(--text-secondary);font-size:14px;line-height:19px}
  #pointer{position:absolute;display:none;z-index:2}#pointer svg{display:block;margin:-2px 0 0 -2px}#press{position:absolute;left:-14px;top:-14px;width:28px;height:28px;border-radius:50%;border:2px solid var(--text);display:none}</style>
  <div id="window">${page ? '<div class="tabs"><span class="chip">Levitate</span><span class="tab" id="title"></span></div><div class="bar"><span>←</span><span>→</span><span>↻</span><span class="url" id="url"></span></div>' : ''}
  <div class="body">${page ? box('page', page) : ''}${panel ? box('panel', panel) : ''}</div></div>
  ${score ? '<div id="score"></div>' : ''}<div id="pointer"><div id="press"></div>${CURSOR}</div>`;
}

/**
 * Draws one picture for each tick of a fixed clock between `from` and `to` (seconds). `at(time)` gives what
 * is not in the captures: `title`, `url`, `score` (HTML) and `pointer` ({ side, x, y, down }).
 */
export async function compose({ theme, layout, recorded, from, to, fps, at = () => ({}) }) {
  const folder = KEEP ? path.resolve(KEEP, `${theme}-${Date.now()}`) : fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-readme-'));
  fs.mkdirSync(folder, { recursive: true });
  const size = measure(layout);
  // A window of its own: in the one of the site, the picture would be cut at the size of the tab.
  const browser = await connect((await (await fetch(`${lab.cdp}/json/version`)).json()).webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: true, width: size.width + 40, height: size.height + 160 });
  const view = await connect((await targets()).find((t) => t.id === targetId).webSocketDebuggerUrl);
  await view.size(size);
  const run = (expression) => view.send('Runtime.evaluate', { expression, awaitPromise: true });
  await run(`(document.open(), document.write(${J(stage(theme, layout))}), document.close(), document.fonts.load('600 13px "Schibsted Grotesk"').then(() => document.fonts.ready))`);
  const list = [];
  let before = '';
  const ticks = Math.max(1, Math.round((to - from) * fps));
  for (let tick = 0; tick <= ticks; tick += 1) {
    const time = from + tick / fps;
    const shown = Object.fromEntries(Object.entries(recorded).map(([side, frames]) => [side, latest(frames, time)]));
    const extra = at(time, Object.fromEntries(Object.entries(recorded).map(([side, frames]) => [side, frames[shown[side]]])));
    const key = J([shown, extra]);
    if (key === before) {
      list.at(-1).ticks += 1;
      continue;
    }
    before = key;
    const images = Object.entries(recorded).map(([side, frames]) => [side, frames[shown[side]].data]);
    await run(`(async () => { const extra = ${J(extra)};
      for (const [id, value] of [['title', extra.title], ['url', extra.url]]) if (value !== undefined && document.getElementById(id)) document.getElementById(id).textContent = value;
      if (extra.score) document.getElementById('score').innerHTML = extra.score;
      const p = document.getElementById('pointer'); p.style.display = extra.pointer ? 'block' : 'none';
      if (extra.pointer) { const r = document.getElementById(extra.pointer.side).getBoundingClientRect(); p.style.left = r.left + extra.pointer.x + 'px'; p.style.top = r.top + extra.pointer.y + 'px'; document.getElementById('press').style.display = extra.pointer.down ? 'block' : 'none'; }
      await Promise.all(${J(images)}.map(([id, data]) => { const e = document.querySelector('#' + id + ' img'); e.src = 'data:image/jpeg;base64,' + data; return e.decode(); }));
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); })()`);
    // The first picture of a new window can still have the old size, with the scene cut and repeated.
    if (!list.length) for (let n = 0; n < 3; n += 1) await view.shot().then(() => sleep(150));
    const file = `${String(list.length).padStart(5, '0')}.png`;
    fs.writeFileSync(path.join(folder, file), Buffer.from(await view.shot(), 'base64'));
    list.push({ file, ticks: 1 });
  }
  await browser.send('Target.closeTarget', { targetId });
  view.close();
  browser.close();
  const text = list.map(({ file, ticks: n }) => `file '${file}'\nduration ${(n / fps).toFixed(4)}`).join('\n');
  // ffmpeg ignores the time of the last picture unless it is named again.
  fs.writeFileSync(path.join(folder, 'frames.txt'), `${text}\nfile '${list.at(-1).file}'\n`);
  return {
    folder,
    seconds: list.reduce((a, f) => a + f.ticks, 0) / fps,
    size: { width: size.width * SCALE, height: size.height * SCALE },
    mp4: (file) => encode(folder, file, ['-vf', `fps=${fps},format=yuv420p`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-movflags', '+faststart']),
    /** `width` and `rate` of the GIF. The palette keeps the colours flat, without dither. */
    gif: (file, { width, rate }) =>
      encode(folder, file, ['-vf', `fps=${rate},scale=${width}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`, '-loop', '0']),
    remove: () => KEEP || fs.rmSync(folder, { recursive: true, force: true }),
  };
}

function encode(folder, file, args) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const res = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', 'frames.txt', ...args, '-map_metadata', '-1', '-fflags', '+bitexact', file], {
    cwd: folder,
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(`ffmpeg: ${res.error?.message ?? res.stderr}`);
  console.log(`${path.basename(file)}: ${(fs.statSync(file).size / 1e6).toFixed(2)} MB`);
}
