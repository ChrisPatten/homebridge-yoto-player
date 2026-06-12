/**
 * Device-presence tracker (M2 plan, risk #2).
 *
 * "Online" must mean we have CURRENT evidence the physical player is reachable —
 * NOT merely that our MQTT socket to the broker is up. The AWS IoT broker accepts
 * our connection whether or not the player is powered on (it authenticates *us*,
 * via our JWT + device ownership — never the device), so a successful `connect`
 * is NOT proof of presence. The only real evidence is:
 *   - a typed push FROM the device (data/events or data/status), or
 *   - REST discovery reporting `online: true`.
 * No heartbeat within `staleMs` — or discovery `online: false`, or transport
 * loss — flips us offline.
 *
 * Pure (no Homebridge/HAP dependency) so it is unit-testable; the clock is
 * injectable for deterministic tests.
 */
export class Liveness {
  private lastHeardAt = Number.NEGATIVE_INFINITY;
  private state = false;

  constructor(private readonly now: () => number = () => Date.now()) {}

  get online(): boolean {
    return this.state;
  }

  /** Record a liveness signal (an MQTT push, or discovery online:true). */
  heard(): boolean {
    this.lastHeardAt = this.now();
    return this.transition(true);
  }

  /** Hard offline: discovery online:false, or transport loss. */
  lost(): boolean {
    this.lastHeardAt = Number.NEGATIVE_INFINITY;
    return this.transition(false);
  }

  /** Demote to offline if nothing has been heard within `staleMs`. */
  sweep(staleMs: number): boolean {
    if (this.state && this.now() - this.lastHeardAt > staleMs) {
      return this.transition(false);
    }
    return false;
  }

  /** Apply the new state; returns true only when it actually changed. */
  private transition(next: boolean): boolean {
    if (this.state === next) {
      return false;
    }
    this.state = next;
    return true;
  }
}
