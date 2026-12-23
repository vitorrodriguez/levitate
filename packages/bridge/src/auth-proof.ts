import crypto from 'node:crypto';
import { authProofText, type AuthProofLabel } from '@agy-chrome/shared';

export function newNonce(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function signProof(
  token: string,
  label: AuthProofLabel,
  parts: ReadonlyArray<string | number>
): string {
  return crypto.createHmac('sha256', token).update(authProofText(label, parts)).digest('hex');
}
