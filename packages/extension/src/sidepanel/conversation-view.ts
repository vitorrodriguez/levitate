/** The conversation on screen. Rebuilds only what changed, at most once per animation frame. */
import { countActions, stepRows, type ActionStep } from '@agy-chrome/shared';
import {
  currentStep,
  endedRefused,
  trailRows,
  type ChatMessage,
  type ChatPatch,
  type ChatTurn,
  type Conversation,
} from '../shared/conversation.js';
import { texts } from '../shared/texts.js';
import { MarkdownView } from './markdown.js';

/** A quick step stays visible at least this long; without it, it would only flicker. */
const STEP_MIN_MS = 450;
/** With the panel hidden Chrome gives no animation frames: the text cannot wait for one. */
const HIDDEN_FRAME_MS = 250;
/** How many finished steps stay in sight behind the current one. */
const TRAIL = 3;
/** A line arriving sooner than this after the one before is shown at once: fading in, it would leave a hole. */
const QUICK_LINE_MS = 200;
/** From this size on, a request is a text, not a title. */
const LONG_REQUEST = 140;
/** Distance from the end at which the person is still following. */
const NEAR_END_PX = 24;

function icon(className: string, size: number, path: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);
  const line = document.createElementNS(ns, 'path');
  for (const [name, value] of Object.entries({
    d: path,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.7',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  })) {
    line.setAttribute(name, value);
  }
  svg.append(line);
  return svg;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

/** What is happening in a reply in progress, and the position in the batch if any. */
function liveStatus(message: ChatMessage, turn: ChatTurn, lingering: ActionStep | undefined): [string, string?] {
  const step = currentStep(message) ?? (turn.writing ? undefined : lingering);
  if (step) return texts.step.now(step);
  return [turn.writing ? texts.status.writing : texts.status.thinking];
}

const endStatus = (message: ChatMessage): string =>
  endedRefused(message)
    ? texts.status.notApproved
    : texts.status.summary(countActions(message.steps), message.durationMs);

function stepLine(row: { state: string }, text: string): HTMLElement {
  const line = element('div', 'step-row');
  line.append(element('span', `step-row-dot ${row.state}`), element('span', 'step-row-text', text));
  return line;
}

/** The steps of a reply: one line with the status, which opens the list. */
class StepsView {
  readonly element = element('div', 'steps-disclosure');
  private readonly toggle = element('button', 'steps-toggle');
  private readonly what = element('span', 'steps-what');
  private readonly place = element('span', 'steps-place');
  private readonly label = element('span', 'steps-label');
  private readonly chevron = icon('steps-chevron', 13, 'M6 3.5L10.5 8L6 12.5');
  private readonly list = element('div', 'steps-panel');
  /** The last finished steps, only while the work goes on and the whole list is closed. */
  private readonly trail = element('div', 'steps-trail');
  private readonly trailRows = new Map<string, HTMLElement>();
  private lastLine = 0;
  private open = false;

  constructor(id: string, onToggle: () => void) {
    this.list.id = `steps-${id}`;
    this.list.classList.add('hidden');
    this.toggle.type = 'button';
    this.toggle.setAttribute('aria-expanded', 'false');
    this.toggle.setAttribute('aria-controls', this.list.id);
    this.label.append(this.what, this.place);
    this.toggle.append(element('span', 'steps-marker'), this.label, this.chevron);
    // The button says the same thing as the list; read twice, it would only be in the way.
    this.trail.setAttribute('aria-hidden', 'true');
    this.element.append(this.trail, this.toggle, this.list);
    this.toggle.addEventListener('click', () => {
      this.open = !this.open;
      this.toggle.setAttribute('aria-expanded', String(this.open));
      this.chevron.classList.toggle('open', this.open);
      this.list.classList.toggle('hidden', !this.open);
      this.trail.classList.toggle('hidden', this.open);
      onToggle();
    });
  }

  get isOpen(): boolean {
    return this.open;
  }

  setStatus([what, place = '']: [string, string?], live: boolean): void {
    if (this.what.textContent !== what) this.what.textContent = what;
    const position = place && ` · ${place}`;
    if (this.place.textContent !== position) this.place.textContent = position;
    this.element.classList.toggle('live', live);
    if (!live && this.trailRows.size > 0) {
      this.trailRows.clear();
      this.trail.replaceChildren();
    }
  }

  /** Adds only what is new, so that the line grows instead of blinking. */
  setTrail(steps: readonly ActionStep[], liveId?: string): void {
    const done = trailRows(steps, liveId).slice(-TRAIL);
    const keys = new Set(done.map(({ key }) => key));
    for (const [key, line] of this.trailRows) {
      if (keys.has(key)) continue;
      line.remove();
      this.trailRows.delete(key);
    }
    for (const { key, row } of done) {
      const text = texts.step.row(row);
      const known = this.trailRows.get(key);
      if (known) {
        if (known.lastElementChild!.textContent !== text) known.lastElementChild!.textContent = text;
        continue;
      }
      const line = stepLine(row, text);
      const now = performance.now();
      if (now - this.lastLine >= QUICK_LINE_MS) line.classList.add('new');
      // The one before may still be fading in above this one.
      else for (const before of this.trailRows.values()) before.classList.remove('new');
      this.lastLine = now;
      this.trail.append(line);
      this.trailRows.set(key, line);
    }
  }

  setRows(steps: readonly ActionStep[]): void {
    const rows = steps.flatMap((step) => {
      const lines = stepRows(step).map((row) => stepLine(row, texts.step.row(row)));
      // The time of a batch is of the whole of it: beside one line it would read as that line's.
      if (step.ms !== undefined && !step.parts) lines.at(-1)?.append(element('span', 'step-row-time', texts.status.took(step.ms)));
      return lines;
    });
    if (rows.length === 0) rows.push(element('div', 'step-row', texts.status.noSteps));
    this.list.replaceChildren(...rows);
  }
}

class MessageView {
  readonly element: HTMLElement;
  private steps: StepsView | null = null;
  private body: MarkdownView | null = null;
  private stopped: HTMLElement | null = null;
  private shownSteps: readonly ActionStep[] | null = null;
  /** Last step that changed, so the status does not flicker. */
  private lingering: { step: ActionStep; until: number } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private message: ChatMessage,
    private readonly actions: { onOpenLink: (url: string) => void; onToggle: () => void; onDue: () => void }
  ) {
    this.element = element('div', `msg ${message.role}`);
  }

  get role(): string {
    return this.message.role;
  }

  noteStep(step: ActionStep): void {
    this.lingering = { step, until: performance.now() + STEP_MIN_MS };
    clearTimeout(this.timer);
    this.timer = setTimeout(this.actions.onDue, STEP_MIN_MS + 10);
  }

  render(message: ChatMessage, turn: ChatTurn | null): void {
    this.message = message;
    if (message.role !== 'assistant') {
      if (this.element.textContent !== message.text) this.element.textContent = message.text;
      this.element.classList.toggle('long', message.text.length > LONG_REQUEST || message.text.includes('\n'));
      return;
    }
    if (turn || message.steps.length > 0) {
      this.renderSteps(message, turn);
    } else {
      this.steps?.element.remove();
      this.steps = null;
    }
    if (message.text) {
      if (!this.body) {
        this.body = new MarkdownView(this.actions.onOpenLink);
        this.element.append(this.body.element);
      }
      this.body.set(message.text);
    }
    // At the end, where the person is looking, and not in the status, which may have stayed up there.
    if (message.stopped && !this.stopped) {
      this.stopped = element('div', 'msg-stopped', texts.status.stopped);
      this.element.append(this.stopped);
    }
  }

  private renderSteps(message: ChatMessage, turn: ChatTurn | null): void {
    if (!this.steps) {
      this.steps = new StepsView(message.id, () => {
        this.renderRows();
        this.actions.onToggle();
      });
      this.element.prepend(this.steps.element);
    }
    const lingering = this.lingering && this.lingering.until > performance.now() ? this.lingering.step : undefined;
    this.steps.setStatus(turn ? liveStatus(message, turn, lingering) : [endStatus(message)], Boolean(turn));
    // Same condition as `liveStatus`: the step is over and is still the one on the live line.
    const held = turn && !turn.writing && !currentStep(message) ? lingering : undefined;
    if (turn) this.steps.setTrail(message.steps, held?.id);
    this.renderRows();
  }

  private renderRows(): void {
    if (!this.steps?.isOpen) return;
    const { steps } = this.message;
    // Each step that changes is another object.
    if (this.shownSteps?.length === steps.length && this.shownSteps.every((step, i) => step === steps[i])) return;
    this.shownSteps = [...steps];
    this.steps.setRows(steps);
  }
}

export class ConversationView {
  private conversation: Conversation | null = null;
  private readonly views = new Map<string, MessageView>();
  private readonly changed = new Set<string>();
  private readonly jump = element('button', 'jump-to-end hidden');
  /** Read aloud: only the start, waiting for approval and the end. */
  private readonly announcer = element('div', 'visually-hidden');
  private notice: HTMLElement | null = null;
  private scheduled = false;
  /** The person is at the end: the screen follows the text. */
  private following = true;
  private last = { top: 0, height: 0, view: 0 };
  /** Where the conversation starts on the panel: the notice of an outside agent pushes it down. */
  private start = 0;
  /**
   * Whoever is at the end stays at the end when the message box grows, a card appears or an old message,
   * which is only measured near the screen, changes height.
   */
  private readonly sizes = new ResizeObserver(() => this.keepPlace());

  constructor(
    private readonly scroller: HTMLElement,
    private readonly hero: HTMLElement,
    private readonly onOpenLink: (url: string) => void
  ) {
    scroller.setAttribute('role', 'log');
    scroller.setAttribute('aria-live', 'off');
    scroller.setAttribute('aria-label', texts.chat.log);
    scroller.tabIndex = 0;
    this.announcer.setAttribute('role', 'status');
    this.jump.type = 'button';
    this.jump.append(icon('', 13, 'M8 3v10M3.8 8.8L8 13l4.2-4.2'), texts.chat.jumpToEnd);
    this.jump.addEventListener('click', () => {
      this.follow();
      this.scroller.focus({ preventScroll: true });
    });
    const dock = element('div', 'jump-dock');
    dock.append(this.jump);
    scroller.after(dock, this.announcer);
    scroller.addEventListener('scroll', () => this.measure(), { passive: true });
    this.sizes.observe(scroller);
  }

  /** Shows a whole conversation. The same conversation again only rebuilds what changed. */
  show(conversation: Conversation): void {
    if (this.conversation?.id !== conversation.id) {
      this.views.clear();
      this.scroller.replaceChildren();
      this.following = true;
    }
    this.conversation = conversation;
    const ids = new Set(conversation.messages.map((message) => message.id));
    for (const [id, view] of this.views) {
      if (ids.has(id)) continue;
      view.element.remove();
      this.views.delete(id);
    }
    for (const id of ids) this.changed.add(id);
    this.draw();
  }

  /** The shown conversation has already received `patch`; it remains to draw. */
  patched(patch: ChatPatch): void {
    const { turn } = this.conversation!;
    for (const message of patch.messages ?? []) this.changed.add(message.id);
    if (turn) this.changed.add(turn.id);
    if (patch.step && turn) {
      this.views.get(turn.id)?.noteStep(patch.step);
      if (patch.step.state === 'waiting') this.announce(texts.step.now(patch.step)[0]);
    }
    if (patch.turn) {
      this.notice?.remove();
      this.announce(texts.status.thinking);
    }
    const last = patch.messages?.at(-1);
    if (patch.turn === null && last) {
      if (last.role === 'error') this.announce(last.text);
      else this.announce(last.stopped ? texts.status.stopped : endStatus(last));
    }
    this.schedule();
  }

  /** Notice that is not part of the conversation and is not stored. */
  note(text: string): void {
    this.notice?.remove();
    this.notice = element('div', 'msg error', text);
    this.scroller.append(this.notice);
    this.follow();
    this.announce(text);
  }

  /** Goes to the end and resumes following. */
  follow(): void {
    this.following = true;
    this.keepPlace();
  }

  private announce(text: string): void {
    this.announcer.textContent = text;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    const run = (): void => {
      if (!this.scheduled) return;
      this.scheduled = false;
      this.draw();
    };
    requestAnimationFrame(run);
    if (document.hidden) setTimeout(run, HIDDEN_FRAME_MS);
  }

  private draw(): void {
    const { conversation } = this;
    if (!conversation) return;
    if (conversation.messages.length === 0) {
      if (!this.hero.isConnected) this.scroller.append(this.hero);
    } else {
      this.hero.remove();
    }
    if (this.changed.size > 0) {
      for (const message of conversation.messages) {
        if (this.changed.has(message.id)) this.drawMessage(message, conversation.turn);
      }
      this.changed.clear();
    }
    this.keepPlace();
  }

  private drawMessage(message: ChatMessage, turn: ChatTurn | null): void {
    const known = this.views.get(message.id);
    let view = known;
    if (!view || view.role !== message.role) {
      view = new MessageView(message, {
        onOpenLink: this.onOpenLink,
        onToggle: () => this.stayHere(),
        onDue: () => {
          this.changed.add(message.id);
          this.schedule();
        },
      });
      if (known) known.element.replaceWith(view.element);
      else this.scroller.append(view.element);
      this.views.set(message.id, view);
      this.sizes.observe(view.element);
    }
    view.render(message, turn?.id === message.id ? turn : null);
  }

  private keepPlace(): void {
    const { offsetTop, clientHeight, scrollHeight } = this.scroller;
    if (this.following) this.scroller.scrollTop = scrollHeight;
    // Whoever is reading in the middle keeps the line under their eyes. Writes only when it moved: any writing
    // turns off the correction Chrome itself makes when a message above is measured.
    else if (clientHeight > 0 && offsetTop !== this.start) this.scroller.scrollTop += offsetTop - this.start;
    if (clientHeight > 0) this.start = offsetTop;
    this.measure();
  }

  /**
   * Whoever is at the end only stops following if they scroll up, even a little: otherwise reading becomes
   * a tug of war. New text or a narrower panel increase the distance without anyone scrolling.
   */
  private measure(): void {
    const { scrollHeight, clientHeight, scrollTop } = this.scroller;
    const distance = scrollHeight - clientHeight - scrollTop;
    const shrank = scrollHeight < this.last.height || clientHeight > this.last.view;
    const wentUp = scrollTop < this.last.top && !shrank;
    this.following = this.following ? !wentUp || distance < 2 : distance < NEAR_END_PX;
    this.last = { top: scrollTop, height: scrollHeight, view: clientHeight };
    this.jump.classList.toggle('hidden', this.following);
  }

  /** The person opened or closed the step list: what they opened has to stay where it is. */
  private stayHere(): void {
    const { scrollHeight, clientHeight, scrollTop } = this.scroller;
    this.following = scrollHeight - clientHeight - scrollTop < NEAR_END_PX;
    this.measure();
  }
}
