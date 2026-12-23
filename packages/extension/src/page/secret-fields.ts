import { secretLabelKind, secretNameKind, secretNameWords, type SecretNameKind } from '@agy-chrome/shared';

/**
 * Fields whose value never leaves the page. CPF and CNPJ are not included: the person needs to check what
 * was filled in.
 */
export type SecretKind = Exclude<SecretNameKind, 'document'>;

export interface FieldHints {
  tag?: string;
  type?: string;
  autocomplete?: string;
  /** Program names: name, id, formcontrolname. */
  names: Array<string | null | undefined>;
  /** Texts the person reads: label, placeholder, aria-label. */
  labels: Array<string | null | undefined>;
}

/** Input types that do not hold typed text. */
const NOT_TEXT = /^(?:checkbox|radio|button|submit|reset|image|file|range|color|date|datetime-local|month|week|time)$/;

/** From most to least serious: password and CVV also ask for approval to fill. */
const BY_GRAVITY: SecretKind[] = ['password', 'cvv', 'code', 'card', 'session', 'token'];

export function secretFieldKind(hints: FieldHints): SecretKind | null {
  const type = (hints.type || '').toLowerCase();
  if (type === 'password') return 'password';
  if (hints.tag === 'select' || NOT_TEXT.test(type)) return null;

  for (const token of (hints.autocomplete || '').toLowerCase().split(/\s+/)) {
    if (token === 'cc-csc') return 'cvv';
    if (token.startsWith('cc-')) return 'card';
    if (token === 'one-time-code') return 'code';
    if (token === 'current-password' || token === 'new-password') return 'password';
  }

  const found = new Set<SecretNameKind | null>([
    // `sessao` in a Portuguese form is the time of an appointment or a movie, not the key.
    ...hints.names.map((n) => (secretNameWords(n || '') === 'sessao' ? null : secretNameKind(n || '', 'document'))),
    ...hints.labels.map((l) => secretLabelKind(l || '', 'document')),
  ]);
  return BY_GRAVITY.find((kind) => found.has(kind)) ?? null;
}
