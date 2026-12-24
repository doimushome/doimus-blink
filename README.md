# doimus-blink

Doimus plugin for **Amazon Blink** cameras — the latest picture from every
camera, motion events, battery level and one arm/disarm switch per Blink home,
through your own Blink account.

> **Live video is not supported.** Blink's live view is a proprietary stream
> served by Blink's own relay, so this plugin shows snapshots, motion and
> battery instead — see [Limits](#limits).

## Setup

1. Install the plugin in Doimus (hub → Plugins → Install → **Blink**).
2. In the **Blink** app, make sure your account email is confirmed and
   two-step verification is on — that is what emails the code a new sign-in
   asks for: **Settings** (the cog) → **Account & Privacy** →
   **Two-step verification** → **Enable** → **Email**. (Labels vary a little
   between Blink app versions; on older versions it is **Settings** →
   **Two-step verification**.)
3. In the Doimus app, open the **doimus-blink** plugin settings and tap
   **Sign in with Blink**.
4. Enter your Blink account email and password and tap **Sign in**.
5. Blink emails a verification code. Type it into the **Verification code**
   field that appears and tap **Sign in** again.
6. The plugin stores the session, reads your Blink homes and cameras, and they
   appear in the app. Advanced settings are optional — save and the app runs
   **Test connection**, which reports how many cameras and homes it found.

The code is only good for a few minutes. If it expires, sign in again to get a
fresh one. Changing your Blink password ends the session; sign in once more.

### What happens to your credentials

Your email and password are sent to Blink's sign-in page to sign in and are not
written anywhere. What is kept is the session token Blink hands back, in the
hub's data directory as `doimus-blink-session.json` (mode `0600`), renewed
automatically from its refresh token. Signing in again replaces it.

## Config

| Field | Type | Default | Description |
|---|---|---|---|
| `signIn` | web login | — | **Sign in with Blink** — sends your email and password to Blink and asks for the emailed code. Nothing is saved from these two fields. |
| `poll_seconds` | integer (10–300) | `30` | How often the account is read. Blink rate-limits a busy account, so the default is fine for most. |
| `snapshots_enabled` | boolean | `true` | Push each camera's latest picture to the app. Turn off to save battery on wireless cameras. |
| `snapshot_seconds` | integer (60–3600) | `300` | How often a mains-powered camera's picture is refreshed when Blink reports a new one. |
| `battery_snapshot_seconds` | integer (300–7200) | `600` | How often a battery camera's picture is refreshed, at most. |
| `arm_switches` | boolean | `true` | Add one on/off switch per Blink home to arm and disarm it. |

Everything except the sign-in button is under **Advanced**.

## Devices

| Blink device | Doimus type | ID | Capabilities |
|---|---|---|---|
| Camera (battery/outdoor), Mini ("owl"), doorbell | `camera` | `blink-<cameraId>` | `video`, `motion`, `online` — plus `battery`, `battery_low` when the account reports a charge for it |
| Home (Blink calls it a "network", the group behind one Sync Module) | `switch` | `blink-<networkId>-arm` | `on` — on means armed |

- `video` is what makes the app render the camera (its picture and its motion
  frames). It is not a promise of a live stream — see [Limits](#limits).
- `motion` is raised when a new clip appears for that camera in the account's
  clip list, and lowered again 20 seconds later.
- A device's **Refresh** action re-reads that device from Blink and pushes a
  fresh picture.
- Cameras and switches that leave the account are removed from the app on the
  next check.

## Limits

- **Live video is not supported.** Blink's live view is a proprietary stream on
  Blink's own relay with its own authentication handshake; this plugin does not
  implement it. When the app asks to start one, the plugin answers with a clear
  message ("Live view is not available for Blink cameras…") instead of leaving
  a spinner, and nothing is streamed.
- **No clips.** Recorded clips are not downloaded, played or listed; only the
  camera's latest still picture is shown.
- **No camera-level controls.** Motion zones, sensitivity, night vision, the
  siren, chimes and per-camera motion enable/disable are not exposed. The
  switch arms or disarms a whole Blink home.
- **Motion is polled, not pushed.** Blink has no "motion right now" flag: a new
  clip in the account's clip list is the event, so motion can show up to
  `poll_seconds` late, and a clip older than the plugin's first look at the
  account is never replayed as motion.
- **Snapshots are the pictures Blink already holds.** The plugin never asks a
  camera to take a new one (that would wake a battery camera), so a picture is
  only refreshed when Blink reports a different one, or after the snapshot
  interval. Battery cameras are capped by `battery_snapshot_seconds`.
- **Battery percentages are approximate.** Blink reports a 1–5 charge level and
  a cell voltage in hundredths of a volt, and documents neither scale. The
  percentage is derived from the level when there is one, else from the voltage;
  Blink's own `low` flag still decides the low-battery warning (`battery_low`,
  also raised below 20%).
- **Sign-in is Blink's OAuth v2 flow** (`api.oauth.blink.com`, PKCE). Blink's
  own 2026 clients use it; the older `POST /api/v5/account/login` route is not
  used here. If Blink changes the sign-in page, this plugin will need updating.
- **One account per plugin.** Install it once per Blink account.
- **Rate limits.** On a `429` the plugin stops calling Blink for a while (a
  minute, doubling, up to 15 minutes) and backs its poll off as well. A sign-in
  that Blink ends (password change, client removed) stops the poll and shows a
  warning in the app asking you to sign in again.

## Tests

```bash
npm test          # node:test — 51 tests, offline (fake hub API + fake Blink client)
node --check index.js
```

The Blink client is tested against a scripted transport: the whole sign-in
flow (code request, code verification, missing-code cases, token exchange,
session file with mode 0600, token renewal, a refused refresh, a 429 pause,
endpoint fall-backs) runs with no network. The plugin is tested against a
mocked hub API and a fake client: registration, capabilities, state mapping,
arm/disarm, live-view refusal, motion edges, snapshot throttling, the sign-in
actions, `testConfig`, offline backoff, an ended sign-in, pruning, `stop()` and
`setConfig()`.

## Credits

Protocol reference only — no code from these projects is included; the
implementation was written independently for Doimus (see [NOTICE](./NOTICE)).

- [homebridge-blink-security](https://github.com/BitWise-0x/homebridge-blink-security)
  (GPL-3.0) — the Blink account API's endpoints and the sign-in flow.
- [homebridge-blink-for-home](https://github.com/colinbendell/homebridge-blink-for-home)
  (MIT) — the endpoint catalogue and the request/response shapes of the classic
  Blink cloud API.
- [blinkpy](https://github.com/fronzbot/blinkpy) (MIT) — the BlinkMonitorProtocol
  notes and the OAuth v2 sign-in sequence and thumbnail path rules.

## License

MIT — see [LICENSE.md](./LICENSE.md).
