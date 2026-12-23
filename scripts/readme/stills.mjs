/** The still pictures of the panel. */
import fs from 'node:fs';
import path from 'node:path';
import { startAgent, until } from '../lab.mjs';
import { OUT, sleep } from './common.mjs';
import { PANEL, lab } from './scene.mjs';
import { orderAndWait, refuse, story } from './story.mjs';

// ---------------------------------------------------------------- the still pictures

async function still(scene, name, height, themes = ['light', 'dark']) {
  await scene.panel.size({ width: 380, height });
  if (await scene.js(`!document.getElementById('agent-view').classList.contains('hidden')`)) await scene.js('(document.activeElement.blur(), true)');
  for (const theme of themes) {
    await scene.theme(theme);
    const file = path.join(OUT, themes.length > 1 ? `${name}-${theme}.png` : `${name}.png`);
    fs.writeFileSync(file, Buffer.from(await scene.panel.shot(), 'base64'));
    console.log(`${path.basename(file)}: ${(fs.statSync(file).size / 1e3).toFixed(0)} KB`);
  }
  await scene.panel.size(PANEL);
}

export async function stills(scene) {
  await scene.restart();
  await still(scene, 'ready', 480);
  await story(scene);
  const waiting = await orderAndWait(scene);
  // The buttons of a new request stay off for a moment, so that a click meant for something else does not count.
  await sleep(1_500);
  await still(scene, 'approval', 560);
  await refuse(scene, waiting);

  await scene.restart();
  const claude = await startAgent(lab, { client: 'claude-code' });
  const go = async (tool, args) => {
    const res = await claude.use(tool, { tabId: scene.tabId, ...args });
    if (!res.ok) throw new Error(res.text);
  };
  await go('chrome_dom_query', { mode: 'page_state' });
  await go('chrome_dom_query', { mode: 'find', containsText: 'dark roast' });
  await go('chrome_dom_action', { actions: [{ action: 'click', textMatch: 'Add Deep Harbor to cart' }] });
  await go('chrome_click', { selector: '#cart' });
  await go('chrome_read_page', {});
  await scene.click('#btn-history');
  await until('the agent in the list', () => scene.js(`Boolean(document.querySelector('#agent-list .session-open'))`));
  await scene.click('#agent-list .session-open');
  await until('its screen', () => scene.js(`!document.getElementById('agent-view').classList.contains('hidden')`));
  const busy = go('chrome_dom_action', { actions: [{ action: 'wait', ms: 6_000, exact: true }] });
  await sleep(600);
  await still(scene, 'other-agent', 480);
  await busy;
  await claude.close();
}

/** The one picture in Portuguese, for README.pt-BR.md. */
export async function portuguese(scene) {
  await scene.restart();
  const ask = 'Ache a torra escura mais barata e ponha dois pacotes no carrinho.';
  const turn = await scene.send(ask);
  await turn.use('chrome_dom_query', { tabId: scene.tabId, mode: 'page_state' });
  const add = { action: 'click', textMatch: 'Add Night Owl to cart' };
  await turn.use('chrome_dom_action', { tabId: scene.tabId, actions: [add, add] });
  await turn.use('chrome_click', { tabId: scene.tabId, selector: '#cart' });
  await turn.say('A torra escura mais barata é a **Night Owl**, a US$ 11,00. Os dois pacotes estão no carrinho: **US$ 22,00**, com frete grátis. Não fiz o pedido.');
  turn.end();
  await scene.idle();
  const waiting = await orderAndWait(scene, { words: 'Ótimo. Agora faça o pedido.' });
  await sleep(1_500);
  await still(scene, 'approval.pt-BR', 560, ['light']);
  await refuse(scene, waiting);
}
