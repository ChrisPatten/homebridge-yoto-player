/**
 * Tolerant parsers for MQTT payloads.
 *
 * INVARIANT (CLAUDE.md #7): MQTT payload values arrive as STRINGS ("true",
 * "42"). Never JSON.parse-and-dot-access raw payloads in higher layers — go
 * through these helpers so the string-typing is handled in exactly one place.
 */

function asString(v: unknown): string | undefined {
  if (v === undefined || v === null) {
    return undefined;
  }
  if (typeof v === 'string') {
    return v;
  }
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
    return String(v);
  }
  // Payload scalars are strings/numbers/bools in practice; serialize anything
  // unexpected rather than emitting "[object Object]".
  return JSON.stringify(v);
}

function asNumber(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') {
    return undefined;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function asBool(v: unknown): boolean | undefined {
  const str = asString(v);
  if (str === undefined) {
    return undefined;
  }
  const s = str.toLowerCase();
  if (s === 'true' || s === '1') {
    return true;
  }
  if (s === 'false' || s === '0') {
    return false;
  }
  return undefined;
}

/** Parsed `device/{id}/data/events` payload (playback). (spec §6.4) */
export interface PlaybackEvents {
  playbackStatus?: string; // "playing" | "paused" | "stopped"
  volume?: number;
  volumeMax?: number;
  position?: number;
  trackLength?: number;
  trackTitle?: string;
  chapterTitle?: string;
  cardId?: string;
  source?: string;
  sleepTimerActive?: boolean;
  sleepTimerSeconds?: number;
  streaming?: boolean;
  eventUtc?: string;
}

export function parseEvents(raw: unknown): PlaybackEvents {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    playbackStatus: asString(o.playbackStatus),
    volume: asNumber(o.volume),
    volumeMax: asNumber(o.volumeMax),
    position: asNumber(o.position),
    trackLength: asNumber(o.trackLength),
    trackTitle: asString(o.trackTitle),
    chapterTitle: asString(o.chapterTitle),
    cardId: asString(o.cardId),
    source: asString(o.source),
    sleepTimerActive: asBool(o.sleepTimerActive),
    sleepTimerSeconds: asNumber(o.sleepTimerSeconds),
    streaming: asBool(o.streaming),
    eventUtc: asString(o.eventUtc),
  };
}

/**
 * Parsed `device/{id}/data/status` payload (telemetry). The real payload nests
 * the fields under a `"status"` key; accept both shapes defensively. (spec §6.5)
 */
export interface DeviceTelemetry {
  batteryLevel?: number;
  charging?: boolean;
  als?: number;
  fwVersion?: string;
  productType?: string;
  cardInserted?: number;
  playingStatus?: number;
  /** hex color string | "off" | undefined (model-dependent). */
  nightlightMode?: string;
  userVolume?: number;
  volume?: number;
  day?: number;
}

export function parseStatus(raw: unknown): DeviceTelemetry {
  const top = (raw ?? {}) as Record<string, unknown>;
  const o = (top.status ?? top) as Record<string, unknown>;
  return {
    batteryLevel: asNumber(o.batteryLevel),
    charging: asBool(o.charging),
    als: asNumber(o.als),
    fwVersion: asString(o.fwVersion),
    productType: asString(o.productType),
    cardInserted: asNumber(o.cardInserted),
    playingStatus: asNumber(o.playingStatus),
    nightlightMode: asString(o.nightlightMode),
    userVolume: asNumber(o.userVolume),
    volume: asNumber(o.volume),
    day: asNumber(o.day),
  };
}

/** Parsed `device/{id}/response` command-ack. (spec §6.3) */
export interface CommandResponse {
  /** requestId echoed back, if present. */
  requestId?: string;
  /** resource → "OK" | "FAIL" (and possibly more keys). */
  status: Record<string, string>;
  raw: unknown;
}

export function parseResponse(raw: unknown): CommandResponse {
  const o = (raw ?? {}) as Record<string, unknown>;
  const statusObj = (o.status ?? {}) as Record<string, unknown>;
  const status: Record<string, string> = {};
  for (const [k, v] of Object.entries(statusObj)) {
    status[k] = asString(v) ?? '';
  }
  return {
    requestId: asString(o.requestId),
    status,
    raw,
  };
}

// ---------------------------------------------------------------------------
// Volume scaling (spec §6.6 / §13 Q1) — RESOLVED in M1 against v3e.
// ---------------------------------------------------------------------------
//
// `command/volume/set {"volume": n}` takes n as a 0–100 PERCENTAGE (NOT native
// steps — the spec's worry was unfounded). Verified round-trips:
//   set 4  → events.volume 0/16    set 16 → 2/16
//   set 50 → 8/16  (= half)        set 100 → 16/16 (= full)
// The device STORES volume in native steps (volumeMax=16, and volumeMax drops in
// night mode) and REPORTS those in `events.volume`/`volumeMax`. So:
//   - set direction  = identity (clamped 0–100)            → toDeviceVolume()
//   - read direction = scale native steps against max      → fromDeviceVolume()
// Because set is relative to the current max, a HomeKit 50% round-trips to 50%
// whether or not the player is in night mode.

/** HomeKit volume (0–100) → device `volume/set` payload (0–100 percent). */
export function toDeviceVolume(homekit0to100: number): number {
  return Math.max(0, Math.min(100, Math.round(homekit0to100)));
}

/**
 * Device events volume (native steps) → HomeKit 0–100, scaled against volumeMax
 * (which drops in night mode, spec §6.6). Verified: 8/16→50, 16/16→100.
 */
export function fromDeviceVolume(volume: number, volumeMax: number | undefined): number {
  const max = volumeMax && volumeMax > 0 ? volumeMax : 100;
  return Math.max(0, Math.min(100, Math.round((100 * volume) / max)));
}
