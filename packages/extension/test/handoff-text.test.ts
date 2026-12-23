import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildLocalHandoffMarkdown } from '../src/shared/handoff-text.js';

describe('text copied to continue the conversation in another application', () => {
  const url = 'https://pessoa:senha@portal.example:8443/clientes/42?token=abc123#ficha';

  it('carries only the tab origin, also in the title', () => {
    for (const chatItems of [[], [{ role: 'user', text: 'Resuma a página' }]]) {
      const text = buildLocalHandoffMarkdown({ tabId: 7, tabUrl: url, chatItems });
      assert.match(text, /tabId=7 \| site=https:\/\/portal\.example:8443/);
      assert.doesNotMatch(text, /abc123|clientes|ficha|senha/);
    }
  });

  it('a tab without a readable address does not break it', () => {
    for (const tabUrl of [undefined, '', 'about:blank', 'não é url']) {
      const text = buildLocalHandoffMarkdown({ tabId: 7, tabUrl, chatItems: [{ role: 'assistant', text: 'Oi' }] });
      assert.match(text, /Title: Levitate Chat/);
      assert.match(text, /### Assistant\nOi/);
    }
  });
});
