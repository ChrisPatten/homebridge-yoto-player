import { describe, expect, it } from 'vitest';

import { planReconcile } from '../src/discovery.js';

describe('planReconcile', () => {
  it('wires discovered (online) and registers the new', () => {
    const r = planReconcile(['a', 'b'], ['a', 'b', 'c'], []);
    expect(r.toWire.sort()).toEqual(['a', 'b', 'c']);
    expect(r.toRemove).toEqual([]);
  });

  it('KEEPS a cached player that is absent from discovery (offline, not gone)', () => {
    // 'b' is powered off so it drops out of /devices/mine — it must NOT be pruned.
    const r = planReconcile(['a', 'b'], ['a'], []);
    expect(r.toWire.sort()).toEqual(['a', 'b']);
    expect(r.toRemove).toEqual([]);
  });

  it('removes ONLY players the user explicitly ignored', () => {
    const r = planReconcile(['a', 'b'], ['a'], ['b']);
    expect(r.toWire).toEqual(['a']);
    expect(r.toRemove).toEqual(['b']);
  });

  it('does not wire an ignored player even when discovery still lists it', () => {
    const r = planReconcile(['a', 'b'], ['a', 'b'], ['b']);
    expect(r.toWire).toEqual(['a']);
    expect(r.toRemove).toEqual(['b']);
  });

  it('handles first launch (nothing cached)', () => {
    const r = planReconcile([], ['x', 'y'], []);
    expect(r.toWire.sort()).toEqual(['x', 'y']);
    expect(r.toRemove).toEqual([]);
  });

  it('keeps everyone when discovery returns nothing (all offline, not a wipe)', () => {
    const r = planReconcile(['x', 'y'], [], []);
    expect(r.toWire.sort()).toEqual(['x', 'y']);
    expect(r.toRemove).toEqual([]);
  });
});
