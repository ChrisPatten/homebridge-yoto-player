/**
 * Service wiring for one Yoto player (spec §5).
 *
 * M2 scope: AccessoryInformation, a SmartSpeaker (media state + volume/mute),
 * and a Play switch — all wired to MQTT with optimistic updates and
 * response/events reconciliation. Battery, nightlight, sensors, sleep timer and
 * card shortcuts arrive in M3.
 *
 * State flows ONE way (CLAUDE.md): MQTT push → manager → applyEvents/applyStatus
 * here → cached state + characteristic updates. HomeKit GET handlers read the
 * cache synchronously (never the network); SET handlers publish, update
 * optimistically, and reconcile on the command response / next events.
 */
import type {
  CharacteristicValue,
  PlatformAccessory,
  Service,
} from 'homebridge';

import type { Device } from '../api/types.js';
import type { DeviceTelemetry, PlaybackEvents } from '../mqtt/events.js';
import { fromDeviceVolume } from '../mqtt/events.js';
import type { YotoMqttClient } from '../mqtt/yotoMqttClient.js';
import {
  pause,
  requestEvents,
  resume,
  setVolume,
  stop,
} from '../mqtt/commands.js';
import type { YotoPlatform } from '../platform.js';
import { Liveness } from './liveness.js';
import { MediaState, reconcilePlaybackStatus, toCurrentMediaState } from './playerState.js';

interface PlayerCache {
  playbackStatus?: string;
  /** Native volume steps, as reported in events (e.g. 8 of 16). */
  volume?: number;
  volumeMax?: number;
  fwVersion?: string;
  productType?: string;
}

const PLAY_SWITCH_SUBTYPE = 'play';

export class YotoPlayerAccessory {
  private readonly cache: PlayerCache = {};
  private client: YotoMqttClient | null = null;
  /**
   * Presence is evidence-based, NOT "is our broker socket up?". The broker
   * accepts our connection even for a powered-off player, so online is driven by
   * real device pushes + REST discovery, never by MQTT `connect`. (risk #2)
   */
  private readonly liveness = new Liveness();
  /** HomeKit volume (0–100) captured at mute, to restore on unmute. */
  private mutedFromVolume: number | null = null;

  private readonly speaker: Service;
  private readonly playSwitch?: Service;

  constructor(
    private readonly platform: YotoPlatform,
    private readonly accessory: PlatformAccessory,
    device: Device,
  ) {
    const { Service, Characteristic } = this.platform;

    // Seed cache from discovery so GETs have something before MQTT connects.
    this.cache.productType = device.productType ?? device.deviceFamily;
    this.cache.fwVersion = device.fwVersion;

    // --- AccessoryInformation ---
    const info =
      this.accessory.getService(Service.AccessoryInformation) ??
      this.accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Yoto')
      .setCharacteristic(Characteristic.Model, this.cache.productType ?? 'Yoto Player')
      .setCharacteristic(Characteristic.SerialNumber, device.deviceId)
      .setCharacteristic(Characteristic.FirmwareRevision, this.cache.fwVersion ?? '0.0.0');

    // --- SmartSpeaker (media state + volume/mute) ---
    this.speaker =
      this.accessory.getService(Service.SmartSpeaker) ??
      this.accessory.addService(Service.SmartSpeaker, this.displayName);
    this.speaker.setCharacteristic(Characteristic.ConfiguredName, this.displayName);

    this.speaker
      .getCharacteristic(Characteristic.CurrentMediaState)
      .onGet(() => this.guard(() => toCurrentMediaState(this.cache.playbackStatus)));

    this.speaker
      .getCharacteristic(Characteristic.TargetMediaState)
      .onGet(() => this.guard(() => toCurrentMediaState(this.cache.playbackStatus)))
      .onSet((value) => this.onTargetMediaState(value));

    if (this.platform.options.volumeControl !== 'none') {
      this.speaker
        .getCharacteristic(Characteristic.Volume)
        .onGet(() => this.guard(() => this.currentHomekitVolume()))
        .onSet((value) => this.onSetVolume(value));
      this.speaker
        .getCharacteristic(Characteristic.Mute)
        .onGet(() => this.guard(() => this.currentHomekitVolume() === 0))
        .onSet((value) => this.onSetMute(value));
    }

    // --- Play switch (the reliable Siri/automation control, spec §5.3) ---
    if (this.platform.options.playPauseSwitch) {
      this.playSwitch =
        this.accessory.getServiceById(Service.Switch, PLAY_SWITCH_SUBTYPE) ??
        this.accessory.addService(Service.Switch, `${this.displayName} Play`, PLAY_SWITCH_SUBTYPE);
      // ConfiguredName isn't in HAP's Switch definition, so declare it optional
      // first — otherwise Homebridge logs a warning on every launch.
      this.playSwitch.addOptionalCharacteristic(Characteristic.ConfiguredName);
      this.playSwitch.setCharacteristic(Characteristic.ConfiguredName, `${this.displayName} Play`);
      this.playSwitch
        .getCharacteristic(Characteristic.On)
        .onGet(() => this.guard(() => this.cache.playbackStatus === 'playing'))
        .onSet((value) => this.onPlaySwitch(value));
    } else {
      // Pruning: drop a previously-created Play switch if the user disabled it.
      const existing = this.accessory.getServiceById(Service.Switch, PLAY_SWITCH_SUBTYPE);
      if (existing) {
        this.accessory.removeService(existing);
      }
    }
  }

  get deviceId(): string {
    return this.accessory.context.deviceId as string;
  }

  get displayName(): string {
    return this.accessory.displayName;
  }

  /** The manager calls this once the player's MQTT client exists. */
  attachClient(client: YotoMqttClient): void {
    this.client = client;
  }

  // --- inbound MQTT state (one-way push) ---------------------------------

  applyEvents(e: PlaybackEvents): void {
    this.setOnline(true); // a push from the device is proof it's reachable
    if (e.playbackStatus !== undefined) {
      this.cache.playbackStatus = e.playbackStatus;
    }
    if (e.volume !== undefined) {
      this.cache.volume = e.volume;
    }
    if (e.volumeMax !== undefined) {
      this.cache.volumeMax = e.volumeMax;
    }
    this.pushPlaybackCharacteristics();
  }

  applyStatus(s: DeviceTelemetry): void {
    this.setOnline(true); // a push from the device is proof it's reachable
    const { Service, Characteristic } = this.platform;
    // data/events only pushes on a CHANGE, never a snapshot (see
    // reconcilePlaybackStatus doc) — data/status is our only reliable,
    // periodically-refreshed source of current playback truth.
    const reconciled = reconcilePlaybackStatus(this.cache.playbackStatus, s.playingStatus);
    if (reconciled !== this.cache.playbackStatus) {
      this.cache.playbackStatus = reconciled;
      this.pushPlaybackCharacteristics();
    }
    if (s.fwVersion && s.fwVersion !== this.cache.fwVersion) {
      this.cache.fwVersion = s.fwVersion;
      this.accessory
        .getService(Service.AccessoryInformation)
        ?.updateCharacteristic(Characteristic.FirmwareRevision, s.fwVersion);
    }
    if (s.productType && s.productType !== this.cache.productType) {
      // Prefer the richer status value (e.g. "v3e") over discovery's "v3".
      this.cache.productType = s.productType;
      this.accessory
        .getService(Service.AccessoryInformation)
        ?.updateCharacteristic(Characteristic.Model, s.productType);
    }
  }

  setOnline(online: boolean): void {
    // One line per transition (CLAUDE.md #4). When offline, GET handlers throw
    // SERVICE_COMMUNICATION_FAILURE so only this accessory shows Not Responding.
    if (online ? this.liveness.heard() : this.liveness.lost()) {
      this.logPresence(online);
    }
  }

  /**
   * Seed/refresh presence from a REST discovery record. Discovery's `online`
   * field is the authoritative cloud view (the MQTT `connect` event is NOT — the
   * broker accepts us regardless of whether the player is powered on). It's slow
   * (one poll interval), so the MQTT heartbeat refines it in between; `undefined`
   * leaves presence entirely to the heartbeat.
   */
  applyDiscovery(device: Device): void {
    if (device.online === true) {
      this.setOnline(true);
    } else if (device.online === false) {
      this.setOnline(false);
    }
  }

  /** Demote to Not Responding if no heartbeat within `staleMs` (manager poll). */
  sweep(staleMs: number): void {
    if (this.liveness.sweep(staleMs)) {
      this.logPresence(false);
    }
  }

  private logPresence(online: boolean): void {
    this.platform.log.info(`${this.displayName} is ${online ? 'online' : 'offline'}`);
  }

  // --- HomeKit SET handlers (optimistic + reconcile) ---------------------

  private async onTargetMediaState(value: CharacteristicValue): Promise<void> {
    switch (value) {
      case MediaState.PLAY:
        await this.setPlayback('play');
        break;
      case MediaState.PAUSE:
        await this.setPlayback('pause');
        break;
      default:
        await this.setPlayback('stop');
    }
  }

  private async onPlaySwitch(value: CharacteristicValue): Promise<void> {
    await this.setPlayback(value ? 'play' : 'pause');
  }

  private async setPlayback(target: 'play' | 'pause' | 'stop'): Promise<void> {
    const client = this.requireClient();
    // Optimistic: reflect intent immediately, then reconcile on events.
    this.cache.playbackStatus =
      target === 'play' ? 'playing' : target === 'pause' ? 'paused' : 'stopped';
    this.pushPlaybackCharacteristics();
    try {
      // Q3 (M1): resume from stopped is a safe resume of the last card, so PLAY
      // maps to resume() regardless of prior context.
      if (target === 'play') {
        await resume(client);
      } else if (target === 'pause') {
        await pause(client);
      } else {
        await stop(client);
      }
    } catch (err) {
      this.platform.log.warn(
        `${this.displayName}: ${target} command failed (${(err as Error).message}); reconciling`,
      );
      requestEvents(client); // let the next events push overwrite with truth
    }
  }

  private async onSetVolume(value: CharacteristicValue): Promise<void> {
    const client = this.requireClient();
    const homekit = Number(value);
    // HomeKit already shows the new value; events will confirm the native step.
    await setVolume(client, homekit).catch((err) => {
      this.platform.log.warn(
        `${this.displayName}: volume set failed (${(err as Error).message}); reconciling`,
      );
      requestEvents(client);
    });
  }

  private async onSetMute(value: CharacteristicValue): Promise<void> {
    if (value) {
      this.mutedFromVolume = this.currentHomekitVolume();
      await this.onSetVolume(0);
    } else {
      const restore = this.mutedFromVolume ?? 50;
      this.mutedFromVolume = null;
      await this.onSetVolume(restore);
    }
  }

  // --- helpers -----------------------------------------------------------

  private currentHomekitVolume(): number {
    return fromDeviceVolume(this.cache.volume ?? 0, this.cache.volumeMax);
  }

  private pushPlaybackCharacteristics(): void {
    const { Characteristic } = this.platform;
    const media = toCurrentMediaState(this.cache.playbackStatus);
    this.speaker.updateCharacteristic(Characteristic.CurrentMediaState, media);
    this.speaker.updateCharacteristic(Characteristic.TargetMediaState, media);
    if (this.platform.options.volumeControl !== 'none') {
      this.speaker.updateCharacteristic(Characteristic.Volume, this.currentHomekitVolume());
    }
    this.playSwitch?.updateCharacteristic(
      Characteristic.On,
      this.cache.playbackStatus === 'playing',
    );
  }

  /** Run a synchronous GET, or throw Not Responding when the player is offline. */
  private guard<T>(read: () => T): T {
    if (!this.liveness.online) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    return read();
  }

  private requireClient(): YotoMqttClient {
    if (!this.client || !this.liveness.online) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    return this.client;
  }
}
