"use strict";

// Shared fakes and fixtures for the doimus-blink tests: a mocked hub API and a
// fake Blink client, so nothing here touches the network.

function makeFakeApi() {
  const api = {
    config: {},
    registered: [],
    updates: [],
    logs: [],
    images: [],
    frames: [],
    signalling: [],
    warnings: [],
    commands: [],
    dispose: { command: 0, action: 0 },
    commandHandler: null,
    actionHandler: null,
    log(level, msg) {
      api.logs.push({ level, msg });
    },
    registerDevice(device) {
      api.registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      api.updates.push({ deviceId, state });
    },
    updateDeviceImage(deviceId, key, image, mime) {
      api.images.push({ deviceId, key, image, mime });
    },
    sendMjpegFrame(deviceId, cameraId, frame) {
      api.frames.push({ deviceId, cameraId, frame });
    },
    sendWebrtcSignaling(deviceId, data) {
      api.signalling.push({ deviceId, data });
    },
    reportWarning(code, message) {
      api.warnings.push({ code, message });
    },
    onCommand(handler) {
      api.commandHandler = handler;
      return () => {
        api.dispose.command++;
        api.commandHandler = null;
      };
    },
    onAction(handler) {
      api.actionHandler = handler;
      return () => {
        api.dispose.action++;
        api.actionHandler = null;
      };
    },
    onDeviceSnapshot(handler) {
      api.snapshotHandler = handler;
      return () => {
        api.snapshotHandler = null;
      };
    },
    onDeviceEvent(handler) {
      api.deviceEventHandler = handler;
      return () => {
        api.deviceEventHandler = null;
      };
    },
    subscribeDeviceEvents() {
      api.subscribed = true;
    },
    setDeviceValue(deviceId, key, value) {
      api.commands.push({ deviceId, key, value });
    },
    getConfig() {
      return api.config;
    },
    getOAuthToken() {
      return null;
    },
  };
  return api;
}

// The state a device would show in the app: what it was registered with, with
// every update the plugin pushed applied on top.
function deviceState(api, deviceId) {
  const device = api.registered.find((d) => d.id === deviceId);
  const state = device ? { ...device.state } : {};
  for (const update of api.updates) {
    if (update.deviceId === deviceId) Object.assign(state, update.state);
  }
  return state;
}

function registered(api, deviceId) {
  return api.registered.find((d) => d.id === deviceId) || null;
}

function logsAt(api, level) {
  return api.logs.filter((entry) => entry.level === level).map((entry) => entry.msg);
}

const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

function camera(overrides = {}) {
  return {
    id: 4000001,
    network_id: 2000001,
    name: "Front Door",
    serial: "B0000001",
    fw_version: "2.151",
    type: "white",
    enabled: true,
    thumbnail: "/media/production/account/1000001/network/2000001/camera/4000001/clip_abc",
    status: "done",
    battery: "ok",
    signals: { lfr: 5, wifi: 5, temp: 78, battery: 4 },
    ...overrides,
  };
}

// Two homes, one battery camera, one Mini (owl) and one doorbell.
function home(overrides = {}) {
  return {
    networks: [
      { id: 2000001, name: "Flat", armed: false },
      { id: 2000002, name: "Office", armed: true },
    ],
    sync_modules: [],
    cameras: [camera()],
    owls: [
      camera({
        id: 4000002,
        name: "Mini",
        type: "mini",
        thumbnail: "1700000000",
        status: "online",
        battery: undefined,
        signals: { lfr: 4, wifi: 4, temp: 70 },
      }),
    ],
    doorbells: [
      camera({
        id: 4000003,
        network_id: 2000002,
        name: "Porch",
        thumbnail: "/media/production/account/1000001/network/2000002/camera/4000003/clip_xyz",
        status: "offline",
        battery: "low",
        signals: undefined,
        battery_voltage: 135,
      }),
    ],
    sirens: [],
    chimes: [],
    ...overrides,
  };
}

// A stand-in for blink.js's BlinkClient: the same surface the plugin calls, with
// call recording and failure injection.
function makeFakeClient(options = {}) {
  const client = {
    accountId: options.accountId === undefined ? 1000001 : options.accountId,
    session: options.session !== false,
    pending: options.pending === true,
    home: options.home || home(),
    media: options.media || [],
    images: options.images || {},
    calls: [],
    homescreenCalls: 0,
    downloads: [],
    armCalls: [],
    disarmCalls: [],
    mediaSince: [],
    resets: 0,
    fail: options.fail || null, // an Error every API call throws
    mediaFail: options.mediaFail || null,
    signInResult: options.signInResult || { needsCode: false },
    submitCodeResult: options.submitCodeResult || { needsCode: false },
    submitCodeError: options.submitCodeError || null,
    signInError: options.signInError || null,
    signInCalls: [],
    codeCalls: [],

    hasSession() {
      return client.session;
    },
    hasPendingSignIn() {
      return client.pending;
    },
    reset() {
      client.resets++;
    },
    async signIn(email, password) {
      client.signInCalls.push({ email, password });
      if (client.signInError) throw client.signInError;
      if (client.signInResult.needsCode) client.pending = true;
      else client.session = true;
      return client.signInResult;
    },
    async submitCode(code) {
      client.codeCalls.push(code);
      if (client.submitCodeError) throw client.submitCodeError;
      client.pending = false;
      client.session = true;
      return client.submitCodeResult;
    },
    async getHomescreen() {
      client.calls.push("getHomescreen");
      client.homescreenCalls++;
      if (client.fail) throw client.fail;
      return client.home;
    },
    async getMedia(since) {
      client.calls.push("getMedia");
      client.mediaSince.push(since);
      if (client.mediaFail) throw client.mediaFail;
      return client.media;
    },
    async downloadImage(path) {
      client.calls.push(`downloadImage:${path}`);
      client.downloads.push(path);
      if (client.fail) throw client.fail;
      if (Object.prototype.hasOwnProperty.call(client.images, path)) return client.images[path];
      return SAMPLE_JPEG;
    },
    async armNetwork(networkId) {
      client.calls.push("armNetwork");
      client.armCalls.push(networkId);
    },
    async disarmNetwork(networkId) {
      client.calls.push("disarmNetwork");
      client.disarmCalls.push(networkId);
    },
  };
  return client;
}

module.exports = {
  makeFakeApi,
  makeFakeClient,
  deviceState,
  registered,
  logsAt,
  camera,
  home,
  SAMPLE_JPEG,
};
