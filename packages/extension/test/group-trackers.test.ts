import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DownloadAttribution } from '../src/background/download-attribution.js';
import { GroupMembers } from '../src/background/group-members.js';
import { GroupNetworkTracker, isAnalyticsRequest } from '../src/background/network-tracker.js';

const pedido = (tabId: number, requestId: string, url: string, type = 'main_frame') => ({ tabId, requestId, url, type });

describe('S9: network only from group tabs', () => {
  const montar = () => {
    const members = new GroupMembers();
    const net = new GroupNetworkTracker(members);
    return { members, net };
  };

  it('a tab outside the group leaves no trace, not even if it joins the group later', () => {
    const { members, net } = montar();
    net.onRequest(pedido(1, 'a', 'https://particular.test/'));
    net.onFinish({ ...pedido(1, 'a', 'https://particular.test/'), error: 'net::ERR_FAILED' });
    members.add(1);
    assert.deepEqual(net.networkState(1), { inflight: 0, lastActivityAt: 0 });
    assert.equal(net.mainFrameError(1), null);
    assert.equal(net.tabThatRequested(['https://particular.test/']), null);
  });

  it('a group tab counts requests in progress and forgets everything on leaving or closing', () => {
    const { members, net } = montar();
    for (const sair of [() => members.remove(1), () => net.onTabRemoved(1)]) {
      members.remove(1);
      members.add(1);
      net.onRequest(pedido(1, 'a', 'https://ok.test/', 'xmlhttprequest'));
      net.onRequest(pedido(1, 'b', 'https://ok.test/x.csv'));
      assert.equal(net.networkState(1).inflight, 2);
      assert.equal(net.tabThatRequested(['https://ok.test/x.csv']), 1);
      sair();
      assert.equal(net.networkState(1).inflight, 0);
      assert.equal(net.tabThatRequested(['https://ok.test/x.csv']), null);
    }
  });

  it('the first request of the tab we are opening is stored; that of others, discarded', async () => {
    const { members, net } = montar();
    await members.whileOpening(async () => {
      net.onRequest(pedido(5, 'a', 'https://nova.test/'));
      net.onRequest(pedido(6, 'b', 'https://particular.test/'));
      members.add(5);
    });
    assert.equal(net.networkState(5).inflight, 1);
    members.add(6);
    assert.equal(net.networkState(6).inflight, 0);
  });

  it('a request of type other serves to find the download, but does not hold the wait', () => {
    const { members, net } = montar();
    members.add(1);
    net.onRequest(pedido(1, 'a', 'https://ok.test/a.csv', 'other'));
    assert.equal(net.networkState(1).inflight, 0);
    assert.equal(net.tabThatRequested(['https://ok.test/a.csv']), 1);
  });

  it('a link opened in a new tab counts for the group tab that opened it', () => {
    const { members, net } = montar();
    members.add(1);
    net.onTabCreated(9, 1);
    net.onTabCreated(8, 3);
    net.onRequest(pedido(9, 'a', 'https://ok.test/b.pdf'));
    net.onRequest(pedido(8, 'b', 'https://particular.test/c.pdf'));
    assert.equal(net.tabThatRequested(['https://ok.test/b.pdf']), 1);
    assert.equal(net.tabThatRequested(['https://particular.test/c.pdf']), null);
  });
});

describe('the wait only counts the request the agent is waiting for', () => {
  const xhr = (requestId: string, url: string, initiator = 'https://loja.test') => ({ tabId: 1, requestId, url, type: 'xmlhttprequest', initiator });
  const montar = (t: TestContext) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const members = new GroupMembers();
    members.add(1);
    return { net: new GroupNetworkTracker(members), passa: (ms: number) => t.mock.timers.tick(ms) };
  };

  it('analytics does not hold the wait or count as a change', (t) => {
    const { net } = montar(t);
    const medida = xhr('m', 'https://region1.google-analytics.com/g/collect?v=2');
    net.onRequest(medida);
    net.onFinish(medida);
    net.onRequest(xhr('n', 'https://o1.ingest.sentry.io/api/1/envelope/'));
    assert.deepEqual(net.networkState(1), { inflight: 0, lastActivityAt: 0 });
  });

  it('recognizes the service by the whole domain, and not within its own page', () => {
    assert.equal(isAnalyticsRequest('https://api.mixpanel.com/track', 'https://loja.test'), true);
    assert.equal(isAnalyticsRequest('https://api.mixpanel.com/track', undefined), true);
    assert.equal(isAnalyticsRequest('https://mixpanel.com/api/report', 'https://eu.mixpanel.com'), false);
    assert.equal(isAnalyticsRequest('https://notmixpanel.com/api', 'https://loja.test'), false);
    assert.equal(isAnalyticsRequest('https://mixpanel.com.loja.test/api', 'https://loja.test'), false);
    assert.equal(isAnalyticsRequest('https://loja.test/g/collect?tid=1', 'https://loja.test'), true);
    // A similar name in an address of the site itself may be the report the agent wants to read.
    assert.equal(isAnalyticsRequest('https://loja.test/api/analytics/vendas', 'https://loja.test'), false);
    assert.equal(isAnalyticsRequest(undefined), false);
  });

  it('navigation counts even if the address belongs to one of these services', (t) => {
    const { net } = montar(t);
    net.onRequest({ ...xhr('a', 'https://analytics.google.com/'), type: 'main_frame' });
    assert.equal(net.networkState(1).inflight, 1);
  });

  it('what had been open for a while stops counting; what opened recently does not', (t) => {
    const { net, passa } = montar(t);
    net.onRequest(xhr('fluxo', 'https://loja.test/eventos'));
    passa(2_000);
    net.onRequest(xhr('consulta', 'https://loja.test/cep'));
    passa(300);
    assert.equal(net.networkState(1).inflight, 2);
    net.ignoreLongOpen(1, Date.now());
    assert.equal(net.networkState(1).inflight, 1, 'the request from the previous call is still awaited');
    const antes = net.networkState(1).lastActivityAt;
    passa(10);
    net.onFinish(xhr('fluxo', 'https://loja.test/eventos'));
    assert.equal(net.networkState(1).lastActivityAt, antes, 'its end is not a response to anything');
  });

  it('a reopened long poll stays out; a new request to the same address later, or to another, counts', (t) => {
    const { net, passa } = montar(t);
    const ouvir = (id: string) => xhr(id, `https://loja.test/ouvir?desde=${id}`);
    net.onRequest(ouvir('1'));
    passa(5_000);
    net.ignoreLongOpen(1, Date.now());
    for (const id of ['1', '2', '3']) {
      net.onFinish(ouvir(id));
      passa(40);
      net.onRequest(ouvir(String(Number(id) + 1)));
      assert.equal(net.networkState(1).inflight, 0, `volta ${id}`);
      passa(20_000);
    }
    net.onRequest(xhr('busca', 'https://loja.test/busca'));
    assert.equal(net.networkState(1).inflight, 1);
    net.onFinish(ouvir('4'));
    passa(1_500);
    net.onRequest(ouvir('5'));
    assert.equal(net.networkState(1).inflight, 2);
  });

  it('a long poll canceled by the page does not pass the exemption on', (t) => {
    const { net, passa } = montar(t);
    net.onRequest(xhr('1', 'https://loja.test/busca?q=a'));
    passa(3_000);
    net.ignoreLongOpen(1, Date.now());
    net.onFinish({ ...xhr('1', 'https://loja.test/busca?q=a'), error: 'net::ERR_ABORTED' });
    net.onRequest(xhr('2', 'https://loja.test/busca?q=ab'));
    assert.equal(net.networkState(1).inflight, 1);
  });
});

describe('S9: a download only counts if it is from the group tab', () => {
  const montar = (pedidos: Record<string, number> = {}) => {
    const t = { agora: 1_000 };
    const at = new DownloadAttribution(
      (urls) => urls.map((u) => pedidos[u]).find((id) => id !== undefined) ?? null,
      () => t.agora
    );
    return { at, t };
  };
  const site = 'https://ok.test/pagina';

  it('requested by a group tab: accepted at any time', () => {
    const { at } = montar({ 'https://ok.test/r.pdf': 1 });
    assert.equal(at.ownerTab({ url: 'https://ok.test/r.pdf' }), 1);
    assert.equal(at.ownerTab({ url: 'https://ok.test/x', finalUrl: 'https://ok.test/r.pdf' }), 1);
  });

  it('without an identifiable tab and without an action of ours: ignored', () => {
    const { at, t } = montar();
    const item = { url: 'https://ok.test/r.pdf', referrer: site };
    assert.equal(at.ownerTab(item), null);
    const fim = at.beginAction(1, site);
    assert.equal(at.ownerTab(item), 1);
    fim();
    t.agora += 1;
    assert.equal(at.ownerTab(item), null, 'after the action it no longer counts');
  });

  it('during the action, an origin from another site is refused', () => {
    const { at } = montar();
    at.beginAction(1, site);
    assert.equal(at.ownerTab({ url: 'https://banco.test/e.pdf', referrer: 'https://banco.test/' }), null);
    assert.equal(at.ownerTab({ url: 'blob:https://banco.test/1' }), null);
    assert.equal(at.ownerTab({ url: 'https://ok.test/r.pdf', referrer: site, byExtensionId: 'abc' }), null);
  });

  it('a file generated by the page (blob) has a short slack and also counts during the wait', () => {
    const { at, t } = montar();
    const blob = { url: 'blob:https://ok.test/1', referrer: site };
    at.beginAction(1, site)();
    t.agora += 2_000;
    assert.equal(at.ownerTab(blob), 1);
    t.agora += 2_000;
    assert.equal(at.ownerTab(blob), null);
    at.beginAction(1, site, 'wait');
    assert.equal(at.ownerTab(blob), 1);
    assert.equal(
      at.ownerTab({ url: 'https://ok.test/r.pdf', referrer: site }),
      null,
      'a wait does not adopt another tab\'s download'
    );
  });

  it('a tab that left the group no longer owns anything', () => {
    const { at } = montar();
    at.beginAction(1, site);
    at.forgetTab(1);
    assert.equal(at.ownerTab({ url: 'blob:https://ok.test/1' }), null);
  });
});
