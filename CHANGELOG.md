# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Play switch now reflects real playback state instead of always showing Off.**
  `data/events` only pushes on a playback *change*, never a snapshot on
  connect/reconnect, so a player already playing when Homebridge started had no
  way to ever update the switch — it stayed Off until the next real transition
  (manually toggling it only forced the optimistic SET path, not a true read).
  `data/status`'s `playingStatus` field, already parsed but previously unused,
  is now reconciled into the cached playback state on every status poll
  (`applyStatus`), which reliably answers within ~150ms of connecting. The
  reconciliation only overrides when the coarse playing/not-playing bit
  actually disagrees, so an explicit `stopped` isn't clobbered into `paused`.
- **Player presence no longer derived from the MQTT socket.** The AWS IoT broker
  accepts our connection even for a powered-off player, so `connect` was wrongly
  reported as "online" — and SET handlers then published to a dead device and
  timed out after 5s instead of failing fast. Presence is now evidence-based
  (REST discovery's `online` flag, which had been ignored, plus real device
  pushes as a heartbeat with a status-poll staleness sweep). Offline players now
  reject control immediately as *Not Responding*. New pure `Liveness` tracker
  with unit tests.
- **Offline players are no longer unregistered.** A powered-off player drops out
  of REST discovery entirely, and the old "missing → prune" logic would have
  deleted it from HomeKit (losing room/automations/name) on a restart. Absence is
  now treated as offline (kept and shown Not Responding); the only thing that
  unregisters an accessory is the user's `ignoredDevices` list. The removal log
  line now states the real reason instead of "no longer on the account".
- Silenced the `Configured Name` startup warning on the Play switch by declaring
  the characteristic optional before setting it.

### Added
- **M2 — Homebridge platform skeleton.** The plugin now registers as a dynamic
  platform (`YotoPlayer`):
  - `config.schema.json` with the full settings UI (account/controls/sensors/
    shortcuts/advanced); M2 consumes a subset, the rest are placeholders for M3.
  - Token store relocated into the Homebridge storage dir
    (`<storagePath>/yoto-player/tokens.json`, mode 0600).
  - REST discovery (`GET /device-v2/devices/mine`) with accessory
    create/restore/prune and a discovery poll timer.
  - One MQTT connection per player via a manager class, sharing a single
    mutexed auth session; canonical `data/*` + `response` subscriptions.
  - `SmartSpeaker` (media state + volume/mute) and a Play `Switch`, wired to MQTT
    with optimistic updates and `response`/`events` reconciliation; offline
    players surface as Not Responding.
  - `scripts/link.ts` to seed OAuth tokens into the Homebridge storage dir until
    the custom UI lands in M4.
- vitest unit tests locking the M1 findings (volume scaling, response-key
  matching, payload parsers) plus media-state mapping and accessory pruning.
- README with installation, configuration, and account-linking instructions.

### Changed
- Build migrated from tsx no-build to ESM compiled to `dist/` (NodeNext);
  the plugin targets Homebridge 2.0+ (ESM plugin loading).
- Spec moved to `docs/SPEC.md`; §13 Q1–Q4 marked resolved.

## [M1] — Spike

- Standalone (no-Homebridge) spike: PKCE auth, device discovery, per-player
  MQTT, live event printing, and command publishing. Empirically resolved
  spec §13 Q1–Q4 (see `docs/M1-FINDINGS.md`).
