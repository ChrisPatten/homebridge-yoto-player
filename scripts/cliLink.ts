/**
 * Interactive CLI account-linking flow, shared by `scripts/spike.ts` (M1) and
 * `scripts/link.ts` (M2 token bridge).
 *
 * This is a DEV-ONLY helper and deliberately lives under scripts/ (not src/) so
 * the published plugin never ships readline/loopback-server code. The real
 * in-browser linking (M4) reuses the lower primitives — buildAuthorizeUrl and
 * AuthSession.linkWithCode — not this terminal capture.
 *
 * It runs the PKCE authorize flow and races a loopback HTTP listener against a
 * pasted-code prompt, so it works whether or not the browser is on this host.
 */
import { createServer } from 'node:http';
import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

import { type AuthSession, buildAuthorizeUrl } from '../src/auth/oauthClient.js';
import { generatePkcePair } from '../src/auth/pkce.js';
import { REDIRECT_HOST, REDIRECT_PORT, REDIRECT_URI } from '../src/settings.js';

type Logger = (msg: string) => void;

/** Run the PKCE authorize flow: loopback auto-capture OR pasted code. */
export async function linkInteractive(
  clientId: string,
  auth: AuthSession,
  log: Logger,
): Promise<void> {
  const { verifier, challenge } = generatePkcePair();
  const state = Math.random().toString(36).slice(2);
  // YOTO_SCOPES overrides the default scope set — useful when your OAuth app
  // hasn't been granted one of them, which surfaces as access_denied "scopes
  // that have not been pre-approved".
  const scope = process.env.YOTO_SCOPES?.trim() || undefined;
  const url = buildAuthorizeUrl({ clientId, challenge, state, scope });
  if (scope) {
    log(`Using custom scopes: ${scope}`);
  }

  log('Not linked yet. Open this URL in a browser and sign in to Yoto:\n');
  stdout.write(`  ${url}\n\n`);
  log(`Waiting for the redirect to ${REDIRECT_URI} …`);
  log('(If your browser is on another machine, copy the `code` from the failed');
  log(' callback page and paste it here, then press Enter.)');

  const code = await captureCode(state, log);
  await auth.linkWithCode(code, verifier);
}

/** Race a loopback HTTP listener against a pasted-code prompt. */
function captureCode(expectedState: string, log: Logger): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (code: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      server.close();
      rl.close();
      resolve(code);
    };

    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://${REDIRECT_HOST}:${REDIRECT_PORT}`);
      const code = u.searchParams.get('code');
      const returnedState = u.searchParams.get('state');
      const oauthError = u.searchParams.get('error');
      if (oauthError) {
        const desc = u.searchParams.get('error_description') ?? '';
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(`<h2>Yoto sign-in failed: ${oauthError}</h2><p>${desc}</p>`);
        log(`OAuth error: ${oauthError} — ${desc}`);
        if (/pre-approved/i.test(desc)) {
          log('Hint: enable that scope on your app in the Yoto dashboard, OR set');
          log('YOTO_SCOPES to a reduced set (drop the unapproved one) and retry.');
        }
        server.close();
        rl.close();
        reject(new Error(`OAuth ${oauthError}: ${desc}`));
        return;
      }
      if (!code) {
        res.writeHead(404).end('no code');
        return;
      }
      if (returnedState && returnedState !== expectedState) {
        res.writeHead(400).end('state mismatch');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<h2>Yoto linked.</h2><p>You can close this tab and return to the terminal.</p>');
      log('Received authorization code via loopback.');
      finish(code);
    });
    server.on('error', (err) => {
      log(`loopback listener unavailable (${(err as Error).message}); paste the code instead.`);
    });
    server.listen(REDIRECT_PORT, REDIRECT_HOST);

    const rl = readline.createInterface({ input: stdin, output: stdout });
    rl.question('Paste code (or full redirect URL): ')
      .then((answer) => {
        const trimmed = answer.trim();
        if (!trimmed) {
          return;
        }
        let code = trimmed;
        if (trimmed.includes('code=')) {
          try {
            code = new URL(trimmed).searchParams.get('code') ?? trimmed;
          } catch {
            code = trimmed.split('code=')[1]?.split('&')[0] ?? trimmed;
          }
        }
        finish(code);
      })
      .catch(reject);
  });
}
