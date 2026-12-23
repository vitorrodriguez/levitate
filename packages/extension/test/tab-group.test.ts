import { before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

type AbaFalsa = Partial<chrome.tabs.Tab> & { id: number };
const abas = new Map<number, AbaFalsa>();
const GRUPO = 42;
const mudancas: string[] = [];
let semJanela = false;
/** `null`: the group of the other tests, always there. */
let groups: Array<{ id: number; title: string }> | null = null;
let forgetGroup = (): void => {};
/** Chrome treats the title as a pattern: `*` is anything, `?` is up to one character, `\\` escapes. */
const chromeMatches = (pattern: string, title: string): boolean =>
  new RegExp(`^${pattern.replace(/\\([\s\S])|[\s\S]/g, (c, escaped) => (escaped === undefined && c === '*' ? '[\\s\\S]*' : escaped === undefined && c === '?' ? '[\\s\\S]?' : (escaped ?? c).replace(/[^\w\s]/g, '\\$&')))}$`).test(title);
let janelaEmFoco = 1;

(globalThis as Record<string, unknown>).chrome = {
  tabGroups: {
    TAB_GROUP_ID_NONE: -1,
    onRemoved: { addListener: () => {} },
    get: async (id: number) => {
      if (groups && !groups.some((g) => g.id === id)) throw new Error('No group');
      return { id };
    },
    query: async (q: { title?: string }) =>
      groups ? groups.filter((g) => q.title === undefined || chromeMatches(q.title, g.title)) : [{ id: GRUPO, title: 'Levitate' }],
  },
  windows: {
    onRemoved: { addListener: (listener: () => void) => (forgetGroup = listener) },
    getAll: async () => (semJanela ? [] : [{ id: 1, focused: true }]),
    get: async (id: number) => ({ id, focused: id === janelaEmFoco }),
    create: async (p: object) => {
      mudancas.push(`cria janela ${JSON.stringify(p)}`);
      abas.set(50, { id: 50, url: '', index: 0, windowId: 9, groupId: -1, active: true });
      return { id: 9, tabs: [abas.get(50)] };
    },
    update: async (id: number, p: object) => void mudancas.push(`janela ${id} ${JSON.stringify(p)}`),
  },
  storage: {
    session: { get: async () => (groups ? {} : { agy_managed_group_id: GRUPO }), set: async () => {}, remove: async () => {} },
    local: { get: async () => ({}), set: async () => {} },
  },
  tabs: {
    get: async (id: number) => {
      const t = abas.get(id);
      if (!t) throw new Error('No tab');
      return t;
    },
    query: async (q: { groupId?: number; active?: boolean; windowId?: number }) =>
      [...abas.values()].filter(
        (t) =>
          (q.groupId === undefined || t.groupId === q.groupId) &&
          (q.active === undefined || t.active === q.active) &&
          (q.windowId === undefined || t.windowId === q.windowId)
      ),
    update: async (id: number, p: object) => void mudancas.push(`aba ${id} ${JSON.stringify(p)}`),
    group: async ({ tabIds }: { tabIds: number[] }) => {
      for (const id of tabIds) abas.get(id)!.groupId = GRUPO;
      return GRUPO;
    },
  },
};

let grupo: typeof import('../src/background/tab-group.js');
before(async () => {
  grupo = await import('../src/background/tab-group.js');
});

const aba = (id: number, url: string, extra: Partial<AbaFalsa> = {}) =>
  abas.set(id, { id, url, title: `Título ${id}`, groupId: GRUPO, index: id, windowId: 1, active: false, ...extra });

describe('S8: which open group is the one of Levitate', () => {
  const managed = async (title: string, open: string[]): Promise<number | null> => {
    groups = open.map((name, i) => ({ id: i + 1, title: name }));
    forgetGroup();
    return grupo.getManagedGroupId(title);
  };

  it('only the group with exactly the same title, and never a pattern', async (t) => {
    t.after(() => {
      groups = null;
      forgetGroup();
    });
    assert.ok(chromeMatches('*', 'Banco') && chromeMatches('B?nco', 'Banco') && !chromeMatches('\\*', 'Banco'), 'the double of Chrome is wrong');
    for (const pattern of ['*', 'B*', 'B?nco', '?????', 'Banco*', 'Banco?', '\\Banco', 'banco', ' Banco']) {
      assert.equal(await managed(pattern, ['Banco']), null, pattern);
    }
    assert.equal(await managed('Levitate', ['Banco', 'Levitate 2', '', 'Levitate']), 4);
    // The personal group is opened after: the same.
    assert.equal(await managed('*', []), null);
    groups = [{ id: 9, title: 'Banco' }];
    assert.equal(await grupo.getManagedGroupId('*'), null);
  });
});

describe('S8: a blocked domain applies to every tab operation', () => {
  beforeEach(() => {
    abas.clear();
    grupo.setBlockedDomains(['banco.test']);
  });

  it('refuses a tab that shows, or is opening, a blocked domain', async () => {
    aba(1, 'https://banco.test/extrato');
    aba(2, 'https://ok.test/', { pendingUrl: 'https://www.banco.test/entrar' });
    aba(3, 'blob:https://banco.test/1234');
    aba(4, 'https://ok.test/?volta=banco.test');
    for (const id of [1, 2, 3]) {
      await assert.rejects(grupo.assertTabInManagedGroup(id), (err: Error) => {
        assert.ok(err instanceof grupo.BlockedDomainError);
        assert.match(err.message, /^BLOCKED_DOMAIN: .*chrome_close_tab/);
        assert.ok(!err.message.includes('extrato') && !err.message.includes('Título'), 'does not expose the page');
        return true;
      });
    }
    assert.equal((await grupo.assertTabInManagedGroup(4)).id, 4);
  });

  it('blank tab and new page are still accepted', async () => {
    aba(1, 'about:blank');
    aba(2, 'chrome://newtab/');
    aba(3, '');
    for (const id of [1, 2, 3]) assert.equal((await grupo.assertTabInManagedGroup(id)).id, id);
  });

  it('closing and leaving the blocked domain remain possible; reading does not', async () => {
    aba(1, 'https://banco.test/', { active: true });
    assert.equal((await grupo.assertTabMembership(1)).id, 1);
    assert.equal(await grupo.getTargetTabId(undefined, { allowBlockedDomain: true }), 1);
    await assert.rejects(grupo.getTargetTabId(), /BLOCKED_DOMAIN/);
    await assert.rejects(grupo.getTargetTabId(1), /BLOCKED_DOMAIN/);
  });

  it('outside the group, not even close', async () => {
    aba(1, 'https://ok.test/', { groupId: 9 });
    await assert.rejects(grupo.assertTabMembership(1), /outside the isolated/);
    await assert.rejects(grupo.assertTabInManagedGroup(1), /outside the isolated/);
  });

  it('the tab list does not show the title or path of the blocked page', async () => {
    aba(1, 'https://banco.test/extrato?conta=1');
    aba(2, 'https://ok.test/pagina');
    const lista = await grupo.listGroupTabs();
    assert.deepEqual(lista.map((t) => [t.title, t.url]), [
      ['(blocked domain)', 'https://banco.test'],
      ['Título 2', 'https://ok.test/pagina'],
    ]);
  });

  it('a change in settings applies at once', async () => {
    aba(1, 'https://banco.test/');
    grupo.setBlockedDomains([]);
    assert.equal((await grupo.assertTabInManagedGroup(1)).id, 1);
  });
});

describe('showing a group tab', () => {
  beforeEach(() => {
    abas.clear();
    mudancas.length = 0;
    grupo.setBlockedDomains([]);
    aba(1, 'https://a.test/');
  });

  it('with the person\'s tab in front, nothing changes', async () => {
    aba(2, 'https://pessoa.test/', { groupId: -1, active: true });
    assert.equal(await grupo.showTab(1, { force: false }), 'person_tab');
    assert.deepEqual(mudancas, []);
  });

  it('with another group tab in front, switches inside the window and does not bring the window', async () => {
    aba(2, 'https://b.test/', { active: true });
    assert.equal(await grupo.showTab(1, { force: false }), 'shown');
    assert.deepEqual(mudancas, ['aba 1 {"active":true}']);
  });

  it('the person in another window does not prevent the switch in the group window', async () => {
    aba(2, 'https://b.test/', { active: true });
    aba(3, 'https://pessoa.test/', { groupId: -1, active: true, windowId: 2 });
    assert.equal(await grupo.showTab(1, { force: false }), 'shown');
  });

  it('a request from the person shows the tab; the window only comes with focusWindow', async () => {
    aba(2, 'https://pessoa.test/', { groupId: -1, active: true });
    assert.equal(await grupo.showTab(1, { force: true }), 'shown');
    assert.deepEqual(mudancas.splice(0), ['aba 1 {"active":true}']);
    await grupo.showTab(1, { force: true, focusWindow: true });
    assert.deepEqual(mudancas, ['aba 1 {"active":true}', 'janela 1 {"focused":true}']);
  });

  it('in view only with the tab active and the window focused', async () => {
    aba(2, 'https://b.test/', { active: true });
    assert.deepEqual([await grupo.isTabInView(1), await grupo.isTabInView(2)], [false, true]);
    janelaEmFoco = -1;
    assert.equal(await grupo.isTabInView(2), false, 'the person is in another program');
    janelaEmFoco = 1;
  });

  it('Chrome with no window: the new one opens behind what the person is using', async () => {
    abas.clear();
    semJanela = true;
    const { DEFAULT_EXTENSION_SETTINGS } = await import('../src/shared/storage.js');
    const nova = await grupo.openTabInGroup('https://a.test/', false, DEFAULT_EXTENSION_SETTINGS);
    semJanela = false;
    assert.equal(nova.tabId, 50);
    assert.deepEqual(mudancas, ['cria janela {"url":"https://a.test/","focused":false,"type":"normal"}']);
  });

  it('a tab outside the group is never shown', async () => {
    aba(5, 'https://pessoa.test/', { groupId: -1 });
    await assert.rejects(grupo.showTab(5, { force: true, focusWindow: true }), /outside the isolated/);
    assert.deepEqual(mudancas, []);
  });
});

describe('target of a tool without tabId', () => {
  beforeEach(() => {
    abas.clear();
    grupo.setBlockedDomains([]);
    aba(1, 'https://a.test/');
    aba(2, 'https://b.test/', { active: true });
    aba(3, 'https://c.test/');
  });

  it('the last tab of the conversation counts, not the one the person is viewing', async () => {
    assert.equal(await grupo.getTargetTabId(undefined, { preferredTabId: 3 }), 3);
  });

  it('without a conversation tab, or if it left the group, the active one counts', async () => {
    assert.equal(await grupo.getTargetTabId(), 2);
    aba(3, 'https://c.test/', { groupId: -1 });
    assert.equal(await grupo.getTargetTabId(undefined, { preferredTabId: 3 }), 2);
    assert.equal(await grupo.getTargetTabId(undefined, { preferredTabId: 99 }), 2);
  });
});
