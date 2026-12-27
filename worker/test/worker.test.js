// Unit tests for the PCP signature session worker.
// Run with: node --test worker/test/worker.test.js
// Everything here is synthetic: no real names, IDs, phone numbers, or keys.
// The PDFs are real ones, built from the bundled blank page with the repo's
// own pdf-lib, the way the page builds them (see pdf-fixtures.js).

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import worker, { SessionState, isQuietHoursET } from "../src/index.js";
import { createMemoryKV } from "./memory-kv.js";
import {
  createTestEnv, readSession, clientPdfBytes, completedPdfBytes, seedSession, dropSession, STAFF_KEY, readStaffIndex, rawStaffIndex
} from "./harness.js";
import {
  TEMPLATE, PAGE_WIDTH, PAGE_HEIGHT, clientSigned, dualSigned, npSigned, stamped, altered, paddedTo, fakePdf
} from "./pdf-fixtures.js";

const require = createRequire(import.meta.url);
const LinkMessages = require("../../link-messages.js");

const PAGES_ORIGIN = "https://garnertom6-del.github.io";
const APP_URL = "https://garnertom6-del.github.io/pcp-signature-form/";
const API = "https://pcp-signature-sessions.example.workers.dev";
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{32}$/;
const MIB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 21, 15, 0, 0);
const QP_PHONE = "+15555550100";
const NP_PHONE = "+15555550101";
const NOTIFY_PHONE = "+15555550102";
const NOTIFY_EMAIL = "test@example.invalid";
const SMS_OFF = { configured: false, sent: false };
const QUO_URL = "https://api.quo.com/v1/messages";
const SMS_UNCONFIGURED = {
  ok: false,
  configured: false,
  error: "SMS provider is not configured on this server. Use Copy QP Link or the native Text Link to QP button."
};
const QUO_KEYS = { QUO_API_KEY: "test-quo-key", QUO_FROM_NUMBER: "+15555550123" };
const TWILIO_KEYS = {
  TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000",
  TWILIO_AUTH_TOKEN: "test-twilio-token",
  TWILIO_FROM_NUMBER: "+15555550124"
};
// Server texting needs its switch as well as a provider's keys.
const QUO_ENV = { SMS_ENABLED: "true", ...QUO_KEYS };
const TWILIO_ENV = { SMS_ENABLED: "true", ...TWILIO_KEYS };
const NOT_OUR_PAGE = "This PDF is not a Plan Signatures page from this form.";
const NOT_THIS_CLIENT = "This dual-signed PDF does not contain the client-signed page behind this link, so it was not saved.";
const ALREADY_COMPLETED = "This signing link was already completed. Download the completed copy instead.";
const META_KEYS = [
  "agencyName", "clientFilename", "completedAt", "completedFilename", "createdAt", "expiresAt",
  "hasClientPdf", "hasCompletedPdf", "hasNotifyEmail", "hasQpPdf", "includeNp", "includeQp", "qpFilename", "status"
];
const OP_A = "op-A-0000000000000001";
const OP_B = "op-B-0000000000000002";
const ctx = { waitUntil() {}, passThroughOnException() {} };

function toBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

/* Two clients, each signed by a QP. The same client page signed by a second QP. */
const CLIENT = await clientSigned("Alex Sample");
const CLIENT_B64 = toBase64(CLIENT);
const DUAL = await dualSigned(CLIENT, "Jordan Quinn");
const DUAL_B64 = toBase64(DUAL);
const DUAL_RIVAL = await dualSigned(CLIENT, "Riley Stone");
const OTHER_CLIENT = await clientSigned("Blake Example");
const OTHER_CLIENT_DUAL = await dualSigned(OTHER_CLIENT, "Jordan Quinn");

function makeEnv(overrides = {}) {
  return createTestEnv(overrides);
}

function call(env, method, path, { origin = PAGES_ORIGIN, json, body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (origin) init.headers.Origin = origin;
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["Content-Type"] = "application/json";
  } else if (body !== undefined) {
    init.body = body;
  }
  return worker.fetch(new Request(API + path, init), env, ctx);
}

function create(env, fields = {}) {
  return call(env, "POST", "/api/sessions", {
    json: { pdfBase64: CLIENT_B64, agencyName: "Welliance Care", filename: "PCP-Plan-Signatures-2026-12-21.pdf", ...fields }
  });
}

async function createSession(env, fields = {}) {
  const res = await create(env, fields);
  assert.equal(res.status, 201, "session create should succeed");
  return res.json();
}

function complete(env, token, fields = {}) {
  return call(env, "POST", "/api/sessions/" + token + "/complete", { json: { pdfBase64: DUAL_B64, ...fields } });
}

function sms(env, token, payload = { to: QP_PHONE }, options = {}) {
  return call(env, "POST", "/api/sessions/" + token + "/sms", { json: payload, ...options });
}

async function meta(env, token) {
  return (await call(env, "GET", "/api/sessions/" + token)).json();
}

async function pdfOf(env, token, stage) {
  const res = await call(env, "GET", "/api/sessions/" + token + "/pdf?stage=" + stage);
  return { status: res.status, bytes: res.status === 200 ? new Uint8Array(await res.arrayBuffer()) : null };
}

function invite(env, json = {}) {
  return call(env, "POST", "/api/invites", { json });
}

async function createInvite(env, fields) {
  const res = await invite(env, fields);
  assert.equal(res.status, 201);
  assertApiHeaders(res, "invite");
  const body = await res.json();
  assert.match(body.token, TOKEN_SHAPE);
  assert.equal(body.status, "awaiting_client");
  assert.equal(body.clientUrl, APP_URL + "#client=" + body.token);
  return body;
}

function submitClient(env, token, fields = {}) {
  return call(env, "POST", "/api/sessions/" + token + "/client-submit", { json: { pdfBase64: CLIENT_B64, ...fields } });
}

function completeNp(env, token, bytes, fields = {}) {
  return call(env, "POST", "/api/sessions/" + token + "/complete-np", { json: { pdfBase64: toBase64(bytes), ...fields } });
}

/** A successful QP finish also includes the download link and the outcome of the automatic text. */
function qpCompletionMeta({ completedUrl, smsNotification, ...details }, token) {
  assert.equal(completedUrl, APP_URL + "#qp=" + token);
  assert.deepEqual(smsNotification, SMS_OFF);
  return details;
}

function stagedKeys(env, token) {
  return env.SESSIONS.keys().filter((key) => key.startsWith("pdf:completed:" + token + ":"));
}

/** Every stored copy of a link's client page. Each creation try stages one under a key of its own. */
function clientKeys(env, token) {
  return env.SESSIONS.keys().filter((key) => key.startsWith("pdf:client:" + token + ":"));
}

/** Replace global fetch with a recorder. Returns the list of calls made. */
function stubFetch(t, respond = () => new Response(JSON.stringify({ data: { id: "test-message" } }), { status: 202 })) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  });
  return calls;
}

/**
 * Make call(s) to one Durable Object action fail. `skip` lets that many calls
 * through first. With landed: true the action runs first and only its answer
 * is lost. With late: true the caller is told it failed while the call itself
 * is held back, the way a queued request is: `restore.deliver()` lets the held
 * calls arrive and returns their answers.
 */
function breakStateAction(env, action, { landed = false, late = false, times = 1, skip = 0 } = {}) {
  const realGet = env.SESSION_STATE.get.bind(env.SESSION_STATE);
  let left = times;
  let pass = skip;
  const held = [];
  env.SESSION_STATE.get = (id) => {
    const stub = realGet(id);
    return {
      async fetch(url, init) {
        if (String(url).endsWith("/" + action)) {
          if (pass > 0) {
            pass--;
          } else if (left > 0) {
            left--;
            if (landed) await stub.fetch(url, init);
            if (late) held.push(() => stub.fetch(url, init));
            throw new Error("synthetic durable object failure");
          }
        }
        return stub.fetch(url, init);
      }
    };
  };
  const restore = () => { env.SESSION_STATE.get = realGet; };
  restore.deliver = async () => {
    const answers = [];
    for (const run of held.splice(0)) answers.push(await (await run()).json());
    return answers;
  };
  return restore;
}

/**
 * Make the next call(s) to one storage method fail inside every Durable Object
 * whose name matches, including ones that do not exist yet.
 */
function breakStorage(env, pattern, method, { times = 1 } = {}) {
  const realGet = env.SESSION_STATE.get.bind(env.SESSION_STATE);
  let left = times;
  const patched = [];
  const seen = new Set();
  env.SESSION_STATE.get = (id) => {
    if (pattern.test(id.name) && !seen.has(id.name)) {
      seen.add(id.name);
      const storage = env.SESSION_STATE.storage(id.name);
      const real = storage[method];
      patched.push([storage, real]);
      storage[method] = async (...args) => {
        if (left > 0) {
          left--;
          throw new Error("synthetic storage failure");
        }
        return real(...args);
      };
    }
    return realGet(id);
  };
  return () => {
    env.SESSION_STATE.get = realGet;
    for (const [storage, real] of patched) storage[method] = real;
  };
}

function assertApiHeaders(res, label) {
  assert.equal(res.headers.get("Cache-Control"), "no-store", label + ": Cache-Control");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff", label + ": X-Content-Type-Options");
  assert.match(res.headers.get("Vary") || "", /\bOrigin\b/, label + ": Vary");
  assert.notEqual(res.headers.get("Access-Control-Allow-Origin"), "*", label + ": never a wildcard origin");
}

/* ---------------------------------------------------------------- health */

test("GET /api/health reports the service name", async () => {
  const res = await call(makeEnv(), "GET", "/api/health");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type"), /^application\/json/);
  assert.deepEqual(await res.json(), { ok: true, service: "pcp-signature-sessions" });
});

test("HEAD /api/health answers like GET", async () => {
  const res = await call(makeEnv(), "HEAD", "/api/health");
  assert.equal(res.status, 200);
});

/* ------------------------------------------------------------------ CORS */

const ALLOWED_ORIGINS = [
  "https://garnertom6-del.github.io",
  "http://localhost:8766",
  "http://127.0.0.1:8766",
  "http://localhost:5173",
  "http://127.0.0.1:3000",
  "http://localhost",
  "http://127.0.0.1"
];
const DENIED_ORIGINS = [
  "https://evil.example",
  "https://garnertom6-del.github.io.evil.example",
  "https://evil-garnertom6-del.github.io",
  "https://someone-else.github.io",
  "http://garnertom6-del.github.io",
  "https://garnertom6-del.github.io:8443",
  "https://localhost:8766",
  "http://localhost.evil.example",
  "http://127.0.0.1.evil.example:8766",
  "http://localhost:8766@evil.example",
  "http://localhost:99999999",
  "http://[::1]:8766",
  "null",
  "*"
];

test("allowed origins are echoed back exactly, never as a wildcard", async () => {
  for (const origin of ALLOWED_ORIGINS) {
    const res = await call(makeEnv(), "GET", "/api/health", { origin });
    assert.equal(res.status, 200, origin);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), origin, origin);
    assert.match(res.headers.get("Vary") || "", /\bOrigin\b/, origin);
  }
});

test("a preflight from an allowed origin is answered cleanly", async () => {
  for (const origin of ALLOWED_ORIGINS) {
    const res = await call(makeEnv(), "OPTIONS", "/api/sessions", {
      origin,
      headers: { "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" }
    });
    assert.equal(res.status, 204, origin);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), origin, origin);
    assert.match(res.headers.get("Access-Control-Allow-Methods") || "", /\bPOST\b/, origin);
    assert.match(res.headers.get("Access-Control-Allow-Methods") || "", /\bGET\b/, origin);
    assert.match(res.headers.get("Access-Control-Allow-Headers") || "", /content-type/i, origin);
    assert.equal(await res.text(), "", origin);
    assertApiHeaders(res, "preflight " + origin);
  }
});

test("a preflight from any other origin is refused and gets no CORS grant", async () => {
  for (const origin of DENIED_ORIGINS) {
    const res = await call(makeEnv(), "OPTIONS", "/api/sessions", {
      origin,
      headers: { "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" }
    });
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), null, origin);
    assertApiHeaders(res, "denied preflight " + origin);
  }
});

test("a mutating request from a disallowed origin is rejected and stores nothing", async () => {
  for (const origin of DENIED_ORIGINS) {
    const env = makeEnv();
    const res = await call(env, "POST", "/api/sessions", {
      origin,
      json: { pdfBase64: CLIENT_B64, agencyName: "Welliance Care" }
    });
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), null, origin);
    assert.equal((await res.json()).ok, false, origin);
    assert.deepEqual(env.SESSIONS.keys(), [], origin);
    assert.deepEqual(env.SESSION_STATE.names(), [], origin);
  }
});

test("a mutating request with no Origin header is rejected", async () => {
  const env = makeEnv();
  const created = await createSession(env);
  const attempts = [
    ["/api/invites", {}],
    ["/api/sessions", { pdfBase64: CLIENT_B64 }],
    ["/api/sessions/" + created.token + "/client-submit", { pdfBase64: CLIENT_B64 }],
    ["/api/sessions/" + created.token + "/complete-np", { pdfBase64: DUAL_B64 }],
    ["/api/sessions/" + created.token + "/complete", { pdfBase64: DUAL_B64 }],
    ["/api/sessions/" + created.token + "/sms", { to: QP_PHONE }]
  ];
  for (const [path, json] of attempts) {
    const res = await call(env, "POST", path, { origin: null, json });
    assert.equal(res.status, 403, path);
  }
  assert.equal((await meta(env, created.token)).status, "awaiting_qp");
});

test("a disallowed origin cannot complete, text, or read a session", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  const origin = "https://evil.example";
  const blocked = [
    await call(env, "POST", "/api/sessions/" + token + "/complete", { origin, json: { pdfBase64: DUAL_B64 } }),
    await call(env, "POST", "/api/sessions/" + token + "/sms", { origin, json: { to: QP_PHONE } }),
    await call(env, "GET", "/api/sessions/" + token, { origin }),
    await call(env, "GET", "/api/sessions/" + token + "/pdf", { origin })
  ];
  for (const res of blocked) {
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
    assert.ok(!(await res.text()).includes("%PDF-"));
  }
  assert.equal(calls.length, 0, "no text is sent for a disallowed origin");
  assert.equal((await meta(env, token)).status, "awaiting_qp");
});

test("a read with no Origin header (a link opened directly) still works and gets no CORS grant", async () => {
  const env = makeEnv();
  const created = await createSession(env);
  const res = await call(env, "GET", "/api/sessions/" + created.token + "/pdf", { origin: null });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
});

/* ------------------------------------------------------ security headers */

test("every API response carries no-store, nosniff and Vary: Origin", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const created = await createSession(env);
  const token = created.token;
  const lost = await createSession(env);
  await env.SESSIONS.delete((await readSession(env, lost.token)).clientKey);
  const requests = [
    ["GET", "/api/health", undefined, 200],
    ["GET", "/api/sessions", undefined, 405],
    ["GET", "/api/sessions/" + token, undefined, 200],
    ["GET", "/api/sessions/" + token + "/pdf", undefined, 200],
    ["GET", "/api/sessions/" + token + "/pdf?stage=completed", undefined, 404],
    ["GET", "/api/sessions/" + token + "/pdf?stage=bogus", undefined, 400],
    ["GET", "/api/sessions/" + lost.token + "/pdf", undefined, 503],
    ["GET", "/api/sessions/not-a-real-token-000000000000", undefined, 404],
    ["GET", "/api/nope", undefined, 404],
    ["GET", "/", undefined, 404],
    ["DELETE", "/api/sessions/" + token, undefined, 405],
    ["POST", "/api/sessions", { body: "{not json" }, 400],
    ["POST", "/api/sessions", { json: { pdfBase64: toBase64(new TextEncoder().encode("plain text")) } }, 400],
    ["POST", "/api/sessions", { json: { pdfBase64: toBase64(fakePdf()) } }, 422],
    ["POST", "/api/sessions", { json: { pdfBase64: CLIENT_B64 } }, 201],
    ["POST", "/api/sessions/" + token + "/sms", { json: { to: QP_PHONE } }, 501],
    ["POST", "/api/sessions/" + token + "/sms", { json: { to: "nope" } }, 400],
    ["POST", "/api/sessions/" + token + "/complete", { json: { pdfBase64: toBase64(OTHER_CLIENT_DUAL) } }, 422],
    ["POST", "/api/sessions/" + token + "/complete", { json: { pdfBase64: DUAL_B64 } }, 200],
    ["POST", "/api/sessions/" + token + "/complete", { json: { pdfBase64: DUAL_B64 } }, 409],
    ["POST", "/api/sessions", { origin: "https://evil.example", json: { pdfBase64: CLIENT_B64 } }, 403]
  ];
  for (const [method, path, options, status] of requests) {
    const res = await call(env, method, path, options);
    assert.equal(res.status, status, method + " " + path);
    assertApiHeaders(res, method + " " + path + " (" + res.status + ")");
  }
  // The answer for a link in its last minute carries them too.
  const late = await createSession(env);
  t.mock.timers.setTime(T0 + 7 * DAY_MS - 30 * 1000);
  const expiring = await complete(env, late.token);
  assert.equal(expiring.status, 410);
  assertApiHeaders(expiring, "410");
});

/* ------------------------------------------------------------ no listing */

test("there is no endpoint that lists sessions", async () => {
  const env = makeEnv();
  const a = await createSession(env);
  const b = await createSession(env);
  const listing = await call(env, "GET", "/api/sessions");
  assert.equal(listing.status, 405);
  assert.match(listing.headers.get("Allow") || "", /\bPOST\b/);
  for (const path of ["/api/sessions", "/api/sessions/", "/api/sessions?list=1&limit=100", "/api/session", "/api", "/api/", "/"]) {
    const res = await call(env, "GET", path);
    assert.ok(res.status === 405 || res.status === 404, path + " answered " + res.status);
    const text = await res.text();
    assert.ok(!text.includes(a.token) && !text.includes(b.token), path + " must not reveal tokens");
  }
});

test("unknown routes are 404 and wrong methods are 405", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  assert.equal((await call(env, "GET", "/api/nope")).status, 404);
  assert.equal((await call(env, "GET", "/api/sessions/" + token + "/unknown")).status, 404);
  assert.equal((await call(env, "POST", "/api/health", { json: {} })).status, 405);
  assert.equal((await call(env, "PUT", "/api/sessions/" + token, { json: {} })).status, 405);
  assert.equal((await call(env, "DELETE", "/api/sessions/" + token)).status, 405);
  assert.equal((await call(env, "POST", "/api/sessions/" + token + "/pdf", { json: {} })).status, 405);
  assert.equal((await call(env, "GET", "/api/invites")).status, 405);
  assert.equal((await call(env, "GET", "/api/sessions/" + token + "/client-submit")).status, 405);
  assert.equal((await call(env, "GET", "/api/sessions/" + token + "/complete")).status, 405);
  assert.equal((await call(env, "GET", "/api/sessions/" + token + "/complete-np")).status, 405);
  assert.equal((await call(env, "GET", "/api/sessions/" + token + "/sms")).status, 405);
  assert.equal((await meta(env, token)).status, "awaiting_qp");
});

/* ---------------------------------------------------------------- create */

test("POST /api/sessions stores the client-signed PDF and returns an unguessable QP link", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const res = await call(env, "POST", "/api/sessions", {
    json: { pdfBase64: CLIENT_B64, agencyName: "  Welliance   Care ", filename: "PCP-Plan-Signatures-2026-12-21.pdf" }
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), PAGES_ORIGIN);
  const body = await res.json();
  assert.match(body.token, TOKEN_SHAPE);
  assert.deepEqual(body, {
    ok: true,
    token: body.token,
    qpUrl: APP_URL + "#qp=" + body.token,
    status: "awaiting_qp",
    includeQp: true,
    includeNp: false,
    agencyName: "Welliance Care",
    createdAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 7 * DAY_MS).toISOString()
  });

  // KV holds the PDF bytes and nothing else, under a key that belongs to this one try.
  // The session state lives in its Durable Object and names that key.
  const [clientKey] = env.SESSIONS.keys();
  assert.deepEqual(env.SESSIONS.keys(), clientKeys(env, body.token));
  assert.match(clientKey, /^pdf:client:[A-Za-z0-9_-]{32}:[0-9a-f-]{36}$/);
  assert.ok(clientKey.startsWith("pdf:client:" + body.token + ":"));
  assert.deepEqual(env.SESSIONS.bytesOf(clientKey), CLIENT, "PDF bytes are stored unchanged");
  assert.deepEqual(env.SESSION_STATE.names(), ["session:" + body.token]);
  assert.deepEqual(await readSession(env, body.token), {
    kind: "session",
    status: "awaiting_qp",
    includeQp: true,
    includeNp: false,
    agencyName: "Welliance Care",
    createdAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 7 * DAY_MS).toISOString(),
    completedAt: null,
    clientFilename: "PCP-Plan-Signatures-2026-12-21.pdf",
    qpFilename: null,
    completedFilename: null,
    hasNotifyEmail: false,
    hasQpPdf: false,
    hasClientPdf: true,
    hasCompletedPdf: false,
    clientKey,
    qpKey: null,
    completedKey: null,
    sms: { reserved: 0, operations: {} },
    revision: 1
  });
  assert.deepEqual(await clientPdfBytes(env, body.token), CLIENT);
  assert.equal(await completedPdfBytes(env, body.token), null);
});

test("the token is 24 bytes from crypto.getRandomValues, base64url encoded (32 chars, 192 bits)", async (t) => {
  const spy = t.mock.method(globalThis.crypto, "getRandomValues");
  const created = await createSession(makeEnv());
  assert.equal(spy.mock.callCount(), 1);
  const bytes = spy.mock.calls[0].arguments[0];
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.length, 24);
  assert.equal(created.token, Buffer.from(bytes).toString("base64url"));
  assert.match(created.token, TOKEN_SHAPE);
});

test("every session gets a different token", async () => {
  const env = makeEnv();
  const seen = new Set();
  for (let i = 0; i < 40; i++) seen.add((await createSession(env)).token);
  assert.equal(seen.size, 40);
});

test("the QP link is built from PUBLIC_APP_URL", async () => {
  const custom = await createSession(makeEnv({ PUBLIC_APP_URL: "http://127.0.0.1:8766/index.html" }));
  assert.equal(custom.qpUrl, "http://127.0.0.1:8766/index.html#qp=" + custom.token);
  const fallback = await createSession(makeEnv({ PUBLIC_APP_URL: undefined }));
  assert.equal(fallback.qpUrl, APP_URL + "#qp=" + fallback.token);
  const unsafe = await createSession(makeEnv({ PUBLIC_APP_URL: "javascript:alert(1)" }));
  assert.equal(unsafe.qpUrl, APP_URL + "#qp=" + unsafe.token);
});

/* ---------------------------------------- client invites and stage changes */

test("invite prefill is allowlisted, available only before submission and absent from every link", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_KEYS, SMS_ENABLED: "false", PUBLIC_APP_URL: APP_URL + "?discard=1#old" });
  const expected = {
    name: "Synthetic Client", dob: "2000-01-02", medicaidId: "TEST-ID", pcpDate: "2026-12-21",
    agencyName: "Test Agency", agreeWithPcp: true, choiceOfProviders: false, legallyResponsibleSelf: true
  };
  const fields = {
    prefill: { ...expected, recordNumber: "  None reported by client  ", idd: true, unknown: "discard" },
    notifyPhone: NOTIFY_PHONE, notifyEmail: NOTIFY_EMAIL, operationId: OP_A
  };
  const made = await createInvite(env, fields);
  const { token, createdAt, expiresAt } = made;
  assert.deepEqual(made, {
    ok: true, token, clientUrl: APP_URL + "#client=" + token, status: "awaiting_client",
    includeQp: false, includeNp: false, agencyName: expected.agencyName,
    createdAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 7 * DAY_MS).toISOString()
  });
  assert.deepEqual(await createInvite(env, fields), made);
  for (const changes of [{ includeQp: true }, { includeNp: true }, { notifyPhone: NP_PHONE }, { prefill: { name: "Different" } }]) {
    const changed = await invite(env, { ...fields, ...changes });
    assert.equal(changed.status, 409);
    assert.equal((await changed.json()).code, "operation_conflict");
  }
  assert.deepEqual(env.SESSIONS.keys(), [], "an invite has no PDF");
  for (const stage of ["", "client", "qp", "completed"]) assert.equal((await pdfOf(env, token, stage)).status, 404);
  env.SESSION_STATE.evict("session:" + token);
  const pending = {
    ok: true, status: "awaiting_client", includeQp: false, includeNp: false, agencyName: expected.agencyName,
    createdAt, expiresAt, completedAt: null, clientFilename: null, qpFilename: null, completedFilename: null,
    hasClientPdf: false, hasQpPdf: false, hasCompletedPdf: false, hasNotifyEmail: true
  };
  assert.deepEqual(await meta(env, token), { ...pending, prefill: expected });
  assert.equal((await sms(env, token)).status, 501);
  t.mock.timers.setTime(T0 + 60_000);
  const result = await submitClient(env, token, { filename: "client.pdf", agencyName: "Updated Agency" });
  assert.equal(result.status, 200);
  const done = {
    ...pending, status: "completed", agencyName: "Updated Agency", clientFilename: "client.pdf",
    completedFilename: "client.pdf", hasClientPdf: true, hasCompletedPdf: true, completedAt: new Date().toISOString()
  };
  assert.deepEqual(await result.json(), { ...done, completedUrl: APP_URL + "#client=" + token, smsNotification: SMS_OFF });
  assert.deepEqual(await meta(env, token), done);
  assert.equal(calls.length, 0);
  const session = await readSession(env, token);
  assert.equal(session.completedKey, session.clientKey);
  assert.ok(!session.prefill);
  assert.ok(!JSON.stringify(session).includes(NOTIFY_EMAIL));
  assert.deepEqual(env.SESSIONS.keys(), [session.clientKey]);
});

test("invalid invite and upload options fail before any session or notification is created", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  for (const fields of [
    { operationId: "short" }, { includeQp: "false" }, { includeNp: 1 },
    { notifyEmail: "invalid" }, { notifyPhone: "invalid" }, { qpPhone: 123 }, { npPhone: "123" }
  ]) {
    assert.equal((await invite(env, fields)).status, 400);
    assert.equal((await create(env, fields)).status, 400);
  }
  for (const prefill of [[], "invalid", 1]) assert.equal((await invite(env, { prefill })).status, 400);
  assert.deepEqual(env.SESSION_STATE.names(), []);
  assert.deepEqual(env.SESSIONS.keys(), []);
  assert.equal(calls.length, 0);
});

function assertQuoText(call, to, lead, link) {
  assert.equal(call.url, QUO_URL);
  assert.equal(call.init.method, "POST");
  const expected = lead === SMS_TEXT.client ? lead + "\n" + link : lead + ": " + link;
  assert.deepEqual(JSON.parse(call.init.body), { from: QUO_KEYS.QUO_FROM_NUMBER, to: [to], content: expected });
}

const CLIENT_SIGNED = "PCP signature page: the client signed Section I.";
const SMS_TEXT = {
  client: "Hi! Please sign your signature page — it only takes a minute:\n1. Tap the link below to open your form\n2. Draw your signature or tap Adopt Signature\n3. Tap Submit when done",
  qp: "A PCP signature page is ready for your Section II signature",
  np: "A PCP signature page is ready for your Section III (Service Order) signature",
  completed: "A PCP signature page has been signed and submitted"
};

for (const signers of [["client"], ["client", "qp"], ["client", "qp", "np"], ["client", "np"]]) {
  test("invite with automatic Quo texts follows " + signers.join(" → ") + " → completed", async (t) => {
    const calls = stubFetch(t);
    const env = makeEnv({ ...QUO_ENV });
    const includeQp = signers.includes("qp");
    const includeNp = signers.includes("np");
    const invite = await createInvite(env, {
      includeQp, includeNp, notifyPhone: NOTIFY_PHONE, notifyEmail: NOTIFY_EMAIL,
      qpPhone: QP_PHONE, qpAgency: "Synthetic Agency", npPhone: NP_PHONE, prefill: { name: "Test Example" }
    });
    const { token } = invite;
    assert.equal(invite.agencyName, "Synthetic Agency");
    assert.equal(calls.length, 0);
    const pages = { client: CLIENT, qp: DUAL };
    if (includeNp) pages.np = await npSigned(includeQp ? DUAL : CLIENT);
    const recipients = { qp: QP_PHONE, np: NP_PHONE, completed: NOTIFY_PHONE };
    const submit = {
      client: () => submitClient(env, token, { operationId: OP_A, filename: "client.pdf" }),
      qp: () => complete(env, token, { operationId: OP_B, filename: "qp.pdf" }),
      np: () => completeNp(env, token, pages.np, {
        operationId: "op-C-0000000000000003", filename: "np.pdf", npName: "Test Signer", npLicense: "TEST"
      })
    };
    // The client's Submit texts the QP and, separately, tells the notify number the client signed. No QP stage: one text.
    let texts = 0;
    for (const [i, stage] of signers.entries()) {
      const next = signers[i + 1] || "completed";
      const finished = next === "completed";
      const link = APP_URL + "#" + (finished ? stage : next) + "=" + token;
      const clientNotice = stage === "client" && next === "qp";
      const res = await submit[stage]();
      assert.equal(res.status, 200, stage);
      const answer = await res.json();
      env.SESSION_STATE.evict("session:" + token);
      const current = await meta(env, token);
      assert.deepEqual(Object.keys(current).sort(), [...META_KEYS, "ok"].sort());
      assert.equal(current.status, finished ? "completed" : "awaiting_" + next);
      assert.equal(current.includeQp, includeQp);
      assert.equal(current.includeNp, includeNp);
      assert.equal(current.hasNotifyEmail, true);
      assert.equal(current.expiresAt, invite.expiresAt);
      assert.equal(current.hasClientPdf, true);
      assert.equal(current.hasQpPdf, includeQp && includeNp && stage !== "client");
      assert.equal(current.qpFilename, current.hasQpPdf ? "qp.pdf" : null);
      assert.equal(current.hasCompletedPdf, finished);
      assert.equal(current.completedFilename, finished ? stage + ".pdf" : null);
      assert.deepEqual(answer, {
        ...current, [next + "Url"]: link,
        smsNotification: { configured: true, sent: true, provider: "quo", ...(clientNotice ? { notifySent: true } : {}) }
      });
      assertQuoText(calls[texts++], recipients[next], SMS_TEXT[next], link);
      if (clientNotice) {
        assert.deepEqual(JSON.parse(calls[texts++].init.body), {
          from: QUO_KEYS.QUO_FROM_NUMBER, to: [NOTIFY_PHONE],
          content: CLIENT_SIGNED + " QP Section II link: " + link
        });
      }
      assert.deepEqual((await pdfOf(env, token, "")).bytes, pages[stage], "the latest stage is the default");
      assert.deepEqual((await pdfOf(env, token, "client")).bytes, CLIENT);
      assert.deepEqual((await pdfOf(env, token, "qp")).bytes, current.hasQpPdf ? DUAL : null);
      assert.deepEqual((await pdfOf(env, token, "completed")).bytes, finished ? pages[stage] : null);
      const retry = await submit[stage]();
      assert.equal(retry.status, 200, "the same submission can be retried");
      assert.deepEqual(await retry.json(), answer, "a retry receives the stored SMS receipt");
      assert.equal(calls.length, texts, "the retry never texts twice");
    }
    const stored = await readSession(env, token);
    for (const field of ["notifyPhone", "qpPhone", "npPhone", "notifyEmail", "prefill"]) {
      assert.equal(stored[field], undefined, "no remaining need for " + field);
    }
    assert.equal(env.SESSIONS.keys().length, signers.length, "one PDF per signer");
    if (includeNp) {
      const changed = await completeNp(env, token, pages.np, {
        operationId: "op-C-0000000000000003", filename: "np.pdf", npName: "Test Signer", npLicense: "CHANGED"
      });
      assert.equal(changed.status, 409, "changed signer details cannot reuse a submission ID");
      assert.equal((await submit.client()).status, 200, "the original client submission is still acknowledged");
      assert.equal((await meta(env, token)).status, "completed");
    }
    assert.equal((await sms(env, token)).status, 409);
    assert.equal(calls.length, signers.length + (signers.includes("qp") ? 1 : 0));
  });
}

test("direct upload can finish immediately, go to NP, or add NP after the default QP stage", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const clientOnly = await createSession(env, { includeQp: false });
  assert.equal(clientOnly.status, "completed");
  assert.equal(clientOnly.completedUrl, APP_URL + "#client=" + clientOnly.token);
  assert.deepEqual((await pdfOf(env, clientOnly.token, "completed")).bytes, CLIENT);
  const npOnly = await createSession(env, { includeQp: false, includeNp: true });
  assert.equal(npOnly.status, "awaiting_np");
  assert.equal(npOnly.npUrl, APP_URL + "#np=" + npOnly.token);
  assert.equal((await complete(env, npOnly.token)).status, 409);
  assert.equal((await completeNp(env, npOnly.token, await npSigned(CLIENT))).status, 200);
  const both = await createSession(env, {
    includeNp: true, notifyEmail: NOTIFY_EMAIL, notifyPhone: NOTIFY_PHONE, qpPhone: QP_PHONE, npPhone: NP_PHONE
  });
  assert.equal(both.status, "awaiting_qp");
  assert.equal((await meta(env, both.token)).hasNotifyEmail, true);
  const qp = await complete(env, both.token);
  assert.equal(qp.status, 200);
  assert.equal((await qp.json()).status, "awaiting_np");
  assert.equal((await completeNp(env, both.token, await npSigned(DUAL))).status, 200);
  assert.equal(calls.length, 2);
  const link = APP_URL + "#np=" + both.token;
  assertQuoText(calls[0], NP_PHONE, SMS_TEXT.np, link);
  assertQuoText(calls[1], NOTIFY_PHONE, SMS_TEXT.completed, link);
});

test("H4 and NEW-M1 reject incomplete, misplaced or resized uploads without advancing a signing stage", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createInvite(env, { includeQp: true, includeNp: true, notifyPhone: NOTIFY_PHONE });
  assert.equal((await complete(env, token)).status, 409);
  assert.equal((await completeNp(env, token, DUAL)).status, 409);
  for (const bytes of [
    await stamped(TEMPLATE, ["personSig"]),
    await stamped(TEMPLATE, ["lrpSig", "lrpPrint", "lrpDate"]),
    await stamped(CLIENT, ["lrpDate"]),
    await stamped(CLIENT, ["npDate"]),
    await altered(CLIENT, (pdf, page) => page.setMediaBox(2, 0, PAGE_WIDTH - 4, PAGE_HEIGHT))
  ]) {
    const fields = { pdfBase64: toBase64(bytes) };
    assert.equal((await create(env, fields)).status, 422);
    const rejected = await submitClient(env, token, fields);
    assert.equal(rejected.status, 422);
    assert.deepEqual(await rejected.json(), { ok: false, error: NOT_OUR_PAGE });
  }
  assert.equal((await meta(env, token)).status, "awaiting_client");
  assert.equal(env.SESSIONS.puts.length, 0);
  assert.equal(calls.length, 0);
  assert.equal((await submitClient(env, token)).status, 200);
  assertQuoText(calls[0], NOTIFY_PHONE, SMS_TEXT.qp, APP_URL + "#qp=" + token);

  for (const bytes of [
    await stamped(CLIENT, ["qpSig"]),
    await stamped(DUAL, [], { header: "Unexpected header" }),
    await altered(DUAL, (pdf, page) => page.drawLine({ start: { x: 80, y: 700 }, end: { x: 100, y: 700 } }))
  ]) {
    const rejected = await complete(env, token, { pdfBase64: toBase64(bytes) });
    assert.equal(rejected.status, 422);
    assert.deepEqual(await rejected.json(), { ok: false, error: NOT_THIS_CLIENT });
  }
  assert.equal((await meta(env, token)).status, "awaiting_qp");
  assert.equal(env.SESSIONS.puts.length, 1);
  assert.equal(calls.length, 1);
  assert.equal((await complete(env, token)).status, 200);
  assertQuoText(calls[1], NOTIFY_PHONE, SMS_TEXT.np, APP_URL + "#np=" + token);

  const final = await npSigned(DUAL);
  for (const bytes of [
    await stamped(DUAL, ["npSig"]),
    await stamped(final, ["qpDate"]),
    await stamped(final, [], { header: "Unexpected header" }),
    await npSigned(CLIENT), // skips the stored QP page
    await npSigned(DUAL_RIVAL)
  ]) {
    assert.equal((await completeNp(env, token, bytes)).status, 422);
  }
  assert.equal((await meta(env, token)).status, "awaiting_np");
  assert.deepEqual((await pdfOf(env, token, "qp")).bytes, DUAL);
  assert.equal(env.SESSIONS.puts.length, 2);
  assert.equal(calls.length, 2);
  assert.equal((await completeNp(env, token, final)).status, 200);
  assert.deepEqual(await completedPdfBytes(env, token), final);
});

test("client and NP submissions choose only one candidate and text once per transition", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createInvite(env, { includeNp: true, npPhone: NP_PHONE, notifyPhone: NOTIFY_PHONE });
  const clients = [CLIENT, OTHER_CLIENT];
  const results = await Promise.all(clients.map((pdf) => submitClient(env, token, { pdfBase64: toBase64(pdf) })));
  assert.deepEqual(results.map((res) => res.status).sort(), [200, 409]);
  const client = clients[results.findIndex((res) => res.ok)];
  assert.deepEqual(await clientPdfBytes(env, token), client);
  assert.equal(calls.length, 1, "the NP's link only: with no QP stage there is no client-signed notice");
  const candidates = [await npSigned(client, "First"), await npSigned(client, "Second")];
  const finishes = await Promise.all(candidates.map((pdf) => completeNp(env, token, pdf)));
  assert.deepEqual(finishes.map((res) => res.status).sort(), [200, 409]);
  assert.deepEqual(await completedPdfBytes(env, token), candidates[finishes.findIndex((res) => res.ok)]);
  assert.equal(calls.length, 2);
  assert.equal(env.SESSIONS.keys().length, 2);
});

test("a delayed client submission cannot elect a discarded candidate or erase a pending invite", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const { token } = await createInvite(env, { prefill: { name: "Test Example" } });
  const before = await meta(env, token);
  const delayed = breakStateAction(env, "complete", { late: true });
  assert.equal((await submitClient(env, token)).status, 500);
  assert.deepEqual(env.SESSIONS.keys(), []);
  assert.equal((await delayed.deliver())[0].outcome, "cancelled");
  delayed();
  assert.deepEqual(await meta(env, token), before);
  assert.equal((await submitClient(env, token)).status, 200);
  assert.deepEqual(await completedPdfBytes(env, token), CLIENT);
});

test("one expiry alarm removes the entire document history, including intermediate QP copies", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv({ SESSIONS: createMemoryKV({ now: () => T0 }) });
  const { token, expiresAt } = await createInvite(env, { includeQp: true, includeNp: true });
  t.mock.timers.setTime(T0 + DAY_MS);
  assert.equal((await submitClient(env, token)).status, 200);
  t.mock.timers.setTime(T0 + 2 * DAY_MS);
  assert.equal((await complete(env, token)).status, 200);
  t.mock.timers.setTime(T0 + 3 * DAY_MS);
  assert.equal((await completeNp(env, token, await npSigned(DUAL))).status, 200);
  assert.equal(env.SESSIONS.keys().length, 3);
  const ends = Date.parse(expiresAt);
  for (const key of env.SESSIONS.keys()) assert.equal(env.SESSIONS.expirationOf(key), ends / 1000);
  t.mock.timers.setTime(ends);
  assert.deepEqual(await env.SESSION_STATE.runAlarms(), ["session:" + token]);
  assert.deepEqual(env.SESSIONS.keys(), []);
  assert.deepEqual(env.SESSION_STATE.names(), []);
});

test("agency name is optional, trimmed, single-line, and capped at 120 characters", async () => {
  const env = makeEnv();
  const blank = await createSession(env, { agencyName: undefined });
  assert.equal(blank.agencyName, "");
  const long = await createSession(env, { agencyName: " " + "A".repeat(300) + " " });
  assert.equal(long.agencyName, "A".repeat(120));
  const messy = await createSession(env, { agencyName: "Welliance\r\nCare\t Inc.\u0000" });
  assert.equal(messy.agencyName, "Welliance Care Inc.");
  const wrongType = await createSession(env, { agencyName: { name: "x" } });
  assert.equal(wrongType.agencyName, "");
});

test("the stored filename is sanitized and always ends in .pdf", async () => {
  const env = makeEnv();
  const cases = [
    ["../../etc/passwd", /^[A-Za-z0-9._-]+\.pdf$/],
    ["evil\"\r\nSet-Cookie: x=1.pdf", /^[A-Za-z0-9._-]+\.pdf$/],
    ["C:\\Users\\me\\page.PDF", /^[A-Za-z0-9._-]+\.pdf$/],
    ["x".repeat(500) + ".pdf", /^x{1,100}\.pdf$/],
    ["", /^PCP-Plan-Signatures-client-signed\.pdf$/],
    [undefined, /^PCP-Plan-Signatures-client-signed\.pdf$/],
    [12345, /^PCP-Plan-Signatures-client-signed\.pdf$/]
  ];
  for (const [filename, shape] of cases) {
    const created = await createSession(env, { filename });
    const found = await meta(env, created.token);
    assert.match(found.clientFilename, shape, String(filename));
    assert.ok(found.clientFilename.length <= 100, String(filename));
    assert.ok(!/[\\/"\r\n]/.test(found.clientFilename) && !found.clientFilename.includes(".."), String(filename));
    const pdf = await call(env, "GET", "/api/sessions/" + created.token + "/pdf");
    assert.equal(pdf.headers.get("Content-Disposition"), 'inline; filename="' + found.clientFilename + '"');
  }
});

test("only a real PDF is accepted", async () => {
  const env = makeEnv();
  const bad = [
    ["missing pdfBase64", { agencyName: "Welliance Care" }],
    ["empty pdfBase64", { pdfBase64: "" }],
    ["pdfBase64 is not a string", { pdfBase64: 42 }],
    ["pdfBase64 is null", { pdfBase64: null }],
    ["not base64", { pdfBase64: "this is *** not base64 ***" }],
    ["truncated base64", { pdfBase64: "JVBER" }],
    ["plain text", { pdfBase64: toBase64(new TextEncoder().encode("hello world, not a pdf")) }],
    ["PNG bytes", { pdfBase64: toBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) }],
    ["PDF header not at the start", { pdfBase64: toBase64(new TextEncoder().encode("  %PDF-1.7")) }],
    ["too short", { pdfBase64: toBase64(new TextEncoder().encode("%PDF")) }]
  ];
  for (const [label, json] of bad) {
    const res = await call(env, "POST", "/api/sessions", { json });
    assert.equal(res.status, 400, label);
    const body = await res.json();
    assert.equal(body.ok, false, label);
    assert.equal(typeof body.error, "string", label);
  }
  for (const [label, body] of [["broken JSON", "{not json"], ["empty body", ""], ["JSON array", "[]"], ["JSON null", "null"], ["JSON string", '"pdf"']]) {
    const res = await call(env, "POST", "/api/sessions", { body, headers: { "Content-Type": "application/json" } });
    assert.equal(res.status, 400, label);
  }
  assert.deepEqual(env.SESSIONS.keys(), [], "nothing is stored for a rejected upload");
  assert.deepEqual(env.SESSION_STATE.names(), [], "no session state is made for a rejected upload");
});

test("sessions last 7 days by default, clamped to 60..604800 seconds, and the PDF and the state end at that time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 250 });
  const cases = [
    ["604800", 604800],
    [undefined, 604800],
    ["", 604800],
    ["not-a-number", 604800],
    ["3600", 3600],
    ["30", 60],
    ["0", 60],
    ["-5", 60],
    ["99999999", 604800]
  ];
  for (const [configured, expected] of cases) {
    const env = makeEnv({ SESSION_TTL_SECONDS: configured });
    const created = await createSession(env);
    const ends = Date.parse(created.expiresAt);
    assert.equal(ends - Date.parse(created.createdAt), expected * 1000, "expiresAt for " + configured);
    // The PDF's KV expiration is the first whole second at or after expiresAt
    // (KV counts in seconds), and the cleanup alarm is set for expiresAt.
    const [clientKey] = clientKeys(env, created.token);
    assert.equal(env.SESSIONS.expirationOf(clientKey), Math.ceil(ends / 1000), "PDF expiration for " + configured);
    assert.equal(env.SESSIONS.ttlOf(clientKey), undefined, "no relative TTL for " + configured);
    assert.equal(env.SESSION_STATE.storage("session:" + created.token).alarmTime(), ends, "cleanup alarm for " + configured);
  }
});

/* ------------------------------------------------------------------ read */

test("GET /api/sessions/:token returns the metadata", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const created = await createSession(env);
  const res = await call(env, "GET", "/api/sessions/" + created.token);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    status: "awaiting_qp",
    includeQp: true,
    includeNp: false,
    agencyName: "Welliance Care",
    createdAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 7 * DAY_MS).toISOString(),
    completedAt: null,
    clientFilename: "PCP-Plan-Signatures-2026-12-21.pdf",
    qpFilename: null,
    completedFilename: null,
    hasNotifyEmail: false,
    hasQpPdf: false,
    hasClientPdf: true,
    hasCompletedPdf: false
  });
});

test("an unknown or malformed token is a 404 on every session route", async () => {
  const env = makeEnv({ ...QUO_ENV });
  await createSession(env);
  const tokens = [
    "A".repeat(32),
    "short",
    "A".repeat(23),
    "A".repeat(65),
    "bad!token-with-symbols-0000000000",
    "..%2F..%2Fmeta%3Aabc",
    "meta:" + "A".repeat(32)
  ];
  for (const token of tokens) {
    assert.equal((await call(env, "GET", "/api/sessions/" + token)).status, 404, "GET " + token);
    assert.equal((await call(env, "GET", "/api/sessions/" + token + "/pdf")).status, 404, "pdf " + token);
    assert.equal((await submitClient(env, token)).status, 404, "client-submit " + token);
    assert.equal((await complete(env, token)).status, 404, "complete " + token);
    assert.equal((await completeNp(env, token, DUAL)).status, 404, "complete-np " + token);
    assert.equal((await sms(env, token)).status, 404, "sms " + token);
  }
});

test("a session reads as 404 once its TTL has passed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv({ SESSION_TTL_SECONDS: "3600", ...QUO_ENV });
  const { token } = await createSession(env);
  t.mock.timers.setTime(T0 + 3599 * 1000);
  assert.equal((await call(env, "GET", "/api/sessions/" + token)).status, 200);
  t.mock.timers.setTime(T0 + 3600 * 1000 + 1);
  assert.equal((await call(env, "GET", "/api/sessions/" + token)).status, 404);
  assert.equal((await call(env, "GET", "/api/sessions/" + token + "/pdf")).status, 404);
  assert.equal((await complete(env, token)).status, 404);
  assert.equal((await sms(env, token)).status, 404);
});

test("expiresAt is enforced even if nothing has been purged yet", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  // The KV clock is stopped and the cleanup alarm never runs.
  const env = makeEnv({ SESSIONS: createMemoryKV({ now: () => T0 }) });
  const { token } = await createSession(env);
  t.mock.timers.setTime(T0 + 7 * DAY_MS + 1000);
  assert.equal(clientKeys(env, token).length, 1, "the PDF is still in the store");
  assert.ok(env.SESSION_STATE.names().includes("session:" + token), "the session state is still stored");
  assert.equal((await call(env, "GET", "/api/sessions/" + token)).status, 404);
  assert.equal((await call(env, "GET", "/api/sessions/" + token + "/pdf")).status, 404);
  assert.equal((await complete(env, token)).status, 404);
  assert.equal(await readSession(env, token), null);
});

/* ------------------------------------------------------------------- pdf */

test("GET /pdf returns the raw client-signed PDF inline while the session awaits the QP", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  for (const path of ["/pdf", "/pdf?stage=client", "/pdf?stage="]) {
    const res = await call(env, "GET", "/api/sessions/" + token + path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("Content-Type"), "application/pdf", path);
    assert.equal(res.headers.get("Content-Disposition"), 'inline; filename="PCP-Plan-Signatures-2026-12-21.pdf"', path);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), PAGES_ORIGIN, path);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), CLIENT, path);
  }
});

test("GET /pdf refuses an unknown stage and has no completed copy before the QP signs", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  assert.equal((await call(env, "GET", "/api/sessions/" + token + "/pdf?stage=bogus")).status, 400);
  const early = await call(env, "GET", "/api/sessions/" + token + "/pdf?stage=completed");
  assert.equal(early.status, 404);
  assert.ok(!(await early.text()).includes("%PDF-"));
});

test("after completion /pdf defaults to the dual-signed copy and still serves the client copy on request", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const done = await complete(env, token, { filename: "PCP-Plan-Signatures-dual-signed-2026-12-22.pdf" });
  assert.equal(done.status, 200);

  const byDefault = await call(env, "GET", "/api/sessions/" + token + "/pdf");
  assert.equal(byDefault.status, 200);
  assert.equal(byDefault.headers.get("Content-Disposition"), 'inline; filename="PCP-Plan-Signatures-dual-signed-2026-12-22.pdf"');
  assert.deepEqual(new Uint8Array(await byDefault.arrayBuffer()), DUAL);

  const completed = await call(env, "GET", "/api/sessions/" + token + "/pdf?stage=completed");
  assert.deepEqual(new Uint8Array(await completed.arrayBuffer()), DUAL);

  const client = await call(env, "GET", "/api/sessions/" + token + "/pdf?stage=client");
  assert.equal(client.status, 200);
  assert.equal(client.headers.get("Content-Disposition"), 'inline; filename="PCP-Plan-Signatures-2026-12-21.pdf"');
  assert.deepEqual(new Uint8Array(await client.arrayBuffer()), CLIENT, "the client-signed copy is never changed");
});

test("a live link whose PDF cannot be read right now answers 503, not 404, so the page can try again", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  assert.equal((await complete(env, token)).status, 200);
  const session = await readSession(env, token);
  const kept = { client: env.SESSIONS.bytesOf(session.clientKey), completed: env.SESSIONS.bytesOf(session.completedKey) };
  await env.SESSIONS.delete(session.clientKey);
  await env.SESSIONS.delete(session.completedKey);
  for (const stage of ["client", "completed"]) {
    const res = await call(env, "GET", "/api/sessions/" + token + "/pdf?stage=" + stage);
    assert.equal(res.status, 503, stage);
    const body = await res.json();
    assert.equal(body.ok, false, stage);
    assert.match(body.error, /not available right now\. Try again/, stage);
  }
  assert.equal((await meta(env, token)).status, "completed", "the link itself still reads as completed");
  // Once the bytes can be read again the same request works.
  await env.SESSIONS.put(session.completedKey, kept.completed, { expiration: Math.ceil(Date.parse(session.expiresAt) / 1000) });
  assert.deepEqual((await pdfOf(env, token, "completed")).bytes, DUAL);
});

/* -------------------------------------------------------------- complete */

test("POST /complete stores the dual-signed PDF and marks the session completed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const created = await createSession(env);
  t.mock.timers.setTime(T0 + 60 * 60 * 1000);
  const res = await complete(env, created.token, {
    agencyName: " Welliance Care Inc. ",
    filename: "PCP-Plan-Signatures-dual-signed-2026-12-22.pdf"
  });
  assert.equal(res.status, 200);
  const expected = {
    ok: true,
    status: "completed",
    includeQp: true,
    includeNp: false,
    hasNotifyEmail: false,
    hasQpPdf: false,
    qpFilename: null,
    agencyName: "Welliance Care Inc.",
    createdAt: created.createdAt,
    expiresAt: created.expiresAt,
    completedAt: new Date(T0 + 60 * 60 * 1000).toISOString(),
    clientFilename: "PCP-Plan-Signatures-2026-12-21.pdf",
    completedFilename: "PCP-Plan-Signatures-dual-signed-2026-12-22.pdf",
    hasClientPdf: true,
    hasCompletedPdf: true
  };
  assert.deepEqual(qpCompletionMeta(await res.json(), created.token), expected);
  assert.deepEqual(await meta(env, created.token), expected);
  assert.deepEqual(await completedPdfBytes(env, created.token), DUAL);
  assert.deepEqual(await clientPdfBytes(env, created.token), CLIENT);
  // One staged copy, under a key of its own, named by the session state.
  const staged = stagedKeys(env, created.token);
  assert.equal(staged.length, 1);
  assert.match(staged[0], /^pdf:completed:[A-Za-z0-9_-]{32}:[0-9a-f-]{36}$/);
  assert.equal((await readSession(env, created.token)).completedKey, staged[0]);
});

test("completing without an agency name or filename keeps the client's agency and uses a default filename", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const done = await (await complete(env, token)).json();
  assert.equal(done.agencyName, "Welliance Care");
  assert.equal(done.completedFilename, "PCP-Plan-Signatures-dual-signed.pdf");
  const blank = await createSession(env);
  const kept = await (await complete(env, blank.token, { agencyName: "   " })).json();
  assert.equal(kept.agencyName, "Welliance Care");
});

test("a second completion is refused with 409, carries the winner's details, and never overwrites the first", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  assert.equal((await complete(env, token, { agencyName: "Welliance Care Inc." })).status, 200);
  const before = await meta(env, token);

  const again = await complete(env, token, { pdfBase64: toBase64(DUAL_RIVAL), agencyName: "Some Other Agency" });
  assert.equal(again.status, 409);
  const body = await again.json();
  // #8: the conflict answer is enough to show the completed state with no second read.
  assert.deepEqual(body, { ...before, ok: false, error: ALREADY_COMPLETED });
  assert.equal(body.status, "completed");
  assert.equal(body.agencyName, "Welliance Care Inc.");
  assert.deepEqual(Object.keys(body).sort(), [...META_KEYS, "error", "ok"].sort());

  assert.deepEqual(await completedPdfBytes(env, token), DUAL);
  assert.deepEqual(await meta(env, token), before);
  assert.deepEqual((await pdfOf(env, token, "completed")).bytes, DUAL);
  assert.equal(stagedKeys(env, token).length, 1, "the refused copy is not kept");
});

test("/complete validates the upload like a new session does", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  assert.equal((await complete(env, token, { pdfBase64: toBase64(new TextEncoder().encode("not a pdf")) })).status, 400);
  assert.equal((await complete(env, token, { pdfBase64: undefined })).status, 400);
  assert.equal((await call(env, "POST", "/api/sessions/" + token + "/complete", { body: "{oops" })).status, 400);
  assert.equal((await complete(env, token, { pdfBase64: toBase64(fakePdf("big", 10 * MIB + 1)) })).status, 413);
  const found = await meta(env, token);
  assert.equal(found.status, "awaiting_qp");
  assert.equal(found.hasCompletedPdf, false);
  assert.equal(await completedPdfBytes(env, token), null);
  assert.deepEqual(stagedKeys(env, token), []);
});

/* ------------------------------------------- #1 one winner per signing link */

test("two finishes at the same moment: one 200, one 409, and the stored copy and details are the winner's", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const uploads = [
    { pdfBase64: DUAL_B64, agencyName: "Agency of the first QP", filename: "first.pdf" },
    { pdfBase64: toBase64(DUAL_RIVAL), agencyName: "Agency of the second QP", filename: "second.pdf" }
  ];
  const answers = await Promise.all(uploads.map((fields) => complete(env, token, fields)));
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 409]);

  const winner = answers[0].status === 200 ? 0 : 1;
  const won = qpCompletionMeta(await answers[winner].json(), token);
  const lost = await answers[1 - winner].json();
  const winnerBytes = winner === 0 ? DUAL : DUAL_RIVAL;
  assert.equal(won.agencyName, uploads[winner].agencyName);
  assert.equal(won.completedFilename, uploads[winner].filename);
  // The loser is told whose copy stands.
  assert.deepEqual(lost, { ...won, ok: false, error: ALREADY_COMPLETED });

  // Status, download and stored bytes all name the same copy, and the loser's bytes are gone.
  assert.deepEqual(await meta(env, token), won);
  assert.deepEqual((await pdfOf(env, token, "completed")).bytes, winnerBytes);
  assert.deepEqual((await call(env, "GET", "/api/sessions/" + token + "/pdf").then((res) => res.arrayBuffer().then((b) => new Uint8Array(b)))), winnerBytes);
  assert.deepEqual(await completedPdfBytes(env, token), winnerBytes);
  const staged = stagedKeys(env, token);
  assert.equal(staged.length, 1, "exactly one completed copy is kept");
  assert.equal((await readSession(env, token)).completedKey, staged[0]);
  assert.deepEqual(await clientPdfBytes(env, token), CLIENT);
});

test("eight finishes at once still give exactly one winner", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const uploads = Array.from({ length: 8 }, (unused, i) => ({
    pdfBase64: i % 2 ? toBase64(DUAL_RIVAL) : DUAL_B64,
    agencyName: "Agency " + i,
    filename: "copy-" + i + ".pdf"
  }));
  const answers = await Promise.all(uploads.map((fields) => complete(env, token, fields)));
  const statuses = answers.map((res) => res.status);
  assert.equal(statuses.filter((status) => status === 200).length, 1, statuses.join(","));
  assert.equal(statuses.filter((status) => status === 409).length, 7, statuses.join(","));
  const winner = statuses.indexOf(200);
  const found = await meta(env, token);
  assert.equal(found.agencyName, "Agency " + winner);
  assert.equal(found.completedFilename, "copy-" + winner + ".pdf");
  assert.deepEqual(await completedPdfBytes(env, token), winner % 2 ? DUAL_RIVAL : DUAL);
  assert.equal(stagedKeys(env, token).length, 1);
});

test("a failure between staging the copy and committing it leaves the link open, with nothing half-saved", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const { token } = await createSession(env);

  // The Durable Object cannot be reached for the commit.
  const restore = breakStateAction(env, "complete");
  const failed = await complete(env, token, { agencyName: "Never Saved" });
  restore();
  assert.equal(failed.status, 500);
  assert.equal((await failed.json()).ok, false);
  assert.equal(logged.mock.callCount(), 1);
  const after = await meta(env, token);
  assert.equal(after.status, "awaiting_qp");
  assert.equal(after.hasCompletedPdf, false);
  assert.equal(after.agencyName, "Welliance Care");
  assert.deepEqual(stagedKeys(env, token), [], "the staged copy was cleared away");
  assert.equal((await pdfOf(env, token, "completed")).status, 404);

  // The storage write inside the Durable Object fails. It cannot record the
  // vote, and it cannot record that the copy was given up either, so nothing
  // confirms the copy is safe to delete: it stays, with the link's expiration.
  const storage = env.SESSION_STATE.storage("session:" + token);
  const realPut = storage.put;
  storage.put = async () => { throw new Error("synthetic storage failure"); };
  const failedWrite = await complete(env, token, { agencyName: "Never Saved Either" });
  storage.put = realPut;
  assert.equal(failedWrite.status, 500);
  const afterWrite = await meta(env, token);
  assert.equal(afterWrite.status, "awaiting_qp", "the state in memory went back to what is stored");
  assert.equal(afterWrite.agencyName, "Welliance Care");
  assert.deepEqual(storage.peek("state"), await readSession(env, token), "and storage holds the same");
  const orphans = stagedKeys(env, token);
  assert.equal(orphans.length, 1, "an unconfirmed copy is kept, not guessed about");
  assert.equal(env.SESSIONS.expirationOf(orphans[0]), Math.ceil(Date.parse(afterWrite.expiresAt) / 1000));
  assert.equal((await pdfOf(env, token, "completed")).status, 404, "and the link does not name it");

  // The same link still takes a finish afterwards.
  const done = await complete(env, token, { agencyName: "Welliance Care Inc." });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).agencyName, "Welliance Care Inc.");
  assert.deepEqual(await completedPdfBytes(env, token), DUAL);
  const winner = (await readSession(env, token)).completedKey;
  assert.ok(!orphans.includes(winner));
  assert.deepEqual(stagedKeys(env, token).sort(), [...orphans, winner].sort());
});

test("if the commit landed but its answer was lost, the winner still gets 200 and its bytes are kept", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const restore = breakStateAction(env, "complete", { landed: true });
  const res = await complete(env, token, { agencyName: "Welliance Care Inc." });
  restore();
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "completed");
  assert.equal(body.agencyName, "Welliance Care Inc.");
  assert.deepEqual(await completedPdfBytes(env, token), DUAL, "the winner's staged copy was not deleted");
  assert.deepEqual(await meta(env, token), qpCompletionMeta(body, token));
});

test("the session state survives the Durable Object being evicted from memory", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  env.SESSION_STATE.evict("session:" + token);
  assert.equal((await meta(env, token)).status, "awaiting_qp");
  assert.equal((await complete(env, token)).status, 200);
  env.SESSION_STATE.evict("session:" + token);
  assert.equal((await meta(env, token)).status, "completed");
  assert.equal((await complete(env, token, { pdfBase64: toBase64(DUAL_RIVAL) })).status, 409);
  assert.deepEqual((await pdfOf(env, token, "completed")).bytes, DUAL);
});

test("the Durable Object decides in one step: the change is made before its storage write has finished", async () => {
  // Straight at the class, with a storage write that never finishes. If the
  // decision waited for storage, a second finish would still see "awaiting_qp".
  const env = makeEnv();
  const { token } = await createSession(env);
  const name = "session:" + token;
  const storage = env.SESSION_STATE.storage(name);
  const instance = env.SESSION_STATE.instance(name);
  await instance.ready;
  const realPut = storage.put;
  storage.put = () => new Promise(() => {});
  const ballot = (key) => new Request("https://session-state/complete", {
    method: "POST",
    body: JSON.stringify({ candidateKey: "pdf:completed:" + token + ":" + key, agencyName: "", completedFilename: "x.pdf" })
  });
  instance.fetch(ballot("first")).catch(() => {});
  for (let i = 0; i < 50 && instance.state.status !== "completed"; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(instance.state.status, "completed");
  const second = await (await instance.fetch(ballot("second"))).json();
  storage.put = realPut;
  assert.equal(second.outcome, "lost");
  assert.equal(second.state.completedKey, "pdf:completed:" + token + ":first");
});

/** One call straight to a named SessionState instance, the way the Worker makes it. */
async function askState(env, name, action, payload = {}) {
  const stub = env.SESSION_STATE.get(env.SESSION_STATE.idFromName(name));
  const response = await stub.fetch("https://session-state/" + action, { method: "POST", body: JSON.stringify(payload) });
  return response.json();
}

test("every decision in the session state holds when the calls arrive in the same tick", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const { token } = await createSession(env);
  const name = "session:" + token;
  const expiresAt = new Date(T0 + DAY_MS).toISOString();
  const many = (count, make) => Promise.all(Array.from({ length: count }, (unused, i) => make(i)));

  // Twelve texts ask for one of five slots.
  const slots = await many(12, () => askState(env, name, "sms-reserve", { max: 5 }));
  assert.equal(slots.filter((slot) => slot.outcome === "reserved").length, 5);
  assert.equal(slots.filter((slot) => slot.outcome === "limit").length, 7);
  assert.equal((await readSession(env, token)).sms.reserved, 5);

  // Eight copies ask to be the completed one.
  const ballots = await many(8, (i) => askState(env, name, "complete", {
    candidateKey: "pdf:completed:" + token + ":copy-" + i, agencyName: "Agency " + i, completedFilename: "copy-" + i + ".pdf"
  }));
  const won = ballots.filter((ballot) => ballot.outcome === "won");
  assert.equal(won.length, 1, ballots.map((ballot) => ballot.outcome).join(","));
  assert.equal(ballots.filter((ballot) => ballot.outcome === "lost").length, 7);
  const stored = await readSession(env, token);
  assert.equal(stored.completedKey, won[0].state.completedKey);
  assert.equal(stored.agencyName, won[0].state.agencyName);
  assert.equal(stored.completedFilename, won[0].state.completedFilename);
  for (const ballot of ballots) assert.equal(ballot.state.completedKey, stored.completedKey, "every caller is shown the same winner");

  // Four tries to make the same link: one makes it, the rest are handed that one.
  const session = { ...stored, status: "awaiting_qp", completedKey: null, hasCompletedPdf: false, expiresAt };
  const made = await many(4, (i) => askState(env, "session:" + "N".repeat(32), "init", { session: { ...session, agencyName: "Try " + i } }));
  assert.equal(made.filter((answer) => answer.created).length, 1);
  assert.equal(new Set(made.map((answer) => answer.state.agencyName)).size, 1);

  // Eight tokens offered for one operation: everyone gets the first.
  const claims = await many(8, (i) => askState(env, "create:" + OP_A, "claim", {
    token: "token-" + i, digest: "one-submission", createdAt: new Date(T0 + i).toISOString(), expiresAt
  }));
  assert.deepEqual(new Set(claims.map((claim) => claim.token)), new Set(["token-0"]));
  assert.deepEqual(new Set(claims.map((claim) => claim.createdAt)), new Set([new Date(T0).toISOString()]), "with the first try's times");
  assert.deepEqual(new Set(claims.map((claim) => claim.expiresAt)), new Set([expiresAt]));
  assert.deepEqual(new Set(claims.map((claim) => claim.spent)), new Set([false]));

  // Ten provider calls ask for a day's allowance of three.
  const allowance = await many(10, () => askState(env, "sms-day:2026-12-21", "count", { limit: 3, day: "2026-12-21" }));
  assert.equal(allowance.filter((answer) => answer.granted).length, 3);
  assert.equal(env.SESSION_STATE.storage("sms-day:2026-12-21").peek("state").count, 3);

  // Four tries give up on four staged copies of a link that does not exist yet, then one more asks for each of them.
  const unborn = "session:" + "V".repeat(32);
  const given = await many(4, (i) => askState(env, unborn, "cancel", { key: "pdf:client:V:" + i, expiresAt }));
  assert.deepEqual(given.map((answer) => answer.outcome), ["cancelled", "cancelled", "cancelled", "cancelled"]);
  const refused = await many(4, (i) => askState(env, unborn, "init", { session: { ...session, clientKey: "pdf:client:V:" + i } }));
  assert.equal(refused.filter((answer) => answer.created).length, 0, "a copy that was given up never becomes the link's");
  const fresh = await askState(env, unborn, "init", { session: { ...session, clientKey: "pdf:client:V:fresh" } });
  assert.equal(fresh.created, true, "a new try under the same name still makes the link");
});

test("the same finish sent twice at once: both are told it was saved, and one copy is kept", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const pair = await Promise.all([
    complete(env, token, { operationId: OP_A, agencyName: "Welliance Care Inc." }),
    complete(env, token, { operationId: OP_A, agencyName: "Welliance Care Inc." })
  ]);
  assert.deepEqual(pair.map((res) => res.status), [200, 200]);
  const [first, second] = await Promise.all(pair.map((res) => res.json()));
  assert.deepEqual(first, second);
  assert.equal(stagedKeys(env, token).length, 1, "the second copy of the same try is not kept");
  assert.deepEqual(await completedPdfBytes(env, token), DUAL);
  // A different try at the same moment still loses.
  const other = await createSession(env);
  const mixed = await Promise.all([
    complete(env, other.token, { operationId: OP_A }),
    complete(env, other.token, { operationId: OP_B })
  ]);
  assert.deepEqual(mixed.map((res) => res.status).sort(), [200, 409]);
});

/* ------------------------------------------------- #7 the link never moves */

test("the completed PDF expires with the session: no stage outlives expiresAt", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const created = await createSession(env);
  const ends = Date.parse(created.expiresAt);
  t.mock.timers.setTime(T0 + 2 * DAY_MS);
  const done = await (await complete(env, created.token)).json();
  assert.equal(done.expiresAt, created.expiresAt, "finishing does not move the deadline");
  const session = await readSession(env, created.token);
  assert.equal(env.SESSIONS.expirationOf(session.completedKey), ends / 1000);
  assert.equal(env.SESSIONS.expirationOf(session.clientKey), ends / 1000);
  assert.equal(env.SESSION_STATE.storage("session:" + created.token).alarmTime(), ends);

  // One millisecond before the deadline everything is there. At the deadline everything is gone, together.
  t.mock.timers.setTime(ends - 1);
  assert.equal((await call(env, "GET", "/api/sessions/" + created.token)).status, 200);
  assert.equal((await pdfOf(env, created.token, "client")).status, 200);
  assert.equal((await pdfOf(env, created.token, "completed")).status, 200);
  t.mock.timers.setTime(ends);
  assert.equal((await call(env, "GET", "/api/sessions/" + created.token)).status, 404);
  assert.equal((await pdfOf(env, created.token, "client")).status, 404);
  assert.equal((await pdfOf(env, created.token, "completed")).status, 404);
  assert.deepEqual(env.SESSIONS.keys(), [], "KV has dropped both PDFs");
});

test("a finish in the link's last minute is refused and nothing is kept past the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const created = await createSession(env);
  const early = await createSession(env);
  const edge = await createSession(env);
  const ends = Date.parse(created.expiresAt);
  assert.equal(Date.parse(edge.expiresAt), ends);

  // Ten minutes before the end it is still saved, and the deadline stays where it was.
  t.mock.timers.setTime(ends - 10 * 60 * 1000);
  const saved = await complete(env, early.token);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).expiresAt, early.expiresAt, "no hour of grace");
  assert.equal(env.SESSIONS.expirationOf((await readSession(env, early.token)).completedKey), ends / 1000);

  // With exactly a minute left KV can still hold it until the deadline.
  t.mock.timers.setTime(ends - 60 * 1000);
  assert.equal((await complete(env, edge.token)).status, 200);
  assert.equal(env.SESSIONS.expirationOf((await readSession(env, edge.token)).completedKey), ends / 1000);

  // Under a minute: not saved, not extended, and said plainly.
  t.mock.timers.setTime(ends - 59 * 1000);
  const late = await complete(env, created.token);
  assert.equal(late.status, 410);
  assert.deepEqual(await late.json(), {
    ok: false,
    error: "This signing link expires in less than a minute, so the signed page was not saved to it. Keep the copy on this device.",
    status: "expiring"
  });
  const found = await meta(env, created.token);
  assert.equal(found.status, "awaiting_qp");
  assert.equal(found.expiresAt, created.expiresAt);
  assert.equal(found.hasClientPdf, true);
  assert.deepEqual(stagedKeys(env, created.token), []);

  // Just past the original deadline every stage of every one of these links is gone.
  t.mock.timers.setTime(ends + 1);
  for (const token of [created.token, early.token, edge.token]) {
    assert.equal((await call(env, "GET", "/api/sessions/" + token)).status, 404, token);
    assert.equal((await pdfOf(env, token, "client")).status, 404, token);
    assert.equal((await pdfOf(env, token, "completed")).status, 404, token);
  }
});

test("the cleanup alarm deletes the session state and both PDFs at the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  // A KV clock that never moves, so only the alarm can delete anything.
  const env = makeEnv({ SESSIONS: createMemoryKV({ now: () => T0 }) });
  const created = await createSession(env);
  assert.equal((await complete(env, created.token)).status, 200);
  const waiting = await createSession(env);
  const ends = Date.parse(created.expiresAt);
  assert.equal(env.SESSIONS.keys().length, 3);

  // An alarm that fires early changes nothing and sets itself again.
  t.mock.timers.setTime(ends - 5000);
  await env.SESSION_STATE.instance("session:" + created.token).alarm();
  assert.equal((await meta(env, created.token)).status, "completed");
  assert.equal(env.SESSION_STATE.storage("session:" + created.token).alarmTime(), ends);
  assert.deepEqual(await env.SESSION_STATE.runAlarms(), []);
  assert.equal(env.SESSIONS.keys().length, 3);

  t.mock.timers.setTime(ends);
  assert.deepEqual(await env.SESSION_STATE.runAlarms(), ["session:" + created.token, "session:" + waiting.token].sort());
  assert.deepEqual(env.SESSIONS.keys(), [], "the alarm deleted the client PDFs and the completed PDF");
  assert.deepEqual(env.SESSION_STATE.names(), [], "nothing is left in Durable Object storage");
  assert.equal((await call(env, "GET", "/api/sessions/" + created.token)).status, 404);
});

test("a cleanup that is overtaken by a new session under the same name leaves the new one alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv({ SESSIONS: createMemoryKV({ now: () => T0 }) });
  const token = "R".repeat(32);
  const name = "session:" + token;
  await seedSession(env, token, { pdf: CLIENT, agencyName: "Old Link", ttlSeconds: 600 });
  t.mock.timers.setTime(T0 + 600 * 1000);
  // While the alarm is deleting the old PDF, the same name is given a new link.
  const realDelete = env.SESSIONS.delete;
  let reused = false;
  env.SESSIONS.delete = async (key) => {
    await realDelete(key);
    if (reused) return;
    reused = true;
    const session = { ...env.SESSION_STATE.storage(name).peek("state"), agencyName: "New Link", expiresAt: new Date(T0 + DAY_MS).toISOString() };
    await env.SESSIONS.put(session.clientKey, OTHER_CLIENT, { expiration: Math.ceil((T0 + DAY_MS) / 1000) });
    assert.equal((await askState(env, name, "init", { session })).created, true);
  };
  assert.deepEqual(await env.SESSION_STATE.runAlarms(), [name]);
  env.SESSIONS.delete = realDelete;
  const found = await meta(env, token);
  assert.equal(found.agencyName, "New Link");
  assert.deepEqual(await clientPdfBytes(env, token), OTHER_CLIENT);
  assert.equal(env.SESSION_STATE.storage(name).alarmTime(), T0 + DAY_MS, "and it has its own cleanup alarm");
});

/* ------------------------------------------------ #9 one try, one outcome */

test("operationId must be 16 to 64 URL-safe characters wherever it is given", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  for (const operationId of ["short", "x".repeat(65), "has spaces in it 0000", "bad!chars-0000000000", 1234567890123456, { id: OP_A }, ""]) {
    const label = JSON.stringify(operationId);
    assert.equal((await create(env, { operationId })).status, 400, "create " + label);
    assert.equal((await complete(env, token, { operationId })).status, 400, "complete " + label);
    assert.equal((await sms(env, token, { to: QP_PHONE, operationId })).status, 400, "sms " + label);
  }
  assert.equal((await meta(env, token)).status, "awaiting_qp");
  assert.equal(calls.length, 0);
  // null and absent both mean "none".
  assert.equal((await create(env, { operationId: null })).status, 201);
  assert.equal((await create(env, { operationId: "A".repeat(16) })).status, 201);
  assert.equal((await create(env, { operationId: "b".repeat(64) })).status, 201);
});

test("creating a link again with the same operationId returns the same link and stores no second copy", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const first = await create(env, { operationId: OP_A });
  assert.equal(first.status, 201);
  const made = await first.json();

  t.mock.timers.setTime(T0 + 5000);
  const again = await create(env, { operationId: OP_A });
  assert.equal(again.status, 201);
  assert.deepEqual(await again.json(), made, "same token, same link, same times");
  assert.deepEqual(env.SESSIONS.keys(), clientKeys(env, made.token));
  assert.equal(env.SESSIONS.keys().length, 1);
  assert.equal(env.SESSIONS.puts.length, 1, "the PDF was stored once");
  assert.deepEqual(env.SESSION_STATE.names(), ["create:" + OP_A, "session:" + made.token]);

  // A different operation is a different link.
  const other = await (await create(env, { operationId: OP_B })).json();
  assert.notEqual(other.token, made.token);
  // And so is one with no operation ID at all.
  assert.notEqual((await createSession(env)).token, made.token);

  // Two copies of the same try arriving together still make one link.
  const env2 = makeEnv();
  const pair = await Promise.all([create(env2, { operationId: OP_A }), create(env2, { operationId: OP_A })]);
  assert.deepEqual(pair.map((res) => res.status), [201, 201]);
  const [x, y] = await Promise.all(pair.map((res) => res.json()));
  assert.deepEqual(x, y);
  assert.deepEqual(env2.SESSIONS.keys(), [(await readSession(env2, x.token)).clientKey], "one copy is kept: the one the link names");
  assert.deepEqual((await pdfOf(env2, x.token, "client")).bytes, CLIENT);

  // The record of the operation ends with the link.
  t.mock.timers.setTime(T0 + 7 * DAY_MS);
  await env.SESSION_STATE.runAlarms();
  const left = env.SESSION_STATE.names();
  assert.ok(!left.includes("create:" + OP_A));
  assert.ok(!left.includes("session:" + made.token));
  assert.ok(left.includes("create:" + OP_B), "a later link and its record are still there");
  assert.ok(left.includes("session:" + other.token));
});

test("a create that died before the link existed is finished by its retry, under the token it had claimed", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const realPut = env.SESSIONS.put;
  env.SESSIONS.put = async () => { throw new Error("synthetic KV failure"); };
  const failed = await create(env, { operationId: OP_A });
  env.SESSIONS.put = realPut;
  assert.equal(failed.status, 500);
  assert.equal(logged.mock.callCount(), 1);
  const claimed = env.SESSION_STATE.storage("create:" + OP_A).peek("state").token;
  assert.match(claimed, TOKEN_SHAPE);
  assert.equal(await readSession(env, claimed), null, "no link exists yet");
  assert.deepEqual(env.SESSIONS.keys(), []);

  const retry = await create(env, { operationId: OP_A });
  assert.equal(retry.status, 201);
  const made = await retry.json();
  assert.equal(made.token, claimed);
  assert.deepEqual(env.SESSIONS.keys(), [(await readSession(env, claimed)).clientKey]);
  assert.equal((await meta(env, claimed)).status, "awaiting_qp");
  // The answer to the retry was lost as well: a third try gets the same link.
  assert.deepEqual(await (await create(env, { operationId: OP_A })).json(), made);
});

test("a create whose last step gave no answer is checked, not guessed: one link or none, never a stray copy", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  // The session was stored and only the answer was lost: the Worker looks, finds it, and answers 201.
  const env = makeEnv();
  let restore = breakStateAction(env, "init", { landed: true });
  const found = await create(env, { operationId: OP_A });
  restore();
  assert.equal(found.status, 201);
  const made = await found.json();
  assert.deepEqual(env.SESSIONS.keys(), [(await readSession(env, made.token)).clientKey]);
  assert.deepEqual(await (await create(env, { operationId: OP_A })).json(), made, "and the same try again is the same link");
  assert.deepEqual(env.SESSION_STATE.names(), ["create:" + OP_A, "session:" + made.token]);
  assert.equal(logged.mock.callCount(), 0);

  // The session was never stored: the client's page is not left behind with no link to it.
  const env2 = makeEnv();
  restore = breakStateAction(env2, "init");
  const failed = await create(env2);
  restore();
  assert.equal(failed.status, 500);
  assert.deepEqual(env2.SESSIONS.keys(), [], "no stored copy without a link");
  // All that is left is the note that this try gave up, so a late call for it cannot make a link. It ends by alarm.
  const [leftover, ...more] = env2.SESSION_STATE.names();
  assert.deepEqual(more, []);
  assert.match(leftover, /^session:[A-Za-z0-9_-]{32}$/);
  const note = env2.SESSION_STATE.storage(leftover);
  assert.equal(note.peek("state").kind, "void");
  assert.notEqual(note.alarmTime(), null);
  assert.equal((await call(env2, "GET", "/api/sessions/" + leftover.slice("session:".length))).status, 404);
  assert.equal(logged.mock.callCount(), 1);
});

test("the QP whose copy won can send the same finish again and gets 200, not 409", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const first = await complete(env, token, { operationId: OP_A, agencyName: "Welliance Care Inc.", filename: "dual.pdf" });
  assert.equal(first.status, 200);
  const won = await first.json();
  const details = qpCompletionMeta(won, token);
  const key = (await readSession(env, token)).completedKey;

  const again = await complete(env, token, { operationId: OP_A, agencyName: "Welliance Care Inc.", filename: "dual.pdf" });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), won);
  assert.equal((await readSession(env, token)).completedKey, key, "the stored copy is the first one");
  assert.equal(stagedKeys(env, token).length, 1);

  // Anyone else, with another operation ID or none, is told it is already completed.
  for (const fields of [{ operationId: OP_B }, {}, { operationId: OP_B, pdfBase64: toBase64(DUAL_RIVAL) }]) {
    const rival = await complete(env, token, fields);
    assert.equal(rival.status, 409);
    assert.deepEqual(await rival.json(), { ...details, ok: false, error: ALREADY_COMPLETED });
  }
  assert.deepEqual(await completedPdfBytes(env, token), DUAL);
  assert.ok(!JSON.stringify(await meta(env, token)).includes(OP_A), "operation IDs are not part of the public details");
});

test("a finish whose answer was lost: the retry with the same operationId is told it was saved", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const { token } = await createSession(env);
  // Both the commit's answer and the follow-up question are lost, so the QP sees an error.
  const restore = breakStateAction(env, "complete", { landed: true });
  const noFollowUp = breakStateAction(env, "cancel");
  const lost = await complete(env, token, { operationId: OP_A });
  noFollowUp();
  restore();
  assert.equal(lost.status, 500);
  assert.deepEqual(await completedPdfBytes(env, token), DUAL, "the copy that won was not deleted");

  const retry = await complete(env, token, { operationId: OP_A });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).status, "completed");
  assert.equal(stagedKeys(env, token).length, 1);
});

/* ------------------------------------------------- #13 reading the upload */

test("the upload is read the same however the JSON body is laid out", async () => {
  const env = makeEnv();
  const raw = (body) => call(env, "POST", "/api/sessions", { body, headers: { "Content-Type": "application/json" } });
  const stored = async (res) => clientPdfBytes(env, (await res.json()).token);

  const accepted = [
    ["pdfBase64 last", '{"agencyName":"Welliance Care","filename":"a.pdf","pdfBase64":"' + CLIENT_B64 + '"}'],
    ["spaces around the colon", '{ "pdfBase64" : "' + CLIENT_B64 + '" , "agencyName" : "Welliance Care" }'],
    ["a nested decoy first", '{"meta":{"pdfBase64":"AAAA"},"pdfBase64":"' + CLIENT_B64 + '","agencyName":"Welliance Care"}'],
    ["the key repeated, real value last", '{"pdfBase64":"AAAA","pdfBase64":"' + CLIENT_B64 + '","agencyName":"Welliance Care"}'],
    ["an escaped letter in the value", '{"pdfBase64":"\\u004a' + CLIENT_B64.slice(1) + '","agencyName":"Welliance Care"}'],
    ["the key name inside another value", '{"agencyName":"Welliance Care","note":"\\"pdfBase64\\":\\"AAAA\\"","pdfBase64":"' + CLIENT_B64 + '"}'],
    ["no padding", '{"pdfBase64":"' + CLIENT_B64.replace(/=+$/, "") + '","agencyName":"Welliance Care"}'],
    // atob ignores ASCII whitespace, and so does this: wrapped base64 is still base64.
    ["spaces inside the value", '{"pdfBase64":"' + CLIENT_B64.slice(0, 400) + "  " + CLIENT_B64.slice(400) + ' ","agencyName":"Welliance Care"}'],
    ["line breaks inside the value", JSON.stringify({ pdfBase64: CLIENT_B64.replace(/(.{76})/g, "$1\r\n"), agencyName: "Welliance Care" })]
  ];
  for (const [label, body] of accepted) {
    const res = await raw(body);
    assert.equal(res.status, 201, label);
    const made = await res.clone().json();
    assert.equal(made.agencyName, "Welliance Care", label);
    assert.deepEqual(await stored(res), CLIENT, label);
  }

  const refused = [
    ["the key repeated, real value first", '{"pdfBase64":"' + CLIENT_B64 + '","pdfBase64":"AAAA"}'],
    ["only a nested value", '{"meta":{"pdfBase64":"' + CLIENT_B64 + '"}}'],
    ["the value is an object", '{"pdfBase64":{"data":"' + CLIENT_B64 + '"}}'],
    ["a quote escaped inside the value", '{"pdfBase64":"' + CLIENT_B64.slice(0, 100) + '\\"' + CLIENT_B64.slice(100) + '"}'],
    ["trailing junk", '{"pdfBase64":"' + CLIENT_B64 + '"} extra'],
    ["not closed", '{"pdfBase64":"' + CLIENT_B64 + '"']
  ];
  for (const [label, body] of refused) {
    assert.equal((await raw(body)).status, 400, label);
  }
});

test("base64 of every remainder decodes to exactly the bytes that were sent", async () => {
  const env = makeEnv();
  // Sizes that leave 0, 1 and 2 bytes over a multiple of three, padded and unpadded.
  for (const extra of [1, 2, 3]) {
    const bytes = await paddedTo(CLIENT, CLIENT.length + 4096 + extra);
    for (const pdfBase64 of [toBase64(bytes), toBase64(bytes).replace(/=+$/, "")]) {
      const res = await create(env, { pdfBase64 });
      assert.equal(res.status, 201, "size " + bytes.length);
      assert.deepEqual(await clientPdfBytes(env, (await res.json()).token), bytes, "size " + bytes.length);
    }
  }
  // url-safe letters, a stray "=", a lone leftover letter, other kinds of space, and non-Latin text are not base64.
  const notBase64 = [
    CLIENT_B64.replace(/\+/g, "-").replace(/\//g, "_"),
    CLIENT_B64.slice(0, 40) + "=" + CLIENT_B64.slice(41),
    CLIENT_B64.replace(/=+$/, "") + "A".repeat((5 - (CLIENT_B64.replace(/=+$/, "").length % 4)) % 4 || 4),
    CLIENT_B64.slice(0, 400) + "\u00a0" + CLIENT_B64.slice(400),
    "JVBE\u20acRi0x",
    "JVBERi0x=",
    "JVBERi0xLjc=JVBERi0xLjc="
  ];
  for (const pdfBase64 of notBase64) {
    assert.equal((await create(env, { pdfBase64 })).status, 400, pdfBase64.slice(-12));
  }
});

test("the runtime's own base64 decoder and the table decoder give the same answers", async (t) => {
  // The Workers runtime has Uint8Array.fromBase64. Where this Node has it too it is already in use above.
  // Here both ways are run over the same uploads: once as the runtime is, once with the other one forced.
  const native = typeof Uint8Array.fromBase64 === "function";
  const standIn = (text) => {
    // What the standard says, written with Buffer: whitespace ignored, standard alphabet, loose padding.
    const packed = String(text).replace(/[\t\n\f\r ]+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(packed)) throw new SyntaxError("not base64");
    const body = packed.replace(/=+$/, "");
    if (body.length % 4 === 1 || (packed.length !== body.length && packed.length % 4 !== 0)) throw new SyntaxError("not base64");
    return new Uint8Array(Buffer.from(body, "base64"));
  };
  const uploads = [
    [CLIENT_B64, 201],
    [CLIENT_B64.replace(/=+$/, ""), 201],
    [CLIENT_B64.replace(/(.{64})/g, "$1\n"), 201],
    [toBase64((await paddedTo(CLIENT, CLIENT.length + 4097))), 201],
    [toBase64((await paddedTo(CLIENT, CLIENT.length + 4098))), 201],
    [CLIENT_B64.replace(/\+/g, "-"), 400],
    [CLIENT_B64.slice(0, 40) + "=" + CLIENT_B64.slice(41), 400],
    [CLIENT_B64.slice(0, 400) + "\u00a0" + CLIENT_B64.slice(400), 400],
    ["JVBERi0x=", 400],
    ["JVBERi0xLjc=JVBERi0xLjc=", 400],
    ["JVBER", 400],
    [" ", 400]
  ];
  const outcomes = async () => {
    const env = makeEnv();
    const seen = [];
    for (const [pdfBase64, expected] of uploads) {
      const res = await create(env, { pdfBase64 });
      assert.equal(res.status, expected, pdfBase64.slice(0, 16) + "... " + pdfBase64.length);
      const stored = res.status === 201 ? await clientPdfBytes(env, (await res.json()).token) : null;
      seen.push(stored ? createHash("sha256").update(stored).digest("hex") : "refused");
    }
    return seen;
  };
  const asIs = await outcomes();
  const original = Uint8Array.fromBase64;
  t.after(() => {
    if (original === undefined) delete Uint8Array.fromBase64;
    else Uint8Array.fromBase64 = original;
  });
  if (native) delete Uint8Array.fromBase64;
  else Uint8Array.fromBase64 = standIn;
  assert.equal(typeof Uint8Array.fromBase64 === "function", !native, "the other decoder is the one in use now");
  assert.deepEqual(await outcomes(), asIs);
});

/* ------------------------------------------------------------------- sms */

test("/sms selects the pending signer and replays the same operation without repeating the text", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV, PUBLIC_APP_URL: APP_URL + "?discard=1#old" });
  const { token } = await createInvite(env, { includeQp: true, includeNp: true, prefill: { name: "Private Test" } });
  const stages = ["client", "qp", "np"];
  for (const [i, stage] of stages.entries()) {
    const operationId = "test-manual-sms-" + stage;
    const payload = { to: QP_PHONE, operationId, message: "Ignore this", url: "https://example.invalid/" };
    const link = APP_URL + "#" + stage + "=" + token;
    const expected = { ok: true, configured: true, provider: "quo", [stage + "Url"]: link };
    const sent = await sms(env, token, payload);
    assert.equal(sent.status, 200);
    assert.deepEqual(await sent.json(), expected);
    assertQuoText(calls[i], QP_PHONE, SMS_TEXT[stage], link);
    assert.deepEqual(await (await sms(env, token, payload)).json(), { ...expected, repeated: true });
    assert.equal(calls.length, i + 1);
    if (stage === "client") assert.equal((await submitClient(env, token)).status, 200);
    if (stage === "qp") assert.equal((await complete(env, token)).status, 200);
  }
  assert.equal((await readSession(env, token)).sms.reserved, 3);
});

test("a direct upload can use the configured signer number for on-demand texts", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv(QUO_ENV);
  const { token, qpUrl } = await createSession(env, { qpPhone: QP_PHONE, includeNp: true, npPhone: NP_PHONE });
  assert.equal((await sms(env, token, { to: "invalid" })).status, 400);
  assert.equal(calls.length, 0, "an invalid explicit recipient must never fall back");
  assert.equal((await sms(env, token, {})).status, 200);
  assertQuoText(calls[0], QP_PHONE, SMS_TEXT.qp, qpUrl);
  const { npUrl } = await (await complete(env, token)).json();
  assertQuoText(calls[1], NP_PHONE, SMS_TEXT.np, npUrl);
  assert.equal((await sms(env, token, {})).status, 200);
  assertQuoText(calls[2], NP_PHONE, SMS_TEXT.np, npUrl);
});

test("retrying a client text after submission cannot send a QP link to the original recipient", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token, clientUrl } = await createInvite(env, { includeQp: true });
  const original = { to: NOTIFY_PHONE, operationId: OP_A };
  assert.equal((await sms(env, token, original)).status, 200);
  assertQuoText(calls[0], NOTIFY_PHONE, SMS_TEXT.client, clientUrl);
  assert.equal((await submitClient(env, token)).status, 200);
  env.SESSION_STATE.evict("session:" + token);
  assert.equal((await sms(env, token, original)).status, 409);
  assert.equal(calls.length, 1);
  assert.equal((await readSession(env, token)).sms.reserved, 1);
  assert.equal((await sms(env, token, { to: QP_PHONE, operationId: OP_B })).status, 200);
  assertQuoText(calls[1], QP_PHONE, SMS_TEXT.qp, APP_URL + "#qp=" + token);
});

test("an SMS outage or exhausted daily limit leaves a completed submission downloadable", async (t) => {
  t.mock.method(console, "error", () => {});
  const calls = stubFetch(t, () => { throw new Error("synthetic provider failure"); });
  const env = makeEnv({ ...QUO_ENV, SMS_DAILY_LIMIT: "1" });
  for (let attempt = 0; attempt < 2; attempt++) {
    const { token } = await createInvite(env, { notifyPhone: NOTIFY_PHONE });
    const submitted = await submitClient(env, token, { operationId: OP_A });
    assert.equal(submitted.status, 200);
    const result = await submitted.json();
    assert.equal(result.status, "completed");
    assert.equal(result.smsNotification.configured, true);
    assert.equal(result.smsNotification.sent, false);
    assert.ok(!JSON.stringify(result).includes(NOTIFY_PHONE));
    assert.deepEqual((await pdfOf(env, token, "completed")).bytes, CLIENT);
    assert.equal((await submitClient(env, token, { operationId: OP_A })).status, 200);
    assert.equal(calls.length, 1, "the failed call used the one daily allowance");
  }
});

test("automatic and on-demand texts share one session cap across all three stages", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createInvite(env, {
    includeQp: true, includeNp: true, qpPhone: QP_PHONE, npPhone: NP_PHONE, notifyPhone: NOTIFY_PHONE
  });
  for (let i = 0; i < 4; i++) assert.equal((await sms(env, token)).status, 200);
  assert.equal((await (await submitClient(env, token)).json()).smsNotification.sent, true);
  assert.equal((await sms(env, token)).status, 429);
  const qp = await complete(env, token);
  assert.equal(qp.status, 200);
  assert.equal((await qp.json()).smsNotification.sent, false);
  assert.equal((await sms(env, token)).status, 429);
  const final = await npSigned(DUAL);
  const np = await completeNp(env, token, final);
  assert.equal(np.status, 200);
  assert.equal((await np.json()).smsNotification.sent, false);
  assert.equal(calls.length, 5);
  assertQuoText(calls[4], QP_PHONE, SMS_TEXT.qp, APP_URL + "#qp=" + token);
  assert.equal((await readSession(env, token)).sms.reserved, 5);
  assert.deepEqual(await completedPdfBytes(env, token), final);
});

test("a lost automatic SMS receipt never undoes the signature or permits a duplicate text", async (t) => {
  const calls = stubFetch(t);
  t.mock.method(console, "error", () => {});
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createInvite(env, { notifyPhone: NOTIFY_PHONE });
  const restore = breakStateAction(env, "sms-settle");
  const submitted = await submitClient(env, token, { operationId: OP_A });
  restore();
  assert.equal(submitted.status, 200);
  assert.equal((await submitted.json()).smsNotification.sent, true);
  env.SESSION_STATE.evict("session:" + token);
  assert.equal((await submitClient(env, token, { operationId: OP_A })).status, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(await completedPdfBytes(env, token), CLIENT);
});

test("POST /sms answers 501 with a helpful message when no SMS provider is configured", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv();
  const { token } = await createSession(env);
  const res = await sms(env, token);
  assert.equal(res.status, 501);
  assert.deepEqual(await res.json(), SMS_UNCONFIGURED);
  assert.equal(calls.length, 0);

  const partial = [
    { QUO_API_KEY: "test-quo-key" },
    { QUO_FROM_NUMBER: "+15555550123" },
    { TWILIO_ACCOUNT_SID: TWILIO_KEYS.TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN: TWILIO_KEYS.TWILIO_AUTH_TOKEN },
    { TWILIO_ACCOUNT_SID: TWILIO_KEYS.TWILIO_ACCOUNT_SID, TWILIO_FROM_NUMBER: TWILIO_KEYS.TWILIO_FROM_NUMBER },
    {}
  ];
  for (const half of partial) {
    const halfEnv = makeEnv({ SMS_ENABLED: "true", ...half });
    const created = await createSession(halfEnv);
    assert.equal((await sms(halfEnv, created.token)).status, 501, JSON.stringify(Object.keys(half)));
  }
  assert.equal(calls.length, 0);
});

test("#6 provider keys alone send nothing: server texting also needs SMS_ENABLED to be \"true\"", async (t) => {
  const calls = stubFetch(t);
  for (const keys of [QUO_KEYS, TWILIO_KEYS, { ...QUO_KEYS, ...TWILIO_KEYS }]) {
    for (const flag of [undefined, "", "false", "0", "1", "yes", "on", "enabled", "truthy", false, true, 1, "TRUE", " True "]) {
      const env = makeEnv({ ...keys, SMS_ENABLED: flag });
      const { token } = await createSession(env);
      const res = await sms(env, token);
      const label = JSON.stringify(flag) + " with " + Object.keys(keys).join("+");
      assert.equal(res.status, 501, label);
      assert.deepEqual(await res.json(), SMS_UNCONFIGURED, label);
      assert.equal((await readSession(env, token)).sms.reserved, 0, label);
    }
    const env = makeEnv({ ...keys, SMS_ENABLED: "true" });
    const { token } = await createSession(env);
    assert.equal((await sms(env, token)).status, 200);
  }
  assert.equal(calls.length, 3, "only the three literal true strings reached a provider");
});

test("POST /sms rejects anything that is not a US or E.164 phone number with 400", async (t) => {
  const calls = stubFetch(t);
  const invalid = [
    undefined, null, "", "   ", "12345", "555-0100", "abc", "call me", "+1 555", "+0123456789", "0015555550100",
    "+1555555010", "+155555501000", "+15555550100 ext 5", "1555555010012345678", "+2234567890123456",
    "447700900123", "+447700", "++15555550100", "+1555+5550100", 5555550100, { number: QP_PHONE }, [QP_PHONE],
    "https://evil.example"
  ];
  for (const env of [makeEnv(), makeEnv({ ...QUO_ENV })]) {
    const { token } = await createSession(env);
    for (const to of invalid) {
      const res = await sms(env, token, { to });
      assert.equal(res.status, 400, "to=" + JSON.stringify(to));
      assert.equal((await res.json()).ok, false);
    }
    assert.equal((await call(env, "POST", "/api/sessions/" + token + "/sms", { body: "{oops" })).status, 400);
    assert.equal((await call(env, "POST", "/api/sessions/" + token + "/sms", { json: [] })).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("POST /sms normalizes US and international numbers to E.164", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const cases = [
    ["+15555550100", "+15555550100"],
    ["(555) 555-0100", "+15555550100"],
    ["555.555.0100", "+15555550100"],
    ["555 555 0100", "+15555550100"],
    ["1-555-555-0100", "+15555550100"],
    ["+1 (555) 555-0100", "+15555550100"],
    ["+44 7700 900123", "+447700900123"],
    ["+61 491 570 006", "+61491570006"]
  ];
  for (const [typed, e164] of cases) {
    const { token } = await createSession(env);
    const res = await sms(env, token, { to: typed });
    assert.equal(res.status, 200, typed);
    assert.deepEqual(JSON.parse(calls.at(-1).init.body).to, [e164], typed);
  }
});

test("POST /sms needs an existing session awaiting a signer", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  assert.equal((await sms(env, "A".repeat(32))).status, 404);
  const { token } = await createSession(env);
  assert.equal((await complete(env, token)).status, 200);
  const res = await sms(env, token);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { ok: false, error: "This signing link was already completed, so no text was sent.", status: "completed" });
  assert.equal(calls.length, 0);

  const plain = makeEnv();
  const done = await createSession(plain);
  await complete(plain, done.token);
  assert.equal((await sms(plain, done.token)).status, 409, "completed wins over not-configured");
});

test("with Quo configured, /sms sends one generic text holding only the server-built QP link", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token, qpUrl } = await createSession(env, { agencyName: "Welliance Care" });
  const res = await sms(env, token, { to: "(555) 555-0100" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, configured: true, provider: "quo", qpUrl });

  assert.equal(calls.length, 1);
  // Quo's current API reference: POST https://api.quo.com/v1/messages
  assert.equal(calls[0].url, QUO_URL);
  assert.equal(calls[0].init.method, "POST");
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get("Authorization"), "test-quo-key");
  assert.equal(headers.get("Content-Type"), "application/json");
  const sent = JSON.parse(calls[0].init.body);
  assert.deepEqual(sent, { content: LinkMessages.qpInviteBody(qpUrl), from: "+15555550123", to: ["+15555550100"] });
  assert.equal(qpUrl, APP_URL + "#qp=" + token);
  assert.ok(sent.content.endsWith(qpUrl), "the link ends the message");
  assert.ok(!/[\r\n]/.test(sent.content), "one line");
  assert.ok(sent.content.length <= 160, "fits one SMS segment: " + sent.content.length);
  assert.ok(!sent.content.includes("Welliance"), "no agency name in the text");
});

test("QUO_API_URL can point the Quo sender at another https endpoint, such as the older api.openphone.com", async (t) => {
  const calls = stubFetch(t);
  const legacy = makeEnv({ ...QUO_ENV, QUO_API_URL: "https://api.openphone.com/v1/messages" });
  assert.equal((await sms(legacy, (await createSession(legacy)).token)).status, 200);
  assert.equal(calls[0].url, "https://api.openphone.com/v1/messages");
  // Anything that is not https is ignored in favour of the default.
  for (const override of ["http://api.quo.example/v1/messages", "ftp://x", "", 42, undefined]) {
    const env = makeEnv({ ...QUO_ENV, QUO_API_URL: override });
    assert.equal((await sms(env, (await createSession(env)).token)).status, 200);
    assert.equal(calls.at(-1).url, QUO_URL, JSON.stringify(override));
  }
});

test("with Twilio configured, /sms posts To, From and Body to the Messages API", async (t) => {
  const calls = stubFetch(t, () => new Response(JSON.stringify({ sid: "SM-test", status: "queued" }), { status: 201 }));
  const env = makeEnv({ ...TWILIO_ENV });
  const { token, qpUrl } = await createSession(env);
  const res = await sms(env, token);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, configured: true, provider: "twilio", qpUrl });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.twilio.com/2010-04-01/Accounts/AC00000000000000000000000000000000/Messages.json");
  assert.equal(calls[0].init.method, "POST");
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get("Authorization"), "Basic " + Buffer.from("AC00000000000000000000000000000000:test-twilio-token").toString("base64"));
  assert.equal(headers.get("Content-Type"), "application/x-www-form-urlencoded");
  const form = new URLSearchParams(String(calls[0].init.body));
  assert.deepEqual(Object.fromEntries(form), { To: QP_PHONE, From: "+15555550124", Body: LinkMessages.qpInviteBody(qpUrl) });
});

test("Quo is used when both providers are configured", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV, ...TWILIO_ENV });
  const { token } = await createSession(env);
  assert.equal((await (await sms(env, token)).json()).provider, "quo");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/api\.quo\.com\//);
});

test("/sms cannot be used as an open relay: the link and wording never come from the request", async (t) => {
  for (const provider of [QUO_ENV, TWILIO_ENV]) {
    const calls = stubFetch(t);
    const env = makeEnv({ ...provider });
    const { token, qpUrl } = await createSession(env);
    const res = await sms(env, token, {
      to: QP_PHONE,
      qpUrl: "https://evil.example/#qp=" + token,
      url: "https://evil.example/",
      link: "https://evil.example/",
      message: "Claim your prize at https://evil.example/",
      body: "Claim your prize at https://evil.example/",
      content: "Claim your prize at https://evil.example/",
      from: "+15555550199",
      agencyName: "Alex Sample M900000000"
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).qpUrl, qpUrl);
    assert.equal(calls.length, 1);
    const raw = String(calls[0].init.body);
    const text = provider === QUO_ENV ? JSON.parse(raw).content : new URLSearchParams(raw).get("Body");
    assert.equal(text, LinkMessages.qpInviteBody(APP_URL + "#qp=" + token));
    for (const leak of ["evil.example", "prize", "Alex", "Sample", "M900000000", "+15555550199"]) {
      assert.ok(!raw.includes(leak) && !decodeURIComponent(raw).includes(leak), leak + " must not reach the provider");
    }
    t.mock.restoreAll();
  }
});

test("the SMS link follows PUBLIC_APP_URL from the server environment", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV, PUBLIC_APP_URL: "https://example.org/pcp/" });
  const { token } = await createSession(env);
  await sms(env, token);
  assert.ok(JSON.parse(calls[0].init.body).content.endsWith("https://example.org/pcp/#qp=" + token));
});

test("a provider failure becomes a 502 that points to the other ways to send, without leaking secrets", async (t) => {
  const failures = [
    [() => new Response(JSON.stringify({ message: "invalid key test-quo-key" }), { status: 401 }), /could not send the text/, "not_sent"],
    // A provider that broke or did not answer is not the same as "no": the text may have gone out.
    [() => new Response("upstream exploded", { status: 500 }), /so the text may not have been sent/, "uncertain"],
    [() => { throw new TypeError("fetch failed: test-quo-key"); }, /could not be reached, so the text may not have been sent/, "uncertain"]
  ];
  for (const [respond, wording, outcome] of failures) {
    stubFetch(t, respond);
    const logged = t.mock.method(console, "error", () => {});
    const env = makeEnv({ ...QUO_ENV });
    const { token } = await createSession(env);
    const res = await sms(env, token);
    assert.equal(res.status, 502);
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.ok, false);
    assert.equal(body.configured, true);
    assert.equal(body.outcome, outcome);
    assert.match(body.error, /Copy QP Link/);
    assert.match(body.error, wording);
    assert.ok(!text.includes("test-quo-key") && !text.includes(QP_PHONE));
    assert.equal(logged.mock.callCount(), 1, "the failure is logged once");
    const logLine = logged.mock.calls[0].arguments.join(" ");
    for (const secret of ["test-quo-key", QP_PHONE, token]) {
      assert.ok(!logLine.includes(secret), "the log must not hold " + secret);
    }
    t.mock.restoreAll();
  }
});

test("texts per session are capped so a link cannot be used to spam a number", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  for (let i = 1; i <= 5; i++) assert.equal((await sms(env, token)).status, 200, "send " + i);
  const blocked = await sms(env, token);
  assert.equal(blocked.status, 429);
  assert.deepEqual(await blocked.json(), { ok: false, error: "Too many texts were sent for this link. Use Copy QP Link instead." });
  assert.equal(calls.length, 5);
  assert.deepEqual(Object.keys(await meta(env, token)).sort(), [...META_KEYS, "ok"].sort(), "the send counter is not part of the session metadata");
});

test("#6 texts sent at the same moment cannot share a slot: twelve at once send exactly five", async (t) => {
  // The provider answers slowly, so every request is in flight before any of them finishes.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = stubFetch(t, async () => {
    await gate;
    return new Response("{}", { status: 202 });
  });
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  const pending = Array.from({ length: 12 }, () => sms(env, token));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 5, "only five requests ever reached the provider");
  assert.equal((await readSession(env, token)).sms.reserved, 5, "the slots were taken before anything was sent");
  release();
  const statuses = (await Promise.all(pending)).map((res) => res.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429, 429, 429, 429, 429, 429, 429]);
  assert.equal(calls.length, 5);
  assert.equal((await sms(env, token)).status, 429);
});

test("a send the provider refused does not count toward the per-session cap", async (t) => {
  let fail = true;
  const calls = stubFetch(t, () => (fail ? new Response("nope", { status: 400 }) : new Response("{}", { status: 202 })));
  t.mock.method(console, "error", () => {});
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  for (let i = 0; i < 6; i++) assert.equal((await sms(env, token)).status, 502);
  assert.equal((await readSession(env, token)).sms.reserved, 0, "each refused send gave its slot back");
  fail = false;
  assert.equal((await sms(env, token)).status, 200);
  assert.equal(calls.length, 7);
});

test("#6 a send with no answer keeps its slot, because the text may have gone out", async (t) => {
  const calls = stubFetch(t, () => { throw new TypeError("network down"); });
  t.mock.method(console, "error", () => {});
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  for (let i = 0; i < 5; i++) assert.equal((await sms(env, token)).status, 502);
  assert.equal((await readSession(env, token)).sms.reserved, 5);
  assert.equal((await sms(env, token)).status, 429, "five unanswered sends use up the link's allowance");
  assert.equal(calls.length, 5);
});

test("#6 one daily allowance covers every link, counted per provider call and reset each UTC day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  let refuse = false;
  const calls = stubFetch(t, () => (refuse ? new Response("no", { status: 400 }) : new Response("{}", { status: 202 })));
  t.mock.method(console, "error", () => {});
  const env = makeEnv({ ...QUO_ENV, SMS_DAILY_LIMIT: "4" });
  const day = new Date(T0).toISOString().slice(0, 10);
  const tokens = [];
  for (let i = 0; i < 6; i++) tokens.push((await createSession(env)).token);

  // Three links use three of the day's four calls. A refused send uses the fourth: it still reached the provider.
  for (let i = 0; i < 3; i++) assert.equal((await sms(env, tokens[i])).status, 200, "link " + i);
  refuse = true;
  assert.equal((await sms(env, tokens[3])).status, 502);
  refuse = false;
  assert.equal(calls.length, 4);
  assert.equal(env.SESSION_STATE.storage("sms-day:" + day).peek("state").count, 4);

  // Making more links does not buy more texts, and nothing reaches the provider.
  for (const token of [tokens[4], tokens[5], tokens[0]]) {
    const blocked = await sms(env, token);
    assert.equal(blocked.status, 429, token);
    assert.deepEqual(await blocked.json(), {
      ok: false,
      error: "The daily limit for server texts was reached. Use Copy QP Link or the native Text Link to QP button."
    });
  }
  assert.equal(calls.length, 4);
  assert.equal((await readSession(env, tokens[4])).sms.reserved, 0, "a text stopped by the daily limit gives its link's slot back");
  assert.equal((await readSession(env, tokens[0])).sms.reserved, 1);

  // Just before midnight UTC it is still the same day. After midnight the allowance is new.
  t.mock.timers.setTime(Date.UTC(2026, 11, 21, 23, 59, 59));
  assert.equal((await sms(env, tokens[4])).status, 429);
  t.mock.timers.setTime(Date.UTC(2026, 11, 22, 0, 0, 1));
  assert.equal((await sms(env, tokens[4])).status, 200);
  assert.equal(calls.length, 5);
  // The old day's counter cleans itself up.
  assert.deepEqual(await env.SESSION_STATE.runAlarms(), ["sms-day:" + day]);
  assert.ok(!env.SESSION_STATE.names().includes("sms-day:" + day));
  assert.equal(env.SESSION_STATE.storage("sms-day:2026-12-22").peek("state").count, 1);
});

test("#6 SMS_DAILY_LIMIT defaults to 50 and is clamped to 1..500", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  // Unset: fifty calls go through on ten links, the fifty-first does not.
  const env = makeEnv({ ...QUO_ENV });
  for (let i = 0; i < 10; i++) {
    const { token } = await createSession(env);
    for (let j = 0; j < 5; j++) assert.equal((await sms(env, token)).status, 200);
  }
  const extra = await createSession(env);
  assert.equal((await sms(env, extra.token)).status, 429);
  assert.equal(calls.length, 50);

  for (const [configured, allowed] of [["0", 1], ["-3", 1], ["2", 2], ["not a number", 50]]) {
    const limited = makeEnv({ ...QUO_ENV, SMS_DAILY_LIMIT: configured });
    let sentOk = 0;
    for (let i = 0; i < Math.min(allowed, 3) + 1; i++) {
      const { token } = await createSession(limited);
      if ((await sms(limited, token)).status === 200) sentOk++;
    }
    assert.equal(sentOk, Math.min(allowed, 4), "SMS_DAILY_LIMIT=" + configured);
  }
  // 500 is the ceiling however high it is set.
  const high = makeEnv({ ...QUO_ENV, SMS_DAILY_LIMIT: "100000" });
  const day = new Date(T0).toISOString().slice(0, 10);
  const { token } = await createSession(high);
  assert.equal((await sms(high, token)).status, 200);
  const counter = high.SESSION_STATE.instance("sms-day:" + day);
  counter.state = { ...counter.state, count: 499 };
  assert.equal((await sms(high, token)).status, 200);
  assert.equal((await sms(high, token)).status, 429);
});

test("#9 sending the same text again with its operationId sends nothing and says so", async (t) => {
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token, qpUrl } = await createSession(env);
  const first = await sms(env, token, { to: QP_PHONE, operationId: OP_A });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, configured: true, provider: "quo", qpUrl });

  for (let i = 0; i < 3; i++) {
    const again = await sms(env, token, { to: QP_PHONE, operationId: OP_A });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { ok: true, configured: true, provider: "quo", qpUrl, repeated: true });
  }
  assert.equal(calls.length, 1, "one text, however many times the same try is sent");
  assert.equal((await readSession(env, token)).sms.reserved, 1);

  // A new try is a new text.
  assert.equal((await sms(env, token, { to: QP_PHONE, operationId: OP_B })).status, 200);
  assert.equal(calls.length, 2);
});

test("#9 a text with no answer from the provider is never sent twice by retrying the same try", async (t) => {
  let reachable = false;
  const calls = stubFetch(t, () => {
    if (!reachable) throw new TypeError("network down");
    return new Response("{}", { status: 202 });
  });
  t.mock.method(console, "error", () => {});
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  assert.equal((await sms(env, token, { to: QP_PHONE, operationId: OP_A })).status, 502);
  reachable = true;
  const again = await sms(env, token, { to: QP_PHONE, operationId: OP_A });
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), {
    ok: false,
    configured: true,
    error: "This text was already submitted and may have been sent, so it was not sent again. Use Copy QP Link or the native Text Link to QP button if it does not arrive.",
    status: "submitted",
    outcome: "uncertain"
  });
  assert.equal(calls.length, 1);
  assert.equal((await meta(env, token)).status, "awaiting_qp", "the link itself is untouched");

  // A try the provider refused outright can be retried under the same ID.
  t.mock.restoreAll();
  t.mock.method(console, "error", () => {});
  const env2 = makeEnv({ ...QUO_ENV });
  const other = await createSession(env2);
  let refuse = true;
  const calls2 = stubFetch(t, () => (refuse ? new Response("no", { status: 400 }) : new Response("{}", { status: 202 })));
  assert.equal((await sms(env2, other.token, { to: QP_PHONE, operationId: OP_A })).status, 502);
  refuse = false;
  assert.equal((await sms(env2, other.token, { to: QP_PHONE, operationId: OP_A })).status, 200);
  assert.equal(calls2.length, 2);
});

test("#9 once the provider has accepted a text, a bookkeeping failure never becomes an error that invites a second text", async (t) => {
  const calls = stubFetch(t);
  const logged = t.mock.method(console, "error", () => {});
  const env = makeEnv({ ...QUO_ENV });
  const { token, qpUrl } = await createSession(env);
  const restore = breakStateAction(env, "sms-settle");
  const res = await sms(env, token, { to: QP_PHONE, operationId: OP_A });
  restore();
  assert.equal(res.status, 200, "the text went out, so the answer is success");
  assert.deepEqual(await res.json(), { ok: true, configured: true, provider: "quo", qpUrl });
  assert.equal(logged.mock.callCount(), 1);
  const line = logged.mock.calls[0].arguments.join(" ");
  for (const secret of [QP_PHONE, token, "test-quo-key", OP_A]) assert.ok(!line.includes(secret), "the log must not hold " + secret);

  // The slot stays counted, and the same try still cannot send again.
  assert.equal((await readSession(env, token)).sms.reserved, 1);
  assert.equal((await sms(env, token, { to: QP_PHONE, operationId: OP_A })).status, 409);
  assert.equal(calls.length, 1);

  // The same without an operation ID: still 200.
  const restore2 = breakStateAction(env, "sms-settle");
  assert.equal((await sms(env, token)).status, 200);
  restore2();
  assert.equal(calls.length, 2);
});

test("an on-demand SMS recipient is never stored in KV or session state", async (t) => {
  stubFetch(t);
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  assert.equal((await sms(env, token, { to: "(555) 555-0100", operationId: OP_A })).status, 200);
  assert.equal((await complete(env, token)).status, 200);
  for (const name of env.SESSION_STATE.names()) {
    const stored = JSON.stringify(env.SESSION_STATE.storage(name).peek("state"));
    for (const digits of ["5555550100", "555-0100", "555) 555"]) assert.ok(!stored.includes(digits), name + " must not hold the number");
  }
  for (const key of env.SESSIONS.keys()) {
    assert.ok(!key.includes("5555550100"), key);
    assert.ok(!Buffer.from(env.SESSIONS.bytesOf(key)).includes("5555550100"), key);
  }
});

/* ----------------------------------------------------------------- misc */

test("an unexpected storage failure is a generic 500 that reveals nothing", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const env = makeEnv();
  env.SESSIONS.put = async () => { throw new Error("KV exploded with secret-detail"); };
  const res = await call(env, "POST", "/api/sessions", { json: { pdfBase64: CLIENT_B64 } });
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.equal(JSON.parse(text).ok, false);
  assert.ok(!text.includes("secret-detail"));
  assert.equal(logged.mock.callCount(), 1);
  assert.ok(!logged.mock.calls[0].arguments.join(" ").includes("secret-detail"));
  assertApiHeaders(res, "500");
});

test("a Durable Object that cannot answer is the same generic 500 on every route", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const env = makeEnv({ ...QUO_ENV });
  const { token } = await createSession(env);
  env.SESSION_STATE.get = () => ({
    async fetch() { throw new Error("durable object exploded with secret-detail " + token); }
  });
  const attempts = [
    await call(env, "GET", "/api/sessions/" + token),
    await call(env, "GET", "/api/sessions/" + token + "/pdf"),
    await complete(env, token),
    await sms(env, token),
    await create(env)
  ];
  for (const res of attempts) {
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { ok: false, error: "The signing service had a problem. Try again." });
    assert.ok(!text.includes("secret-detail") && !text.includes(token));
    assertApiHeaders(res, "500");
  }
  assert.equal(logged.mock.callCount(), attempts.length);
  for (const entry of logged.mock.calls) assert.ok(!entry.arguments.join(" ").includes("secret-detail"));
});

test("the test harness reads, seeds and drops sessions without going through the upload checks", async () => {
  const env = makeEnv();
  const token = "S".repeat(32);
  const state = await seedSession(env, token, { pdf: CLIENT, agencyName: "Welliance Care" });
  assert.equal(state.status, "awaiting_qp");
  assert.match(state.clientKey, /^pdf:client:S{32}:[0-9a-f-]{36}$/, "a key of its own, like the Worker's");
  assert.deepEqual(await readSession(env, token), state);
  assert.deepEqual(await clientPdfBytes(env, token), CLIENT);
  assert.equal(await completedPdfBytes(env, token), null);
  const found = await meta(env, token);
  assert.equal(found.status, "awaiting_qp");
  assert.equal(found.agencyName, "Welliance Care");
  assert.ok(Date.parse(found.expiresAt) - Date.now() > 3590 * 1000 && Date.parse(found.expiresAt) - Date.now() <= 3600 * 1000);
  assert.equal((await complete(env, token)).status, 200);
  assert.deepEqual(await completedPdfBytes(env, token), DUAL);

  // Seeding again starts the link over. Any bytes can be seeded, even ones a real upload would refuse.
  await seedSession(env, token, { pdf: fakePdf("not a page"), agencyName: "", ttlSeconds: 120 });
  assert.equal((await meta(env, token)).status, "awaiting_qp");
  assert.deepEqual(await clientPdfBytes(env, token), fakePdf("not a page"));
  assert.deepEqual(stagedKeys(env, token), []);

  await dropSession(env, token);
  assert.equal(await readSession(env, token), null);
  assert.equal(await clientPdfBytes(env, token), null);
  assert.equal((await call(env, "GET", "/api/sessions/" + token)).status, 404);
  assert.deepEqual(env.SESSIONS.keys(), []);
  assert.deepEqual(env.SESSION_STATE.names(), []);
  await dropSession(env, "Z".repeat(32));
});

test("SessionState is a plain class the Workers runtime can construct: constructor(ctx, env), fetch and alarm", () => {
  assert.equal(typeof SessionState, "function");
  assert.equal(SessionState.length, 2);
  assert.equal(typeof SessionState.prototype.fetch, "function");
  assert.equal(typeof SessionState.prototype.alarm, "function");
  assert.equal(Object.getPrototypeOf(SessionState.prototype), Object.prototype, "no base class, so nothing to import");
  assert.deepEqual(Object.keys(worker), ["fetch", "scheduled"]);
});

/* ---------------------------------------------------------------- config */

test("wrangler.toml binds KV and the Durable Object, and turns server texting on from the Quo 743 line", async () => {
  const { readFile } = await import("node:fs/promises");
  const toml = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
  const rows = toml.split(/\r?\n/).map((row) => row.trim());
  const line = (text) => assert.ok(rows.includes(text), "wrangler.toml is missing: " + text);
  line('name = "pcp-signature-sessions"');
  line('main = "src/index.js"');
  line('compatibility_date = "2026-01-01"');
  line("[[kv_namespaces]]");
  line('binding = "SESSIONS"');
  line('id = "fcf48147c2074acba082b94e670a47b6"');
  // The session authority: one SQLite-backed Durable Object class (the kind the Free plan allows).
  line("[[durable_objects.bindings]]");
  line('name = "SESSION_STATE"');
  line('class_name = "SessionState"');
  line("[[migrations]]");
  line('tag = "v1"');
  line('new_sqlite_classes = ["SessionState"]');
  assert.ok(!/new_classes\s*=/.test(toml.replace(/new_sqlite_classes/g, "")), "not the key-value backed kind");
  line("[vars]");
  line('PUBLIC_APP_URL = "https://garnertom6-del.github.io/pcp-signature-form/"');
  line('SESSION_TTL_SECONDS = "604800"');
  line('SMS_ENABLED = "true"');
  line('QUO_FROM_NUMBER = "+17432094763"');
  line('NOTIFY_PHONE = "+13365794224"');
  assert.ok(!/^\s*(QUO_API_KEY|TWILIO_AUTH_TOKEN|STAFF_API_KEY|RELAY_SECRET|FILING_KEY)\s*=/m.test(toml), "no secret is written in the file");
  line('SMS_DAILY_LIMIT = "50"');
  line('REMINDER_INTERVAL_HOURS = "24"');
  line('REMINDER_MAX_PER_SIGNER = "2"');
  line("[triggers]");
  line('crons = ["0 * * * *"]');
  assert.ok(rows.indexOf("[triggers]") > rows.indexOf("[vars]"), "[vars] keys must not fall under [triggers]");
  assert.ok(rows.indexOf("REMINDER_MAX_PER_SIGNER = \"2\"") < rows.indexOf("[triggers]"));
  assert.ok(/STAFF_API_KEY/.test(toml), "the staff secret is documented");
  assert.ok(!/(API_KEY|AUTH_TOKEN|ACCOUNT_SID)\s*=/.test(toml), "provider secrets never go in wrangler.toml");
  // Keys are sections in order: [vars] must not swallow the tables above it.
  assert.ok(rows.indexOf("[vars]") > rows.indexOf("[[migrations]]"));
});

/* =========================================================================
 * Verification pass. Each test below reproduces one finding first.
 * ========================================================================= */

/* --------------------------- H1 every creation try stages a copy of its own */

test("H1 two overlapping tries of one create: the try that fails never takes the winner's PDF with it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  // Both tries have their PDF in KV, two seconds apart, before either asks for
  // the link. The first try's "make the link" call then fails, and only after
  // that try has cleaned up does the second try's call run.
  const realPut = env.SESSIONS.put.bind(env.SESSIONS);
  let puts = 0;
  let secondStaged;
  let firstFinished;
  const bothStaged = new Promise((resolve) => { secondStaged = resolve; });
  const firstDone = new Promise((resolve) => { firstFinished = resolve; });
  env.SESSIONS.put = async (key, value, options) => {
    const turn = ++puts;
    if (turn === 2) t.mock.timers.setTime(T0 + 2000);
    await realPut(key, value, options);
    if (turn === 1) await bothStaged;
    if (turn === 2) {
      secondStaged();
      await firstDone;
    }
  };
  const restore = breakStateAction(env, "init");
  const tries = [create(env, { operationId: OP_A }), create(env, { operationId: OP_A })];
  await Promise.race(tries);
  firstFinished();
  const answers = await Promise.all(tries);
  restore();
  env.SESSIONS.put = realPut;
  assert.deepEqual(answers.map((res) => res.status).sort(), [201, 500]);
  const { token } = await answers.find((res) => res.status === 201).json();

  const found = await meta(env, token);
  assert.equal(found.status, "awaiting_qp");
  assert.equal(found.hasClientPdf, true);
  const stored = await pdfOf(env, token, "client");
  assert.equal(stored.status, 200, "the live link still has its client PDF");
  assert.deepEqual(stored.bytes, CLIENT);
  // Each try staged a copy under a key of its own, and the failed try removed only its own.
  const stagedUnder = env.SESSIONS.puts.map((put) => put.key);
  assert.equal(stagedUnder.length, 2);
  assert.notEqual(stagedUnder[0], stagedUnder[1], "no two tries ever write the same KV key");
  for (const key of stagedUnder) assert.match(key, /^pdf:client:[A-Za-z0-9_-]{32}:[0-9a-f-]{36}$/);
  assert.deepEqual(clientKeys(env, token), [(await readSession(env, token)).clientKey]);
  assert.deepEqual(env.SESSIONS.keys(), clientKeys(env, token), "nothing else is left in KV");
});

test("H1 a try that lost to another try of the same create is handed the winner's link and deletes only its own copy", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  // The first try stages its PDF and is held there. The second try stages its
  // own and makes the link. Then the first try's own call to make the link fails.
  const realPut = env.SESSIONS.put.bind(env.SESSIONS);
  let puts = 0;
  let otherFinished;
  const otherDone = new Promise((resolve) => { otherFinished = resolve; });
  env.SESSIONS.put = async (key, value, options) => {
    const turn = ++puts;
    await realPut(key, value, options);
    if (turn === 1) await otherDone;
  };
  const restore = breakStateAction(env, "init", { skip: 1 });
  const tries = [create(env, { operationId: OP_A }), create(env, { operationId: OP_A })];
  await Promise.race(tries);
  otherFinished();
  const answers = await Promise.all(tries);
  restore();
  env.SESSIONS.put = realPut;
  assert.deepEqual(answers.map((res) => res.status), [201, 201]);
  const [x, y] = await Promise.all(answers.map((res) => res.json()));
  assert.deepEqual(x, y, "both tries are answered with the one link");
  const session = await readSession(env, x.token);
  assert.deepEqual(clientKeys(env, x.token), [session.clientKey], "the loser's copy is gone and the winner's is untouched");
  const stored = await pdfOf(env, x.token, "client");
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.bytes, CLIENT);
});

test("H1 a create whose link call is still on its way is settled before its PDF is touched", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const hold = breakStateAction(env, "init", { late: true });
  const failed = await create(env, { operationId: OP_A });
  assert.equal(failed.status, 500);
  const claimed = env.SESSION_STATE.storage("create:" + OP_A).peek("state").token;
  assert.deepEqual(env.SESSIONS.keys(), [], "the authority refused that try for good, so its copy could be deleted");
  // The call arrives after the Worker gave up on it. It must not make a link whose PDF is gone.
  await hold.deliver();
  hold();
  assert.equal((await call(env, "GET", "/api/sessions/" + claimed)).status, 404, "the late call was refused");

  // The retry of the same try ends with one working link.
  const retry = await create(env, { operationId: OP_A });
  assert.equal(retry.status, 201);
  const made = await retry.json();
  assert.equal(made.token, claimed);
  const stored = await pdfOf(env, made.token, "client");
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.bytes, CLIENT);
  assert.deepEqual(clientKeys(env, made.token), [(await readSession(env, made.token)).clientKey]);

  // If the authority cannot be asked at all, nothing confirms the copy is safe
  // to delete. It stays, bounded by its KV expiration, and the late call still
  // makes a link that works.
  const env2 = makeEnv();
  const hold2 = breakStateAction(env2, "init", { late: true });
  const noCancel = breakStateAction(env2, "cancel");
  const failed2 = await create(env2, { operationId: OP_A });
  noCancel();
  assert.equal(failed2.status, 500);
  const claim2 = env2.SESSION_STATE.storage("create:" + OP_A).peek("state");
  const kept = clientKeys(env2, claim2.token);
  assert.equal(kept.length, 1, "kept, because nothing confirmed it could go");
  assert.equal(env2.SESSIONS.expirationOf(kept[0]), Math.ceil(Date.parse(claim2.expiresAt) / 1000), "and it still ends with the link");
  await hold2.deliver();
  hold2();
  assert.equal((await meta(env2, claim2.token)).status, "awaiting_qp");
  assert.deepEqual((await pdfOf(env2, claim2.token, "client")).bytes, CLIENT);
  assert.deepEqual(await (await create(env2, { operationId: OP_A })).json(), {
    ok: true,
    token: claim2.token,
    qpUrl: APP_URL + "#qp=" + claim2.token,
    status: "awaiting_qp",
    includeQp: true,
    includeNp: false,
    agencyName: "Welliance Care",
    createdAt: claim2.createdAt,
    expiresAt: claim2.expiresAt
  });
  assert.deepEqual(clientKeys(env2, claim2.token), kept, "the retry stored nothing more");
});

/* ------------------------------ M7 a staged copy is only deleted once it lost */

test("M7 a finish whose vote is still on its way is settled before its staged copy is touched", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const { token, expiresAt } = await createSession(env);
  const hold = breakStateAction(env, "complete", { late: true });
  const failed = await complete(env, token, { operationId: OP_A, agencyName: "Welliance Care Inc." });
  assert.equal(failed.status, 500);
  assert.deepEqual(stagedKeys(env, token), [], "the authority refused that copy for good, so it could be deleted");
  // The vote arrives after the Worker gave up on it.
  const [answer] = await hold.deliver();
  hold();
  assert.equal(answer.outcome, "cancelled");
  const after = await meta(env, token);
  assert.equal(after.status, "awaiting_qp", "a refused vote cannot complete the link");
  assert.equal(after.agencyName, "Welliance Care");
  assert.equal((await pdfOf(env, token, "completed")).status, 404);

  // The same try again is saved and can be downloaded.
  const retry = await complete(env, token, { operationId: OP_A, agencyName: "Welliance Care Inc." });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).agencyName, "Welliance Care Inc.");
  const saved = await pdfOf(env, token, "completed");
  assert.equal(saved.status, 200, "a completed link always has its PDF");
  assert.deepEqual(saved.bytes, DUAL);
  assert.equal(stagedKeys(env, token).length, 1);

  // If the authority cannot be asked at all, the copy stays where it is,
  // bounded by the link's own expiration, and a late vote for it still works.
  const other = await createSession(env);
  const hold2 = breakStateAction(env, "complete", { late: true });
  const noCancel = breakStateAction(env, "cancel");
  const failed2 = await complete(env, other.token, { operationId: OP_B });
  noCancel();
  assert.equal(failed2.status, 500);
  const kept = stagedKeys(env, other.token);
  assert.equal(kept.length, 1, "kept, because nothing confirmed it could go");
  assert.equal(env.SESSIONS.expirationOf(kept[0]), Date.parse(expiresAt) / 1000);
  assert.equal((await hold2.deliver())[0].outcome, "won");
  hold2();
  assert.equal((await meta(env, other.token)).status, "completed");
  assert.deepEqual((await pdfOf(env, other.token, "completed")).bytes, DUAL);
  const again = await complete(env, other.token, { operationId: OP_B });
  assert.equal(again.status, 200, "and the QP's retry is told it was saved");
  assert.deepEqual(stagedKeys(env, other.token), kept);
});

test("M7 a vote that was counted while the Worker was giving up on it is still the winner", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const { token } = await createSession(env);
  // The answer is lost, the vote lands, and only then does the Worker ask to cancel.
  const restore = breakStateAction(env, "complete", { landed: true });
  const res = await complete(env, token, { operationId: OP_A });
  restore();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, "completed");
  assert.deepEqual((await pdfOf(env, token, "completed")).bytes, DUAL);

  // A try that gave up after a rival had already won deletes its own copy and is told who won.
  const other = await createSession(env);
  assert.equal((await complete(env, other.token, { pdfBase64: toBase64(DUAL_RIVAL) })).status, 200);
  const rivalKey = (await readSession(env, other.token)).completedKey;
  // The page was read as awaiting a moment before the rival won, so this try staged its copy as well.
  const realGet = env.SESSION_STATE.get.bind(env.SESSION_STATE);
  let reads = 0;
  env.SESSION_STATE.get = (id) => {
    const stub = realGet(id);
    return {
      async fetch(url, init) {
        if (String(url).endsWith("/read") && ++reads === 1) {
          const answer = await (await stub.fetch(url, init)).json();
          const stale = { ...answer.state, status: "awaiting_qp", completedKey: null, hasCompletedPdf: false, completedAt: null };
          return new Response(JSON.stringify({ state: stale }), { headers: { "Content-Type": "application/json" } });
        }
        if (String(url).endsWith("/complete")) throw new Error("synthetic durable object failure");
        return stub.fetch(url, init);
      }
    };
  };
  const late = await complete(env, other.token, { operationId: OP_B });
  env.SESSION_STATE.get = realGet;
  assert.equal(late.status, 409);
  assert.deepEqual(stagedKeys(env, other.token), [rivalKey], "only the loser's own copy was deleted");
  assert.deepEqual((await pdfOf(env, other.token, "completed")).bytes, DUAL_RIVAL);
});

test("M7 a losing copy that could not be deleted is only an orphan that ends with the link", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const { token, expiresAt } = await createSession(env);
  const ends = Date.parse(expiresAt);
  const realDelete = env.SESSIONS.delete;
  env.SESSIONS.delete = async () => { throw new Error("synthetic KV delete failure"); };
  const answers = await Promise.all([
    complete(env, token, { agencyName: "Agency of the first QP" }),
    complete(env, token, { pdfBase64: toBase64(DUAL_RIVAL), agencyName: "Agency of the second QP" })
  ]);
  env.SESSIONS.delete = realDelete;
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 409]);
  const staged = stagedKeys(env, token);
  assert.equal(staged.length, 2, "the losing copy could not be deleted");
  for (const key of staged) assert.equal(env.SESSIONS.expirationOf(key), ends / 1000, "every staged copy carries the link's expiration");
  // The link names the winner, and the orphan cannot be reached through it.
  const session = await readSession(env, token);
  assert.ok(staged.includes(session.completedKey));
  const winnerBytes = answers[0].status === 200 ? DUAL : DUAL_RIVAL;
  assert.deepEqual((await pdfOf(env, token, "completed")).bytes, winnerBytes);
  // At the link's end KV drops the orphan with everything else.
  t.mock.timers.setTime(ends);
  assert.deepEqual(env.SESSIONS.keys(), []);
});

test("M7 a given-up copy whose delete failed is still named by the authority, and the cleanup alarm removes it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  // A KV clock that never moves, so only the alarm can delete anything.
  const env = makeEnv({ SESSIONS: createMemoryKV({ now: () => T0 }) });
  const { token, expiresAt } = await createSession(env);
  const realDelete = env.SESSIONS.delete;
  env.SESSIONS.delete = async () => { throw new Error("synthetic KV delete failure"); };

  // A finish that gave up: refused for good, but its copy could not be deleted.
  let restore = breakStateAction(env, "complete");
  assert.equal((await complete(env, token)).status, 500);
  restore();
  const stuck = stagedKeys(env, token);
  assert.equal(stuck.length, 1);
  assert.deepEqual((await readSession(env, token)).cancelled, stuck, "the link remembers the copy it refused");
  assert.equal((await meta(env, token)).status, "awaiting_qp");

  // The same for a try at making a link.
  restore = breakStateAction(env, "init");
  assert.equal((await create(env, { operationId: OP_A })).status, 500);
  restore();
  const claimed = env.SESSION_STATE.storage("create:" + OP_A).peek("state").token;
  const voided = env.SESSION_STATE.storage("session:" + claimed).peek("state");
  assert.equal(voided.kind, "void");
  assert.deepEqual(voided.keys, clientKeys(env, claimed));
  assert.equal(voided.keys.length, 1);
  env.SESSIONS.delete = realDelete;

  t.mock.timers.setTime(Date.parse(expiresAt));
  await env.SESSION_STATE.runAlarms();
  assert.deepEqual(env.SESSIONS.keys(), [], "the alarm deleted every copy a state still named");
  assert.deepEqual(env.SESSION_STATE.names(), []);
});

test("M7 when too many given-up copies are remembered already, one more is kept rather than guessed about", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const { token, expiresAt } = await createSession(env);
  const name = "session:" + token;
  const cancel = (suffix) => askState(env, name, "cancel", {
    expectedStatus: "awaiting_qp", key: "pdf:completed:" + token + ":" + suffix
  });
  for (let i = 0; i < 16; i++) {
    assert.equal((await cancel("gone-" + i)).outcome, "cancelled");
  }
  assert.equal((await cancel("gone-3")).outcome, "cancelled", "asking twice is the same answer");
  assert.equal((await cancel("one-more")).outcome, "busy");
  assert.equal((await readSession(env, token)).cancelled.length, 16);

  const hold = breakStateAction(env, "complete", { late: true });
  assert.equal((await complete(env, token, { operationId: OP_A })).status, 500);
  const kept = stagedKeys(env, token);
  assert.equal(kept.length, 1, "nothing confirmed it could go, so it stays");
  assert.equal(env.SESSIONS.expirationOf(kept[0]), Date.parse(expiresAt) / 1000);
  // Its late vote is therefore still good.
  assert.equal((await hold.deliver())[0].outcome, "won");
  hold();
  assert.deepEqual((await pdfOf(env, token, "completed")).bytes, DUAL);
  assert.equal((await readSession(env, token)).cancelled, undefined, "a completed link has no use for the list");
});

/* ----------------------------------- M1 state and cleanup alarm go together */

test("M1 a link is never stored without its cleanup alarm", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  // A KV clock that never moves, so only the alarm can delete anything.
  const env = makeEnv({ SESSIONS: createMemoryKV({ now: () => T0 }) });
  const alarmedOrEmpty = () => {
    for (const name of env.SESSION_STATE.names()) {
      const storage = env.SESSION_STATE.storage(name);
      if (storage.peek("state")) assert.notEqual(storage.alarmTime(), null, name + " is stored, so it has an alarm");
    }
  };
  // The alarm cannot be registered while the first link is being made.
  const restore = breakStorage(env, /^session:/, "setAlarm");
  const first = await create(env, { operationId: OP_A });
  restore();
  alarmedOrEmpty();
  if (first.status !== 201) {
    const retry = await create(env, { operationId: OP_A });
    assert.equal(retry.status, 201, "the same try again makes the link");
  }
  const { token } = env.SESSION_STATE.storage("create:" + OP_A).peek("state");
  assert.equal((await meta(env, token)).status, "awaiting_qp");
  alarmedOrEmpty();
  assert.equal(env.SESSION_STATE.storage("session:" + token).alarmTime(), T0 + 7 * DAY_MS);

  // The same for the record of the operation and for the day's text counter.
  for (const [pattern, run] of [
    [/^create:/, () => askState(env, "create:" + OP_B, "claim", {
      token: "claim-token", digest: "d", createdAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + DAY_MS).toISOString()
    })],
    [/^sms-day:/, () => askState(env, "sms-day:2026-12-21", "count", { limit: 3, day: "2026-12-21" })]
  ]) {
    const undo = breakStorage(env, pattern, "setAlarm");
    await assert.rejects(run(), undefined, String(pattern));
    undo();
    alarmedOrEmpty();
    await run();
    alarmedOrEmpty();
  }

  // At the deadline the alarm clears every trace.
  t.mock.timers.setTime(T0 + 7 * DAY_MS);
  await env.SESSION_STATE.runAlarms();
  assert.deepEqual(env.SESSION_STATE.names(), [], "no state is left behind without an alarm");
  assert.deepEqual(env.SESSIONS.keys(), []);
});

test("M1 a stored link that has lost its alarm gets it back the next time it is touched", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv({ SESSIONS: createMemoryKV({ now: () => T0 }) });
  const { token, expiresAt } = await createSession(env);
  const name = "session:" + token;
  const storage = env.SESSION_STATE.storage(name);
  storage.takeAlarm();
  assert.equal(storage.alarmTime(), null);
  assert.equal((await meta(env, token)).status, "awaiting_qp");
  assert.equal(storage.alarmTime(), Date.parse(expiresAt), "a read repaired it");
  // The same after the Durable Object was evicted, and when the first touch comes after the deadline.
  storage.takeAlarm();
  env.SESSION_STATE.evict(name);
  t.mock.timers.setTime(Date.parse(expiresAt) + 5000);
  assert.equal((await call(env, "GET", "/api/sessions/" + token)).status, 404);
  assert.equal(storage.alarmTime(), Date.parse(expiresAt), "an expired link gets an alarm that is already due");
  assert.deepEqual(await env.SESSION_STATE.runAlarms(), [name]);
  assert.deepEqual(env.SESSION_STATE.names(), []);
  assert.deepEqual(env.SESSIONS.keys(), []);
});

test("M1 cleanup finishes even when a late text settlement lands while it is deleting the PDFs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv({ SESSIONS: createMemoryKV({ now: () => T0 }) });
  const { token, expiresAt } = await createSession(env);
  const name = "session:" + token;
  assert.equal((await askState(env, name, "sms-reserve", { operationId: OP_A, max: 5 })).outcome, "reserved");
  const storage = env.SESSION_STATE.storage(name);

  // Once the link is over, a settlement changes nothing.
  t.mock.timers.setTime(Date.parse(expiresAt));
  const before = storage.peek("state");
  await askState(env, name, "sms-settle", { operationId: OP_A, result: "sent" });
  await askState(env, name, "sms-settle", { operationId: OP_A, result: "rejected" });
  assert.deepEqual(storage.peek("state"), before, "an expired link is not rewritten");

  // The provider's answer comes back while the alarm is deleting the PDF.
  const realDelete = env.SESSIONS.delete;
  let settled = false;
  env.SESSIONS.delete = async (key) => {
    await realDelete(key);
    if (settled) return;
    settled = true;
    await askState(env, name, "sms-settle", { operationId: OP_A, result: "sent" });
    // Even a change to the expired state must not stop the cleanup.
    const instance = env.SESSION_STATE.instance(name);
    instance.state = { ...instance.state };
  };
  assert.deepEqual(await env.SESSION_STATE.runAlarms(), [name]);
  env.SESSIONS.delete = realDelete;
  assert.equal(settled, true);
  assert.deepEqual(env.SESSION_STATE.names(), [], "the state is gone: nothing is left stored without an alarm");
  assert.deepEqual(env.SESSIONS.keys(), []);
  // Running the cleanup again is harmless.
  await env.SESSION_STATE.instance(name).alarm();
  assert.deepEqual(env.SESSION_STATE.names(), []);
});

/* ------------------------- M2 a link never outlives the claim that made it */

test("M2 a create finished by a later retry keeps the times its first try claimed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const realPut = env.SESSIONS.put;
  env.SESSIONS.put = async () => { throw new Error("synthetic KV failure"); };
  assert.equal((await create(env, { operationId: OP_A })).status, 500);
  env.SESSIONS.put = realPut;

  // Ten minutes later the same try is sent again.
  t.mock.timers.setTime(T0 + 10 * 60 * 1000);
  const retry = await create(env, { operationId: OP_A });
  assert.equal(retry.status, 201);
  const made = await retry.json();
  assert.equal(made.createdAt, new Date(T0).toISOString(), "the link dates from the first try");
  assert.equal(made.expiresAt, new Date(T0 + 7 * DAY_MS).toISOString(), "and ends when that try's claim ends");
  const claim = env.SESSION_STATE.storage("create:" + OP_A).peek("state");
  assert.equal(claim.token, made.token);
  assert.equal(claim.expiresAt, made.expiresAt);
  const session = await readSession(env, made.token);
  assert.equal(session.expiresAt, claim.expiresAt);
  assert.equal(env.SESSIONS.expirationOf(session.clientKey), Date.parse(claim.expiresAt) / 1000);
  assert.equal(env.SESSION_STATE.storage("session:" + made.token).alarmTime(), Date.parse(claim.expiresAt));

  // Right up to the end the same try is the same link. After it, the link is gone too:
  // there is never a moment when the operation could make a second live link.
  t.mock.timers.setTime(T0 + 7 * DAY_MS - 61 * 1000);
  assert.deepEqual(await (await create(env, { operationId: OP_A })).json(), made);
  t.mock.timers.setTime(T0 + 7 * DAY_MS);
  assert.equal((await call(env, "GET", "/api/sessions/" + made.token)).status, 404, "the link ended with its claim");
  const fresh = await create(env, { operationId: OP_A });
  assert.equal(fresh.status, 201);
  const next = await fresh.json();
  assert.notEqual(next.token, made.token);
  assert.equal(next.expiresAt, new Date(T0 + 14 * DAY_MS).toISOString());
});

test("M2 a claim with less than a minute left is spent: the retry starts over instead of storing a PDF that cannot be kept", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const realPut = env.SESSIONS.put;
  env.SESSIONS.put = async () => { throw new Error("synthetic KV failure"); };
  assert.equal((await create(env, { operationId: OP_A })).status, 500);
  env.SESSIONS.put = realPut;
  const spent = env.SESSION_STATE.storage("create:" + OP_A).peek("state");

  t.mock.timers.setTime(T0 + 7 * DAY_MS - 30 * 1000);
  const retry = await create(env, { operationId: OP_A });
  assert.equal(retry.status, 201);
  const made = await retry.json();
  assert.notEqual(made.token, spent.token);
  assert.equal(made.createdAt, new Date(T0 + 7 * DAY_MS - 30 * 1000).toISOString());
  assert.equal(made.expiresAt, new Date(T0 + 14 * DAY_MS - 30 * 1000).toISOString());
  const session = await readSession(env, made.token);
  assert.equal(env.SESSIONS.expirationOf(session.clientKey), Date.parse(made.expiresAt) / 1000, "the PDF is kept exactly as long as the link");
  assert.deepEqual(await (await create(env, { operationId: OP_A })).json(), made, "and the new claim holds from here on");

  // A link that does exist is still the answer in its own last minute: the same try never makes a second live link.
  const env2 = makeEnv();
  t.mock.timers.setTime(T0);
  const first = await (await create(env2, { operationId: OP_B })).json();
  t.mock.timers.setTime(T0 + 7 * DAY_MS - 30 * 1000);
  const late = await create(env2, { operationId: OP_B });
  assert.equal(late.status, 201);
  assert.deepEqual(await late.json(), first, "the link it made, not a new one");
  assert.deepEqual(env2.SESSION_STATE.names(), ["create:" + OP_B, "session:" + first.token]);
  assert.equal(env2.SESSIONS.puts.length, 1);
  // Once it is over, the operation is free again.
  t.mock.timers.setTime(T0 + 7 * DAY_MS);
  const after = await (await create(env2, { operationId: OP_B })).json();
  assert.notEqual(after.token, first.token);
  assert.equal((await call(env2, "GET", "/api/sessions/" + first.token)).status, 404);
});

test("M2 a last-minute renewal retires the old token before a delayed init can make a second live link", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  const retry = () => create(env, { operationId: OP_A });
  const claim = () => env.SESSION_STATE.storage("create:" + OP_A).peek("state");
  t.mock.method(env.SESSIONS, "put", async () => { throw new Error("synthetic KV failure"); }, { times: 1 });
  assert.equal((await retry()).status, 500);
  const { token: oldToken, expiresAt } = claim();
  const oldName = "session:" + oldToken;

  // A has put its copy in KV, but has yet to reach the session authority.
  let held, release;
  const waiting = new Promise((resolve) => { held = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const get = env.SESSION_STATE.get.bind(env.SESSION_STATE);
  t.mock.method(env.SESSION_STATE, "get", (id) => {
    const stub = get(id);
    if (id.name !== oldName) return stub;
    return {
      async fetch(url, init) {
        if (String(url).endsWith("/init")) {
          held();
          await gate;
        }
        return stub.fetch(url, init);
      }
    };
  });
  t.mock.timers.setTime(Date.parse(expiresAt) - 61_000);
  const delayed = retry();
  await waiting;
  assert.equal(clientKeys(env, oldToken).length, 1);

  // B crosses the renewal boundary. Without a confirmed retirement it must
  // leave the old claim in place. Once retired, the replacement can go live.
  t.mock.timers.setTime(Date.parse(expiresAt) - 59_000);
  const restore = breakStateAction(env, "retire");
  assert.equal((await retry()).status, 500);
  restore();
  assert.equal(claim().token, oldToken);
  const renewed = await retry();
  assert.equal(renewed.status, 201);
  const winner = await renewed.json();
  assert.notEqual(winner.token, oldToken);
  assert.equal(claim().token, winner.token);
  env.SESSION_STATE.evict(oldName);
  release();
  assert.equal((await delayed).status, 409);
  assert.equal(await readSession(env, oldToken), null);
  assert.equal((await pdfOf(env, oldToken, "client")).status, 404);
  assert.deepEqual((await pdfOf(env, winner.token, "client")).bytes, CLIENT);
  assert.deepEqual(await (await retry()).json(), winner);
  assert.deepEqual(env.SESSIONS.keys(), clientKeys(env, winner.token), "the delayed copy was discarded");
});

test("M2 an init winning between a stale read and retirement keeps its original link", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const original = await createSession(env, { operationId: OP_A });
  t.mock.timers.setTime(Date.parse(original.expiresAt) - 59_000);
  const get = env.SESSION_STATE.get.bind(env.SESSION_STATE);
  let stale = true;
  let retirements = 0;
  t.mock.method(env.SESSION_STATE, "get", (id) => {
    const stub = get(id);
    if (id.name !== "session:" + original.token) return stub;
    return {
      async fetch(url, init) {
        // Simulate the last read before the original init committed.
        if (stale && String(url).endsWith("/read")) {
          stale = false;
          return Response.json({ state: null });
        }
        if (String(url).endsWith("/retire")) retirements++;
        return stub.fetch(url, init);
      }
    };
  });
  assert.deepEqual(await createSession(env, { operationId: OP_A }), original);
  assert.equal(retirements, 1);
  assert.equal(env.SESSIONS.puts.length, 1);
  assert.deepEqual((await pdfOf(env, original.token, "client")).bytes, CLIENT);
});

test("M2 a second renewal cannot rely on an uncommitted retirement that later fails", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv();
  const name = "session:" + "T".repeat(32);
  const expiresAt = new Date(T0 + 59_000).toISOString();
  const storage = env.SESSION_STATE.storage(name);
  let failWrite;
  let started;
  const writing = new Promise((resolve) => { started = resolve; });
  t.mock.method(storage, "put", () => new Promise((resolve, reject) => {
    failWrite = () => reject(new Error("synthetic retirement failure"));
    started();
  }), { times: 1 });

  const first = askState(env, name, "retire", { expiresAt });
  await writing;
  const second = askState(env, name, "retire", { expiresAt });
  const results = Promise.allSettled([first, second]);
  await new Promise((resolve) => setImmediate(resolve));
  failWrite();
  assert.deepEqual((await results).map((answer) => answer.status), ["rejected", "rejected"]);
  assert.equal(storage.peek("state"), undefined);
  assert.equal((await askState(env, name, "retire", { expiresAt })).retired, true);
  assert.equal(storage.peek("state").retired, true);

  // The permanent protection after cleanup is the old init's own deadline.
  t.mock.timers.setTime(Date.parse(expiresAt));
  await env.SESSION_STATE.runAlarms();
  const late = await askState(env, name, "init", { session: { status: "awaiting_client", expiresAt } });
  assert.equal(late.outcome, "cancelled");
  assert.equal(storage.peek("state"), undefined);
});

/* ------------------------- M3 an operation ID belongs to one submission */

test("M3 a creation operationId belongs to one document: a different one under it is refused", async () => {
  const env = makeEnv();
  const first = await create(env, { operationId: OP_A });
  assert.equal(first.status, 201);
  const made = await first.json();

  const other = await create(env, { operationId: OP_A, pdfBase64: toBase64(OTHER_CLIENT) });
  assert.equal(other.status, 409);
  const body = await other.json();
  assert.deepEqual(Object.keys(body).sort(), ["code", "error", "ok"], "no token and no link for a document the link was not made for");
  assert.equal(body.ok, false);
  assert.equal(body.code, "operation_conflict");
  assert.match(body.error, /different/);

  // A changed agency name or file name is a different submission as well.
  for (const fields of [
    { agencyName: "A Different Agency" }, { filename: "another-name.pdf" }, { includeQp: false }, { includeNp: true },
    { qpPhone: QP_PHONE }, { npPhone: NP_PHONE }, { notifyPhone: NOTIFY_PHONE }, { notifyEmail: NOTIFY_EMAIL }
  ]) {
    const changed = await create(env, { operationId: OP_A, ...fields });
    assert.equal(changed.status, 409, JSON.stringify(fields));
    assert.equal((await changed.json()).code, "operation_conflict", JSON.stringify(fields));
  }
  // Spacing the service removes anyway is not a difference.
  assert.deepEqual(await (await create(env, { operationId: OP_A, agencyName: "  Welliance   Care " })).json(), made);
  assert.deepEqual(await (await create(env, { operationId: OP_A })).json(), made);

  // Only the first link exists, holding the first document.
  assert.deepEqual(env.SESSION_STATE.names(), ["create:" + OP_A, "session:" + made.token]);
  assert.equal(env.SESSIONS.keys().length, 1);
  assert.equal(env.SESSIONS.puts.length, 1, "a refused or repeated try stores nothing");
  assert.deepEqual(await clientPdfBytes(env, made.token), CLIENT);

  // Two different documents under one ID at the same moment: one link, one refusal.
  const env2 = makeEnv();
  const pair = await Promise.all([
    create(env2, { operationId: OP_B }),
    create(env2, { operationId: OP_B, pdfBase64: toBase64(OTHER_CLIENT) })
  ]);
  assert.deepEqual(pair.map((res) => res.status).sort(), [201, 409]);
  assert.equal(env2.SESSION_STATE.names().filter((name) => name.startsWith("session:")).length, 1);
  assert.equal(env2.SESSIONS.keys().length, 1);
});

test("M3 a completion operationId belongs to one document: a different one under it is told the link is completed", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const fields = { operationId: OP_A, agencyName: "Welliance Care Inc.", filename: "dual.pdf" };
  const first = await complete(env, token, fields);
  assert.equal(first.status, 200);
  const won = await first.json();
  const details = qpCompletionMeta(won, token);

  const changed = [
    ["another dual-signed PDF", { ...fields, pdfBase64: toBase64(DUAL_RIVAL) }],
    ["another agency name", { ...fields, agencyName: "Some Other Agency" }],
    ["another file name", { ...fields, filename: "renamed.pdf" }]
  ];
  for (const [label, submission] of changed) {
    const res = await complete(env, token, submission);
    assert.equal(res.status, 409, label);
    assert.deepEqual(await res.json(), { ...details, ok: false, error: ALREADY_COMPLETED }, label);
  }
  assert.deepEqual(await completedPdfBytes(env, token), DUAL, "the stored copy is the first submission");
  assert.deepEqual(await meta(env, token), details);

  // The very same submission is still answered 200.
  const again = await complete(env, token, fields);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), won);
  assert.equal(stagedKeys(env, token).length, 1);
  assert.deepEqual(Object.keys(await meta(env, token)).sort(), [...META_KEYS, "ok"].sort(), "the digest is not part of the public details");

  // Two different PDFs under one ID at the same moment: one is saved, the other is told so.
  const other = await createSession(env);
  const pair = await Promise.all([
    complete(env, other.token, { operationId: OP_B }),
    complete(env, other.token, { operationId: OP_B, pdfBase64: toBase64(DUAL_RIVAL) })
  ]);
  assert.deepEqual(pair.map((res) => res.status).sort(), [200, 409]);
  assert.equal(stagedKeys(env, other.token).length, 1);
});

/* -------------------------- M8 the largest client page can still be finished */

test("M8 a client PDF may be 9 MiB and a finished one 10 MiB, so the largest client page can still be finished", async () => {
  const env = makeEnv();
  const big = await paddedTo(CLIENT, 9 * MIB);
  assert.equal(big.byteLength, 9 * MIB);
  const atLimit = await call(env, "POST", "/api/sessions", { json: { pdfBase64: toBase64(big) } });
  assert.equal(atLimit.status, 201);
  const token = (await atLimit.json()).token;
  assert.deepEqual(await clientPdfBytes(env, token), big, "all 9 MiB are stored unchanged");

  // Section II makes the file bigger than any client PDF may be, and it is still saved.
  const finished = await dualSigned(big, "Jordan Quinn");
  assert.ok(finished.byteLength > 9 * MIB && finished.byteLength <= 10 * MIB, "the finished page is over the client limit");
  const done = await complete(env, token, { pdfBase64: toBase64(finished) });
  assert.equal(done.status, 200);
  assert.deepEqual(await completedPdfBytes(env, token), finished);

  // One byte over either limit is refused, and each stage names its own limit.
  const env2 = makeEnv();
  for (const size of [9 * MIB + 1, 10 * MIB, 16 * MIB]) {
    const over = await call(env2, "POST", "/api/sessions", { json: { pdfBase64: toBase64(fakePdf("big", size)) } });
    assert.equal(over.status, 413, "create " + size);
    assert.deepEqual(await over.json(), { ok: false, error: "The PDF is too large. The limit is 9 MB." });
  }
  assert.deepEqual(env2.SESSIONS.keys(), []);
  assert.deepEqual(env2.SESSION_STATE.names(), []);
  const waiting = await createSession(env2);
  for (const size of [10 * MIB + 1, 16 * MIB]) {
    const over = await complete(env2, waiting.token, { pdfBase64: toBase64(fakePdf("big", size)) });
    assert.equal(over.status, 413, "complete " + size);
    assert.deepEqual(await over.json(), { ok: false, error: "The PDF is too large. The limit is 10 MB." });
  }
  assert.equal((await meta(env2, waiting.token)).status, "awaiting_qp");
  // A body that announces itself as too large is refused before it is read.
  const announced = await call(env2, "POST", "/api/sessions", {
    json: { pdfBase64: CLIENT_B64 }, headers: { "Content-Length": String(13 * MIB) }
  });
  assert.equal(announced.status, 413);
  assert.deepEqual(await announced.json(), { ok: false, error: "The PDF is too large. The limit is 9 MB." });
});

/* ----------------------------------- M5 the day is decided where it is counted */

test("M5 a provider call counted against yesterday is never granted after midnight", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 21, 23, 59, 59) });
  const env = makeEnv();
  const day = "2026-12-21";
  const name = "sms-day:" + day;
  assert.deepEqual(await askState(env, name, "count", { limit: 1, day }), { granted: true });
  assert.deepEqual(await askState(env, name, "count", { limit: 1, day }), { granted: false });
  assert.equal(env.SESSION_STATE.storage(name).peek("state").expiresAt, "2026-12-22T00:00:00.000Z", "the counter sets its own end");

  // Midnight passes while three more requests for the old day are on their way.
  t.mock.timers.setTime(Date.UTC(2026, 11, 22, 0, 0, 1));
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await askState(env, name, "count", { limit: 1, day }), { granted: false, expired: true }, "late request " + i);
  }
  // A counter is never started for a day that is not today, in either direction.
  for (const wrong of ["2026-12-21", "2026-12-23", "", undefined]) {
    const answer = await askState(env, "sms-day:" + wrong, "count", { limit: 5, day: wrong });
    assert.deepEqual(answer, { granted: false, expired: true }, String(wrong));
    assert.equal(env.SESSION_STATE.storage("sms-day:" + wrong).peek("state")?.day === "2026-12-22", false);
  }
  assert.deepEqual(await askState(env, "sms-day:2026-12-22", "count", { limit: 1, day: "2026-12-22" }), { granted: true });
});

test("M5 a text that crosses midnight on its way to the counter is counted against the new day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 21, 23, 59, 59, 900) });
  const calls = stubFetch(t);
  const env = makeEnv({ ...QUO_ENV, SMS_DAILY_LIMIT: "1" });
  const tokens = [];
  for (let i = 0; i < 4; i++) tokens.push((await createSession(env)).token);
  assert.equal((await sms(env, tokens[0])).status, 200, "the 21st's one call");
  assert.equal((await sms(env, tokens[1])).status, 429);

  // The next text leaves the Worker before midnight and reaches the counter after it.
  const realGet = env.SESSION_STATE.get.bind(env.SESSION_STATE);
  env.SESSION_STATE.get = (id) => {
    if (id.name === "sms-day:2026-12-21") t.mock.timers.setTime(Date.UTC(2026, 11, 22, 0, 0, 0, 100));
    return realGet(id);
  };
  const crossed = await sms(env, tokens[2]);
  env.SESSION_STATE.get = realGet;
  assert.equal(crossed.status, 200, "it is the 22nd by the time it is counted");
  assert.equal(calls.length, 2);
  assert.equal(env.SESSION_STATE.storage("sms-day:2026-12-21").peek("state").count, 1, "yesterday's counter was not touched");
  assert.equal(env.SESSION_STATE.storage("sms-day:2026-12-22").peek("state").count, 1);
  // The 22nd's one call is used, so the next text that day is stopped.
  assert.equal((await sms(env, tokens[3])).status, 429);
  assert.equal(calls.length, 2);
  assert.equal((await readSession(env, tokens[3])).sms.reserved, 0);
});

/* ------------------------------ M4 a 502 says whether the text may have gone out */

test("M4 a 502 says whether the text may have gone out, and only a plain refusal frees the try to be sent again", async (t) => {
  const cases = [
    ["a 400 from the provider", () => new Response("no", { status: 400 }), "not_sent"],
    ["a 401 from the provider", () => new Response("no", { status: 401 }), "not_sent"],
    ["a 429 from the provider", () => new Response("slow down", { status: 429 }), "not_sent"],
    ["a 500 from the provider", () => new Response("upstream exploded", { status: 500 }), "uncertain"],
    ["a 503 from the provider", () => new Response("try later", { status: 503 }), "uncertain"],
    ["no answer from the provider", () => { throw new TypeError("network down"); }, "uncertain"]
  ];
  for (const [label, respond, outcome] of cases) {
    let fail = true;
    const calls = stubFetch(t, (url, init) => (fail ? respond(url, init) : new Response("{}", { status: 202 })));
    t.mock.method(console, "error", () => {});
    const env = makeEnv({ ...QUO_ENV });
    const { token } = await createSession(env);
    const res = await sms(env, token, { to: QP_PHONE, operationId: OP_A });
    assert.equal(res.status, 502, label);
    const body = await res.json();
    assert.equal(body.outcome, outcome, label);
    assert.deepEqual(Object.keys(body).sort(), ["configured", "error", "ok", "outcome"], label);
    assert.match(body.error, outcome === "uncertain" ? /may not have been sent/ : /could not send the text/, label);

    // The provider works again and the page sends the same try once more.
    fail = false;
    const again = await sms(env, token, { to: QP_PHONE, operationId: OP_A });
    if (outcome === "uncertain") {
      assert.equal((await readSession(env, token)).sms.reserved, 1, label + ": the slot stays taken");
      assert.equal(again.status, 409, label);
      const repeat = await again.json();
      assert.equal(repeat.status, "submitted", label);
      assert.equal(repeat.outcome, "uncertain", label);
      assert.equal(calls.length, 1, label + ": a text that may have gone out is not sent twice");
    } else {
      assert.equal(again.status, 200, label);
      assert.equal(calls.length, 2, label + ": a refused text can be sent again");
      assert.equal((await readSession(env, token)).sms.reserved, 1, label);
    }
    t.mock.restoreAll();
  }
});

/* =========================================================================
 * Phase 2: staff auth, staff list, 24-hour reminders, dashboard APIs.
 * Everything is synthetic: made-up names, +1555555xxxx numbers, test keys.
 * ========================================================================= */

const HOUR_MS = 60 * 60 * 1000;
const CLIENT_PHONE = "+15555550110";
const SYNTHETIC_NAME = "Synthetic Client";
// T0 is 10:00 AM EST (a normal send time). These are quiet in each zone.
const T_EST_9PM = Date.UTC(2026, 11, 22, 2, 0, 0);
const T_EDT_9PM = Date.UTC(2026, 6, 15, 1, 0, 0);

function staffEnv(overrides = {}) {
  return makeEnv({ STAFF_API_KEY: STAFF_KEY, ...overrides });
}

function staff(env, method, path, { json, key = STAFF_KEY, headers = {}, origin = PAGES_ORIGIN } = {}) {
  const auth = key === null ? {} : { Authorization: "Bearer " + key };
  return call(env, method, "/api/staff" + path, { json, origin, headers: { ...auth, ...headers } });
}

async function staffSessions(env) {
  const res = await staff(env, "GET", "/sessions");
  assert.equal(res.status, 200);
  return res.json();
}

/** An invitation for a synthetic client with a client phone. */
async function trackedInvite(env, fields = {}) {
  return createInvite(env, {
    prefill: { name: SYNTHETIC_NAME }, agencyName: "Sample Agency", clientPhone: CLIENT_PHONE, label: "ref-001", includeQp: true, ...fields
  });
}

function quoBodies(calls) {
  return calls.filter((c) => c.url === QUO_URL).map((c) => JSON.parse(c.init.body));
}

const CLIENT_REMINDER = "Friendly reminder: please sign your signature page — it only takes a minute.\n1. Tap the link below to open your form\n2. Draw your signature or tap Adopt Signature\n3. Tap Submit when done\n";
const QP_REMINDER = "Friendly reminder: a PCP signature page is ready for your Section II signature.\n";
const NP_REMINDER = "Friendly reminder: a PCP signature page is ready for your Section III (Service Order) signature.\n";

/* ------------------------------------------------------------ quiet hours */

test("isQuietHoursET: 9 PM to 8 AM Eastern, in both EST and EDT", () => {
  const at = (iso) => isQuietHoursET(Date.parse(iso));
  // EST (winter, UTC-5)
  assert.equal(at("2026-12-21T15:00:00Z"), false, "10:00 AM EST");
  assert.equal(at("2026-12-21T12:59:00Z"), true, "7:59 AM EST");
  assert.equal(at("2026-12-21T13:00:00Z"), false, "8:00 AM EST");
  assert.equal(at("2026-12-22T01:59:00Z"), false, "8:59 PM EST");
  assert.equal(at("2026-12-22T02:00:00Z"), true, "9:00 PM EST");
  assert.equal(at("2026-12-21T05:00:00Z"), true, "midnight EST (some runtimes say hour 24)");
  assert.equal(at("2026-12-21T17:00:00Z"), false, "noon EST");
  // EDT (summer, UTC-4)
  assert.equal(at("2026-07-15T00:59:00Z"), false, "8:59 PM EDT");
  assert.equal(at("2026-07-15T01:00:00Z"), true, "9:00 PM EDT");
  assert.equal(at("2026-07-15T11:59:00Z"), true, "7:59 AM EDT");
  assert.equal(at("2026-07-15T12:00:00Z"), false, "8:00 AM EDT");
  assert.equal(at("2026-07-15T04:00:00Z"), true, "midnight EDT");
  // The same UTC clock time differs between seasons: 01:30Z is quiet in July and in December.
  assert.equal(at("2026-12-21T01:30:00Z"), false, "8:30 PM EST");
  assert.equal(at("2026-07-15T01:30:00Z"), true, "9:30 PM EDT");
  assert.equal(typeof isQuietHoursET(), "boolean", "defaults to now");
});

/* ------------------------------------------------------------------ CORS */

test("a preflight allows the staff key headers", async () => {
  const res = await call(makeEnv(), "OPTIONS", "/api/staff/sessions", { headers: { "Access-Control-Request-Method": "GET" } });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Headers"), "Content-Type, Authorization, X-Staff-Key");
});

/* ------------------------------------------------------------- staff auth */

test("without STAFF_API_KEY every staff route answers 501, even with a key header", async () => {
  const env = makeEnv();
  const routes = [
    ["GET", "/sessions"], ["POST", "/batch-invites"], ["POST", "/sessions/" + "A".repeat(32) + "/remind"],
    ["POST", "/sessions/" + "A".repeat(32) + "/reminders"], ["POST", "/sessions/" + "A".repeat(32) + "/revoke"], ["GET", "/nothing"]
  ];
  for (const [method, path] of routes) {
    const res = await staff(env, method, path, { json: method === "POST" ? {} : undefined });
    assert.equal(res.status, 501, method + path);
    assert.deepEqual(await res.json(), { ok: false, error: "Staff dashboard is not configured.", code: "staff_not_configured" });
    assertApiHeaders(res, "staff 501");
  }
  assert.deepEqual(env.SESSION_STATE.names(), []);
});

test("a missing or wrong staff key is 401 and nothing is read or changed", async () => {
  const env = staffEnv();
  const wrong = [
    { key: null }, { key: "" }, { key: "wrong-key" }, { key: STAFF_KEY + "x" }, { key: STAFF_KEY.slice(0, -1) },
    { key: null, headers: { "X-Staff-Key": "wrong-key" } }, { key: null, headers: { "X-Staff-Key": "" } },
    { key: null, headers: { Authorization: "Basic " + STAFF_KEY } }, { key: null, headers: { Authorization: STAFF_KEY } }
  ];
  for (const options of wrong) {
    for (const [method, path] of [["GET", "/sessions"], ["POST", "/batch-invites"], ["POST", "/sessions/" + "A".repeat(32) + "/revoke"]]) {
      const res = await staff(env, method, path, { ...options, json: method === "POST" ? { items: [{}] } : undefined });
      assert.equal(res.status, 401, JSON.stringify(options) + method + path);
      assert.deepEqual(await res.json(), { ok: false, error: "Unauthorized.", code: "unauthorized" });
    }
  }
  assert.deepEqual(env.SESSION_STATE.names(), [], "nothing was created");
});

test("the staff key works as a Bearer token or as X-Staff-Key, and needs no Origin", async () => {
  const env = staffEnv();
  for (const options of [
    { key: STAFF_KEY },
    { key: null, headers: { "X-Staff-Key": STAFF_KEY } },
    { key: null, headers: { Authorization: "bearer " + STAFF_KEY } },
    { key: STAFF_KEY, origin: null },
    { key: null, headers: { "X-Staff-Key": STAFF_KEY }, origin: null }
  ]) {
    const res = await staff(env, "GET", "/sessions", options);
    assert.equal(res.status, 200, JSON.stringify(options));
  }
  const bad = await staff(env, "GET", "/sessions", { origin: "https://evil.example" });
  assert.equal(bad.status, 403, "a browser page from another origin is still refused");
  assert.equal(bad.headers.get("Access-Control-Allow-Origin"), null);
});

test("unknown staff routes and wrong methods are refused after the key is checked", async () => {
  const env = staffEnv();
  assert.equal((await staff(env, "GET", "/nothing")).status, 404);
  assert.equal((await staff(env, "POST", "/sessions", { json: {} })).status, 405);
  assert.equal((await staff(env, "GET", "/batch-invites")).status, 405);
  assert.equal((await staff(env, "GET", "/sessions/" + "A".repeat(32) + "/revoke")).status, 405);
  assert.equal((await staff(env, "POST", "/sessions/short/revoke", { json: {} })).status, 404);
});

/* ------------------------------------------------------ invites and index */

test("clientPhone and label are optional, validated, stored privately and never returned", async () => {
  const env = makeEnv();
  const made = await trackedInvite(env);
  assert.equal(JSON.stringify(made).includes(CLIENT_PHONE), false, "the create answer holds no number");
  const state = await readSession(env, made.token);
  assert.deepEqual(state.recipients, { client: CLIENT_PHONE });
  assert.equal(state.label, "ref-001");
  assert.equal(state.reminderPaused, false);
  assert.deepEqual(state.remindersSent, { client: 0, qp: 0, np: 0 });
  assert.equal(state.lastReminderAt, null);
  assert.equal(state.stageEnteredAt, state.createdAt);
  assert.equal(Date.parse(state.nextReminderAt), Date.parse(state.createdAt) + 24 * HOUR_MS);

  const publicRes = await call(env, "GET", "/api/sessions/" + made.token);
  const text = await publicRes.text();
  assert.equal(text.includes(CLIENT_PHONE), false, "the public read never shows the number");
  assert.equal(text.includes("ref-001"), false, "nor the label");
  assert.deepEqual(Object.keys(JSON.parse(text)).filter((key) => !META_KEYS.concat(["ok", "prefill"]).includes(key)), []);

  // Formats are normalized; blank is the same as absent; bad numbers are refused.
  const formatted = await createInvite(env, { clientPhone: "(555) 555-0111" });
  assert.deepEqual((await readSession(env, formatted.token)).recipients, { client: "+15555550111" });
  const blank = await createInvite(env, { clientPhone: "  ", label: "" });
  const blankState = await readSession(env, blank.token);
  assert.equal(blankState.recipients, undefined);
  assert.equal(blankState.label, undefined);
  for (const clientPhone of ["12345", "not a number", 5555550100, {}]) {
    const res = await invite(env, { clientPhone });
    assert.equal(res.status, 400, String(clientPhone));
  }
  assert.equal((await invite(env, { label: 5 })).status, 400);
  const long = await createInvite(env, { label: "L".repeat(80) });
  assert.equal((await readSession(env, long.token)).label, "L".repeat(40));
});

test("the client number is dropped from the link once the client has signed", async () => {
  const env = makeEnv();
  const made = await trackedInvite(env);
  assert.equal((await submitClient(env, made.token)).status, 200);
  assert.equal((await readSession(env, made.token)).recipients, undefined);
});

test("with no staff key and no recipient numbers nothing is registered in the staff list", async () => {
  const env = makeEnv();
  const made = await createInvite(env, { prefill: { name: SYNTHETIC_NAME } });
  assert.deepEqual(env.SESSION_STATE.names(), ["session:" + made.token]);
  assert.equal((await readSession(env, made.token)).staffToken, undefined);
  assert.equal((await readSession(env, made.token)).remindersSent, undefined);
});

test("a staff key, or any recipient number, registers the link in the staff list", async () => {
  for (const [label, overrides, fields] of [
    ["staff key", { STAFF_API_KEY: STAFF_KEY }, {}],
    ["client phone", {}, { clientPhone: CLIENT_PHONE }],
    ["qp phone", {}, { qpPhone: QP_PHONE }],
    ["np phone", {}, { npPhone: NP_PHONE }],
    ["notify phone", {}, { notifyPhone: NOTIFY_PHONE }]
  ]) {
    const env = makeEnv(overrides);
    const made = await createInvite(env, fields);
    const entries = await readStaffIndex(env);
    assert.deepEqual(entries.map((entry) => entry.token), [made.token], label);
    assert.ok(env.SESSION_STATE.names().includes("staff:index"), label);
  }
  // An uploaded Section I registers too.
  const env = staffEnv();
  const made = await createSession(env);
  const [entry] = await readStaffIndex(env);
  assert.equal(entry.token, made.token);
  assert.equal(entry.status, "awaiting_qp");
  assert.equal(entry.hasClientPdf, true);
  assert.ok(entry.clientSignedAt);
});

test("the staff list holds only non-private operational fields", async () => {
  const env = staffEnv();
  const made = await trackedInvite(env, { prefill: { name: SYNTHETIC_NAME, dob: "1990-01-01", medicaidId: "MID000000", recordNumber: "REC123" }, qpPhone: QP_PHONE, notifyPhone: NOTIFY_PHONE, notifyEmail: NOTIFY_EMAIL });
  const [entry] = await readStaffIndex(env);
  assert.deepEqual(Object.keys(entry).sort(), [
    "agencyName", "clientSignedAt", "completedAt", "createdAt", "expiresAt", "hasClientPdf", "hasCompletedPdf", "hasQpPdf",
    "hasRecipientForCurrentStage", "includeNp", "includeQp", "label", "lastReminderAt", "nextReminderAt", "npSignedAt",
    "qpSignedAt", "remindersSent", "reminderPaused", "revision", "revokedAt", "status", "token"
  ].sort());
  assert.equal(entry.token, made.token);
  assert.equal(entry.label, "ref-001");
  assert.equal(entry.agencyName, "Sample Agency");
  assert.equal(entry.hasRecipientForCurrentStage, true);
  const raw = rawStaffIndex(env);
  for (const secret of [CLIENT_PHONE, QP_PHONE, NOTIFY_PHONE, NOTIFY_EMAIL, SYNTHETIC_NAME, "1990-01-01", "MID000000", "REC123"]) {
    assert.equal(raw.includes(secret), false, "the staff list must not hold " + secret);
  }
  // Even a careless caller cannot put extra fields in: the store applies the whitelist again.
  const stub = env.SESSION_STATE.get(env.SESSION_STATE.idFromName("staff:index"));
  await stub.fetch("https://session-state/index-upsert", {
    method: "POST",
    body: JSON.stringify({ entry: { ...entry, phone: CLIENT_PHONE, prefill: { name: SYNTHETIC_NAME } } })
  });
  assert.equal(rawStaffIndex(env).includes(CLIENT_PHONE), false);
  assert.equal(rawStaffIndex(env).includes(SYNTHETIC_NAME), false);
});

test("hasRecipientForCurrentStage follows the stage the link is waiting on", async () => {
  const env = staffEnv();
  const made = await trackedInvite(env, { includeQp: true, includeNp: true, qpPhone: QP_PHONE });
  assert.equal((await readStaffIndex(env))[0].hasRecipientForCurrentStage, true, "client phone");
  assert.equal((await submitClient(env, made.token)).status, 200);
  assert.equal((await readStaffIndex(env))[0].hasRecipientForCurrentStage, true, "qp phone");
  assert.equal((await complete(env, made.token)).status, 200);
  const [entry] = await readStaffIndex(env);
  assert.equal(entry.status, "awaiting_np");
  assert.equal(entry.hasRecipientForCurrentStage, false, "no np phone");
  assert.ok(entry.qpSignedAt);
});

test("a stage change resets the reminder clock, completion stops it, and counters are kept per stage", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const made = await createInvite(env, { includeQp: true, includeNp: true });
  let state = await readSession(env, made.token);
  assert.equal(state.stageEnteredAt, new Date(T0).toISOString());
  t.mock.timers.setTime(T0 + 5 * HOUR_MS);
  assert.equal((await submitClient(env, made.token)).status, 200);
  state = await readSession(env, made.token);
  assert.equal(state.stageEnteredAt, new Date(T0 + 5 * HOUR_MS).toISOString());
  assert.equal(state.nextReminderAt, new Date(T0 + 29 * HOUR_MS).toISOString());
  assert.equal(state.clientSignedAt, new Date(T0 + 5 * HOUR_MS).toISOString());
  t.mock.timers.setTime(T0 + 6 * HOUR_MS);
  assert.equal((await complete(env, made.token)).status, 200);
  state = await readSession(env, made.token);
  assert.equal(state.status, "awaiting_np");
  assert.equal(state.nextReminderAt, new Date(T0 + 30 * HOUR_MS).toISOString());
  t.mock.timers.setTime(T0 + 7 * HOUR_MS);
  assert.equal((await completeNp(env, made.token, await npSigned(DUAL))).status, 200);
  state = await readSession(env, made.token);
  assert.equal(state.status, "completed");
  assert.equal(state.nextReminderAt, null);
  const [entry] = await readStaffIndex(env);
  assert.equal(entry.status, "completed");
  assert.equal(entry.nextReminderAt, null);
  assert.ok(entry.completedAt && entry.clientSignedAt && entry.qpSignedAt && entry.npSignedAt);
  assert.equal(entry.hasCompletedPdf, true);
});

test("the staff list is capped at 200 entries and prunes the oldest expired or revoked first", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const stub = env.SESSION_STATE.get(env.SESSION_STATE.idFromName("staff:index"));
  const upsert = (entry) => stub.fetch("https://session-state/index-upsert", { method: "POST", body: JSON.stringify({ entry }) });
  const entryAt = (n, extra = {}) => ({
    token: "T" + String(n).padStart(31, "0"), status: "awaiting_client",
    createdAt: new Date(T0 + n * 1000).toISOString(), expiresAt: new Date(T0 + 7 * DAY_MS).toISOString(), ...extra
  });
  await upsert(entryAt(0));                                   // oldest, but still open
  await upsert(entryAt(1, { status: "revoked" }));            // oldest inactive
  for (let n = 2; n <= 199; n++) await upsert(entryAt(n));
  assert.equal((await readStaffIndex(env)).length, 200);
  await upsert(entryAt(200));
  let tokens = (await readStaffIndex(env)).map((entry) => entry.token);
  assert.equal(tokens.length, 200);
  assert.ok(!tokens.includes(entryAt(1).token), "the oldest revoked entry went first");
  assert.ok(tokens.includes(entryAt(0).token), "an older open entry stays");
  await upsert(entryAt(201));
  tokens = (await readStaffIndex(env)).map((entry) => entry.token);
  assert.equal(tokens.length, 201, "open links are never evicted, so the list may pass the cap");
  assert.ok(tokens.includes(entryAt(0).token), "the oldest open entry stays");
  assert.ok(tokens.includes(entryAt(201).token), "the entry just written is never the one pruned");
  // An update of an existing entry replaces it rather than adding one.
  await upsert(entryAt(201, { status: "completed" }));
  assert.equal((await readStaffIndex(env)).length, 201);
  // Once a completed entry exists, it is the one pruned for room.
  await upsert(entryAt(202));
  tokens = (await readStaffIndex(env)).map((entry) => entry.token);
  assert.ok(!tokens.includes(entryAt(201).token), "the completed entry is pruned before any open one");
  assert.ok(tokens.includes(entryAt(0).token));
});

test("when a link expires, its alarm marks it expired in the staff list", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const open = await createInvite(env);
  const done = await createInvite(env, { includeQp: true });
  await submitClient(env, done.token);
  t.mock.timers.setTime(T0 + 7 * DAY_MS + 1000);
  await env.SESSION_STATE.runAlarms();
  const entries = Object.fromEntries((await readStaffIndex(env)).map((entry) => [entry.token, entry]));
  assert.equal(entries[open.token].status, "expired");
  assert.equal(entries[done.token].status, "expired", "an unfinished link that ran out is expired");
  assert.equal(await readSession(env, open.token), null);
  const list = await staffSessions(env);
  assert.deepEqual(list.sessions.map((row) => row.badge), ["Expired", "Expired"]);
  assert.ok(list.sessions.every((row) => row.activeUrl === null && row.clientUrl === null));
  // The list itself goes once every link in it is long gone.
  t.mock.timers.setTime(T0 + 9 * DAY_MS);
  await env.SESSION_STATE.runAlarms();
  assert.deepEqual(env.SESSION_STATE.names(), []);
});

test("a completed link that expires stays Completed in the staff list", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const made = await createInvite(env, { includeQp: false });
  assert.equal((await submitClient(env, made.token)).status, 200);
  t.mock.timers.setTime(T0 + 7 * DAY_MS + 1000);
  await env.SESSION_STATE.runAlarms();
  assert.equal((await staffSessions(env)).sessions[0].badge, "Completed");
});

/* ------------------------------------------------------------- staff list */

test("GET /api/staff/sessions gives badges, stages and links, newest first", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv({ SMS_ENABLED: "true", ...QUO_KEYS, REMINDER_INTERVAL_HOURS: "12", REMINDER_MAX_PER_SIGNER: "3" });
  const a = await createInvite(env, { includeQp: true, includeNp: true, label: "a" });
  t.mock.timers.setTime(T0 + 1000);
  const b = await createInvite(env, { includeQp: true, includeNp: true, label: "b" });
  await submitClient(env, b.token);
  t.mock.timers.setTime(T0 + 2000);
  const c = await createInvite(env, { includeQp: true, includeNp: true, label: "c" });
  await submitClient(env, c.token);
  await complete(env, c.token);
  t.mock.timers.setTime(T0 + 3000);
  const d = await createInvite(env, { includeQp: false, label: "d" });
  await submitClient(env, d.token);
  t.mock.timers.setTime(T0 + 4000);
  const e = await createInvite(env, { label: "e" });
  assert.equal((await staff(env, "POST", "/sessions/" + e.token + "/revoke", { json: {} })).status, 200);

  const body = await staffSessions(env);
  assert.equal(body.smsEnabled, true);
  assert.equal(body.smsConfigured, true);
  assert.equal(body.quietHoursNow, false);
  assert.equal(body.reminderIntervalHours, 12);
  assert.equal(body.reminderMaxPerSigner, 3);
  assert.deepEqual(body.sessions.map((row) => row.label), ["e", "d", "c", "b", "a"], "newest first");
  assert.deepEqual(body.sessions.map((row) => row.badge), ["Revoked", "Completed", "Waiting on NP", "Waiting on QP", "Sent"]);
  const [revoked, completed, waitingNp, waitingQp, sent] = body.sessions;
  assert.equal(sent.activeStage, "client");
  assert.equal(sent.activeUrl, APP_URL + "#client=" + a.token);
  assert.equal(sent.clientUrl, APP_URL + "#client=" + a.token);
  assert.equal(sent.qpUrl, APP_URL + "#qp=" + a.token);
  assert.equal(sent.npUrl, APP_URL + "#np=" + a.token);
  assert.equal(waitingQp.activeStage, "qp");
  assert.equal(waitingQp.activeUrl, APP_URL + "#qp=" + b.token);
  assert.equal(waitingNp.activeStage, "np");
  assert.equal(waitingNp.activeUrl, APP_URL + "#np=" + c.token);
  assert.equal(completed.activeStage, null);
  assert.equal(completed.activeUrl, null);
  assert.equal(completed.qpUrl, null, "no QP section on this link");
  for (const row of [revoked, completed]) assert.equal(row.clientUrl, null);
  assert.equal(revoked.status, "revoked");
  assert.ok(revoked.revokedAt);
  assert.ok(!JSON.stringify(body).includes(SYNTHETIC_NAME));
});

test("the staff list is empty before any link, and reports quiet hours and SMS off", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T_EST_9PM });
  const env = staffEnv();
  assert.deepEqual(await staffSessions(env), {
    ok: true, smsEnabled: false, smsConfigured: false, quietHoursNow: true,
    reminderIntervalHours: 24, reminderMaxPerSigner: 2, sessions: []
  });
});

/* --------------------------------------------------------- manual remind */

const remind = (env, token, json = {}) => staff(env, "POST", "/sessions/" + token + "/remind", { json });

test("a manual reminder is refused with 501 sms_disabled while server texting is off", async (t) => {
  const calls = stubFetch(t);
  const env = staffEnv({ ...QUO_KEYS });
  const made = await trackedInvite(env);
  const res = await remind(env, made.token);
  assert.equal(res.status, 501);
  assert.equal((await res.json()).code, "sms_disabled");
  assert.equal(calls.length, 0);
  // Enabled but with no provider keys is its own answer.
  const env2 = staffEnv({ SMS_ENABLED: "true" });
  const made2 = await trackedInvite(env2);
  const res2 = await remind(env2, made2.token);
  assert.equal(res2.status, 501);
  assert.equal((await res2.json()).code, "sms_not_configured");
});

test("a manual reminder texts the waiting stage with the zero-PHI message and counts it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env, { includeNp: true, qpPhone: QP_PHONE, npPhone: NP_PHONE });
  let res = await remind(env, made.token);
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.stage, "client");
  assert.deepEqual(body.remindersSent, { client: 1, qp: 0, np: 0 });
  assert.equal(body.lastReminderAt, new Date(T0).toISOString());
  assert.equal(body.nextReminderAt, new Date(T0 + 24 * HOUR_MS).toISOString());
  assert.deepEqual(quoBodies(calls)[0], {
    content: CLIENT_REMINDER + APP_URL + "#client=" + made.token, from: QUO_KEYS.QUO_FROM_NUMBER, to: [CLIENT_PHONE]
  });
  assert.equal(calls[0].init.headers.Authorization, QUO_KEYS.QUO_API_KEY);
  for (const text of quoBodies(calls).map((b) => b.content)) assert.equal(text.includes(SYNTHETIC_NAME), false);

  assert.equal((await submitClient(env, made.token)).status, 200);
  calls.length = 0;
  res = await remind(env, made.token);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).stage, "qp");
  assert.deepEqual(quoBodies(calls)[0], {
    content: QP_REMINDER + APP_URL + "#qp=" + made.token, from: QUO_KEYS.QUO_FROM_NUMBER, to: [QP_PHONE]
  });
  assert.equal((await complete(env, made.token)).status, 200);
  calls.length = 0;
  res = await remind(env, made.token);
  body = await res.json();
  assert.equal(body.stage, "np");
  assert.equal(quoBodies(calls)[0].content, NP_REMINDER + APP_URL + "#np=" + made.token);
  assert.deepEqual(quoBodies(calls)[0].to, [NP_PHONE]);
  assert.deepEqual(body.remindersSent, { client: 1, qp: 1, np: 1 }, "each signer stage counts on its own");
  const [entry] = await readStaffIndex(env);
  assert.deepEqual(entry.remindersSent, { client: 1, qp: 1, np: 1 });
  assert.equal(entry.lastReminderAt, new Date(T0).toISOString());
});

test("a manual reminder works through Twilio and may name another number with `to`", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t, () => new Response("{}", { status: 201 }));
  const env = staffEnv(TWILIO_ENV);
  const made = await trackedInvite(env);
  const res = await remind(env, made.token, { to: "(555) 555-0199" });
  assert.equal(res.status, 200);
  assert.equal(new URLSearchParams(calls[0].init.body).get("To"), "+15555550199");
  assert.ok(new URLSearchParams(calls[0].init.body).get("Body").startsWith(CLIENT_REMINDER));
  assert.equal((await staff(env, "POST", "/sessions/" + made.token + "/remind", { json: { to: "nope" } })).status, 400);
});

test("a manual reminder stops at two per signer (409 reminder_limit)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  assert.equal((await remind(env, made.token)).status, 200);
  assert.equal((await remind(env, made.token)).status, 200);
  const res = await remind(env, made.token);
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "reminder_limit");
  assert.equal(quoBodies(calls).length, 2);
  const [entry] = await readStaffIndex(env);
  assert.deepEqual(entry.remindersSent, { client: 2, qp: 0, np: 0 });
  assert.equal(entry.nextReminderAt, null, "no third reminder is scheduled");
});

test("REMINDER_MAX_PER_SIGNER and REMINDER_INTERVAL_HOURS change the cap and the spacing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  stubFetch(t);
  const env = staffEnv({ ...QUO_ENV, REMINDER_MAX_PER_SIGNER: "3", REMINDER_INTERVAL_HOURS: "6" });
  const made = await trackedInvite(env);
  assert.equal(Date.parse((await readSession(env, made.token)).nextReminderAt), T0 + 6 * HOUR_MS);
  for (let n = 0; n < 3; n++) assert.equal((await remind(env, made.token)).status, 200);
  assert.equal((await remind(env, made.token)).status, 409);
});

test("a manual reminder is refused for paused, completed, revoked, expired, unknown and recipient-less links", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const code = async (token) => { const res = await remind(env, token); return [res.status, (await res.json()).code]; };

  const paused = await trackedInvite(env);
  await staff(env, "POST", "/sessions/" + paused.token + "/reminders", { json: { paused: true } });
  assert.deepEqual(await code(paused.token), [409, "reminders_paused"]);

  const finished = await trackedInvite(env, { includeQp: false });
  await submitClient(env, finished.token);
  assert.deepEqual(await code(finished.token), [409, "completed"]);

  const revoked = await trackedInvite(env);
  await staff(env, "POST", "/sessions/" + revoked.token + "/revoke", { json: {} });
  assert.deepEqual(await code(revoked.token), [409, "revoked"]);

  const noPhone = await createInvite(env, {});
  assert.deepEqual(await code(noPhone.token), [409, "no_recipient"]);
  assert.equal((await remind(env, noPhone.token, { to: NOTIFY_PHONE })).status, 200, "a number typed by staff is enough");

  const lapsing = await trackedInvite(env);
  t.mock.timers.setTime(T0 + 7 * DAY_MS + 1000);
  assert.deepEqual(await code(lapsing.token), [409, "expired"]);

  assert.deepEqual(await code("Q".repeat(32)), [404, "not_found"]);
  assert.equal((await staff(env, "POST", "/sessions/short/remind", { json: {} })).status, 404);
  assert.equal(quoBodies(calls).length, 1, "only the typed-number reminder was sent");
});

test("a manual reminder in quiet hours needs overrideQuietHours: true", async (t) => {
  for (const [label, at] of [["EST", T_EST_9PM], ["EDT", T_EDT_9PM]]) {
    t.mock.timers.enable({ apis: ["Date"], now: at });
    const calls = stubFetch(t);
    const env = staffEnv(QUO_ENV);
    const made = await trackedInvite(env);
    for (const bad of [{}, { overrideQuietHours: false }, { overrideQuietHours: "true" }, { overrideQuietHours: 1 }]) {
      const res = await remind(env, made.token, bad);
      assert.equal(res.status, 409, label);
      assert.equal((await res.json()).code, "quiet_hours", label);
    }
    assert.equal(calls.length, 0, label);
    const res = await remind(env, made.token, { overrideQuietHours: true });
    assert.equal(res.status, 200, label);
    assert.equal(quoBodies(calls).length, 1, label);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("a reminder the provider refuses is not counted, and the try can be repeated", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  let status = 400;
  stubFetch(t, () => new Response("{}", { status }));
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  const res = await remind(env, made.token);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).code, "sms_failed");
  let state = await readSession(env, made.token);
  assert.deepEqual(state.remindersSent, { client: 0, qp: 0, np: 0 });
  assert.equal(state.sms.reserved, 0, "the slot was given back");
  status = 202;
  assert.equal((await remind(env, made.token)).status, 200);
  state = await readSession(env, made.token);
  assert.deepEqual(state.remindersSent, { client: 1, qp: 0, np: 0 });
});

test("a reminder whose delivery is uncertain still counts, so it is never sent twice", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  stubFetch(t, () => new Response("{}", { status: 503 }));
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  const res = await remind(env, made.token);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).code, "sms_uncertain");
  assert.deepEqual((await readSession(env, made.token)).remindersSent, { client: 1, qp: 0, np: 0 });
});

test("a reminder number is counted once however many times it is recorded or reserved", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  const stub = env.SESSION_STATE.get(env.SESSION_STATE.idFromName("session:" + made.token));
  const act = async (action, payload) => (await stub.fetch("https://session-state/" + action, { method: "POST", body: JSON.stringify(payload) })).json();
  const record = { stage: "client", n: 1, result: "sent", intervalMs: 24 * HOUR_MS, maxPerSigner: 2 };
  await act("remind-record", record);
  await act("remind-record", record);
  assert.deepEqual((await readSession(env, made.token)).remindersSent, { client: 1, qp: 0, np: 0 });
  // A record for a stage the link has left changes nothing.
  assert.equal((await act("remind-record", { ...record, stage: "qp", n: 1 })).outcome, "moved");
  // Two callers reserving the same reminder: the second is told it is pending, so one text goes out.
  const reserve = { status: "awaiting_client", operationId: "remind:client:2", max: 5 };
  assert.equal((await act("sms-reserve", reserve)).outcome, "reserved");
  assert.equal((await act("sms-reserve", reserve)).outcome, "pending");
});

test("reminders share the per-link and daily text allowances", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  stubFetch(t);
  const env = staffEnv({ ...QUO_ENV, SMS_DAILY_LIMIT: "1", REMINDER_MAX_PER_SIGNER: "10" });
  const a = await trackedInvite(env);
  assert.equal((await remind(env, a.token)).status, 200);
  const daily = await remind(env, a.token);
  assert.equal(daily.status, 429, "the daily limit of 1 is used up");
  assert.deepEqual((await readSession(env, a.token)).remindersSent, { client: 1, qp: 0, np: 0 });

  const env2 = staffEnv({ ...QUO_ENV, REMINDER_MAX_PER_SIGNER: "10" });
  const b = await trackedInvite(env2);
  for (let n = 0; n < 5; n++) assert.equal((await remind(env2, b.token)).status, 200);
  assert.equal((await remind(env2, b.token)).status, 429, "five texts per link");
});

/* ------------------------------------------------------- pause and resume */

test("pausing stops automatic reminders and resuming restarts the clock", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  const pause = (paused) => staff(env, "POST", "/sessions/" + made.token + "/reminders", { json: { paused } });
  let res = await pause(true);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).reminderPaused, true);
  assert.equal((await readStaffIndex(env))[0].reminderPaused, true);
  assert.equal((await staffSessions(env)).sessions[0].reminderPaused, true);
  t.mock.timers.setTime(T0 + 30 * HOUR_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 0 });
  assert.equal(calls.length, 0, "paused: nothing is sent when due");

  res = await pause(false);
  const body = await res.json();
  assert.equal(body.reminderPaused, false);
  assert.equal(body.nextReminderAt, new Date(T0 + 54 * HOUR_MS).toISOString(), "a full interval after resuming, not a burst");
  assert.equal((await readStaffIndex(env))[0].reminderPaused, false);
  t.mock.timers.setTime(T0 + 54 * HOUR_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 1 });
});

test("resuming keeps a reminder time that is still ahead", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const made = await trackedInvite(env);
  const url = "/sessions/" + made.token + "/reminders";
  await staff(env, "POST", url, { json: { paused: true } });
  t.mock.timers.setTime(T0 + HOUR_MS);
  const body = await (await staff(env, "POST", url, { json: { paused: false } })).json();
  assert.equal(body.nextReminderAt, new Date(T0 + 24 * HOUR_MS).toISOString());
});

test("pause needs a boolean and an open link", async () => {
  const env = staffEnv();
  const made = await trackedInvite(env, { includeQp: false });
  const url = "/sessions/" + made.token + "/reminders";
  for (const paused of [undefined, "true", 1, null]) {
    assert.equal((await staff(env, "POST", url, { json: paused === undefined ? {} : { paused } })).status, 400, String(paused));
  }
  assert.equal((await staff(env, "POST", "/sessions/" + "Z".repeat(32) + "/reminders", { json: { paused: true } })).status, 404);
  await submitClient(env, made.token);
  const closed = await staff(env, "POST", url, { json: { paused: true } });
  assert.equal(closed.status, 409);
  assert.equal((await closed.json()).code, "closed");
});

/* ------------------------------------------------------------------ revoke */

test("revoking ends the link: PDFs deleted, reads refused, reminders stopped, list says Revoked", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env, { includeNp: true, qpPhone: QP_PHONE });
  await submitClient(env, made.token);
  await complete(env, made.token);
  assert.ok(env.SESSIONS.keys().length >= 2, "client and QP copies are staged");
  const res = await staff(env, "POST", "/sessions/" + made.token + "/revoke", { json: {} });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "revoked");
  assert.equal(body.revokedAt, new Date(T0).toISOString());
  assert.deepEqual(env.SESSIONS.keys(), [], "every staged PDF is gone from KV");

  for (const [method, path, json] of [
    ["GET", "/api/sessions/" + made.token], ["GET", "/api/sessions/" + made.token + "/pdf?stage=client"],
    ["POST", "/api/sessions/" + made.token + "/complete-np", { pdfBase64: toBase64(await npSigned(DUAL)) }],
    ["POST", "/api/sessions/" + made.token + "/sms", { to: NP_PHONE }]
  ]) {
    const answer = await call(env, method, path, { json });
    assert.equal(answer.status, 410, method + path);
    assert.equal((await answer.json()).status, "revoked");
  }
  const state = await readSession(env, made.token);
  assert.equal(state.status, "revoked");
  assert.equal(state.nextReminderAt, null);
  for (const gone of ["prefill", "recipients", "qpPhone", "npPhone", "notifyPhone"]) assert.equal(state[gone], undefined, gone);
  const [entry] = await readStaffIndex(env);
  assert.equal(entry.status, "revoked");
  assert.equal(entry.revokedAt, new Date(T0).toISOString());
  assert.equal(entry.hasClientPdf, false);
  assert.equal(entry.nextReminderAt, null);
  assert.equal((await staffSessions(env)).sessions[0].badge, "Revoked");

  // No reminder of any kind goes out, now or later.
  calls.length = 0;   // the earlier handoff text to the QP is not a reminder
  t.mock.timers.setTime(T0 + 3 * DAY_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 0 });
  assert.equal(calls.length, 0);
  // Revoking twice is fine, and a late upload cannot revive it.
  assert.equal((await staff(env, "POST", "/sessions/" + made.token + "/revoke", { json: {} })).status, 200);
  assert.equal((await completeNp(env, made.token, await npSigned(DUAL))).status, 410);
});

test("a revoked link's state is deleted at its expiry like any other", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const made = await createInvite(env);
  await staff(env, "POST", "/sessions/" + made.token + "/revoke", { json: {} });
  t.mock.timers.setTime(T0 + 7 * DAY_MS + 1000);
  await env.SESSION_STATE.runAlarms();
  assert.equal(await readSession(env, made.token), null);
  assert.equal((await staffSessions(env)).sessions[0].badge, "Revoked", "the list still says why it is gone");
});

test("revoking a link that does not exist is 404", async () => {
  const env = staffEnv();
  assert.equal((await staff(env, "POST", "/sessions/" + "Y".repeat(32) + "/revoke", { json: {} })).status, 404);
});

test("revoking a completed link deletes the finished PDF", async () => {
  const env = staffEnv();
  const made = await createSession(env);
  assert.equal((await complete(env, made.token)).status, 200);
  assert.ok((await completedPdfBytes(env, made.token)));
  assert.equal((await staff(env, "POST", "/sessions/" + made.token + "/revoke", { json: {} })).status, 200);
  assert.deepEqual(env.SESSIONS.keys(), []);
  assert.equal((await pdfOf(env, made.token, "completed")).status, 410);
});

/* ------------------------------------------------- scheduled auto-reminders */

test("scheduled does nothing while server texting is off or has no provider", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 3 * DAY_MS });
  const calls = stubFetch(t);
  for (const overrides of [{}, { ...QUO_KEYS }, { SMS_ENABLED: "true" }, { SMS_ENABLED: "TRUE", ...QUO_KEYS }]) {
    const env = staffEnv(overrides);
    await trackedInvite(env);
    assert.deepEqual(await worker.scheduled({ cron: "0 * * * *" }, env, ctx), { ok: true, skipped: "sms_disabled", sent: 0 });
  }
  assert.equal(calls.length, 0);
});

test("scheduled does nothing in quiet hours (EST and EDT), then sends when they end", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  await trackedInvite(env);
  t.mock.timers.setTime(T_EST_9PM);   // due long ago, but 9 PM EST
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, skipped: "quiet_hours", sent: 0 });
  t.mock.timers.setTime(Date.UTC(2026, 11, 23, 12, 59, 0)); // 7:59 AM EST
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, skipped: "quiet_hours", sent: 0 });
  assert.equal(calls.length, 0);
  t.mock.timers.setTime(Date.UTC(2026, 11, 23, 13, 0, 0)); // 8:00 AM EST
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 1 });
  assert.equal(calls.length, 1);

  // Summer: the same rule, an hour earlier on the UTC clock.
  const summer = staffEnv(QUO_ENV);
  t.mock.timers.setTime(Date.UTC(2026, 6, 10, 15, 0, 0));
  await trackedInvite(summer);
  t.mock.timers.setTime(T_EDT_9PM);
  assert.deepEqual(await worker.scheduled({}, summer, ctx), { ok: true, skipped: "quiet_hours", sent: 0 });
  t.mock.timers.setTime(Date.UTC(2026, 6, 15, 12, 0, 0)); // 8:00 AM EDT
  assert.deepEqual(await worker.scheduled({}, summer, ctx), { ok: true, sent: 1 });
});

test("scheduled sends one reminder per due link after 24 hours, never early, at most twice per stage", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  const run = () => worker.scheduled({ cron: "0 * * * *" }, env, ctx);

  t.mock.timers.setTime(T0 + 24 * HOUR_MS - 1);
  assert.deepEqual(await run(), { ok: true, sent: 0 }, "not due yet");
  t.mock.timers.setTime(T0 + 24 * HOUR_MS);
  assert.deepEqual(await run(), { ok: true, sent: 1 });
  assert.deepEqual(quoBodies(calls)[0], {
    content: CLIENT_REMINDER + APP_URL + "#client=" + made.token, from: QUO_KEYS.QUO_FROM_NUMBER, to: [CLIENT_PHONE]
  });
  assert.deepEqual(await run(), { ok: true, sent: 0 }, "the same hour again sends nothing");
  let entry = (await readStaffIndex(env))[0];
  assert.deepEqual(entry.remindersSent, { client: 1, qp: 0, np: 0 });
  assert.equal(entry.lastReminderAt, new Date(T0 + 24 * HOUR_MS).toISOString());
  assert.equal(entry.nextReminderAt, new Date(T0 + 48 * HOUR_MS).toISOString());

  t.mock.timers.setTime(T0 + 48 * HOUR_MS);
  assert.deepEqual(await run(), { ok: true, sent: 1 });
  entry = (await readStaffIndex(env))[0];
  assert.deepEqual(entry.remindersSent, { client: 2, qp: 0, np: 0 });
  assert.equal(entry.nextReminderAt, null, "the cap is reached: nothing more is scheduled");
  t.mock.timers.setTime(T0 + 6 * DAY_MS);
  assert.deepEqual(await run(), { ok: true, sent: 0 });
  assert.equal(quoBodies(calls).length, 2);
});

test("scheduled reminds the stage the link is waiting on, with each stage's own count", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env, { includeNp: true, qpPhone: QP_PHONE, npPhone: NP_PHONE });
  const run = () => worker.scheduled({}, env, ctx);
  t.mock.timers.setTime(T0 + 24 * HOUR_MS);
  await run();
  await submitClient(env, made.token);   // the QP clock starts now
  t.mock.timers.setTime(T0 + 47 * HOUR_MS);
  assert.deepEqual(await run(), { ok: true, sent: 0 }, "the new stage waits a full interval");
  t.mock.timers.setTime(T0 + 48 * HOUR_MS);
  assert.deepEqual(await run(), { ok: true, sent: 1 });
  assert.deepEqual(quoBodies(calls).pop(), {
    content: QP_REMINDER + APP_URL + "#qp=" + made.token, from: QUO_KEYS.QUO_FROM_NUMBER, to: [QP_PHONE]
  });
  await complete(env, made.token);
  t.mock.timers.setTime(T0 + 72 * HOUR_MS);
  assert.deepEqual(await run(), { ok: true, sent: 1 });
  assert.deepEqual(quoBodies(calls).pop(), {
    content: NP_REMINDER + APP_URL + "#np=" + made.token, from: QUO_KEYS.QUO_FROM_NUMBER, to: [NP_PHONE]
  });
  assert.deepEqual((await readStaffIndex(env))[0].remindersSent, { client: 1, qp: 1, np: 1 });
});

test("scheduled skips paused, completed, revoked, expired and recipient-less links", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const paused = await trackedInvite(env);
  await staff(env, "POST", "/sessions/" + paused.token + "/reminders", { json: { paused: true } });
  const done = await trackedInvite(env, { includeQp: false });
  await submitClient(env, done.token);
  const revoked = await trackedInvite(env);
  await staff(env, "POST", "/sessions/" + revoked.token + "/revoke", { json: {} });
  await createInvite(env, {});   // no phone at all
  const live = await trackedInvite(env);
  t.mock.timers.setTime(T0 + 25 * HOUR_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 1 });
  assert.deepEqual(quoBodies(calls).map((b) => b.content), [CLIENT_REMINDER + APP_URL + "#client=" + live.token]);

  const lapsing = staffEnv(QUO_ENV);
  await trackedInvite(lapsing);
  t.mock.timers.setTime(T0 + 25 * HOUR_MS + 7 * DAY_MS);
  assert.deepEqual(await worker.scheduled({}, lapsing, ctx), { ok: true, sent: 0 }, "an expired link gets nothing");
});

test("scheduled sends nothing past the daily limit and stops asking", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv({ ...QUO_ENV, SMS_DAILY_LIMIT: "2" });
  for (let n = 0; n < 4; n++) await trackedInvite(env);
  t.mock.timers.setTime(T0 + 24 * HOUR_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 2 });
  assert.equal(quoBodies(calls).length, 2);
  const left = (await readStaffIndex(env)).filter((entry) => entry.remindersSent.client === 0);
  assert.equal(left.length, 2, "the other two stay due for the next run");
});

test("scheduled counts the per-link text cap and leaves a link at its cap alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  stubFetch(t);
  const env = staffEnv({ ...QUO_ENV, REMINDER_MAX_PER_SIGNER: "10", REMINDER_INTERVAL_HOURS: "1" });
  const made = await trackedInvite(env);
  let total = 0;
  for (let hour = 1; hour <= 8; hour++) {
    t.mock.timers.setTime(T0 + hour * HOUR_MS);
    total += (await worker.scheduled({}, env, ctx)).sent;
  }
  assert.equal(total, 5, "five texts per link, reminders included");
  assert.deepEqual((await readSession(env, made.token)).remindersSent, { client: 5, qp: 0, np: 0 });
});

test("a refused automatic reminder is not counted and is tried again one interval later", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "error", () => {});
  let status = 400;
  stubFetch(t, () => new Response("{}", { status }));
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  t.mock.timers.setTime(T0 + 24 * HOUR_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 0 });
  let state = await readSession(env, made.token);
  assert.deepEqual(state.remindersSent, { client: 0, qp: 0, np: 0 });
  assert.equal(state.nextReminderAt, new Date(T0 + 48 * HOUR_MS).toISOString());
  status = 202;
  t.mock.timers.setTime(T0 + 48 * HOUR_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 1 });
});

test("scheduled survives a provider that throws and never leaks the numbers into logs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args.join(" ")));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network down " + CLIENT_PHONE); });
  const env = staffEnv(QUO_ENV);
  await trackedInvite(env);
  t.mock.timers.setTime(T0 + 24 * HOUR_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 0 });
  assert.equal(logged.join("\n").includes(CLIENT_PHONE), false);
  assert.equal(logged.join("\n").includes(SYNTHETIC_NAME), false);
});

test("scheduled without a staff list has nothing to do", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = makeEnv(QUO_ENV);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 0 });
  assert.equal(calls.length, 0);
});

/* ------------------------------------------------------------ batch invites */

const batch = (env, json, options) => staff(env, "POST", "/batch-invites", { json, ...options });

test("batch-invites creates every link and reports sms_disabled when texting is off", async (t) => {
  const calls = stubFetch(t);
  const env = staffEnv();
  const res = await batch(env, {
    sendSms: true,
    items: [
      { prefill: { name: "Synthetic Client A" }, clientPhone: CLIENT_PHONE, label: "one" },
      { prefill: { name: "Synthetic Client B" }, label: "two" },
      { agencyName: "Sample Agency", includeQp: false }
    ]
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.smsNotification, { configured: false, sent: false, reason: "sms_disabled" });
  assert.equal(body.created, 3);
  assert.equal(body.failed, 0);
  for (const row of body.results) {
    assert.equal(row.ok, true);
    assert.match(row.token, TOKEN_SHAPE);
    assert.equal(row.clientUrl, APP_URL + "#client=" + row.token);
    assert.equal(row.status, "awaiting_client");
    assert.equal((await meta(env, row.token)).status, "awaiting_client");
  }
  assert.deepEqual(body.results.map((row) => row.label), ["one", "two", ""]);
  assert.equal(calls.length, 0);
  assert.equal((await readStaffIndex(env)).length, 3);
  assert.equal(JSON.stringify(body).includes(CLIENT_PHONE), false);
  assert.equal(rawStaffIndex(env).includes("Synthetic Client"), false);
  // Without sendSms the answer is the same.
  const quiet = await (await batch(env, { items: [{}] })).json();
  assert.equal(quiet.smsNotification.reason, "sms_disabled");
  assert.equal(quiet.created, 1);
});

test("batch-invites texts the clients who have a number when sendSms is true", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const body = await (await batch(env, {
    sendSms: true,
    items: [{ clientPhone: CLIENT_PHONE }, {}, { clientPhone: "(555) 555-0111" }]
  })).json();
  assert.deepEqual(body.smsNotification, { configured: true, sent: true, provider: "quo", count: 2 });
  assert.deepEqual(body.results.map((row) => row.smsSent), [true, undefined, true]);
  const texts = quoBodies(calls);
  assert.equal(texts.length, 2);
  assert.deepEqual(texts.map((b) => b.to[0]), [CLIENT_PHONE, "+15555550111"]);
  assert.equal(texts[0].content, "Hi! Please sign your signature page — it only takes a minute:\n1. Tap the link below to open your form\n2. Draw your signature or tap Adopt Signature\n3. Tap Submit when done\n" + body.results[0].clientUrl);
});

test("batch-invites without sendSms creates links but sends nothing", async (t) => {
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const body = await (await batch(env, { items: [{ clientPhone: CLIENT_PHONE }] })).json();
  assert.deepEqual(body.smsNotification, { configured: true, sent: false, provider: "quo", reason: "not_requested" });
  assert.equal(body.created, 1);
  assert.equal(calls.length, 0);
  const falsy = await (await batch(env, { sendSms: false, items: [{ clientPhone: CLIENT_PHONE }] })).json();
  assert.equal(falsy.smsNotification.reason, "not_requested");
  assert.equal(calls.length, 0);
});

test("batch-invites in quiet hours creates links, sends nothing and says quiet_hours", async (t) => {
  for (const at of [T_EST_9PM, T_EDT_9PM]) {
    t.mock.timers.enable({ apis: ["Date"], now: at });
    const calls = stubFetch(t);
    const env = staffEnv(QUO_ENV);
    const body = await (await batch(env, { sendSms: true, items: [{ clientPhone: CLIENT_PHONE }] })).json();
    assert.equal(body.created, 1);
    assert.equal(body.smsNotification.sent, false);
    assert.equal(body.smsNotification.smsReason, "quiet_hours");
    assert.equal(body.smsNotification.reason, "quiet_hours");
    assert.equal(calls.length, 0);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("batch-invites reports a bad item and still creates the good ones", async () => {
  const env = staffEnv();
  const body = await (await batch(env, {
    items: [{ clientPhone: "12" }, { label: "ok" }, "text", null, [], { includeQp: "yes" }, { prefill: [] }, { operationId: "short" }]
  })).json();
  assert.equal(body.created, 1);
  assert.equal(body.failed, 7);
  assert.deepEqual(body.results.map((row) => row.ok), [false, true, false, false, false, false, false, false]);
  assert.equal(body.results[0].status, 400);
  assert.match(body.results[0].error, /clientPhone/);
  assert.equal((await readStaffIndex(env)).length, 1);
});

test("batch-invites takes at most 50 items and needs a list", async () => {
  const env = staffEnv();
  const fifty = await batch(env, { items: Array.from({ length: 50 }, (_, n) => ({ label: "n" + n })) });
  assert.equal(fifty.status, 200);
  assert.equal((await fifty.json()).created, 50);
  const tooMany = await batch(env, { items: Array.from({ length: 51 }, () => ({})) });
  assert.equal(tooMany.status, 400);
  assert.match((await tooMany.json()).error, /at most 50/);
  for (const bad of [{}, { items: [] }, { items: "x" }, { items: {} }, { items: [{}], sendSms: "yes" }]) {
    assert.equal((await batch(env, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await staff(env, "POST", "/batch-invites", { json: undefined })).status, 400);
  assert.equal((await readStaffIndex(env)).length, 50, "refused batches created nothing");
});

test("batch-invites shares the daily text limit across its links", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv({ ...QUO_ENV, SMS_DAILY_LIMIT: "2" });
  const body = await (await batch(env, {
    sendSms: true, items: [1, 2, 3, 4].map((n) => ({ clientPhone: "+1555555012" + n }))
  })).json();
  assert.equal(body.created, 4, "every link is made, texted or not");
  assert.equal(quoBodies(calls).length, 2);
  assert.deepEqual(body.results.map((row) => row.smsSent), [true, true, false, undefined]);
  assert.equal(body.smsNotification.count, 2);
  assert.equal(body.smsNotification.reason, "daily_limit");
});

test("a batch link behaves like any other: the client can sign it and the list follows", async () => {
  const env = staffEnv();
  const { results: [row] } = await (await batch(env, { items: [{ prefill: { name: SYNTHETIC_NAME }, includeQp: true }] })).json();
  assert.equal((await submitClient(env, row.token)).status, 200);
  const [listed] = (await staffSessions(env)).sessions;
  assert.equal(listed.badge, "Waiting on QP");
  assert.ok(listed.clientSignedAt);
});

/* ------------------------------------------- dual-review fixes (Track A) */

async function act(env, name, action, payload = {}) {
  const stub = env.SESSION_STATE.get(env.SESSION_STATE.idFromName(name));
  return (await stub.fetch("https://session-state/" + action, { method: "POST", body: JSON.stringify(payload) })).json();
}

test("fix 1: reminder eligibility and reservation are one atomic step in the session state", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  const name = "session:" + made.token;
  const base = { status: "awaiting_client", max: 5 };
  const rem = (over = {}) => ({ stage: "client", number: 1, automatic: true, maxPerSigner: 2, ...over });
  assert.equal((await act(env, name, "sms-reserve", { ...base, operationId: "remind:client:1", reminder: rem() })).outcome, "not_due");
  assert.equal((await act(env, name, "sms-reserve", { ...base, operationId: "remind:client:1", reminder: rem({ stage: "qp" }) })).outcome, "changed");
  assert.equal((await act(env, name, "sms-reserve", { ...base, operationId: "remind:client:2", reminder: rem({ number: 2, automatic: false }) })).outcome, "stale_reminder");
  assert.equal((await act(env, name, "sms-reserve", { ...base, operationId: "remind:client:1", reminder: rem({ maxPerSigner: 0 }) })).outcome, "reminder_limit");
  await staff(env, "POST", "/sessions/" + made.token + "/reminders", { json: { paused: true } });
  t.mock.timers.setTime(T0 + 30 * HOUR_MS);
  assert.equal((await act(env, name, "sms-reserve", { ...base, operationId: "remind:client:1", reminder: rem() })).outcome, "paused");
  await staff(env, "POST", "/sessions/" + made.token + "/reminders", { json: { paused: false } });
  t.mock.timers.setTime(T0 + 55 * HOUR_MS);
  assert.equal((await act(env, name, "sms-reserve", { ...base, operationId: "remind:client:1", reminder: rem() })).outcome, "reserved");
  assert.equal((await readSession(env, made.token)).sms.reserved, 1);
});

test("fix 1: a link paused after the cron read the list is not texted", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  t.mock.timers.setTime(T0 + 25 * HOUR_MS);
  // The index still says "due" but the session itself is paused.
  const state = (await act(env, "session:" + made.token, "read")).state;
  await act(env, "session:" + made.token, "set-paused", { paused: true, intervalMs: 24 * HOUR_MS, maxPerSigner: 2 });
  const stale = await act(env, "staff:index", "index-upsert", { entry: { ...(await readStaffIndex(env))[0], reminderPaused: false, revision: 999 } });
  assert.equal(stale.ok, true);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 0 });
  assert.equal(calls.length, 0);
  assert.ok(state);
});

test("fix 2: the staff list ignores a stale snapshot with a lower revision", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const made = await trackedInvite(env);
  const revision = (await readSession(env, made.token)).revision;
  assert.ok(revision >= 1);
  const [entry] = await readStaffIndex(env);
  assert.equal(entry.revision, revision);
  await staff(env, "POST", "/sessions/" + made.token + "/reminders", { json: { paused: true } });
  const after = (await readSession(env, made.token)).revision;
  assert.ok(after > revision, "every mutation bumps the revision");
  await act(env, "staff:index", "index-upsert", { entry: { ...entry, reminderPaused: false } });
  const [kept] = await readStaffIndex(env);
  assert.equal(kept.reminderPaused, true, "the older snapshot was ignored");
  assert.equal(kept.revision, after);
});

test("fix 3: open sessions are never evicted from the staff list, completed ones go first", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const entryAt = (n, extra = {}) => ({
    token: "T" + String(n).padStart(31, "0"), status: "awaiting_np",
    createdAt: new Date(T0 + n * 1000).toISOString(), expiresAt: new Date(T0 + 7 * DAY_MS).toISOString(), ...extra
  });
  for (const [n, status] of ["awaiting_client", "awaiting_qp", "awaiting_np"].entries()) {
    await act(env, "staff:index", "index-upsert", { entry: entryAt(n + 10, { status }) });
  }
  await act(env, "staff:index", "index-upsert", { entry: entryAt(500, { status: "completed" }) });
  for (let n = 1; n <= 205; n++) await act(env, "staff:index", "index-upsert", { entry: entryAt(1000 + n) });
  const entries = await readStaffIndex(env);
  assert.ok(!entries.some((entry) => entry.status === "completed"), "the completed entry was pruned");
  assert.equal(entries.filter((entry) => entry.status !== "completed").length, entries.length);
  assert.equal(entries.length, 208, "all open entries stay even past the cap");
  assert.ok(entries.some((entry) => entry.token === entryAt(10).token));
});

test("fix 4: batch-invites rechecks quiet hours before every text", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 23, 1, 59, 59) }); // 8:59:59 PM EST
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const realFetch = globalThis.fetch;
  // The first text takes the clock past 9 PM Eastern.
  globalThis.fetch = async (...args) => {
    const response = await realFetch(...args);
    t.mock.timers.setTime(Date.UTC(2026, 11, 23, 2, 0, 1));
    return response;
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const res = await staff(env, "POST", "/batch-invites", {
    json: { sendSms: true, items: [1, 2, 3].map((n) => ({ prefill: { name: SYNTHETIC_NAME }, clientPhone: "+1555555011" + n })) }
  });
  const body = await res.json();
  assert.equal(body.created, 3);
  assert.equal(body.results[0].smsSent, true);
  assert.equal(body.results[1].smsSent, false);
  assert.equal(body.results[1].smsReason, "quiet_hours");
  assert.equal(body.results[2].smsReason, "quiet_hours");
  assert.equal(body.smsNotification.reason, "quiet_hours");
  assert.equal(quoBodies(calls).length, 1);
});

test("fix 5: a stale reminder failure cannot overwrite a counted or capped reminder", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  const name = "session:" + made.token;
  const rec = (n, result) => act(env, name, "remind-record", { stage: "client", n, result, intervalMs: 24 * HOUR_MS, maxPerSigner: 2 });
  await rec(1, "sent");
  await rec(2, "sent");
  const capped = await readSession(env, made.token);
  assert.equal(capped.nextReminderAt, null);
  t.mock.timers.setTime(T0 + 5 * HOUR_MS);
  assert.equal((await rec(2, "failed")).outcome, "stale");
  assert.equal((await rec(1, "failed")).outcome, "stale");
  assert.equal((await rec(5, "sent")).outcome, "stale");
  const after = await readSession(env, made.token);
  assert.equal(after.nextReminderAt, null, "the capped state stands");
  assert.deepEqual(after.remindersSent, { client: 2, qp: 0, np: 0 });
  assert.equal(after.revision, capped.revision, "nothing was written");
});

test("fix 6: expired links show no PDFs, recipient or next reminder in the list and the index", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv(QUO_ENV);
  await trackedInvite(env, { includeQp: true });
  t.mock.timers.setTime(T0 + 7 * DAY_MS + 1000);
  const cleared = { hasClientPdf: false, hasQpPdf: false, hasCompletedPdf: false, hasRecipientForCurrentStage: false, nextReminderAt: null };
  // Before the alarm has run, the list already clears it.
  let [row] = (await staffSessions(env)).sessions;
  assert.equal(row.badge, "Expired");
  for (const [key, value] of Object.entries(cleared)) assert.equal(row[key], value, "list " + key);
  await env.SESSION_STATE.runAlarms();
  const [entry] = await readStaffIndex(env);
  assert.equal(entry.status, "expired");
  for (const [key, value] of Object.entries(cleared)) assert.equal(entry[key], value, "index " + key);
  [row] = (await staffSessions(env)).sessions;
  for (const [key, value] of Object.entries(cleared)) assert.equal(row[key], value, "list after alarm " + key);
});

test("fix 7: a link at its lifetime text cap stops being scheduled", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const calls = stubFetch(t);
  const env = staffEnv(QUO_ENV);
  const made = await trackedInvite(env);
  const name = "session:" + made.token;
  // Use up the link's allowance with other texts.
  for (let n = 0; n < 5; n++) await act(env, name, "sms-reserve", { status: "awaiting_client", operationId: "other:" + n, max: 5 });
  t.mock.timers.setTime(T0 + 25 * HOUR_MS);
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 0 });
  assert.equal((await readSession(env, made.token)).nextReminderAt, null);
  assert.equal((await readStaffIndex(env))[0].nextReminderAt, null, "the list no longer offers it to the cron");
  t.mock.timers.setTime(T0 + 26 * HOUR_MS);
  const before = (await readSession(env, made.token)).revision;
  assert.deepEqual(await worker.scheduled({}, env, ctx), { ok: true, sent: 0 });
  assert.equal((await readSession(env, made.token)).revision, before, "not retried");
  assert.equal(calls.length, 0);
});

test("fix 8: resuming a link that is not paused does not push the reminder time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = staffEnv();
  const made = await trackedInvite(env);
  const url = "/sessions/" + made.token + "/reminders";
  t.mock.timers.setTime(T0 + 30 * HOUR_MS);   // the first reminder is overdue
  const body = await (await staff(env, "POST", url, { json: { paused: false } })).json();
  assert.equal(body.nextReminderAt, new Date(T0 + 24 * HOUR_MS).toISOString(), "unchanged by a redundant resume");
  await staff(env, "POST", url, { json: { paused: true } });
  const resumed = await (await staff(env, "POST", url, { json: { paused: false } })).json();
  assert.equal(resumed.nextReminderAt, new Date(T0 + 54 * HOUR_MS).toISOString(), "a real resume still waits a full interval");
});

/* Mapping fix 2026-12-24: the QP and NP date lines follow the date the client
   signed beside their signature (the PCP initial completion date). */
test("the date the client signed is kept for the QP and NP, and only a real date is accepted", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const env = makeEnv({ SMS_ENABLED: "false" });
  const made = await createInvite(env, { includeQp: true, includeNp: true, prefill: { name: "Synthetic Client", pcpDate: "2026-12-18" } });
  const { token } = made;
  assert.equal((await meta(env, token)).planSignatureDate, undefined, "nothing new before the client signs");
  assert.equal((await submitClient(env, token, { signatureDate: "2026-12-18" })).status, 200);
  const after = await meta(env, token);
  assert.equal(after.status, "awaiting_qp");
  assert.equal(after.planSignatureDate, "2026-12-18");
  assert.equal(after.prefill, undefined, "the rest of the prefill is still dropped");
  assert.equal((await complete(env, token, { agencyName: "Welliance Care" })).status, 200);
  const qpDone = await meta(env, token);
  assert.equal(qpDone.status, "awaiting_np");
  assert.equal(qpDone.planSignatureDate, "2026-12-18", "still there for the NP");

  // An older page that does not send the date falls back to the invite's PCP date.
  const old = await createInvite(env, { includeQp: true, prefill: { pcpDate: "2026-12-15" } });
  assert.equal((await submitClient(env, old.token)).status, 200);
  assert.equal((await meta(env, old.token)).planSignatureDate, "2026-12-15");

  // A malformed or impossible date is ignored, and with no PCP date nothing is added.
  for (const bad of ["12/18/2026", "2026-02-30", "2026-13-01", 20261218, null, "<b>"]) {
    const m = await createInvite(env, { includeQp: true });
    assert.equal((await submitClient(env, m.token, { signatureDate: bad })).status, 200);
    assert.equal((await meta(env, m.token)).planSignatureDate, undefined, String(bad));
  }
});
