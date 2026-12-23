/**
 * Draws the images of the README, in the isolated lab: `node scripts/readme-images.mjs`.
 * The parts are in `scripts/readme/`.
 *
 * The sites are invented and served locally. The agent is scripted (`fake-agent.mjs`), so the words are
 * written here, but the panel, the approval request and every click are the real program working on a real
 * page. The tab and the panel are captured separately and placed side by side, because Chrome does not let
 * anyone capture its side panel together with the page.
 *
 *   --only=hero          the main recording: a long form, in real time, with a score
 *   --only=clips         the short animations: what is drawn on the page, the settings, the approval
 *   --only=stills        the still pictures
 *   --only=demo          only the animation of the approval
 *   --only=review        every screen, theme and size, and short videos, to look at (use with --out)
 *   --theme=light|dark   one theme only, for the animations
 *   --out=<folder>       default: docs/images
 *   --videos=<folder>    mp4 and numbers of the main recording; default: ../levitate-motions/gravacoes
 *   --keep=<folder>      also keeps the frames of the animations
 * Needs `ffmpeg` in the PATH, only for the animations.
 */
import fs from 'node:fs';
import { OUT, option } from './readme/common.mjs';
import { PRESENCE_SIZE, personalize, presence } from './readme/clips.mjs';
import { demo } from './readme/demo.mjs';
import { FORM, HERO_SIZE, hero } from './readme/hero.mjs';
import { review } from './readme/review.mjs';
import { agent, lab, open } from './readme/scene.mjs';
import { shop } from './readme/shop.mjs';
import { portuguese, stills } from './readme/stills.mjs';

const ONLY = option('only');
const wants = (...parts) => !ONLY || parts.includes(ONLY);
const both = async (work, scene) => {
  for (const theme of option('theme') ? [option('theme')] : ['light', 'dark']) await work(scene, theme);
};

/** Each part has a lab of its own: language, size of the tab and first page. */
const parts = [
  wants('hero') && { work: (scene) => both(hero, scene), size: { ...HERO_SIZE, start: FORM } },
  wants('clips') && { work: (scene) => both(presence, scene), size: { page: PRESENCE_SIZE } },
  (wants('clips', 'demo', 'stills') || ONLY === 'review') && {
    async work(scene) {
      if (ONLY === 'review') return review(scene);
      if (wants('clips', 'demo')) await both(demo, scene);
      if (wants('clips')) await both(personalize, scene);
      if (wants('stills')) await stills(scene);
    },
  },
  wants('stills') && { lang: 'pt-BR', work: portuguese },
].filter(Boolean);

// ---------------------------------------------------------------- run

fs.mkdirSync(OUT, { recursive: true });
let failed = false;
for (const { lang = 'en-US', work, size } of parts) {
  let scene;
  try {
    scene = await open(lang, size);
    await work(scene);
  } catch (err) {
    failed = true;
    console.error(err);
  } finally {
    if (scene) await scene.close();
    else await lab?.stop();
  }
}
shop.close();
agent.closeAllConnections();
agent.close();
process.exit(failed ? 1 : 0);
