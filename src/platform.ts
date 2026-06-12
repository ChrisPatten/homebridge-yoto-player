/**
 * YotoPlatform — the Homebridge DynamicPlatformPlugin (spec §7).
 *
 * Lifecycle: validate config → (on didFinishLaunching) load/refresh tokens →
 * discover players → create/restore/prune accessories → start one MQTT
 * connection per player → poll discovery. Never throws out of an async path
 * (CLAUDE.md #4); an unconfigured/unlinked install logs a single hint and does
 * nothing (CLAUDE.md #5 / spec §7.2).
 */
import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import type { Device } from './api/types.js';
import { YotoRestClient } from './api/yotoRestClient.js';
import { AuthSession } from './auth/oauthClient.js';
import { TokenStore } from './auth/tokenStore.js';
import { YotoPlayerAccessory } from './accessories/yotoPlayerAccessory.js';
import { planReconcile } from './discovery.js';
import { type ManagedPlayer, YotoMqttManager } from './mqtt/yotoMqttManager.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

export type VolumeControl = 'none' | 'lightbulb' | 'fan';

export interface ResolvedOptions {
  playPauseSwitch: boolean;
  volumeControl: VolumeControl;
  updateAccessoryName: boolean;
  discoveryPollMinutes: number;
  statusRequestSeconds: number;
}

function resolveOptions(config: PlatformConfig): ResolvedOptions {
  const vc = config.volumeControl as string | undefined;
  return {
    playPauseSwitch: config.playPauseSwitch !== false,
    volumeControl: vc === 'none' || vc === 'fan' ? vc : 'lightbulb',
    updateAccessoryName: config.updateAccessoryName === true,
    discoveryPollMinutes: clampInt(config.discoveryPollMinutes, 10, 1, 1440),
    statusRequestSeconds: clampInt(config.statusRequestSeconds, 60, 15, 600),
  };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(n)));
}

export class YotoPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly options: ResolvedOptions;

  /** Restored accessories keyed by UUID (populated by configureAccessory). */
  private readonly accessories = new Map<string, PlatformAccessory>();
  /** Live player wrappers keyed by deviceId. */
  private readonly players = new Map<string, YotoPlayerAccessory>();
  private readonly ignored: Set<string>;

  private auth?: AuthSession;
  private rest?: YotoRestClient;
  private manager?: YotoMqttManager;
  private discoveryTimer: NodeJS.Timeout | null = null;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.options = resolveOptions(config);
    this.ignored = new Set((config.ignoredDevices as string[] | undefined) ?? []);

    const clientId = ((config.clientId as string | undefined) ?? '').trim();
    if (!clientId) {
      this.log.info(
        'Set your Yoto OAuth clientId in the plugin settings, then run `npm run link` to connect your account. (In-app linking arrives in a later release.)',
      );
      return;
    }

    this.auth = new AuthSession(
      clientId,
      TokenStore.forStoragePath(api.user.storagePath()),
      (m) => this.log.debug(m),
    );
    this.rest = new YotoRestClient(this.auth, (m) => this.log.debug(m));

    this.api.on('didFinishLaunching', () => void this.didFinishLaunching());
    this.api.on('shutdown', () => void this.shutdown());
  }

  /** Cache restored accessories; do not wire handlers yet (spec §7.3). */
  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
  }

  private async didFinishLaunching(): Promise<void> {
    if (!this.auth || !this.rest) {
      return;
    }
    if (!this.auth.isLinked) {
      this.log.info(
        'No stored Yoto tokens. Run `npm run link` to connect your account, then restart Homebridge.',
      );
      return;
    }
    try {
      await this.auth.getAccessToken(); // proactive refresh if near expiry
      const devices = await this.discoverDevices();
      this.log.info(`Discovered ${devices.length} Yoto player(s).`);

      this.manager = new YotoMqttManager(
        this.auth,
        (m) => this.log.debug(m),
        this.options.statusRequestSeconds,
      );
      const players = this.reconcileAndWire(devices);
      this.manager.start(players);

      this.discoveryTimer = setInterval(
        () => void this.rediscover(),
        this.options.discoveryPollMinutes * 60_000,
      );
    } catch (err) {
      this.log.error(`Yoto startup failed: ${(err as Error).message}`);
    }
  }

  private async rediscover(): Promise<void> {
    if (!this.rest || !this.manager) {
      return;
    }
    try {
      const devices = await this.discoverDevices();
      const players = this.reconcileAndWire(devices);
      // addDevice is idempotent — only genuinely new players connect.
      for (const p of players) {
        this.manager.addDevice(p);
      }
    } catch (err) {
      this.log.debug(`discovery poll failed: ${(err as Error).message}`);
    }
  }

  private async discoverDevices(): Promise<Device[]> {
    const devices = await this.rest!.getDevicesMine();
    return devices.filter((d) => !this.ignored.has(d.deviceId));
  }

  /**
   * Decide what to register/keep/remove, (re)build the live player wrappers, and
   * return the full managed set. Absence from discovery means OFFLINE, not gone
   * (offline players drop out of /devices/mine), so the only thing we unregister
   * is a player the user explicitly excluded via `ignoredDevices`.
   */
  private reconcileAndWire(discovered: Device[]): ManagedPlayer[] {
    const discoveredById = new Map(discovered.map((d) => [d.deviceId, d] as const));
    const cachedById = new Map<string, PlatformAccessory>();
    for (const acc of this.accessories.values()) {
      const id = acc.context.deviceId as string | undefined;
      if (id) {
        cachedById.set(id, acc);
      }
    }

    const { toWire, toRemove } = planReconcile(
      [...cachedById.keys()],
      [...discoveredById.keys()],
      [...this.ignored],
    );

    for (const deviceId of toRemove) {
      const acc = cachedById.get(deviceId);
      if (!acc) {
        continue;
      }
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
      this.accessories.delete(acc.UUID);
      this.players.delete(deviceId);
      void this.manager?.removeDevice(deviceId);
      this.log.info(`Removed player ${deviceId} (excluded via ignoredDevices).`);
    }

    const managed: ManagedPlayer[] = [];
    for (const deviceId of toWire) {
      // Prefer the live discovery record; for a player that's merely offline this
      // round, synthesize a minimal one from its cached accessory so it stays
      // registered and reconnects when powered back on.
      const device = discoveredById.get(deviceId) ?? {
        deviceId,
        name: cachedById.get(deviceId)?.displayName,
      };
      const player = this.ensurePlayer(device);
      if (discoveredById.has(deviceId)) {
        // Refresh presence from discovery's authoritative `online` flag; absent
        // players are left to the MQTT heartbeat (Not Responding until they wake).
        player.applyDiscovery(device);
      }
      managed.push({ deviceId, accessory: player });
    }
    return managed;
  }

  /** Get-or-create the accessory and its wrapper for one device. */
  private ensurePlayer(device: Device): YotoPlayerAccessory {
    const uuid = this.uuid(device.deviceId);
    let acc = this.accessories.get(uuid);
    if (!acc) {
      acc = new this.api.platformAccessory(
        device.name ?? 'Yoto Player',
        uuid,
        this.api.hap.Categories.SPEAKER,
      );
      acc.context.deviceId = device.deviceId;
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
      this.accessories.set(uuid, acc);
      this.log.info(`Added player ${device.deviceId} ("${device.name ?? '?'}").`);
    } else if (this.options.updateAccessoryName && device.name && acc.displayName !== device.name) {
      acc.displayName = device.name;
      this.api.updatePlatformAccessories([acc]);
    }

    let player = this.players.get(device.deviceId);
    if (!player) {
      player = new YotoPlayerAccessory(this, acc, device);
      this.players.set(device.deviceId, player);
    }
    return player;
  }

  private async shutdown(): Promise<void> {
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    await this.manager?.stop();
  }

  private uuid(deviceId: string): string {
    return this.api.hap.uuid.generate(`yoto:${deviceId}`);
  }
}
