/**
 * The update's only way out to the network. What chooses and checks the address is `update-download.ts`.
 */
import https from 'node:https';
import type { IncomingMessage } from 'node:http';

export type Transport = (url: URL, signal: AbortSignal) => Promise<IncomingMessage>;

/**
 * Nothing that identifies the person, the computer or the installed version. GitHub sees the IP address.
 */
export const openUrl: Transport = (url, signal) =>
  new Promise((resolve, reject) => {
    const options = { method: 'GET', signal, agent: false, headers: { 'User-Agent': 'Levitate', Accept: '*/*' } };
    https.request(url, options, resolve).on('error', reject).end();
  });
