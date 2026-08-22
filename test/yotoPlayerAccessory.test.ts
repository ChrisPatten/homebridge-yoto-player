import { readFileSync } from 'node:fs';
import { Accessory, Categories, Characteristic, HAPStatus, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs';
import { describe, expect, it } from 'vitest';

import { YotoPlayerAccessory } from '../src/accessories/yotoPlayerAccessory.js';
import { parseEvents, parseStatus } from '../src/mqtt/events.js';

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
}

/**
 * `Accessory` from hap-nodejs already implements getService/addService/
 * getServiceById/removeService/displayName — the exact surface
 * YotoPlayerAccessory uses on a Homebridge `PlatformAccessory` — so it's a
 * faithful stand-in without pulling in a full Homebridge server.
 */
function makeAccessory(deviceId: string) {
  const accessory = new Accessory('Test Player', uuid.generate(`yoto:${deviceId}`));
  (accessory as unknown as { context: Record<string, unknown> }).context = { deviceId };
  accessory.category = Categories.SPEAKER;
  return accessory as unknown as import('homebridge').PlatformAccessory;
}

function makePlatform() {
  return {
    Service,
    Characteristic,
    api: { hap: { HapStatusError, HAPStatus } },
    options: { playPauseSwitch: true, volumeControl: 'lightbulb' },
    log: { info: () => {}, warn: () => {} },
  } as unknown as import('../src/platform.js').YotoPlatform;
}

function playSwitchOn(accessory: ReturnType<typeof makeAccessory>): boolean {
  const svc = (accessory as unknown as Accessory).getServiceById(Service.Switch, 'play')!;
  return svc.getCharacteristic(Characteristic.On).value as boolean;
}

describe('YotoPlayerAccessory — Play switch reflects real playback state', () => {
  it('flips on from a data/status push alone (the reported bug)', () => {
    // A player already playing when Homebridge starts never gets a data/events
    // push (it only fires on a CHANGE) — data/status is the only reliable,
    // periodically-refreshed signal, and it must drive the switch too.
    const accessory = makeAccessory('dev1');
    const player = new YotoPlayerAccessory(makePlatform(), accessory, { deviceId: 'dev1' });

    expect(playSwitchOn(accessory)).toBe(false);

    player.applyStatus(parseStatus(fixture('data-status.json'))); // playingStatus: "1"

    expect(playSwitchOn(accessory)).toBe(true);
  });

  it('still updates correctly from a real data/events push', () => {
    const accessory = makeAccessory('dev2');
    const player = new YotoPlayerAccessory(makePlatform(), accessory, { deviceId: 'dev2' });

    player.applyEvents(parseEvents(fixture('data-events.json'))); // playbackStatus: "playing"

    expect(playSwitchOn(accessory)).toBe(true);
  });

  it('a stale "not playing" status poll does not clobber an explicit stop', () => {
    const accessory = makeAccessory('dev3');
    const player = new YotoPlayerAccessory(makePlatform(), accessory, { deviceId: 'dev3' });

    player.applyEvents({ playbackStatus: 'stopped' });
    expect(playSwitchOn(accessory)).toBe(false);

    player.applyStatus({ playingStatus: 0 });
    expect(playSwitchOn(accessory)).toBe(false);
  });

  it('a status poll self-heals a stale "playing" cache once playback actually stops', () => {
    const accessory = makeAccessory('dev4');
    const player = new YotoPlayerAccessory(makePlatform(), accessory, { deviceId: 'dev4' });

    player.applyEvents({ playbackStatus: 'playing' });
    expect(playSwitchOn(accessory)).toBe(true);

    player.applyStatus({ playingStatus: 0 });
    expect(playSwitchOn(accessory)).toBe(false);
  });
});
