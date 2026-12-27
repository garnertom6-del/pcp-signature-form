// CEO-477: server SMS from the Quo line, and the "signed" notices to the notify number.
// Synthetic data only: every phone number here is a fictional 555-01xx number.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { APP_URL, STAFF_KEY, createTestEnv, readSession } from "./harness.js";
import { clientSigned, dualSigned, npSigned } from "./pdf-fixtures.js";

const ORIGIN = "https://garnertom6-del.github.io";
const API = "https://pcp-signature-sessions.example.workers.dev";
const QUO_URL = "https://api.quo.com/v1/messages";
// 10:00 AM Eastern.
const T0 = Date.UTC(2026, 11, 21, 15, 0, 0);
const FROM = "+15555550123";
const CLIENT_PHONE = "+15555550100";
const QP_PHONE = "+15555550101";
const NOTIFY_PHONE = "+15555550102";
const DEFAULT_NOTIFY = "+15555550103";
const NP_PHONE = "+15555550104";
const OTHER_PHONE = "+15555550105";
const QUO = { SMS_ENABLED: "true", QUO_API_KEY: "test-quo-key", QUO_FROM_NUMBER: FROM };
const OP_A = "op-A-0000000000000001";
const OP_B = "op-B-0000000000000002";

const CLIENT_SIGNED = "PCP signature page: the client signed Section I.";
const QP_READY = "A PCP signature page is ready for your Section II signature";
const NP_READY = "A PCP signature page is ready for your Section III (Service Order) signature";
const COMPLETED = "A PCP signature page has been signed and submitted";

const CLIENT = await clientSigned("Alex Sample");
const DUAL = await dualSigned(CLIENT);
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const qpLink = (token) => APP_URL + "#qp=" + token;

/** An env with a recorder in place of global fetch (the provider) and one in place of the SMS relay. */
const clocked = new WeakSet();
function setup(t, overrides = {}) {
  // One clock per test; a second env in the same test shares it and gets its own recorders.
  if (!clocked.has(t)) {
    clocked.add(t);
    t.mock.timers.enable({ apis: ["Date"], now: T0 });
  }
  const provider = [];
  const relay = [];
  const reply = { status: 202 };
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    provider.push({ url: String(url), init });
    return new Response(JSON.stringify({ data: { id: "test-message" } }), { status: reply.status });
  });
  const env = createTestEnv({
    STAFF_API_KEY: STAFF_KEY,
    SMS_RELAY: { fetch: async (url, init) => { relay.push({ url: String(url), init }); return new Response("{}", { status: 200 }); } },
    RELAY_SECRET: "relay-test",
    ...overrides
  });
  /** Every provider text as { to, content }, in order. Each must be a Quo call from the configured line. */
  const texts = () => provider.map((sent) => {
    assert.equal(sent.url, QUO_URL);
    assert.equal(sent.init.headers.Authorization, "test-quo-key");
    const body = JSON.parse(sent.init.body);
    assert.equal(body.from, FROM);
    assert.equal(body.to.length, 1);
    return { to: body.to[0], content: body.content };
  });
  return { env, provider, relay, reply, texts };
}

function call(env, method, path, { json, headers = {}, origin = ORIGIN } = {}) {
  const init = { method, headers: { ...headers } };
  if (origin) init.headers.Origin = origin;
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["Content-Type"] = "application/json";
  }
  return worker.fetch(new Request(API + path, init), env, { waitUntil() {} });
}

function staff(env, method, path, json) {
  return call(env, method, "/api/staff" + path, { json, origin: null, headers: { Authorization: "Bearer " + STAFF_KEY } });
}

async function invite(env, fields = {}) {
  const res = await call(env, "POST", "/api/invites", { json: { includeQp: true, prefill: { name: "Alex Sample" }, ...fields } });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).token;
}

async function submitClient(env, token, fields = {}) {
  const res = await call(env, "POST", "/api/sessions/" + token + "/client-submit", { json: { pdfBase64: b64(CLIENT), ...fields } });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

async function completeQp(env, token, fields = {}) {
  const res = await call(env, "POST", "/api/sessions/" + token + "/complete", { json: { pdfBase64: b64(DUAL), ...fields } });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

async function stageAndRelease(env, body = {}) {
  const staged = await staff(env, "POST", "/staged-sessions", {
    name: "Alex Sample", dob: "1990-01-15", medicaidId: "999999999A", recordNumber: "TEST-0001",
    provider: "Sample Provider", clientPhone: CLIENT_PHONE, ...body
  });
  assert.equal(staged.status, 201, await staged.clone().text());
  const { id } = await staged.json();
  return { id, release: async (json = {}) => assert.equal((await staff(env, "POST", "/staged-sessions/" + id + "/send", json)).status, 200) };
}

test("the client's Submit texts the QP their link and tells the notify number, through Quo and never the relay", async (t) => {
  const { env, relay, texts } = setup(t, QUO);
  const token = await invite(env, { qpPhone: QP_PHONE, notifyPhone: NOTIFY_PHONE });
  assert.equal(texts().length, 0, "making the link sends nothing");

  const body = await submitClient(env, token, { operationId: OP_A });
  assert.equal(body.status, "awaiting_qp");
  assert.deepEqual(body.smsNotification, { configured: true, sent: true, provider: "quo", notifySent: true });
  assert.deepEqual(texts(), [
    { to: QP_PHONE, content: QP_READY + ": " + qpLink(token) },
    { to: NOTIFY_PHONE, content: CLIENT_SIGNED + " QP Section II link: " + qpLink(token) }
  ]);
  assert.equal(relay.length, 0, "server SMS never goes through the relay");

  const session = await readSession(env, token);
  assert.equal(session.notifyPhone, NOTIFY_PHONE, "the notify number is kept until the page is completed");
  assert.equal(session.sms.reserved, 2, "both texts count against the link's allowance");
  assert.equal(session.sms.operations["auto:client"].sent, true);
  assert.equal(session.sms.operations["auto:client:notify"].sent, true);
  assert.ok(!JSON.stringify(body).includes(NOTIFY_PHONE) && !JSON.stringify(body).includes(QP_PHONE), "no number in the answer");

  // The QP signs: the same notify number gets the completed notice, and is then forgotten.
  const done = await completeQp(env, token, { operationId: OP_B });
  assert.equal(done.status, "completed");
  assert.equal(done.smsNotification.sent, true);
  assert.deepEqual(texts()[2], { to: NOTIFY_PHONE, content: COMPLETED + ": " + qpLink(token) });
  assert.equal(texts().length, 3);
  assert.equal(relay.length, 0);
  assert.equal((await readSession(env, token)).notifyPhone, undefined);
});

test("a retry of the same submission never texts again, at either stage", async (t) => {
  const { env, texts } = setup(t, QUO);
  const token = await invite(env, { qpPhone: QP_PHONE, notifyPhone: NOTIFY_PHONE });
  const first = await submitClient(env, token, { operationId: OP_A });
  assert.equal(texts().length, 2);
  for (let i = 0; i < 2; i++) {
    env.SESSION_STATE.evict("session:" + token);
    assert.deepEqual(await submitClient(env, token, { operationId: OP_A }), first, "the retry gets the stored receipt");
  }
  assert.equal(texts().length, 2);

  const done = await completeQp(env, token, { operationId: OP_B });
  assert.equal(texts().length, 3);
  assert.deepEqual(await completeQp(env, token, { operationId: OP_B }), done);
  // A late retry of the client's Submit after the page is completed sends nothing either.
  await submitClient(env, token, { operationId: OP_A });
  assert.equal(texts().length, 3);
});

test("two copies of the client's Submit at once send each text once", async (t) => {
  const { env, texts } = setup(t, QUO);
  const token = await invite(env, { qpPhone: QP_PHONE, notifyPhone: NOTIFY_PHONE });
  await Promise.all([submitClient(env, token, { operationId: OP_A }), submitClient(env, token, { operationId: OP_A })]);
  assert.deepEqual(texts().map((sent) => sent.to).sort(), [QP_PHONE, NOTIFY_PHONE].sort());
});

test("when the QP phone is the notify number it gets one text, not two", async (t) => {
  const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const token = await invite(env, { qpPhone: QP_PHONE, notifyPhone: "(555) 555-0101" });
  const body = await submitClient(env, token);
  assert.deepEqual(body.smsNotification, { configured: true, sent: true, provider: "quo" });
  assert.deepEqual(texts(), [{ to: QP_PHONE, content: QP_READY + ": " + qpLink(token) }]);

  // The same holds when the QP phone is the default notify number.
  const second = await invite(env, { qpPhone: DEFAULT_NOTIFY });
  await submitClient(env, second);
  assert.deepEqual(texts().slice(1), [{ to: DEFAULT_NOTIFY, content: QP_READY + ": " + qpLink(second) }]);
});

test("a blank text-back phone uses NOTIFY_PHONE for the client-signed notice and the completed notice, and never stores it", async (t) => {
  const { env, relay, texts } = setup(t, { ...QUO, NOTIFY_PHONE: "+1 555 555 0103" });
  const token = await invite(env, { qpPhone: QP_PHONE });
  const body = await submitClient(env, token);
  assert.equal(body.smsNotification.notifySent, true);
  assert.deepEqual(texts(), [
    { to: QP_PHONE, content: QP_READY + ": " + qpLink(token) },
    { to: DEFAULT_NOTIFY, content: CLIENT_SIGNED + " QP Section II link: " + qpLink(token) }
  ]);
  let stored = JSON.stringify(await readSession(env, token));
  assert.ok(!stored.includes("5550103"), "the default is not stored in the session");

  await completeQp(env, token);
  assert.deepEqual(texts()[2], { to: DEFAULT_NOTIFY, content: COMPLETED + ": " + qpLink(token) });
  assert.equal(texts().length, 3);
  stored = JSON.stringify(await readSession(env, token));
  assert.ok(!stored.includes("5550103"));
  assert.equal(relay.length, 0);
});

test("a link's own text-back phone wins over NOTIFY_PHONE", async (t) => {
  const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const token = await invite(env, { qpPhone: QP_PHONE, notifyPhone: NOTIFY_PHONE });
  await submitClient(env, token);
  await completeQp(env, token);
  assert.deepEqual(texts().map((sent) => sent.to), [QP_PHONE, NOTIFY_PHONE, NOTIFY_PHONE]);
});

test("with no QP phone the notify number (or the default) gets the one existing automatic text", async (t) => {
  const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const own = await invite(env, { notifyPhone: NOTIFY_PHONE });
  const body = await submitClient(env, own);
  assert.deepEqual(body.smsNotification, { configured: true, sent: true, provider: "quo" });
  assert.deepEqual(texts(), [{ to: NOTIFY_PHONE, content: QP_READY + ": " + qpLink(own) }]);

  const blank = await invite(env);
  await submitClient(env, blank);
  assert.deepEqual(texts().slice(1), [{ to: DEFAULT_NOTIFY, content: QP_READY + ": " + qpLink(blank) }]);
});

test("a client-only link tells the notify number (or the default) the page is completed, once", async (t) => {
  const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const token = await invite(env, { includeQp: false });
  const body = await submitClient(env, token, { operationId: OP_A });
  assert.equal(body.status, "completed");
  await submitClient(env, token, { operationId: OP_A });
  assert.deepEqual(texts(), [{ to: DEFAULT_NOTIFY, content: COMPLETED + ": " + APP_URL + "#client=" + token }]);
});

test("Hand off to QP (POST /api/sessions, no notifyPhone): the QP's finish tells the default notify number", async (t) => {
  const { env, relay, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const made = await call(env, "POST", "/api/sessions", { json: { pdfBase64: b64(CLIENT), agencyName: "Sample Provider" } });
  assert.equal(made.status, 201);
  const { token } = await made.json();
  assert.equal(texts().length, 0);
  const done = await completeQp(env, token, { operationId: OP_B });
  assert.equal(done.smsNotification.sent, true);
  await completeQp(env, token, { operationId: OP_B });
  assert.deepEqual(texts(), [{ to: DEFAULT_NOTIFY, content: COMPLETED + ": " + qpLink(token) }]);
  assert.equal(relay.length, 0);
});

test("with an NP stage the NP phone still gets its link after the QP signs, and the notify number the completed notice", async (t) => {
  const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const token = await invite(env, { includeNp: true, qpPhone: QP_PHONE, npPhone: NP_PHONE });
  await submitClient(env, token);
  await completeQp(env, token);
  const npLink = APP_URL + "#np=" + token;
  const np = await call(env, "POST", "/api/sessions/" + token + "/complete-np", { json: { pdfBase64: b64(await npSigned(DUAL)) } });
  assert.equal(np.status, 200, await np.clone().text());
  assert.deepEqual(texts(), [
    { to: QP_PHONE, content: QP_READY + ": " + qpLink(token) },
    { to: DEFAULT_NOTIFY, content: CLIENT_SIGNED + " QP Section II link: " + qpLink(token) },
    { to: NP_PHONE, content: NP_READY + ": " + npLink },
    { to: DEFAULT_NOTIFY, content: COMPLETED + ": " + npLink }
  ]);
});

test("NOTIFY_PHONE that is not a phone number is ignored", async (t) => {
  for (const bad of ["", "not-a-phone", "12345", undefined, 15555550103]) {
    const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: bad });
    const token = await invite(env, { qpPhone: QP_PHONE });
    const body = await submitClient(env, token);
    assert.equal(body.smsNotification.notifySent, undefined);
    const done = await completeQp(env, token);
    assert.equal(done.smsNotification.sent, false);
    assert.deepEqual(texts().map((sent) => sent.to), [QP_PHONE]);
  }
});

test("SMS_ENABLED false: nothing is sent, whatever keys and numbers are set", async (t) => {
  const { env, provider, relay } = setup(t, { ...QUO, SMS_ENABLED: "false", NOTIFY_PHONE: DEFAULT_NOTIFY });
  const token = await invite(env, { qpPhone: QP_PHONE, notifyPhone: NOTIFY_PHONE, clientPhone: CLIENT_PHONE });
  const body = await submitClient(env, token);
  assert.deepEqual(body.smsNotification, { configured: false, sent: false });
  const manual = await call(env, "POST", "/api/sessions/" + token + "/sms", { json: { to: QP_PHONE } });
  assert.equal(manual.status, 501);
  const done = await completeQp(env, token);
  assert.deepEqual(done.smsNotification, { configured: false, sent: false });
  assert.equal(provider.length + relay.length, 0);
});

test("SMS on but no QUO_API_KEY yet: no provider, nothing is sent", async (t) => {
  const { env, provider, relay } = setup(t, { SMS_ENABLED: "true", QUO_FROM_NUMBER: FROM, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const token = await invite(env, { qpPhone: QP_PHONE });
  assert.deepEqual((await submitClient(env, token)).smsNotification, { configured: false, sent: false });
  assert.equal((await call(env, "POST", "/api/sessions/" + token + "/sms", { json: { to: QP_PHONE } })).status, 501);
  assert.equal(provider.length + relay.length, 0);
});

test("Twilio still never notifies on its own", async (t) => {
  const { env, provider, relay } = setup(t, {
    SMS_ENABLED: "true", NOTIFY_PHONE: DEFAULT_NOTIFY,
    TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000000", TWILIO_AUTH_TOKEN: "test-twilio-token", TWILIO_FROM_NUMBER: "+15555550124"
  });
  const token = await invite(env, { qpPhone: QP_PHONE, notifyPhone: NOTIFY_PHONE });
  assert.deepEqual((await submitClient(env, token)).smsNotification, { configured: false, sent: false });
  await completeQp(env, token);
  assert.equal(provider.length + relay.length, 0);
});

test("Send SMS via Server works with Quo: the stored QP phone or a given number, from the Quo line", async (t) => {
  const { env, relay, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const token = await invite(env, { qpPhone: QP_PHONE });
  await submitClient(env, token);
  assert.equal(texts().length, 2);

  const stored = await call(env, "POST", "/api/sessions/" + token + "/sms", { json: {} });
  assert.equal(stored.status, 200, await stored.clone().text());
  const answer = await stored.json();
  assert.equal(answer.provider, "quo");
  assert.equal(answer.qpUrl, qpLink(token));
  const given = await call(env, "POST", "/api/sessions/" + token + "/sms", { json: { to: "555-555-0105" } });
  assert.equal(given.status, 200);
  assert.deepEqual(texts().slice(2), [
    { to: QP_PHONE, content: QP_READY + ": " + qpLink(token) },
    { to: OTHER_PHONE, content: QP_READY + ": " + qpLink(token) }
  ]);
  assert.equal(relay.length, 0);
  assert.equal((await readSession(env, token)).sms.reserved, 4);
});

test("the client-signed notice counts against the link's 5 texts and the daily limit", async (t) => {
  t.mock.method(console, "error", () => {});
  const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const token = await invite(env, { qpPhone: QP_PHONE });
  // Four texts by hand leave one slot: the QP's link takes it and the notice is refused.
  for (let i = 0; i < 4; i++) {
    assert.equal((await call(env, "POST", "/api/sessions/" + token + "/sms", { json: { to: OTHER_PHONE } })).status, 200);
  }
  const body = await submitClient(env, token);
  assert.deepEqual(body.smsNotification, { configured: true, sent: true, provider: "quo", notifySent: false });
  assert.equal(texts().length, 5);
  assert.equal(texts()[4].to, QP_PHONE);
  assert.equal((await readSession(env, token)).sms.reserved, 5);
  const done = await completeQp(env, token);
  assert.equal(done.status, "completed", "the signature is saved even though no text could go out");
  assert.equal(texts().length, 5);

  // Daily limit of 1: the QP's link is the day's one provider call.
  const limited = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY, SMS_DAILY_LIMIT: "1" });
  const second = await invite(limited.env, { qpPhone: QP_PHONE });
  const capped = await submitClient(limited.env, second);
  assert.deepEqual(capped.smsNotification, { configured: true, sent: true, provider: "quo", notifySent: false });
  assert.deepEqual(limited.texts().map((sent) => sent.to), [QP_PHONE]);
  assert.equal((await readSession(limited.env, second)).sms.reserved, 1, "the refused notice gave its slot back");
});

test("a provider failure on the notice never undoes the signature, and an unanswered one is not sent twice", async (t) => {
  t.mock.method(console, "error", () => {});
  const { env, provider, reply } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  reply.status = 500;
  const token = await invite(env, { qpPhone: QP_PHONE });
  const body = await submitClient(env, token, { operationId: OP_A });
  assert.equal(body.status, "awaiting_qp");
  assert.deepEqual(body.smsNotification, { configured: true, sent: false, provider: "quo" });
  assert.equal(provider.length, 1, "the QP's link is not known to be sent, so the notice waits behind it");
  reply.status = 202;
  await submitClient(env, token, { operationId: OP_A });
  assert.equal(provider.length, 1, "a text that may have gone out is never sent again");

  // The QP's link went out and the notice got no answer: the notice is not sent twice either.
  const other = await invite(env, { qpPhone: QP_PHONE });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    provider.push({ url: String(url), init });
    return new Response("{}", { status: ++calls === 1 ? 202 : 500 });
  });
  const second = await submitClient(env, other, { operationId: OP_A });
  assert.equal(second.status, "awaiting_qp");
  assert.deepEqual(second.smsNotification, { configured: true, sent: true, provider: "quo", notifySent: false });
  assert.equal(provider.length, 3);
  await submitClient(env, other, { operationId: OP_A });
  assert.equal(provider.length, 3);
});

test("the notice never goes ahead of a QP link that was refused: a retry gives the day's last text to the QP", async (t) => {
  t.mock.method(console, "error", () => {});
  // Two provider calls a day. The QP's link is refused (a 4xx) on the first try.
  const { env, provider, reply, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY, SMS_DAILY_LIMIT: "2" });
  reply.status = 400;
  const token = await invite(env, { qpPhone: QP_PHONE });
  const first = await submitClient(env, token, { operationId: OP_A });
  assert.deepEqual(first.smsNotification, { configured: true, sent: false, provider: "quo" });
  assert.deepEqual(texts().map((sent) => sent.to), [QP_PHONE], "no notice while the QP's link is unsent");
  reply.status = 202;
  const retry = await submitClient(env, token, { operationId: OP_A });
  assert.equal(retry.status, "awaiting_qp");
  assert.deepEqual(texts().map((sent) => sent.to), [QP_PHONE, QP_PHONE], "the retry's one remaining text is the QP's link");
  assert.equal(provider.length, 2);
  assert.equal((await readSession(env, token)).sms.operations["auto:client"].sent, true);
});

test("a client-to-NP link (no QP stage) sends one automatic text at the client's Submit, as before: no client-signed notice", async (t) => {
  const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const npLink = (token) => APP_URL + "#np=" + token;
  const token = await invite(env, { includeQp: false, includeNp: true, npPhone: NP_PHONE, notifyPhone: NOTIFY_PHONE });
  const body = await submitClient(env, token, { operationId: OP_A });
  assert.equal(body.status, "awaiting_np");
  assert.deepEqual(body.smsNotification, { configured: true, sent: true, provider: "quo" });
  await submitClient(env, token, { operationId: OP_A });
  assert.deepEqual(texts(), [{ to: NP_PHONE, content: NP_READY + ": " + npLink(token) }]);
  assert.equal((await readSession(env, token)).sms.operations["auto:client:notify"], undefined);

  // The same with no text-back number: the default is not told at the client's Submit either.
  const bare = await invite(env, { includeQp: false, includeNp: true, npPhone: NP_PHONE });
  await submitClient(env, bare);
  assert.deepEqual(texts().slice(1), [{ to: NP_PHONE, content: NP_READY + ": " + npLink(bare) }]);
});

test("staging sends nothing with server SMS on and a default notify number set", async (t) => {
  const { env, provider, relay } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const { id, release } = await stageAndRelease(env, { qpPhone: QP_PHONE });
  assert.equal(provider.length + relay.length, 0, "staging");
  assert.equal((await call(env, "GET", "/api/sessions/" + id)).status, 404, "a staged token is still 404 for the public");
  assert.equal((await call(env, "POST", "/api/sessions/" + id + "/sms", { json: { to: QP_PHONE } })).status, 404);
  await release();
  assert.equal(provider.length + relay.length, 0, "a release without sendSms");
  await worker.scheduled({ scheduledTime: Date.now() }, env, { waitUntil() {} });
  assert.equal(provider.length + relay.length, 0, "no automatic reminder for a staged-origin session");
});

test("a staged-origin session tells the QP and the default notify number after the client signs, never the client", async (t) => {
  const { env, relay, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const { id, release } = await stageAndRelease(env, { qpPhone: QP_PHONE });
  await release();
  const body = await submitClient(env, id);
  assert.equal(body.status, "awaiting_qp");
  assert.deepEqual(texts(), [
    { to: QP_PHONE, content: QP_READY + ": " + qpLink(id) },
    { to: DEFAULT_NOTIFY, content: CLIENT_SIGNED + " QP Section II link: " + qpLink(id) }
  ]);
  const session = await readSession(env, id);
  assert.match(session.defaultNoticeCheck, /^[0-9a-f]{64}$/, "a mark of the default that was checked");
  assert.ok(!JSON.stringify(session).includes("5550103") && !JSON.stringify(session).includes("5550100"), "never a number");
  assert.equal(session.nextReminderAt, null, "still no automatic reminder");
  await completeQp(env, id);
  assert.deepEqual(texts()[2], { to: DEFAULT_NOTIFY, content: COMPLETED + ": " + qpLink(id) });
  assert.ok(!texts().some((sent) => sent.to === CLIENT_PHONE));
  assert.equal(relay.length, 0);
});

test("a staged-origin session whose client phone is the default notify number never texts it: not at the client's Submit, not at completion", async (t) => {
  // The default is written differently from the stored client phone, and is the same number.
  const { env, provider, relay, texts } = setup(t, { ...QUO, NOTIFY_PHONE: "(555) 555-0100" });
  const { id, release } = await stageAndRelease(env, { qpPhone: QP_PHONE });
  await release();
  const body = await submitClient(env, id, { operationId: OP_A });
  assert.equal(body.status, "awaiting_qp");
  assert.deepEqual(body.smsNotification, { configured: true, sent: true, provider: "quo" });
  assert.deepEqual(texts(), [{ to: QP_PHONE, content: QP_READY + ": " + qpLink(id) }]);

  const session = await readSession(env, id);
  assert.equal(session.recipients, undefined, "the client phone is dropped at the client's Submit, as before");
  assert.equal(session.defaultNoticeCheck, undefined, "the default was not verified safe, so there is no mark");
  assert.ok(!JSON.stringify(session).includes("5550100"), "never the number");

  await submitClient(env, id, { operationId: OP_A });
  const done = await completeQp(env, id, { operationId: OP_B });
  assert.equal(done.status, "completed");
  assert.equal(done.smsNotification.sent, false);
  await completeQp(env, id, { operationId: OP_B });
  assert.equal(provider.length, 1);
  assert.ok(!texts().some((sent) => sent.to === CLIENT_PHONE), "never the client");
  assert.equal(relay.length, 0);

  // With no QP phone at all, the one automatic text would have gone to the default: it does not.
  const bare = await stageAndRelease(env);
  await bare.release();
  const quiet = await submitClient(env, bare.id);
  assert.equal(quiet.smsNotification.sent, false);
  await completeQp(env, bare.id);
  assert.equal(provider.length, 1);

  // An ordinary (not staged) invitation with the same numbers is not affected.
  const plain = await invite(env, { clientPhone: CLIENT_PHONE, qpPhone: QP_PHONE });
  await submitClient(env, plain);
  assert.deepEqual(texts().slice(1).map((sent) => sent.to), [QP_PHONE, CLIENT_PHONE]);
});

/** What a session's Durable Object holds, changed in place: stands in for a state written by an earlier deploy. */
async function rewriteStored(env, token, change) {
  const instance = env.SESSION_STATE.instance("session:" + token);
  await instance.ready;
  change(instance.state);
}

test("a staged-origin session already past Section I with no mark (signed before this check existed) gets no default notice when the QP finishes", async (t) => {
  const { env, provider, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const { id, release } = await stageAndRelease(env, { qpPhone: QP_PHONE });
  await release();
  await submitClient(env, id);
  assert.equal(texts().length, 2);
  // The old state: awaiting_qp, the client phone already dropped, and nothing saying the default was checked.
  await rewriteStored(env, id, (state) => { delete state.defaultNoticeCheck; });
  const old = await readSession(env, id);
  assert.equal(old.status, "awaiting_qp");
  assert.equal(old.staged, true);
  assert.equal(old.recipients, undefined);
  assert.equal(old.defaultNoticeCheck, undefined);

  const done = await completeQp(env, id, { operationId: OP_B });
  assert.equal(done.status, "completed");
  assert.deepEqual(done.smsNotification, { configured: true, sent: false, provider: "quo" });
  await completeQp(env, id, { operationId: OP_B });
  assert.equal(provider.length, 2, "no default notice, on the finish or its retry");

  // The same old state with its own stored text-back number: that number still works as before.
  const own = await stageAndRelease(env, { qpPhone: QP_PHONE });
  await own.release();
  await submitClient(env, own.id);
  await rewriteStored(env, own.id, (state) => { delete state.defaultNoticeCheck; state.notifyPhone = NOTIFY_PHONE; });
  await completeQp(env, own.id);
  assert.deepEqual(texts()[4], { to: NOTIFY_PHONE, content: COMPLETED + ": " + qpLink(own.id) });
  assert.ok(!texts().some((sent) => sent.to === CLIENT_PHONE));
});

test("NOTIFY_PHONE changed between the client's Submit and the QP's finish: a staged-origin session gets no default notice", async (t) => {
  const { env, provider, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const { id, release } = await stageAndRelease(env, { qpPhone: QP_PHONE });
  await release();
  await submitClient(env, id);
  assert.deepEqual(texts().map((sent) => sent.to), [QP_PHONE, DEFAULT_NOTIFY]);

  // The new default happens to be this client's phone, which the session no longer holds.
  env.NOTIFY_PHONE = CLIENT_PHONE;
  const done = await completeQp(env, id, { operationId: OP_B });
  assert.equal(done.status, "completed");
  assert.equal(done.smsNotification.sent, false);
  await completeQp(env, id, { operationId: OP_B });
  assert.equal(provider.length, 2);
  assert.ok(!texts().some((sent) => sent.to === CLIENT_PHONE), "never the client");

  // Any other new default is refused the same way: only the number that was checked is used.
  const second = await stageAndRelease(env, { qpPhone: QP_PHONE });
  env.NOTIFY_PHONE = DEFAULT_NOTIFY;
  await second.release();
  await submitClient(env, second.id);
  env.NOTIFY_PHONE = OTHER_PHONE;
  await completeQp(env, second.id);
  assert.equal(provider.length, 4);
  // Changed back to the number that was checked: a later staged session completes with its notice.
  env.NOTIFY_PHONE = DEFAULT_NOTIFY;
  const third = await stageAndRelease(env, { qpPhone: QP_PHONE });
  await third.release();
  await submitClient(env, third.id);
  await completeQp(env, third.id);
  assert.deepEqual(texts()[6], { to: DEFAULT_NOTIFY, content: COMPLETED + ": " + qpLink(third.id) });

  // A link that was never staged is not bound to a mark: it follows the current default.
  const plain = await invite(env, { qpPhone: QP_PHONE });
  await submitClient(env, plain);
  env.NOTIFY_PHONE = OTHER_PHONE;
  await completeQp(env, plain);
  assert.deepEqual(texts()[9], { to: OTHER_PHONE, content: COMPLETED + ": " + qpLink(plain) });
});

test("a staged session with no client phone on file is marked safe for the default at the client's Submit", async (t) => {
  const { env, texts } = setup(t, { ...QUO, NOTIFY_PHONE: DEFAULT_NOTIFY });
  const { id, release } = await stageAndRelease(env, { clientPhone: undefined, qpPhone: QP_PHONE });
  await release();
  await submitClient(env, id);
  await completeQp(env, id);
  assert.deepEqual(texts().map((sent) => sent.to), [QP_PHONE, DEFAULT_NOTIFY, DEFAULT_NOTIFY]);
});
