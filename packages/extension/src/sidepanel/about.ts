/** Version, update, notices and who made it. The links only exist when there is a repository. */
import { REPOSITORY_URL } from '../shared/links.js';
import { texts } from '../shared/texts.js';
import { el } from './dom.js';

export function renderAbout(box: HTMLElement, update: HTMLElement): void {
  const t = texts.about;
  box.replaceChildren(
    el('p', 'about-name', 'Levitate'),
    el('p', 'hint', t.version(chrome.runtime.getManifest().version)),
    update,
    el('p', '', t.vibe),
    el('p', 'hint', t.unofficial)
  );
  if (!REPOSITORY_URL) return;
  const file = texts.htmlLang === 'pt-BR' ? 'WARNINGS.pt-BR.md' : 'WARNINGS.md';
  for (const [label, url] of [
    [t.warnings, `${REPOSITORY_URL}/blob/main/docs/${file}`],
    [t.repository, REPOSITORY_URL],
  ] as const) {
    const link = el('a', 'about-link', label);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noreferrer';
    box.append(link);
  }
}
