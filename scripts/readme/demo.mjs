/** The animation of the approval request: the short story in the shop, recorded as it happens. */
import path from 'node:path';
import { OUT, sleep } from './common.mjs';
import { compose, screencast } from './montage.mjs';
import { PAGE, PANEL } from './scene.mjs';
import { SITE } from './shop.mjs';
import { orderAndWait, refuse, story } from './story.mjs';

const TITLES = { '/': 'Coffee · Pine & Kettle', '/cart': 'Your cart · Pine & Kettle' };

export async function demo(scene, theme) {
  await scene.restart();
  await scene.theme(theme);
  const places = [{ at: 0, path: '/' }];
  await scene.tab.send('Page.enable');
  scene.tab.on['Page.frameNavigated'] = ({ frame }) => {
    if (!frame.parentId) places.push({ at: Date.now() / 1000, path: new URL(frame.url).pathname });
  };
  const recording = { page: await screencast(scene.tab), panel: await screencast(scene.panel) };
  const from = Date.now() / 1000;
  await sleep(500);
  await story(scene, { typing: true });
  await sleep(2_200);
  const waiting = await orderAndWait(scene, { typing: true });
  await sleep(3_500);
  const to = Date.now() / 1000;
  await recording.page.stop();
  await recording.panel.stop();
  await refuse(scene, waiting);
  const film = await compose({
    theme,
    layout: { page: PAGE, panel: PANEL },
    recorded: { page: recording.page.frames, panel: recording.panel.frames },
    from,
    to,
    fps: 15,
    at: (time) => {
      const { path: where } = places.findLast((p) => p.at <= time);
      return { title: TITLES[where], url: `${SITE}${where.replace(/\/$/, '')}` };
    },
  });
  film.gif(path.join(OUT, `demo-${theme}.gif`), { width: 1100, rate: 15 });
  film.remove();
  console.log(`demo ${theme}: ${film.seconds.toFixed(1)} s`);
}
