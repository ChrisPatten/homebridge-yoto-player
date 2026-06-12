/**
 * Pure accessory-reconciliation logic (no Homebridge dependency, unit-testable).
 *
 * Given the UUIDs of currently-cached accessories and the UUIDs of the players
 * just discovered, decide which to register, update, and prune. Device filtering
 * (e.g. `ignoredDevices`) happens BEFORE this — pass only the UUIDs that should
 * exist.
 */
export interface AccessoryReconciliation {
  /** Discovered but not yet cached → register new accessories. */
  toRegister: string[];
  /** Discovered and already cached → update in place. */
  toUpdate: string[];
  /** Cached but no longer discovered → unregister/prune. */
  toRemove: string[];
}

export function reconcileAccessories(
  cachedUuids: readonly string[],
  discoveredUuids: readonly string[],
): AccessoryReconciliation {
  const cached = new Set(cachedUuids);
  const discovered = new Set(discoveredUuids);
  return {
    toRegister: discoveredUuids.filter((u) => !cached.has(u)),
    toUpdate: discoveredUuids.filter((u) => cached.has(u)),
    toRemove: cachedUuids.filter((u) => !discovered.has(u)),
  };
}
