/**
 * Two short clips of the real program: what Levitate draws on the page, with the person stopping it, and
 * the look chosen in the settings. The clicks of the person are real; the arrow that shows them is drawn
 * over the capture, at the same place.
 */
import path from 'node:path';
import { until } from '../lab.mjs';
import { OUT, sleep } from './common.mjs';
import { compose, screencast } from './montage.mjs';
import { rpc } from './scene.mjs';
import { SITE, SUPPLIER } from './shop.mjs';

export const PRESENCE_SIZE = { width: 720, height: 520 };

/** The pointer of the person: glides between places and presses where it really clicked. */
function hand(side, start) {
  const moves = [];
  let from = start;
  const now = () => Date.now() / 1000;
  const glide = async (target, to) => {
    for (let i = 1; i <= 12; i += 1) {
      const k = 1 - (1 - i / 12) ** 3;
      await target.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k });
      await sleep(25);
    }
  };
  return {
    /** Takes the mouse out of the way, without clicking. */
    async move(target, to) {
      const began = now();
      await glide(target, to);
      moves.push({ began, arrived: now(), released: 0, from, to });
      from = to;
    },
    /** Moves to `to` and clicks there with the mouse of the browser. */
    async click(target, to) {
      const began = now();
      await glide(target, to);
      const arrived = now();
      const mouse = { x: to.x, y: to.y, button: 'left', clickCount: 1 };
      await target.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse });
      // Short: while the button is held the focus is on it, and what is being typed is lost.
      await sleep(30);
      await target.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse });
      // Drawn a little longer than it lasted, so that it can be seen.
      moves.push({ began, arrived, released: arrived + 0.2, from, to });
      from = to;
    },
    /** Where the arrow is at a moment, or nothing before the person first touches the mouse. */
    at(time) {
      const move = moves.findLast((m) => m.began <= time);
      if (!move) return undefined;
      const k = 1 - (1 - Math.min(1, (time - move.began) / (move.arrived - move.began))) ** 3;
      const x = Math.round(move.from.x + (move.to.x - move.from.x) * k);
      const y = Math.round(move.from.y + (move.to.y - move.from.y) * k);
      return { side, x, y, down: time >= move.arrived && time <= move.released };
    },
  };
}

const middle = (expression) => `(() => { const r = (${expression}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`;

export async function presence(scene, theme) {
  const where = theme === 'dark' ? 'supplier-dark' : 'supplier';
  const url = `http://${SITE}/${where}`;
  const opened = await rpc('chrome_navigate', { tabId: scene.tabId, url }, { sessionId: `presence-${theme}` });
  if (!opened.ok) throw new Error(opened.error || opened.summary);
  await sleep(1_500);
  const recording = await screencast(scene.tab);
  const from = Date.now() / 1000;
  await sleep(600);
  const person = hand('page', { x: 430, y: 400 });
  const batch = rpc(
    'chrome_dom_action',
    { tabId: scene.tabId, actions: SUPPLIER.map(([, value], i) => ({ action: 'type', selector: `#s${i}`, value, charByChar: true })) },
    { sessionId: `presence-${theme}` }
  );
  await until('half of the form', () => scene.inTab(`Boolean(document.getElementById('s10').value)`));
  const stop = await scene.inTab(middle(`document.getElementById('__levitate_overlay_host').shadowRoot.querySelector('button')`));
  await person.click(scene.tab, stop);
  await sleep(250);
  await person.move(scene.tab, { x: stop.x - 30, y: stop.y + 62 });
  const result = await batch;
  await sleep(1_900);
  const to = Date.now() / 1000;
  await recording.stop();
  const filled = await scene.inTab(`[...document.querySelectorAll('input')].filter((i) => i.value).length`);
  if (result.ok || filled >= SUPPLIER.length) throw new Error(`Stop did not stop the batch (${filled} fields)`);
  const film = await compose({
    theme,
    layout: { page: PRESENCE_SIZE },
    recorded: { page: recording.frames },
    from,
    to,
    fps: 15,
    at: (time) => ({ title: 'New supplier · Pine & Kettle', url: `${SITE}/${where}`, pointer: person.at(time) }),
  });
  film.gif(path.join(OUT, `presence-${theme}.gif`), { width: 1000, rate: 15 });
  film.remove();
  console.log(`presence ${theme}: ${film.seconds.toFixed(1)} s, stopped after ${filled} of ${SUPPLIER.length} fields`);
}

export const PERSONALIZE_SIZE = { width: 360, height: 620 };

export async function personalize(scene, theme) {
  const other = theme === 'light' ? 'dark' : 'light';
  await scene.restart();
  await scene.panel.size(PERSONALIZE_SIZE);
  await scene.theme(theme);
  await scene.click('#btn-menu');
  await scene.js(`(document.getElementById('menu-settings').click(), true)`);
  await sleep(900);
  await scene.js('(document.activeElement.blur(), true)');
  const recording = await screencast(scene.panel);
  const from = Date.now() / 1000;
  await sleep(700);
  const person = hand('panel', { x: 300, y: 560 });
  const press = async (selector, after = 1_100) => {
    const at = await scene.js(`(document.querySelector('${selector}').scrollIntoView({ block: 'nearest' }), ${middle(`document.querySelector('${selector}')`)})`);
    await person.click(scene.panel, at);
    await sleep(after);
  };
  /** The list of a `select` is a window of the system, which no capture shows: the choice is set in it. */
  const choose = async (value) => {
    const at = await scene.js(middle(`document.getElementById('set-theme')`));
    await person.click(scene.panel, { x: at.x, y: at.y });
    await sleep(150);
    await scene.js(`(() => { const s = document.getElementById('set-theme'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); s.blur(); return true; })()`);
    await sleep(1_100);
  };
  const color = (name) => `label:has(> input[name="theme-color"][value="${name}"])`;
  const size = (name) => `label:has(> input[name="text-size"][value="${name}"])`;
  await choose(other);
  await choose(theme);
  await press(color('bottle'));
  await press(color('plum'));
  await press(color('signal'), 800);
  await press(size('large'));
  await press(size('compact'));
  await press(size('normal'), 900);
  const to = Date.now() / 1000;
  await recording.stop();
  await scene.js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true)`);
  await scene.panel.size(scene.panelSize);
  const film = await compose({
    theme,
    layout: { panel: PERSONALIZE_SIZE },
    recorded: { panel: recording.frames },
    from,
    to,
    fps: 15,
    at: (time) => ({ pointer: person.at(time) }),
  });
  film.gif(path.join(OUT, `personalize-${theme}.gif`), { width: film.size.width / 2 * 1.5, rate: 15 });
  film.remove();
  console.log(`personalize ${theme}: ${film.seconds.toFixed(1)} s`);
}
