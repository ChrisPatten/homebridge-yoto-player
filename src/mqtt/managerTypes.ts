/**
 * Structural interfaces the MQTT manager depends on, kept separate so the
 * manager doesn't import the concrete accessory (which imports the platform,
 * which imports the manager — a needless cycle).
 */
import type { DeviceTelemetry, PlaybackEvents } from './events.js';
import type { TokenProvider, YotoMqttClient } from './yotoMqttClient.js';

export type { TokenProvider };

/** The subset of YotoPlayerAccessory the manager wires MQTT pushes into. */
export interface YotoPlayerAccessoryLike {
  attachClient(client: YotoMqttClient): void;
  applyEvents(e: PlaybackEvents): void;
  applyStatus(s: DeviceTelemetry): void;
  setOnline(online: boolean): void;
  /** Demote to offline if no heartbeat within staleMs (status-poll liveness). */
  sweep(staleMs: number): void;
}
