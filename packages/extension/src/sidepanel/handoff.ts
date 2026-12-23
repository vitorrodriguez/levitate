/** "Open in Antigravity" card. Only appears with handoff enabled on the server. */
import { stepRows, type DaemonToExtMessage, type HandoffMessageItem } from '@agy-chrome/shared';
import { titleOf, type Conversation } from '../shared/conversation.js';
import { buildLocalHandoffMarkdown } from '../shared/handoff-text.js';
import { texts } from '../shared/texts.js';
import type { ExtensionStateSnapshot } from '../shared/ui-messages.js';
import { sendToBg } from './dom.js';

export function createHandoff(
  banner: HTMLElement,
  chat: () => { conversation: Conversation },
  state: () => ExtensionStateSnapshot | null,
  closeMenu: () => void
) {
  const t = texts.handoff;

  function ask(): void {
    closeMenu();
    const { id, conversationId, messages } = chat().conversation;
    banner.replaceChildren();
    if (messages.length === 0) {
      banner.classList.remove('hidden');
      const titleEl = document.createElement('div');
      titleEl.className = 'approval-title';
      titleEl.textContent = t.title;
      const detailEl = document.createElement('div');
      detailEl.className = 'approval-detail';
      detailEl.textContent = t.empty;
      const actionsEl = document.createElement('div');
      actionsEl.className = 'approval-actions';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'btn btn-ghost btn-xs';
      closeBtn.textContent = t.close;
      closeBtn.addEventListener('click', () => banner.classList.add('hidden'));
      actionsEl.append(closeBtn);
      banner.append(titleEl, detailEl, actionsEl);
      return;
    }

    banner.classList.remove('hidden');
    const title = titleOf(messages) || texts.chat.untitled;
    const tabId = state()?.chatTabs[id];

    const titleEl = document.createElement('div');
    titleEl.className = 'approval-title';
    titleEl.textContent = t.ask;

    const detailEl = document.createElement('div');
    detailEl.className = 'approval-detail';
    detailEl.textContent = t.detail(title, messages.length);

    const reasonEl = document.createElement('div');
    reasonEl.className = 'approval-reason';
    reasonEl.textContent = t.note;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'approval-actions';

    const authBtn = document.createElement('button');
    authBtn.type = 'button';
    authBtn.className = 'btn btn-approve btn-xs';
    authBtn.textContent = t.open;
    authBtn.addEventListener('click', () => {
      authBtn.disabled = true;
      authBtn.textContent = t.sending;
      const payload: HandoffMessageItem[] = messages.map((m) => ({
        role: m.role,
        text: m.text,
        steps: m.steps.flatMap(stepRows).map(texts.step.row),
      }));
      void sendToBg<{ ok: boolean; error?: string }>({
        type: 'ui:handoff_to_antigravity',
        requestId: crypto.randomUUID(),
        title,
        conversationId,
        tabId,
        messages: payload,
      }).then((res) => {
        if (!res.ok) {
          reasonEl.textContent = res.error || t.notConnected;
          authBtn.disabled = false;
          authBtn.textContent = t.open;
        }
      });
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-ghost btn-xs';
    copyBtn.textContent = t.copyPrompt;
    copyBtn.addEventListener('click', () => {
      const tabUrl = state()?.groupStatus.tabs.find((tab) => tab.tabId === tabId)?.url;
      void navigator.clipboard.writeText(buildLocalHandoffMarkdown({ tabId, tabUrl, chatItems: messages })).then(() => {
        copyBtn.textContent = texts.common.copied;
        setTimeout(() => {
          copyBtn.textContent = t.copyPrompt;
        }, 2000);
      });
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-danger btn-xs';
    cancelBtn.textContent = t.cancel;
    cancelBtn.addEventListener('click', () => banner.classList.add('hidden'));

    actionsEl.append(authBtn, copyBtn, cancelBtn);
    banner.append(titleEl, detailEl, reasonEl, actionsEl);
  }

  function result(
    res: Extract<DaemonToExtMessage, { type: 'chat:handoff_result' }>
  ): void {
    banner.classList.remove('hidden');
    banner.replaceChildren();

    const titleEl = document.createElement('div');
    titleEl.className = 'approval-title';
    titleEl.textContent = res.ok ? t.sent : t.unavailable;

    const detailEl = document.createElement('div');
    detailEl.className = 'approval-detail';
    detailEl.textContent = res.message;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'approval-actions';

    if (res.fallbackPrompt) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost btn-xs';
      copyBtn.textContent = t.copyPrompt;
      if (!res.ok) {
        void navigator.clipboard.writeText(res.fallbackPrompt).then(() => {
          copyBtn.textContent = texts.common.copied;
        }).catch(() => {});
      }
      copyBtn.addEventListener('click', () => {
        void navigator.clipboard.writeText(res.fallbackPrompt!).then(() => {
          copyBtn.textContent = texts.common.copied;
        });
      });
      actionsEl.append(copyBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-approve btn-xs';
    closeBtn.textContent = t.close;
    closeBtn.addEventListener('click', () => banner.classList.add('hidden'));
    actionsEl.append(closeBtn);

    banner.append(titleEl, detailEl, actionsEl);
    if (res.ok) {
      setTimeout(() => banner.classList.add('hidden'), 6000);
    }
  }

  return { ask, result };
}
