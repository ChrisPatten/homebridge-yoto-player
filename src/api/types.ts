/**
 * Minimal typed shapes for the REST responses the spike touches. These are
 * intentionally permissive (lots of optionals) — the API returns more than we
 * model and field presence varies by player model.
 */

export interface Device {
  deviceId: string;
  name?: string;
  online?: boolean;
  deviceFamily?: string;
  productType?: string;
  fwVersion?: string;
  [k: string]: unknown;
}

export interface DeviceListResponse {
  devices: Device[];
}

/**
 * Deprecated `GET /device-v2/{id}/status`. Used only as a bootstrap fallback
 * and (later) for the temperature sensor. Note the API's misspelling
 * `temperatureCelcius` — keep it (CLAUDE.md gotchas).
 */
export interface DeviceStatus {
  batteryLevelPercentage?: number;
  isCharging?: boolean;
  isOnline?: boolean;
  temperatureCelcius?: number;
  wifiStrength?: number;
  nightlightMode?: string;
  userVolumePercentage?: number;
  cardInsertionState?: unknown;
  [k: string]: unknown;
}
