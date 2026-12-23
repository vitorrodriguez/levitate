/** Which secret a field name, JSON key or argument indicates. */
export type SecretNameKind =
  | 'password'
  | 'cvv'
  | 'code'
  | 'card'
  | 'document'
  | 'session'
  | 'token';

/**
 * "cardCvv", "API_KEY", "x-api-key" and "Código de Segurança" become lowercase words, without accents,
 * separated by a space. Invisible characters used to disguise the name are discarded.
 */
export function secretNameWords(name: string): string {
  return name
    .slice(0, 200)
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u00ad\u200b-\u200f\u2060-\u2064\ufeff]/g, '')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/[^a-z\d]+/g, ' ')
    .trim();
}

/** Talks about the secret, without being it: "tokenCount", "passwordPolicy", "has_token", "max_tokens". */
const ABOUT_A_SECRET = new RegExp(
  [
    '^(?:has|is|needs?|requires?|requer|exige|tem|show|hide|allow|accept|enable|disable|use|max|min) ',
    ' (?:count|counts|counter|total|limit|limits|quota|usage|used|left|remaining|length|len|size' +
      '|type|kind|status|state|label|placeholder|policy|rules?|strength|required|enabled|disabled' +
      '|valid|invalid|validated|verified|expired|expires|expiry|expiration|expires (?:in|at)|(?:created|updated|changed) at' +
      '|ttl|lifetime|age|endpoint|error|errors|visible|consent|banner|preferences|version|symbol|name|brand|per \\w+' +
      '|quantidade|qtd|tamanho|tipo|valid[oa]|obrigatori[oa]|expirad[oa]|expiracao)$',
    // Language model token count: always plural and preceded by what was counted.
    '\\b(?:max|min|total|prompt|completion|input|output|cached|reasoning|estimated|text|image|audio|used|remaining|num) tokens$',
  ].join('|')
);

/** What surrounds `pass` when it is the password. Alone it will not do: "by-pass", "boarding pass". */
const PASS_OF =
  'user|usr|usuario|login|admin|root|db|my|new|old|nova|atual|current|account|auth|app|client|smtp|ftp|ssh|email|mail|wifi|confirm|repeat|txt|inp|input|fld|field';

const KEY_OF = 'api|private|secret|access|signing|encryption|master|auth|consumer|subscription';

// No `\b` where the name usually comes joined: "userpassword", "novasenha", "accesstoken", "numerocartao".
const BY_NAME: Array<[SecretNameKind, RegExp]> = [
  [
    'password',
    // "desenha", "redesenhar" and "resenha" contain "senha", but only when the word starts there.
    new RegExp(
      '(?<!\\b(?:de|re|rede))senha|\\bsenha|password(?!less)|passwd|passcode|passphrase|contrasena|palavra ?passe' +
        '|\\bpwd|pwd\\b|pswd|psw\\b|\\bpin(?: ?(?:code|number|value|hash|digits|block)| confirm\\w*)?$' +
        `|^(?:(?:${PASS_OF}) )*pass(?: confirm\\w*)?$|\\b(?:user|usr|login|admin|db)pass$` +
        // Transaction password of banks and brokers.
        '|(?<!\\btipo (?:de )?)assinatura ?eletronica'
    ),
  ],
  [
    'cvv',
    /cvv|cvc|\bccv|ccv\b|\bcsc\b|\bcvn\b|security ?code|card ?verification|codigo ?(?:de ?)?seguranca|\bcod(?:igo)? ?(?:de ?)?seg(?:uranca)?\b/,
  ],
  [
    'code',
    new RegExp(
      '\\bt?otp(?: ?code)?\\b|\\b(?:2 ?fa|mfa)(?: (?:code|token|secret))?$|one ?time ?(?:code|password|pin)|two ?factor ?code' +
        '|\\b(?:verification|authentication|auth|sms) ?code|codigo ?(?:de ?)?(?:verificacao|autenticacao|confirmacao|sms)' +
        '|\\bcod(?:igo)? (?:(?:que|de acesso|foi|te|lhe|voce) )*(?:enviad|enviam|recebid|recebe)\\w* (?:\\w+ ){0,3}(?:sms|whats ?app|e ?mail|celular|telefone)\\b' +
        '|\\bcod(?:igo)? (?:de |com )?(?:[4-8]|quatro|cinco|seis|sete|oito) digitos\\b' +
        '|\\b[4-8] digit (?:\\w+ )?code\\b|\\bcode (?:we )?sent to\\b'
    ),
  ],
  [
    'card',
    /^card$|(?:credit|debit) ?card(?: ?(?:number|num|no|nr))?$|cards? ?(?:number|num|nr|pan)\b|\bcard no$|\bcc ?num(?:ber)?\b|^(?:numero |num |nro |nr |n |no )?(?:do |de )?cartao(?: (?:de )?(?:credito|debito))?$|(?:numero|num|nro) ?(?:do ?|de ?)?cartao(?! (?:(?:do|de|nacional) )*(?:sus|saude)\b)|cartao ?(?:numero|num|nro)/,
  ],
  ['document', /cpf|cnpj/],
  [
    'session',
    /cookies?(?: ?(?:header|value|string|jar|id))?$|^(?:user |auth |php |asp net )?(?:session|sessao)$|(?:session|sessao|\bj?sess|\bphpsess) ?(?:id|key|hash|value|cookie)s?$|^sid$/,
  ],
  [
    'token',
    new RegExp(
      'tokens?\\b|\\btoken|(?:secret|segredo)s?\\b|\\bsecret ?(?:key|value|id)\\b' +
        `|(?:${KEY_OF}) ?keys?\\b|chave ?(?:de |da )?(?:api|secreta|privada)\\b` +
        '|\\bjwt|\\bbearer\\b|[cx]srf|authorization(?: (?:header|code|value))?$'
    ),
  ],
];

/** `token` stuck at the start of another word that is not a secret. */
const TOKEN_LOOKALIKE = /\btoken(?:i[sz]|ize|ism|omic)\w*/g;

function kindOf(words: string, except?: SecretNameKind): SecretNameKind | null {
  for (const [kind, pattern] of BY_NAME) if (kind !== except && pattern.test(words)) return kind;
  return null;
}

/**
 * The project's single list of secret names: `chrome_network_json`, audit log and forms. Returns the type
 * of secret the name indicates, or `null`. `except` leaves one type out.
 */
export function secretNameKind(name: string, except?: SecretNameKind): SecretNameKind | null {
  const words = secretNameWords(name).replace(/(?: \d+)+$/, '').replace(TOKEN_LOOKALIKE, '');
  return !words || ABOUT_A_SECRET.test(words) ? null : kindOf(words, except);
}

/**
 * The same for the text the person reads next to a field. There "Senha obrigatória" and "CVV (required)"
 * are the secret itself, not information about it.
 */
export function secretLabelKind(label: string, except?: SecretNameKind): SecretNameKind | null {
  const words = secretNameWords(label).replace(TOKEN_LOOKALIKE, '');
  // A "Session" the person reads is that of a movie or an appointment; the identifier says "ID" or
  // "cookie".
  if (!words || /^(?:session|sessao)$/.test(words)) return null;
  return /\bpin\b/.test(words) ? 'password' : kindOf(words, except);
}

export function isSecretName(name: string): boolean {
  return secretNameKind(name) !== null;
}
