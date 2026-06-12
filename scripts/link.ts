/**
 * M2 token bridge — seed OAuth tokens into the Homebridge storage dir so the
 * plugin is testable before the real custom UI lands in M4.
 *
 *   npm run link        (loads .env automatically; needs YOTO_CLIENT_ID)
 *
 * Writes `<storageDir>/yoto-player/tokens.json` (mode 0600). The storage dir
 * defaults to ~/.homebridge-dev (the dev Homebridge `-U` path per CLAUDE.md);
 * override with HOMEBRIDGE_STORAGE_PATH to match your Homebridge instance.
 *
 * Reuses the exact M1 auth path (single-use refresh, atomic persist), so a
 * token file produced here is identical to what the plugin would manage.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stdout } from 'node:process';

import { AuthSession } from '../src/auth/oauthClient.js';
import { TokenStore } from '../src/auth/tokenStore.js';
import { linkInteractive } from './cliLink.js';

function ts(): string {
  return new Date().toISOString().slice(11, 23);
}
function log(msg: string): void {
  stdout.write(`[${ts()}] ${msg}\n`);
}

async function main(): Promise<void> {
  const clientId = process.env.YOTO_CLIENT_ID;
  if (!clientId) {
    log('ERROR: set YOTO_CLIENT_ID (see .env.example). Aborting.');
    process.exitCode = 1;
    return;
  }

  const storageDir =
    process.env.HOMEBRIDGE_STORAGE_PATH || join(homedir(), '.homebridge-dev');
  const store = TokenStore.forStoragePath(storageDir);
  log(`Token store: ${storageDir}/yoto-player/tokens.json`);

  const auth = new AuthSession(clientId, store, log);
  if (auth.isLinked) {
    log('Already linked. Refreshing to verify the stored token still works …');
    await auth.getAccessToken();
    log('Token is valid. Nothing to do. (Delete the file to re-link.)');
    return;
  }

  await linkInteractive(clientId, auth, log);
  log('Linked. Tokens written to the Homebridge storage dir.');
  log('Now (re)start Homebridge with a YotoPlayer platform block to pick them up.');
}

main().catch((err) => {
  log(`FATAL: ${(err as Error).stack ?? String(err)}`);
  process.exit(1);
});
