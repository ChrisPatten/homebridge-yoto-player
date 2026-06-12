/**
 * Pure accessory-reconciliation policy (no Homebridge dependency, unit-testable).
 *
 * CRITICAL (confirmed on real hardware): a powered-off player DROPS OUT of REST
 * discovery (`GET /device-v2/devices/mine`) entirely — absence is indistinguish-
 * able from removal at the API level. So absence MUST mean "offline", never
 * "delete": unregistering on a missing device would wipe a player's HomeKit
 * config (room, automations, name) every time it's switched off at a restart.
 *
 * Therefore the ONLY thing we ever unregister is a player the user explicitly
 * put in `ignoredDevices`. Everything else is kept and wired — discovered players
 * online, absent players offline (Not Responding) until they reappear.
 */
export interface ReconcilePlan {
  /** deviceIds to wire: discovered (online) plus cached-but-absent (offline). */
  toWire: string[];
  /** deviceIds to unregister — ONLY user-ignored, never mere absence. */
  toRemove: string[];
}

export function planReconcile(
  cachedDeviceIds: readonly string[],
  discoveredDeviceIds: readonly string[],
  ignoredDeviceIds: readonly string[],
): ReconcilePlan {
  const ignored = new Set(ignoredDeviceIds);
  const seen = new Set<string>();
  const toWire: string[] = [];
  const toRemove: string[] = [];

  // Discovered (online) players first, skipping any the user excluded.
  for (const id of discoveredDeviceIds) {
    if (ignored.has(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    toWire.push(id);
  }

  // Cached players not in this discovery: remove if ignored, else KEEP as offline
  // (it's powered down, not gone).
  for (const id of cachedDeviceIds) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    if (ignored.has(id)) {
      toRemove.push(id);
    } else {
      toWire.push(id);
    }
  }

  return { toWire, toRemove };
}
