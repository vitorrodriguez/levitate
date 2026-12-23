/**
 * Where a new version comes from and who signs it. The only place: the local program and the panel read
 * from here. With either of the two empty, one-button update is disabled and nothing about it shows.
 */

/** Public repository address, without a trailing slash: `https://github.com/<dono>/<projeto>`. */
export const REPOSITORY_URL: string = '';

/**
 * Ed25519 public keys (SPKI in base64), as `scripts/release/generate-key.mjs` shows them. The first one
 * signs; the second, if any, is the backup in case the first is lost.
 */
export const UPDATE_PUBLIC_KEYS: readonly string[] = [];

/** Three numbers only, because Chrome accepts nothing else in the extension manifest. */
export const VERSION_FORMAT = /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/;

/** Negative if `a` is older than `b`. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => version.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
