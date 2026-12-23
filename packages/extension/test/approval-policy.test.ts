import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserToolNames, MUTATING_TOOLS, type SafetyMode } from '@agy-chrome/shared';
import { approvalReason, ConversationGrants } from '../src/background/approval-policy.js';

const pede = (mode: SafetyMode, tool: string, extra: Partial<Parameters<typeof approvalReason>[0]> = {}) =>
  approvalReason({ mode, tool, args: {}, ...extra }) !== null;

describe('S11: what Turbo allows and what it does not', () => {
  it('ordinary page actions and documents pass without a question', () => {
    for (const tool of MUTATING_TOOLS) {
      if (tool === 'chrome_upload_file') continue;
      assert.equal(pede('group_auto', tool, { context: { targetLabel: 'Pagar' } }), false, tool);
    }
    assert.equal(pede('group_auto', 'chrome_upload_file', { context: { fileNames: ['nota.pdf', 'foto.png'] } }), false);
  });

  const arquivos: Array<[string, string]> = [
    ['executável', 'instalar.exe'],
    ['script', 'rotina.ps1'],
    ['chave', 'servidor.pem'],
    ['banco de dados', 'base.sqlite'],
    ['sem extensão', 'id_rsa'],
    ['extensão dupla', 'nota.pdf.exe'],
  ];
  for (const [nome, arquivo] of arquivos) {
    it(`Turbo asks before sending ${nome}`, () => {
      assert.equal(pede('group_auto', 'chrome_upload_file', { context: { fileNames: ['ok.pdf', arquivo] } }), true);
    });
  }

  it('compressed files pass in Turbo and ask in Auto', () => {
    for (const name of ['RT.rar', 'projeto.zip', 'fotos.7z']) {
      const context = { fileNames: ['ok.pdf', name] };
      assert.equal(pede('group_auto', 'chrome_upload_file', { context }), false, name);
      assert.equal(pede('confirm_sensitive', 'chrome_upload_file', { context }), true, name);
      assert.equal(pede('confirm_all', 'chrome_upload_file', { context }), true, name);
    }
    assert.equal(pede('group_auto', 'chrome_upload_file', { context: { fileNames: ['C:\\Users\\u\\.ssh\\chaves.zip'] } }), true);
  });

  it('Turbo asks if it does not know which files are going', () => {
    assert.equal(pede('group_auto', 'chrome_upload_file'), true);
  });

  it('a tool outside the list asks in any mode', () => {
    for (const mode of ['group_auto', 'confirm_sensitive', 'confirm_all'] as const) {
      for (const tool of ['read_local_file', 'run_command', 'toString', '__proto__']) {
        assert.equal(pede(mode, tool), true, `${mode} ${tool}`);
      }
    }
    assert.equal(pede('confirm_sensitive', 'run_command', { granted: true }), true);
  });

  it('all protocol tools are classified and reads do not ask', () => {
    for (const tool of BrowserToolNames) {
      assert.equal(pede('confirm_sensitive', tool), false, tool);
      assert.equal(pede('confirm_all', tool), MUTATING_TOOLS.has(tool) || tool === 'chrome_network_json', tool);
    }
  });

  it('confirm_all covers network capture, but not stop and clear', () => {
    for (const action of ['start', 'list', 'read']) {
      assert.equal(pede('confirm_all', 'chrome_network_json', { args: { action } }), true, action);
    }
    for (const action of ['stop', 'clear']) {
      assert.equal(pede('confirm_all', 'chrome_network_json', { args: { action } }), false, action);
    }
    assert.equal(pede('confirm_sensitive', 'chrome_network_json', { args: { action: 'start' } }), false);
  });

  it('the temporary grant covers only what Turbo covers', () => {
    const pagar = { context: { targetLabel: 'Pagar' } };
    assert.equal(pede('confirm_sensitive', 'chrome_click', pagar), true);
    assert.equal(pede('confirm_sensitive', 'chrome_click', { ...pagar, granted: true }), false);
    assert.equal(pede('confirm_all', 'chrome_click', { ...pagar, granted: true }), false);
    assert.equal(pede('confirm_all', 'chrome_upload_file', { context: { fileNames: ['a.exe'] }, granted: true }), true);
  });
});

describe('S11: approve all in this conversation for 15 minutes', () => {
  it('holds only for the conversation, expires in 15 minutes and disappears on STOP', () => {
    let agora = 0;
    const g = new ConversationGrants(() => agora);
    g.grant('claude|a');
    assert.equal(g.isActive('claude|a'), true);
    assert.equal(g.isActive('claude|b'), false);
    assert.equal(g.isActive('antigravity|a'), false);
    assert.equal(g.isActive(undefined), false);
    agora = 15 * 60_000 - 1;
    assert.equal(g.isActive('claude|a'), true);
    agora += 1;
    assert.equal(g.isActive('claude|a'), false);
    g.grant('claude|a');
    g.clear();
    assert.equal(g.isActive('claude|a'), false);
  });
});
