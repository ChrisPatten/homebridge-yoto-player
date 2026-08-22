import { describe, expect, it } from 'vitest';

import {
  MediaState,
  reconcilePlaybackStatus,
  toCurrentMediaState,
} from '../src/accessories/playerState.js';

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

describe('reconcilePlaybackStatus (data/status.playingStatus → cache.playbackStatus)', () => {
  it('seeds "playing" from telemetry when no events push has ever arrived', () => {
    // The bug: data/events only pushes on a CHANGE, so a player already
    // playing before Homebridge starts would otherwise never be detected.
    expect(reconcilePlaybackStatus(undefined, 1)).toBe('playing');
  });

  it('leaves an unknown cache alone when telemetry also says "not playing"', () => {
    // undefined already behaves as "not playing" (toCurrentMediaState → STOP,
    // switch !== 'playing' → off), so there's nothing to reconcile.
    expect(reconcilePlaybackStatus(undefined, 0)).toBeUndefined();
  });

  it('leaves the cache untouched when telemetry omits playingStatus', () => {
    expect(reconcilePlaybackStatus('playing', undefined)).toBe('playing');
    expect(reconcilePlaybackStatus(undefined, undefined)).toBeUndefined();
  });

  it('does not clobber an explicit "stopped" into "paused"', () => {
    // A real card/stop already recorded "stopped"; a status poll merely
    // confirming "not playing" shouldn't downgrade that detail.
    expect(reconcilePlaybackStatus('stopped', 0)).toBe('stopped');
  });

  it('self-heals a stale "playing" cache once telemetry disagrees', () => {
    expect(reconcilePlaybackStatus('playing', 0)).toBe('paused');
  });

  it('is a no-op when telemetry agrees with the cache', () => {
    expect(reconcilePlaybackStatus('paused', 0)).toBe('paused');
    expect(reconcilePlaybackStatus('playing', 1)).toBe('playing');
  });
});
