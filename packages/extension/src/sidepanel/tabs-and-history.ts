/** "Tabs in use" strip and conversation list. */
import type { GroupTabInfo } from '@agy-chrome/shared';
import { texts } from '../shared/texts.js';
import { careful } from './dom.js';
import type { ChatSummary } from '../shared/ui-messages.js';

function siteOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Group tabs. Clicking takes the person to the tab and does not switch the conversation. */
export class TabStrip {
  private readonly pills = new Map<number, HTMLButtonElement>();
  private readonly label = document.createElement('span');
  private shown = '';

  constructor(
    private readonly element: HTMLElement,
    private readonly onSelect: (tabId: number) => void
  ) {
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', texts.tabs.label);
    this.label.className = 'tab-strip-label';
    this.label.setAttribute('aria-hidden', 'true');
    this.label.textContent = texts.tabs.label;
  }

  /** `agentTabId`: where this conversation's agent is. */
  render(tabs: readonly GroupTabInfo[], agentTabId: number | undefined, running: boolean): void {
    const state = JSON.stringify([tabs.map((t) => [t.tabId, t.title, t.url, t.active]), agentTabId, running]);
    if (state === this.shown) return;
    this.shown = state;
    this.element.classList.toggle('hidden', tabs.length === 0);
    for (const [tabId, pill] of this.pills) {
      if (tabs.some((tab) => tab.tabId === tabId)) continue;
      pill.remove();
      this.pills.delete(tabId);
    }
    this.element.prepend(this.label);
    let previous: Element = this.label;
    for (const tab of tabs) {
      const pill = this.pillFor(tab.tabId);
      const isAgentHere = tab.tabId === agentTabId;
      const site = siteOf(tab.url);
      const name = tab.title || site || texts.tabs.untitled;
      pill.className = `tab-pill${tab.active ? ' active' : ''}`;
      if (tab.active) pill.setAttribute('aria-current', 'true');
      else pill.removeAttribute('aria-current');
      const hint = [site && site !== name ? `${name} (${site})` : name, isAgentHere ? texts.tabs.agentHere : '']
        .filter(Boolean)
        .join(', ');
      pill.title = texts.tabs.goTo(hint);
      pill.setAttribute('aria-label', texts.tabs.goTo(hint));
      const text = document.createElement('span');
      text.className = 'tab-pill-label';
      text.textContent = name;
      const dot = document.createElement('span');
      dot.className = `tab-pill-dot${running ? ' working' : ''}`;
      pill.replaceChildren(...(isAgentHere ? [dot] : []), text);
      // Touch the order only when it changes: moving a button takes focus from it.
      if (previous.nextElementSibling !== pill) previous.after(pill);
      previous = pill;
    }
  }

  private pillFor(tabId: number): HTMLButtonElement {
    const known = this.pills.get(tabId);
    if (known) return known;
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.addEventListener('click', () => this.onSelect(tabId));
    this.pills.set(tabId, pill);
    return pill;
  }
}

export function renderHistory(
  list: HTMLElement,
  chats: readonly ChatSummary[],
  running: ReadonlySet<string>,
  actions: { open: (id: string) => void; remove: (id: string) => void }
): void {
  if (chats.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = texts.history.empty;
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(
    ...chats.map((chat) => {
      const title = chat.title || texts.chat.untitled;
      const card = document.createElement('div');
      card.className = 'session-card';

      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'session-open';
      open.addEventListener('click', () => actions.open(chat.id));
      const name = document.createElement('span');
      name.className = 'session-title';
      name.textContent = title;
      const meta = document.createElement('span');
      meta.className = 'session-meta';
      const isRunning = running.has(chat.id);
      if (isRunning) {
        const dot = document.createElement('span');
        dot.className = 'tab-pill-dot working';
        meta.append(dot);
      }
      meta.append(
        [
          isRunning ? texts.history.running : texts.history.ago(Date.now() - chat.updatedAt),
          chat.model,
          texts.history.messages(chat.messages),
        ]
          .filter(Boolean)
          .join(' · ')
      );
      open.append(name, meta);

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'session-del';
      remove.title = texts.history.remove(title);
      remove.setAttribute('aria-label', texts.history.remove(title));
      remove.textContent = '×';
      remove.addEventListener('click', () => actions.remove(chat.id));

      card.append(open, remove);
      // The conversation below moves up to the same place when this one goes.
      careful(remove)(chat.id, 'now');
      return card;
    })
  );
}
