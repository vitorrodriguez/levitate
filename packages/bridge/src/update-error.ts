import type { UpdateErrorCode } from '@agy-chrome/shared';

/** Failure with a known reason. `detail` is for the server log: it does not go to the panel. */
export class UpdateError extends Error {
  constructor(
    readonly code: UpdateErrorCode,
    readonly detail = ''
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

const DISK_FULL = new Set(['ENOSPC', 'EDQUOT']);
/** On Windows, a folder or file open in another program. */
export const IN_USE = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

export function toUpdateError(err: unknown): UpdateError {
  if (err instanceof UpdateError) return err;
  const code = (err as NodeJS.ErrnoException | null)?.code ?? '';
  const detail = err instanceof Error ? err.message : String(err);
  if (DISK_FULL.has(code)) return new UpdateError('disk', detail);
  if (IN_USE.has(code)) return new UpdateError('in_use', detail);
  return new UpdateError('unknown', detail);
}
