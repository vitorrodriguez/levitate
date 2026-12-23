/**
 * Reads family and effort from the id that `agy models` returns, without a list of names: vendors change
 * names without notice. Only the vendor prefix and the effort suffix are interpreted, and the id sent is
 * always the one that came in the list, never a reassembled one.
 */
import type { AgyModelInfo, ModelListSource } from '@agy-chrome/shared';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export type Effort = (typeof EFFORTS)[number];

export const GROUPS = ['gemini', 'claude', 'orchestrator', 'other'] as const;
export type GroupId = (typeof GROUPS)[number];

export interface Family {
  key: string;
  group: GroupId;
  name: string;
  /** Id by level. Empty when the model has no effort in the id. */
  levels: Partial<Record<Effort, string>>;
  /** Only for a family without levels. */
  id?: string;
}

/** How the label writes each level in parentheses. */
const LABEL_EFFORT: Record<Effort, RegExp> = {
  low: /\s*\(low\)$/i,
  medium: /\s*\(medium\)$/i,
  high: /\s*\(high\)$/i,
  xhigh: /\s*\((?:xhigh|x-high|extra ?high)\)$/i,
};

function groupOf(id: string): GroupId {
  if (/orchestrator/i.test(id)) return 'orchestrator';
  if (id.startsWith('gemini-')) return 'gemini';
  if (id.startsWith('claude-')) return 'claude';
  return 'other';
}

export function buildFamilies(models: readonly AgyModelInfo[]): Family[] {
  const families = new Map<string, Family>();
  for (const { id, label } of models) {
    const group = groupOf(id);
    const match = group === 'other' ? null : /^(.+)-(low|medium|high|xhigh)$/.exec(id);
    const effort = match?.[2] as Effort | undefined;
    const key = match?.[1] ?? id;
    let name = effort ? label.replace(LABEL_EFFORT[effort], '') : label;
    // The group title already says the vendor.
    if (group === 'gemini') name = name.replace(/^Gemini\s+(?=\S)/i, '');
    if (group === 'claude') name = name.replace(/^Claude\s+(?=\S)/i, '');
    let family = families.get(key);
    if (!family) {
      family = { key, group, name, levels: {} };
      families.set(key, family);
    }
    if (effort) family.levels[effort] = id;
    else family.id = id;
  }
  const list = [...families.values()];
  // Two families with the same name on screen would be impossible to tell apart.
  const names = list.map((f) => `${f.group}\n${f.name}`);
  return list.map((f, i) =>
    names.indexOf(names[i]!) !== names.lastIndexOf(names[i]!) ? { ...f, name: `${f.name} (${f.key})` } : f
  );
}

/**
 * The requested level or the closest one the family has; on a tie, the lower one, which spends less quota.
 */
export function nearestEffort(family: Family, wanted: Effort): Effort | undefined {
  const rank = EFFORTS.indexOf(wanted);
  return EFFORTS.filter((e) => family.levels[e]).sort(
    (a, b) => Math.abs(EFFORTS.indexOf(a) - rank) - Math.abs(EFFORTS.indexOf(b) - rank)
  )[0];
}

export function idFor(family: Family, wanted: Effort): string | undefined {
  const effort = nearestEffort(family, wanted);
  return effort ? family.levels[effort] : family.id;
}

export function findModel(families: readonly Family[], id: string): { family: Family; effort?: Effort } | null {
  for (const family of families) {
    if (family.id === id) return { family };
    const effort = EFFORTS.find((e) => family.levels[e] === id);
    if (effort) return { family, effort };
  }
  return null;
}

/** Only a current list proves the model is gone: a saved list or a failure do not erase the choice. */
export function vanished(
  selected: string,
  models: readonly AgyModelInfo[],
  source: ModelListSource
): boolean {
  return selected !== '' && source === 'current' && !models.some((m) => m.id === selected);
}

export function pushRecent(recent: readonly string[], id: string): string[] {
  // One more than the three shown: the model in use stays off the recent list.
  return id ? [id, ...recent.filter((r) => r !== id)].slice(0, 4) : [...recent];
}
