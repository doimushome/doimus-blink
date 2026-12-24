"use strict";

const assert = require("node:assert");
const test = require("node:test");

const plugin = require("../index");
const {
  makeFakeApi,
  makeFakeClient,
  deviceState,
  registered,
  logsAt,
  camera,
  home,
  SAMPLE_JPEG,
} = require("./helpers");

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function boot(options = {}) {
  const api = makeFakeApi();
  const client = makeFakeClient(options.client || {});
  plugin.__setClient(client);
  await plugin.start(options.config || {}, api);
  return { api, client };
}

function cleanup() {
  plugin.stop();
  plugin.__setNow();
  plugin.__setMotionHold();
}

test.afterEach(cleanup);

test("registers a camera for every camera, Mini and doorbell on the account", async () => {
  const { api } = await boot();

  const ids = api.registered.map((device) => device.id).sort();
  assert.deepStrictEqual(ids, [
    "blink-2000001-arm",
    "blink-2000002-arm",
    "blink-4000001",
    "blink-4000002",
    "blink-4000003",
  ]);
  const front = registered(api, "blink-4000001");
  assert.strictEqual(front.type, "camera");
  assert.strictEqual(front.name, "Front Door");
  assert.strictEqual(registered(api, "blink-4000002").name, "Mini");
  assert.strictEqual(registered(api, "blink-4000003").name, "Porch");
});

test("declares camera capabilities by what the hardware reports", async () => {
  const { api } = await boot();

  assert.deepStrictEqual(registered(api, "blink-4000001").capabilities, [
    "video",
    "motion",
    "battery",
    "battery_low",
    "online",
  ]);
  // The Mini is mains powered: no battery keys.
  assert.deepStrictEqual(registered(api, "blink-4000002").capabilities, ["video", "motion", "online"]);
  // The doorbell reports a voltage, so it is battery powered.
  assert.deepStrictEqual(registered(api, "blink-4000003").capabilities, [
    "video",
    "motion",
    "battery",
    "battery_low",
    "online",
  ]);
});

test("registers one arm switch per home, mapped to whether it is armed", async () => {
  const { api } = await boot();

  const flat = registered(api, "blink-2000001-arm");
  assert.strictEqual(flat.type, "switch");
  assert.deepStrictEqual(flat.capabilities, ["on"]);
  assert.strictEqual(flat.state.on, false);
  assert.strictEqual(registered(api, "blink-2000002-arm").state.on, true);
  assert.strictEqual(registered(api, "blink-2000002-arm").name, "Office arm");
});

test("leaves the arm switches out when the config turns them off", async () => {
  const { api } = await boot({ config: { arm_switches: false } });

  assert.strictEqual(registered(api, "blink-2000001-arm"), null);
  assert.strictEqual(api.registered.length, 3);
});

test("maps battery, low battery and online from the homescreen", async () => {
  const { api } = await boot();

  const front = deviceState(api, "blink-4000001");
  assert.strictEqual(front.battery, 80); // signals.battery 4 of 5
  assert.strictEqual(front.battery_low, false);
  assert.strictEqual(front.online, true);

  const mini = deviceState(api, "blink-4000002");
  assert.strictEqual(mini.battery, undefined);
  assert.strictEqual(mini.online, true); // status "online"

  const porch = deviceState(api, "blink-4000003");
  assert.strictEqual(porch.battery, 38); // 1.35 V cell
  assert.strictEqual(porch.battery_low, true); // Blink's own "low" flag
  assert.strictEqual(porch.online, false); // status "offline"
});

test("a battery level below 20% raises battery_low even when Blink still says ok", async () => {
  const client = {
    home: home({
      cameras: [camera({ battery: "ok", signals: undefined, battery_voltage: 121 })],
      owls: [],
      doorbells: [],
    }),
  };
  const { api } = await boot({ client });

  const state = deviceState(api, "blink-4000001");
  assert.strictEqual(state.battery, 3); // 1.21 V cell
  assert.strictEqual(state.battery_low, true);
});

test("raises motion for a new clip and lowers it again after the hold", async () => {
  plugin.__setMotionHold(5);
  const { api, client } = await boot({ client: { media: [{ id: 10, device_id: 4000001, source: "pir" }] } });

  // The first poll records the clip list as the backlog: nothing is motion yet.
  assert.strictEqual(plugin.__status().watermark, 10);
  assert.deepStrictEqual(
    api.updates.filter((u) => u.state.motion === true),
    []
  );

  client.media = [
    { id: 10, device_id: 4000001, source: "pir" },
    { id: 11, device_id: 4000001, source: "pir" },
  ];
  await plugin.__pollOnce();
  assert.strictEqual(plugin.__status().watermark, 11);
  assert.strictEqual(deviceState(api, "blink-4000001").motion, true);

  await wait(30);
  assert.strictEqual(deviceState(api, "blink-4000001").motion, false);
});

test("ignores clips belonging to a camera that is not on the account", async () => {
  const { api, client } = await boot({ client: { media: [{ id: 5, device_id: 4000001 }] } });

  client.media = [
    { id: 5, device_id: 4000001 },
    { id: 6, device_id: 9999999 },
  ];
  await plugin.__pollOnce();

  assert.deepStrictEqual(
    api.updates.filter((update) => update.state.motion === true),
    []
  );
  assert.strictEqual(plugin.__status().watermark, 6);
});

test("pushes a snapshot once per camera and throttles the battery cameras", async () => {
  let now = 1_000_000;
  plugin.__setNow(() => now);
  const { api } = await boot();

  const images = () => api.images.filter((image) => image.key === "snapshot_latest");
  assert.strictEqual(images().length, 3);
  assert.ok(images().every((image) => image.mime === "image/jpeg" && Buffer.isBuffer(image.image)));
  assert.ok(images().some((image) => image.image.equals(SAMPLE_JPEG)));

  // A minute later nothing is due: the battery cameras wait 10 minutes and the
  // mains Mini 5.
  now += 60_000;
  await plugin.__pollOnce();
  assert.strictEqual(images().length, 3);

  // After five minutes the mains camera refreshes; the battery ones still wait.
  now += 240_000;
  await plugin.__pollOnce();
  assert.strictEqual(images().filter((image) => image.deviceId === "blink-4000002").length, 2);
  assert.strictEqual(images().filter((image) => image.deviceId === "blink-4000001").length, 1);
  assert.strictEqual(images().filter((image) => image.deviceId === "blink-4000003").length, 1);

  // Ten minutes after the first push, the battery cameras take theirs.
  now += 300_000;
  await plugin.__pollOnce();
  assert.strictEqual(images().filter((image) => image.deviceId === "blink-4000001").length, 2);
  assert.strictEqual(images().filter((image) => image.deviceId === "blink-4000003").length, 2);
});

test("sends a snapshot straight away for a new clip, but never faster than the floor", async () => {
  let now = 1_000_000;
  plugin.__setNow(() => now);
  const { api, client } = await boot();
  const shots = () => api.images.filter((image) => image.deviceId === "blink-4000001").length;
  assert.strictEqual(shots(), 1);

  client.home.cameras[0].thumbnail = "/media/production/account/1000001/network/2000001/camera/4000001/clip_new";
  now += 10_000; // under the 30 s floor
  await plugin.__pollOnce();
  assert.strictEqual(shots(), 1);

  now += 25_000; // 35 s since the last one
  await plugin.__pollOnce();
  assert.strictEqual(shots(), 2);
});

test("skips snapshots when the config disables them", async () => {
  const { api } = await boot({ config: { snapshots_enabled: false } });
  assert.strictEqual(api.images.length, 0);
});

test("skips a snapshot bigger than the hub's 512 KB frame limit", async () => {
  const client = {
    images: {
      "/media/production/account/1000001/network/2000001/camera/4000001/clip_abc.jpg": Buffer.alloc(600 * 1024, 1),
    },
  };
  const { api } = await boot({ client });

  assert.strictEqual(api.images.filter((image) => image.deviceId === "blink-4000001").length, 0);
  assert.ok(logsAt(api, "warn").some((msg) => msg.includes("512 KB")));
});

test("arms and disarms a home from its switch", async () => {
  const { api, client } = await boot();

  api.commandHandler("blink-2000001-arm", "on", true);
  await tick();
  assert.deepStrictEqual(client.armCalls, [2000001]);
  assert.strictEqual(deviceState(api, "blink-2000001-arm").on, true);

  api.commandHandler("blink-2000001-arm", "on", false);
  await tick();
  assert.deepStrictEqual(client.disarmCalls, [2000001]);
  assert.strictEqual(deviceState(api, "blink-2000001-arm").on, false);
});

test("answers a live-view request with an honest error instead of a stream", async () => {
  const { api } = await boot();

  api.commandHandler("blink-4000001", "webrtc", { action: "relay_start" });
  assert.strictEqual(api.signalling.length, 1);
  assert.strictEqual(api.signalling[0].deviceId, "blink-4000001");
  assert.strictEqual(api.signalling[0].data.event, "error");
  assert.match(api.signalling[0].data.message, /Live view is not available for Blink cameras/);
  assert.strictEqual(api.frames.length, 0);

  // Tearing a relay down that was never started is not an error.
  api.commandHandler("blink-4000001", "webrtc", { event: "relay_stop" });
  api.commandHandler("blink-4000001", "webrtc", { action: "warmup" });
  assert.strictEqual(api.signalling.length, 1);

  api.commandHandler("blink-4000001", "p2p_start", true);
  assert.strictEqual(api.signalling.length, 2);
});

test("the sign-in action asks for the emailed code, then completes with it", async () => {
  const api = makeFakeApi();
  const client = makeFakeClient({
    session: false,
    signInResult: { needsCode: true, message: "Blink emailed a verification code to you@example.com." },
  });
  plugin.__setClient(client);
  await plugin.start({}, api);

  const first = await api.actionHandler("blink.login", { email: "you@example.com", password: "secret" });
  assert.deepStrictEqual(first, {
    ok: false,
    needsCode: true,
    message: "Blink emailed a verification code to you@example.com.",
  });
  assert.deepStrictEqual(client.signInCalls, [{ email: "you@example.com", password: "secret" }]);

  const second = await api.actionHandler("blink.loginCode", { code: "123456" });
  assert.deepStrictEqual(second, { ok: true, message: "Signed in — Blink cameras are connecting." });
  assert.deepStrictEqual(client.codeCalls, ["123456"]);
});

test("the sign-in action reports a missing field and a Blink refusal without throwing", async () => {
  const api = makeFakeApi();
  const client = makeFakeClient({ session: false, signInError: new Error("Blink rejected the sign-in (HTTP 412).") });
  plugin.__setClient(client);
  await plugin.start({}, api);

  const empty = await api.actionHandler("blink.login", { email: "", password: "" });
  assert.strictEqual(empty.ok, false);
  assert.match(empty.message, /Enter your Blink email and password/);

  const refused = await api.actionHandler("blink.login", { email: "you@example.com", password: "nope" });
  assert.strictEqual(refused.ok, false);
  assert.match(refused.message, /Blink rejected the sign-in \(HTTP 412\)/);

  client.pending = true; // a code is expected once the password was accepted
  const noCode = await api.actionHandler("blink.loginCode", { code: "" });
  assert.strictEqual(noCode.ok, false);
  assert.match(noCode.message, /verification code/);
});

test("the code action refuses when no sign-in is waiting, and keeps the field on a wrong code", async () => {
  const api = makeFakeApi();
  const client = makeFakeClient({ session: false });
  plugin.__setClient(client);
  await plugin.start({}, api);

  const early = await api.actionHandler("blink.loginCode", { code: "123456" });
  assert.strictEqual(early.ok, false);
  assert.match(early.message, /first/);

  client.pending = true;
  const wrong = Object.assign(new Error("Blink did not accept that code."), { invalidCode: true });
  client.submitCodeError = wrong;
  const retry = await api.actionHandler("blink.loginCode", { code: "000000" });
  assert.strictEqual(retry.ok, false);
  assert.strictEqual(retry.needsCode, true);
  assert.match(retry.message, /did not accept that code/);
});

test("blink.status waits until the cameras exist, then reports linked", async () => {
  const api = makeFakeApi();
  const client = makeFakeClient({ session: false });
  plugin.__setClient(client);
  await plugin.start({}, api);
  assert.deepStrictEqual(await api.actionHandler("blink.status"), { state: "waiting" });

  plugin.stop();
  client.session = true;
  const signedInApi = makeFakeApi();
  await plugin.start({}, signedInApi);
  assert.deepStrictEqual(await signedInApi.actionHandler("blink.status"), { state: "linked", deviceCount: 5 });
});

test("testConfig reports the account's cameras and homes, and resolves a failure", async () => {
  const api = makeFakeApi();
  const client = makeFakeClient({ session: false });
  plugin.__setClient(client);
  await plugin.start({}, api);

  const signedOut = await api.actionHandler("testConfig");
  assert.strictEqual(signedOut.ok, false);
  assert.match(signedOut.message, /Sign in with Blink above first/);

  client.session = true;
  const ok = await api.actionHandler("testConfig");
  assert.deepStrictEqual(ok, { ok: true, message: "Signed in — 3 cameras in 2 homes." });

  client.fail = Object.assign(new Error("Blink GET /api/v4/accounts/1000001/homescreen failed (HTTP 500)"), {
    status: 500,
  });
  const failed = await api.actionHandler("testConfig");
  assert.strictEqual(failed.ok, false);
  assert.match(failed.message, /HTTP 500/);
});

test("marks every camera offline when a poll fails and backs off", async () => {
  const { api, client } = await boot();
  assert.strictEqual(plugin.__status().backoff, 30000);

  client.fail = new Error("Blink is unreachable");
  await plugin.__pollOnce();

  for (const id of ["blink-4000001", "blink-4000002", "blink-4000003"]) {
    assert.strictEqual(deviceState(api, id).online, false, `${id} should be offline`);
  }
  assert.strictEqual(plugin.__status().backoff, 60000);
  assert.ok(logsAt(api, "warn").some((msg) => msg.includes("Blink is unreachable")));
});

test("stops polling and warns the app when Blink ends the sign-in", async () => {
  const { api, client } = await boot();

  client.fail = Object.assign(new Error("Blink ended this sign-in."), { authExpired: true });
  await plugin.__pollOnce();

  assert.deepStrictEqual(
    api.warnings.map((warning) => warning.code),
    ["blink_signin_expired"]
  );
  assert.strictEqual(plugin.__status().stopped, true);
  assert.strictEqual(plugin.__status().timerActive, false);
});

test("prunes a camera that leaves the account, and ignores its commands", async () => {
  const { api, client } = await boot();
  assert.strictEqual(plugin.__status().devices, 5);

  client.home = home({ cameras: [], owls: [], doorbells: [] });
  await plugin.__pollOnce();

  assert.strictEqual(plugin.__status().devices, 2); // the two arm switches remain
  api.commandHandler("blink-4000001", "webrtc", { action: "relay_start" });
  assert.strictEqual(api.signalling.length, 0);
});

test("stops cleanly: handlers disposed, timers cleared, sign-in scratch dropped", async () => {
  const { api, client } = await boot();
  assert.ok(plugin.__status().timerActive);

  plugin.stop();
  assert.strictEqual(api.dispose.command, 1);
  assert.strictEqual(api.dispose.action, 1);
  assert.strictEqual(api.commandHandler, null);
  assert.strictEqual(api.actionHandler, null);
  assert.strictEqual(plugin.__status(), null);
  assert.strictEqual(client.resets, 1);

  assert.doesNotThrow(() => plugin.stop()); // idempotent
  assert.strictEqual(client.resets, 1);
});

test("setConfig rebuilds the plugin with the new config", async () => {
  const { api } = await boot();
  const before = api.registered.length;

  await plugin.setConfig({ poll_seconds: 60, arm_switches: false });

  assert.strictEqual(api.dispose.command, 1);
  assert.strictEqual(api.dispose.action, 1);
  assert.strictEqual(plugin.__status().devices, 3);
  assert.strictEqual(plugin.__status().backoff, 60000);
  assert.strictEqual(
    api.registered.slice(before).filter((device) => device.id.endsWith("-arm")).length,
    0
  );
});

test("blink.refresh re-reads one device and forces its snapshot", async () => {
  let now = 1_000_000;
  plugin.__setNow(() => now);
  const { api, client } = await boot();
  const before = api.images.filter((image) => image.deviceId === "blink-4000001").length;

  now += 1_000; // far too soon for the throttle
  const result = await api.actionHandler("blink.refresh", { deviceId: "blink-4000001" });
  assert.deepStrictEqual(result, { ok: true, message: "Refreshed from Blink." });
  assert.strictEqual(api.images.filter((image) => image.deviceId === "blink-4000001").length, before + 1);
  assert.ok(client.downloads.length >= 4);

  const gone = await api.actionHandler("blink.refresh", { deviceId: "blink-9999" });
  assert.strictEqual(gone.ok, false);
});

test("rejects an unknown action", async () => {
  const { api } = await boot();
  await assert.rejects(() => api.actionHandler("blink.nope"), /unknown action: blink\.nope/);
});

test("registers nothing and logs clearly when the plugin is not signed in", async () => {
  const api = makeFakeApi();
  plugin.__setClient(makeFakeClient({ session: false }));
  await plugin.start({}, api);

  assert.strictEqual(api.registered.length, 0);
  assert.ok(logsAt(api, "error").some((msg) => msg.includes("Not signed in")));
  assert.strictEqual(plugin.__status().timerActive, false);
});
