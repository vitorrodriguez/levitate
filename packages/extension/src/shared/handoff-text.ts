/** Text the person copies to continue the conversation in another application. */

interface HandoffChat {
  tabId?: number | null;
  tabUrl?: string;
  chatItems: Array<{ role: string; text: string }>;
}

/** Origin only: path and query may carry a customer name, ticket number or session token. */
function originOf(url: string | undefined): string {
  try {
    const { origin } = new URL(url || '');
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

export function buildLocalHandoffMarkdown(chat: HandoffChat): string {
  const origin = originOf(chat.tabUrl);
  const firstUser = chat.chatItems.find((m) => m.role === 'user');
  const title = (firstUser?.text || origin || 'Levitate Chat').slice(0, 64);
  return [
    `[Levitate -> Antigravity Desktop Handoff]`,
    `Title: ${title}`,
    chat.tabId ? `Active Chrome Tab: tabId=${chat.tabId}${origin ? ` | site=${origin}` : ''}` : '',
    ...chat.chatItems.map(
      (m) => `### ${m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : 'Error'}\n${m.text}`
    ),
  ]
    .filter(Boolean)
    .join('\n\n');
}
