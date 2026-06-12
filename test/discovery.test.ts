import { describe, expect, it } from 'vitest';

import { reconcileAccessories } from '../src/discovery.js';

describe('reconcileAccessories', () => {
  it('registers newly discovered, keeps existing, prunes the gone', () => {
    const cached = ['a', 'b', 'c'];
    const discovered = ['b', 'c', 'd'];
    const r = reconcileAccessories(cached, discovered);
    expect(r.toRegister).toEqual(['d']);
    expect(r.toUpdate).toEqual(['b', 'c']);
    expect(r.toRemove).toEqual(['a']);
  });

  it('handles an empty cache (first launch)', () => {
    const r = reconcileAccessories([], ['x', 'y']);
    expect(r.toRegister).toEqual(['x', 'y']);
    expect(r.toUpdate).toEqual([]);
    expect(r.toRemove).toEqual([]);
  });

  it('prunes everything when nothing is discovered', () => {
    const r = reconcileAccessories(['x', 'y'], []);
    expect(r.toRegister).toEqual([]);
    expect(r.toRemove).toEqual(['x', 'y']);
  });
});
