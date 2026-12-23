/**
 * Outside agent in the panel: the notice while it works, its line in the conversation list and the screen
 * that shows what it did. It is not a conversation: it has no message box, nothing is stored, and the only
 * button is stop, which later serves to let it continue.
 */
import { stepRows, type ActionStep, type GroupTabInfo } from '@agy-chrome/shared';
import { texts } from '../shared/texts.js';
import type { AgentStepsView, AgentSummary } from '../shared/ui-messages.js';
import { button, byId, careful, el, sendToBg } from './dom.js';
import { TabStrip } from './tabs-and-history.js';

/** Between one action and another the agent thinks: only after this silence does it stop being in use. */
const QUIET_MS = 30_000;
/** How long the refusal, or the stop the person has just made, stays visible in the notice. */
const STOPPED_NOTICE_MS = 60_000;
/** The notice does not change sentence faster than it can be read. */
const NOTICE_MS = 450;
/** How long the notice that the button did not work stays visible. */
const FAILED_MS = 6_000;
const MAX_NOTICES = 2;
const NEAR_END_PX = 24;

interface Shown {
  id: string;
  /** As it was the last time the service mentioned it. */
  last: AgentSummary;
  ended: boolean;
  epoch: string;
  rev: number;
  nodes: Map<number, HTMLElement>;
}

export const isWorking = (agent: AgentSummary): boolean => !agent.stopped && (agent.busy || Date.now() - agent.lastAt < QUIET_MS);

/** The sentence, with the name that came from the page isolated in an element of its own. */
function sentence(node: HTMLElement, step: ActionStep): HTMLElement {
  node.replaceChildren(...texts.step.at(step).map((part) => (typeof part === 'string' ? part : el('bdi', '', part.page))));
  return node;
}

function stepNode(step: ActionStep): HTMLElement {
  const group = el('div', 'agent-step');
  for (const row of stepRows(step)) {
    const line = el('div', 'step-row');
    line.append(
      el('span', `step-row-dot ${row.state}`),
      sentence(el('span', 'step-row-text'), { ...row, id: '', host: step.host })
    );
    group.append(line);
  }
  return group;
}

export function createAgents(deps: {
  onSelectTab: (tabId: number) => void;
  /** Shows the conversation list, where all the sessions are. */
  onSeeAll: () => void;
  /** The session screen opened or closed. */
  onToggle: (open: boolean) => void;
}) {
  const t = texts.agents;
  const stage = document.querySelector<HTMLElement>('.chat-stage')!;
  const notice = byId('agent-notice');
  const announcer = byId('agent-announcer');
  const list = byId('agent-list');
  const view = byId('agent-view');
  const title = byId('agent-title');
  const state = byId('agent-state');
  const scroller = byId('agent-steps');
  const why = byId('agent-why');
  const stopBtn = byId<HTMLButtonElement>('agent-stop');
  const stopSays = careful(stopBtn);
  const strip = new TabStrip(byId('agent-tabs'), deps.onSelectTab);
  const panel = el('div', 'steps-panel');
  const past = el('p', 'hint hidden');
  scroller.append(past, panel);

  let agents: AgentSummary[] = [];
  let tabs: readonly GroupTabInfo[] = [];
  let connected = false;
  let shown: Shown | null = null;
  let asking = false;
  /** Stopped in this panel recently: the notice confirms and offers to undo. */
  const stoppedAt = new Map<string, number>();
  /** The request that did not reach the service, to say so where the person clicked. */
  let failed: { id: string; at: number } | null = null;
  const announced = new Set<string>();
  const rows = new Map<string, { row: HTMLElement; strong: HTMLElement; now: HTMLElement; act: HTMLButtonElement; says: ReturnType<typeof careful>; key: string }>();
  const cards = new Map<string, { card: HTMLElement; meta: HTMLElement }>();
  const more = button('agent-more hidden', '', () => deps.onSeeAll());
  let drawnAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const find = (id: string): AgentSummary | undefined => agents.find((agent) => agent.id === id);
  const triedAt = (agent: AgentSummary): number => Math.max(agent.refusedAt ?? 0, stoppedAt.get(agent.id) ?? 0);

  const hasFailed = (id: string): boolean => failed?.id === id && Date.now() - failed.at < FAILED_MS;

  async function toggleStop(id: string): Promise<void> {
    const agent = find(id);
    if (!agent) return;
    const stop = !agent.stopped;
    const res = await sendToBg({ type: stop ? 'ui:agent_stop' : 'ui:agent_allow', id }).catch(() => ({ ok: false }));
    failed = res.ok ? null : { id, at: Date.now() };
    if (!res.ok) {
      render(true);
      return;
    }
    if (stop) stoppedAt.set(id, Date.now());
    else stoppedAt.delete(id);
    // The service confirms next; the person does not wait for it.
    agent.stopped = stop;
    render(true);
  }

  // ------------------------------------------------------------------ aviso

  function noticeRow(agent: AgentSummary) {
    let known = rows.get(agent.id);
    if (!known) {
      const open = button('agent-open', '', () => show(agent.id));
      const strong = el('strong');
      const now = el('span', 'agent-now');
      open.append(el('span', 'tab-pill-dot working'), strong, now);
      open.title = t.see(t.name(agent));
      const act = button('btn btn-ghost btn-xs', '', () => void toggleStop(agent.id));
      const row = el('div', 'agent-row');
      row.append(open, act);
      known = { row, strong, now, act, says: careful(act), key: '' };
      rows.set(agent.id, known);
    }
    return known;
  }

  function drawNotice(): void {
    const visible = connected
      ? agents
          .filter((agent) => agent.id !== shown?.id)
          .filter((agent) => (agent.stopped ? Date.now() - triedAt(agent) < STOPPED_NOTICE_MS : agent.step && isWorking(agent)))
      : [];
    // The order is that of the sessions, not of the last action: the line must not run from the pointer.
    const first = visible.slice(0, MAX_NOTICES);
    for (const [id, { row }] of rows) {
      if (first.some((agent) => agent.id === id)) continue;
      row.remove();
      rows.delete(id);
    }
    for (const agent of first) {
      const name = t.name(agent);
      const node = noticeRow(agent);
      const key = JSON.stringify([hasFailed(agent.id), agent.stopped, agent.refusedAt !== undefined, agent.stopped ? null : agent.step]);
      if (key !== node.key) {
        node.key = key;
        node.row.classList.toggle('stopped', agent.stopped);
        node.row.classList.toggle('failed', hasFailed(agent.id));
        node.strong.textContent = agent.stopped ? t.isStopped(name) : t.inUse(name);
        if (hasFailed(agent.id)) node.now.textContent = t.failed;
        else if (agent.stopped) node.now.textContent = agent.refusedAt === undefined ? t.stopped : t.triedAgain;
        else if (agent.step) sentence(node.now, agent.step);
        else node.now.textContent = '';
        node.act.textContent = agent.stopped ? t.allow : t.stop;
        node.act.setAttribute('aria-label', agent.stopped ? t.allowWho(name) : t.stopWho(name));
      }
      if (!node.row.isConnected) notice.append(node.row);
    }
    // Stopping is never late; letting it continue takes the place of Stop, so it waits.
    notice.classList.toggle('hidden', visible.length === 0);
    for (const agent of first) rows.get(agent.id)!.says(String(agent.stopped), agent.stopped ? 'wait' : 'stop');
    more.textContent = t.more(visible.length - first.length);
    more.classList.toggle('hidden', visible.length <= first.length);
    notice.append(more);
    for (const id of announced) if (!visible.some((agent) => agent.id === id)) announced.delete(id);
    // Only the start is read aloud: each action would be too much noise.
    for (const agent of visible) {
      if (announced.has(agent.id)) continue;
      announced.add(agent.id);
      announcer.textContent = agent.stopped ? t.isStopped(t.name(agent)) : t.inUse(t.name(agent));
    }
  }

  // ------------------------------------------------------------------ conversation list

  const status = (agent: AgentSummary): string => {
    if (agent.stopped) return t.stopped;
    if (isWorking(agent)) return t.working;
    const silence = Date.now() - agent.lastAt;
    return t.lastAction(silence < 60_000 ? '' : texts.history.ago(silence));
  };

  function drawList(): void {
    const present = connected ? agents : [];
    for (const [id, { card }] of cards) {
      if (present.some((agent) => agent.id === id)) continue;
      card.remove();
      cards.delete(id);
    }
    for (const agent of present) {
      let known = cards.get(agent.id);
      if (!known) {
        const card = el('div', 'session-card');
        const open = button('session-open', '', () => show(agent.id));
        const meta = el('span', 'session-meta');
        open.append(el('span', 'session-title', t.name(agent)), meta);
        card.append(open);
        known = { card, meta };
        cards.set(agent.id, known);
        list.append(card);
      }
      // The line only breaks between one piece of data and another: "7" and "actions" stay together.
      const text = [status(agent), t.outside, t.actions(agent.actions)].map((part) => part.replaceAll(' ', '\u00a0')).join(' · ');
      if (known.meta.dataset.text === text) continue;
      known.meta.dataset.text = text;
      known.meta.replaceChildren(...(isWorking(agent) ? [el('span', 'tab-pill-dot working')] : []), text);
    }
    list.classList.toggle('hidden', present.length === 0);
  }

  // ------------------------------------------------------------------ session screen

  function drawView(): void {
    if (!shown) return;
    const current = find(shown.id);
    if (current) shown.last = current;
    shown.ended = !current;
    const agent = shown.last;
    const name = t.name(agent);
    title.textContent = name;
    state.textContent = [shown.ended ? t.ended : status(agent), t.actions(agent.actions)].join(' · ');
    why.textContent = hasFailed(agent.id) ? t.failed : shown.ended || !agent.stopped ? t.why : t.whyStopped;
    stopBtn.classList.toggle('hidden', shown.ended);
    stopBtn.classList.toggle('btn-danger', !agent.stopped);
    stopBtn.classList.toggle('btn-ghost', agent.stopped);
    stopBtn.textContent = agent.stopped ? t.allow : t.stop;
    stopBtn.setAttribute('aria-label', agent.stopped ? t.allowWho(name) : t.stopWho(name));
    stopSays(`${agent.id} ${agent.stopped}`, agent.stopped ? 'wait' : 'stop');
    const working = !shown.ended && isWorking(agent);
    scroller.classList.toggle('working', working);
    strip.render(shown.ended ? [] : tabs.filter((tab) => agent.tabs.includes(tab.tabId)), working ? agent.tabId : undefined, working);
  }

  function apply(target: Shown, steps: AgentStepsView): void {
    const atEnd = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < NEAR_END_PX;
    if (steps.epoch !== target.epoch) {
      target.nodes.clear();
      panel.replaceChildren();
    }
    target.epoch = steps.epoch;
    target.rev = steps.rev;
    for (const { n, step } of steps.steps) {
      const node = stepNode(step);
      const old = target.nodes.get(n);
      if (old) old.replaceWith(node);
      else panel.append(node);
      target.nodes.set(n, node);
    }
    for (const [n, node] of target.nodes) {
      if (n >= steps.first) break;
      node.remove();
      target.nodes.delete(n);
    }
    past.textContent = [steps.partial ? t.partial : '', steps.dropped > 0 ? t.dropped(steps.dropped) : ''].filter(Boolean).join(' ');
    past.classList.toggle('hidden', !past.textContent);
    panel.classList.toggle('hidden', target.nodes.size === 0);
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
  }

  /**
   * Fetches what changed. One request at a time: if the agent is faster, the next one brings it all
   * together.
   */
  async function pull(): Promise<void> {
    const target = shown;
    if (!target || asking || target.ended || target.last.rev === target.rev) return;
    asking = true;
    const res = await sendToBg<{ view?: AgentStepsView | null }>({
      type: 'ui:agent_steps',
      id: target.id,
      ...(target.epoch ? { epoch: target.epoch, rev: target.rev } : {}),
    }).catch(() => null);
    asking = false;
    if (res?.view && shown === target) apply(target, res.view);
    else if (shown !== target) void pull();
  }

  function show(id: string): void {
    const agent = find(id);
    if (!agent) return;
    if (shown?.id !== id) {
      shown = { id, last: agent, ended: false, epoch: '', rev: 0, nodes: new Map() };
      panel.replaceChildren();
      panel.classList.add('hidden');
      past.classList.add('hidden');
    }
    stage.classList.add('watching');
    view.classList.remove('hidden');
    deps.onToggle(true);
    render(true);
    byId('agent-back').focus();
  }

  function close(): void {
    if (!shown) return;
    shown = null;
    stage.classList.remove('watching');
    view.classList.add('hidden');
    deps.onToggle(false);
    render(true);
  }

  // ------------------------------------------------------------------ desenho

  /** Draws right away, or as soon as the previous sentence has been visible long enough. */
  function render(now = false): void {
    const wait = drawnAt + NOTICE_MS - performance.now();
    clearTimeout(timer);
    if (!now && wait > 0) {
      timer = setTimeout(render, wait);
      return;
    }
    drawnAt = performance.now();
    drawNotice();
    drawList();
    drawView();
    void pull();
    // "In use", "3 min ago" and the refusal change with the clock, without anyone notifying.
    if (agents.length > 0) timer = setTimeout(() => render(true), 5_000);
  }

  byId('agent-back').addEventListener('click', () => {
    close();
    byId('btn-history').focus();
  });
  stopBtn.addEventListener('click', () => shown && void toggleStop(shown.id));

  return {
    close,
    get isOpen(): boolean {
      return shown !== null;
    },
    /** `list`: `null` while the server has not said which exist, and then what was already known holds. */
    update(list_: AgentSummary[] | null, isConnected = connected, group: readonly GroupTabInfo[] = tabs): void {
      const linkChanged = isConnected !== connected;
      const setChanged = list_ !== null && list_.map((a) => `${a.id}${a.stopped}`).join() !== agents.map((a) => `${a.id}${a.stopped}`).join();
      if (list_) agents = list_;
      connected = isConnected;
      tabs = group;
      render(linkChanged || setChanged);
    },
  };
}
