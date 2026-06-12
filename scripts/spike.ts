/**
 * M1 spike — standalone, no Homebridge.
 *
 * Proves the end-to-end path and exists to EMPIRICALLY RESOLVE the open
 * questions in spec §13. Run it against a real player, drive the REPL, and
 * record what you observe in docs/M1-FINDINGS.md.
 *
 *   npm run spike        (loads .env automatically; needs YOTO_CLIENT_ID)
 *
 * Flow: load/refresh tokens → (link if needed) → list devices → pick one →
 * bootstrap via REST → connect MQTT → live print + interactive REPL.
 */
import { createServer } from 'node:http';
import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

import { AuthSession, buildAuthorizeUrl } from '../src/auth/oauthClient.ts';
import { generatePkcePair } from '../src/auth/pkce.ts';
import { TokenStore } from '../src/auth/tokenStore.ts';
import { YotoRestClient } from '../src/api/yotoRestClient.ts';
import type { Device } from '../src/api/types.ts';
import { YotoMqttClient } from '../src/mqtt/yotoMqttClient.ts';
import {
  hexToRgb,
  pause,
  requestEvents,
  requestStatus,
  resume,
  setAmbient,
  setSleepTimer,
  setVolume,
  startCard,
  stop,
} from '../src/mqtt/commands.ts';
import { REDIRECT_HOST, REDIRECT_PORT, REDIRECT_URI } from '../src/settings.ts';

function ts(): string {
  return new Date().toISOString().slice(11, 23);
}
function log(msg: string): void {
  stdout.write(`[${ts()}] ${msg}\n`);
}

/** Run the PKCE authorize flow: loopback auto-capture OR pasted code. */
async function link(clientId: string, auth: AuthSession): Promise<void> {
  const { verifier, challenge } = generatePkcePair();
  const state = Math.random().toString(36).slice(2);
  // YOTO_SCOPES overrides the default scope set — useful when your OAuth app
  // hasn't been granted one of them (e.g. family:device-status:view), which
  // surfaces as access_denied "scopes that have not been pre-approved".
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

  const code = await captureCode(state);
  await auth.linkWithCode(code, verifier);
}

/** Race a loopback HTTP listener against a pasted-code prompt. */
function captureCode(expectedState: string): Promise<string> {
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

function pickDevice(devices: Device[]): Device | undefined {
  const pinned = process.env.YOTO_DEVICE_ID;
  if (pinned) {
    return devices.find((d) => d.deviceId === pinned);
  }
  return devices.find((d) => d.online) ?? devices[0];
}

const HELP = `
Commands:
  vol <0-100>     set volume (watch the VOLUME ROUND-TRIP line)
  pause | resume | stop
  night <rrggbb> | night off     set ambient LED
  card <cardId>                  start a card by yoto.io id
  sleep <minutes> | sleep off    set sleep timer
  status | events                request a state refresh
  raw                            toggle raw-topic logging on/off
  help                           show this
  quit                           clean shutdown
`;

async function main(): Promise<void> {
  const clientId = process.env.YOTO_CLIENT_ID;
  if (!clientId) {
    log('ERROR: set YOTO_CLIENT_ID (see .env.example). Aborting.');
    process.exitCode = 1;
    return;
  }

  const auth = new AuthSession(clientId, TokenStore.spikeDefault(), log);
  if (!auth.isLinked) {
    await link(clientId, auth);
  } else {
    log('Found stored tokens; refreshing proactively if needed.');
    await auth.getAccessToken(); // forces rotation if near expiry
  }

  const rest = new YotoRestClient(auth, log);
  log('Discovering devices (GET /device-v2/devices/mine) …');
  const devices = await rest.getDevicesMine();
  if (devices.length === 0) {
    log('No devices on this account. Nothing to do.');
    return;
  }
  for (const d of devices) {
    log(`  device ${d.deviceId}  name="${d.name ?? '?'}"  online=${d.online ?? '?'}  type=${d.productType ?? d.deviceFamily ?? '?'}`);
  }

  const device = pickDevice(devices);
  if (!device) {
    log('Pinned YOTO_DEVICE_ID not found among devices. Aborting.');
    return;
  }
  log(`Using device ${device.deviceId} ("${device.name ?? '?'}").`);

  // Bootstrap via REST (deprecated status path) — tolerate failure/absence.
  try {
    const status = await rest.getStatus(device.deviceId);
    log(`REST bootstrap status: battery=${status.batteryLevelPercentage ?? '?'}% ` +
      `charging=${status.isCharging ?? '?'} temp=${status.temperatureCelcius ?? '?'}C ` +
      `nightlight=${status.nightlightMode ?? '?'}`);
  } catch (err) {
    log(`REST status bootstrap failed (ok, it's deprecated): ${(err as Error).message}`);
  }

  // --- MQTT ---
  let rawLogging = true;
  let lastSentVolume: number | null = null;

  const mqtt = new YotoMqttClient(
    device.deviceId,
    auth,
    {
      onConnect: () => log('MQTT: subscribed to device/<id>/# and primed events+status.'),
      onOffline: (reason) => log(`MQTT offline: ${reason} (will reconnect with backoff)`),
      onRawTopic: (topic, payload) => {
        if (rawLogging) {
          const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
          log(`  RAW topic="${topic}" payload=${body?.slice(0, 300)}`);
        }
      },
      onEvents: (e) => {
        log(`EVENTS: status=${e.playbackStatus ?? '?'} vol=${e.volume ?? '?'}/${e.volumeMax ?? '?'} ` +
          `track="${e.trackTitle ?? ''}" card=${e.cardId ?? ''} sleep=${e.sleepTimerActive ?? '?'}`);
        if (lastSentVolume !== null && e.volume !== undefined) {
          log(`  VOLUME ROUND-TRIP: sent volume/set=${lastSentVolume} → events.volume=${e.volume} volumeMax=${e.volumeMax ?? '?'}  [§13 Q1: record this!]`);
          lastSentVolume = null;
        }
      },
      onStatus: (s) => {
        log(`STATUS: battery=${s.batteryLevel ?? '?'}% charging=${s.charging ?? '?'} als=${s.als ?? '?'} ` +
          `fw=${s.fwVersion ?? '?'} nightlight=${s.nightlightMode ?? '?'} card=${s.cardInserted ?? '?'}`);
      },
      onResponse: (r) => {
        log(`RESPONSE: requestId=${r.requestId ?? '?'} status=${JSON.stringify(r.status)}  [verify resource keys against commands.ts]`);
      },
    },
    log,
  );

  await mqtt.start();

  // --- REPL ---
  stdout.write(HELP);
  const rl = readline.createInterface({ input: stdin, output: stdout, prompt: 'yoto> ' });

  const shutdown = async (): Promise<void> => {
    log('Shutting down …');
    rl.close();
    await mqtt.stop();
    log('Done. (Homebridge was never involved.)');
    process.exit(0);
  };
  rl.on('SIGINT', () => void shutdown());

  rl.prompt();
  for await (const line of rl) {
    const [cmd, ...rest2] = line.trim().split(/\s+/);
    const arg = rest2[0];
    try {
      switch (cmd) {
        case '':
          break;
        case 'help':
          stdout.write(HELP);
          break;
        case 'quit':
        case 'exit':
          await shutdown();
          return;
        case 'raw':
          rawLogging = !rawLogging;
          log(`raw-topic logging ${rawLogging ? 'ON' : 'OFF'}`);
          break;
        case 'vol': {
          const n = Number(arg);
          if (!Number.isFinite(n)) {
            log('usage: vol <0-100>');
            break;
          }
          lastSentVolume = Math.round(n);
          log(`sending volume/set ${lastSentVolume} …`);
          await setVolume(mqtt, n).then((v) => log(`  → ${v}`));
          break;
        }
        case 'pause':
          await pause(mqtt).then((v) => log(`  pause → ${v}`));
          break;
        case 'resume':
          await resume(mqtt).then((v) => log(`  resume → ${v}`));
          break;
        case 'stop':
          await stop(mqtt).then((v) => log(`  stop → ${v}`));
          break;
        case 'night': {
          if (!arg) {
            log('usage: night <rrggbb> | night off');
            break;
          }
          await setAmbient(mqtt, hexToRgb(arg)).then((v) => log(`  ambients → ${v}`));
          break;
        }
        case 'card': {
          if (!arg) {
            log('usage: card <cardId>');
            break;
          }
          await startCard(mqtt, arg).then((v) => log(`  card/start → ${v}`));
          break;
        }
        case 'sleep': {
          const seconds = arg === 'off' ? 0 : Number(arg) * 60;
          if (!Number.isFinite(seconds)) {
            log('usage: sleep <minutes> | sleep off');
            break;
          }
          await setSleepTimer(mqtt, seconds).then((v) => log(`  sleep-timer → ${v}`));
          break;
        }
        case 'status':
          requestStatus(mqtt);
          log('requested status refresh');
          break;
        case 'events':
          requestEvents(mqtt);
          log('requested events refresh');
          break;
        default:
          log(`unknown command "${cmd}" — type help`);
      }
    } catch (err) {
      // Command FAIL/timeout is expected for some probes (e.g. resume with no
      // card context, §13 Q3). Log and keep going — never crash the REPL.
      log(`command error: ${(err as Error).message}`);
    }
    rl.prompt();
  }
  await shutdown();
}

main().catch((err) => {
  log(`FATAL: ${(err as Error).stack ?? String(err)}`);
  process.exit(1);
});
