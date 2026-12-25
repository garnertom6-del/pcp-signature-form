// CEO-433 TEST chain: synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { createTestEnv } from "./harness.js";
import { clientSigned, dualSigned } from "./pdf-fixtures.js";

const ORIGIN = "https://garnertom6-del.github.io";
const API = "https://pcp-signature-sessions.example.workers.dev";
const TEST_PHONE = "+15555550199"; // fictional stand-in for the one allowed phone
const CLIENT = await clientSigned("Test Client");
const DUAL = await dualSigned(CLIENT, "Test QP");
const b64 = (b) => Buffer.from(b).toString("base64");

function relayStub(calls) {
  return { fetch: async (url, init) => { calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) }); return new Response("{}", { status: 200 }); } };
}
function call(env, method, path, { json, headers = {}, origin = ORIGIN } = {}) {
  const init = { method, headers: { ...headers } };
  if (origin) init.headers.Origin = origin;
  if (json !== undefined) { init.body = JSON.stringify(json); init.headers["Content-Type"] = "application/json"; }
  return worker.fetch(new Request(API + path, init), env, { waitUntil() {} });
}

test("chain: client submit queues Section I PDF and texts QP link + CEO notice; QP submit queues final PDF and notice", async () => {
  const calls = [];
  const env = createTestEnv({ SMS_RELAY: relayStub(calls), RELAY_SECRET: "relay-test", FILING_KEY: "filing-test" });
  const inv = await call(env, "POST", "/api/invites", { json: {
    includeQp: true, includeNp: false, qpPhone: TEST_PHONE, qpAgency: "Welliance Care (TEST)",
    prefill: { name: "Test Client", dob: "1990-01-01", medicaidId: "000000000T", recordNumber: "TEST0001", pcpDate: "2026-12-25", agencyName: "Welliance Care (TEST)" },
    driveChain: { provider: "Welliance Care (TEST)", client: "Test Client", noticePhone: TEST_PHONE }
  } });
  assert.equal(inv.status, 201, await inv.clone().text());
  const { token } = await inv.json();
  const meta = await (await call(env, "GET", "/api/sessions/" + token)).json();
  assert.equal(meta.prefill.name, "Test Client");
  assert.equal(calls.length, 0);

  const sub = await call(env, "POST", "/api/sessions/" + token + "/client-submit", { json: { pdfBase64: b64(CLIENT), signatureDate: "2026-12-25" } });
  assert.equal(sub.status, 200);
  const sb = await sub.json();
  assert.equal(sb.status, "awaiting_qp");
  assert.deepEqual(sb.chain, { filed: true, qpLinkSent: true, noticeSent: true });
  assert.equal(calls.length, 2);
  assert.match(calls[0].body.content, /#qp=/);
  assert.ok(calls[0].body.content.includes(token));
  assert.match(calls[1].body.content, /Section I/);
  assert.equal(calls[0].auth, "Bearer relay-test");

  // repeat submit does not text twice
  const again = await call(env, "POST", "/api/sessions/" + token + "/client-submit", { json: { pdfBase64: b64(CLIENT), signatureDate: "2026-12-25" } });
  assert.ok([200, 409].includes(again.status));
  assert.equal(calls.length, 2);

  const qp = await call(env, "POST", "/api/sessions/" + token + "/complete", { json: { pdfBase64: b64(DUAL), agencyName: "Welliance Care (TEST)" } });
  assert.equal(qp.status, 200, await qp.clone().text());
  const qb = await qp.json();
  assert.equal(qb.status, "completed");
  assert.deepEqual(qb.chain, { filed: true, noticeSent: true });
  assert.equal(calls.length, 3);
  assert.match(calls[2].body.content, /Section II/);

  // filing outbox needs the key
  assert.equal((await call(env, "GET", "/api/filings", { origin: null })).status, 401);
  const list = await (await call(env, "GET", "/api/filings", { origin: null, headers: { Authorization: "Bearer filing-test" } })).json();
  assert.equal(list.items.length, 2);
  const names = list.items.map((i) => i.filename).sort();
  assert.deepEqual(names, [
    "PCP_Signature_FINAL_client_and_QP_signed_Test_Client_2026-12-25.pdf",
    "PCP_Signature_SectionI_client_signed_Test_Client_2026-12-25.pdf"
  ]);
  for (const stage of ["client", "qp"]) {
    const pdf = await call(env, "GET", "/api/filings/" + token + "/" + stage + "/pdf", { origin: null, headers: { Authorization: "Bearer filing-test" } });
    assert.equal(pdf.status, 200);
    const bytes = new Uint8Array(await pdf.arrayBuffer());
    assert.equal(Buffer.from(bytes.slice(0, 4)).toString(), "%PDF");
  }
  const done = await call(env, "POST", "/api/filings/" + token + "/client/filed", { origin: null, json: { driveFileId: "abc" }, headers: { Authorization: "Bearer filing-test" } });
  assert.equal(done.status, 200);
  const list2 = await (await call(env, "GET", "/api/filings", { origin: null, headers: { Authorization: "Bearer filing-test" } })).json();
  assert.equal(list2.items.filter((i) => i.filed).length, 1);
});

test("chain: links without driveChain behave as before (no filing, no relay texts)", async () => {
  const calls = [];
  const env = createTestEnv({ SMS_RELAY: relayStub(calls), RELAY_SECRET: "relay-test", FILING_KEY: "filing-test" });
  const inv = await call(env, "POST", "/api/invites", { json: { includeQp: true, qpPhone: TEST_PHONE, prefill: { name: "Test Client" } } });
  const { token } = await inv.json();
  const sub = await (await call(env, "POST", "/api/sessions/" + token + "/client-submit", { json: { pdfBase64: b64(CLIENT) } })).json();
  assert.equal(sub.chain, undefined);
  assert.equal(calls.length, 0);
  const list = await (await call(env, "GET", "/api/filings", { origin: null, headers: { Authorization: "Bearer filing-test" } })).json();
  assert.equal(list.items.length, 0);
});
