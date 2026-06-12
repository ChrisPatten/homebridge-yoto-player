import { describe, expect, it } from 'vitest';

import { Liveness } from '../src/accessories/liveness.js';

/**
 * Locks the presence model that fixes the false-online bug: online means we have
 * recent EVIDENCE the device is reachable (a push or discovery online:true), not
 * that our broker socket connected. The clock is injected for determinism.
 */
describe('Liveness', () => {
  it('starts offline', () => {
    expect(new Liveness(() => 0).online).toBe(false);
  });

  it('a heartbeat brings it online and reports the transition once', () => {
    const l = new Liveness(() => 1_000);
    expect(l.heard()).toBe(true); // changed → caller logs
    expect(l.online).toBe(true);
    expect(l.heard()).toBe(false); // already online → no duplicate log
  });

  it('stays online while heartbeats land within the window', () => {
    let t = 0;
    const l = new Liveness(() => t);
    l.heard();
    t = 80_000;
    expect(l.sweep(90_000)).toBe(false);
    expect(l.online).toBe(true);
  });

  it('sweeps offline once the staleness window lapses', () => {
    let t = 0;
    const l = new Liveness(() => t);
    l.heard();
    t = 91_000;
    expect(l.sweep(90_000)).toBe(true);
    expect(l.online).toBe(false);
  });

  it('a fresh heartbeat resets the staleness window', () => {
    let t = 0;
    const l = new Liveness(() => t);
    l.heard();
    t = 60_000;
    l.heard(); // refresh
    t = 120_000;
    expect(l.sweep(90_000)).toBe(false); // only 60s since last beat
    expect(l.online).toBe(true);
  });

  it('lost() forces offline immediately (discovery online:false / socket close)', () => {
    const l = new Liveness(() => 0);
    l.heard();
    expect(l.lost()).toBe(true);
    expect(l.online).toBe(false);
  });

  it('sweep is a no-op when already offline', () => {
    expect(new Liveness(() => 0).sweep(1_000)).toBe(false);
  });
});
