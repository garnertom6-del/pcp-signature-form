// Staged sessions (the "Ready to Send" queue). Synthetic data only: nobody here is real.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../src/index.js";
import { APP_URL, STAFF_KEY, createTestEnv, rawStaffIndex, readSession, readStaffIndex } from "./harness.js";
import { clientSigned } from "./pdf-fixtures.js";

const ORIGIN = "https://garnertom6-del.github.io";
const API = "https://pcp-signature-sessions.example.workers.dev";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// 10:00 AM Eastern: texts are allowed. 10:00 PM Eastern: quiet hours.
const T0 = Date.UTC(2026, 11, 21, 15, 0, 0);
const T_QUIET = Date.UTC(2026, 11, 22, 3, 0, 0);
const BADGE = "Staged — Not Sent Yet";
const PHONE = "+15555550100";
const QUO = { SMS_ENABLED: "true", QUO_API_KEY: "test-quo-key", QUO_FROM_NUMBER: "+15555550123" };

const ALEX = {
  name: "Alex Sample",
  dob: "1990-01-15",
  medicaidId: "999999999A",
  recordNumber: "TEST-0001",
  provider: "Sample Provider",
  clientPhone: "5555550100",
  clientEmail: "alex.sample@example.com"
};
const ALEX_PREFILL = {
  name: "Alex Sample", dob: "1990-01-15", medicaidId: "999999999A", recordNumber: "TEST-0001", agencyName: "Sample Provider"
};

const b64 = (bytes) => Buffer.from(bytes).toString("base64");

function call(env, method, path, { json, headers = {}, origin = ORIGIN } = {}) {
  const init = { method, headers: { ...headers } };
  if (origin) init.headers.Origin = origin;
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["Content-Type"] = "application/json";
  }
  return worker.fetch(new Request(API + path, init), env, { waitUntil() {} });
}

/** A staff call. `key: null` sends no key. `origin: null` is a tool, not a browser. */
function staff(env, method, path, { json, key = STAFF_KEY, headers = {}, origin = null } = {}) {
  const auth = key === null ? {} : { Authorization: "Bearer " + key };
  return call(env, method, "/api/staff" + path, { json, origin, headers: { ...auth, ...headers } });
}

/**
 * An env with a staff key, a recorder in place of global fetch (every SMS
 * provider goes through it) and a recorder in place of the SMS relay.
 * `sent()` is everything that left the Worker.
 */
const clocked = new WeakSet();
function setup(t, overrides = {}, { now = T0 } = {}) {
  // One clock and one fetch recorder per test; a second env in the same test shares them.
  if (clocked.has(t)) {
    t.mock.timers.setTime(now);
  } else {
    clocked.add(t);
    t.mock.timers.enable({ apis: ["Date"], now });
  }
  const provider = [];
  const relay = [];
  // `reply.status` is what the fake provider answers next; `reply.before` runs first (to move the clock, say).
  const reply = { status: 202, before: null };
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    provider.push({ url: String(url), init });
    if (reply.before) await reply.before();
    return new Response(JSON.stringify({ data: { id: "test-message" } }), { status: reply.status });
  });
  const env = createTestEnv({
    STAFF_API_KEY: STAFF_KEY,
    SMS_RELAY: { fetch: async (url, init) => { relay.push({ url: String(url), init }); return new Response("{}", { status: 200 }); } },
    RELAY_SECRET: "relay-test",
    ...overrides
  });
  return { env, provider, relay, reply, sent: () => provider.length + relay.length };
}

async function stage(env, body = ALEX) {
  const res = await staff(env, "POST", "/staged-sessions", { json: body });
  assert.equal(res.status, 201, await res.clone().text());
  return res.json();
}

async function queue(env, query = "") {
  const res = await staff(env, "GET", "/staged-sessions" + query);
  assert.equal(res.status, 200);
  return res.json();
}

async function send(env, id, json) {
  const res = await staff(env, "POST", "/staged-sessions/" + id + "/send", json === undefined ? {} : { json });
  return { status: res.status, body: await res.json() };
}

test("staged endpoints need the staff key: 501 when unset, 401 when missing or wrong", async (t) => {
  const { env, sent } = setup(t);
  const id = "A".repeat(32);
  const routes = [
    ["POST", "/staged-sessions", ALEX],
    ["GET", "/staged-sessions", undefined],
    ["POST", "/staged-sessions/" + id + "/send", {}],
    ["POST", "/staged-sessions/" + id + "/discard", {}],
    ["DELETE", "/staged-sessions/" + id + "/discard", undefined]
  ];
  const unset = createTestEnv();
  for (const [method, path, json] of routes) {
    const noKeyConfigured = await staff(unset, method, path, { json });
    assert.equal(noKeyConfigured.status, 501, method + " " + path);
    assert.equal((await noKeyConfigured.json()).code, "staff_not_configured");
    assert.equal((await staff(env, method, path, { json, key: null })).status, 401, method + " " + path);
    const wrong = await staff(env, method, path, { json, key: "wrong-key-not-a-secret-000000001" });
    assert.equal(wrong.status, 401, method + " " + path);
    assert.equal((await wrong.json()).code, "unauthorized");
  }
  assert.deepEqual((await queue(env)).sessions, []);
  assert.equal(sent(), 0);

  // X-Staff-Key works like the other staff routes, and so does a call from the signing page.
  const viaHeader = await staff(env, "GET", "/staged-sessions", { key: null, headers: { "X-Staff-Key": STAFF_KEY } });
  assert.equal(viaHeader.status, 200);
  assert.equal((await staff(env, "GET", "/staged-sessions", { origin: ORIGIN })).status, 200);
  assert.equal((await staff(env, "GET", "/staged-sessions", { origin: "https://elsewhere.example" })).status, 403);
});

test("staging answers staged, with no client URL, and sends nothing", async (t) => {
  const { env, sent } = setup(t, QUO);
  const res = await staff(env, "POST", "/staged-sessions", { json: { ...ALEX, qpPhone: "+15555550101" } });
  assert.equal(res.status, 201);
  const text = await res.text();
  const body = JSON.parse(text);
  assert.deepEqual(body, {
    ok: true,
    id: body.id,
    status: "staged",
    badge: BADGE,
    headerLocked: true,
    sent: false,
    queued: true,
    createdAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 7 * DAY_MS).toISOString(),
    hasClientPhone: true,
    hasClientEmail: true
  });
  assert.match(body.id, /^[A-Za-z0-9_-]{32}$/);
  assert.ok(!text.includes("#client="), "no signing link in the answer");
  assert.ok(!text.includes(APP_URL));
  assert.ok(!/url/i.test(Object.keys(body).join(" ")));
  assert.equal(sent(), 0, "nothing was texted even with SMS on and phones given");

  // Stored in the shape invitations use, staged from the first moment.
  const stored = await readSession(env, body.id);
  assert.equal(stored.status, "staged");
  assert.deepEqual(stored.prefill, ALEX_PREFILL);
  assert.equal(stored.headerLocked, true);
  assert.equal(stored.staged, true);
  assert.equal(stored.source, "sf-eligibility");
  assert.equal(stored.stagedAt, new Date(T0).toISOString());
  assert.deepEqual(stored.recipients, { client: PHONE });
  assert.equal(stored.clientEmail, "alex.sample@example.com");
  assert.equal(stored.includeQp, true);
  assert.equal(stored.includeNp, false);
  assert.equal(stored.nextReminderAt, null, "no reminder is scheduled while staged");
  assert.equal(stored.revision, 1, "created staged in one step: it was never awaiting_client");
});

test("staging accepts fields nested under prefill, MM/DD/YYYY dates, and a blank record number", async (t) => {
  const { env } = setup(t);
  const nested = await stage(env, {
    name: "Alex Sample",
    prefill: { name: "Someone Else", dob: "01/15/1990", medicaidId: "999999999A", agencyName: "Sample Provider", pcpDate: "12/20/2026" },
    recordNumber: "",
    source: "manual-test",
    includeNp: true
  });
  const stored = await readSession(env, nested.id);
  assert.deepEqual(stored.prefill, {
    name: "Alex Sample", dob: "1990-01-15", pcpDate: "2026-12-20", medicaidId: "999999999A", agencyName: "Sample Provider"
  });
  assert.equal(stored.source, "manual-test");
  assert.equal(stored.includeNp, true);
  assert.equal(nested.hasClientPhone, false);
  assert.equal(nested.hasClientEmail, false);

  const nameOnly = await stage(env, { name: "Alex Sample" });
  assert.deepEqual((await readSession(env, nameOnly.id)).prefill, { name: "Alex Sample" });
});

test("a staged session does not exist for the public: GET, pdf, client-submit, complete, complete-np and sms are 404", async (t) => {
  const { env, sent } = setup(t, QUO);
  const { id } = await stage(env);
  const unknown = await call(env, "GET", "/api/sessions/" + "B".repeat(32));
  const unknownBody = await unknown.text();
  assert.equal(unknown.status, 404);

  const meta = await call(env, "GET", "/api/sessions/" + id);
  assert.equal(meta.status, 404);
  const metaBody = await meta.text();
  assert.equal(metaBody, unknownBody, "exactly what an unknown token gets");
  assert.ok(!metaBody.includes("Alex") && !metaBody.includes("999999999A") && !metaBody.includes("staged"));

  assert.equal((await call(env, "GET", "/api/sessions/" + id + "/pdf")).status, 404);
  assert.equal((await call(env, "GET", "/api/sessions/" + id + "/pdf?stage=client")).status, 404);

  const pdfBase64 = b64(await clientSigned("Alex Sample"));
  for (const action of ["client-submit", "complete", "complete-np"]) {
    const res = await call(env, "POST", "/api/sessions/" + id + "/" + action, { json: { pdfBase64 } });
    assert.equal(res.status, 404, action);
    assert.equal(await res.text(), unknownBody, action);
  }
  for (const json of [{ to: PHONE }, {}]) {
    const sms = await call(env, "POST", "/api/sessions/" + id + "/sms", { json });
    assert.equal(sms.status, 404);
    assert.equal(await sms.text(), unknownBody);
  }
  const stored = await readSession(env, id);
  assert.equal(stored.status, "staged");
  assert.equal(stored.hasClientPdf, false);
  assert.equal(sent(), 0);
});

test("the queue lists a staged session with its header fields and badge; the staff index holds none of them", async (t) => {
  const { env } = setup(t);
  const first = await stage(env);
  t.mock.timers.setTime(T0 + 60_000);
  // A label would be copied into the staff index, so staging drops it.
  const second = await stage(env, { name: "Alex Sample", agencyName: "Sample Provider", includeQp: false, label: "Alex Sample 5555550100" });
  assert.equal((await readSession(env, second.id)).label, undefined);
  assert.equal((await readStaffIndex(env)).find((row) => row.token === second.id).label, "");
  // An ordinary invitation is not part of the queue.
  const invite = await call(env, "POST", "/api/invites", { json: { prefill: { name: "Alex Sample" } } });
  assert.equal(invite.status, 201);

  const list = await queue(env);
  assert.equal(list.ok, true);
  assert.equal(list.count, 2);
  assert.equal(list.smsEnabled, false);
  assert.equal(list.smsConfigured, false);
  assert.deepEqual(list.sessions.map((row) => row.id), [second.id, first.id], "newest first");
  assert.deepEqual(list.sessions[1], {
    id: first.id,
    status: "staged",
    badge: BADGE,
    name: "Alex Sample",
    dob: "1990-01-15",
    medicaidId: "999999999A",
    recordNumber: "TEST-0001",
    provider: "Sample Provider",
    clientPhone: PHONE,
    clientEmail: "alex.sample@example.com",
    headerLocked: true,
    source: "sf-eligibility",
    stagedAt: new Date(T0).toISOString(),
    releasedAt: null,
    createdAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 7 * DAY_MS).toISOString(),
    includeQp: true,
    includeNp: false
  });
  assert.equal(list.sessions[0].provider, "Sample Provider", "top-level agencyName is an alias for provider");
  assert.ok(!("label" in list.sessions[0]));
  assert.equal(list.sessions[0].clientPhone, "");
  assert.equal(list.sessions[0].clientEmail, "");
  assert.equal(list.sessions[0].recordNumber, "");
  assert.equal(list.sessions[0].includeQp, false);
  assert.ok(!JSON.stringify(list).includes("#client="), "the queue never carries a signing link");

  // The index knows the session was staged, and nothing about who it is for.
  const entry = (await readStaffIndex(env)).find((row) => row.token === first.id);
  assert.equal(entry.status, "staged");
  assert.equal(entry.staged, true);
  const raw = rawStaffIndex(env);
  for (const secret of ["Alex", "999999999A", "TEST-0001", "5555550100", "example.com", "1990-01-15"]) {
    assert.ok(!raw.includes(secret), "staff index holds " + secret);
  }
  assert.ok(!raw.includes("prefill") && !raw.includes("recipients") && !raw.includes("clientEmail"));

  // An expired staged session leaves the queue.
  t.mock.timers.setTime(T0 + 7 * DAY_MS + 61_000);
  assert.equal((await queue(env)).count, 0);
});

test("send without sendSms releases the session, returns the client URL and sends nothing", async (t) => {
  const { env, sent } = setup(t, QUO);
  const { id } = await stage(env);
  t.mock.timers.setTime(T0 + 3 * HOUR_MS);
  const released = await send(env, id);
  assert.equal(released.status, 200);
  assert.deepEqual(released.body, {
    ok: true,
    id,
    status: "awaiting_client",
    released: true,
    releasedAt: new Date(T0 + 3 * HOUR_MS).toISOString(),
    clientUrl: APP_URL + "#client=" + id,
    headerLocked: true,
    sms: { requested: false, sent: false, reason: "not_requested" }
  });
  assert.equal(sent(), 0, "no provider and no relay was called");

  // Released, and still no automatic reminder scheduled: the client is only texted when staff ask.
  const stored = await readSession(env, id);
  assert.equal(stored.status, "awaiting_client");
  assert.equal(stored.stageEnteredAt, new Date(T0 + 3 * HOUR_MS).toISOString());
  assert.equal(stored.nextReminderAt, null);
  assert.equal((await readStaffIndex(env)).find((row) => row.token === id).nextReminderAt, null);
  assert.deepEqual(stored.prefill, ALEX_PREFILL);
  assert.equal(stored.headerLocked, true);
  assert.equal((await readStaffIndex(env)).find((row) => row.token === id).status, "awaiting_client");

  // It left the queue; ?all=1 still shows it with its current status.
  assert.equal((await queue(env)).count, 0);
  const all = await queue(env, "?all=1");
  assert.equal(all.count, 1);
  assert.equal(all.sessions[0].status, "awaiting_client");
  assert.equal(all.sessions[0].badge, "Sent");

  // Sending again is idempotent: same URL, flagged, still no text. sendSms: false is the same as leaving it out.
  for (const json of [undefined, { sendSms: false }]) {
    const again = await send(env, id, json);
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadyReleased, true);
    assert.equal(again.body.released, true);
    assert.equal(again.body.clientUrl, APP_URL + "#client=" + id);
    assert.equal(again.body.releasedAt, released.body.releasedAt);
    assert.deepEqual(again.body.sms, { requested: false, sent: false, reason: "not_requested" });
  }
  assert.equal(sent(), 0);
  assert.equal((await send(env, id, { sendSms: "yes" })).status, 400);
});

test("after release the public GET is an ordinary invitation with the prefill and headerLocked, and the client can sign", async (t) => {
  const { env, sent } = setup(t);
  const { id } = await stage(env);
  await send(env, id);
  const res = await call(env, "GET", "/api/sessions/" + id);
  assert.equal(res.status, 200);
  const meta = await res.json();
  assert.equal(meta.status, "awaiting_client");
  assert.deepEqual(meta.prefill, ALEX_PREFILL);
  assert.equal(meta.headerLocked, true);
  assert.equal(meta.includeQp, true);
  for (const hidden of ["recipients", "clientEmail", "clientPhone", "source", "staged"]) assert.ok(!(hidden in meta), hidden);

  // A plain invitation's metadata is unchanged: no headerLocked key at all.
  const invite = await (await call(env, "POST", "/api/invites", { json: { prefill: { name: "Alex Sample" } } })).json();
  const plain = await (await call(env, "GET", "/api/sessions/" + invite.token)).json();
  assert.ok(!("headerLocked" in plain));

  const submit = await call(env, "POST", "/api/sessions/" + id + "/client-submit", {
    json: { pdfBase64: b64(await clientSigned("Alex Sample")) }
  });
  assert.equal(submit.status, 200, await submit.clone().text());
  assert.equal((await submit.json()).status, "awaiting_qp");
  const stored = await readSession(env, id);
  assert.equal(stored.prefill, undefined);
  assert.equal(stored.clientEmail, undefined, "the contact email is dropped once the client has signed");
  assert.equal(sent(), 0);
});

test("send with sendSms true while SMS is disabled releases but does not text", async (t) => {
  const { env, sent } = setup(t);
  const { id } = await stage(env);
  const released = await send(env, id, { sendSms: true });
  assert.equal(released.status, 200);
  assert.equal(released.body.status, "awaiting_client");
  assert.equal(released.body.clientUrl, APP_URL + "#client=" + id);
  assert.deepEqual(released.body.sms, { requested: true, sent: false, reason: "sms_disabled" });
  assert.equal(sent(), 0);

  // Credentials alone send nothing either: SMS_ENABLED has to be "true".
  const keysOnly = setup(t, { QUO_API_KEY: "test-quo-key", QUO_FROM_NUMBER: "+15555550123" });
  const other = await stage(keysOnly.env);
  assert.equal((await send(keysOnly.env, other.id, { sendSms: true })).body.sms.reason, "sms_disabled");
  assert.equal(keysOnly.sent(), 0);
});

test("send with sendSms true and SMS on texts the client link once, to the stored phone", async (t) => {
  const { env, provider, relay } = setup(t, QUO);
  const { id } = await stage(env);
  assert.equal(provider.length, 0);
  const released = await send(env, id, { sendSms: true });
  assert.equal(released.status, 200);
  assert.deepEqual(released.body.sms, { requested: true, sent: true, provider: "quo" });
  assert.equal(provider.length, 1);
  assert.equal(relay.length, 0);
  const text = JSON.parse(provider[0].init.body);
  assert.deepEqual(text.to, [PHONE]);
  assert.equal(text.from, "+15555550123");
  assert.ok(text.content.endsWith(APP_URL + "#client=" + id));
  assert.ok(!text.content.includes("Alex") && !text.content.includes("999999999A"), "the text carries no header fields");

  // A retry, right away or days after the release, never texts again.
  for (const later of [0, 61_000, HOUR_MS, 3 * DAY_MS]) {
    t.mock.timers.setTime(T0 + later);
    const again = await send(env, id, { sendSms: true });
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadyReleased, true);
    assert.deepEqual(again.body.sms, { requested: true, sent: false, reason: "already_sent" }, "after " + later + " ms");
    assert.equal((await send(env, id)).body.sms.reason, "not_requested");
    // There is no "send again" on this endpoint: resend, with or without an operationId, changes nothing.
    assert.equal((await send(env, id, { resend: true })).body.sms.reason, "not_requested");
    for (const extra of [{ resend: true }, { resend: true, operationId: "op-resend-000000001" }, { resend: true, operationId: "op-resend-000000002" }]) {
      const tried = await send(env, id, { sendSms: true, ...extra });
      assert.equal(tried.status, 200);
      assert.deepEqual(tried.body.sms, { requested: true, sent: false, reason: "already_sent" });
    }
  }
  assert.equal(provider.length, 1, "one text through the send endpoint, for the life of the link");
});

test("sendSms true with resend true and an operationId texts once, first time and on every retry", async (t) => {
  const { env, provider } = setup(t, QUO);
  const { id } = await stage(env);
  const body = { sendSms: true, resend: true, operationId: "op-resend-000000003" };
  const first = await send(env, id, body);
  assert.equal(first.body.sms.sent, true);
  for (const later of [1000, HOUR_MS, 2 * DAY_MS]) {
    t.mock.timers.setTime(T0 + later);
    assert.equal((await send(env, id, body)).body.sms.reason, "already_sent");
  }
  const racing = await Promise.all([send(env, id, body), send(env, id, body), send(env, id, { sendSms: true })]);
  assert.equal(racing.filter((r) => r.body.sms.sent).length, 0);
  assert.equal(provider.length, 1);
});

test("the first sendSms true after a release without a text sends it, once", async (t) => {
  const { env, provider } = setup(t, QUO);
  const { id } = await stage(env);
  assert.equal((await send(env, id)).body.sms.reason, "not_requested");
  t.mock.timers.setTime(T0 + 2 * DAY_MS);
  const first = await send(env, id, { sendSms: true });
  assert.equal(first.body.alreadyReleased, true);
  assert.equal(first.body.sms.sent, true);
  assert.equal((await send(env, id, { sendSms: true })).body.sms.reason, "already_sent");
  assert.equal(provider.length, 1);

  const other = await stage(env);
  await send(env, other.id);
  const both = await Promise.all([
    send(env, other.id, { sendSms: true, resend: true }),
    send(env, other.id, { sendSms: true })
  ]);
  assert.equal(both.filter((r) => r.body.sms.sent).length, 1);
  assert.equal(provider.length, 2);
});

test("a deferred text in the link's last minute is not sent: reason expiring", async (t) => {
  const { env, provider } = setup(t, QUO);
  const { id, expiresAt } = await stage(env);
  assert.equal((await send(env, id)).body.sms.reason, "not_requested");
  // 15:00 UTC a week on is still daytime in the East, so only the expiry stops it.
  t.mock.timers.setTime(Date.parse(expiresAt) - 59_000);
  const late = await send(env, id, { sendSms: true });
  assert.equal(late.status, 200);
  assert.equal(late.body.alreadyReleased, true);
  assert.deepEqual(late.body.sms, { requested: true, sent: false, reason: "expiring" });
  assert.equal(provider.length, 0);
  assert.equal((await readSession(env, id)).sms.reserved, 0, "no text slot was taken");

  // With a minute or more left the deferred text still goes.
  const other = await stage(env);
  const otherEnds = Date.parse((await readSession(env, other.id)).expiresAt);
  await send(env, other.id);
  t.mock.timers.setTime(otherEnds - 7 * DAY_MS + 3 * HOUR_MS);
  assert.equal((await send(env, other.id, { sendSms: true })).body.sms.sent, true);
  assert.equal(provider.length, 1);
});

test("an unconfirmed text is reported as uncertain, then and later, and is not sent again", async (t) => {
  const { env, provider, reply } = setup(t, QUO);
  const { id } = await stage(env);
  reply.status = 503;
  const released = await send(env, id, { sendSms: true });
  assert.equal(released.status, 200);
  assert.equal(released.body.status, "awaiting_client");
  assert.deepEqual(released.body.sms, { requested: true, sent: false, reason: "uncertain" });
  reply.status = 202;
  t.mock.timers.setTime(T0 + DAY_MS);
  const later = await send(env, id, { sendSms: true });
  assert.deepEqual(later.body.sms, { requested: true, sent: false, reason: "uncertain" });
  assert.deepEqual((await send(env, id, { sendSms: true, resend: true })).body.sms, { requested: true, sent: false, reason: "uncertain" });
  assert.equal(provider.length, 1, "it may have gone out, so it is never tried again from here");

  // A plain refusal gives the text back: the next sendSms true tries again.
  const other = await stage(env);
  reply.status = 400;
  assert.equal((await send(env, other.id, { sendSms: true })).body.sms.reason, "not_sent");
  reply.status = 202;
  assert.equal((await send(env, other.id, { sendSms: true })).body.sms.sent, true);
  assert.equal(provider.length, 3);
});

test("staging refuses a QP, NP or Drive-chain notice phone that is the client's phone", async (t) => {
  const { env, sent } = setup(t, QUO);
  const chain = (noticePhone) => ({ provider: "Sample Provider", client: "Alex Sample", noticePhone });
  // The same number however it is written.
  const bad = [
    { qpPhone: "+15555550100" },
    { qpPhone: "(555) 555-0100" },
    { npPhone: "1 555 555 0100", includeNp: true },
    { driveChain: chain("555.555.0100") },
    { qpPhone: "+15555550101", npPhone: "5555550100" }
  ];
  for (const extra of bad) {
    const res = await staff(env, "POST", "/staged-sessions", { json: { ...ALEX, ...extra } });
    assert.equal(res.status, 400, JSON.stringify(extra));
    const body = await res.json();
    assert.match(body.error, /notification phone must not be the client's phone/);
    assert.equal(body.code, "notice_phone_is_client");
  }
  assert.equal((await queue(env)).count, 0);

  // Different numbers are fine, and so is the same number when no client phone is given.
  const ok = await stage(env, { ...ALEX, qpPhone: "+15555550101", npPhone: "+15555550102", driveChain: chain("+15555550103") });
  const stored = await readSession(env, ok.id);
  assert.equal(stored.qpPhone, "+15555550101");
  assert.equal(stored.driveChain.noticePhone, "+15555550103");
  await stage(env, { name: "Alex Sample", qpPhone: PHONE });

  // An ordinary invitation is unchanged: it may still name one number for both.
  const invite = await call(env, "POST", "/api/invites", { json: { prefill: { name: "Alex Sample" }, clientPhone: PHONE, qpPhone: PHONE } });
  assert.equal(invite.status, 201);
  assert.equal(sent(), 0);
});

test("a staged-origin session never notifies the client's own phone after a Submit, even if a stored state names it", async (t) => {
  const { env, provider, relay } = setup(t, QUO);
  const { id } = await stage(env, {
    ...ALEX, qpPhone: "+15555550101", driveChain: { provider: "Sample Provider", client: "Alex Sample", noticePhone: "+15555550103" }
  });
  // A state as an older version, or a bug, might have stored it: every notice number is the client's.
  const instance = env.SESSION_STATE.instance("session:" + id);
  instance.state = { ...instance.state, qpPhone: PHONE, npPhone: PHONE, notifyPhone: PHONE, driveChain: { ...instance.state.driveChain, noticePhone: PHONE } };

  await send(env, id);
  const released = await readSession(env, id);
  assert.deepEqual(released.recipients, { client: PHONE }, "the client phone itself is kept for staff");
  for (const key of ["qpPhone", "npPhone", "notifyPhone"]) assert.equal(released[key], undefined, key);
  assert.equal(released.driveChain.noticePhone, undefined);
  assert.equal(released.driveChain.client, "Alex Sample");

  const submit = await call(env, "POST", "/api/sessions/" + id + "/client-submit", {
    json: { pdfBase64: b64(await clientSigned("Alex Sample")) }
  });
  assert.equal(submit.status, 200, await submit.clone().text());
  const body = await submit.json();
  assert.equal(body.status, "awaiting_qp");
  assert.equal(body.smsNotification.sent, false);
  assert.equal(body.chain.filed, true, "the PDF is still filed");
  assert.equal(provider.length, 0, "no provider text to the client");
  assert.equal(relay.length, 0, "no relay text to the client");

  // The same holds when the number only appears at the client's Submit (nothing stripped it at release).
  const second = await stage(env, { ...ALEX, driveChain: { provider: "Sample Provider", client: "Alex Sample" } });
  await send(env, second.id);
  const live = env.SESSION_STATE.instance("session:" + second.id);
  live.state = { ...live.state, qpPhone: PHONE, driveChain: { ...live.state.driveChain, noticePhone: PHONE } };
  const again = await call(env, "POST", "/api/sessions/" + second.id + "/client-submit", {
    json: { pdfBase64: b64(await clientSigned("Alex Sample")) }
  });
  assert.equal(again.status, 200);
  assert.equal(provider.length + relay.length, 0);
  const after = await readSession(env, second.id);
  assert.equal(after.qpPhone, undefined);
  assert.equal(after.driveChain.noticePhone, undefined);

  // A different QP number and notice number are still told, as for any link.
  const third = await stage(env, {
    ...ALEX, qpPhone: "+15555550101", driveChain: { provider: "Sample Provider", client: "Alex Sample", noticePhone: "+15555550103" }
  });
  await send(env, third.id);
  const normal = await call(env, "POST", "/api/sessions/" + third.id + "/client-submit", {
    json: { pdfBase64: b64(await clientSigned("Alex Sample")) }
  });
  assert.equal(normal.status, 200);
  const told = [
    ...provider.map((p) => JSON.parse(p.init.body).to[0]),
    ...relay.map((r) => JSON.parse(r.init.body).to)
  ];
  assert.ok(told.length > 0);
  assert.ok(!told.includes(PHONE), "never the client");
});

test("a send that arrives while the release's text is still going out is told already_requested", async (t) => {
  const { env, provider, reply } = setup(t, QUO);
  const { id } = await stage(env);
  let during;
  reply.before = async () => {
    reply.before = null;
    during = await send(env, id, { sendSms: true });
  };
  const first = await send(env, id, { sendSms: true });
  assert.equal(first.body.sms.sent, true);
  assert.equal(during.body.alreadyReleased, true);
  assert.deepEqual(during.body.sms, { requested: true, sent: false, reason: "already_requested" });
  assert.equal(provider.length, 1);
});

test("two sends at once release once and text once", async (t) => {
  const { env, provider } = setup(t, QUO);
  const { id } = await stage(env);
  const results = await Promise.all([send(env, id, { sendSms: true }), send(env, id, { sendSms: true })]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal(results.filter((r) => r.body.alreadyReleased === true).length, 1);
  assert.equal(results.filter((r) => r.body.sms.sent === true).length, 1);
  assert.equal(provider.length, 1);
  assert.equal(results[0].body.releasedAt, results[1].body.releasedAt);
});

test("send still releases when there is no client phone or it is quiet hours, and says why no text went", async (t) => {
  const { env, sent } = setup(t, QUO);
  const noPhone = await stage(env, { name: "Alex Sample", provider: "Sample Provider" });
  const first = await send(env, noPhone.id, { sendSms: true });
  assert.equal(first.body.status, "awaiting_client");
  assert.deepEqual(first.body.sms, { requested: true, sent: false, reason: "no_client_phone" });

  const late = setup(t, QUO, { now: T_QUIET });
  const { id } = await stage(late.env);
  const quiet = await send(late.env, id, { sendSms: true });
  assert.equal(quiet.status, 200);
  assert.equal(quiet.body.status, "awaiting_client");
  assert.deepEqual(quiet.body.sms, { requested: true, sent: false, reason: "quiet_hours" });
  assert.equal(sent() + late.sent(), 0);
});

test("discard revokes a staged session and it leaves the queue", async (t) => {
  const { env, sent } = setup(t, QUO);
  const { id } = await stage(env);
  const other = await stage(env, {
    name: "Alex Sample", driveChain: { provider: "Sample Provider", client: "Alex Sample", noticePhone: PHONE }
  });
  assert.equal((await readSession(env, other.id)).driveChain.client, "Alex Sample");
  const res = await staff(env, "POST", "/staged-sessions/" + id + "/discard");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, "revoked");

  assert.deepEqual((await queue(env)).sessions.map((row) => row.id), [other.id]);
  const stored = await readSession(env, id);
  assert.equal(stored.status, "revoked");
  for (const gone of ["prefill", "recipients", "clientEmail"]) assert.equal(stored[gone], undefined, gone);
  // Discarding again is the same answer; sending it is 410; the public sees a revoked link.
  assert.equal((await staff(env, "POST", "/staged-sessions/" + id + "/discard")).status, 200);
  assert.equal((await send(env, id, { sendSms: true })).status, 410);
  assert.equal((await call(env, "GET", "/api/sessions/" + id)).status, 410);

  // DELETE works too.
  const viaDelete = await staff(env, "DELETE", "/staged-sessions/" + other.id + "/discard");
  assert.equal(viaDelete.status, 200);
  assert.equal((await viaDelete.json()).status, "revoked");
  assert.equal((await queue(env)).count, 0);
  // Nothing that names the client survives a discard, the filing details included.
  const discarded = JSON.stringify(await readSession(env, other.id));
  for (const gone of ["driveChain", "Alex", "5555550100", "prefill", "recipients"]) assert.ok(!discarded.includes(gone), gone);
  const history = await queue(env, "?all=1");
  assert.equal(history.count, 2);
  assert.equal(history.sessions.length, 2);
  assert.deepEqual(history.sessions.map((row) => row.id).sort(), [id, other.id].sort());
  for (const row of history.sessions) {
    assert.equal(row.status, "revoked");
    assert.equal(row.badge, "Revoked");
    assert.equal(row.name + row.dob + row.medicaidId + row.recordNumber + row.clientPhone + row.clientEmail, "");
  }
  assert.equal(sent(), 0);
});

test("discard and send at once: exactly one wins, and the session ends up in that one state", async (t) => {
  for (const order of ["discard-first", "send-first"]) {
    const { env, provider } = setup(t, QUO);
    const { id } = await stage(env);
    const doSend = () => send(env, id, { sendSms: true });
    const doDiscard = async () => {
      const res = await staff(env, "POST", "/staged-sessions/" + id + "/discard");
      return { status: res.status, body: await res.json() };
    };
    const [a, b] = await Promise.all(order === "send-first" ? [doSend(), doDiscard()] : [doDiscard(), doSend()]);
    const sendResult = order === "send-first" ? a : b;
    const discardResult = order === "send-first" ? b : a;
    const stored = await readSession(env, id);
    if (sendResult.status === 200) {
      assert.equal(discardResult.status, 409, order);
      assert.equal(stored.status, "awaiting_client");
      assert.equal(provider.length, 1);
      assert.equal((await call(env, "GET", "/api/sessions/" + id)).status, 200);
    } else {
      assert.equal(sendResult.status, 410, order);
      assert.equal(discardResult.status, 200, order);
      assert.equal(stored.status, "revoked");
      assert.equal(stored.releasedAt, undefined);
      assert.equal(provider.length, 0, "a discarded session is never texted");
      assert.equal((await call(env, "GET", "/api/sessions/" + id)).status, 410);
    }
    assert.equal((await queue(env)).count, 0);
    assert.equal((await readStaffIndex(env)).find((row) => row.token === id).status, stored.status);
  }
});

test("a staged session in its last minute is not released", async (t) => {
  const { env, sent } = setup(t, QUO);
  const { id, expiresAt } = await stage(env);
  t.mock.timers.setTime(Date.parse(expiresAt) - 61_000);
  const other = await stage(env, { ...ALEX, source: "second" });
  t.mock.timers.setTime(Date.parse(expiresAt) - 30_000);
  const refused = await send(env, id, { sendSms: true });
  assert.equal(refused.status, 410);
  assert.equal(refused.body.status, "expiring");
  assert.equal((await readSession(env, id)).status, "staged");
  assert.equal((await call(env, "GET", "/api/sessions/" + id)).status, 404);
  assert.equal(sent(), 0);
  // With a minute or more left it still goes, and discard works to the end.
  assert.equal((await send(env, other.id)).status, 200);
  assert.equal((await staff(env, "POST", "/staged-sessions/" + id + "/discard")).status, 200);
});

test("discard on a released session is 409 and leaves the live link alone; unknown ids are 404", async (t) => {
  const { env } = setup(t);
  const { id } = await stage(env);
  await send(env, id);
  for (const method of ["POST", "DELETE"]) {
    const res = await staff(env, method, "/staged-sessions/" + id + "/discard");
    assert.equal(res.status, 409, method);
    const body = await res.json();
    assert.equal(body.code, "not_staged");
    assert.equal(body.status, "awaiting_client");
  }
  assert.equal((await readSession(env, id)).status, "awaiting_client");
  assert.equal((await call(env, "GET", "/api/sessions/" + id)).status, 200);

  // A link that was never staged cannot be discarded or "sent" through these routes.
  const invite = await (await call(env, "POST", "/api/invites", { json: { prefill: { name: "Alex Sample" } } })).json();
  assert.equal((await staff(env, "POST", "/staged-sessions/" + invite.token + "/discard")).status, 409);
  assert.equal((await send(env, invite.token)).status, 409);

  const unknown = "C".repeat(32);
  assert.equal((await staff(env, "POST", "/staged-sessions/" + unknown + "/discard")).status, 404);
  assert.equal((await send(env, unknown)).status, 404);
  assert.equal((await send(env, "not a token")).status, 404);
  assert.equal((await staff(env, "GET", "/staged-sessions/" + id + "/send")).status, 405);

  // Past its expiry a staged session is gone for send and discard alike.
  const expiring = await stage(env);
  t.mock.timers.setTime(T0 + 7 * DAY_MS + 1000);
  assert.equal((await send(env, expiring.id)).status, 404);
  assert.equal((await staff(env, "POST", "/staged-sessions/" + expiring.id + "/discard")).status, 404);
});

test("staging validates the name, date of birth, phone and email", async (t) => {
  const { env, sent } = setup(t, QUO);
  const bad = [
    [{ ...ALEX, name: undefined }, /name is required/],
    [{ ...ALEX, name: "   " }, /name is required/],
    [{ ...ALEX, name: ["Alex Sample"] }, /name must be text/],
    [{ ...ALEX, name: 12345 }, /name must be text/],
    [{ ...ALEX, name: undefined, prefill: { name: 12345 } }, /name must be text/],
    [{ ...ALEX, provider: 7 }, /provider must be text/],
    [{ ...ALEX, includeQp: null }, /includeQp and includeNp must be booleans/],
    [{ ...ALEX, includeNp: null }, /includeQp and includeNp must be booleans/],
    [{ ...ALEX, dob: "1990-02-30" }, /dob must be a real date/],
    [{ ...ALEX, dob: "13/45/1990" }, /dob must be a real date/],
    [{ ...ALEX, dob: "January 15" }, /dob must be a real date/],
    [{ ...ALEX, pcpDate: "2026-13-01" }, /pcpDate must be a real date/],
    [{ ...ALEX, clientPhone: "555-01" }, /clientPhone must be a valid phone number/],
    [{ ...ALEX, clientPhone: "call me" }, /clientPhone must be a valid phone number/],
    [{ ...ALEX, clientEmail: "alex.sample" }, /clientEmail must be a valid email/],
    [{ ...ALEX, clientEmail: 12 }, /clientEmail must be a valid email/],
    [{ ...ALEX, includeQp: "yes" }, /includeQp and includeNp must be booleans/],
    [{ ...ALEX, operationId: "short" }, /operationId/],
    [{ ...ALEX, prefill: "Alex Sample" }, /prefill must be an object/]
  ];
  for (const [json, message] of bad) {
    const res = await staff(env, "POST", "/staged-sessions", { json });
    assert.equal(res.status, 400, JSON.stringify(json));
    assert.match((await res.json()).error, message);
  }
  const notJson = await call(env, "POST", "/api/staff/staged-sessions", {
    origin: null, headers: { Authorization: "Bearer " + STAFF_KEY }
  });
  assert.equal(notJson.status, 400);
  assert.equal((await queue(env)).count, 0, "nothing was staged");
  assert.equal(sent(), 0);
});

test("an operationId retry returns the same staged session, and a different body is refused", async (t) => {
  const { env, sent } = setup(t, QUO);
  const operationId = "op-staged-0000000001";
  const first = await stage(env, { ...ALEX, operationId });
  t.mock.timers.setTime(T0 + 5000);
  const retry = await stage(env, { ...ALEX, operationId });
  assert.equal(retry.id, first.id);
  assert.deepEqual(retry, first);
  assert.equal((await queue(env)).count, 1);

  const different = await staff(env, "POST", "/staged-sessions", { json: { ...ALEX, name: "Alex Sample Jr", operationId } });
  assert.equal(different.status, 409);
  assert.equal((await different.json()).code, "operation_conflict");
  // The same ID cannot turn a staged session into a live invitation either.
  const asInvite = await call(env, "POST", "/api/invites", {
    json: { prefill: ALEX_PREFILL, clientPhone: PHONE, includeQp: true, includeNp: false, operationId }
  });
  assert.equal(asInvite.status, 409);

  // A retry after staff released it finds the same session and does not put it back in the queue.
  await send(env, first.id);
  const late = await stage(env, { ...ALEX, operationId });
  assert.equal(late.id, first.id);
  assert.equal(late.status, "awaiting_client");
  assert.equal(late.sent, true);
  assert.equal(late.queued, false, "released: it is no longer waiting in the queue");
  assert.equal((await readSession(env, first.id)).status, "awaiting_client");
  assert.equal((await queue(env)).count, 0);
  assert.equal(sent(), 0);
});

test("creation retries at once make one staged session", async (t) => {
  const { env, sent } = setup(t, QUO);
  const body = { ...ALEX, operationId: "op-staged-0000000002" };
  const results = await Promise.all([1, 2, 3, 4].map(() => stage(env, body)));
  assert.equal(new Set(results.map((r) => r.id)).size, 1);
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.equal(results[0].status, "staged");
  assert.equal(results[0].sent, false);
  assert.equal(results[0].queued, true);
  const list = await queue(env);
  assert.equal(list.count, 1);
  assert.equal(list.sessions[0].id, results[0].id);
  assert.equal((await readStaffIndex(env)).length, 1);
  assert.equal(sent(), 0);
});

test("a staging the staff list could not record is 201 queued:false, and the same operationId lists it later", async (t) => {
  const { env, sent } = setup(t, QUO);
  // The staff list refuses every write while `down` is true; reads and everything else still work.
  let down = true;
  let refusedWrites = 0;
  const indexId = String(env.SESSION_STATE.idFromName("staff:index"));
  const get = env.SESSION_STATE.get.bind(env.SESSION_STATE);
  env.SESSION_STATE.get = (id) => {
    const stub = get(id);
    if (String(id) !== indexId) return stub;
    return {
      fetch(url, init) {
        if (down && String(url).endsWith("/index-upsert")) {
          refusedWrites++;
          return Promise.reject(new Error("staff list unavailable"));
        }
        return stub.fetch(url, init);
      }
    };
  };
  const body = { ...ALEX, operationId: "op-staged-0000000009" };
  const first = await stage(env, body);
  assert.equal(first.status, "staged");
  assert.equal(first.sent, false);
  assert.equal(first.queued, false, "it says plainly that it is not in the queue");
  assert.equal(refusedWrites, 3, "three tries before giving up");
  assert.equal((await queue(env)).count, 0);
  assert.equal((await readSession(env, first.id)).status, "staged", "still staged: nothing was sent");

  // The list is back: the same operationId returns the same session and lists it. No second session.
  down = false;
  const retry = await stage(env, body);
  assert.equal(retry.id, first.id);
  assert.equal(retry.queued, true);
  assert.equal(retry.sent, false);
  const listed = await queue(env);
  assert.equal(listed.count, 1);
  assert.equal(listed.sessions[0].id, first.id);
  assert.equal((await readSession(env, first.id)).status, "staged");
  assert.equal(sent(), 0, "nothing left the Worker");
});

test("retrying a staging whose session was discarded is 409 discarded, never sent", async (t) => {
  const { env, sent } = setup(t, QUO);
  const body = { ...ALEX, operationId: "op-staged-0000000003" };
  const { id } = await stage(env, body);
  assert.equal((await staff(env, "POST", "/staged-sessions/" + id + "/discard")).status, 200);
  const retry = await staff(env, "POST", "/staged-sessions", { json: body });
  assert.equal(retry.status, 409);
  const answer = await retry.json();
  assert.equal(answer.code, "discarded");
  assert.equal(answer.id, id);
  assert.equal(answer.status, "revoked");
  assert.equal(answer.sent, false);
  assert.equal(answer.queued, false);
  assert.equal((await queue(env)).count, 0);
  // A new operationId stages it afresh.
  const fresh = await stage(env, { ...ALEX, operationId: "op-staged-0000000004" });
  assert.notEqual(fresh.id, id);
  assert.equal(fresh.sent, false);
  assert.equal(fresh.queued, true);

  // Released and then revoked as a live link: also refused, and it says the link had been sent.
  const live = { ...ALEX, operationId: "op-staged-0000000005" };
  const sentOne = await stage(env, live);
  await send(env, sentOne.id);
  assert.equal((await staff(env, "POST", "/sessions/" + sentOne.id + "/revoke")).status, 200);
  const again = await staff(env, "POST", "/staged-sessions", { json: live });
  assert.equal(again.status, 409);
  const revoked = await again.json();
  assert.equal(revoked.code, "revoked");
  assert.equal(revoked.sent, true);
  assert.equal(sent(), 0);
});

test("the staff dashboard list shows the staged badge and no client URL while staged", async (t) => {
  const { env } = setup(t);
  const { id } = await stage(env);
  const list = await (await staff(env, "GET", "/sessions")).json();
  const row = list.sessions.find((r) => r.token === id);
  assert.equal(row.status, "staged");
  assert.equal(row.badge, BADGE);
  for (const key of ["clientUrl", "qpUrl", "npUrl", "activeUrl", "activeStage"]) assert.equal(row[key], null, key);
  assert.equal(row.hasRecipientForCurrentStage, false);
  assert.equal(row.nextReminderAt, null);
  assert.ok(!JSON.stringify(list).includes("#client=" + id));

  await send(env, id);
  const after = (await (await staff(env, "GET", "/sessions")).json()).sessions.find((r) => r.token === id);
  assert.equal(after.badge, "Sent");
  assert.equal(after.clientUrl, APP_URL + "#client=" + id);
  assert.equal(after.hasRecipientForCurrentStage, true);
});

test("the staff reminder endpoint never texts a staged session, and pausing it is refused", async (t) => {
  const { env, sent } = setup(t, QUO);
  const { id } = await stage(env);
  for (const json of [undefined, { to: PHONE }, { to: PHONE, overrideQuietHours: true }]) {
    const res = await staff(env, "POST", "/sessions/" + id + "/remind", json === undefined ? {} : { json });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "staged");
  }
  assert.equal((await staff(env, "POST", "/sessions/" + id + "/reminders", { json: { paused: true } })).status, 409);
  assert.equal((await readSession(env, id)).status, "staged");
  assert.equal(sent(), 0);
});

test("the hourly cron never texts a session that began staged: not while staged, not after release, not after any later step", async (t) => {
  const QP_PHONE = "+15555550101";
  const { env, provider, relay } = setup(t, QUO);
  const { id } = await stage(env, { ...ALEX, qpPhone: QP_PHONE });
  await stage(env, { ...ALEX, source: "never-released" });
  const cron = () => worker.scheduled({}, env, { waitUntil() {} });
  const nextReminder = async () => {
    const stored = await readSession(env, id);
    const entry = (await readStaffIndex(env)).find((row) => row.token === id);
    return [stored.nextReminderAt, entry.nextReminderAt];
  };
  /** Run the cron at each hour offset from T0 and expect it to send nothing. */
  const quietCron = async (hours, why) => {
    const before = provider.length;
    for (const hour of hours) {
      t.mock.timers.setTime(T0 + hour * HOUR_MS);
      assert.equal((await cron()).sent, 0, why + " (hour " + hour + ")");
    }
    assert.equal(provider.length, before, why);
    assert.deepEqual(await nextReminder(), [null, null], why);
  };

  await quietCron([1, 23], "while staged");

  // Released without a text. A plain invitation would be reminded a day later; this one never is.
  t.mock.timers.setTime(T0 + 24 * HOUR_MS);
  assert.equal((await send(env, id)).body.sms.reason, "not_requested");
  await quietCron([25, 48, 49, 72], "after release");

  // A manual staff reminder is fine, and it does not start automatic ones.
  const manual = await staff(env, "POST", "/sessions/" + id + "/remind");
  assert.equal(manual.status, 200, await manual.clone().text());
  assert.equal((await manual.json()).nextReminderAt, null);
  assert.equal(provider.length, 1);
  assert.deepEqual(JSON.parse(provider[0].init.body).to, [PHONE]);
  await quietCron([73, 97], "after a manual reminder");

  // Pausing and resuming does not schedule one either.
  for (const paused of [true, false]) {
    const res = await staff(env, "POST", "/sessions/" + id + "/reminders", { json: { paused } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).nextReminderAt, null);
  }
  await quietCron([98, 121], "after pause and resume");

  // The client signs. The QP is told once, as for any link (a result of the client's own Submit);
  // no reminder is scheduled for the QP stage and the client is not texted.
  const submit = await call(env, "POST", "/api/sessions/" + id + "/client-submit", {
    json: { pdfBase64: b64(await clientSigned("Alex Sample")) }
  });
  assert.equal(submit.status, 200);
  assert.equal((await submit.json()).status, "awaiting_qp");
  assert.equal(provider.length, 2);
  assert.deepEqual(JSON.parse(provider[1].init.body).to, [QP_PHONE]);
  await quietCron([122, 146, 160], "after the client signed");
  assert.equal(relay.length, 0);

  // A plain invitation with a client phone is still reminded by the same cron: only staged-origin links are exempt.
  const plain = setup(t, QUO, { now: T0 });
  const invite = await call(plain.env, "POST", "/api/invites", { json: { prefill: { name: "Alex Sample" }, clientPhone: PHONE } });
  assert.equal(invite.status, 201);
  t.mock.timers.setTime(T0 + 25 * HOUR_MS);
  assert.equal((await worker.scheduled({}, plain.env, { waitUntil() {} })).sent, 1);
  assert.equal(plain.provider.length, 1);
});

test("Moore Divine Care is not special-cased in the Worker: it is staged like any provider", async (t) => {
  const { env, sent } = setup(t, QUO);
  const moore = await stage(env, { ...ALEX, provider: "Moore Divine Care" });
  const sample = await stage(env, ALEX);
  const strip = ({ id, ...rest }) => rest;
  assert.deepEqual(strip(moore), strip(sample));
  assert.equal(moore.status, "staged");
  const stored = await readSession(env, moore.id);
  assert.equal(stored.prefill.agencyName, "Moore Divine Care");
  assert.equal(stored.agencyName, "Moore Divine Care");
  const expected = await readSession(env, sample.id);
  for (const key of ["status", "includeQp", "includeNp", "headerLocked", "staged", "source", "nextReminderAt"]) {
    assert.deepEqual(stored[key], expected[key], key);
  }
  assert.equal((await call(env, "GET", "/api/sessions/" + moore.id)).status, 404);
  const released = await send(env, moore.id);
  assert.equal(released.body.status, "awaiting_client");
  assert.equal(sent(), 0);

  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(!/moore|divine/i.test(source), "the Worker source names no provider");
});
