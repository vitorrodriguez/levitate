import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isSecretName, redactSensitiveJsonValue, sanitizeNetworkJsonPayload, secretLabelKind, secretNameKind } from '../src/index.js';

const SECRETOS: Record<string, string[]> = {
  password: [
    'password', 'Password', 'userPassword', 'userpassword', 'user_password', 'new-password', 'password2', 'passwordHash',
    'passwordConfirmation', 'passwd', 'passcode', 'passphrase', 'pwd', 'userPwd', 'userpwd', 'db_pwd',
    'senha', 'Senha', 'SENHA', 'novaSenha', 'novasenha', 'nova_senha', 'senhaAtual', 'senhas', 'confirmacaodesenha',
    'chave_de_senha', 'resetSenha', 'pin', 'PIN', 'userPIN', 'pinCode', 'pin_code', 'cardPin', 'sen\u200bha',
    'pass', 'PASS', 'user_pass', 'userPass', 'userpass', 'txtPass', 'newPass', 'pass2', 'pass_confirm', 'confirmPass', 'psw', 'userPsw', 'pswd', 'userpswd',
    'passwordField', 'txtPasswordField', 'assinaturaEletronica', 'assinatura_eletronica', 'ｐａｓｓｗｏｒｄ',
  ],
  cvv: ['cvv', 'cvv2', 'cardCvv', 'CVC', 'securityCode', 'security_code', 'codigoSeguranca', 'Código de Segurança',
    'ccv', 'CCV', 'ccv2', 'cardCcv', 'cardccv', 'codSeg', 'cod_seg', 'codseg', 'codSeguranca', 'codSegCartao', 'cod_de_seguranca'],
  code: ['otp', 'otpCode', 'otp_code', 'totp', 'mfaCode', '2faCode', 'oneTimeCode', 'verificationCode', 'codigo_verificacao',
    'codigoSms', 'codigoEnviadoPorSms', 'smsCode'],
  card: [
    'card', 'cardNumber', 'card_number', 'cardnumber', 'CARD-NUMBER', 'creditCard', 'credit_card', 'creditCardNumber',
    'ccNumber', 'cartao', 'cartão', 'numeroCartao', 'numerocartao', 'numero_do_cartao', 'num_cartao', 'cartaoCredito',
  ],
  document: ['cpf', 'CPF', 'userCPF', 'cpfCliente', 'cpf_cnpj', 'cpfCnpj', 'nrcpf', 'cnpj', 'cnpjEmpresa', 'CNPJ_RAIZ'],
  session: [
    'cookie', 'cookies', 'Set-Cookie', 'setCookie', 'sessionCookie', 'cookieHeader', 'session', 'sessionId', 'session_id',
    'session id', 'sessionid', 'SESSIONID', 'JSESSIONID', 'PHPSESSID', 'ASP.NET_SessionId', 'sid', 'sessaoId',
  ],
  token: [
    'token', 'tokens', 'accessToken', 'access_token', 'access-token', 'accesstoken', 'AccessToken', 'ACCESS_TOKEN',
    'refreshToken', 'refreshtoken', 'idToken', 'id_token', 'apiToken', 'api_token', 'tokenId', 'tokenValue', 'JWTToken',
    'clientSecret', 'client_secret', 'clientsecret', 'secret', 'secretKey', 'apiKey', 'api_key', 'apikey', 'APIKey', 'X-Api-Key',
    'xapikey', 'privateKey', 'accessKeyId', 'jwt', 'bearer', 'authorization', 'Authorization', 'Proxy-Authorization',
    'authorizationHeader', 'csrf', 'csrfToken', 'xsrf_token',
  ],
};

const INOCENTES = [
  // Cited in the review
  'tokenCount', 'token_count', 'pinned', 'isPinned', 'opinion', 'shipping', 'shippingAddress',
  // Contain a secret name by chance
  'desenha', 'desenhar', 'desenhado', 'redesenhar', 'telaDesenhar', 'resenha', 'secretary', 'secretaria', 'secretariat',
  'tokenizer', 'tokenized', 'spin', 'spinner', 'pinterest', 'mapping', 'footprint', 'hotplug', 'keyboard', 'monkey', 'keywords',
  'assessId', 'processId', 'obsession', 'discard', 'dashboardCard', 'cards', 'cardTitle', 'cardType', 'businessCard',
  'sidebar', 'sidewalk', 'compass', 'passenger', 'bypass', 'author', 'authorId', 'authorized', 'cookiePolicy', 'cookieConsent',
  'passageiro', 'passageiros', 'passport', 'passaporte', 'passo', 'passos', 'passagem', 'encompass', 'by_pass', 'byPass', 'boardingPass', 'passRate',
  'codSegmento', 'codSeguro', 'codigoSegurado', 'codSeguradora', 'numeroCartaoSus', 'numCartaoNacionalSaude', 'tipoAssinatura',
  // Talk about the secret, without being it
  'maxTokens', 'max_tokens', 'numTokens', 'totalTokens', 'prompt_tokens', 'estimatedTextTokens', 'tokenType', 'token_type', 'tokensUsed',
  'tokenExpiresIn', 'token_expires_in', 'token_endpoint', 'hasPassword', 'passwordless', 'passwordPolicy', 'password_required',
  'passwordStrength', 'passwordChangedAt', 'cpfValido', 'sessionCount', 'sessionStatus', 'pinColor', 'authorizationStatus',
  // Dados comuns
  'series', 'total', 'name', 'email', 'id', 'key', 'value', 'text', 'number', 'code', 'status', 'potencia', 'geracao', 'chaveAcesso', '',
];

describe('single list of secret names', () => {
  it('recognizes each name in any spelling, with the right type', () => {
    for (const [tipo, nomes] of Object.entries(SECRETOS)) {
      for (const nome of nomes) assert.equal(secretNameKind(nome), tipo, nome);
    }
  });

  it('does not confuse an ordinary name with a secret', () => {
    for (const nome of INOCENTES) assert.equal(secretNameKind(nome), null, nome);
  });

  it('label the person reads: the secret in other words, and what only looks like one', () => {
    const rotulos: Array<[string | null, ...string[]]> = [
      ['cvv', 'CCV', 'CCV (verso)', 'Cód. de segurança', 'Cód. segurança', 'Cod. Seg.', 'CÓD DE SEGURANÇA *'],
      ['code', 'Código enviado por SMS', 'Código que enviamos por e-mail', 'Código recebido no WhatsApp', 'Digite o código de 6 dígitos',
        'Código de seis dígitos', 'Código de verificação', '6-digit code', 'Code sent to your phone'],
      ['password', 'Assinatura eletrônica', 'Digite sua assinatura eletrônica', 'Pass', 'User pass', 'PSW'],
      ['card', 'Número do cartão', 'Número do cartão (sem espaços)'],
      ['session', 'Session ID', 'Cookie'],
      [null, 'Sessão', 'Sessão *', 'Horário da sessão', 'Session', 'Número do Cartão SUS', 'Número do cartão do SUS', 'Nº do Cartão Nacional de Saúde',
        'Passageiro', 'Passaporte', 'Passo 1', 'Bypass', 'Boarding pass', 'Código do produto', 'Código de 13 dígitos do boleto', 'Código do segmento',
        'Tipo de assinatura eletrônica', 'Assinatura', 'Código postal'],
    ];
    for (const [tipo, ...textos] of rotulos) {
      for (const texto of textos) assert.equal(secretLabelKind(texto), tipo, texto);
    }
  });

  it('does not hang on a huge or repetitive name', () => {
    const inicio = Date.now();
    for (const parte of ['a', 'senha ', 'de', 'aB', 'pin ', 'num cartao ', 'codigo ', 'user ', '\u0301']) {
      for (let i = 0; i < 50; i += 1) isSecretName(parte.repeat(100_000));
    }
    assert.ok(Date.now() - inicio < 1500, `levou ${Date.now() - inicio} ms`);
  });
});

describe('chrome_network_json: secrets by name', () => {
  const VALOR = 'VALOR-OPACO-1';
  const nomes = Object.values(SECRETOS).flat();

  it('redacts each name, at any depth, value type and through jsonPath', () => {
    for (const nome of nomes) {
      const dado = { [nome]: VALOR };
      const corpo = JSON.stringify({ ...dado, lista: [dado], a: { b: dado }, ok: 1 });
      const inteiro = sanitizeNetworkJsonPayload(corpo);
      assert.ok(!inteiro.text!.includes(VALOR), nome);
      assert.ok(inteiro.text!.includes('"ok":1'), nome);
      if (nome.includes('.')) continue;
      for (const caminho of [nome, `a.b.${nome}`, `lista.0.${nome}`]) {
        const r = sanitizeNetworkJsonPayload(corpo, { jsonPath: caminho });
        assert.ok(!JSON.stringify(r).includes(VALOR), caminho);
      }
    }
    const objetos = JSON.stringify({ accessToken: { bruto: VALOR }, senha: [VALOR], cookie: { a: { b: VALOR } } });
    assert.ok(!sanitizeNetworkJsonPayload(objetos).text!.includes(VALOR));
    for (const jsonPath of ['accessToken.bruto', 'senha.0', 'cookie.a.b', 'cookie.a']) {
      assert.ok(!JSON.stringify(sanitizeNetworkJsonPayload(objetos, { jsonPath })).includes(VALOR), jsonPath);
    }
  });

  it('joins the parent name with the child name, and opens a card that is just a screen block', () => {
    const corpo = JSON.stringify({
      session: { id: VALOR },
      card: { titulo: 'Vendas', number: VALOR, dados: { number: VALOR, cvv: VALOR } },
      api: { key: VALOR },
      client: { secret: VALOR },
      access: [{ token: VALOR }],
    });
    const r = sanitizeNetworkJsonPayload(corpo);
    assert.ok(!r.text!.includes(VALOR), r.text);
    assert.match(r.text!, /"titulo":"Vendas"/);
    for (const jsonPath of ['card.number', 'card.dados.number', 'card.dados', 'api.key', 'session.id']) {
      assert.ok(!JSON.stringify(sanitizeNetworkJsonPayload(corpo, { jsonPath })).includes(VALOR), jsonPath);
    }
    assert.equal(sanitizeNetworkJsonPayload(corpo, { jsonPath: 'card.titulo' }).text, '"Vendas"');
  });

  it('keeps the innocent names', () => {
    const dado = Object.fromEntries(INOCENTES.filter(Boolean).map((n) => [n, 7]));
    assert.deepEqual(redactSensitiveJsonValue(dado), dado);
  });

  it('{ name, value } pair: the secret name is in the value of another key', () => {
    const pares = [
      { name: 'password', value: VALOR }, { key: 'accessToken', value: VALOR }, { nome: 'senha', valor: VALOR },
      { campo: 'novaSenha', valor: [VALOR] }, { field: 'cvv', value: { bruto: VALOR } }, { Name: 'Set-Cookie', Value: VALOR },
      { label: 'Código de segurança', id: 7, value: VALOR }, { name: 'x', id: 'api_token', value: VALOR }, { name: 'cpf', content: VALOR },
    ];
    for (const par of pares) {
      const corpo = JSON.stringify({ campos: [par, { name: 'cidade', value: 'Lisboa' }], solto: par });
      const r = sanitizeNetworkJsonPayload(corpo);
      assert.ok(!r.text!.includes(VALOR), r.text);
      assert.match(r.text!, /Lisboa/);
      const chave = Object.keys(par).at(-1)!;
      for (const jsonPath of [`campos.0.${chave}`, `solto.${chave}`, 'campos.0', 'solto']) {
        const p = sanitizeNetworkJsonPayload(corpo, { jsonPath });
        assert.ok(!JSON.stringify(p).includes(VALOR), `${jsonPath}: ${JSON.stringify(p)}`);
      }
    }
    assert.equal(sanitizeNetworkJsonPayload(JSON.stringify([{ name: 'cidade', value: 'Lisboa' }]), { jsonPath: '0.value' }).text, '"Lisboa"');
    const comum = { name: 'tokenCount', value: 3, id: 'x', label: 'Total' };
    assert.deepEqual(redactSensitiveJsonValue(comum), comum);
  });

  it('an invalid JSON error does not quote the body', () => {
    for (const corpo of [`${VALOR} {`, `{"senha": ${VALOR}`, `<html>${VALOR}`, '']) {
      const r = sanitizeNetworkJsonPayload(corpo);
      assert.deepEqual(r, { ok: false, error: 'Response body is not valid JSON.' });
    }
  });
});
