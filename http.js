"use strict";

// A small fetch-compatible client over node:http/https.
//
// Global fetch is undici: its WASM llhttp parser, connection pool and dispatcher
// cost ~13 MiB RSS / ~7 MiB PSS per plugin process, against ~4 / ~1 MiB for the
// same request on node:http (measured in the plugin container, 2026-10-20).
// With ~30 plugin processes on a hub, that is the difference between a
// comfortable and a tight memory budget, so these plugins use this instead.
//
// Supported subset: method, headers, string/URLSearchParams body, signal
// (AbortSignal, for timeouts). A response exposes ok, status and json().

const http = require("node:http");
const https = require("node:https");

function abortError() {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function collect(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve(Buffer.concat(chunks)));
    res.on("error", reject);
  });
}

function toResponse(res) {
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    json: () => collect(res).then((buf) => JSON.parse(buf.toString("utf8"))),
  };
}

function httpFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const mod = target.protocol === "https:" ? https : http;

    const headers = {};
    for (const [key, value] of Object.entries(init.headers || {})) {
      if (value !== undefined && value !== null) headers[key] = value;
    }

    let body = init.body;
    if (body !== undefined && body !== null && typeof body !== "string" && !Buffer.isBuffer(body)) {
      body = body.toString();
    }
    const hasLength = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
    if (body !== undefined && body !== null && !hasLength) {
      headers["Content-Length"] = Buffer.byteLength(body);
    }

    const req = mod.request(target, { method: init.method || "GET", headers }, (res) => {
      resolve(toResponse(res));
    });

    req.on("error", reject);

    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(abortError());
        return;
      }
      const onAbort = () => req.destroy(abortError());
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => init.signal.removeEventListener("abort", onAbort));
    }

    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

module.exports = { httpFetch };