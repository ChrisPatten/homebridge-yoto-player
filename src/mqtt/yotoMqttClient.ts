/**
 * One MQTT connection to one Yoto player over AWS IoT (wss).
 *
 * INVARIANTS:
 *  - reconnectPeriod: 0 (CLAUDE.md #2). The password is a short-lived JWT, so
 *    the library's built-in reconnect would loop forever with a stale token.
 *    All reconnection goes through the manual capped backoff here, which fetches
 *    a fresh access token first.
 *  - Never publish to bluetooth/* (CLAUDE.md #3). Not implemented anywhere.
 *
 * The spike subscribes to the WILDCARD `device/{id}/#` so every raw topic the
 * firmware publishes is observable — this is how M1 resolves the data/ prefix
 * and leading-slash question (spec §6.2 / §13 Q2) empirically.
 */
import { connect, type MqttClient } from 'mqtt';
import { randomUUID } from 'node:crypto';
import {
  BROKER_URL,
  MQTT_AUTHORIZER,
  TOKEN_REFRESH_BUFFER_SECONDS,
} from '../settings.js';
import { jwtExpiry } from '../auth/oauthClient.js';
import {
  type CommandResponse,
  type DeviceTelemetry,
  type PlaybackEvents,
  parseEvents,
  parseResponse,
  parseStatus,
} from './events.js';

export interface TokenProvider {
  getAccessToken(): Promise<string>;
}

export interface YotoMqttHandlers {
  onEvents?: (e: PlaybackEvents, raw: unknown) => void;
  onStatus?: (s: DeviceTelemetry, raw: unknown) => void;
  onResponse?: (r: CommandResponse) => void;
  /** Every inbound message, for raw-topic discovery. */
  onRawTopic?: (topic: string, payload: unknown) => void;
  onConnect?: () => void;
  onOffline?: (reason: string) => void;
}

interface Pending {
  resource: string;
  requestId: string;
  /** Response `status` keys that count as this command's ack (see below). */
  candidates: string[];
  resolve: (status: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * M1 FINDING (spec §6.3): the firmware does NOT echo our requestId, and the
 * resource key it uses in `status` follows NO consistent rule:
 *   command/card/pause     → {"card-pause": "OK"}     (joined, original order)
 *   command/volume/set     → {"set-volume": "OK"}     (joined, REVERSED!)
 *   command/ambients/set   → {"ambients": "OK"}       (first segment only)
 *   command/events/request → {"events": "OK"}         (first segment only)
 *   command/status/request → {"status/request": "OK"} (full subtopic)
 * So we correlate a response to a pending command by matching ANY of these
 * candidate spellings against the response keys (ignoring "req_body").
 */
export function candidateKeys(subtopic: string, resource: string): string[] {
  const parts = subtopic.split('/');
  return [
    ...new Set([
      subtopic, // "card/pause"
      parts.join('-'), // "card-pause"
      [...parts].reverse().join('-'), // "set-volume" (volume/set)
      parts[0] ?? subtopic, // "card" / "ambients" / "events"
      parts[parts.length - 1] ?? subtopic, // "pause"
      resource,
    ]),
  ];
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 120_000;
const COMMAND_TIMEOUT_MS = 5_000;

export class YotoMqttClient {
  private client: MqttClient | null = null;
  private readonly pending = new Map<string, Pending>();
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private tokenTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private lastState: 'connected' | 'offline' | 'init' = 'init';

  constructor(
    private readonly deviceId: string,
    private readonly auth: TokenProvider,
    private readonly handlers: YotoMqttHandlers,
    private readonly log: (msg: string) => void = () => {},
    /**
     * Topics (relative to `device/{id}/`) to subscribe on connect. Defaults to
     * the wildcard `#` for the M1 spike's raw-topic discovery; the plugin passes
     * the canonical `['data/events','data/status','response']` set (M1-FINDINGS
     * Q2) to drop reportplay noise and our own command echoes.
     */
    private readonly options: { subscriptions?: string[] } = {},
  ) {}

  private topic(suffix: string): string {
    return `device/${this.deviceId}/${suffix}`;
  }

  async start(): Promise<void> {
    this.closed = false;
    await this.openConnection();
  }

  private async openConnection(): Promise<void> {
    const token = await this.auth.getAccessToken();
    const noAlpn = process.env.YOTO_NO_ALPN === '1';

    const client = connect(BROKER_URL, {
      clientId: `DASH${this.deviceId}`,
      username: `${this.deviceId}?x-amz-customauthorizer-name=${MQTT_AUTHORIZER}`,
      password: token,
      keepalive: 300,
      reconnectPeriod: 0, // INVARIANT #2 — manual reconnect only
      protocolVersion: 4,
      // x-amzn-mqtt-ca ALPN is for native MQTT/TLS on :443, not the wss path.
      // Sent per the docs by default; YOTO_NO_ALPN=1 disables if it breaks the
      // websocket TLS handshake (itself an M1 finding to record).
      ...(noAlpn ? {} : { ALPNProtocols: ['x-amzn-mqtt-ca'] }),
    });
    this.client = client;

    client.on('connect', () => {
      this.reconnectAttempt = 0;
      this.transition('connected', 'MQTT connected');
      const subs = (this.options.subscriptions ?? ['#']).map((s) => this.topic(s));
      client.subscribe(subs, { qos: 0 }, (err) => {
        if (err) {
          this.log(`subscribe error: ${err.message}`);
        }
      });
      // Prime state on every (re)connect (spec §6.2).
      this.publishRaw(this.topic('command/events/request'), {});
      this.publishRaw(this.topic('command/status/request'), {});
      // Cycle the connection with a fresh token before this JWT expires.
      this.scheduleTokenCycle(token);
      this.handlers.onConnect?.();
    });

    client.on('message', (topic, payload) => this.route(topic, payload));

    client.on('error', (err) => {
      this.log(`MQTT error: ${err.message}`);
    });

    client.on('close', () => {
      if (!this.closed) {
        this.transition('offline', 'MQTT connection closed');
        this.scheduleReconnect();
      }
    });
  }

  private transition(state: 'connected' | 'offline', msg: string): void {
    // Rate-limit: one line per state change, not per attempt (CLAUDE.md #4).
    if (this.lastState !== state) {
      this.lastState = state;
      this.log(msg);
      if (state === 'offline') {
        this.handlers.onOffline?.(msg);
      }
    }
  }

  /**
   * Proactively cycle the connection shortly before the access token expires
   * (spec §6.2). The broker password is a short-lived JWT, so we reconnect with
   * a freshly minted token rather than waiting for a broker-side auth drop.
   *
   * Q5 (the exact broker behavior at expiry) is still open — this is a
   * conservative default; tune the buffer once the spike resolves Q5.
   */
  private scheduleTokenCycle(token: string): void {
    if (this.tokenTimer) {
      clearTimeout(this.tokenTimer);
      this.tokenTimer = null;
    }
    const exp = jwtExpiry(token);
    if (exp === null) {
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const delay = Math.max(5_000, (exp - now - TOKEN_REFRESH_BUFFER_SECONDS) * 1000);
    this.tokenTimer = setTimeout(() => {
      this.tokenTimer = null;
      if (this.closed) {
        return;
      }
      this.log('cycling MQTT connection ahead of access-token expiry');
      this.cleanupClient();
      this.openConnection().catch((err) => {
        this.log(`token-cycle reconnect failed: ${(err as Error).message}`);
        this.scheduleReconnect();
      });
    }, delay);
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) {
      return;
    }
    if (this.tokenTimer) {
      clearTimeout(this.tokenTimer);
      this.tokenTimer = null;
    }
    const exp = Math.min(
      RECONNECT_CAP_MS,
      RECONNECT_BASE_MS * 2 ** this.reconnectAttempt,
    );
    const jitter = Math.floor(Math.random() * (exp / 2));
    const delay = exp + jitter;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.cleanupClient();
      this.openConnection().catch((err) => {
        this.log(`reconnect failed: ${(err as Error).message}`);
        this.scheduleReconnect();
      });
    }, delay);
  }

  private route(topic: string, payload: Buffer): void {
    let json: unknown = undefined;
    const text = payload.toString('utf8');
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text; // some topics may carry non-JSON; keep raw
      }
    }
    this.handlers.onRawTopic?.(topic, json);

    // Match by suffix, tolerant of an unexpected leading slash.
    // M1 FINDING: the firmware dual-publishes `data/events`+`events` and
    // `data/status`+`status`. The `data/*` variants are canonical (the bare
    // `status` is raw hardware telemetry with a different shape). Route only the
    // `data/*` streams to typed handlers; bare ones remain visible via RAW.
    const suffix = topic.replace(`device/${this.deviceId}/`, '').replace(/^\//, '');
    if (suffix === 'data/events') {
      this.handlers.onEvents?.(parseEvents(json), json);
    } else if (suffix === 'data/status') {
      this.handlers.onStatus?.(parseStatus(json), json);
    } else if (suffix === 'response') {
      const resp = parseResponse(json);
      this.resolvePending(resp);
      this.handlers.onResponse?.(resp);
    }
  }

  private resolvePending(resp: CommandResponse): void {
    // requestId echo is unreliable on this firmware — correlate by candidate
    // resource keys (oldest matching pending wins). "req_body" is not a verdict.
    const keys = Object.keys(resp.status).filter((k) => k !== 'req_body');
    let entry: Pending | undefined;
    let matchedKey: string | undefined;
    outer: for (const p of this.pending.values()) {
      for (const k of keys) {
        if (p.candidates.includes(k)) {
          entry = p;
          matchedKey = k;
          break outer;
        }
      }
    }
    if (!entry || matchedKey === undefined) {
      return;
    }
    clearTimeout(entry.timer);
    this.pending.delete(entry.requestId);
    const verdict = resp.status[matchedKey] ?? 'OK';
    if (verdict === 'FAIL') {
      entry.reject(new Error(`command "${entry.resource}" returned FAIL`));
    } else {
      entry.resolve(verdict);
    }
  }

  private publishRaw(topic: string, payload: object): void {
    this.client?.publish(topic, JSON.stringify(payload), { qos: 0 });
  }

  /**
   * Publish a command carrying a requestId and await its response (OK), or
   * reject on FAIL / 5s timeout. `resource` is the best-guess key the firmware
   * uses in the response `status` map (verify against logged responses).
   */
  publishCommand(resource: string, subtopic: string, payload: object): Promise<string> {
    const requestId = randomUUID();
    const full = { ...payload, requestId };
    const candidates = candidateKeys(subtopic, resource);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`command "${resource}" timed out after ${COMMAND_TIMEOUT_MS}ms`));
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(requestId, { resource, requestId, candidates, resolve, reject, timer });
      this.publishRaw(this.topic(`command/${subtopic}`), full);
    });
  }

  /** Fire-and-forget request (no confirmation expected). */
  request(subtopic: string): void {
    this.publishRaw(this.topic(`command/${subtopic}`), {});
  }

  private cleanupClient(): void {
    if (this.tokenTimer) {
      clearTimeout(this.tokenTimer);
      this.tokenTimer = null;
    }
    if (this.client) {
      this.client.removeAllListeners();
      this.client.end(true);
      this.client = null;
    }
  }

  /** Clean shutdown — clears timers and closes the connection. */
  async stop(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.tokenTimer) {
      clearTimeout(this.tokenTimer);
      this.tokenTimer = null;
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('client stopped'));
    }
    this.pending.clear();
    await new Promise<void>((resolve) => {
      if (!this.client) {
        resolve();
        return;
      }
      this.client.end(false, {}, () => resolve());
    });
    this.client = null;
  }
}
