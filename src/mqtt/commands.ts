/**
 * Typed command publishers — one function per Yoto MQTT command (spec §6.3).
 * Every confirmed command goes through client.publishCommand(), which attaches
 * a requestId and a 5s pending-confirmation entry.
 *
 * The `resource` string passed as the first arg is the best-guess key the
 * firmware echoes in the response `status` map. These are UNVERIFIED — the spike
 * logs full responses so the real keys can be read off and corrected here.
 *
 * NOTE: there is deliberately no bluetooth command. (CLAUDE.md #3)
 */
import { toDeviceVolume } from './events.ts';
import type { YotoMqttClient } from './yotoMqttClient.ts';

/** Card start URI from a yoto.io share id. (spec §6.7) */
function cardUri(cardId: string): string {
  return `https://yoto.io/${cardId}`;
}

export function setVolume(client: YotoMqttClient, homekit0to100: number): Promise<string> {
  return client.publishCommand('volume', 'volume/set', {
    volume: toDeviceVolume(homekit0to100),
  });
}

export function pause(client: YotoMqttClient): Promise<string> {
  return client.publishCommand('card', 'card/pause', {});
}

export function resume(client: YotoMqttClient): Promise<string> {
  return client.publishCommand('card', 'card/resume', {});
}

export function stop(client: YotoMqttClient): Promise<string> {
  return client.publishCommand('card', 'card/stop', {});
}

export function startCard(
  client: YotoMqttClient,
  cardId: string,
  opts: { chapterKey?: string; trackKey?: string } = {},
): Promise<string> {
  const payload: Record<string, unknown> = { uri: cardUri(cardId) };
  if (opts.chapterKey) {
    payload.chapterKey = opts.chapterKey;
  }
  if (opts.trackKey) {
    payload.trackKey = opts.trackKey;
  }
  return client.publishCommand('card', 'card/start', payload);
}

export function setAmbient(
  client: YotoMqttClient,
  rgb: { r: number; g: number; b: number },
): Promise<string> {
  return client.publishCommand('ambients', 'ambients/set', rgb);
}

export function setSleepTimer(client: YotoMqttClient, seconds: number): Promise<string> {
  return client.publishCommand('sleep-timer', 'sleep-timer/set', { seconds });
}

/** Fire-and-forget refresh requests. */
export function requestStatus(client: YotoMqttClient): void {
  client.request('status/request');
}

export function requestEvents(client: YotoMqttClient): void {
  client.request('events/request');
}

/** hex "rrggbb" (or "#rrggbb") → {r,g,b}; "off" → all zero. */
export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.trim().toLowerCase();
  if (h === 'off') {
    return { r: 0, g: 0, b: 0 };
  }
  const clean = h.replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/.test(clean)) {
    throw new Error(`invalid hex color: ${hex}`);
  }
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}
