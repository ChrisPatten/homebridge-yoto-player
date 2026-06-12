import { describe, expect, it } from 'vitest';

import { candidateKeys } from '../src/mqtt/yotoMqttClient.js';

// Locks the spec §6.3 fix (M1-FINDINGS): the firmware uses NO consistent rule
// for the response `status` key, so a command must be matched by a set of
// candidate spellings. Each row below is a real observed (command → key) pair.
describe('candidateKeys covers the inconsistent firmware response keys', () => {
  const cases: Array<[subtopic: string, resource: string, expectedKey: string]> = [
    ['card/pause', 'card', 'card-pause'], // joined, original order
    ['card/resume', 'card', 'card-resume'], // joined, original order
    ['volume/set', 'volume', 'set-volume'], // joined, REVERSED
    ['ambients/set', 'ambients', 'ambients'], // first segment only
    ['events/request', 'events', 'events'], // first segment only
    ['status/request', 'status', 'status/request'], // full subtopic
  ];

  for (const [subtopic, resource, expectedKey] of cases) {
    it(`${subtopic} → matches "${expectedKey}"`, () => {
      expect(candidateKeys(subtopic, resource)).toContain(expectedKey);
    });
  }

  it('deduplicates candidates', () => {
    const keys = candidateKeys('status/request', 'status');
    expect(new Set(keys).size).toBe(keys.length);
  });
});
