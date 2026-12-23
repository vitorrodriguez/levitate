/**
 * A date into a field, for the `set_date` step. Says what to write in a text field, what the next click on
 * a calendar is and whether the field really ended up with the date. Only reads the page: whoever writes
 * and clicks goes through the guard, as in any other step.
 */

/** Requested date: AAAA-MM-DD, AAAA-MM (month field) or AAAA-MM-DDTHH:MM. */
export interface WantedDate {
  year: number;
  month: number;
  day: number;
  time: string;
  iso: string;
}

export function parseWanted(iso: string): WantedDate | null {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2})(?:T(\d{2}:\d{2}))?)?$/.exec(iso.trim());
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  const real = new Date(Date.UTC(year, month - 1, day || 1));
  if (real.getUTCMonth() !== month - 1 || real.getUTCDate() !== (day || 1)) return null;
  return { year, month, day, time: m[4] ?? '', iso: iso.trim() };
}

const p2 = (n: number): string => String(n).padStart(2, '0');
const fold = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * "dd/mm/aaaa", "MM-DD-YYYY", "TT.MM.JJJJ": the day letter and the year letter change with the language.
 */
const PATTERN = /(?<![\p{L}\d])(dd?|jj?|tt?|mm?|[ayj]{4}|[ay]{2})([/.\-\s])\s?(dd?|jj?|tt?|mm?)\2\s?(dd?|jj?|tt?|mm?|[ayj]{4}|[ay]{2})(?!\p{L})/iu;

/** Writes the date in the format the text describes, or null if it describes none. */
export function writeAs(hint: string, date: WantedDate): string | null {
  const m = PATTERN.exec(hint);
  if (!m) return null;
  const parts = [m[1]!, m[3]!, m[4]!].map((p) => p.toLowerCase());
  const kind = parts.map((p) => (p.startsWith('m') ? 'm' : p.length > 2 || /^[ay]/.test(p) ? 'y' : 'd'));
  if (new Set(kind).size !== 3) return null;
  const text = kind.map((k, i) => {
    const long = parts[i]!.length > 1;
    if (k === 'y') return parts[i]!.length > 2 ? String(date.year) : p2(date.year % 100);
    const n = k === 'm' ? date.month : date.day;
    return long ? p2(n) : String(n);
  }).join(m[2]);
  return date.time && /\bhh?:mm\b/i.test(hint) ? `${text} ${date.time}` : text;
}

/** Month name, full or abbreviated, in Portuguese, English, Spanish and the page's language. */
const monthNames = new Map<string, number>();
export function monthIn(text: string, lang = ''): number | null {
  if (!monthNames.has(`lang ${lang}`)) {
    monthNames.set(`lang ${lang}`, 0);
    for (const l of ['pt-BR', 'en', 'es', lang]) {
      for (const month of ['long', 'short'] as const) {
        let format: Intl.DateTimeFormat;
        try {
          format = new Intl.DateTimeFormat(l || 'en', { month, timeZone: 'UTC' });
        } catch {
          continue;
        }
        for (let i = 0; i < 12; i += 1) {
          const name = fold(format.format(Date.UTC(2026, i, 15))).replace(/[^\p{L}]/gu, '');
          if (name.length > 2) monthNames.set(name, i + 1);
        }
      }
    }
  }
  for (const word of fold(text).match(/\p{L}{3,}/gu) ?? []) {
    const n = monthNames.get(word);
    if (n) return n;
  }
  return null;
}

/** The text says this date. Numbers only, with swappable day and month, are not enough, unless `loose`. */
export function saysDate(text: string, date: WantedDate, lang = '', loose = false): boolean {
  const numbers = (text.match(/\d+/g) ?? []).map(Number);
  if (new RegExp(`(?<!\\d)${date.year}-${p2(date.month)}-${p2(date.day)}(?!\\d)`).test(text)) return true;
  if (!numbers.includes(date.year)) return false;
  const named = monthIn(text, lang);
  const rest = numbers.filter((n) => n !== date.year);
  if (named !== null) return named === date.month && rest[0] === date.day;
  const pair = rest.slice(0, 2).sort((a, b) => a - b).join();
  return loose && pair === [date.day, date.month].sort((a, b) => a - b).join();
}

const clean = (s: string | null | undefined): string => (s || '').replace(/\s+/g, ' ').trim();
const langOf = (el: Element): string => el.closest('[lang]')?.getAttribute('lang') || '';
const seen = (el: Element): boolean => {
  const box = el.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && el.checkVisibility({ visibilityProperty: true });
};

const NATIVE: Record<string, [form: RegExp, example: string]> = {
  date: [/^\d{4}-\d\d-\d\d$/, '2026-04-03'],
  'datetime-local': [/T/, '2026-04-03T08:30'],
  month: [/^\d{4}-\d\d$/, '2026-04'],
};

const NO_TIME = { error: 'This field shows no time. Use YYYY-MM-DD, and set the time in its own field.' };

export type DatePlan = { text: string; calendar: boolean } | { calendar: true } | { error: string };

/** Calendars that were already on screen: a day clicked there could be somewhere else on the page. */
let foreign = new WeakSet<Element>();

/** How to put the date in this field. */
export function planDate(el: Element, iso: string): DatePlan {
  // Focus on the field does not prove whose calendar it is: only what the field itself points to.
  const own = `${el.getAttribute('aria-controls') || ''} ${el.getAttribute('aria-owns') || ''}`.split(/\s+/).filter(Boolean);
  foreign = new WeakSet(
    gridsOf().map(({ grid }) => grid).filter((grid) => !own.some((id) => document.getElementById(id)?.contains(grid)))
  );
  const date = parseWanted(iso);
  if (!date) return { error: `"${iso}" is not a valid date. Use YYYY-MM-DD.` };
  const input = el as HTMLInputElement;
  const native = el.localName === 'input' ? NATIVE[input.type] : undefined;
  if (native) {
    return native[0].test(date.iso) ? { text: date.iso, calendar: false } : { error: `This field takes a value like ${native[1]}.` };
  }
  if (!date.day) return { error: 'This field takes a full date: use YYYY-MM-DD.' };
  const typable = /^(?:input|textarea)$/.test(el.localName) && !input.readOnly && !input.disabled;
  const popup = el.matches('[aria-haspopup]') || el.closest('[class*="picker" i], [class*="calendar" i]') !== null;
  if (typable) {
    const labels = Array.from(input.labels ?? [], (l) => l.textContent);
    const hints = [input.placeholder, el.getAttribute('aria-placeholder'), el.getAttribute('data-date-format'), el.getAttribute('title'), el.getAttribute('aria-label'), ...labels];
    for (const hint of hints) {
      const text = writeAs(hint || '', date);
      if (text) return date.time && !text.includes(date.time) ? NO_TIME : { text, calendar: popup };
    }
  }
  if (date.time) return NO_TIME;
  if (!typable || popup) return { calendar: true };
  // A lone "en" comes from the page template, on a site from any country: it does not say whether the month
  // comes first.
  const lang = langOf(el);
  if (!lang || /^en$/i.test(lang)) {
    return { error: 'This field does not say its date format. Use "fill" with the exact text it expects.' };
  }
  try {
    const text = new Intl.DateTimeFormat(lang, { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' })
      .format(Date.UTC(date.year, date.month - 1, date.day));
    return { text, calendar: false };
  } catch {
    return { error: 'This field does not say its date format. Use "fill" with the exact text it expects.' };
  }
}

/**
 * What the field shows now, and whether it is the requested date. `written` is the text that was written
 * into it.
 */
export function readDate(el: Element, iso: string, written?: string): { ok: boolean; shown: string } {
  const date = parseWanted(iso);
  const input = el as HTMLInputElement;
  const shown = clean(typeof input.value === 'string' ? input.value : el.textContent);
  if (!date) return { ok: false, shown };
  const { validity } = input;
  if (validity?.rangeUnderflow || validity?.rangeOverflow) return { ok: false, shown: `${shown} (outside the allowed range)` };
  // Picked on the calendar, the order of the numbers is the component's; written, it must be the same.
  const ok = shown === written || saysDate(shown, date, langOf(el), written === undefined);
  return { ok, shown };
}

export type CalendarStep =
  | { x: number; y: number; label: string; kind: 'day' | 'month'; shown: string }
  | { error: string }
  /** No calendar on screen. */
  | null;

const OUTSIDE = /(?:^|[\s_-])(?:prevmonthday|nextmonthday|outside|other-month|adjacent|muted|old|new)(?:$|[\s_-])|outside|othermonth|different-month/i;
const DAY = /^\d{1,2}$/;

/** Loose days on screen, gathered into one-month grids. */
function gridsOf(): Array<{ grid: Element; days: Element[] }> {
  const count = new Map<Element, Element[]>();
  for (const el of document.querySelectorAll('td, button, span, div, a, abbr, time, li')) {
    if (el.childElementCount > 0 || !DAY.test(clean(el.textContent))) continue;
    for (let up = el.parentElement, i = 0; up && i < 5; up = up.parentElement, i += 1) {
      const days = count.get(up);
      if (days) days.push(el);
      else count.set(up, [el]);
    }
  }
  // The grid is the smallest block with a whole month of numbers.
  const full = [...count].filter(([, days]) => days.length >= 28 && days.length <= 42);
  return full
    .filter(([grid]) => !full.some(([other]) => other !== grid && grid.contains(other)))
    .filter(([grid]) => !foreign.has(grid) && seen(grid))
    .map(([grid, days]) => ({ grid, days }));
}

/** Date written in the cell or around the number: `title`, `aria-label`, `data-date`. */
function cellText(day: Element, grid: Element): string {
  const found: string[] = [];
  for (let el: Element | null = day; el && el !== grid; el = el.parentElement) {
    for (const name of ['aria-label', 'title', 'data-date', 'data-day', 'datetime', 'data-value']) found.push(el.getAttribute(name) || '');
  }
  return found.filter((t) => /\d{4}/.test(t)).join(' ');
}

const unusable = (day: Element, grid: Element): 'outside' | 'disabled' | null => {
  let off: 'disabled' | null = null;
  for (let el: Element | null = day; el && el !== grid && !el.matches('tr, [role="row"]'); el = el.parentElement) {
    if (OUTSIDE.test(el.getAttribute('class') || '')) return 'outside';
    if (el.matches(':disabled, [aria-disabled="true"], [class*="disabled" i]')) off = 'disabled';
  }
  return off;
};

/** Month shown: in the header, or in the cells themselves. */
function shownMonth(grid: Element, days: Element[], lang: string): { month: number; year: number; root: Element } | null {
  let root: Element | null = grid;
  const middle = cellText(days.find((d) => clean(d.textContent) === '15') ?? grid, grid);
  const iso = /(\d{4})-(\d{2})-\d{2}/.exec(middle);
  for (let i = 0; root && root !== document.body && i < 5; root = root.parentElement, i += 1) {
    const fields = Array.from(root.querySelectorAll('input, select'), (f) =>
      f.localName === 'select' ? (f as HTMLSelectElement).selectedOptions[0]?.textContent : (f as HTMLInputElement).value
    );
    let own = '';
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const { parentElement } = walk.currentNode;
      if (!grid.contains(parentElement) && !parentElement?.closest('select')) own += ` ${walk.currentNode.nodeValue}`;
    }
    const text = clean([own, root.getAttribute('aria-label'), ...fields].join(' '));
    const year = /(?<!\d)((?:19|20|21)\d{2})(?!\d)/.exec(text)?.[1];
    const month = monthIn(text, lang) ?? Number(/(?<!\d)(0?[1-9]|1[0-2])\s*\/\s*\d{4}/.exec(text)?.[1] ?? 0);
    if (year && month) return { month, year: Number(year), root };
    if (iso && root.querySelectorAll('button, [role="button"], [class*="next" i]').length > days.length) {
      return { month: Number(iso[2]), year: Number(iso[1]), root };
    }
  }
  return null;
}

const NEXT = /next|proxim|seguinte|siguiente|forward|chevron.?right|arrow.?right|^[›>→]$/;
const PREV = /prev|anterior|back|chevron.?left|arrow.?left|^[‹<←]$/;
const YEAR = /super|year|double|\bano\b|\banio\b|[»«]/;

const nameOf = (el: Element): string =>
  clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '');

/** Next click to reach the date on an open calendar. */
export function calendarStep(field: Element, iso: string): CalendarStep {
  const date = parseWanted(iso);
  if (!date) return { error: 'Invalid date.' };
  const lang = langOf(field);
  const months = gridsOf().flatMap(({ grid, days }) => {
    const shown = shownMonth(grid, days, lang);
    return shown ? [{ grid, days, ...shown }] : [];
  });
  if (months.length === 0) return null;
  const distance = (m: { month: number; year: number }): number => (date.year - m.year) * 12 + date.month - m.month;
  // Calendar with two months side by side: starts from the nearer one.
  const at = months.sort((a, b) => Math.abs(distance(a)) - Math.abs(distance(b)))[0]!;
  const shown = `${at.year}-${p2(at.month)}`;
  const point = (el: Element, kind: 'day' | 'month'): CalendarStep => {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const box = el.getBoundingClientRect();
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), label: nameOf(el), kind, shown };
  };

  const far = distance(at);
  if (far === 0) {
    const same = at.days.filter((day) => {
      if (Number(clean(day.textContent)) !== date.day) return false;
      const text = cellText(day, at.grid);
      return text ? saysDate(text, date, lang, true) : unusable(day, at.grid) !== 'outside';
    });
    const free = same.filter((day) => unusable(day, at.grid) === null);
    if (free.length === 1) return point(free[0]!, 'day');
    return { error: same.length > 0 && free.length === 0 ? `${date.iso} is disabled in this calendar.` : `Could not tell which cell is ${date.iso}.` };
  }
  if (Math.abs(far) > 36) return { error: `The calendar shows ${shown}, too far from ${date.iso} to click month by month. Pick the year first.` };
  const wanted = far > 0 ? NEXT : PREV;
  const arrows = [...at.root.querySelectorAll('button, a, span, div, [role="button"]')].filter((el) => {
    if (at.grid.contains(el) || !seen(el)) return false;
    const name = fold(`${nameOf(el)}`);
    const own = fold(el.getAttribute('class') || '');
    return name.length < 40 && (wanted.test(name) || wanted.test(own)) && !YEAR.test(`${name} ${own}`) && !el.matches(':disabled, [aria-disabled="true"]');
  });
  // From inside out: the arrow is usually an icon inside the button.
  const arrow = arrows.find((el) => !arrows.some((other) => other !== el && other.contains(el)));
  return arrow ? point(arrow, 'month') : { error: `The calendar shows ${shown} and its ${far > 0 ? 'next' : 'previous'} month button was not found.` };
}
