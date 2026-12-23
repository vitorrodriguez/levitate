/**
 * Runs in a separate process, in the new version's folder, before it becomes current: loads the whole
 * program and reports the version. Does not read the configuration, open a port or write anything.
 */
import { BRIDGE_VERSION } from '@agy-chrome/shared';
import { main } from './main.js';

if (typeof main === 'function') process.stdout.write(BRIDGE_VERSION);
