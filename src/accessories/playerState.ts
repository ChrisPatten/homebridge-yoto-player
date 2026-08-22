/**
 * Pure playback-state mapping (no Homebridge dependency, unit-testable). The
 * numeric values intentionally match HAP's CurrentMediaState / TargetMediaState
 * enums (PLAY=0, PAUSE=1, STOP=2) so the accessory can return them directly.
 */
export const MediaState = {
  PLAY: 0,
  PAUSE: 1,
  STOP: 2,
} as const;

/** MQTT `events.playbackStatus` → HAP CurrentMediaState. Absent ⇒ STOP. */
export function toCurrentMediaState(playbackStatus: string | undefined): number {
  switch (playbackStatus) {
    case 'playing':
      return MediaState.PLAY;
    case 'paused':
      return MediaState.PAUSE;
    default:
      // "stopped", undefined, or anything unexpected → treat as stopped.
      return MediaState.STOP;
  }
}

/**
 * Reconcile `cache.playbackStatus` against telemetry's coarse `playingStatus`
 * (0/1 from `data/status`).
 *
 * `data/events` only pushes on a playback CHANGE (CLAUDE.md gotchas) — never a
 * snapshot on connect/request — so a player already playing when the plugin
 * (re)connects would otherwise never flip the Play switch on until some new
 * change happens to occur. `data/status`, in contrast, reliably answers every
 * poll (~150ms), so its `playingStatus` bit is the only guaranteed-fresh source
 * of current truth at startup/reconnect.
 *
 * Only override when the coarse playing/not-playing bit actually disagrees with
 * the cached value, so an explicit `'stopped'` (from a real `card/stop`) isn't
 * clobbered into `'paused'` by a status poll that merely confirms "not playing".
 */
export function reconcilePlaybackStatus(
  current: string | undefined,
  playingStatus: number | undefined,
): string | undefined {
  if (playingStatus === undefined) {
    return current;
  }
  const playing = playingStatus > 0;
  if (playing === (current === 'playing')) {
    return current;
  }
  return playing ? 'playing' : 'paused';
}
