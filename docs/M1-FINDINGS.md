# M1 Findings — Empirically Resolved Questions (spec §13)

Run `npm run spike` against a real player, drive the REPL, and fill in the
**Observed** / **Answer** cells below. These answers then get encoded in code
comments (done partly already — see pointers) and, in M2, locked with a unit
test + a checkmark in `docs/SPEC.md` §13.

Test rig: account with 2× v3 players; tested against **"Johnny Yoto"**
(`y25aj6...`, `productType: v3e`, fw `v2.23.4`), card `a65a1` (Harry Potter).

> Status legend: 🔲 unresolved · 🟡 partial · ✅ resolved

---

## Q1 — Volume set payload units (0–100 vs native steps) · §6.6

✅ **Resolved — SET is 0–100 percent.** Round-trips on v3e:

| sent `volume/set` | `events.volume` / `volumeMax` |
|---|---|
| 4   | 0 / 16  |
| 16  | 2 / 16  |
| 50  | **8 / 16** (= half) |
| 100 | **16 / 16** (= full) |

- **Answer:** the SET payload `{volume:n}` is a **0–100 percentage**. The device
  STORES native steps (`volumeMax=16`, drops in night mode) and REPORTS those in
  events. So set = identity(0–100); read = `round(100*volume/volumeMax)`.
- **Encoded in:** `src/mqtt/events.ts` `toDeviceVolume()` (identity, clamped) and
  `fromDeviceVolume()` (scale vs max) — both now marked RESOLVED.

## Q2 — Topic leading slash & `data/` prefix · §6.2

✅ **Resolved.** No leading slash. The firmware **dual-publishes**: both
`data/events` AND bare `events` (same payload), and both `data/status` AND bare
`status` (DIFFERENT payloads — see below). `data/*` are canonical.

- **Observed exact topics:**
  - `device/{id}/data/events` + `device/{id}/events` (identical payload)
  - `device/{id}/data/status` + `device/{id}/status` (**different** shapes)
  - `device/{id}/response`
  - `device/{id}/reportplay` — undocumented analytics (`{url, uid}`); ignore.
  - `device/{id}/command/...` — our own publishes, echoed because we sub `#`.
- **bare `status`** = raw hardware telemetry: `battery` (mV), `batteryTemp`,
  `accelTemp`, `batteryLevelRaw`, `free`, `upTime`, … →
  **MQTT can supply temperature** (see Q-REST below).
- **`data/status`** = app-level: `batteryLevel` %, `als`, `charging`,
  `cardInserted`, `nightlightMode`, `fwVersion`, `productType`, `dayBright`…
- **Encoded in:** `src/mqtt/yotoMqttClient.ts` `route()` now routes only `data/*`
  to typed handlers; M2 subscribes to `data/events`+`data/status`+`response`.

## Q3 — `card/resume` with no prior card context · §13 Q3

✅ **Resolved — contradicts spec's "expected FAIL".** `resume` with nothing
playing returns **OK** and resumes the **last card** (`a65a1` started playing).

- **Observed `RESPONSE`:** `{"status":{"card-resume":"OK","req_body":""}}`
- **Answer:** OK (not FAIL); resumes last-inserted card. No crash. Treat
  PLAY-from-stopped as a safe resume in M2.

## Q4 — Does `nightlightMode` read back `ambients/set` colors? · §13 Q4

✅ **Resolved — NO (independent fields).** Sent `night ff0000` (ack
`{"ambients":"OK"}`); a subsequent `status` still showed
`data/status.nightlightMode = "off"`. So `ambients/set` does **not** update
`nightlightMode` — they are separate features.

- **Answer:** the M3 ambient-LED Lightbulb must be **write-optimistic** (no
  reliable read-back from `nightlightMode`). `nightlightMode` reflects the
  dedicated nightlight (seen as `0x515a00` in an earlier run), not ambients.
- **Parser note:** when used, `nightlightMode` format is `0xRRGGBB` / `"off"`.
- **Open for M3:** inspect the FULL `data/status` payload (truncated in spike
  logs) for a separate ambient-color field before deciding read-back is impossible.

## Q5 — Broker behavior at access-token expiry · §13 Q5

🔲 **Unresolved** (session too short). Leave it connected past the access-token
`exp` and watch for `MQTT offline` + whether manual reconnect recovers.

---

## REST status scope — temperature path · (corrects spec §6.1)

✅ **Resolved (blocking for M3 temp).** `GET /device-v2/{id}/status` →
**403** `"User does not have required scope(s): 'family:device-status:view'"`.
That scope is **not grantable** (Q-scopes), so the deprecated REST status path
is effectively **unusable**. BUT temperature is available over MQTT (bare
`status.batteryTemp`/`accelTemp`).

- **To test:** does adding `family:view` unblock the REST 403? Observed: `____`
- **M3 implication:** prefer MQTT-sourced telemetry; treat REST status as gone.

## OAuth scopes (corrects spec §4.2)

✅ **Resolved.** `family:device-status:view` is **not a real scope**. Grantable:
family:library:view · family:library:manage · user:content:view ·
user:icons:manage · user:content:manage · family:devices:view ·
family:devices:control · family:view · offline_access.

- **Default:** `family:devices:view family:devices:control offline_access`.
- **Encoded in:** `src/settings.ts` `SCOPES`.

---

## Command response contract (corrects spec §6.3) — BUG FIXED

✅ **Resolved.** Two firmware behaviors broke our pending-confirmation:

1. **requestId is NOT echoed.** Response has no `requestId`; `req_body` echoes
   the request body for `*/request` commands but came back `""` for card cmds.
   → Cannot correlate by requestId.
2. **Resource keys follow NO consistent rule** (all observed on v3e):
   | command (`command/…`) | response `status` key | convention |
   |---|---|---|
   | `card/pause`   | `card-pause`     | joined, original order |
   | `card/resume`  | `card-resume`    | joined, original order |
   | `volume/set`   | `set-volume`     | joined, **REVERSED** |
   | `ambients/set` | `ambients`       | first segment only |
   | `events/request` | `events`       | first segment only |
   | `status/request` | `status/request` | full subtopic |
   | `sleep-timer/set` | *(untested)*  | — |

   The `req_body` key echoes the request body for `*/request` (`"{}"`) but came
   back `""` for card commands — not a verdict, ignored.

- **Fix:** `yotoMqttClient` correlates by a CANDIDATE key set per command —
  `subtopic`, `parts.join('-')`, **`reverse().join('-')`**, first segment, last
  segment, resource label — matching the oldest pending; `req_body` ignored.
  Verified the matcher resolves card-pause/card-resume/set-volume/ambients.
  Commands worked all along; only confirmation matching was failing (5s timeouts).

## Incidental

- ALPN: wss handshake worked **without** `YOTO_NO_ALPN` (default ALPN fine). ✅
- `eventUtc` is a unix **number** (e.g. `1781268817`), not a string.
- Discovery `productType` = `"v3"` in `/devices/mine` but `"v3e"` in status.
- `als` swings 0 → 3976 (raw lux-ish units), as expected (spec §5.5 clamp).
