import type { ExtensionSettings } from './storage.js';
import type { ConnectionState } from './ui-messages.js';

type ConnectionFields = Pick<ExtensionSettings, 'bridgePort' | 'token'>;

/**
 * Reconnecting drops the action in progress: it runs on the page, but the agent gets an error and may
 * repeat it. Only a new port or token justifies that, or a connection that was already down.
 */
export function needsReconnect(
  before: ConnectionFields,
  after: ConnectionFields,
  state: ConnectionState
): boolean {
  if (before.bridgePort !== after.bridgePort || before.token !== after.token) return true;
  return state === 'disconnected' || state === 'auth_error';
}

/**
 * Connection part of the settings form. The token may be paired on its own after the form was filled; so
 * only the field the person edited goes into the patch.
 */
export function connectionPatchFromForm(form: {
  token: string;
  tokenEdited: boolean;
  port: string;
  portEdited: boolean;
  defaultPort: number;
}): Partial<ConnectionFields> {
  return {
    ...(form.tokenEdited ? { token: form.token.trim() } : {}),
    ...(form.portEdited ? { bridgePort: Number(form.port) || form.defaultPort } : {}),
  };
}
