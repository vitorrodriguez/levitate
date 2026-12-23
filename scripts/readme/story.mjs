/** The short story of the coffee shop, the same in every picture. */
import { until } from '../lab.mjs';
import { sleep } from './common.mjs';
import { targets } from './scene.mjs';
import { SITE } from './shop.mjs';

export const ASK = 'Find the cheapest dark roast here and put two bags in my cart.';
export const ORDER = 'Great. Now place the order.';

/** The same short story in every picture: compare, fill the cart, and stop to ask before paying. */
export async function story(scene, { typing = false } = {}) {
  if (typing) await scene.type(ASK);
  const turn = await scene.send(ASK);
  await sleep(700);
  await turn.use('chrome_dom_query', { tabId: scene.tabId, mode: 'page_state' });
  await sleep(500);
  const add = { action: 'click', textMatch: 'Add Night Owl to cart' };
  await turn.use('chrome_dom_action', {
    tabId: scene.tabId,
    actions: [add, { action: 'wait', ms: 700, exact: true }, add, { action: 'wait', ms: 700, exact: true }],
  });
  await turn.use('chrome_click', { tabId: scene.tabId, selector: '#cart' });
  await until('the cart', async () => (await targets()).some((t) => t.url === `http://${SITE}/cart`));
  await sleep(400);
  await turn.say('**Night Owl** is the cheapest dark roast.\n\n| Dark roast | Price |\n| --- | --- |\n| Night Owl | $11.00 |\n| Deep Harbor | $14.25 |\n\nTwo bags are in your cart: **$22.00**, free shipping. I have not ordered anything.');
  turn.end();
  await scene.idle();
}

export async function orderAndWait(scene, { typing = false, words = ORDER } = {}) {
  if (typing) await scene.type(words);
  const turn = await scene.send(words);
  await sleep(500);
  const click = turn.use('chrome_click', { tabId: scene.tabId, selector: '#order' }, true);
  await scene.approval();
  return { turn, click };
}

/** Answers no, so that every picture starts from the same place. */
export async function refuse(scene, { turn, click }) {
  await scene.click('#approval-banner .btn-danger');
  await click;
  await turn.say('Nothing was ordered.');
  turn.end();
  await scene.idle();
}
