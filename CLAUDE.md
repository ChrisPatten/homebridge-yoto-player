# CLAUDE.md — homebridge-yoto-player

Homebridge dynamic platform plugin exposing Yoto players to HomeKit. TypeScript, strict mode.

**The authoritative spec is `docs/SPEC.md`. Read it before any non-trivial change.** This file covers working conventions and the invariants you must never break. When this file and the spec conflict, the spec wins; flag the conflict instead of silently picking one.

## Commands

```bash
npm run build        # tsc → dist/
npm run lint         # eslint, zero warnings policy
npm test             # vitest unit tests
npm run test:broker  # integration tests against scripts/mock-broker.ts (aedes)
npm run watch        # build + link into local Homebridge for live dev
```

Local dev runs against a Homebridge instance in `~/.homebridge-dev` (use `homebridge -D -U ~/.homebridge-dev`). Never test against a production Homebridge config.

## Architecture (orientation, not exhaustive)

```
src/platform.ts            DynamicPlatformPlugin — lifecycle, discovery, accessory registry
src/auth/                  PKCE OAuth, token store (single-use refresh tokens!)
src/api/yotoRestClient.ts  REST (discovery, config, deprecated status for temp only)
src/mqtt/                  Per-player MQTT connections, typed commands, payload parsers
src/accessories/           HomeKit service wiring per player + card-shortcut switches
homebridge-ui/             Custom settings UI (@homebridge/plugin-ui-utils) for account linking
```

State flows one way: MQTT push → parsers → cached player state → characteristic updates. HomeKit GET handlers read cache synchronously, never the network. SET handlers publish MQTT, update optimistically, reconcile on `device/{id}/response` or 5s timeout.

## Invariants — do not violate

1. **Refresh tokens are single-use.** Persist the new refresh token (atomic write: temp file + rename) BEFORE using the new access token. All refreshes go through the mutex in `auth/oauthClient.ts`. Never add a second refresh path.
2. **MQTT `reconnectPeriod` stays 0.** The broker password is a short-lived JWT; built-in reconnect would loop with a stale token. All reconnection goes through the manual backoff in `mqtt/yotoMqttClient.ts`, which fetches a fresh token first.
3. **Never publish to `bluetooth/*` topics.** BT sink mode permanently disables MQTT control until a physical button hold. Not exposed, not even for debugging.
4. **Never crash Homebridge.** No unhandled rejections, no throws out of event handlers. Offline players → `HapStatusError(SERVICE_COMMUNICATION_FAILURE)` from handlers, capped-backoff reconnect, rate-limited logs (one line per state transition, not per attempt).
5. **No config / no tokens → log one hint line and do nothing.** Verification requirement. Don't add startup network calls outside the configured path.
6. **All persisted files live under `api.user.storagePath()/yoto-player/`**, mode 0600 for tokens. Never log tokens or Authorization headers; the redaction helper is in `utils/logger.ts`.
7. **MQTT payload values are strings** (`"true"`, `"42"`). All parsing goes through `mqtt/events.ts` / typed parsers — never `JSON.parse` and dot-access raw payloads in accessory code.
8. **No analytics, no telemetry, no postinstall scripts, no new network endpoints** beyond api.yotoplay.com, login.yotoplay.com, and the AWS IoT broker. Verification + Yoto API guidelines both require this.

## Empirically resolved questions (SPEC §13)

When you resolve one of the spec's open questions (volume payload units, topic leading slash, etc.), record the answer in THREE places: a code comment at the point of use, a unit test that locks the behavior, and a checked-off note in `docs/SPEC.md` §13. Don't leave tribal knowledge in chat history.

## Conventions

- One typed function per MQTT command in `mqtt/commands.ts`; every publish carries a `requestId` and registers a pending-confirmation entry. No ad-hoc `client.publish()` calls elsewhere.
- Characteristic handlers are thin; logic lives in the accessory class or parsers so it's unit-testable without HAP.
- New optional services must: have a config flag (default per spec §5), prune cleanly when disabled (remove the service from cached accessories), and degrade gracefully if the underlying API field disappears (log once, hide, never throw).
- Debounce user-driven sliders (volume, nightlight color) 250ms trailing before publishing.
- Conventional commits. Every behavior change updates CHANGELOG.md under `[Unreleased]`.

## Testing

- Payload parser changes require fixture-based unit tests (real captured payloads live in `test/fixtures/`). Add a fixture when you encounter a new payload shape from hardware.
- Anything touching reconnect/auth flows gets a test against the mock broker, including the FAIL-response and timeout paths.
- There is real hardware available for manual verification, but never assume it in CI — all tests must pass with no network and no player.

## Gotchas already paid for (don't rediscover these)

- REST `POST /device-v2/{id}/command/status` is acked but does NOT trigger a status push. Use MQTT `command/status/request`; the firmware answers in ~150ms.
- `data/status` is never pushed spontaneously — only on request. `data/events` does push on playback changes.
- `GET /device-v2/{id}/status` is deprecated; it exists only for the temperature sensor path and may vanish. The field is spelled `temperatureCelcius` (sic) — keep the typo.
- `volumeMax` drops in night mode; HomeKit volume must scale against it, not against 100.
- `nightlightMode` only appears on some player models — detect on first status message and prune the service if absent.
