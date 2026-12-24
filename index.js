"use strict";

// Doimus plugin for Amazon Blink cameras.
//
// Everything here goes through Blink's cloud: sign in once (see blink.js), read
// the account homescreen for the cameras and their homes (Blink calls a home a
// "network"), push each camera's latest thumbnail into the app as an image,
// pulse `motion` when the account's clip list gains a new entry, and expose one
// arm/disarm switch per home.
//
// What it does not do: live video. Blink's live view is a proprietary stream
// served by Blink's relay, so the app is told so instead of being left with a
// spinner (see LIVE_VIEW_UNAVAILABLE).

const { BlinkClient, thumbnailPath } = require("./blink");

const MAX_POLL_MS = 10 * 60 * 1000; // ceiling while Blink is unreachable
const MOTION_HOLD_MS = 20000; // how long a motion event stays raised
const MIN_SNAPSHOT_GAP_MS = 30000; // never re-push the same camera faster than this
const MEDIA_WINDOW_MS = 24 * 60 * 60 * 1000; // how far back the clip list is read
const MAX_FRAME_BYTES = 512 * 1024; // the hub drops bigger images silently
const BATTERY_LOW_PERCENT = 20;
const LIVE_VIEW_UNAVAILABLE =
  "Live view is not available for Blink cameras — Doimus shows snapshots, motion and battery instead.";

let active = null;
let disposeCommand = null;
let disposeAction = null;
let restartTimer = null;
let log = null;
let sharedClient = null;
let clientFactory = (options) => new BlinkClient(options);
let clock = () => Date.now();
let motionHoldMs = MOTION_HOLD_MS;

// ── Config ───────────────────────────────────────────────────────────────────

function note(level, message) {
  if (typeof log === "function") log(level, message);
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function bool(value, fallback) {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return fallback;
}

function numOrNull(value) {
  if (value === "" || value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  return {
    pollMs: clamp(num(cfg.poll_seconds, 30), 10, 300) * 1000,
    snapshots: bool(cfg.snapshots_enabled, true),
    snapshotMs: clamp(num(cfg.snapshot_seconds, 300), 60, 3600) * 1000,
    batterySnapshotMs: clamp(num(cfg.battery_snapshot_seconds, 600), 300, 7200) * 1000,
    armSwitches: bool(cfg.arm_switches, true),
  };
}

// ── State mapping ────────────────────────────────────────────────────────────
//
// Blink reports a battery camera three ways: a 1–5 charge level in
// signals.battery, a cell voltage in hundredths of a volt, and its own
// "ok"/"low" flag. Neither scale is documented by Blink, so the percentage is
// an approximation; the vendor's own flag still decides the low-battery warning.

function batteryFlag(camera) {
  const flag = String((camera && (camera.battery ?? camera.battery_state)) || "").toLowerCase();
  return flag === "ok" || flag === "low" ? flag : "";
}

function batteryLevel(camera) {
  const level = numOrNull(camera && camera.signals ? camera.signals.battery : null);
  return level !== null && level >= 0 && level <= 5 ? level : null;
}

function batteryPercent(camera) {
  const level = batteryLevel(camera);
  if (level !== null) return clamp(Math.round((level / 5) * 100), 0, 100);
  const voltage = numOrNull(camera && camera.battery_voltage);
  if (voltage !== null && voltage > 0) return clamp(Math.round(((voltage / 100 - 1.2) / 0.4) * 100), 0, 100);
  return null;
}

// The Mini (Blink's "owl") runs off mains, so it only counts as battery powered
// when the account actually reports a voltage for it.
function isBatteryCamera(camera, source) {
  if (numOrNull(camera && camera.battery_voltage) !== null) return true;
  if (source === "owl") return false;
  if (batteryLevel(camera) !== null) return true;
  return batteryFlag(camera) !== "";
}

function cameraOnline(camera) {
  const status = String((camera && camera.status) || "").toLowerCase();
  if (!status) return true;
  return status === "online" || status === "done";
}

function capabilitiesFor(camera, source) {
  const caps = ["video", "motion"];
  if (isBatteryCamera(camera, source)) caps.push("battery", "battery_low");
  caps.push("online");
  return caps;
}

// What each poll publishes for a camera: everything except `motion`, which
// only a new clip raises (and the hold timer lowers again).
function pollStateFor(camera, source) {
  const state = { online: cameraOnline(camera) };
  if (isBatteryCamera(camera, source)) {
    const percent = batteryPercent(camera);
    if (percent !== null) state.battery = percent;
    state.battery_low = batteryFlag(camera) === "low" || (percent !== null && percent < BATTERY_LOW_PERCENT);
  }
  return state;
}

// One flat list of cameras from a homescreen: Blink keeps battery cameras,
// Minis (owls) and doorbells in separate arrays.
function collectCameras(home) {
  const source = home && typeof home === "object" ? home : {};
  const list = [];
  const push = (kind, items) => {
    for (const camera of Array.isArray(items) ? items : []) {
      if (!camera || camera.id === undefined || camera.id === null || camera.id === "") continue;
      list.push({ id: `blink-${camera.id}`, camera, source: kind });
    }
  };
  push("camera", source.cameras);
  push("doorbell", source.doorbells);
  push("owl", source.owls);

  const seen = new Set();
  return list.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}

// ── Registration and polling ─────────────────────────────────────────────────

function syncDevices(state, home, cameras) {
  const api = state.api;
  const seen = new Set();

  for (const entry of cameras) {
    const camera = entry.camera;
    const battery = isBatteryCamera(camera, entry.source);
    seen.add(entry.id);
    const known = state.devices.get(entry.id);
    if (!known) {
      api.registerDevice({
        id: entry.id,
        name: camera.name || `Blink camera ${camera.id}`,
        type: "camera",
        capabilities: capabilitiesFor(camera, entry.source),
        state: { motion: false, ...pollStateFor(camera, entry.source) },
        metadata: { icon: "camera" },
      });
      state.devices.set(entry.id, {
        kind: "camera",
        cameraId: camera.id,
        networkId: camera.network_id,
        source: entry.source,
        battery,
      });
      state.meta.set(entry.id, { thumbPath: "", snapshotAt: 0 });
      note("info", `Registered camera: ${camera.name || camera.id}`);
    } else {
      known.networkId = camera.network_id;
      known.battery = battery;
    }
    api.updateDeviceState(entry.id, pollStateFor(camera, entry.source));
  }

  if (state.config.armSwitches) {
    for (const network of Array.isArray(home.networks) ? home.networks : []) {
      if (!network || network.id === undefined || network.id === null || network.id === "") continue;
      const id = `blink-${network.id}-arm`;
      const armed = Boolean(network.armed);
      seen.add(id);
      if (!state.devices.has(id)) {
        api.registerDevice({
          id,
          name: `${network.name || "Blink"} arm`,
          type: "switch",
          capabilities: ["on"],
          state: { on: armed },
        });
        state.devices.set(id, { kind: "arm", networkId: network.id });
        state.meta.set(id, {});
        note("info", `Registered arm switch: ${network.name || network.id}`);
      } else {
        api.updateDeviceState(id, { on: armed });
      }
    }
  }

  // Prune the device map and its companion map in the same loop: a meta entry
  // that outlives its device silently becomes "current state" when the id
  // comes back.
  for (const id of [...state.devices.keys()]) {
    if (seen.has(id)) continue;
    state.devices.delete(id);
    state.meta.delete(id);
    const timer = state.motionTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      state.motionTimers.delete(id);
    }
    note("info", `Removed: ${id}`);
  }
}

// One throttled image per camera. The picture is the thumbnail the homescreen
// already points at — no `thumbnail` command is sent, because that wakes a
// battery camera to take a new one.
async function pushSnapshots(state, cameras, options = {}) {
  if (!state.config.snapshots && !options.force) return;
  const now = clock();

  for (const entry of cameras) {
    if (options.deviceId && options.deviceId !== entry.id) continue;
    const device = state.devices.get(entry.id);
    if (!device || device.kind !== "camera") continue;

    const path = thumbnailPath(entry.camera, state.client.accountId);
    if (!path) continue;

    const meta = state.meta.get(entry.id) || {};
    const interval = device.battery ? state.config.batterySnapshotMs : state.config.snapshotMs;
    const changed = path !== meta.thumbPath;
    const sinceLast = now - (meta.snapshotAt || 0);
    if (!options.force) {
      if (!changed && sinceLast < interval) continue;
      if (changed && sinceLast < MIN_SNAPSHOT_GAP_MS) continue;
    }

    let buffer;
    try {
      buffer = await state.client.downloadImage(path);
    } catch (err) {
      note("debug", `No snapshot for ${entry.id}: ${err.message}`);
      continue;
    }
    if (!buffer || !buffer.length) continue;
    if (buffer.length > MAX_FRAME_BYTES) {
      note("warn", `Snapshot for ${entry.id} is ${buffer.length} bytes — over the 512 KB limit, skipped`);
      continue;
    }

    state.api.updateDeviceImage(entry.id, "snapshot_latest", buffer, "image/jpeg");
    state.meta.set(entry.id, { ...meta, thumbPath: path, snapshotAt: now });
  }
}

function pulseMotion(state, id) {
  if (!state.devices.has(id)) return;
  const timer = state.motionTimers.get(id);
  if (timer) clearTimeout(timer);
  state.api.updateDeviceState(id, { motion: true });
  note("debug", `Motion: ${id}`);
  const hold = setTimeout(() => {
    state.motionTimers.delete(id);
    if (state.stopped) return;
    state.api.updateDeviceState(id, { motion: false });
  }, motionHoldMs);
  hold.unref();
  state.motionTimers.set(id, hold);
}

// Blink has no "is there motion right now" flag — a clip appearing in the
// account's media list is the motion event. The highest clip id seen is kept as
// a watermark, so a restart does not replay yesterday's clips as fresh motion.
async function pollMotion(state) {
  const now = clock();
  const since = new Date(now - MEDIA_WINDOW_MS)
    .toISOString()
    .replace(/\.\d{3}Z$/, "+0000");
  const media = await state.client.getMedia(since);

  let highest = null;
  for (const item of media) {
    const id = numOrNull(item && item.id);
    if (id === null) continue;
    if (highest === null || id > highest) highest = id;
  }

  if (state.mediaWatermark === null || state.mediaWatermark === undefined) {
    state.mediaWatermark = highest; // first poll: silence the backlog
    return;
  }
  if (highest === null || highest <= state.mediaWatermark) return;

  const raised = new Set();
  for (const item of media) {
    const id = numOrNull(item && item.id);
    const deviceId = numOrNull(item && item.device_id);
    if (id === null || deviceId === null || id <= state.mediaWatermark) continue;
    const key = `blink-${deviceId}`;
    if (raised.has(key)) continue;
    raised.add(key);
    pulseMotion(state, key);
  }
  state.mediaWatermark = highest;
}

async function refresh(state) {
  if (!state || state.inflight || state.stopped) return;
  state.inflight = true;
  try {
    const home = await state.client.getHomescreen();
    const cameras = collectCameras(home);
    syncDevices(state, home, cameras);
    await pushSnapshots(state, cameras);
    await pollMotion(state);
    state.backoff = state.config.pollMs;
  } catch (err) {
    if (err && err.authExpired) {
      // A dead sign-in is not something to retry: polling stops, and the app
      // asks the user to sign in again.
      state.stopped = true;
      note("error", `Blink sign-in is no longer valid: ${err.message}`);
      state.api.reportWarning(
        "blink_signin_expired",
        "Blink ended this sign-in. Sign in again with Blink in the plugin settings."
      );
    } else {
      note("warn", `Blink poll failed: ${err.message}`);
      for (const [id, device] of state.devices) {
        if (device.kind === "camera") state.api.updateDeviceState(id, { online: false });
      }
      state.backoff = Math.min(Math.max(state.backoff, state.config.pollMs) * 2, MAX_POLL_MS);
    }
  } finally {
    state.inflight = false;
    if (state.stopped) {
      // A poll that stopped the loop must not leave its old timer armed.
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
    } else {
      schedule(state, state.backoff);
    }
  }
}

function schedule(state, delayMs) {
  if (!state || state.stopped) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    refresh(state).catch(() => {});
  }, delayMs);
  state.timer.unref(); // a pending poll must not keep the process alive
}

// ── Commands ─────────────────────────────────────────────────────────────────

function handleCommand(state, deviceId, key, value) {
  if (!state) return;
  const device = state.devices.get(deviceId);
  if (!device) return;

  if (device.kind === "arm" && key === "on") {
    const wanted = Boolean(value);
    (async () => {
      try {
        if (wanted) await state.client.armNetwork(device.networkId);
        else await state.client.disarmNetwork(device.networkId);
        state.api.updateDeviceState(deviceId, { on: wanted });
      } catch (err) {
        note("error", `Could not ${wanted ? "arm" : "disarm"} ${deviceId}: ${err.message}`);
      }
    })();
    return;
  }

  if (device.kind !== "camera") return;

  // The app asks for live video on the webrtc channel (`relay_start`, and
  // `p2p_start` from the camera sheet). Blink's stream is its own and cannot be
  // relayed, so the app gets an honest reason instead of a 20 s spinner.
  // `relay_stop` and `stream_idle` need no teardown — nothing was started.
  if (key === "webrtc" && value && typeof value === "object") {
    if (value.action === "relay_start" || value.action === "start") {
      state.api.sendWebrtcSignaling(deviceId, { event: "error", message: LIVE_VIEW_UNAVAILABLE });
    }
    return;
  }
  if (key === "p2p_start") {
    state.api.sendWebrtcSignaling(deviceId, { event: "error", message: LIVE_VIEW_UNAVAILABLE });
  }
}

// ── Actions ──────────────────────────────────────────────────────────────────
//
// The app's sign-in sheet drives these: `blink.login` with the email and
// password, then `blink.loginCode` with the code Blink emails when the sign-in
// is from a client Blink has not seen before.

function getClient() {
  if (!sharedClient) {
    sharedClient = clientFactory({ log: (level, msg) => (log ? log(level, msg) : undefined), now: () => clock() });
  }
  return sharedClient;
}

function scheduleResync() {
  const state = active;
  if (!state || !state.api) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    const api = state.api;
    const config = state.rawConfig;
    stop();
    start(config, api).catch((err) => {
      // `stop()` cleared the logger; a restart failure still has to be said.
      api.log("error", `[Blink] Restart after sign-in failed: ${err.message}`);
    });
  }, 500);
  restartTimer.unref();
}

async function loginAction(params) {
  const email = String((params && params.email) || "").trim();
  const password = String((params && params.password) || "");
  if (!email || !password) {
    return { ok: false, message: "Enter your Blink email and password, then tap Sign in." };
  }
  try {
    const result = await getClient().signIn(email, password);
    if (result && result.needsCode) {
      return { ok: false, needsCode: true, message: result.message };
    }
    scheduleResync();
    return { ok: true, message: "Signed in — Blink cameras are connecting." };
  } catch (err) {
    return { ok: false, message: `Blink sign-in failed: ${err.message || err}` };
  }
}

async function loginCodeAction(params) {
  const code = String((params && params.code) || "").trim();
  const client = getClient();
  if (typeof client.hasPendingSignIn === "function" && !client.hasPendingSignIn()) {
    return { ok: false, message: "Sign in with your Blink email and password first." };
  }
  if (!code) return { ok: false, message: "Enter the verification code Blink emailed you." };
  try {
    const result = await client.submitCode(code);
    if (result && result.needsCode) {
      return { ok: false, needsCode: true, message: result.message };
    }
    scheduleResync();
    return { ok: true, message: "Signed in — Blink cameras are connecting." };
  } catch (err) {
    if (err && err.invalidCode) {
      return {
        ok: false,
        needsCode: true,
        message: "Blink did not accept that code — check the latest email and try again.",
      };
    }
    return { ok: false, message: `Blink sign-in failed: ${err.message || err}` };
  }
}

function statusAction() {
  const count = active ? active.devices.size : 0;
  if (count > 0 && getClient().hasSession()) return { state: "linked", deviceCount: count };
  return { state: "waiting" };
}

async function refreshAction(params) {
  const state = active;
  if (!state || !state.client || !state.client.hasSession()) {
    return { ok: false, message: "Not signed in to Blink — sign in first." };
  }
  const deviceId = String((params && params.deviceId) || "");
  if (!deviceId) return { ok: false, message: "No device to refresh." };
  try {
    const home = await state.client.getHomescreen();
    const cameras = collectCameras(home);
    syncDevices(state, home, cameras);
    await pushSnapshots(state, cameras, { deviceId, force: true });
    if (!state.devices.has(deviceId)) return { ok: false, message: `${deviceId} is no longer in this Blink account.` };
    return { ok: true, message: "Refreshed from Blink." };
  } catch (err) {
    return { ok: false, message: err.message || "Could not read this device from Blink." };
  }
}

async function testConfig() {
  const client = getClient();
  if (!client.hasSession()) {
    return { ok: false, message: "Sign in with Blink above first." };
  }
  try {
    const home = await client.getHomescreen();
    const cameras = collectCameras(home);
    const networks = Array.isArray(home.networks) ? home.networks : [];
    return {
      ok: true,
      message: `Signed in — ${cameras.length} camera${cameras.length === 1 ? "" : "s"} in ${networks.length} home${
        networks.length === 1 ? "" : "s"
      }.`,
    };
  } catch (err) {
    return { ok: false, message: err.message || "Could not read your Blink account." };
  }
}

function wireActions(api) {
  return api.onAction(async (action, params = {}) => {
    if (action === "blink.login") return loginAction(params);
    if (action === "blink.loginCode") return loginCodeAction(params);
    if (action === "blink.status") return statusAction();
    if (action === "blink.refresh") return refreshAction(params);
    if (action === "testConfig") return testConfig();
    throw new Error(`unknown action: ${action}`);
  });
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

async function start(config, api) {
  stop(); // a re-start never leaves a previous timer or handler behind

  log = (level, msg) => api.log(level, `[Blink] ${msg}`);

  // Registered before the session check: a plugin that is not signed in yet
  // must still answer "Sign in" and "Test connection", not time out.
  disposeAction = wireActions(api);

  const cfg = readConfig(config);
  active = {
    api,
    rawConfig: config,
    config: cfg,
    client: getClient(),
    devices: new Map(),
    meta: new Map(),
    motionTimers: new Map(),
    mediaWatermark: null,
    timer: null,
    backoff: cfg.pollMs,
    inflight: false,
    stopped: true,
  };

  disposeCommand = api.onCommand((deviceId, key, value) => {
    handleCommand(active, deviceId, key, value);
  });

  if (!active.client.hasSession()) {
    note("error", "Not signed in — use Sign in with Blink in the plugin settings.");
    return;
  }

  active.stopped = false;
  await refresh(active);
}

function setConfig(config) {
  const api = active && active.api;
  if (!api) return undefined;
  stop();
  return start(config, api);
}

function stop() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  const state = active;
  active = null;
  if (state) {
    state.stopped = true; // a late poll can no longer re-arm a timer
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    for (const timer of state.motionTimers.values()) clearTimeout(timer);
    state.motionTimers.clear();
    state.devices.clear();
    state.meta.clear();
  }
  if (disposeCommand) {
    disposeCommand();
    disposeCommand = null;
  }
  if (disposeAction) {
    disposeAction();
    disposeAction = null;
  }
  // The sign-in handshake's cookies and any half-finished code prompt are
  // dropped; the session itself stays on disk, so a restart or a config save
  // does not sign the user out.
  if (state && sharedClient && typeof sharedClient.reset === "function") sharedClient.reset();
  log = null;
}

// Test seams, prefixed as the plugin guide allows. Never used by the hub.
function __setClient(fake) {
  sharedClient = null;
  clientFactory = fake ? () => fake : (options) => new BlinkClient(options);
}

function __pollOnce() {
  return active ? refresh(active) : Promise.resolve();
}

function __setNow(fn) {
  clock = typeof fn === "function" ? fn : () => Date.now();
}

function __setMotionHold(ms) {
  motionHoldMs = Number.isFinite(ms) && ms >= 0 ? ms : MOTION_HOLD_MS;
}

function __status() {
  if (!active) return null;
  return {
    devices: active.devices.size,
    timerActive: Boolean(active.timer),
    stopped: active.stopped,
    watermark: active.mediaWatermark,
    backoff: active.backoff,
    motionTimers: active.motionTimers.size,
  };
}

module.exports = {
  start,
  setConfig,
  stop,
  __setClient,
  __pollOnce,
  __setNow,
  __setMotionHold,
  __status,
};
