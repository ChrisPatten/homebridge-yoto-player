/**
 * Manages one MQTT connection per player (spec §3.1) over a single shared auth
 * session. The broker auth model is per-device (clientId/username embed the
 * deviceId), so connections are NOT multiplexed; this class just owns the map.
 *
 * Each client forwards its typed pushes into the matching accessory. Because all
 * clients share ONE AuthSession, concurrent token expiry funnels through that
 * session's single refresh mutex (CLAUDE.md #1).
 */
import type { TokenProvider, YotoPlayerAccessoryLike } from './managerTypes.js';
import { YotoMqttClient } from './yotoMqttClient.js';

/** Canonical subscription set (M1-FINDINGS Q2): drop reportplay + echoes. */
const CANONICAL_SUBSCRIPTIONS = ['data/events', 'data/status', 'response'];

export interface ManagedPlayer {
  deviceId: string;
  accessory: YotoPlayerAccessoryLike;
}

export class YotoMqttManager {
  private readonly clients = new Map<string, YotoMqttClient>();
  private readonly accessories = new Map<string, YotoPlayerAccessoryLike>();
  private statusTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly auth: TokenProvider,
    private readonly log: (msg: string) => void,
    private readonly statusRequestSeconds: number,
  ) {}

  start(players: ManagedPlayer[]): void {
    for (const p of players) {
      this.addDevice(p);
    }
    this.startStatusPoll();
  }

  addDevice(player: ManagedPlayer): void {
    if (this.clients.has(player.deviceId)) {
      return;
    }
    const { deviceId, accessory } = player;
    const client = new YotoMqttClient(
      deviceId,
      this.auth,
      {
        // NOTE: no onConnect→online. The broker accepts our socket regardless of
        // whether the player is powered on, so `connect` is not presence (risk
        // #2). Presence comes from device pushes (onEvents/onStatus mark online)
        // + discovery; a closed socket means we genuinely can't reach it.
        onOffline: () => accessory.setOnline(false),
        onEvents: (e) => accessory.applyEvents(e),
        onStatus: (s) => accessory.applyStatus(s),
        onResponse: () => {
          /* command promises resolve inside the client; nothing to do here */
        },
      },
      this.log,
      { subscriptions: CANONICAL_SUBSCRIPTIONS },
    );
    accessory.attachClient(client);
    this.clients.set(deviceId, client);
    this.accessories.set(deviceId, accessory);
    client.start().catch((err) => {
      this.log(`MQTT start failed for ${deviceId}: ${(err as Error).message}`);
    });
  }

  async removeDevice(deviceId: string): Promise<void> {
    const client = this.clients.get(deviceId);
    if (!client) {
      return;
    }
    this.clients.delete(deviceId);
    this.accessories.delete(deviceId);
    await client.stop().catch(() => {});
  }

  private startStatusPoll(): void {
    // data/status is never pushed spontaneously (spec §6.2) — poll it. A live
    // player answers in ~150ms, so a missed answer is the offline signal: after
    // requesting, sweep any accessory we haven't heard from within the window.
    const staleMs = this.statusRequestSeconds * 1500;
    this.statusTimer = setInterval(() => {
      for (const [deviceId, client] of this.clients) {
        client.request('status/request');
        this.accessories.get(deviceId)?.sweep(staleMs);
      }
    }, this.statusRequestSeconds * 1000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    const clients = [...this.clients.values()];
    this.clients.clear();
    this.accessories.clear();
    await Promise.allSettled(clients.map((c) => c.stop()));
  }

  get isStopped(): boolean {
    return this.stopped;
  }
}
