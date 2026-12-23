/**
 * First use and dropped connection: the three real states (local program, extension, agent), each with what
 * solves it. With everything right, it disappears. With a conversation on screen, it becomes a strip with
 * only the problem.
 */
import { texts } from '../shared/texts.js';
import type { ExtensionStateSnapshot, LinkStatus } from '../shared/ui-messages.js';
import { button, commandLine, el, sendToBg } from './dom.js';

const CLI = 'node packages/bridge/dist/src/cli.js';
/** Starting and connecting take little time: they only show if they take long. */
const PATIENCE_MS = 800;

type Level = 0 | 1 | 2;

interface Row {
  key: 'server' | 'extension' | 'agent';
  level: Level;
  text: string;
  extra: HTMLElement[];
}

export function createSetup(section: HTMLElement, openSettings: () => void) {
  const t = texts.setup;
  let state: ExtensionStateSnapshot | null = null;
  let conversing = false;
  let shown = '';
  let busy = false;
  let failed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let patient = false;

  async function run(type: 'ui:start_server' | 'ui:reconnect' | 'ui:restart_server' | 'ui:reload_extension'): Promise<void> {
    busy = true;
    failed = false;
    render();
    const res = await sendToBg({ type }).catch(() => ({ ok: false }));
    busy = false;
    failed = !res.ok;
    render();
  }

  const action = (label: string, onClick: () => void): HTMLButtonElement => {
    const node = button('btn btn-primary btn-xs', label, onClick);
    node.disabled = busy;
    return node;
  };
  /** The button that solves it sits on the "Copy" line, so the notice takes less height. */
  const instruct = (text: string, command: string, then?: HTMLButtonElement): HTMLElement[] => {
    const line = commandLine(command);
    if (then) line.append(then);
    return [el('p', 'hint', text), line];
  };

  function rows(link: LinkStatus, error: string | null): Row[] {
    const setupNeeded = link.startServer === 'setup_needed';
    const server: Row = { key: 'server', level: 2, text: t.states.server[link.server], extra: [] };
    if (link.server === 'running') server.level = 0;
    else if (link.server === 'starting' || link.server === 'updating') server.level = 1;
    else if (link.server === 'port_busy') {
      server.extra = instruct(t.diagnose, `${CLI} doctor`, action(t.retry, () => void run('ui:reconnect')));
    } else if (link.server === 'outdated') {
      if (link.fix === 'reload') {
        server.extra = [el('p', 'hint', t.reloadHint), action(t.reload, () => void run('ui:reload_extension'))];
      } else if (link.fix === 'restart' && !setupNeeded) {
        const wait = link.serverWorking ? [el('p', 'hint', t.serverWorking)] : [];
        server.extra = [...wait, action(t.restart, () => void run('ui:restart_server'))];
      } else server.extra = instruct(t.update, `${CLI} setup`);
    } else if (setupNeeded) {
      server.extra = instruct(t.install, `${CLI} setup`, action(t.retry, () => void run('ui:start_server')));
    } else server.extra = [action(t.start, () => void run('ui:start_server'))];

    const extension: Row = { key: 'extension', level: 2, text: t.states.extension[link.extension], extra: [] };
    if (link.extension === 'connected') extension.level = 0;
    else if (link.extension === 'connecting') extension.level = 1;
    else if (link.extension === 'no_token') extension.extra = [action(t.openSettings, openSettings)];
    else if (link.extension === 'refused' || link.server === 'running') {
      extension.extra = [action(t.retry, () => void run('ui:reconnect'))];
    } else extension.level = 1;
    if (error === t.otherProfile) {
      extension.level = 2;
      extension.text = t.otherProfile;
      extension.extra = [action(t.retry, () => void run('ui:reconnect'))];
    }

    const agent: Row = { key: 'agent', level: 1, text: t.states.agent[link.agent], extra: [] };
    if (link.agent === 'found') agent.level = 0;
    else if (link.agent === 'missing') {
      agent.level = 2;
      agent.extra = instruct(t.installAgent, 'agy --version', action(t.retry, () => void run('ui:reconnect')));
    }
    return [server, extension, agent];
  }

  function hide(): void {
    shown = '';
    section.classList.add('hidden');
    section.replaceChildren();
    section.parentElement!.classList.remove('setting-up');
  }

  function render(): void {
    if (!state) return;
    const { link, connectionError } = state;
    // Connected and no answer about the agent yet: there is nothing to ask of the person.
    const fine =
      link.server === 'running' && link.extension === 'connected' && link.agent !== 'missing';
    const transient = link.server === 'starting' || link.server === 'updating' || link.extension === 'connecting';
    if (fine) {
      clearTimeout(timer);
      timer = undefined;
      patient = false;
      failed = false;
      return hide();
    }
    if (transient && !patient && !shown) {
      timer ??= setTimeout(() => {
        patient = true;
        render();
      }, PATIENCE_MS);
      return;
    }

    const all = rows(link, connectionError);
    const problem = all.find((row) => row.level === 2) ?? all.find((row) => row.level === 1)!;
    const list = conversing ? [problem] : all;
    const key = JSON.stringify([conversing, busy, failed, list.map((r) => [r.key, r.level, r.text, r.extra.length])]);
    // Rebuilding on each state would take focus from the button.
    if (key === shown) return;
    shown = key;
    const focused = section.contains(document.activeElement);

    // Whoever is switching versions already uses Levitate: "almost ready to start" does not fit.
    const switching = link.server === 'outdated' || link.server === 'updating';
    const heading = el('h2', 'setup-title', switching ? t.versions : conversing ? t.lost : t.title);
    heading.id = 'setup-title';
    const items = el('ul', 'setup-list');
    for (const row of list) {
      const item = el('li', `setup-row level-${row.level}`);
      item.dataset.part = row.key;
      const dot = el('span', 'setup-dot');
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', t.ok[row.level]!);
      const body = el('div', 'setup-body');
      body.append(el('strong', '', t[row.key]), el('p', '', row.text), ...row.extra);
      item.append(dot, body);
      items.append(item);
    }
    section.replaceChildren(heading, items);
    if (failed && !link.serverWorking) section.append(el('p', 'setup-failed', texts.common.failed));
    section.classList.remove('hidden');
    section.classList.toggle('compact', conversing);
    section.parentElement!.classList.toggle('setting-up', !conversing);
    if (focused) section.querySelector<HTMLElement>('.btn-primary:not(:disabled)')?.focus();
  }

  return {
    update(next: ExtensionStateSnapshot): void {
      state = next;
      render();
    },
    /** There are messages on screen: the notice must not cover them. */
    conversation(hasMessages: boolean): void {
      if (hasMessages === conversing) return;
      conversing = hasMessages;
      render();
    },
  };
}

/** Empty state examples: they fill the box and do not send. */
export function renderExamples(box: HTMLElement, use: (text: string) => void): void {
  const list = texts.examples.list.map((text) => button('example', text, () => use(text)));
  box.replaceChildren(el('p', 'hint', texts.examples.title), ...list);
}
