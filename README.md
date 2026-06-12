# homebridge-yoto-player

[![Homebridge](https://img.shields.io/badge/homebridge-2.0%2B-blue)](https://homebridge.io)
[![License](https://img.shields.io/badge/license-Apache--2.0-green)](https://www.apache.org/licenses/LICENSE-2.0)

A [Homebridge](https://homebridge.io) dynamic platform plugin that exposes your
[Yoto](https://yotoplay.com) players to Apple HomeKit. It authenticates with the
official Yoto developer API (OAuth2 + PKCE), discovers every player on your
account, and keeps a real‑time MQTT connection to each one for push state and
control — no polling for playback.

> **Status: early access (Milestone 2 — platform skeleton).** Playback and
> volume work today; battery, nightlight, sensors, sleep timer, card shortcuts,
> and the in‑app account‑linking UI are on the roadmap (see [Roadmap](#roadmap)).
> Not yet published to npm — install from source for now.

---

## Features

Available now:

- **Auto‑discovery** of all players on your Yoto account, with add/remove/rename
  picked up on a poll.
- **Playback** via a HomeKit `SmartSpeaker` — play / pause / stop, reflected in
  real time when you press the buttons on the physical player.
- **Play switch** — a simple on/off `Switch` per player. This is the control
  Siri and automations use most reliably (the Home app barely surfaces the
  SmartSpeaker tile). *"Hey Siri, turn on Yoto."*
- **Volume / mute** on the SmartSpeaker.
- **Resilient connection** — one MQTT connection per player with capped‑backoff
  reconnect; an offline player shows as *Not Responding* and recovers silently.

Coming soon (Milestone 3+): nightlight / ambient LED, battery, temperature,
ambient‑light and card‑inserted sensors, sleep timer, "play this card" shortcut
switches, and a custom UI for account linking. These already appear in the
settings schema as placeholders.

## Requirements

- **Homebridge ≥ 2.0** (this plugin ships as ESM and is loaded via Homebridge
  2.0's plugin loader; Homebridge 1.x is not supported).
- **Node.js 20, 22, or 24.**
- A **Yoto account** with at least one player.
- A **Yoto developer OAuth client** (free) — see [Account linking](#account-linking).

## Installation

### Via Homebridge UI (recommended, once published)

1. Open the Homebridge UI and go to the **Plugins** tab.
2. Search for **`homebridge-yoto-player`** and click **Install**.
3. Configure it (see [Configuration](#configuration)) and link your account
   (see [Account linking](#account-linking)).

### Via the command line (once published)

```bash
npm install -g homebridge-yoto-player
```

Then add the platform to your Homebridge `config.json` (or configure it in the UI).

### From source (current / pre‑release)

The plugin isn't on npm yet. To run it against a Homebridge instance today:

```bash
git clone https://github.com/<your-fork>/homebridge-yoto-player.git
cd homebridge-yoto-player
npm install
npm run build           # compiles TypeScript → dist/
npm link                # symlinks the package so Homebridge can load it
```

Then, from your Homebridge install directory, `npm link homebridge-yoto-player`
(or run a dev Homebridge that already sees this folder), and restart Homebridge.

## Configuration

Add a platform block to your Homebridge config, or use the settings UI (which is
generated from [`config.schema.json`](./config.schema.json)). Minimal example:

```json
{
  "platforms": [
    {
      "platform": "YotoPlayer",
      "name": "Yoto",
      "clientId": "YOUR_YOTO_OAUTH_CLIENT_ID"
    }
  ]
}
```

Common options (all optional unless noted):

| Key | Default | Description |
| --- | --- | --- |
| `clientId` | — | Your Yoto OAuth **public** client ID (see below). Required until a built‑in app ships. |
| `playPauseSwitch` | `true` | Expose the Play `Switch` (the reliable Siri/automation control). |
| `volumeControl` | `"lightbulb"` | `none` hides volume; otherwise the SmartSpeaker exposes Volume/Mute. (Dedicated Lightbulb/Fan volume tiles arrive in M3.) |
| `discoveryPollMinutes` | `10` | How often to re‑list players to pick up added/removed/renamed devices. |
| `statusRequestSeconds` | `60` | How often to request a telemetry refresh over MQTT. |
| `ignoredDevices` | `[]` | Device IDs to skip entirely. |
| `updateAccessoryName` | `false` | Rename HomeKit accessories to match the Yoto player name on each discovery. |
| `debug` | `false` | Verbose plugin logging (also enable Homebridge debug mode to see it). |

Sensor/nightlight/sleep‑timer/card‑shortcut keys are present in the schema but
not yet wired — see [Roadmap](#roadmap).

## Account linking

The plugin uses OAuth2 Authorization Code + PKCE against a **public** Yoto client
(no client secret).

1. Create a public OAuth client at the [Yoto developer dashboard](https://yoto.dev)
   with the redirect URI **`http://127.0.0.1:8787/callback`**.
2. Put its **Client ID** in the plugin config (`clientId`).
3. Link your account. The polished in‑app flow is coming (Milestone 4); for now
   use the bundled CLI helper from this repo:

   ```bash
   # writes tokens into ~/.homebridge-dev/yoto-player/tokens.json by default
   YOTO_CLIENT_ID=YOUR_CLIENT_ID npm run link
   # or point it at your Homebridge storage dir:
   HOMEBRIDGE_STORAGE_PATH=/var/lib/homebridge YOTO_CLIENT_ID=... npm run link
   ```

   Open the printed URL, sign in to Yoto, and the helper captures the code
   (loopback) or lets you paste it. It writes the token file (mode `0600`) into
   `<storage>/yoto-player/`. Restart Homebridge to pick them up.

Tokens are stored only on your machine, inside the Homebridge storage directory.
Refresh tokens are single‑use and rotated automatically.

## Limitations & privacy

- **Bluetooth is deliberately not exposed.** Putting a player into Bluetooth sink
  mode disables MQTT control until a physical button hold, so the plugin never
  touches `bluetooth/*` topics.
- **No analytics, no telemetry, no tracking.** The plugin talks only to
  `api.yotoplay.com`, `login.yotoplay.com`, and the AWS IoT broker. All data stays
  local. It controls only players on your own account.
- The deprecated REST status endpoint is unavailable in practice, so some
  telemetry (e.g. temperature) will come from MQTT in a later release.

## Development

```bash
npm run build      # tsc → dist/
npm run lint       # eslint, zero-warning policy
npm test           # vitest unit tests (no network/hardware required)
npm run spike      # standalone CLI to exercise auth + MQTT against a real player
```

The authoritative design doc is [`docs/SPEC.md`](./docs/SPEC.md); empirical API
findings are in [`docs/M1-FINDINGS.md`](./docs/M1-FINDINGS.md).

## Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| M1 | Standalone spike: auth, discovery, MQTT, commands | ✅ done |
| M2 | Platform skeleton: discovery, SmartSpeaker + Play switch + volume | ✅ this release |
| M3 | Nightlight, battery, temperature, sensors, sleep timer, card shortcuts | ⏳ next |
| M4 | Custom UI for in‑app account linking + card picker | ⏳ |
| M5 | Hardening, tests, README polish, npm publish, Homebridge verification | ⏳ |

## License

[Apache‑2.0](https://www.apache.org/licenses/LICENSE-2.0).

This is an unofficial, community plugin and is not affiliated with or endorsed by
Yoto. "Yoto" is a trademark of its respective owner.
