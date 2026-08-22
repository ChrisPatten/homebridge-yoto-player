# Spec: `homebridge-yoto-player` — Expose Yoto Players to HomeKit via Homebridge

**Version:** 1.0 (implementation spec, hand-off to coding agent)
**Date:** 2026-06-11
**Status:** Ready to build

> **M1/M2 annotations:** sections below carry inline notes where the M1 spike's
> empirical findings (`docs/M1-FINDINGS.md`) corrected the original spec — see
> §4.2, §6.1, §6.6, and §13. The build also targets Homebridge 2.0+ as ESM (§2).

---

## 1. Purpose & Goals

Build a Homebridge **dynamic platform plugin** in **TypeScript** that exposes all Yoto players on a user's Yoto account to Apple HomeKit. The plugin should:

1. Authenticate against the official Yoto developer API (OAuth2 Authorization Code + PKCE).
2. Discover all players on the account (`GET /device-v2/devices/mine`).
3. Maintain a real-time connection to each player over Yoto's MQTT broker (AWS IoT) for push state updates and commands — no polling for playback state.
4. Map player capabilities to sensible HomeKit services (playback, volume, nightlight/ambient LED, battery, temperature, ambient light, card-inserted sensor, sleep timer, "play card" shortcut switches).
5. Meet the **Homebridge Verified** plugin criteria so it can be submitted for verification.

### Non-goals (v1)

- Creating/editing MYO card content, uploading audio, icons, or cover images.
- Bluetooth control of the player (the BT sink mode can brick MQTT control until a physical button hold — see §6.8; we deliberately do not expose it).
- HomeKit `Television`/AirPlay-style media browsing UI.
- Multi-account support (one Yoto account per platform instance; users can run two platform blocks if needed — actually **do not allow** two platform blocks in v1, log an error if more than one is configured, since cached accessory UUIDs would collide).

### Prior art (must review before coding)

- `homebridge-yoto` (npm, v0.0.x): existing community plugin with MQTT updates, media state, battery, temperature, nightlight. Treat it as a reference for behavior and pitfalls, **not** as a code source. Our plugin must offer a superset of its functionality (Homebridge verification requires not offering "same nor less" functionality than an existing verified plugin; `homebridge-yoto` is not verified at time of writing, but match-or-exceed anyway).
- `cdnninja/yoto_api` (Python, used by Home Assistant integration): the most battle-tested map of API quirks. Key learnings already extracted into this spec (§6).
- Official docs: `https://yoto.dev/api/`, `https://yoto.dev/players-mqtt/mqtt-docs/`, `https://yoto.dev/players-mqtt/connecting-to-players/`, `https://yoto.dev/authentication/headless-cli-auth/`, `https://yoto.dev/authentication/scopes/`.

---

## 2. Naming, Packaging, Repo

| Item | Value |
|---|---|
| npm package | `homebridge-yoto-player` (unscoped; rename later if adopted into `@homebridge-plugins/`) |
| Platform name (config `platform` key) | `YotoPlayer` |
| Plugin identifier | `homebridge-yoto-player` |
| Language | TypeScript, strict mode |
| Node | Support all current LTS lines (≥ 20; test on 20/22/24) |
| Homebridge | **`^2.0.0` peer dep — ESM plugin.** (M2 decision, supersedes the original `>=1.8.0`.) The plugin ships as ESM compiled to `dist/`, loaded by Homebridge via `export default`; Homebridge 1.x loaded plugins through `require()` and is therefore not supported. |
| Template | Start from `homebridge/homebridge-plugin-template` (gives correct `tsconfig`, eslint, build scripts, CI) |
| License | Apache-2.0 |
| Keywords | `homebridge-plugin` (mandatory for discovery), `yoto` |

Repo requirements (verification): GitHub repo with issues enabled, GitHub release with notes per version, CI that builds and lints on Node 20/22/24, `config.schema.json` present, no postinstall scripts, no analytics/telemetry of any kind.

---

## 3. High-Level Architecture

```
src/
  index.ts              // registerPlatform entry point
  settings.ts           // PLATFORM_NAME, PLUGIN_NAME, constants
  platform.ts           // YotoPlatform (DynamicPlatformPlugin)
  auth/
    oauthClient.ts      // PKCE flow, token exchange, refresh, JWT decode
    tokenStore.ts       // persisted tokens in Homebridge storage dir
  api/
    yotoRestClient.ts   // typed REST wrapper (devices, config, status)
    types.ts            // API response interfaces
  mqtt/
    yotoMqttClient.ts   // per-account MQTT connection mgmt + topic router
    commands.ts         // typed command publishers
    events.ts           // typed parsers for data/events, data/status
  accessories/
    yotoPlayerAccessory.ts  // service wiring for one player
    cardSwitchAccessory.ts  // optional "play card" stateless switches
  homebridge-ui/
    server.js           // @homebridge/plugin-ui-utils server (OAuth helper)
    public/index.html   // custom settings UI for sign-in
  utils/
    backoff.ts, logger.ts, debounce.ts
```

**Key design decisions:**

1. **One MQTT connection per player** (client id `DASH{deviceId}`, username embeds the deviceId — the broker auth model is per-device; do not try to multiplex). Manage all connections from a single `YotoMqttClient` manager class.
2. **Push-first state model.** Playback state comes from `device/{id}/events` MQTT messages, which push **only on a change** — never a snapshot on connect/request (M2 finding, corrects the original "exclusively" wording below). Device telemetry (battery, ALS, brightness, charging, nightlight) comes from `device/{id}/status` MQTT messages, requested via `device/{id}/command/status/request` on a slow timer (default 60 s) and on reconnect; unlike events, a status request reliably answers (~150ms). Because of that asymmetry, `data/status.playingStatus` (0/1) is also reconciled into the cached playback state (`reconcilePlaybackStatus`, `src/accessories/playerState.ts`) — otherwise a player already playing when Homebridge (re)starts would never be detected, since no new `events` change is pending. The reconciliation only overrides on disagreement, so it never clobbers a finer-grained `stopped` from a real command into `paused`. REST `GET /device-v2/{id}/status` is **deprecated** — use it only as a one-time bootstrap fallback and for REST-only fields (temperature, wifi strength) if the user enables the temperature sensor.
3. **Optimistic UI with confirmation.** When HomeKit sets a characteristic, publish the MQTT command, update the characteristic immediately, then reconcile when the next `events`/`response` message arrives. Device confirms commands on `device/{id}/response` with `{"status": {"<resource>": "OK"|"FAIL", ...}}` — on `FAIL` or 5 s timeout, refresh true state and revert.
4. **Never crash Homebridge.** Every async path wrapped; every MQTT/REST error caught and logged at `warn`/`error`; accessories marked Not Responding (via thrown `HapStatusError` with `SERVICE_COMMUNICATION_FAILURE` on get handlers) when a player is offline.

---

## 4. Authentication

### 4.1 Flow

Yoto has **deprecated the device-code flow** (there is a migration guide on yoto.dev). Use **OAuth2 Authorization Code + PKCE** for a *public client* (no client secret), exactly per `https://yoto.dev/authentication/headless-cli-auth/`:

- Authorize URL: `https://login.yotoplay.com/authorize`
  - params: `audience=https://api.yotoplay.com`, `response_type=code`, `client_id`, `scope`, `code_challenge`, `code_challenge_method=S256`, `redirect_uri`
- Token URL: `https://login.yotoplay.com/oauth/token`
  - exchange: `grant_type=authorization_code` + `code_verifier`
  - refresh: `grant_type=refresh_token` + `client_id` + `refresh_token`
- **Refresh tokens are single-use.** Every refresh returns a new refresh token; persist it atomically (write temp file + rename) before using the new access token. Serialize refreshes behind a mutex so concurrent 401s can't double-spend the token.
- Access tokens are JWTs; decode `exp` locally and refresh proactively with a 60 s buffer. Also refresh reactively on any REST 401.

### 4.2 Scopes to request

```
family:devices:view family:devices:control family:device-status:view offline_access
```

> **M1 CORRECTION:** `family:device-status:view` is **not a real/grantable scope**
> — requesting it fails with `access_denied` ("scopes that have not been
> pre-approved"). Use `family:devices:view family:devices:control offline_access`.
> Grantable scopes: family:library:view, family:library:manage, user:content:view,
> user:icons:manage, user:content:manage, family:devices:view,
> family:devices:control, family:view, offline_access. (See §6.1 for the
> consequence: the deprecated REST status endpoint is unusable.)

Optionally add `family:library:view` **only when** the user configures card shortcut switches (§5.6) — request the union of needed scopes at sign-in time based on config; if config changes to need a new scope, log a clear message telling the user to re-link.

### 4.3 Where the browser flow runs: Custom Homebridge UI

Homebridge verification forbids requiring a TTY. Implement sign-in via a **custom settings UI** using `@homebridge/plugin-ui-utils`:

- `homebridge-ui/public/index.html`: a "Connect Yoto Account" button.
- `homebridge-ui/server.js`: generates PKCE pair, returns the authorize URL to the browser, and exposes a `/exchange` handler.
- Because Homebridge UI runs in the user's browser, use redirect URI `http://127.0.0.1:8581/...`? **No** — the Homebridge UI port/host varies. Instead use the simplest robust pattern: the custom UI opens the Yoto authorize URL in a new tab with `redirect_uri` set to a loopback URL served by a **temporary local HTTP server spawned by `server.js` on the Homebridge host** (default `http://127.0.0.1:8787/callback`, port configurable). After the user completes login in the same browser session on the same machine as the Homebridge UI is being viewed from… ⚠️ this breaks when the user's browser is not on the Homebridge host.
- **Therefore implement BOTH paths and document them:**
  1. **Paste-code path (primary, always works):** the custom UI shows the authorize URL with `redirect_uri=http://127.0.0.1:8787/callback`. User opens it on any device, logs in, lands on an unreachable 127.0.0.1 page, and copies the `code` query param from the address bar back into a text field in the custom UI. `server.js` exchanges it. This is clunky but network-topology-proof and is what several CLI tools do.
  2. **Loopback path (convenience):** if `server.js` detects the callback hit its temporary listener (user browsing from the Homebridge host itself), it auto-completes without pasting.
- The developer (you) must register `http://127.0.0.1:8787/callback` as a redirect URL on the public client in the Yoto developer dashboard. The plugin ships with a **default public `clientId`** baked in (create one at `https://yoto.dev` developer dashboard); allow override in config for users who want their own app registration.
- After exchange, `server.js` writes tokens to the token store and the platform hot-reloads auth without a restart (emit an event / watch the token file).

### 4.4 Token storage

- Path: `path.join(api.user.storagePath(), 'yoto-player', 'tokens.json')` — **must** live inside the Homebridge storage dir (verification requirement).
- File mode `0600`. Contents: `{ refresh_token, access_token, obtained_at }`.
- Never log tokens. Redact `Authorization` headers in debug logs.

---

## 5. HomeKit Mapping

One **`PlatformAccessory` per player**, `Category.SPEAKER`. Accessory UUID = `api.hap.uuid.generate('yoto:' + deviceId)`. All optional services are toggleable in config (defaults noted). Use linked services where it aids grouping.

### 5.1 AccessoryInformation

| Characteristic | Source |
|---|---|
| Manufacturer | `"Yoto"` |
| Model | `deviceFamily`/`productType` from `/devices/mine` (e.g. v2/v3 player, Mini) |
| SerialNumber | `deviceId` |
| FirmwareRevision | `fwVersion` from MQTT `data/status` (update dynamically) |
| Name | Player name from API; only rename if config `updateAccessoryName: true` |

### 5.2 Playback — `SmartSpeaker` service (default on)

- `CurrentMediaState`: map MQTT `events.playbackStatus`: `"playing"` → PLAY, `"paused"` → PAUSE, `"stopped"`/absent → STOP.
- `TargetMediaState` setter:
  - PLAY → publish `device/{id}/command/card/resume` (if a card context exists from last `events`; if `cardId` is empty and a config `defaultCardId` is set, publish `card/start` with `{"uri": "https://yoto.io/<cardId>"}`; otherwise resume anyway and reconcile).
  - PAUSE → `card/pause`
  - STOP → `card/stop`
- `Volume` (0–100) + `Mute`: setter publishes `command/volume/set` `{"volume": n}`. Note from `data/events`: `volume` and `volumeMax` arrive as **strings**; user-facing volume = scale against `volumeMax` (player limits max volume in night mode). Mute = remember last volume, set 0; unmute restores.
- ⚠️ The Apple Home app shows SmartSpeaker minimally (and volume isn't surfaced). Therefore:

### 5.3 Playback fallback controls (config-selectable)

- `playPauseSwitch` (default **on**): a `Switch` service "Play" — On = playing (resume/pause). This is what Siri & automations actually use reliably.
- `volumeControl` config enum: `"none" | "lightbulb" | "fan"` (default `"lightbulb"`): exposes a `Lightbulb` (brightness = volume) or `Fan` (rotation speed = volume) named "{Player} Volume". On/Off maps to mute/unmute. Document the Home-app-can't-do-speaker-volume rationale in README.

### 5.4 Nightlight / Ambient LED — `Lightbulb` with Hue/Saturation/Brightness (default on)

- Setter: convert HSV→RGB, publish `command/ambients/set` `{"r":0-255,"g":..,"b":..}`. Off = `{r:0,g:0,b:0}`.
- State: `data/status.nightlightMode` is a hex color string or `"off"` (only on supported models — hide service if field never appears; detect on first status and prune service if unsupported).
- Debounce HomeKit color slider input (250 ms trailing) to avoid MQTT flooding.

### 5.5 Sensors (each individually toggleable)

| Config key | Default | Service | Source |
|---|---|---|---|
| `exposeBattery` | on | `Battery` | `data/status.batteryLevel`, `charging` (0/1 → ChargingState), StatusLowBattery at ≤ 20% |
| `exposeTemperature` | off | `TemperatureSensor` | **REST-only** field (`temperatureCelcius` — note API's misspelling) from deprecated `GET /device-v2/{id}/status`; poll every `temperaturePollMinutes` (default 5) only when enabled |
| `exposeAmbientLight` | off | `LightSensor` | `data/status.als` (raw sensor units; clamp to HAP min 0.0001 lux; document it's approximate) |
| `exposeCardSensor` | off | `OccupancySensor` ("Card Inserted") | `data/status.cardInserted` (>0 = occupied) |
| `exposeOnlineSensor` | off | `ContactSensor` ("Online") | MQTT connectivity + `/devices/mine` `online` flag; CONTACT_DETECTED = online |

### 5.6 Sleep timer & card shortcuts (config-driven)

- `sleepTimerSwitch` (default off) + `sleepTimerMinutes` (default 30): `Switch` "Sleep Timer". On → `command/sleep-timer/set {"seconds": minutes*60}`; Off → `{"seconds": 0}`. State from `events.sleepTimerActive` / `sleepTimerSeconds`.
- `cardShortcuts`: array of `{ name, cardId, deviceName?, chapterKey?, trackKey? }`. Each becomes a stateless-ish `Switch` accessory (separate accessory, `uuid('yoto:card:'+deviceId+':'+cardId)`). On → `command/card/start` with `{"uri":"https://yoto.io/{cardId}", "chapterKey"?, "trackKey"?}` then auto-reset the switch to Off after 1 s. This is the killer feature for bedtime automations ("Hey Siri, play the bedtime card").
- If `family:library:view` scope is present, the custom UI should offer a card picker (GET `/content/mine`) to populate `cardId` values; otherwise users paste card IDs from yoto.io share URLs.

### 5.7 What we deliberately do NOT expose

- Bluetooth controls (§6.8 footgun), reboot, display/preview icon, day/night brightness config writes (v2 candidates).

---

## 6. Yoto API Integration Details (the part that will bite you)

### 6.1 REST endpoints used

Base: `https://api.yotoplay.com`, header `Authorization: Bearer <access_token>`.

| Endpoint | Use |
|---|---|
| `GET /device-v2/devices/mine` | Discovery: `{ devices: [{ deviceId, name, online, ... }] }`. Poll every `discoveryPollMinutes` (default 10) to pick up renamed/added/removed players. |
| `GET /device-v2/{deviceId}/status` | **Deprecated AND unusable (M1).** Returns **403** `"User does not have required scope(s): 'family:device-status:view'"`, and that scope is not grantable (§4.2). Treat as gone. Temperature must come from **MQTT** instead (the bare `device/{id}/status` topic carries `batteryTemp`/`accelTemp`). Fields it _would_ have: `batteryLevelPercentage`, `isCharging`, `isOnline`, `temperatureCelcius`, `wifiStrength`, `nightlightMode`, `userVolumePercentage`, `cardInsertionState`. |
| `GET /device-v2/{deviceId}/config` | Read player config/name/firmware at startup. |
| `POST /device-v2/{deviceId}/command/status` | REST command bridge — note (per yoto_api findings): this is **acked but does not trigger an MQTT status push**; use the MQTT `command/status/request` topic instead for refreshes. Keep REST command path as fallback if MQTT is down. |
| `GET /content/mine` | (optional scope) card library for the custom-UI card picker. |

Handle 429s with exponential backoff + jitter (base 1 s, cap 5 min); respect `Retry-After` if present.

### 6.2 MQTT connection (per player)

```ts
const client = mqtt.connect('wss://aqrphjqbp3u2z-ats.iot.eu-west-2.amazonaws.com', {
  protocol: 'wss',
  port: 443,
  keepalive: 300,
  clientId: `DASH${deviceId}`,
  username: `${deviceId}?x-amz-customauthorizer-name=PublicJWTAuthorizer`,
  password: accessToken,            // current OAuth access token (JWT)
  reconnectPeriod: 0,               // IMPORTANT: manual reconnect (token must be fresh)
  ALPNProtocols: ['x-amzn-mqtt-ca'],
});
```

- **`reconnectPeriod: 0` is required**: the password is a short-lived JWT, so the built-in reconnect would retry with a stale token forever. Implement manual reconnect: on `close`/`error`, schedule reconnect with exponential backoff (1 s → 2 → 4 → … cap 120 s, with jitter), fetching a fresh access token first if `exp` is near/past.
- Proactively cycle each MQTT connection shortly **before** the access token expires (disconnect + reconnect with new token) to avoid broker-side auth drops.
- Subscribe after `connect`: `device/{id}/events`, `device/{id}/status`, `device/{id}/response` (note: **no leading slash** in actual topic strings, matching the connecting-to-players guide; the mqtt-docs page writes them with a leading `/` — follow the working sample code, and verify both at runtime with a debug log of received topics during development).
- On every (re)connect, immediately publish empty-payload `device/{id}/command/events/request` and `device/{id}/command/status/request` to prime state. The firmware answers `status/request` in ~150 ms.
- `data/status` is **never pushed spontaneously** — schedule `status/request` every `statusRequestSeconds` (default 60). `data/events` IS pushed on playback changes.
- Players on battery sleep/go offline; treat MQTT disconnect + `online:false` from discovery as "player offline": set `StatusFault`/Not-Responding behavior, keep retrying with capped backoff, recover silently.

### 6.3 Command publishing contract

`mqtt/commands.ts` exposes typed functions; every publish:
1. Generates a `requestId` (uuid v4) embedded in the JSON payload.
2. Registers a 5 s pending-confirmation entry keyed by resource name.
3. Resolves on matching `device/{id}/response` (`status.<resource> === "OK"`), rejects on `"FAIL"` or timeout.
4. On reject: log warn, request fresh events/status, revert optimistic characteristic values.

Commands used: `card/start`, `card/stop`, `card/pause`, `card/resume`, `volume/set`, `ambients/set`, `sleep-timer/set`, `events/request`, `status/request`.

### 6.4 `data/events` payload (all values are **strings** — parse defensively)

`playbackStatus` ("playing"|"paused"|"stopped"), `volume`, `volumeMax`, `position`, `trackLength`, `trackTitle`, `chapterTitle`, `cardId`, `source`, `sleepTimerActive` ("true"/"false"), `sleepTimerSeconds`, `repeatAll`, `streaming`, `eventUtc`. Write a tolerant parser: missing fields common, booleans are strings, numbers are strings.

### 6.5 `data/status` payload (nested under `"status"`, mixed types)

`batteryLevel` (int %), `charging` (0/1), `als` (int), `fwVersion`, `productType`, `cardInserted` (int), `playingStatus` (int), `headphones` (int), `nightlightMode` (hex string|"off", model-dependent), `userVolume`, `volume`, `dayBright`, `nightBright`, `day` (-1 unknown / 0 night / 1 day), `freeDisk`.

### 6.6 Volume semantics

Player has system volume and user volume with a max cap (night mode lowers `volumeMax`, commonly 8/16 internally). HomeKit shows 0–100. Convert: `homekitVol = round(100 * volume / volumeMax)` from events; on set, send `command/volume/set` with `{"volume": round(target)}` where target is 0–100 (the official sample sends small ints like `3`, suggesting the set payload may be in native steps — **verify empirically during M1**: send 50 and observe the resulting `events.volume/volumeMax`; adjust scaling to whichever interpretation round-trips. Encode the answer in one function `toDeviceVolume()` with a comment and a unit test).

> **M1 RESOLVED (§13 Q1):** the `volume/set` payload is a **0–100 percentage**
> (NOT native steps). The device stores native steps (`volumeMax` ~16, and
> `volumeMax` drops in night mode) and reports those in events. So `toDeviceVolume`
> = identity (clamped 0–100); read direction `fromDeviceVolume` = `round(100 *
> volume / volumeMax)`. Locked in `src/mqtt/events.ts` + `test/volume.test.ts`.

### 6.7 Card start URIs

`command/card/start` takes `{"uri": "https://yoto.io/<cardId>", chapterKey?, trackKey?, secondsIn?, cutOff?, anyButtonStop?}`. Card IDs come from the library (`/content/mine` → `cards[].cardId`) or from yoto.io share links.

### 6.8 Known footguns (encode as code comments + README "Limitations")

- **Bluetooth sink mode kills MQTT** until a 3-second physical button hold; undetectable programmatically. We never publish to `bluetooth/*`.
- REST `POST /command/status` is acked but produces no status push.
- Refresh tokens are single-use; a crash between refresh and persist = re-auth required. Mitigate with atomic write **before** first use of the new access token.
- The deprecated REST status endpoint may disappear; temperature feature must degrade gracefully (log once, hide values, never throw).
- Yoto API guidelines: only control players the user owns/permits; no tracking/analytics; keep all data local. The plugin must comply and the README should state it.

---

## 7. Platform Lifecycle (Homebridge specifics)

1. `index.ts`: `api.registerPlatform(PLATFORM_NAME, YotoPlatform)`.
2. Constructor: validate config. **If no config block or no stored tokens → log one friendly info line ("Open plugin settings to connect your Yoto account") and do nothing else.** (Verification: must not start unless configured; must not throw.)
3. `configureAccessory(accessory)`: stash restored accessories in a map (do not wire handlers yet).
4. On `didFinishLaunching`:
   - Load tokens → refresh → `GET /devices/mine`.
   - For each device: create or restore accessory, wire `yotoPlayerAccessory`, register new ones via `api.registerPlatformAccessories`, update cached ones via `api.updatePlatformAccessories`.
   - Remove cached accessories whose deviceId no longer exists (`api.unregisterPlatformAccessories`) — also remove card-shortcut accessories no longer in config.
   - Start MQTT manager + discovery poll timer.
5. On `shutdown`: cleanly `end()` all MQTT clients, clear timers.
6. All characteristic GET handlers return cached state synchronously (never block on network); SET handlers are async with optimistic update.
7. Throw `new this.platform.api.hap.HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)` from handlers when the player is offline, so Home shows Not Responding only for that accessory.

---

## 8. `config.schema.json`

Implement full Settings GUI support. Top-level:

```jsonc
{
  "pluginAlias": "YotoPlayer",
  "pluginType": "platform",
  "singular": true,
  "customUi": true,
  "schema": {
    "type": "object",
    "properties": {
      "name": { "type": "string", "default": "Yoto" },
      "clientId": { "type": "string", "description": "Optional: your own Yoto OAuth public client ID. Leave blank to use the plugin's built-in app." },
      "playPauseSwitch": { "type": "boolean", "default": true },
      "volumeControl": { "type": "string", "default": "lightbulb", "oneOf": [
        { "title": "None", "enum": ["none"] },
        { "title": "Lightbulb (brightness = volume)", "enum": ["lightbulb"] },
        { "title": "Fan (speed = volume)", "enum": ["fan"] } ] },
      "exposeNightlight": { "type": "boolean", "default": true },
      "exposeBattery": { "type": "boolean", "default": true },
      "exposeTemperature": { "type": "boolean", "default": false },
      "temperaturePollMinutes": { "type": "integer", "default": 5, "minimum": 1, "maximum": 60 },
      "exposeAmbientLight": { "type": "boolean", "default": false },
      "exposeCardSensor": { "type": "boolean", "default": false },
      "exposeOnlineSensor": { "type": "boolean", "default": false },
      "sleepTimerSwitch": { "type": "boolean", "default": false },
      "sleepTimerMinutes": { "type": "integer", "default": 30, "minimum": 1, "maximum": 480 },
      "cardShortcuts": { "type": "array", "items": { "type": "object", "properties": {
        "name": { "type": "string", "required": true },
        "cardId": { "type": "string", "required": true },
        "deviceName": { "type": "string", "description": "Player name; blank = first player" },
        "chapterKey": { "type": "string" }, "trackKey": { "type": "string" } } } },
      "statusRequestSeconds": { "type": "integer", "default": 60, "minimum": 15, "maximum": 600 },
      "discoveryPollMinutes": { "type": "integer", "default": 10, "minimum": 1, "maximum": 1440 },
      "ignoredDevices": { "type": "array", "items": { "type": "string" }, "description": "Device IDs to skip" },
      "updateAccessoryName": { "type": "boolean", "default": false },
      "debug": { "type": "boolean", "default": false }
    }
  }
}
```

Plus `layout` for grouping (Account / Controls / Sensors / Shortcuts / Advanced). The custom UI (§4.3) handles account linking and shows link status + "Unlink" (deletes token file).

---

## 9. Logging & Error Policy

- Use the Homebridge `Logger`; `debug` config flag elevates plugin debug lines to `info` (standard pattern) or use `log.debug` and tell users to enable Homebridge debug mode.
- Log on: auth success/refresh failures (without tokens), MQTT connect/disconnect per player (rate-limit reconnect logs to once per state change, not per attempt), command FAIL/timeouts, discovery add/remove.
- Never: unhandled rejections, throws out of event handlers, infinite tight reconnect loops, logging payload contents at default level.

---

## 10. Testing & Tooling

- **Unit tests (vitest or jest):** events/status parsers (string-typed payload fixtures), volume scaling round-trip, HSV↔RGB, token refresh mutex (simulate concurrent 401s), backoff schedule, accessory pruning logic.
- **Integration harness:** a `scripts/mock-broker.ts` using `aedes` to emulate topic flow (events/status/response incl. FAIL + timeout cases) so accessory logic is testable without hardware.
- **Manual test plan (README dev section):** real player checklist — play/pause/stop from Home app & Siri, volume slider, nightlight color, sleep timer, card shortcut, battery %, pull player off Wi-Fi → Not Responding → recovers, kill/restart Homebridge → cached accessories restore with no duplicates, token survives restart, refresh rotation survives restart.
- Lint: eslint (template config). CI: GitHub Actions build+lint+test matrix Node 20/22/24.

---

## 11. Milestones (build in this order)

1. **M1 — Spike (no Homebridge):** standalone script: PKCE auth (paste-code), list devices, connect MQTT, print events, send volume/pause. *Empirically resolve the volume-scaling and leading-slash-topic questions (§6.2, §6.6) and record answers in code comments.*
2. **M2 — Platform skeleton:** template, config schema, token store, discovery, accessory registration/restore/prune, SmartSpeaker + Play switch wired to MQTT, optimistic updates + response reconciliation.
3. **M3 — Full services:** volume control, nightlight, battery, sleep timer, sensors, card shortcuts, offline handling.
4. **M4 — Custom UI:** OAuth linking flow (paste-code + loopback), card picker (optional scope), unlink.
5. **M5 — Hardening & release:** tests, mock broker, README (install, account linking walkthrough with screenshots, limitations §6.8, privacy statement per Yoto guidelines), CHANGELOG, npm publish, GitHub release, submit for Homebridge verification.

## 12. Acceptance Criteria

- [ ] Fresh install on clean Homebridge: zero errors before configuration; one-line hint logged.
- [ ] Account link completes entirely through Homebridge UI (no TTY, no manual file edits).
- [ ] All players appear in Home app ≤ 30 s after restart; playback state changes on the physical player reflect in Home ≤ 2 s (MQTT push).
- [ ] Siri: "Pause the kids' Yoto", "Set Yoto volume to 30%" (via volume lightbulb), "Turn on Bedtime Story" (card shortcut) all work.
- [ ] Player power-off/on cycle: accessory goes Not Responding and recovers without restart; no log spam (≤ 1 line per state transition after backoff kicks in).
- [ ] Homebridge restart loop ×5: no duplicate accessories, tokens still valid.
- [ ] `npm pack` contains no source maps of secrets, no postinstall, passes `homebridge-plugin` lint conventions; meets every bullet of the current Verified Plugins criteria.

## 13. Open Questions for the Implementer to Verify Empirically

Resolved against real v3e hardware (fw 2.23.4) in M1 — see `docs/M1-FINDINGS.md`
for evidence. Each resolved answer is locked by a code comment + unit test.

- [x] **Q1 — Volume set payload units** (§6.6): **0–100 percentage** (identity
  on set; scale vs `volumeMax` on read). `src/mqtt/events.ts`, `test/volume.test.ts`.
- [x] **Q2 — Topic leading slash** (§6.2): **no leading slash.** Firmware
  dual-publishes `data/events`+`events` and `data/status`+`status`; the `data/*`
  variants are canonical (the plugin subscribes to `data/events`, `data/status`,
  `response`). `src/mqtt/yotoMqttClient.ts`.
- [x] **Q3 — `card/resume` with no prior card** : returns **OK** and resumes the
  last card (NOT the expected FAIL). PLAY-from-stopped is treated as a safe
  resume. `src/accessories/yotoPlayerAccessory.ts`.
- [x] **Q4 — Does `nightlightMode` read back `ambients/set`?** : **No** — they are
  independent fields, so the M3 ambient Lightbulb must be write-optimistic.
- [ ] **Q5 — MQTT broker behavior at access-token expiry** : **still open.**
  Needs a long-running session. M2 ships a conservative proactive token-cycle
  (`scheduleTokenCycle` in `yotoMqttClient.ts`); tune the buffer once resolved.
