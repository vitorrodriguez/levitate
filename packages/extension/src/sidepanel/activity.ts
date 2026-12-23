/** "What the agent did": one sentence per action; the technical name goes in "Technical details". */
import { stepRows, type ActivityEntry, type StepState } from '@agy-chrome/shared';
import { foldBatch } from '../shared/conversation.js';
import { texts } from '../shared/texts.js';
import { el } from './dom.js';

const STATES: Record<ActivityEntry['status'], StepState> = {
  ok: 'done',
  error: 'error',
  denied: 'denied',
  running: 'active',
  pending_approval: 'waiting',
};

const lines = (rows: ReadonlyArray<Parameters<typeof texts.step.row>[0]>): HTMLElement[] =>
  rows.map((row) => el('p', '', texts.step.row(row)));

/** What was done: one line per action; a long batch says how many and keeps the ones that went well folded. */
function sentences(entry: ActivityEntry, open: ReadonlySet<string | undefined>): HTMLElement[] {
  const state = STATES[entry.status];
  const step = entry.step;
  if (!step) return lines([{ kind: 'other', state }]);
  if (!step.parts) return lines([{ ...step, state }]);
  // In a batch, each part ended in its own way.
  const { inSight, folded, total } = foldBatch(stepRows(step));
  if (total === 0) return lines(inSight);
  const count = texts.activity.batch(total, step.host);
  if (folded.length === 0) return [el('p', '', count), ...lines(inSight)];
  const batch = el('details', 'activity-details activity-batch');
  batch.dataset.id = `${entry.id}:batch`;
  batch.open = open.has(batch.dataset.id);
  batch.append(el('summary', '', count), ...lines(folded));
  return [batch, ...lines(inSight)];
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
      what.append(...sentences(entry, open));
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
