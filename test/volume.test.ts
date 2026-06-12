import { describe, expect, it } from 'vitest';

import { fromDeviceVolume, toDeviceVolume } from '../src/mqtt/events.js';

// Locks spec §13 Q1 (M1-FINDINGS): the volume/set payload is a 0–100 PERCENT
// (identity), while events report native steps that scale against volumeMax.
describe('toDeviceVolume (HomeKit 0–100 → device set payload)', () => {
  it('is identity for in-range integers', () => {
    expect(toDeviceVolume(0)).toBe(0);
    expect(toDeviceVolume(50)).toBe(50);
    expect(toDeviceVolume(100)).toBe(100);
  });

  it('rounds and clamps', () => {
    expect(toDeviceVolume(49.6)).toBe(50);
    expect(toDeviceVolume(-5)).toBe(0);
    expect(toDeviceVolume(150)).toBe(100);
  });
});

describe('fromDeviceVolume (native steps → HomeKit 0–100, scaled vs max)', () => {
  it('scales against volumeMax (verified round-trips on v3e)', () => {
    expect(fromDeviceVolume(0, 16)).toBe(0);
    expect(fromDeviceVolume(8, 16)).toBe(50);
    expect(fromDeviceVolume(16, 16)).toBe(100);
    expect(fromDeviceVolume(2, 16)).toBe(13);
  });

  it('falls back to a max of 100 when volumeMax is missing/invalid', () => {
    expect(fromDeviceVolume(50, undefined)).toBe(50);
    expect(fromDeviceVolume(50, 0)).toBe(50);
  });

  it('clamps the result to 0–100', () => {
    expect(fromDeviceVolume(20, 16)).toBe(100);
  });
});
