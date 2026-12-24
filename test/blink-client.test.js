"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { BlinkClient, thumbnailPath, __csrfFromHtml, __codeFromLocation } = require("../blink");

const SIGNIN_HTML = `<html><script id="oauth-args" type="application/json">{"csrf-token":"csrf-123"}</script></html>`;
const TOKENS = JSON.stringify({
  access_token: "AT-1",
  refresh_token: "RT-1",
  expires_in: 3600,
  token_type: "Bearer",
});
const FALLBACK_CODE = "immedia-blink://applinks.blink.com/signin/callback?code=AUTH-CODE&state=x";

// ── Transport fakes ──────────────────────────────────────────────────────────

function makeRequest(handlers) {
  const fn = async (options) => {
    fn.calls.push(options);
    for (const [match, reply] of handlers) {
      if (!match(options)) continue;
      const res = typeof reply === "function" ? reply(options) : reply;
      if (!res) throw new Error(`handler produced no reply for ${options.url}`);
      return res;
    }
    throw new Error(`unexpected request: ${options.method || "GET"} ${options.url}`);
  };
  fn.calls = [];
  return fn;
}

function makeFetch(payload, status = 200) {
  const fn = async (url, init) => {
    fn.calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (typeof payload === "function" ? payload() : payload),
    };
  };
  fn.calls = [];
  return fn;
}

function makeDownload(reply) {
  const fn = async (url, token) => {
    fn.calls.push({ url, token });
    return typeof reply === "function" ? reply(url, token) : reply;
  };
  fn.calls = [];
  return fn;
}

const withChallenge = (o) => o.url.startsWith("https://api.oauth.blink.com/oauth/v2/authorize?");
const bareAuthorize = (o) => o.url === "https://api.oauth.blink.com/oauth/v2/authorize";
const signinPost = (o) => o.method === "POST" && o.url.endsWith("/oauth/v2/signin");
const verifyPost = (o) => o.method === "POST" && o.url.endsWith("/oauth/v2/2fa/verify");
const tokenPost = (o) => o.method === "POST" && o.url.endsWith("/oauth/token");

function form(options) {
  return new URLSearchParams(options.body || "");
}

// ── Temp session files ───────────────────────────────────────────────────────

const dirs = [];
test.afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function tempSession(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-blink-test-"));
  dirs.push(dir);
  const file = path.join(dir, "doimus-blink-session.json");
  if (contents !== undefined) fs.writeFileSync(file, contents, { mode: 0o600 });
  return file;
}

function storedSession(overrides = {}) {
  return JSON.stringify({
    hardwareId: "11111111-2222-3333-4444-555555555555",
    accessToken: "AT-STORED",
    refreshToken: "RT-STORED",
    expiresAt: Date.now() + 3600_000,
    accountId: 1000001,
    tier: "prod",
    ...overrides,
  });
}

// ── Sign-in ──────────────────────────────────────────────────────────────────

test("signIn asks for the emailed code when Blink answers 412", async () => {
  const sessionFile = tempSession();
  const request = makeRequest([
    [withChallenge, { status: 200, headers: { "set-cookie": ["_sid=abc; Path=/"] }, text: SIGNIN_HTML }],
    [signinPost, { status: 412, headers: {}, text: "{}" }],
  ]);
  const client = new BlinkClient({ sessionFile, request, fetch: makeFetch({}), download: makeDownload(null) });

  const result = await client.signIn("you@example.com", "hunter2");

  assert.strictEqual(result.needsCode, true);
  assert.match(result.message, /Blink emailed a verification code to you@example\.com/);
  assert.strictEqual(client.hasSession(), false);
  assert.strictEqual(client.hasPendingSignIn(), true);
  assert.strictEqual(fs.existsSync(sessionFile), false);

  const signIn = request.calls.find(signinPost);
  const body = form(signIn);
  assert.strictEqual(body.get("username"), "you@example.com");
  assert.strictEqual(body.get("password"), "hunter2");
  assert.strictEqual(body.get("csrf-token"), "csrf-123");
  assert.strictEqual(signIn.headers.Origin, "https://api.oauth.blink.com");
  assert.strictEqual(signIn.headers.Referer, "https://api.oauth.blink.com/oauth/v2/signin");
  assert.match(signIn.headers.Cookie, /_sid=abc/);
  assert.strictEqual(signIn.followRedirects, false);

  const authorize = request.calls.find(withChallenge);
  assert.match(authorize.url, /client_id=ios/);
  assert.match(authorize.url, /code_challenge_method=S256/);
  assert.match(authorize.url, /response_type=code/);
});

test("a 202 sign-in answer is also a code request", async () => {
  const sessionFile = tempSession();
  const request = makeRequest([
    [withChallenge, { status: 200, headers: {}, text: SIGNIN_HTML }],
    [signinPost, { status: 202, headers: {}, text: '{"tsv_state":"totp"}' }],
  ]);
  const client = new BlinkClient({ sessionFile, request, fetch: makeFetch({}), download: makeDownload(null) });

  const result = await client.signIn("you@example.com", "hunter2");
  assert.strictEqual(result.needsCode, true);
  assert.strictEqual(client.hasPendingSignIn(), true);
});

test("a wrong code keeps the sign-in open and reports it", async () => {
  const sessionFile = tempSession();
  const request = makeRequest([
    [withChallenge, { status: 200, headers: {}, text: SIGNIN_HTML }],
    [signinPost, { status: 412, headers: {}, text: "{}" }],
    [verifyPost, { status: 412, headers: {}, text: "{}" }],
  ]);
  const client = new BlinkClient({ sessionFile, request, fetch: makeFetch({}), download: makeDownload(null) });

  await client.signIn("you@example.com", "hunter2");
  await assert.rejects(
    () => client.submitCode("000000"),
    (err) => err.invalidCode === true && /did not accept that code/.test(err.message)
  );
  assert.strictEqual(client.hasPendingSignIn(), true);
  assert.strictEqual(fs.existsSync(sessionFile), false);
});

test("submitCode trades the code for a session and stores it with mode 0600", async () => {
  const sessionFile = tempSession();
  const tierFetch = makeFetch({ tier: "euc1", account_id: 4321 });
  const request = makeRequest([
    [withChallenge, { status: 200, headers: { "set-cookie": ["_sid=abc"] }, text: SIGNIN_HTML }],
    [signinPost, { status: 412, headers: {}, text: "{}" }],
    [verifyPost, { status: 201, headers: {}, text: '{"status":"auth-completed"}' }],
    [bareAuthorize, { status: 302, headers: { location: FALLBACK_CODE }, text: "" }],
    [tokenPost, { status: 200, headers: {}, text: TOKENS }],
  ]);
  const client = new BlinkClient({ sessionFile, request, fetch: tierFetch, download: makeDownload(null) });

  await client.signIn("you@example.com", "hunter2");
  const result = await client.submitCode(" 654321 ");

  assert.deepStrictEqual(result, { needsCode: false });
  assert.strictEqual(client.hasPendingSignIn(), false);
  assert.strictEqual(client.hasSession(), true);
  assert.strictEqual(client.accountId, 4321);
  assert.strictEqual(client.apiBase, "https://rest-euc1.immedia-semi.com");

  const verify = request.calls.find(verifyPost);
  const verifyBody = form(verify);
  assert.strictEqual(verifyBody.get("2fa_code"), "654321");
  assert.strictEqual(verifyBody.get("csrf-token"), "csrf-123");
  assert.strictEqual(verifyBody.get("remember_me"), "false");

  const token = request.calls.find(tokenPost);
  const tokenBody = form(token);
  assert.strictEqual(tokenBody.get("code"), "AUTH-CODE");
  assert.strictEqual(tokenBody.get("grant_type"), "authorization_code");
  assert.strictEqual(tokenBody.get("client_id"), "ios");
  assert.strictEqual(tokenBody.get("redirect_uri"), "immedia-blink://applinks.blink.com/signin/callback");
  assert.ok(tokenBody.get("code_verifier").length >= 40);
  assert.match(token.headers["User-Agent"], /^Blink\//);

  // The account lookup went to rest-prod, whatever tier the account turns out
  // to be on.
  assert.strictEqual(tierFetch.calls[0].url, "https://rest-prod.immedia-semi.com/api/v1/users/tier_info");
  assert.strictEqual(tierFetch.calls[0].init.headers.Authorization, "Bearer AT-1");

  const onDisk = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
  assert.strictEqual(onDisk.accessToken, "AT-1");
  assert.strictEqual(onDisk.refreshToken, "RT-1");
  assert.strictEqual(onDisk.accountId, 4321);
  assert.strictEqual(onDisk.tier, "euc1");
  assert.ok(onDisk.expiresAt > Date.now());
  assert.match(onDisk.hardwareId, /^[0-9A-F-]{36}$/);
  assert.strictEqual(fs.statSync(sessionFile).mode & 0o777, 0o600);
});

test("signIn completes without a code when Blink accepts the password straight away", async () => {
  const sessionFile = tempSession();
  const request = makeRequest([
    [withChallenge, { status: 200, headers: {}, text: SIGNIN_HTML }],
    [signinPost, { status: 302, headers: { location: "/oauth/v2/authorize" }, text: "" }],
    [bareAuthorize, { status: 302, headers: { location: FALLBACK_CODE }, text: "" }],
    [tokenPost, { status: 200, headers: {}, text: TOKENS }],
  ]);
  const client = new BlinkClient({
    sessionFile,
    request,
    fetch: makeFetch({ tier: "prod", account_id: 1000001 }),
    download: makeDownload(null),
  });

  const result = await client.signIn("you@example.com", "hunter2");

  assert.deepStrictEqual(result, { needsCode: false });
  assert.strictEqual(client.hasPendingSignIn(), false);
  assert.strictEqual(client.hasSession(), true);
  assert.strictEqual(client.accountId, 1000001);
  assert.strictEqual(client.apiBase, "https://rest-prod.immedia-semi.com");
});

test("sign-in refuses an empty email or password without touching the network", async () => {
  const sessionFile = tempSession();
  const request = makeRequest([]);
  const client = new BlinkClient({ sessionFile, request, fetch: makeFetch({}), download: makeDownload(null) });

  await assert.rejects(() => client.signIn("", "hunter2"), /Enter your Blink email and password/);
  await assert.rejects(() => client.signIn("you@example.com", ""), /Enter your Blink email and password/);
  assert.strictEqual(request.calls.length, 0);
});

test("sign-in falls back to the signin page when the authorize page carries no token", async () => {
  const sessionFile = tempSession();
  const request = makeRequest([
    [withChallenge, { status: 200, headers: {}, text: "<html>no token here</html>" }],
    [
      (o) => (o.method || "GET") === "GET" && o.url === "https://api.oauth.blink.com/oauth/v2/signin",
      { status: 200, headers: {}, text: SIGNIN_HTML },
    ],
    [signinPost, { status: 412, headers: {}, text: "{}" }],
  ]);
  const client = new BlinkClient({ sessionFile, request, fetch: makeFetch({}), download: makeDownload(null) });

  const result = await client.signIn("you@example.com", "hunter2");
  assert.strictEqual(result.needsCode, true);
});

test("a sign-in page without a security token fails loudly", async () => {
  const sessionFile = tempSession();
  const request = makeRequest([
    [withChallenge, { status: 200, headers: {}, text: "<html>nope</html>" }],
    [(o) => o.url.endsWith("/oauth/v2/signin"), { status: 200, headers: {}, text: "<html>nope</html>" }],
  ]);
  const client = new BlinkClient({ sessionFile, request, fetch: makeFetch({}), download: makeDownload(null) });

  await assert.rejects(() => client.signIn("you@example.com", "hunter2"), /security token/);
});

// ── Session persistence and renewal ──────────────────────────────────────────

test("a stored session is picked up on the next start with its hardware id", async () => {
  const sessionFile = tempSession(storedSession());
  const request = makeRequest([]);
  const client = new BlinkClient({
    sessionFile,
    request,
    fetch: makeFetch({ tier: "euc1", account_id: 1000001 }),
    download: makeDownload(null),
  });

  assert.strictEqual(client.hasSession(), true);
  assert.strictEqual(client.accountId, 1000001);
  assert.strictEqual(client.apiBase, "https://rest-prod.immedia-semi.com");
  assert.strictEqual(client.hardwareId, "11111111-2222-3333-4444-555555555555");
  assert.strictEqual(request.calls.length, 0);
});

test("an unreadable session file starts signed out instead of throwing", async () => {
  const sessionFile = tempSession("{ not json");
  const client = new BlinkClient({ sessionFile, request: makeRequest([]), fetch: makeFetch({}), download: makeDownload(null) });
  assert.strictEqual(client.hasSession(), false);
  assert.match(client.hardwareId, /^[0-9A-F-]{36}$/);
});

test("an expired access token is renewed before the next call", async () => {
  const sessionFile = tempSession(storedSession({ expiresAt: Date.now() - 1000 }));
  const request = makeRequest([[tokenPost, { status: 200, headers: {}, text: TOKENS }]]);
  const fetch = makeFetch({ networks: [] });
  const client = new BlinkClient({ sessionFile, request, fetch, download: makeDownload(null) });

  const body = await client.api("GET", "/api/v4/accounts/1000001/homescreen");

  assert.deepStrictEqual(body, { networks: [] });
  const renewal = form(request.calls[0]);
  assert.strictEqual(renewal.get("grant_type"), "refresh_token");
  assert.strictEqual(renewal.get("refresh_token"), "RT-STORED");
  assert.strictEqual(renewal.get("client_id"), "ios");
  assert.strictEqual(fetch.calls[0].init.headers.Authorization, "Bearer AT-1");
  assert.strictEqual(JSON.parse(fs.readFileSync(sessionFile, "utf8")).refreshToken, "RT-1");
});

test("a 401 on an account call refreshes once and retries", async () => {
  const sessionFile = tempSession(storedSession());
  const request = makeRequest([[tokenPost, { status: 200, headers: {}, text: TOKENS }]]);
  let answer = { ok: false, status: 401, json: async () => null };
  const fetch = async (url, init) => {
    fetch.calls.push({ url, init });
    const res = answer;
    answer = { ok: true, status: 200, json: async () => ({ networks: [] }) };
    return res;
  };
  fetch.calls = [];
  const client = new BlinkClient({ sessionFile, request, fetch, download: makeDownload(null) });

  const body = await client.api("GET", "/api/v4/accounts/1000001/homescreen");

  assert.deepStrictEqual(body, { networks: [] });
  assert.strictEqual(fetch.calls.length, 2);
  assert.strictEqual(request.calls.length, 1);
  assert.strictEqual(fetch.calls[1].init.headers.Authorization, "Bearer AT-1");
});

test("a refresh Blink refuses ends the session on disk too", async () => {
  const sessionFile = tempSession(storedSession({ expiresAt: Date.now() - 1000 }));
  const request = makeRequest([[tokenPost, { status: 400, headers: {}, text: "{}" }]]);
  const client = new BlinkClient({
    sessionFile,
    request,
    fetch: makeFetch({}),
    download: makeDownload(null),
  });

  await assert.rejects(
    () => client.api("GET", "/api/v4/accounts/1000001/homescreen"),
    (err) => err.authExpired === true && /Blink ended this sign-in/.test(err.message)
  );
  assert.strictEqual(client.hasSession(), false);
  const onDisk = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
  assert.strictEqual(onDisk.accessToken, "");
  assert.strictEqual(onDisk.refreshToken, "");
});

test("a 429 pauses requests instead of hammering Blink again", async () => {
  const sessionFile = tempSession(storedSession());
  const fetch = makeFetch({ message: "too many requests" }, 429);
  const client = new BlinkClient({
    sessionFile,
    request: makeRequest([]),
    fetch,
    download: makeDownload(null),
  });

  await assert.rejects(
    () => client.api("GET", "/api/v4/accounts/1000001/homescreen"),
    (err) => err.rateLimited === true
  );
  assert.strictEqual(fetch.calls.length, 1);

  await assert.rejects(
    () => client.api("GET", "/api/v4/accounts/1000001/homescreen"),
    (err) => err.rateLimited === true
  );
  assert.strictEqual(fetch.calls.length, 1); // no second request went out
});

test("reset drops the sign-in scratch but keeps the stored session", async () => {
  const sessionFile = tempSession();
  const request = makeRequest([
    [withChallenge, { status: 200, headers: { "set-cookie": ["_sid=abc"] }, text: SIGNIN_HTML }],
    [signinPost, { status: 412, headers: {}, text: "{}" }],
  ]);
  const client = new BlinkClient({ sessionFile, request, fetch: makeFetch({}), download: makeDownload(null) });

  await client.signIn("you@example.com", "hunter2");
  assert.strictEqual(client.hasPendingSignIn(), true);

  client.reset();
  assert.strictEqual(client.hasPendingSignIn(), false);
  assert.strictEqual(client.jar.header("api.oauth.blink.com"), "");
});

// ── Account API calls ────────────────────────────────────────────────────────

test("getHomescreen falls back to the v3 endpoint when v4 is missing, and remembers", async () => {
  const sessionFile = tempSession(storedSession());
  const request = makeRequest([]);
  let v4 = { ok: false, status: 404, json: async () => null };
  const fetch = async (url, init) => {
    fetch.calls.push({ url, init });
    if (url.includes("/api/v4/")) return v4;
    return { ok: true, status: 200, json: async () => ({ cameras: [{ id: 1 }] }) };
  };
  fetch.calls = [];
  const client = new BlinkClient({ sessionFile, request, fetch, download: makeDownload(null) });

  const first = await client.getHomescreen();
  assert.deepStrictEqual(first, { cameras: [{ id: 1 }] });
  assert.ok(fetch.calls[0].url.endsWith("/api/v4/accounts/1000001/homescreen"));
  assert.ok(fetch.calls[1].url.endsWith("/api/v3/accounts/1000001/homescreen"));

  await client.getHomescreen();
  assert.strictEqual(fetch.calls.length, 3); // v3 is now the only one asked
  assert.ok(fetch.calls[2].url.endsWith("/api/v3/accounts/1000001/homescreen"));
  assert.strictEqual(v4.status, 404);
});

test("getMedia accepts the newer page over GET, the older one over POST, and a refusal as empty", async () => {
  const sessionFile = tempSession(storedSession());
  const request = makeRequest([]);

  const viaPost = async (url, init) => {
    viaPost.calls.push({ url, init });
    if (init.method === "GET") return { ok: false, status: 405, json: async () => null };
    return { ok: true, status: 200, json: async () => ({ media: [{ id: 7, device_id: 1 }] }) };
  };
  viaPost.calls = [];
  const client = new BlinkClient({ sessionFile, request, fetch: viaPost, download: makeDownload(null) });

  const media = await client.getMedia("2026-01-01T00:00:00+0000");
  assert.deepStrictEqual(media, [{ id: 7, device_id: 1 }]);
  assert.strictEqual(viaPost.calls.length, 2);
  assert.match(viaPost.calls[0].url, /start_time=2026-01-01T00%3A00%3A00%2B0000/);

  const refused = async () => ({ ok: false, status: 403, json: async () => null });
  const quiet = new BlinkClient({ sessionFile, request, fetch: refused, download: makeDownload(null) });
  assert.deepStrictEqual(await quiet.getMedia("2026-01-01T00:00:00+0000"), []);
});

test("downloadImage sends the bearer token only to the account host", async () => {
  const sessionFile = tempSession(storedSession());
  const download = makeDownload({ status: 200, buffer: Buffer.from([1, 2, 3]) });
  const client = new BlinkClient({
    sessionFile,
    request: makeRequest([]),
    fetch: makeFetch({}),
    download,
  });

  const buffer = await client.downloadImage("/media/production/account/1/clip_abc.jpg");
  assert.deepStrictEqual(buffer, Buffer.from([1, 2, 3]));
  assert.strictEqual(download.calls[0].url, "https://rest-prod.immedia-semi.com/media/production/account/1/clip_abc.jpg");
  assert.strictEqual(download.calls[0].token, "AT-STORED");

  await assert.rejects(
    () => client.downloadImage("https://evil.example.com/clip.jpg"),
    /not on the account host/
  );
  assert.strictEqual(download.calls.length, 1);

  await assert.rejects(() => client.downloadImage("//evil.example.com/clip.jpg"), /not on the account host/);
});

test("downloadImage renews a token Blink rejected and retries once", async () => {
  const sessionFile = tempSession(storedSession());
  const request = makeRequest([[tokenPost, { status: 200, headers: {}, text: TOKENS }]]);
  let call = 0;
  const download = makeDownload(() => {
    call++;
    return call === 1 ? { status: 401, buffer: Buffer.alloc(0) } : { status: 200, buffer: Buffer.from([9]) };
  });
  const client = new BlinkClient({ sessionFile, request, fetch: makeFetch({}), download });

  const buffer = await client.downloadImage("/media/clip_x.jpg");
  assert.deepStrictEqual(buffer, Buffer.from([9]));
  assert.strictEqual(request.calls.length, 1);
  assert.strictEqual(download.calls.length, 2);
});

test("arm and disarm go to the network's state endpoints", async () => {
  const sessionFile = tempSession(storedSession());
  const fetch = makeFetch({ id: 5, complete: false });
  const client = new BlinkClient({
    sessionFile,
    request: makeRequest([]),
    fetch,
    download: makeDownload(null),
  });

  await client.armNetwork(2000002);
  await client.disarmNetwork(2000002);

  assert.strictEqual(
    fetch.calls[0].url,
    "https://rest-prod.immedia-semi.com/api/v1/accounts/1000001/networks/2000002/state/arm"
  );
  assert.strictEqual(fetch.calls[0].init.method, "POST");
  assert.strictEqual(
    fetch.calls[1].url,
    "https://rest-prod.immedia-semi.com/api/v1/accounts/1000001/networks/2000002/state/disarm"
  );
  // No app-build or user-agent header: Blink answers those with a 426.
  assert.deepStrictEqual(Object.keys(fetch.calls[0].init.headers).sort(), [
    "Accept",
    "Authorization",
    "Content-Type",
  ]);
});

test("an account call with no session fails without a request", async () => {
  const sessionFile = tempSession();
  const fetch = makeFetch({});
  const client = new BlinkClient({
    sessionFile,
    request: makeRequest([]),
    fetch,
    download: makeDownload(null),
  });

  await assert.rejects(
    () => client.api("GET", "/api/v4/accounts/1/homescreen"),
    (err) => err.authExpired === true && /Not signed in/.test(err.message)
  );
  assert.strictEqual(fetch.calls.length, 0);
});

// ── Pure helpers ─────────────────────────────────────────────────────────────

test("thumbnailPath builds the media path from a timestamp and completes a clip path", () => {
  assert.strictEqual(
    thumbnailPath({ id: 4000002, network_id: 2000001, type: "mini", thumbnail: "1700000000" }, 1000001),
    "/api/v3/media/accounts/1000001/networks/2000001/mini/4000002/thumbnail/thumbnail.jpg?ts=1700000000&ext="
  );
  assert.strictEqual(
    thumbnailPath({ thumbnail: "/media/production/account/1/camera/2/clip_abc" }, 1000001),
    "/media/production/account/1/camera/2/clip_abc.jpg"
  );
  assert.strictEqual(
    thumbnailPath({ thumbnail: "/api/v3/media/x/thumbnail.jpg?ts=5&ext=" }, 1000001),
    "/api/v3/media/x/thumbnail.jpg?ts=5&ext="
  );
  assert.strictEqual(thumbnailPath({ thumbnail: "" }, 1000001), null);
  assert.strictEqual(thumbnailPath({ thumbnail: "https://elsewhere.example.com/x" }, 1000001), null);
  assert.strictEqual(thumbnailPath({ thumbnail: "1700000000" }, 0), null);
});

test("the CSRF token is read from the sign-in page's script, input or meta tag", () => {
  assert.strictEqual(__csrfFromHtml(SIGNIN_HTML), "csrf-123");
  assert.strictEqual(
    __csrfFromHtml('<input type="hidden" name="csrf-token" value="from-input" />'),
    "from-input"
  );
  assert.strictEqual(
    __csrfFromHtml('<meta name="csrf-token" content="from-meta" />'),
    "from-meta"
  );
  assert.strictEqual(__csrfFromHtml("<html></html>"), null);
});

test("the authorization code is read out of Blink's redirect", () => {
  assert.strictEqual(__codeFromLocation(FALLBACK_CODE), "AUTH-CODE");
  assert.strictEqual(__codeFromLocation("/callback?code=abc%2Fdef&state=1"), "abc/def");
  assert.strictEqual(__codeFromLocation(""), null);
});
