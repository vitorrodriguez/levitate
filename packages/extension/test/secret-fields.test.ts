import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { secretFieldKind, type SecretKind } from '../src/page/secret-fields.js';

/** The first text is the name attribute; the others are labels the person reads. */
const kind = (type: string, autocomplete: string, ...[name, ...labels]: string[]) =>
  secretFieldKind({ tag: 'input', type, autocomplete, names: [name], labels });

describe('S6: campos secretos', () => {
  const secretos: Array<[SecretKind, string, string, ...string[]]> = [
    ['password', 'password', ''],
    ['password', 'password', 'off', 'cidade'],
    ['password', 'text', 'current-password'],
    ['password', 'text', 'section-a new-password'],
    ['password', 'text', '', 'Senha'],
    ['password', 'text', '', 'userPassword'],
    ['password', 'tel', '', 'pin'],
    ['card', 'text', 'cc-number'],
    ['card', 'text', 'billing cc-exp'],
    ['card', 'tel', '', 'cardNumber'],
    ['card', 'text', '', 'Número do cartão'],
    ['card', 'text', '', 'numero_cartao'],
    ['cvv', 'text', 'cc-csc'],
    ['cvv', 'text', '', 'cardCvv'],
    ['cvv', 'text', '', 'x1', 'Código de segurança'],
    ['cvv', 'number', '', 'cvc2'],
    ['code', 'text', 'one-time-code'],
    ['code', 'text', '', 'otpInput'],
    ['code', 'text', '', 'Código de verificação'],
    ['code', 'text', '', 'sms-code'],
    ['token', 'text', '', 'api_token'],
    ['token', 'hidden', '', 'csrfToken'],
    ['token', 'text', '', 'API Key'],
    ['token', 'text', '', 'clientSecret'],
    // Joined name, which the old list on this screen did not recognize
    ['password', 'text', '', 'userpassword'],
    ['password', 'text', '', 'novasenha'],
    ['token', 'text', '', 'accesstoken'],
    ['card', 'text', '', 'numerocartao'],
    ['session', 'text', '', 'sessionId'],
    ['session', 'text', '', 'JSESSIONID'],
    ['session', 'text', '', 'session'],
    // Label with form decoration
    ['password', 'text', '', 'c1', 'Senha obrigatória'],
    ['password', 'text', '', 'c1', 'Password (required)'],
    ['password', 'text', '', 'c1', 'PIN de acesso'],
    ['cvv', 'text', '', 'c1', 'CVV (required)'],
    // Names common in Brazil that were missing
    ['cvv', 'text', '', 'ccv', 'CCV'],
    ['cvv', 'text', '', 'x1', 'Cód. de segurança'],
    ['cvv', 'text', '', 'codSeg'],
    ['code', 'text', '', 'codigo', 'Código enviado por SMS'],
    ['code', 'text', '', 'codigo', 'Código de 6 dígitos'],
    ['password', 'text', '', 'assinatura', 'Assinatura eletrônica'],
    ['password', 'text', '', 'user_pass'],
    ['password', 'text', '', 'passwordField'],
    ['session', 'text', '', 'session', 'Sessão'],
    // The most serious type wins, in any order, and CPF does not hide the other name
    ['password', 'text', '', 'token', 'Senha'],
    ['password', 'text', '', 'cpf', 'Senha'],
    ['cvv', 'text', '', 'cardNumber', 'CVV'],
    ['token', 'text', '', 'cpfToken'],
  ];
  for (const [esperado, ...campo] of secretos) {
    it(`${esperado}: ${JSON.stringify(campo)}`, () => assert.equal(kind(...campo), esperado));
  }

  const comuns: Array<[string, string, ...string[]]> = [
    ['text', '', 'cidade', 'Cidade'],
    ['text', 'street-address', 'endereco'],
    ['text', 'postal-code', 'cep', 'Código postal'],
    ['text', '', 'codigo', 'Código do produto'],
    ['text', '', 'chaveAcesso', 'Chave de acesso da NF-e'],
    ['text', '', 'chave_pix', 'Chave Pix'],
    ['email', 'email', 'email'],
    ['tel', 'tel', 'telefone'],
    ['search', '', 'busca', 'Pinheiros'],
    ['text', '', 'cartaoFidelidade', 'Cartão fidelidade'],
    ['checkbox', '', 'lembrarSenha', 'Lembrar senha'],
    ['submit', '', 'Alterar senha'],
  ];
  // The person needs to check the document they filled in: it is not masked on reading.
  comuns.push(
    ['text', '', 'cpf', 'CPF'],
    ['text', '', 'cnpj', 'CNPJ da empresa'],
    ['text', '', 'cpf_cnpj', 'CPF ou CNPJ'],
    ['number', '', 'max_tokens'],
    ['text', '', 'secretaria', 'Secretaria'],
    ['text', '', 'desenhado_por', 'Desenhado por'],
    ['text', '', 'sessao', 'Sessão'],
    ['text', '', 'horario', 'Sessão'],
    ['text', '', 'cns', 'Número do Cartão SUS'],
    ['text', '', 'passageiro', 'Passageiro']
  );
  for (const campo of comuns) {
    it(`comum: ${JSON.stringify(campo)}`, () => assert.equal(kind(...campo), null));
  }

  it('applies to textarea and not to an option list', () => {
    assert.equal(secretFieldKind({ tag: 'textarea', names: ['api_token'], labels: [] }), 'token');
    assert.equal(secretFieldKind({ tag: 'textarea', names: ['obs'], labels: ['Observação'] }), null);
    assert.equal(secretFieldKind({ tag: 'select', names: ['session'], labels: ['Sessão'] }), null);
  });
});
