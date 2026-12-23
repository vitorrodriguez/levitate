/** Every screen, theme and size, and short videos, to look at. Not published. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startAgent, until } from '../lab.mjs';
import { OUT, sleep } from './common.mjs';
import { lab, rpc } from './scene.mjs';
import { FIELDS, SITE } from './shop.mjs';
import { orderAndWait, refuse } from './story.mjs';

// ---------------------------------------------------------------- to look at, not published

/** Films one target with every frame Chrome draws, to judge the movement. */
async function film(target, file, work) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-film-'));
  const list = [];
  target.on['Page.screencastFrame'] = ({ data, metadata, sessionId }) => {
    const name = `${String(list.length).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(folder, name), Buffer.from(data, 'base64'));
    list.push({ name, at: metadata.timestamp });
    void target.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  };
  await target.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 });
  try {
    await work();
  } finally {
    await target.send('Page.stopScreencast');
  }
  const text = list.map(({ name, at }, i) => `file '${name}'\nduration ${Math.max(0.001, (list[i + 1]?.at ?? at + 0.5) - at).toFixed(4)}`).join('\n');
  fs.writeFileSync(path.join(folder, 'frames.txt'), `${text}\nfile '${list.at(-1).name}'\n`);
  const res = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', 'frames.txt', '-vf', 'fps=50,scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-map_metadata', '-1', path.join(OUT, file)], { cwd: folder, encoding: 'utf8' });
  fs.rmSync(folder, { recursive: true, force: true });
  if (res.status !== 0) throw new Error(`ffmpeg: ${res.error?.message ?? res.stderr}`);
  console.log(`${file}: ${list.length} frames, ${(list.at(-1).at - list[0].at).toFixed(1)} s`);
}

export async function review(scene) {
  const save = async (target, name) => fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(await target.shot(), 'base64'));
  const each = async (name) => {
    for (const theme of ['light', 'dark']) {
      await scene.theme(theme);
      await save(scene.panel, `${name}-${theme}`);
    }
  };
  const settle = () => sleep(400);
  await scene.restart();
  await scene.panel.size({ width: 360, height: 640 });
  await each('1-start');

  const values = FIELDS.map((_, i) => `Value ${i + 1}`);
  const fill = () => FIELDS.map((name, i) => ({ action: 'fill', selector: `#f${i}`, value: values[i] }));
  const supplier = async (where) => {
    const turn = await scene.send('Register this supplier from the sheet I pasted.');
    await turn.use('chrome_navigate', { tabId: scene.tabId, url: `http://${SITE}/${where}` });
    await sleep(500);
    await turn.use('chrome_dom_query', { tabId: scene.tabId, mode: 'page_state' });
    await sleep(700);
    return turn;
  };
  await scene.theme('light');
  await film(scene.panel, 'panel-working.mp4', async () => {
    const turn = await supplier('form');
    const slow = fill().flatMap((step) => [step, { action: 'wait', ms: 260, exact: true }]);
    const batch = turn.use('chrome_dom_action', { tabId: scene.tabId, actions: slow });
    await sleep(2_000);
    await batch;
    await sleep(900);
    await turn.say('Ten fields filled in. Nothing was saved yet.');
    turn.end();
    await scene.idle();
    await sleep(900);
  });
  await scene.restart();
  const turn = await supplier('form');
  const batch = turn.use('chrome_dom_action', { tabId: scene.tabId, actions: fill().flatMap((step) => [step, { action: 'wait', ms: 700, exact: true }]) });
  await sleep(3_000);
  await each('2-working');
  await batch;
  await turn.say('Ten fields filled in on **New supplier**.\n\n| Field | Value |\n| --- | --- |\n| Company name | Value 1 |\n| City | Value 7 |\n\nNothing was saved yet. Should I save it?');
  turn.end();
  await scene.idle();
  await settle();
  await each('3-done');
  await scene.js(`(document.querySelector('.steps-toggle').click(), true)`);
  await settle();
  await each('4-steps');
  await rpc('chrome_navigate', { tabId: scene.tabId, url: `http://${SITE}/cart` });
  await sleep(500);
  const waiting = await orderAndWait(scene, { words: 'Now place the order for the two bags in the cart.' });
  await settle();
  await each('5-approval');
  await refuse(scene, waiting);
  await scene.click('#btn-menu');
  await settle();
  await each('8-menu');
  await scene.click('#btn-menu');
  await scene.click('.mp-trigger');
  await settle();
  await each('8-models');
  await scene.js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true)`);
  for (const [button, name] of [['#btn-history', 'history'], ['#menu-activity', 'activity'], ['#menu-about', 'about']]) {
    await scene.click(button);
    await settle();
    await each(`8-${name}`);
  }
  await scene.js(`(document.getElementById('menu-settings').click(), true)`);
  await settle();
  await each('6-settings');
  await scene.click('#tab-security');
  await settle();
  await each('8-security');
  await scene.click('#tab-general');
  for (const hue of ['bottle', 'plum']) {
    for (const theme of ['light', 'dark']) {
      await scene.js(`(levitateApplyTheme('${theme}', '${hue}'), document.activeElement.blur(), new Promise((r) => setTimeout(() => r(true), 200)))`);
      await save(scene.panel, `6-settings-${hue}-${theme}`);
    }
  }
  await scene.js(`(levitateApplyTheme('light', 'signal', 'normal'), document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
  await scene.restart();
  const claude = await startAgent(lab, { client: 'claude-code' });
  await claude.use('chrome_dom_query', { tabId: scene.tabId, mode: 'page_state' });
  await claude.use('chrome_dom_action', { tabId: scene.tabId, actions: [{ action: 'click', textMatch: 'Add Deep Harbor to cart' }, { action: 'click', selector: '#cart' }] });
  await settle();
  await each('8-notice');
  await scene.click('#btn-history');
  await until('the agent in the list', () => scene.js(`Boolean(document.querySelector('#agent-list .session-open'))`));
  await scene.click('#agent-list .session-open');
  await settle();
  await each('8-agent');
  await claude.close();
  for (const where of ['form', 'form-dark']) {
    await rpc('chrome_navigate', { tabId: scene.tabId, url: `http://${SITE}/${where}` });
    await sleep(500);
    await film(scene.tab, `page-${where}.mp4`, async () => {
      await rpc('chrome_dom_action', { tabId: scene.tabId, actions: fill().flatMap((step) => [step, { action: 'wait', ms: 220, exact: true }]) });
      await rpc('chrome_click', { tabId: scene.tabId, selector: '#save' });
      await sleep(2_600);
      await scene.setup(`chrome.runtime.sendMessage({ type: 'ui:emergency_stop' }).then(() => true)`);
      await sleep(1_300);
    });
    const doing = rpc('chrome_dom_action', { tabId: scene.tabId, actions: fill().flatMap((step) => [step, { action: 'wait', ms: 700, exact: true }]) });
    await sleep(2_300);
    await save(scene.tab, `7-page-${where}`);
    await doing;
  }
}
