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
