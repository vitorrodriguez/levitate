/**
 * Page guard. Runs in the extension's isolated world, as its own file (page-guard.js), injected only when a
 * read or action needs it. It has three functions:
 *
 * 1. Say whether a field holds a secret and return the masked value.
 * 2. Judge the element at the instant it is about to be activated, with the same rule that decides
 *    approval requests. That way it does not matter by which path the target was found, or whether
 *    the page changed its label midway.
 * 3. Find again the element of a reference (`d*`, `e*`) that the page redrew, or say that
 *    it is not sure.
 */
import { isActivationKey, isHighImpactClickLabel, isRemovalLabel, oneLine } from '@agy-chrome/shared';
import { calendarStep, planDate, readDate } from './date-field.js';
import { secretFieldKind, type SecretKind } from './secret-fields.js';
import { intentOf, needsApproval, sameText, type Intent, type TargetInfo } from './target.js';

const CLICKABLE =
  'a[href], button, input, select, textarea, label, summary, option, [onclick], [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [tabindex]:not([tabindex="-1"])';
const BUTTON_LIKE =
  'a[href], button, summary, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"], [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"]';
const PLAIN_LINK = 'a[href]:not([role]), [role="link"]';

const clean = (s: string | null | undefined): string => oneLine(s || '');

/** Type by tag and attribute name: also works for elements of same-origin frames. */
const isTag = (el: Element, tag: string): boolean => el.localName === tag;
const inputType = (el: Element): string =>
  isTag(el, 'input') ? ((el as HTMLInputElement).type || 'text').toLowerCase() : '';
/**
 * A real checkbox, or its label. `role="checkbox"` is not enough: it is text the page writes, and a "Pagar"
 * button with that role pays just the same.
 */
const isBox = (el: Element): boolean => {
  const control = isTag(el, 'label') ? (el as HTMLLabelElement).control : el;
  return control !== null && /^(?:checkbox|radio)$/.test(inputType(control));
};
/** Holds what the person types or chooses: clicking it activates nothing beyond it. */
const isField = (el: Element): boolean =>
  (isTag(el, 'input') && !/^(?:button|submit|reset|image)$/.test(inputType(el))) ||
  isTag(el, 'textarea') ||
  isTag(el, 'select') ||
  (el as HTMLElement).isContentEditable;
const isCheckable = (el: Element): boolean =>
  isBox(el) || /^(?:checkbox|radio|switch)$/.test(el.getAttribute('role') || '');

/** The only tags on which the browser accepts shadow DOM; hyphenated ones are components. */
const CAN_HOST_SHADOW =
  /-|^(?:article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/;

/**
 * Shadow DOM root of the element, open or closed. `chrome.dom` only exists in the isolated world: the page
 * does not know it was read. The call is slow, so it is only made on those that may have one.
 */
function shadowOf(el: Element): ShadowRoot | null {
  if (el.shadowRoot || !CAN_HOST_SHADOW.test(el.localName)) return el.shadowRoot;
  try {
    return (chrome.dom.openOrClosedShadowRoot(el as HTMLElement) as ShadowRoot | null) ?? null;
  } catch {
    return null;
  }
}

/** Has shadow DOM or a <slot>: only then is it worth assembling the text piece by piece. */
function isComposed(el: Element): boolean {
  if (isTag(el, 'slot') || shadowOf(el)) return true;
  // A button label has few elements; the limit is so a large block does not get expensive.
  let budget = 150;
  for (const inner of el.getElementsByTagName('*')) {
    if ((budget -= 1) < 0) return false;
    if (isTag(inner, 'slot') || shadowOf(inner)) return true;
  }
  return false;
}

interface FlatText {
  text: string;
  /** Names that are not text: image, aria-label, drawing title. */
  names: string[];
  /** There is a word or number outside links. */
  plain: boolean;
}

interface FlatOptions {
  skip?: (el: Element) => boolean;
  /** Puts in the text, between these marks, the value of fields that are not secrets. */
  values?: boolean;
  /** Leaves out pieces with no letter at all, such as a loose counter on the page. */
  wordsOnly?: boolean;
  /** How many elements it can still visit. */
  budget?: { left: number };
}

const VALUE = /\u0001([^\u0002]*)\u0002/g;
const HAS_WORD = /[\p{L}\p{N}]/u;

/** Value of a field the person sees, or empty if it is a secret. */
function visibleValue(el: Element): string {
  if (!/^(?:input|select|textarea)$/.test(el.localName) || secretKind(el)) return '';
  if (/^(?:hidden|checkbox|radio|file|button|submit|reset|image)$/.test(inputType(el))) return '';
  if (isTag(el, 'select')) return clean((el as HTMLSelectElement).selectedOptions[0]?.textContent);
  return clean((el as HTMLInputElement).value).slice(0, 100);
}

/**
 * What the person reads inside an element, in screen order: enters shadow DOM and replaces each <slot> with
 * what the page put there. `innerText` does neither.
 */
function readFlat(top: Element, max: number, options: FlatOptions = {}): FlatText {
  const { skip, values = false, wordsOnly = false, budget = { left: 400 } } = options;
  const names: string[] = [];
  let text = '';
  let plain = false;
  const visit = (node: Node, visible: boolean, inLink: boolean): void => {
    if (text.length >= max || budget.left <= 0) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const data = (node.nodeValue || '').replace(/\s+/g, ' ');
      if (!visible || (wordsOnly && !/\p{L}/u.test(data))) return;
      text += data;
      plain ||= !inLink && HAS_WORD.test(data);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    budget.left -= 1;
    if (/^(?:style|script|template|noscript)$/.test(el.localName)) return;
    if (el !== top && skip?.(el)) {
      text += ' ';
      return;
    }
    if (isTag(el, 'title')) names.push(el.textContent || '');
    const style = getComputedStyle(el);
    if (style.display === 'none') return;
    if (el !== top) names.push(el.getAttribute('aria-label') || '', el.getAttribute('alt') || '');
    if (/^(?:input|select|textarea)$/.test(el.localName)) {
      // The text inside <textarea> and <select> is a value, maybe secret: it only comes out through here.
      const value = values ? visibleValue(el) : '';
      if (value) text += ` \u0001${value}\u0002 `;
      plain ||= value !== '';
      return;
    }
    if (values && isTag(el, 'img') && el.getAttribute('alt')) {
      text += ` ${el.getAttribute('alt')} `;
      plain ||= !inLink;
    }
    const slotted = isTag(el, 'slot') ? (el as HTMLSlotElement).assignedNodes() : [];
    const gap = /^(?:inline|contents)/.test(style.display) ? '' : ' ';
    text += gap;
    for (const child of slotted.length > 0 ? slotted : (shadowOf(el) ?? el).childNodes) {
      if (text.length >= max || budget.left <= 0) return;
      visit(child, style.visibility === 'visible', inLink || el.matches(PLAIN_LINK));
    }
    text += gap;
  };
  visit(top, true, false);
  return { text: clean(text), names: names.filter(Boolean).slice(0, 10), plain };
}

/**
 * The <slot> through which this element entered a component. `assignedSlot` does not report the closed one.
 */
function slotOf(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  const root = el.parentElement && shadowOf(el.parentElement);
  for (const slot of root?.querySelectorAll('slot') ?? []) {
    if (slot.assignedNodes().includes(el)) return slot;
  }
  return null;
}

/** Who receives the click after this element: the event path, not that of the written page. */
function parentOf(el: Element): Element | null {
  const parent = slotOf(el) ?? el.parentElement;
  if (parent) return parent;
  const root = el.getRootNode();
  return 'host' in root ? (root as ShadowRoot).host : null;
}

const areaOf = (el: Element): number => {
  const box = el.getBoundingClientRect();
  return box.width * box.height;
};

/**
 * Component that is a button: has a single one inside, and nothing else written outside it. The inner
 * button and the component are the same target for the person. A panel with a "×" in the corner is not a
 * button.
 */
function innerButton(host: Element): Element | null {
  const root = shadowOf(host);
  if (!root) return null;
  let found: Element | null = null;
  let budget = 60;
  for (const el of root.querySelectorAll('*')) {
    const button = el.matches(BUTTON_LIKE) ? el : innerButton(el);
    if ((budget -= 1) < 0 || (button && found)) return null;
    found ??= button;
  }
  if (!found || areaOf(host) <= 2 * areaOf(found)) return found;
  return HAS_WORD.test(readFlat(host, 40, { skip: (el) => el === found }).text) ? null : found;
}

function closestComposed(el: Element, selector: string): Element | null {
  for (let cur: Element | null = el; cur; cur = parentOf(cur)) {
    if (cur.matches(selector)) return cur;
  }
  return null;
}

function labelledBy(el: Element): string {
  const root = el.getRootNode() as Document | ShadowRoot;
  return clean(
    (el.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .map((id) => (id && 'getElementById' in root ? root.getElementById(id)?.textContent : ''))
      .join(' ')
  );
}

function controlLabels(el: Element): string[] {
  return Array.from((el as HTMLInputElement).labels ?? []).map((l) =>
    clean(l.innerText || l.textContent)
  );
}

/**
 * How much of the label counts. In a button, all of it. In a link and a large block, only the beginning: a
 * product card is usually one whole link, and mentioning "pagar no Pix" in the middle of the text must not
 * ask for approval on every click.
 */
const labelLimit = (el: Element): number =>
  el.matches(BUTTON_LIKE) && !el.matches(PLAIN_LINK) ? 400 : 120;

/** All the names by which the person or a screen reader would know the element. */
function labelsOf(el: Element): string[] {
  const type = inputType(el);
  const all = [
    el.getAttribute('aria-label'),
    labelledBy(el),
    el.getAttribute('title'),
    el.getAttribute('alt'),
  ];
  if (isField(el)) {
    // The value of a field is typed content, possibly secret: it is never a label.
    all.push(...controlLabels(el), el.getAttribute('placeholder'));
  } else {
    if (isTag(el, 'input')) {
      all.push((el as HTMLInputElement).value || (type === 'submit' ? 'Submit' : type));
    }
    all.push((el as HTMLElement).innerText || (el.querySelector('textarea') ? '' : el.textContent));
    if (isComposed(el)) {
      const flat = readFlat(el, 400);
      all.push(flat.text, ...flat.names);
    }
    for (const img of Array.from(el.querySelectorAll('img[alt], [aria-label], svg title')).slice(0, 5)) {
      all.push(img.getAttribute('alt') || img.getAttribute('aria-label') || img.textContent);
    }
  }
  const max = labelLimit(el);
  return [...new Set(all.map((s) => clean(s).slice(0, max)).filter(Boolean))];
}

/** The element that actually reacts to the click: itself or the nearest clickable ancestor. */
function actionableFrom(el: Element): Element {
  for (let cur: Element | null = el; cur; cur = parentOf(cur)) {
    const inner = innerButton(cur);
    if (inner || cur.matches(CLICKABLE)) return inner ?? cur;
  }
  // Button made with <div>: the listener is usually on the highest ancestor with the hand cursor.
  let best = el;
  for (let cur: Element | null = el, i = 0; cur && i < 6; cur = parentOf(cur), i += 1) {
    if (cur === document.body || getComputedStyle(cur).cursor !== 'pointer') break;
    best = cur;
  }
  return best;
}

/** Who receives a click, with the names by which it is judged. */
interface Receiver {
  el: Element;
  labels: string[];
  /** Judged by only part of what is written in it. */
  outer?: boolean;
}

/** A link, or element with button role, that says more than this is a card or a row. */
const CARD_FROM = 60;

/**
 * Names of a button around the target, which receives the same click. The text of other buttons inside it
 * does not count: in a clickable row, "Detalhes" must not ask because of the "Comprar" next to it.
 */
function outerLabels(el: Element): string[] {
  const own = readFlat(el, 400, { skip: (inner) => inner.matches(BUTTON_LIKE) });
  if (isTag(el, 'button')) return [...labelsOf(el), own.text, ...own.names].filter(Boolean);
  const given = [el.getAttribute('aria-label'), labelledBy(el), el.getAttribute('title'), own.text]
    .map(clean)
    .filter((name) => name !== '' && name.length <= CARD_FROM);
  // In a card, an image named "Pagar com cartão" is decoration.
  return own.text.length > CARD_FROM ? given : [...given, ...own.names];
}

/** The target and whoever receives the click along with it and is also a button. */
function receiversOf(target: Element): Receiver[] {
  const found: Receiver[] = [{ el: target, labels: labelsOf(target) }];
  for (let cur: Element | null = target; cur; cur = parentOf(cur)) {
    if (cur !== target && innerButton(cur) === target) {
      found.push({ el: cur, labels: labelsOf(cur) });
    } else if (cur !== target && cur.matches(BUTTON_LIKE)) {
      const labels = outerLabels(cur);
      if (labels.length > 0) found.push({ el: cur, labels, outer: true });
    }
    // Clicking a label activates the button it is linked to, wherever it is.
    const control = isTag(cur, 'label') ? (cur as HTMLLabelElement).control : null;
    if (control && !isField(control) && !found.some((r) => r.el === control)) {
      found.push({ el: control, labels: labelsOf(control) });
    }
  }
  return found;
}

function secretKind(el: Element): SecretKind | null {
  if (!isTag(el, 'input') && !isTag(el, 'textarea')) return null;
  return secretFieldKind({
    tag: el.localName,
    type: inputType(el),
    autocomplete: el.getAttribute('autocomplete') || '',
    names: [el.getAttribute('name'), el.id, el.getAttribute('formcontrolname')],
    labels: [
      el.getAttribute('aria-label'),
      el.getAttribute('placeholder'),
      labelledBy(el),
      ...controlLabels(el),
    ],
  });
}

function formTarget(el: Element): string {
  const form = (el as HTMLInputElement).form as HTMLFormElement | null | undefined;
  if (!form || !('getAttribute' in form)) return '';
  return `${el.getAttribute('formaction') || form.getAttribute('action') || ''} ${form.getAttribute('method') || ''}`;
}

/**
 * Number of each element, with a prefix drawn per document. It goes into the fingerprint: two identical
 * "Excluir" buttons, on different rows, are different targets, and the approval of one does not serve the
 * other. It stays only in this isolated world; the page does not see it.
 */
const documentId = Math.random().toString(36).slice(2, 10);
const elementIds = new WeakMap<Element, string>();
let lastElementId = 0;
function idOf(el: Element): string {
  let id = elementIds.get(el);
  if (!id) {
    lastElementId += 1;
    id = `${documentId}-${lastElementId}`;
    elementIds.set(el, id);
  }
  return id;
}

/** What makes an element "the same" for the person: origin, type, labels, destination and form. */
function looksOf(el: Element, labels: string[] = labelsOf(el)): unknown[] {
  return [
    el.ownerDocument.defaultView?.location.origin,
    el.localName,
    inputType(el),
    labels,
    el.getAttribute('href') || '',
    formTarget(el),
    secretKind(el),
  ];
}

/**
 * A difference visible without assembling the whole label, which is expensive: a large table has hundreds
 * of "Ver". Only compares what also goes into `looksOf`, so it does not change the answer, only the time.
 */
function clearlyDiffers(other: Element, el: Element, labels: string[]): boolean {
  if ((other.getAttribute('href') || '') !== (el.getAttribute('href') || '')) return true;
  if (inputType(other) !== inputType(el) || formTarget(other) !== formTarget(el)) return true;
  return ['aria-label', 'title'].some((name) => {
    const label = clean(other.getAttribute(name)).slice(0, labelLimit(other));
    return label !== '' && !labels.includes(label);
  });
}

/** There is no other like it on the page. In shadow DOM, whoever hosts the button must also be unique. */
function isOnlyOne(el: Element, looks: string, labels: string[]): boolean {
  const text = clean(el.textContent);
  for (let cur = el; ; ) {
    const root = cur.getRootNode() as Document | ShadowRoot;
    if (!('querySelectorAll' in root)) return false;
    for (const other of root.querySelectorAll(cur.localName)) {
      if (other === cur) continue;
      if (cur !== el) return false;
      // <div> inside <div>, with the same text, is the same button.
      if (other.contains(el) || el.contains(other)) continue;
      if (clean(other.textContent) !== text || clearlyDiffers(other, el, labels)) continue;
      if (JSON.stringify(looksOf(other)) === looks) return false;
    }
    if (!('host' in root)) return true;
    cur = root.host;
  }
}

/** The piece of the page that says which record, product or notice a button belongs to. */
interface Place {
  box: Element | null;
  /**
   * Row that does not fit the limit: counts along with the block, which may have the name after the cut.
   */
  around?: Element;
  /** Table or list row: what is written in it is the record's name. */
  row: boolean;
  /** Text and links of the block, and the value of the fields between marks. */
  text: string;
  href: string;
}

const PLACE_MAX = 300;
/**
 * After finding text, the search for the row does not go past here: it is a part of the page, not a record.
 */
const PAGE_PART = 'table, form, main, dialog, [role="dialog"], body';

const nameOf = (el: Element): string =>
  [clean(el.textContent).slice(0, 120), el.getAttribute('aria-label'), el.getAttribute('title')].join('|');

const ROW = 'tr, li, [role="row"], [role="listitem"]';

/** One among identical neighboring blocks that have the same button. */
function hasTwin(box: Element, button: Element): boolean {
  const name = nameOf(button);
  return [box.previousElementSibling, box.nextElementSibling].some((side) => {
    if (side?.localName !== box.localName) return false;
    if (box === button) return true;
    let budget = 30;
    for (const other of side.getElementsByTagName(button.localName)) {
      if (nameOf(other) === name) return true;
      if ((budget -= 1) < 0) return false;
    }
    return false;
  });
}

/** Reads the block without the text of the button itself or of the others. */
function readPlace(el: Element, box: Element, row: boolean, budget?: { left: number }): FlatText {
  const options: FlatOptions = {
    skip: (inner) => inner === el || (inner.matches(BUTTON_LIKE) && !inner.matches(PLAIN_LINK)),
    values: true,
    ...(budget ? { budget } : {}),
  };
  const found = readFlat(box, PLACE_MAX, options);
  // A page-sized block has a counter and a notice that do not belong to the button.
  const wide = !row && (isTag(box, 'body') || found.text.length >= PLACE_MAX);
  return wide ? { ...readFlat(box, PLACE_MAX, { ...options, wordsOnly: true }), plain: found.plain } : found;
}

/** First read and check go through here: read in different ways, they would never be equal. */
const placeText = (el: Element, { box, around, row }: Place): string =>
  [box, around].map((part) => (part ? readPlace(el, part, row).text : '')).join(' ');

/**
 * Finds the nearest block that says something. Links alone are not enough: it may be the "Editar | Excluir"
 * cell, and the record's name is higher up. The row, when there is one, counts more than the block.
 */
function placeOf(el: Element, known?: Place): Place {
  const { href } = el.ownerDocument.location;
  if (known?.box?.isConnected && known.box.contains(el)) {
    return { ...known, href, text: placeText(el, known) };
  }
  const up = (cur: Element): Element | null =>
    cur.parentElement ?? (cur.getRootNode() as Partial<ShadowRoot>).host ?? null;
  const budget = { left: 800 };
  let best: Place = { box: null, row: false, text: '', href };
  let plain = false;
  let button = el;
  for (let box = up(el), i = 0; box && i < 12 && budget.left > 0; box = up(box), i += 1) {
    if (!box.contains(button)) button = box; // left the shadow DOM: now it is the component
    const row = box.matches(ROW) || hasTwin(box, button);
    if (row || !plain) {
      const found = readPlace(el, box, row, budget);
      if (HAS_WORD.test(found.text)) {
        const fits = found.text.length < PLACE_MAX;
        // A row that does not fit the limit and has no other like it next to it may be the page inside a
        // table.
        const isRecord = row && (fits || hasTwin(box, button));
        if (plain && !fits) best = { ...best, around: box, row: isRecord };
        else if (row || found.plain || !best.box) best = { box, row: isRecord, text: '', href };
        plain ||= found.plain;
        if (row) break;
      }
    }
    // Above <body> there is only Levitate's own box, which changes text at each step.
    if (isTag(box, 'body') || (plain && box.matches(PAGE_PART))) break;
  }
  return { ...best, text: placeText(el, best) };
}

/** The block in its own words, short, so the person knows what they are approving. */
function excerpt(place: Place): string {
  const text = clean(place.text.replace(VALUE, '$1').replace(/[\p{Cc}\p{Cf}]/gu, '')).replace(/"/g, "'");
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/**
 * Targets already described. UI libraries replace the element with an identical one while the person reads
 * the request; the new one inherits the old one's number if it is the same in their eyes.
 */
interface SeenTarget {
  el: WeakRef<Element>;
  looks: string;
  place: Place;
  /** When `place` was read. */
  at: number;
  /** Row text that goes into the approval: the first one read, even if a clock in it keeps moving. */
  row: string;
  onlyOne: boolean;
  /** Its approval has already become a click: the next identical button needs another. */
  spent: boolean;
  /** Described for a request that has not yet had its answer checked. */
  asked: boolean;
}
const seenTargets = new Map<string, SeenTarget>();

/**
 * Is the place the same as before? The field values only count while a request awaits an answer: after it,
 * what changes them is the batch itself.
 */
function isSamePlace(old: SeenTarget, now: Place): boolean {
  const part = (text: string) => (old.asked ? text : text.replace(VALUE, ''));
  return old.place.href === now.href && sameText(part(old.place.text), part(now.text), Date.now() - old.at, now.row);
}

/**
 * Element number and the text of the row it is in. The number changes if what is around it changed while
 * the person was deciding: the list may have put another record on the same button.
 */
function identify(el: Element, labels: string[] = labelsOf(el)): [id: string, row: string] {
  if (isField(el)) return [idOf(el), ''];
  const looks = JSON.stringify(looksOf(el, labels));
  let old = seenTargets.get(elementIds.get(el) ?? '');
  const place = placeOf(el, old?.place);
  // Looking for an identical <div> on a large page is expensive: only when it is really going to generate a
  // request.
  const canBeRedrawn = el.matches(BUTTON_LIKE) || labels.some(isHighImpactClickLabel);
  const onlyOne = canBeRedrawn && isOnlyOne(el, looks, labels);
  if (!elementIds.has(el) && onlyOne) {
    for (const [id, gone] of seenTargets) {
      if (gone.el.deref()?.isConnected || !gone.onlyOne || gone.spent) continue;
      if (gone.looks !== looks || !isSamePlace(gone, place)) continue;
      elementIds.set(el, id);
      old = gone;
      break;
    }
  }
  if (old?.asked && !isSamePlace(old, place)) {
    seenTargets.delete(idOf(el));
    elementIds.delete(el);
    old = undefined;
  }
  const id = idOf(el);
  const at = Date.now();
  const words = place.row ? clean(place.text.replace(VALUE, '')) : '';
  const row = old && sameText(clean(old.place.text.replace(VALUE, '')), words, at - old.at, place.row) ? old.row : words;
  seenTargets.delete(id);
  seenTargets.set(id, {
    el: new WeakRef(el), looks, place, at, row, onlyOne, spent: old?.spent ?? false, asked: old?.asked ?? false,
  });
  if (seenTargets.size > 100) seenTargets.delete(seenTargets.keys().next().value!);
  return [id, row];
}

const partsOf = (fingerprint: string): SeenTarget[] =>
  [...seenTargets].filter(([id]) => fingerprint.includes(`"${id}"`)).map(([, seen]) => seen);

function mark(target: TargetInfo, state: Partial<Pick<SeenTarget, 'spent' | 'asked'>>): void {
  for (const seen of partsOf(target.fingerprint)) Object.assign(seen, state);
}

/**
 * The person answered: checks right now what is around each approved target. What changed gets another
 * number, and the approval no longer serves. From here on it is the batch that touches the page.
 */
function settle(fingerprints: string[]): void {
  for (const seen of fingerprints.flatMap(partsOf)) {
    const el = seen.el.deref();
    if (!el?.isConnected) continue; // replaced by another: the new one is still going to be compared with it
    const [id] = identify(el);
    seenTargets.get(id)!.asked = false;
  }
}

const cut = (text: string): string => (text.length > 120 ? `${text.slice(0, 119)}…` : text);

/**
 * Snapshot of the element. `receivers` says who else would be activated: each one goes into the approval.
 */
function describe(
  el: Element,
  touched: Element = el,
  receivers: Receiver[] = [{ el, labels: labelsOf(el) }]
): TargetInfo {
  const labels = [...new Set(receivers.flatMap((r) => r.labels).concat(touched === el ? [] : labelsOf(touched)))];
  const parts = receivers.map((r) => [...identify(r.el, r.outer ? undefined : r.labels), ...looksOf(r.el, r.labels)]);
  // The place is that of the button the person is going to approve: a clickable row around it is the place.
  const main = [...receivers].reverse().find((r) => r.labels.some(isHighImpactClickLabel)) ?? receivers.at(-1)!;
  const place = seenTargets.get(elementIds.get(main.el)!)?.place;
  return {
    label: cut(labels.find(isHighImpactClickLabel) || labels[0] || el.localName),
    labels,
    secret: secretKind(el),
    checkable: isBox(el),
    activation: [],
    opaque: false,
    ...(place ? { place: excerpt(place) } : {}),
    fingerprint: JSON.stringify(parts),
  };
}

/** What a click at this point of the page would activate. */
function describeClick(touched: Element): TargetInfo {
  const target = actionableFrom(touched);
  return describe(target, touched, receiversOf(target));
}

/**
 * How many pages the frame has opened since it was seen. The event arrives here even from another origin.
 */
const frameLoads = new WeakMap<Element, { count: number }>();
function loadsOf(frame: Element): number {
  let loads = frameLoads.get(frame);
  if (!loads) {
    const counter = { count: 0 };
    frame.addEventListener('load', () => { counter.count += 1; }, true);
    frameLoads.set(frame, counter);
    loads = counter;
  }
  return loads.count;
}

/**
 * Where the page says the frame is from. Only the attributes are known: the frame may have gone to another
 * address afterwards, and in that case they do not change.
 */
function declaredOrigin(frame: Element): string {
  if (frame.hasAttribute('srcdoc')) return 'this page';
  try {
    const { origin } = new URL((frame as HTMLIFrameElement).src || (frame as HTMLObjectElement).data);
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

/**
 * Frame that cannot be inspected: from another origin, `object`, `embed`, or rotated and scaled in a way
 * that does not let us know which inner point receives the click. The approval holds for the frame during
 * the call, until the browser reports that it finished loading another page. Without a new permission there
 * is no earlier notice, and the outer page can silence this one.
 */
function opaqueFrame(frame: Element): TargetInfo {
  const address = ['src', 'data', 'srcdoc'].map((name) => frame.getAttribute(name));
  return {
    ...EMPTY,
    labels: labelsOf(frame),
    label: 'embedded frame',
    opaque: true,
    place: declaredOrigin(frame),
    fingerprint: JSON.stringify(['frame', idOf(frame), loadsOf(frame), ...address]),
  };
}

const EMPTY: TargetInfo = {
  label: '',
  labels: [],
  secret: null,
  checkable: false,
  activation: [],
  opaque: false,
  fingerprint: 'none',
};

type Located = { el: Element; opaque: boolean } | null;

/**
 * Goes down through shadow DOM and same-origin frames to the real element. `inside` returns 'opaque' when
 * there is no way to know what is at that point of the frame.
 */
function descend(
  start: Element | null,
  inside: (root: Document | ShadowRoot, frame?: Element) => Element | null | 'opaque'
): Located {
  let el = start;
  for (let depth = 0; el && depth < 12; depth += 1) {
    let next: Element | null | 'opaque' = null;
    const shadow = shadowOf(el);
    if (shadow) {
      next = inside(shadow);
    } else if (/^(?:object|embed|fencedframe)$/.test(el.localName)) {
      return { el, opaque: true };
    } else if (isTag(el, 'iframe') || isTag(el, 'frame')) {
      let doc: Document | null = null;
      try {
        doc = (el as HTMLIFrameElement).contentDocument;
      } catch {
        doc = null;
      }
      if (!doc) return { el, opaque: true };
      next = inside(doc, el);
    }
    if (next === 'opaque') return { el, opaque: true };
    if (!next || next === el) break;
    el = next;
  }
  return el ? { el, opaque: false } : null;
}

/** Rotated, scaled or skewed: simple position math no longer holds inside it. */
function isDistorted(frame: Element): boolean {
  for (let cur: Element | null = frame; cur; cur = parentOf(cur)) {
    const s = getComputedStyle(cur);
    const straight =
      (s.transform === 'none' || s.transform.startsWith('matrix(1, 0, 0, 1, ')) &&
      [s.rotate, s.scale, s.getPropertyValue('offset-path')].every((v) => !v || v === 'none') &&
      /^(?:1|normal|)$/.test(s.getPropertyValue('zoom'));
    if (!straight) return true;
  }
  return false;
}

/**
 * The extension's overlay does not get in the way: it lets the mouse through, except on the Stop button.
 */
function elementAt(x: number, y: number): Located {
  let px = x;
  let py = y;
  return descend(document.elementFromPoint(px, py), (root, frame) => {
    if (frame) {
      if (isDistorted(frame)) return 'opaque';
      const box = frame.getBoundingClientRect();
      const style = getComputedStyle(frame);
      px -= box.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0);
      py -= box.top + frame.clientTop + (parseFloat(style.paddingTop) || 0);
    }
    return root.elementFromPoint(px, py);
  });
}

const focused = (): Located => descend(document.activeElement, (root) => root.activeElement);

function inspectPoint(x: number, y: number): TargetInfo {
  const hit = elementAt(x, y);
  if (!hit) return EMPTY;
  return hit.opaque ? opaqueFrame(hit.el) : describeClick(hit.el);
}

function inspectFocus(): TargetInfo {
  const hit = focused();
  if (!hit || hit.el === document.body) return EMPTY;
  return hit.opaque ? opaqueFrame(hit.el) : describe(hit.el);
}

const FORM_BUTTON =
  'button:not([type="reset"]), input[type="submit"], input[type="image"], input[type="button"], [role="button"], [onclick]:not(input, select, textarea, label, a)';

/** The person sees this button: not hidden, not transparent, not thrown off the page. */
function isSeen(el: Element): boolean {
  const box = el.getBoundingClientRect();
  const view = el.ownerDocument.defaultView;
  return (
    box.width >= 8 &&
    box.height >= 8 &&
    box.right + (view?.scrollX ?? 0) > 0 &&
    box.bottom + (view?.scrollY ?? 0) > 0 &&
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  );
}

/** Walks through everything in here, including what is inside components. `false`: it was too much. */
function eachInside(box: Element, visit: (el: Element) => void): boolean {
  let budget = 3000;
  const search = (root: Element | ShadowRoot) => {
    for (const el of root.querySelectorAll('*')) {
      if ((budget -= 1) < 0) return;
      const inside = shadowOf(el);
      if (inside) search(inside);
      visit(el);
    }
  };
  search(box);
  return budget >= 0;
}

const isLiveButton = (el: Element): boolean => el.matches(FORM_BUTTON) && !el.matches(':disabled') && isSeen(el);

/** Buttons that the person sees in here, including those of components. */
function seenButtons(form: Element): Element[] {
  const found: Element[] = [];
  eachInside(form, (el) => void (isLiveButton(el) && found.push(el)));
  return found;
}

const isGrave = (el: Element): boolean => labelsOf(el).some(isHighImpactClickLabel);

/**
 * Of the form. If any is grave, only those: they are the ones that decide whether the key needs approval.
 */
function visibleButtons(form: Element): Element[] {
  const found = seenButtons(form);
  const grave = found.filter(isGrave);
  return grave.length > 0 ? grave.slice(0, 5) : found.slice(0, 1);
}

const SEARCH_FIELD =
  'input[type="search"], [role="searchbox"], [role="search"] *, [role="combobox"], [aria-autocomplete], [list], [inputmode="search"], [enterkeyhint="search"]';
const SEARCH_WORD = /busc|procur|pesquis|filtr|search|find|filter|^q$/i;
/** More buttons than this and the block is the page, not the box of the field. */
const MAX_BOX_BUTTONS = 6;
/** The same for the whole page, where links count too. */
const MAX_PAGE_CONTROLS = 12;
/** A button that is what Enter does in the field beside it: "Aplicar" of the coupon, "Calcular" of the postcode. */
const OWN_ACTION =
  /^(?:aplic|apply|calcul|consult|verific|verify|valid|check|adicion|add|inclu|inser|envi|send|submit|salv|save|atualiz|update|continu|prox|next|avanc|entrar|log ?in|sign|inscrev|ok$|ir$|go$)/i;

/**
 * What the person takes for a button. Without a form there are also links drawn as one and plain blocks with
 * the hand cursor: those count when they say something grave.
 */
function buttonsBeside(box: Element): Element[] | 'too many' {
  const found = new Set<Element>();
  let links = 0;
  const whole = eachInside(box, (el) => {
    if (isLiveButton(el)) return void found.add(el);
    if (isTag(el, 'a')) links += 1;
    if (el.childElementCount > 3 || (el.textContent?.length ?? 0) > 80 || !isHighImpactClickLabel(clean(el.textContent))) return;
    if (closestComposed(el, 'label, select, script, style') || getComputedStyle(el).cursor !== 'pointer' || !isSeen(el)) return;
    const target = closestComposed(el, BUTTON_LIKE) ?? el;
    if (!target.matches(':disabled')) found.add(target);
  });
  const isPage = box.matches('body, main');
  return !whole || found.size > MAX_BOX_BUTTONS || (isPage && found.size + links > MAX_PAGE_CONTROLS) ? 'too many' : [...found];
}

/**
 * Field outside a form: who handles Enter is the page, and what it does is usually what the button of the
 * same box does. Only a grave button counts, and only the one of the field: not the one of each row of a
 * list being filtered, nor the one of a product while the person searches for another.
 */
function graveButtonBeside(field: Element): Element[] {
  const names = [...labelsOf(field), field.getAttribute('name') ?? '', field.id];
  if (field.matches(SEARCH_FIELD) || names.some((name) => SEARCH_WORD.test(name))) return [];
  let level = 0;
  for (let box = parentOf(field); box && level < 10 && !box.matches('html, header, nav'); box = parentOf(box)) {
    // A block with only one thing inside is that thing.
    if (box.childElementCount === 1 && !shadowOf(box)) continue;
    level += 1;
    const found = buttonsBeside(box);
    if (found === 'too many') return [];
    const grave = found.filter((button) => isGrave(button) && !removesRow(button, box));
    const own = grave.filter((button) => !isInOtherRow(button, field, box));
    if (own.length > 0) return own;
    // A table or a list also serves to line up a form: the button is alone in its row, not one per record.
    const lone = grave.filter((button) => !labelsOf(button).some(isRemovalLabel));
    if (lone.length === 1) return lone;
    if (found.some((button) => isOwnAction(button) || removesRow(button, box))) return [];
  }
  return [];
}

const isOwnAction = (button: Element): boolean =>
  labelsOf(button).some((label) => OWN_ACTION.test(label.normalize('NFD').replace(/\p{M}/gu, '').trim()));

/** "Excluir" in the row of the field, as in a cart: Enter in the quantity does not take the item away. */
function removesRow(button: Element, box: Element): boolean {
  if (!labelsOf(button).filter(isHighImpactClickLabel).every(isRemovalLabel)) return false;
  let row: Element | null = box;
  for (let level = 0; row && level < 3; level += 1, row = parentOf(row)) {
    if (row.matches(ROW) || hasTwin(row, button)) return true;
  }
  return false;
}

function isInOtherRow(button: Element, field: Element, box: Element): boolean {
  for (let cur = parentOf(button); cur && cur !== box; cur = parentOf(cur)) {
    if ((cur.matches(ROW) || hasTwin(cur, button)) && !cur.contains(field)) return true;
  }
  return false;
}

/**
 * What Enter in a form field can activate. The browser uses the first submit button. If the person does not
 * see it, or it has no name, what they understand is going to happen is in the buttons they see.
 */
function submittersOf(form: HTMLFormElement): Element[] {
  const root = form.getRootNode() as Document | ShadowRoot;
  for (const b of root.querySelectorAll('button, input[type="submit"], input[type="image"]')) {
    const btn = b as HTMLButtonElement;
    // The element's `form` respects the form= attribute, which links a button from outside the form.
    if (btn.form !== form || (isTag(btn, 'button') && btn.type !== 'submit')) continue;
    const seen = isSeen(btn);
    if (seen && btn.disabled) return [];
    if (seen && labelsOf(btn).length > 0) return [btn];
    return [...new Set([btn, ...visibleButtons(form)])];
  }
  return visibleButtons(form);
}

/** The marked option in a suggestion list: focus stays in the field, and Enter picks the option. */
function markedOption(el: Element): Element | null {
  const root = el.getRootNode() as Document | ShadowRoot;
  const id = el.getAttribute('aria-activedescendant');
  const option =
    (el as Element & { ariaActiveDescendantElement?: Element | null }).ariaActiveDescendantElement ??
    (id && 'getElementById' in root ? root.getElementById(id) : null);
  return option ? actionableFrom(option) : null;
}

/** Everything the key can activate with focus on this element. */
function activatedBy(el: Element, key: string, withModifier = false): Element[] {
  if (!isActivationKey(key)) return [];
  const isSpace = /^(?: |space|spacebar)$/i.test(key);
  const types = el.matches('input, textarea, [contenteditable]') && !isCheckable(el);
  // The page handles Enter: it may pick the option, submit the form or both.
  const option = isSpace && types ? null : markedOption(el);
  return [...(option ? [option] : []), ...triggeredBy(el, isSpace, withModifier)];
}

function triggeredBy(el: Element, isSpace: boolean, withModifier: boolean): Element[] {
  const button = closestComposed(el, BUTTON_LIKE);
  if (button) return isSpace && isTag(button, 'a') ? [] : [button];
  if (isSpace) return isCheckable(el) ? [el] : [];
  const submits =
    isTag(el, 'input') || isTag(el, 'select') || (isTag(el, 'textarea') && withModifier);
  // A component field is in shadow DOM and does not know which form it belongs to.
  const form = submits ? ((el as HTMLInputElement).form ?? closestComposed(el, 'form')) : null;
  if (form) return submittersOf(form as HTMLFormElement);
  if (submits) return graveButtonBeside(el);
  // An ordinary element with focus (tabindex) reacts to the key by its own label.
  return el.matches('input, select, textarea, [contenteditable]') || el === document.body ? [] : [el];
}

/** Adds to the snapshot what the key would activate. */
function withActivation(info: TargetInfo, activated: Element[]): TargetInfo {
  const parts = activated.map((el) => describe(el, el, receiversOf(el)));
  const main = parts.find((part) => part.labels.some(isHighImpactClickLabel)) ?? parts[0];
  return {
    ...info,
    place: main?.place,
    activation: [...new Set(parts.flatMap((part) => part.labels))],
    fingerprint: ['key', info.fingerprint, ...parts.map((part) => part.fingerprint)].join('\n'),
  };
}

function inspectKey(key: string, withModifier: boolean): TargetInfo {
  const hit = focused();
  if (!hit || !isActivationKey(key)) return EMPTY;
  if (hit.opaque) return opaqueFrame(hit.el);
  return withActivation(describe(hit.el), activatedBy(hit.el, key, withModifier));
}

export interface GuardStep {
  action: string;
  pressEnter?: boolean;
}

/** The element as the target of a click: what counts is what actually reacts to it. */
function inspectClick(el: Element): TargetInfo {
  if (descend(el, () => null)?.opaque) return opaqueFrame(el);
  return describeClick(el);
}

function inspectStep(el: Element, step: GuardStep): TargetInfo {
  if (step.action === 'click' || (step.action === 'check' && !isBox(el))) return inspectClick(el);
  if (descend(el, () => null)?.opaque) return opaqueFrame(el);
  const info = describe(el);
  // In "type" Enter is a real key, judged separately by judgeKey.
  if (!step.pressEnter || step.action === 'type') return info;
  return withActivation(info, activatedBy(el, 'Enter'));
}

export interface BlockedTarget {
  intent: Intent;
  target: TargetInfo;
}

/** 'ok' spelled out: an error on the page would return empty, and empty must not look like permission. */
function judge(
  intent: Intent,
  target: TargetInfo,
  approved: readonly string[],
  /** The action comes right after, with no other check to block it. */
  acting = true
): BlockedTarget | 'ok' {
  const isApproved = approved.includes(target.fingerprint);
  const asks = needsApproval(intent, target, approved);
  if (isApproved) mark(target, { asked: false, ...(acting ? { spent: true } : {}) });
  else mark(target, { spent: false, ...(asks ? { asked: true } : {}) });
  return asks ? { intent, target } : 'ok';
}

/** Start of a new request: the approval that comes from it has not been used yet. */
function fresh<A extends unknown[]>(inspect: (...args: A) => TargetInfo): (...args: A) => TargetInfo {
  return (...args) => {
    const target = inspect(...args);
    mark(target, { spent: false, asked: true });
    return target;
  };
}

/** Clicking this element runs a `javascript:` address. */
function runsScriptUrl(el: Element): boolean {
  const target = actionableFrom(el);
  const button = target as HTMLButtonElement;
  const submits = button.form && /^(?:submit|image)$/.test(button.type);
  const url = submits
    ? button.getAttribute('formaction') || button.form!.getAttribute('action')
    : target.getAttribute('href');
  if (!url) return false;
  try {
    const parsed = new URL(url, document.baseURI);
    // `javascript:void(0)` does nothing: what acts is the page's click listener.
    return (
      parsed.protocol === 'javascript:' &&
      !/^(?:\s|;|void|\(|\)|0|%20)*$/.test(parsed.href.slice('javascript:'.length))
    );
  } catch {
    return false;
  }
}

const centerOf = (box: DOMRect): { x: number; y: number } => ({
  x: Math.round(box.left + box.width / 2),
  y: Math.round(box.top + box.height / 2),
});

/**
 * A page component can replace its own `click()` with a forward to the inner button. From here, in the
 * isolated world, that replacement is not seen: the click would land on the component and nothing would
 * happen.
 */
const hasOwnClick = (el: Element): boolean =>
  (el.localName.includes('-') || el.hasAttribute('is')) && (el.matches(':defined') || shadowOf(el) !== null);

/** Where the mouse hits the element, or `null` if it is covered or does not show. */
function mousePoint(el: Element): { x: number; y: number } | null {
  // The component may be wider than the button, or not even have its own box (`display: contents`).
  const shown = innerButton(el) ?? el;
  const hits = (): { x: number; y: number } | null => {
    for (const box of [shown.getBoundingClientRect(), ...shown.getClientRects()]) {
      const point = centerOf(box);
      const hit = box.width > 0 && box.height > 0 ? elementAt(point.x, point.y) : null;
      for (let cur = hit?.el ?? null; cur; cur = parentOf(cur)) if (cur === el) return point;
    }
    return null;
  };
  const point = hits();
  if (point || shown === el) return point;
  shown.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  return hits();
}

function press(el: Element): void {
  if (typeof (el as HTMLElement).click === 'function') return (el as HTMLElement).click();
  const { x, y } = centerOf(el.getBoundingClientRect());
  el.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y })
  );
}

/** Allowed click that only the real mouse can give, and where. `null`: not even it reaches. */
export interface NeedsMouse {
  mouse: { x: number; y: number } | null;
}

/** Query about the element: the step's action, a click that is going to be given, or the click itself. */
type Question = 'step' | 'look' | 'click';

let armed: {
  step: GuardStep;
  approved: string[];
  types: string[];
  listener: (event: Event) => void;
} | null = null;
let blocked: BlockedTarget | NeedsMouse | null = null;

function disarm(): void {
  if (armed) for (const type of armed.types) window.removeEventListener(type, armed.listener, true);
  armed = null;
  blocked = null;
}

/**
 * Answers whether it may; on 'click', the guard is the one that clicks. The reason for a no stays in
 * `blocked`.
 */
function allows(el: Element, question: Question = 'step'): boolean {
  if (!armed) return false;
  const { step, approved } = armed;
  const box = step.action !== 'click' && isBox(el);
  const asClick = question !== 'step' && !box;
  const target = asClick ? inspectClick(el) : inspectStep(el, step);
  const intent = asClick ? 'click' : intentOf(step.action, target);
  const verdict = judge(intent, target, approved, question === 'click');
  if (verdict !== 'ok') {
    blocked = verdict;
    return false;
  }
  if (question === 'step') return true;
  // A click given from here, from the isolated world, does not run a `javascript:` address or a replaced
  // `click()`.
  if (runsScriptUrl(el) || hasOwnClick(el)) {
    blocked = { mouse: mousePoint(el) };
    return false;
  }
  if (question === 'click') press(el);
  return true;
}

/**
 * Gets the next step's check ready. The code that acts runs in the page world and, to activate an element,
 * fires on it an event with the name drawn here. The event is synchronous: between the check and the click
 * no page code runs.
 *
 * The click is given here, not by whoever asked: the page can replace `dispatchEvent` and answer "allowed"
 * in place of the guard, but that way all it achieves is that nobody clicks. Without an answer
 * (preventDefault), whoever acts has to give up.
 */
function arm(token: string, step: GuardStep, approved: string[]): void {
  disarm();
  const questions = new Map<string, Question>([
    [token, 'step'],
    [`${token}-look`, 'look'],
    [`${token}-click`, 'click'],
  ]);
  const listener = (event: Event) => {
    const el = event.composedPath()[0];
    if (el instanceof Element && allows(el, questions.get(event.type))) event.preventDefault();
  };
  armed = { step, approved, types: [...questions.keys()], listener };
  for (const type of armed.types) window.addEventListener(type, listener, true);
}

/** What identifies an element that got a reference, to find it if the page redraws it. */
interface Trace {
  selector: string;
  /** Type, name, placeholder, label and destination together. Empty: nothing in it sets it apart. */
  key: string;
  name: string;
  field: boolean;
  /** Text of the row, card or field block it is in: says which record it belongs to. */
  record: string;
  /**
   * How many identical ones there were in the same record, or on the page if there is no record, and the
   * position among them.
   */
  twins: number;
  nth: number;
  /** Of a field: it was the only one with the same key and the only one with the same name on the page. */
  onlyKey: boolean;
  onlyName: boolean;
  root: WeakRef<Document | ShadowRoot>;
  /** In shadow DOM, the component that hosts it. */
  host: Trace | null;
}
const traces = new Map<string, Trace>();

/**
 * Queries repeated for each row of a read. They hold until it ends, while the page has no way to change.
 */
let memo = new Map<unknown, Map<string, unknown>>();
function once<T>(about: Node, name: string, compute: () => T): T {
  if (memo.size === 0) queueMicrotask(() => { memo = new Map(); });
  const known = memo.get(about) ?? new Map<string, unknown>();
  memo.set(about, known);
  if (!known.has(name)) known.set(name, compute());
  return known.get(name) as T;
}

/** Decoration tags, too common on the page: only told apart together with the class. */
const PLAIN_BOX = /^(?:div|span|p|td|section|article)$/;

/** Same tag and same role. */
function kindSelector(el: Element): string {
  const tag = CSS.escape(el.localName);
  const role = el.getAttribute('role');
  if (role) return `${tag}[role="${CSS.escape(role)}"]`;
  return PLAIN_BOX.test(el.localName) ? tag + [...el.classList].map((c) => `.${CSS.escape(c)}`).join('') : tag;
}

/**
 * Text of a field's <label>. `input.labels` walks the whole document for each field: on a table of 1,500
 * rows, the first read went from 90 to 500 ms.
 */
function labelText(el: Element): string {
  const root = el.getRootNode() as Document | ShadowRoot;
  if (!('querySelectorAll' in root)) return '';
  return once(root, 'labels', () => {
    const texts = new Map<Element, string>();
    for (const label of root.querySelectorAll('label')) {
      if (label.control) texts.set(label.control, `${texts.get(label.control) ?? ''} ${label.textContent}`);
    }
    return texts;
  }).get(el) ?? '';
}

/** Without measuring the page: runs for each row of a read. Never leaves here. */
function traceKey(el: Element): string {
  const label = isField(el)
    ? el.getAttribute('aria-label') || labelledBy(el) || labelText(el)
    : el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.querySelector('img[alt]')?.getAttribute('alt');
  const known = [
    el.getAttribute('name'),
    el.getAttribute('placeholder'),
    clean(label).slice(0, 120),
    el.getAttribute('href'),
  ].map((part) => part || '');
  return known.some(Boolean) ? [inputType(el), ...known].join('\n') : '';
}

/** Row, or block with an identical one next to it, that says more than the element itself. */
function recordOf(el: Element): Element | null {
  if (el.matches(ROW)) return el;
  const own = isField(el) ? '' : clean(el.textContent);
  for (let box = el.parentElement, i = 0; box && i < 8; box = box.parentElement, i += 1) {
    if (box.matches(PAGE_PART)) return null;
    const twin = [box.previousElementSibling, box.nextElementSibling].some(
      (side) => side?.localName === box?.localName && side?.className === box?.className
    );
    if ((twin || box.matches(ROW)) && clean(box.textContent) !== own) return box;
  }
  return null;
}
const recordText = (box: Element | null): string => clean(box?.textContent).slice(0, 300);

const inputsOf = (scope: Document | ShadowRoot | Element, selector: string, type: string): Element[] =>
  [...scope.querySelectorAll(selector)].filter((el) => inputType(el) === type);

function traceOf(el: Element): Trace {
  const root = el.getRootNode() as Document | ShadowRoot;
  const selector = kindSelector(el);
  const type = inputType(el);
  const key = traceKey(el);
  const name = el.getAttribute('name') || '';
  const field = isField(el);
  const box = recordOf(el);
  const record = recordText(box);
  /**
   * How many of each key the page has. Expensive on a large page: only for fields and for those without a
   * record.
   */
  const inPage = (): Map<string, Element[]> => once(root, `${selector} ${type}`, () => {
    const groups = new Map<string, Element[]>();
    for (const other of inputsOf(root, selector, type)) {
      const same = groups.get(traceKey(other));
      if (same) same.push(other);
      else groups.set(traceKey(other), [other]);
    }
    return groups;
  });
  let twins = [el];
  let records = 1;
  if (box && box !== el) twins = inputsOf(box, selector, type).filter((other) => traceKey(other) === key);
  else if (!box) twins = inPage().get(key) ?? [];
  if (box?.parentElement) {
    // Two rows with the same text: there is no way to know which one the element was from.
    const parent = box.parentElement;
    records = once(parent, 'records', () => {
      const count = new Map<string, number>();
      for (const side of parent.children) count.set(side.textContent || '', (count.get(side.textContent || '') ?? 0) + 1);
      return count;
    }).get(box.textContent || '') ?? 1;
  }
  return {
    selector, key, name, field, record,
    twins: records === 1 ? twins.length : 0,
    nth: twins.indexOf(el),
    onlyKey: field && inPage().get(key)?.length === 1,
    onlyName: field && name !== '' && once(root, `name ${name}`, () => root.querySelectorAll(`[name="${CSS.escape(name)}"]`).length) === 1,
    root: new WeakRef(root),
    host: 'host' in root ? traceOf(root.host) : null,
  };
}

/**
 * The same element after being redrawn. A similar one will not do: in a list, the "Abrir" of the next row
 * opens another record. When in doubt returns null, and the agent reads the page again.
 */
function findAgain(trace: Trace): Element | null {
  let root = trace.root.deref();
  if (trace.host) {
    const known = root && (root as ShadowRoot).host;
    // The component is still on the page, but may have started showing another record.
    if (known?.isConnected && recordText(recordOf(known)) !== trace.host.record) return null;
    if (!known?.isConnected) {
      const host = findAgain(trace.host);
      root = (host && shadowOf(host)) ?? undefined;
    }
  }
  const found = root ? pickAgain(trace, root) : null;
  if (!found || inputType(found) === 'file') return found;
  return found.checkVisibility({ visibilityProperty: true }) && areaOf(found) > 0 ? found : null;
}

function pickAgain(trace: Trace, root: Document | ShadowRoot): Element | null {
  if (!trace.key) return null;
  const type = trace.key.slice(0, trace.key.indexOf('\n'));
  const now = inputsOf(root, trace.selector, type);
  const same = now.filter((el) => traceKey(el) === trace.key);
  const here = same.filter((el) => recordText(recordOf(el)) === trace.record);
  if (here.length > 0) {
    if (here.length !== trace.twins) return null;
    // Among identical buttons, position proves nothing; among fields, it is what the person also uses.
    return here.length === 1 || trace.field ? (here[trace.nth] ?? null) : null;
  }
  if (!trace.field) return null;
  // An error notice appears around a field, and the label gains an asterisk. If it was and still is the
  // only one like that on the page, it is the one.
  if (same.length > 0) return trace.onlyKey && same.length === 1 ? same[0]! : null;
  const named = trace.onlyName ? now.filter((el) => el.getAttribute('name') === trace.name) : [];
  return named.length === 1 ? named[0]! : null;
}

/** Field of the date step in progress. */
let dateField: WeakRef<Element> | undefined;
const withDateField = <T>(read: (el: Element) => T): T | { error: string } => {
  const el = dateField?.deref();
  return el?.isConnected ? read(el) : { error: 'The date field left the page. Read the page and try again.' };
};

const guard = {
  secretKind,
  holdDateField(el: Element): void {
    dateField = new WeakRef(el);
  },
  planDate: (iso: string) => withDateField((el) => planDate(el, iso)),
  calendarStep: (iso: string) => withDateField((el) => calendarStep(el, iso)),
  // What was not passed arrives here as null.
  readDate: (iso: string, written?: string | null) =>
    withDateField((el) => {
      const read = readDate(el, iso, written ?? undefined);
      return secretKind(el) && read.shown ? { ...read, shown: '***' } : read;
    }),
  rememberRef(ref: string, el: Element): void {
    traces.set(ref, traceOf(el));
  },
  forgetRef(ref: string): void {
    traces.delete(ref);
  },
  /** Has something inside that no page selector reaches. */
  hidesContent: (el: Element): boolean => shadowOf(el) !== el.shadowRoot,
  recoverRef(ref: string): Element | null {
    const trace = traces.get(ref);
    return trace ? findAgain(trace) : null;
  },
  /** Value of a field for reading: a secret becomes "***". */
  valueOf(el: Element): string {
    const value = 'value' in el ? String((el as HTMLInputElement).value ?? '') : '';
    return value && secretKind(el) ? '***' : value;
  },
  /** Text of an element for reading, without the content of any secret field inside it. */
  textOf(el: Element): string {
    let text = (el as HTMLElement).innerText || el.textContent || '';
    if (text && secretKind(el)) return '***';
    // The content of a <textarea> is a text node: it shows up when the block has no other visible text, or
    // is hidden.
    for (const area of el.querySelectorAll('textarea')) {
      const inside = (area.textContent || '').trim();
      if (inside && secretKind(area)) text = text.split(inside).join('***');
    }
    return text;
  },
  attribute(el: Element, name: string): string {
    const raw = el.getAttribute(name) || '';
    if (!raw || !secretKind(el)) return raw;
    return /value/i.test(name) || raw === (el as HTMLInputElement).value ? '***' : raw;
  },
  settle,
  inspectStep: fresh(inspectStep),
  inspectPoint: fresh(inspectPoint),
  inspectFocus: fresh(inspectFocus),
  inspectKey: fresh(inspectKey),
  arm,
  disarm,
  allows,
  takeBlocked(): BlockedTarget | NeedsMouse | null {
    const last = blocked;
    blocked = null;
    return last;
  },
  /** Mouse click at the position: 'ok', or the target that needs approval. */
  judgePoint(x: number, y: number, extraLabels: string[], approved: string[]): BlockedTarget | 'ok' {
    const target = inspectPoint(x, y);
    return judge('click', { ...target, labels: [...extraLabels, ...target.labels] }, approved);
  },
  judgeTyping(extraLabels: string[], approved: string[]): BlockedTarget | 'ok' {
    const target = inspectFocus();
    return judge('fill', { ...target, labels: [...extraLabels, ...target.labels] }, approved);
  },
  judgeKey(key: string, withModifier: boolean, approved: string[]): BlockedTarget | 'ok' {
    return judge('key', inspectKey(key, withModifier), approved);
  },
};

export type PageGuard = typeof guard;

(globalThis as { __levitateGuard?: PageGuard }).__levitateGuard ??= guard;
