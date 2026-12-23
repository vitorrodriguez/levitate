/**
 * Picks the option of a list among those the accessibility tree shows. It serves the list no selector sees:
 * closed shadow DOM, or an option role given only by ElementInternals.
 */
export interface AxOption {
  backendNodeId: number;
  name: string;
}

export type AxOptionPick = { option: AxOption } | { same: AxOption[] } | null;

const plain = (s: string): string =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const loose = (s: string): string => plain(s.replace(/[-_/.,*()+]+/g, ' '));

/** Same order as choose_option through the DOM: equal, starts with, contains; then, without punctuation. */
function score(name: string, wanted: string): number {
  for (const [form, points] of [[plain, [30, 20, 10]], [loose, [24, 16, 8]]] as const) {
    const has = form(name);
    const want = form(wanted);
    if (!want) continue;
    if (has === want) return points[0];
    if (has.startsWith(want)) return points[1];
    if (has.includes(want)) return points[2];
  }
  return 0;
}

/**
 * Through the DOM, between two equal options the one in the field's own list counts. Here there is no way
 * to know which list each belongs to: a tie is only solved with `optionIndex`.
 */
export function pickAxOption(options: AxOption[], wanted: string, optionIndex?: number): AxOptionPick {
  const ranked = options
    .map((option) => ({ option, points: score(option.name, wanted) }))
    .filter((o) => o.points > 0)
    .sort((a, b) => b.points - a.points);
  if (optionIndex !== undefined) {
    const chosen = ranked[optionIndex];
    return chosen ? { option: chosen.option } : null;
  }
  const best = ranked.filter((o) => o.points === ranked[0]!.points).map((o) => o.option);
  if (best.length > 1) return { same: best };
  return best[0] ? { option: best[0] } : null;
}
