"use strict";

// Amazon Blink cloud client.
//
// Two jobs: sign in once (OAuth v2 + PKCE on api.oauth.blink.com, with the
// emailed code Blink asks for on a new sign-in), and then talk to the account
// API on rest-<tier>.immedia-semi.com with the bearer token that sign-in
// returned.
//
// The wire protocol was learned from the community documentation credited in
// NOTICE — this file is an independent implementation of it. The endpoints,
// form field names and status codes are transcription of those notes; nothing
// else is copied.
//
// Everything that leaves the process goes through one of three injectable
// functions (`request`, `fetch`, `download`) so the whole sign-in flow can be
// tested offline. The module keeps no state outside the class.

const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

const { httpFetch } = require("./http");

// ── Endpoints and the client identity Blink expects ──────────────────────────

const OAUTH_BASE = "https://api.oauth.blink.com";
const AUTHORIZE_PATH = "/oauth/v2/authorize";
const SIGNIN_PATH = "/oauth/v2/signin";
const VERIFY_PATH = "/oauth/v2/2fa/verify";
const TOKEN_PATH = "/oauth/token";

const CLIENT_ID = "ios";
const SCOPE = "client";
const REDIRECT_URI = "immedia-blink://applinks.blink.com/signin/callback";

const APP = {
  brand: "blink",
  version: "50.1",
  deviceBrand: "Apple",
  deviceModel: "iPhone16,1",
  deviceOs: "26.1",
};

// The sign-in pages and the token endpoint are served behind a CDN that turns
// away unknown client agents, so each step presents the agent the Blink iOS
// app uses.
const BROWSER_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";
const TOKEN_UA = "Blink/2511191620 CFNetwork/3860.200.71 Darwin/25.1.0";

const API_HOST = "immedia-semi.com";
const TIER_INFO_PATH = "/api/v1/users/tier_info";
const DEFAULT_TIER = "prod";

const REQUEST_TIMEOUT_MS = 20000;
const TOKEN_EARLY_MS = 60 * 1000; // refresh this long before the token expires
const RATE_LIMIT_BASE_MS = 60 * 1000;
const RATE_LIMIT_MAX_MS = 15 * 60 * 1000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PENDING_TTL_MS = 15 * 60 * 1000; // how long a sign-in may wait for its code
const SESSION_FILE = "doimus-blink-session.json";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SIGNED_IN_STATUSES = new Set([200, 301, 302, 303, 307, 308]);

// ── Session file ─────────────────────────────────────────────────────────────

function dataDir() {
  return process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
}

function sessionFile() {
  return path.join(dataDir(), SESSION_FILE);
}

// Tokens are a credential for the whole Blink account: 0600, written beside a
// temporary file and renamed so a crash can never leave half a session.
function writeSession(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readSession(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_) {
    return null; // no session yet, or an unreadable one: start signed out
  }
  if (!raw || typeof raw !== "object") return null;
  const clean = {
    hardwareId: typeof raw.hardwareId === "string" ? raw.hardwareId : "",
    accessToken: typeof raw.accessToken === "string" ? raw.accessToken : "",
    refreshToken: typeof raw.refreshToken === "string" ? raw.refreshToken : "",
    expiresAt: Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0,
    accountId: Number.isFinite(raw.accountId) ? raw.accountId : 0,
    tier: typeof raw.tier === "string" && raw.tier ? raw.tier : "",
  };
  if (!clean.accessToken && !clean.refreshToken) return null;
  return clean;
}

// ── Small helpers ────────────────────────────────────────────────────────────

function formBody(fields) {
  return new URLSearchParams(fields).toString();
}

function json(text) {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

// Cookies are only ever used for the sign-in handshake (the session cookie
// ties the CSRF token, the password and the code together); API calls carry a
// bearer token instead.
function createCookieJar() {
  const byHost = new Map();
  return {
    store(host, setCookies) {
      if (!host || !Array.isArray(setCookies)) return;
      let jar = byHost.get(host);
      if (!jar) {
        jar = new Map();
        byHost.set(host, jar);
      }
      for (const cookie of setCookies) {
        const pair = String(cookie).split(";")[0];
        const index = pair.indexOf("=");
        if (index <= 0) continue;
        jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
      }
    },
    header(host) {
      const jar = host ? byHost.get(host) : null;
      if (!jar || !jar.size) return "";
      return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    },
    clear() {
      byHost.clear();
    },
  };
}

// The sign-in page carries its CSRF token in the JSON blob the page script
// reads; an older page had it in a hidden input or a meta tag.
function csrfFromHtml(html) {
  if (typeof html !== "string" || !html) return null;
  const script = /id\s*=\s*["']oauth-args["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (script) {
    const args = json(script[1].trim());
    if (args && typeof args["csrf-token"] === "string" && args["csrf-token"]) {
      return args["csrf-token"];
    }
    const loose = /csrf[_-]?token["']?\s*:\s*["']([^"']+)["']/i.exec(script[1]);
    if (loose) return loose[1];
  }
  const input = /name\s*=\s*["']csrf-token["'][^>]*value\s*=\s*["']([^"']+)["']/i.exec(html);
  if (input) return input[1];
  const meta = /name\s*=\s*["']csrf-token["'][^>]*content\s*=\s*["']([^"']+)["']/i.exec(html);
  return meta ? meta[1] : null;
}

function codeFromLocation(location) {
  const match = /[?&]code=([^&\s]+)/.exec(String(location || ""));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch (_) {
    return match[1];
  }
}

function parseTokens(text) {
  const body = json(text);
  if (!body || typeof body !== "object") return null;
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  if (!accessToken) return null;
  const expiresIn = Number(body.expires_in);
  return {
    accessToken,
    refreshToken,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600,
  };
}

// A path the account API owns, on this account's host. The bearer token rides
// on every call, so a URL pointing anywhere else is refused rather than sent.
function absoluteUrl(base, value, allowedHost) {
  if (typeof value !== "string" || !value) return null;
  if (value.startsWith("/") && !value.startsWith("//")) return `${base}${value}`;
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (allowedHost && parsed.host !== allowedHost) return null;
  return parsed.toString();
}

// ── Transport ────────────────────────────────────────────────────────────────

// One request with the pieces the sign-in handshake needs and httpFetch does
// not expose: the status line, the response headers (a redirect's Location, a
// Set-Cookie) and a cookie jar shared across the steps.
function httpsRequest(options, redirectCount = 0) {
  const {
    url,
    method = "GET",
    headers = {},
    body = null,
    jar = null,
    followRedirects = true,
    timeoutMs = REQUEST_TIMEOUT_MS,
    maxRedirects = 5,
  } = options;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      reject(new Error(`Blink request URL is not valid: ${url}`));
      return;
    }
    if (target.protocol !== "https:") {
      reject(new Error(`Blink request must be https: ${url}`));
      return;
    }

    const outHeaders = { ...headers };
    if (body !== null && body !== undefined) {
      const hasLength = Object.keys(outHeaders).some((k) => k.toLowerCase() === "content-length");
      if (!hasLength) outHeaders["Content-Length"] = Buffer.byteLength(body);
    }

    const req = https.request(target, { method, headers: outHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const status = res.statusCode || 0;
        if (jar) jar.store(target.hostname, res.headers["set-cookie"]);
        const location = typeof res.headers.location === "string" ? res.headers.location : "";

        if (followRedirects && location && REDIRECT_STATUSES.has(status)) {
          if (redirectCount >= maxRedirects) {
            reject(new Error("Blink redirected too many times"));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(location, target).toString();
          } catch (_) {
            reject(new Error("Blink redirected to an invalid address"));
            return;
          }
          const nextMethod = status === 303 ? "GET" : method;
          const nextHeaders = { ...headers };
          if (jar) {
            const cookie = jar.header(new URL(nextUrl).hostname);
            if (cookie) nextHeaders.Cookie = cookie;
          }
          httpsRequest(
            {
              ...options,
              url: nextUrl,
              method: nextMethod,
              headers: nextHeaders,
              body: nextMethod === "GET" ? null : body,
            },
            redirectCount + 1
          ).then(resolve, reject);
          return;
        }

        resolve({
          status,
          headers: res.headers,
          text: chunks.length ? Buffer.concat(chunks).toString("utf8") : "",
        });
      });
    });

    req.on("error", reject);
    // Node fires 'timeout' but does not end the request — destroy it, which
    // surfaces through the error handler above.
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Blink request timed out after ${timeoutMs}ms`));
    });

    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

function httpsDownload(url, token) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (_) {
      reject(new Error(`Blink image URL is not valid: ${url}`));
      return;
    }
    if (target.protocol !== "https:") {
      reject(new Error("Blink image request must be https"));
      return;
    }
    const req = https.request(
      target,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "*/*",
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_IMAGE_BYTES) {
            req.destroy(new Error("Blink image is larger than 8 MB"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode || 0, buffer: Buffer.concat(chunks) }));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`Blink image request timed out after ${REQUEST_TIMEOUT_MS}ms`));
    });
    req.end();
  });
}

// ── Thumbnail path ───────────────────────────────────────────────────────────

// The homescreen reports a camera's latest thumbnail either as a path to the
// clip's picture (older accounts) or as a bare timestamp, from which the
// picture lives at a fixed media path (newer firmware). Both are facts of the
// API; the path is built here so the plugin and the tests agree on it.
function thumbnailPath(camera, accountId) {
  const raw = camera && camera.thumbnail;
  if (raw === undefined || raw === null || raw === "") return null;
  const text = String(raw);
  if (/^\d+$/.test(text)) {
    const networkId = camera.network_id;
    const product = camera.type || "camera";
    if (!networkId || !camera.id || !accountId) return null;
    return (
      `/api/v3/media/accounts/${accountId}/networks/${networkId}/${product}/${camera.id}` +
      `/thumbnail/thumbnail.jpg?ts=${text}&ext=`
    );
  }
  if (!text.startsWith("/") || text.startsWith("//")) return null;
  if (text.includes("?ts=") || text.endsWith("&ext=")) return text;
  return `${text}.jpg`;
}

// ── Client ───────────────────────────────────────────────────────────────────

class BlinkClient {
  constructor(options = {}) {
    this.log = typeof options.log === "function" ? options.log : () => {};
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.sessionFile = options.sessionFile || sessionFile();
    this.request = options.request || httpsRequest;
    this.fetch = options.fetch || httpFetch;
    this.download = options.download || httpsDownload;

    this.jar = createCookieJar();
    this.pending = null; // a sign-in waiting for the code Blink emailed
    this.rateLimitedUntil = 0;
    this.rateStrikes = 0;
    this.homescreenPath = null;

    const stored = readSession(this.sessionFile);
    this.hardwareId =
      (stored && stored.hardwareId) ||
      crypto.randomUUID().toUpperCase(); // stable per hub: a new id reads as a new device
    this.session = stored
      ? {
          accessToken: stored.accessToken,
          refreshToken: stored.refreshToken,
          expiresAt: stored.expiresAt,
          accountId: stored.accountId,
          tier: stored.tier,
        }
      : null;
  }

  // ── Session bookkeeping ────────────────────────────────────────────────────

  get accountId() {
    return this.session && this.session.accountId ? this.session.accountId : 0;
  }

  get apiBase() {
    const tier = (this.session && this.session.tier) || DEFAULT_TIER;
    return `https://rest-${tier}.${API_HOST}`;
  }

  hasSession() {
    return Boolean(this.session && (this.session.accessToken || this.session.refreshToken));
  }

  hasPendingSignIn() {
    return Boolean(this.pending);
  }

  // Drop what only makes sense inside a sign-in attempt. The stored session is
  // left on disk: a restart or a config save must not sign the user out.
  reset() {
    this.jar.clear();
    this.pending = null;
    this.rateLimitedUntil = 0;
    this.rateStrikes = 0;
  }

  save() {
    if (!this.session) return;
    try {
      writeSession(this.sessionFile, { ...this.session, hardwareId: this.hardwareId });
    } catch (err) {
      this.log("warn", `Could not save the Blink session: ${err.message}`);
    }
  }

  // ── Sign-in ────────────────────────────────────────────────────────────────

  htmlHeaders() {
    return {
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    };
  }

  // Every sign-in request goes out with whatever cookies the handshake has
  // collected so far, and stores whatever cookies come back — the session
  // cookie is what ties the CSRF token, the password and the emailed code to
  // the same attempt.
  async send(options) {
    const host = new URL(options.url).hostname;
    const headers = { ...(options.headers || {}) };
    const cookie = this.jar.header(host);
    if (cookie && !headers.Cookie) headers.Cookie = cookie;
    const res = await this.request({ ...options, headers, jar: this.jar });
    if (res && res.headers) this.jar.store(host, res.headers["set-cookie"]);
    return res;
  }

  formHeaders() {
    const cookie = this.jar.header(new URL(OAUTH_BASE).hostname);
    const headers = {
      "User-Agent": BROWSER_UA,
      Accept: "*/*",
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: OAUTH_BASE,
      Referer: `${OAUTH_BASE}${SIGNIN_PATH}`,
    };
    if (cookie) headers.Cookie = cookie;
    return headers;
  }

  async openSignInPage(challenge) {
    const params = new URLSearchParams({
      app_brand: APP.brand,
      app_version: APP.version,
      client_id: CLIENT_ID,
      code_challenge: challenge,
      code_challenge_method: "S256",
      device_brand: APP.deviceBrand,
      device_model: APP.deviceModel,
      device_os_version: APP.deviceOs,
      hardware_id: this.hardwareId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: SCOPE,
    });
    const res = await this.send({
      url: `${OAUTH_BASE}${AUTHORIZE_PATH}?${params.toString()}`,
      headers: this.htmlHeaders(),
      jar: this.jar,
    });
    let csrf = csrfFromHtml(res.text);
    if (!csrf) {
      const page = await this.send({
        url: `${OAUTH_BASE}${SIGNIN_PATH}`,
        headers: this.htmlHeaders(),
        jar: this.jar,
        followRedirects: false,
      });
      csrf = csrfFromHtml(page.text);
    }
    if (!csrf) throw new Error("Blink's sign-in page did not include a security token.");
    return csrf;
  }

  // Step one of the sign-in: email and password. Resolves { needsCode: true }
  // when Blink answers that a code is on its way to the account's email (or
  // phone), or { needsCode: false } once the tokens have been stored.
  async signIn(email, password) {
    if (!email || !password) throw new Error("Enter your Blink email and password.");
    this.jar.clear();
    this.pending = null;

    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const csrf = await this.openSignInPage(challenge);

    const res = await this.send({
      url: `${OAUTH_BASE}${SIGNIN_PATH}`,
      method: "POST",
      headers: this.formHeaders(),
      body: formBody({ username: email, password, "csrf-token": csrf }),
      jar: this.jar,
      followRedirects: false,
    });

    // 412 is Blink's "a verification code is required"; 202 is the same answer
    // from the newer sign-in page.
    if (res.status === 412 || res.status === 202) {
      this.pending = { verifier, csrf, createdAt: this.now() };
      return {
        needsCode: true,
        message: `Blink emailed a verification code to ${email}. Enter it to finish signing in.`,
      };
    }
    if (!SIGNED_IN_STATUSES.has(res.status)) {
      throw new Error(`Blink rejected the sign-in (HTTP ${res.status}).`);
    }
    await this.finishSignIn(verifier);
    return { needsCode: false };
  }

  // Step two: the code from the email. Keeps the sign-in attempt on an invalid
  // code so the app can show the field again.
  async submitCode(code) {
    if (!this.pending) throw new Error("Sign in with your Blink email and password first.");
    const value = String(code || "").trim();
    if (!value) throw new Error("Enter the verification code Blink emailed you.");
    if (this.pending.createdAt && this.now() - this.pending.createdAt > PENDING_TTL_MS) {
      this.pending = null;
      throw new Error("That sign-in took too long — sign in again to get a fresh code.");
    }

    const res = await this.send({
      url: `${OAUTH_BASE}${VERIFY_PATH}`,
      method: "POST",
      headers: this.formHeaders(),
      body: formBody({ "2fa_code": value, "csrf-token": this.pending.csrf, remember_me: "false" }),
      jar: this.jar,
      followRedirects: false,
    });

    if (res.status === 412) {
      const err = new Error("Blink did not accept that code.");
      err.invalidCode = true;
      throw err;
    }
    if (res.status !== 201 && res.status !== 200) {
      throw new Error(`Blink could not verify the code (HTTP ${res.status}).`);
    }
    await this.finishSignIn(this.pending.verifier);
    return { needsCode: false };
  }

  // Steps three to five: take the authorization code, trade it for tokens and
  // read which account and region they belong to.
  async finishSignIn(verifier) {
    const cookie = this.jar.header(new URL(OAUTH_BASE).hostname);
    const codeRes = await this.send({
      url: `${OAUTH_BASE}${AUTHORIZE_PATH}`,
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "*/*",
        Referer: `${OAUTH_BASE}${SIGNIN_PATH}`,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      jar: this.jar,
      followRedirects: false,
    });
    const code = codeFromLocation(codeRes.headers && codeRes.headers.location) || codeFromLocation(codeRes.text);
    if (!code) {
      throw new Error(`Blink did not hand back an authorization code (HTTP ${codeRes.status}).`);
    }

    const tokenRes = await this.send({
      url: `${OAUTH_BASE}${TOKEN_PATH}`,
      method: "POST",
      headers: {
        "User-Agent": TOKEN_UA,
        Accept: "*/*",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        app_brand: APP.brand,
        client_id: CLIENT_ID,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        hardware_id: this.hardwareId,
        redirect_uri: REDIRECT_URI,
        scope: SCOPE,
      }),
    });
    if (tokenRes.status !== 200) {
      throw new Error(`Blink refused to trade the sign-in code for a session (HTTP ${tokenRes.status}).`);
    }
    const tokens = parseTokens(tokenRes.text);
    if (!tokens) throw new Error("Blink returned an unreadable session.");

    const tierInfo = await this.readTierInfo(tokens.accessToken);
    this.session = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: this.now() + tokens.expiresIn * 1000,
      accountId: tierInfo.accountId,
      tier: tierInfo.tier,
    };
    this.pending = null;
    this.jar.clear(); // the sign-in cookies are spent
    this.save();
    this.log("info", "Blink sign-in complete");
    return this.session;
  }

  async readTierInfo(accessToken) {
    const res = await this.fetchJson(`https://rest-${DEFAULT_TIER}.${API_HOST}${TIER_INFO_PATH}`, {
      method: "GET",
      token: accessToken,
    });
    const body = res.payload || {};
    const accountId = Number(body.account_id);
    const tier = typeof body.tier === "string" && body.tier ? body.tier : DEFAULT_TIER;
    if (!res.ok || !Number.isFinite(accountId) || accountId <= 0) {
      throw new Error(`Blink did not report which account the sign-in belongs to (HTTP ${res.status}).`);
    }
    return { accountId, tier };
  }

  // ── Tokens ─────────────────────────────────────────────────────────────────

  // Renew the access token from the refresh token. Blink rotates the refresh
  // token, so the new pair replaces the old one straight away.
  async refresh() {
    const session = this.session;
    if (!session || !session.refreshToken) {
      const err = new Error("Blink needs you to sign in again.");
      err.authExpired = true;
      throw err;
    }
    const res = await this.send({
      url: `${OAUTH_BASE}${TOKEN_PATH}`,
      method: "POST",
      headers: {
        "User-Agent": TOKEN_UA,
        Accept: "*/*",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formBody({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
        client_id: CLIENT_ID,
        scope: SCOPE,
        hardware_id: this.hardwareId,
      }),
    });
    if ([400, 401, 403].includes(res.status)) {
      // Blink ended the session (password changed, client removed, token
      // family revoked). Retrying would only lock the account, so stop here —
      // and forget the tokens on disk too, so a restart does not retry them.
      this.session = { ...session, accessToken: "", refreshToken: "", expiresAt: 0 };
      this.save();
      const err = new Error("Blink ended this sign-in.");
      err.authExpired = true;
      throw err;
    }
    if (res.status !== 200) {
      throw new Error(`Blink token renewal failed (HTTP ${res.status}).`);
    }
    const tokens = parseTokens(res.text);
    if (!tokens) throw new Error("Blink returned an unreadable token renewal.");
    this.session = {
      ...session,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || session.refreshToken,
      expiresAt: this.now() + tokens.expiresIn * 1000,
    };
    this.save();
    this.log("debug", "Blink session renewed");
    return this.session;
  }

  // Make sure a usable access token is in hand before a call goes out.
  async ensureToken() {
    if (!this.hasSession()) {
      const err = new Error("Not signed in to Blink.");
      err.authExpired = true;
      throw err;
    }
    const session = this.session;
    if (!session.accessToken || (session.expiresAt && session.expiresAt - TOKEN_EARLY_MS <= this.now())) {
      await this.refresh();
    }
    return this.session.accessToken;
  }

  // ── Account API ────────────────────────────────────────────────────────────

  async fetchJson(url, { method = "GET", token, body } = {}) {
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "*/*",
    };
    // An empty string body keeps a POST a real POST with Content-Length: 0;
    // Blink also rejects the app-build / user-agent headers with a 426, so
    // they are deliberately absent here.
    const payload = method === "GET" ? undefined : body === undefined ? "" : JSON.stringify(body);
    const res = await this.fetch(url, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }
    return { ok: res.ok, status: res.status, payload: data };
  }

  pauseIfRateLimited() {
    if (this.rateLimitedUntil && this.now() < this.rateLimitedUntil) return this.rateLimitedUntil;
    return 0;
  }

  noteRateLimit() {
    const wait = Math.min(RATE_LIMIT_BASE_MS * 2 ** this.rateStrikes, RATE_LIMIT_MAX_MS);
    this.rateStrikes = Math.min(this.rateStrikes + 1, 4);
    this.rateLimitedUntil = this.now() + wait;
    return this.rateLimitedUntil;
  }

  httpError(method, path, res) {
    const payload = res.payload || {};
    const reason = [typeof payload.message === "string" ? payload.message : "", payload.code ? `code ${payload.code}` : ""]
      .filter(Boolean)
      .join(", ");
    const err = new Error(
      `Blink ${method} ${path} failed (HTTP ${res.status})${reason ? `: ${reason}` : ""}`
    );
    err.status = res.status;
    if (res.status === 401) err.authExpired = true;
    return err;
  }

  // Every account call: a fresh token, the bearer header, one refresh-and-retry
  // on a 401, and a hard stop when Blink answers 429.
  async api(method, path, body) {
    if (this.pauseIfRateLimited()) {
      const err = new Error("Blink is rate limiting this account — pausing requests.");
      err.rateLimited = true;
      throw err;
    }
    const token = await this.ensureToken();
    let res = await this.fetchJson(`${this.apiBase}${path}`, { method, token, body });
    if (res.status === 401) {
      await this.refresh();
      res = await this.fetchJson(`${this.apiBase}${path}`, { method, token: this.session.accessToken, body });
    }
    if (res.status === 429) {
      const until = this.noteRateLimit();
      const err = new Error(`Blink is rate limiting this account (retry after ${new Date(until).toISOString()}).`);
      err.rateLimited = true;
      err.retryAt = until;
      throw err;
    }
    if (!res.ok) throw this.httpError(method, path, res);
    this.rateStrikes = 0;
    return res.payload;
  }

  async getHomescreen() {
    if (!this.accountId) throw new Error("Blink account id is missing — sign in again.");
    const paths = this.homescreenPath
      ? [this.homescreenPath]
      : [`/api/v4/accounts/${this.accountId}/homescreen`, `/api/v3/accounts/${this.accountId}/homescreen`];
    let lastError = null;
    for (const path of paths) {
      try {
        const body = await this.api("GET", path);
        this.homescreenPath = path;
        return body && typeof body === "object" ? body : {};
      } catch (err) {
        lastError = err;
        // Only a missing endpoint is worth trying the other version for.
        if (!err.status || ![404, 405].includes(err.status)) throw err;
      }
    }
    throw lastError || new Error("Blink homescreen is not available.");
  }

  // The media list is the account's event feed: one entry per clip, each
  // naming the camera that recorded it.
  async getMedia(sinceIso) {
    if (!this.accountId) throw new Error("Blink account id is missing — sign in again.");
    const path = `/api/v4/accounts/${this.accountId}/media?start_time=${encodeURIComponent(sinceIso)}`;
    const collect = (body) => (body && Array.isArray(body.media) ? body.media : []);
    const refused = (err) => Boolean(err && err.status && [402, 403, 404, 405].includes(err.status));
    try {
      return collect(await this.api("GET", path));
    } catch (err) {
      if (!refused(err)) throw err;
    }
    // Accounts on the older page answer this list over POST only.
    try {
      return collect(await this.api("POST", path));
    } catch (err) {
      if (refused(err)) {
        this.log("debug", `Blink media list refused (HTTP ${err.status}) — no clips to read`);
        return [];
      }
      throw err;
    }
  }

  async armNetwork(networkId) {
    return this.api("POST", `/api/v1/accounts/${this.accountId}/networks/${networkId}/state/arm`);
  }

  async disarmNetwork(networkId) {
    return this.api("POST", `/api/v1/accounts/${this.accountId}/networks/${networkId}/state/disarm`);
  }

  // Fetch a JPEG the homescreen pointed at. `pathOrUrl` is resolved against
  // this account's API host; anything else is refused so the bearer token
  // never leaves it.
  async downloadImage(pathOrUrl) {
    const token = await this.ensureToken();
    const url = absoluteUrl(this.apiBase, pathOrUrl, this.host());
    if (!url) throw new Error(`Blink image address is not on the account host: ${pathOrUrl}`);
    const res = await this.download(url, token);
    if (res.status === 401) {
      await this.refresh();
      const retry = await this.download(url, this.session.accessToken);
      if (retry.status !== 200) throw new Error(`Blink image download failed (HTTP ${retry.status}).`);
      return retry.buffer;
    }
    if (res.status !== 200) throw new Error(`Blink image download failed (HTTP ${res.status}).`);
    return res.buffer;
  }

  host() {
    try {
      return new URL(this.apiBase).host;
    } catch (_) {
      return "";
    }
  }
}

module.exports = {
  BlinkClient,
  thumbnailPath,
  // exported for the tests
  __csrfFromHtml: csrfFromHtml,
  __codeFromLocation: codeFromLocation,
  __createCookieJar: createCookieJar,
  OAUTH_BASE,
};
