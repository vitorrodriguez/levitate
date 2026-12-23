/** "What the agent did": one sentence per action; the technical name goes in "Technical details". */
import { stepRows, type ActivityEntry, type StepState } from '@agy-chrome/shared';
import { texts } from '../shared/texts.js';
import { el } from './dom.js';

const STATES: Record<ActivityEntry['status'], StepState> = {
  ok: 'done',
  error: 'error',
  denied: 'denied',
  running: 'active',
  pending_approval: 'waiting',
};

function sentences(entry: ActivityEntry): string[] {
  const state = STATES[entry.status];
  const step = entry.step;
  if (!step) return [texts.step.row({ kind: 'other', state })];
  if (!step.parts) return [texts.step.row({ ...step, state })];
  // In a batch, each part ended in its own way.
  return stepRows(step).map((row) => texts.step.row(row));
}

/** Whatever has its details open stays open when the list is rebuilt. */
export function renderActivities(list: HTMLElement, entries: readonly ActivityEntry[]): void {
  const t = texts.activity;
  if (entries.length === 0) {
    list.replaceChildren(el('p', 'empty-state', t.empty));
    return;
  }
  const open = new Set(
    Array.from(list.querySelectorAll<HTMLElement>('details[open]'), (node) => node.dataset.id)
  );
  const focused = (document.activeElement?.parentElement as HTMLElement | null)?.dataset.id;
  list.replaceChildren(
    ...entries.map((entry) => {
      const card = el('div', 'activity-item');
      const top = el('div', 'activity-top');
      const what = el('div', 'activity-what');
      what.append(...sentences(entry).map((line) => el('p', '', line)));
      top.append(what, el('span', `pill-status ${entry.status}`, t.status[entry.status]));

      const time = new Date(entry.timestamp).toLocaleTimeString(texts.htmlLang);
      const meta = el('div', 'activity-summary', `${time} · ${entry.agent ? texts.agents.by(entry.agent) : t.from[entry.source]}`);

      const details = el('details', 'activity-details');
      details.dataset.id = entry.id;
      details.open = open.has(entry.id);
      const code = el(
        'code',
        '',
        [
          [entry.tool, entry.status, entry.durationMs === undefined ? '' : `${entry.durationMs} ms`].filter(Boolean).join(' · '),
          entry.summary,
        ].join('\n')
      );
      code.lang = 'en';
      details.append(el('summary', '', t.details), code);
      card.append(top, meta, details);
      return card;
    })
  );
  if (focused) list.querySelector<HTMLElement>(`details[data-id="${CSS.escape(focused)}"] summary`)?.focus();
}
