import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { parseEvents, parseStatus } from '../src/mqtt/events.js';

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
}

// MQTT payload values arrive as strings (CLAUDE.md #7); these lock the tolerant
// parsing in mqtt/events.ts. Fixtures mirror real v3e payload shapes (M1).
describe('parseEvents', () => {
  it('coerces string-typed values and a numeric eventUtc', () => {
    const e = parseEvents(fixture('data-events.json'));
    expect(e.playbackStatus).toBe('playing');
    expect(e.volume).toBe(8);
    expect(e.volumeMax).toBe(16);
    expect(e.sleepTimerActive).toBe(false);
    expect(e.eventUtc).toBe('1781268817'); // normalized to string
    expect(e.cardId).toBe('a65a1');
  });

  it('tolerates an empty/partial payload', () => {
    const e = parseEvents({});
    expect(e.playbackStatus).toBeUndefined();
    expect(e.volume).toBeUndefined();
  });
});

describe('parseStatus', () => {
  it('reads telemetry nested under a "status" key', () => {
    const s = parseStatus(fixture('data-status.json'));
    expect(s.batteryLevel).toBe(73);
    expect(s.charging).toBe(false); // "0" → false
    expect(s.fwVersion).toBe('2.23.4');
    expect(s.productType).toBe('v3e');
    expect(s.nightlightMode).toBe('off');
  });

  it('also accepts a flat (non-nested) payload', () => {
    const s = parseStatus({ batteryLevel: '50', charging: '1' });
    expect(s.batteryLevel).toBe(50);
    expect(s.charging).toBe(true);
  });
});
