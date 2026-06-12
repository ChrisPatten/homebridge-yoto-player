import { describe, expect, it } from 'vitest';

import { MediaState, toCurrentMediaState } from '../src/accessories/playerState.js';

describe('toCurrentMediaState (playbackStatus → HAP CurrentMediaState)', () => {
  it('maps known states', () => {
    expect(toCurrentMediaState('playing')).toBe(MediaState.PLAY);
    expect(toCurrentMediaState('paused')).toBe(MediaState.PAUSE);
    expect(toCurrentMediaState('stopped')).toBe(MediaState.STOP);
  });

  it('treats undefined or unexpected values as stopped', () => {
    expect(toCurrentMediaState(undefined)).toBe(MediaState.STOP);
    expect(toCurrentMediaState('buffering')).toBe(MediaState.STOP);
  });

  it('uses HAP enum values', () => {
    expect(MediaState).toEqual({ PLAY: 0, PAUSE: 1, STOP: 2 });
  });
});
