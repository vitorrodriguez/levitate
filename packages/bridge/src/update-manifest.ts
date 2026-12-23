/**
 * What the owner signs: a JSON text with the version and the SHA-256 of the zip. The checksum published
 * next to the zip only proves the download was not damaged; whoever takes over the GitHub account replaces
 * both. Not so with the signature: the private key was never there.
 */
import crypto from 'node:crypto';
import { VERSION_FORMAT } from '@agy-chrome/shared';
import { z } from 'zod';
import { UpdateError } from './update-error.js';

export const ENVELOPE_FORMAT = 'levitate-update-1';
/** Goes into the signature computation: nothing signed for another purpose counts as a new version. */
const CONTEXT = Buffer.from(`${ENVELOPE_FORMAT}\n`, 'utf8');
export const MAX_ENVELOPE_BYTES = 64 * 1024;
export const MAX_PACKAGE_BYTES = 60 * 1024 * 1024;
export const MAX_NOTES = 6;
export const MAX_NOTE_LENGTH = 200;

const notes = z.array(z.string().min(1).max(MAX_NOTE_LENGTH)).max(MAX_NOTES);
// `z.object` discards extra fields: a future version can add some without breaking the old ones.
const manifestSchema = z.object({
  version: z.string().regex(VERSION_FORMAT),
  package: z.object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.zip$/),
    size: z.number().int().min(1).max(MAX_PACKAGE_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  minNode: z.number().int().min(20).max(1000),
  permissions: z.array(z.string().min(1).max(100)).max(100),
  notes: z.object({ pt: notes, en: notes }),
});

export type ReleaseManifest = z.infer<typeof manifestSchema>;

/** `null` if it is not an Ed25519 public key. */
export function readPublicKey(spkiBase64: string): crypto.KeyObject | null {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(spkiBase64, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

export const signedBytes = (manifestText: string): Buffer => Buffer.concat([CONTEXT, Buffer.from(manifestText, 'utf8')]);

export const sealEnvelope = (manifestText: string, privateKey: crypto.KeyObject): string =>
  `${JSON.stringify(
    {
      format: ENVELOPE_FORMAT,
      manifest: manifestText,
      signature: crypto.sign(null, signedBytes(manifestText), privateKey).toString('base64'),
    },
    null,
    2
  )}\n`;

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Verifies the signature before looking at what the text says. */
export function openEnvelope(text: string, publicKeys: readonly string[]): ReleaseManifest {
  const { format, manifest, signature } = (parse(text) ?? {}) as Record<string, unknown>;
  if (format !== ENVELOPE_FORMAT || typeof manifest !== 'string' || typeof signature !== 'string') {
    throw new UpdateError('signature', 'unknown format');
  }
  const bytes = signedBytes(manifest);
  const proof = Buffer.from(signature, 'base64');
  const keys = publicKeys.map(readPublicKey).filter((key) => key !== null);
  if (!keys.some((key) => crypto.verify(null, bytes, key, proof))) throw new UpdateError('signature');
  const parsed = manifestSchema.safeParse(parse(manifest));
  if (!parsed.success) throw new UpdateError('damaged', 'manifest in the wrong format');
  return parsed.data;
}

export function assertPackageBytes(zip: Buffer, expected: ReleaseManifest['package']): void {
  const sha256 = crypto.createHash('sha256').update(zip).digest('hex');
  if (zip.length !== expected.size || sha256 !== expected.sha256) throw new UpdateError('damaged', 'zip differs from the signed one');
}
