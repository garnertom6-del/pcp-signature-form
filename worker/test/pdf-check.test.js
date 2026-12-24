// Checks for Section I, II and III (A) before the Worker stores a signed page.
// Run with: node --test worker/test/pdf-check.test.js
// Everything here is synthetic: no real names, IDs, phone numbers, or keys.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/index.js";
import { inspectPlanPage, sameClientPage, PdfCheckError, TEMPLATE_STREAMS, TIMESTAMP_FOOTER_AREA } from "../src/pdf-check.js";
import { createTestEnv, completedPdfBytes } from "./harness.js";
import { CLIENT_CHECKS, NP_CHECKS,
  TEMPLATE, PAGE_WIDTH, PAGE_HEIGHT, clientSigned, dualSigned, npSigned, alteredDual, altered, otherPage, fakePdf,
  stamped, inheritRotation, inheritSize, moveDrawingAt, drawForm, degrees, PDFDocument, PDFName, PDFOperator, PDFRawStream
} from "./pdf-fixtures.js";

const PAGES_ORIGIN = "https://garnertom6-del.github.io";
const API = "https://pcp-signature-sessions.example.workers.dev";
const NOT_OUR_PAGE = "This PDF is not a Plan Signatures page from this form.";
const NOT_THIS_CLIENT = "This dual-signed PDF does not contain the client-signed page behind this link, so it was not saved.";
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

function call(env, method, path, { origin = PAGES_ORIGIN, json } = {}) {
  const init = { method, headers: {} };
  if (origin) init.headers.Origin = origin;
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers["Content-Type"] = "application/json";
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

async function meta(env, token) {
  return (await call(env, "GET", "/api/sessions/" + token)).json();
}

/**
 * `bytes` with one byte changed in the middle of the client page's largest
 * stream (the picture of the printed form). Same object, same length, same
 * dictionary: only the bytes differ.
 */
async function oneByteChanged(bytes) {
  const client = await inspectPlanPage(CLIENT);
  const [number] = [...client.streams].filter(([, stream]) => stream.type !== "ObjStm" && stream.type !== "XRef")
    .sort((a, b) => (b[1].to - b[1].from) - (a[1].to - a[1].from))[0];
  const target = (await inspectPlanPage(bytes)).streams.get(number);
  const copy = bytes.slice();
  copy[target.from + ((target.to - target.from) >> 1)] ^= 0xff;
  return copy;
}

/** Points the page's picture of the printed form (/X1) at another image that is already in the file. */
function swapFormPicture(pdf, page) {
  const pictures = page.node.Resources().lookup(PDFName.of("XObject"));
  const other = pictures.entries().find(([name]) => name !== PDFName.of("X1"));
  pictures.set(PDFName.of("X1"), other[1]);
}

/** Every staged PDF of one link, whichever stage it belongs to. */
function stagedKeys(env, token) {
  return env.SESSIONS.keys().filter((key) => key.startsWith("pdf:completed:" + token + ":"));
}

/* --------------------------------------------- #2 the upload is this page */

test("a new session only starts from one upright Plan Signatures page built on the bundled blank page", async () => {
  const env = makeEnv();
  const refused = [
    ["a different page of the same size", await otherPage()],
    ["the page turned on its side", await altered(CLIENT, (pdf, page) => page.setRotation(degrees(90)))],
    ["the page turned upside down", await altered(CLIENT, (pdf, page) => page.setRotation(degrees(180)))],
    ["a landscape page", await altered(CLIENT, (pdf, page) => page.setSize(PAGE_HEIGHT, PAGE_WIDTH))],
    ["a landscape page of another form", await otherPage(PAGE_HEIGHT, PAGE_WIDTH)],
    ["a letter-size page", await altered(CLIENT, (pdf, page) => page.setSize(612, 792))],
    ["two pages", await altered(CLIENT, (pdf) => { pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]); })],
    ["a file cut short", CLIENT.subarray(0, Math.floor(CLIENT.length * 0.6))],
    ["a file missing its last bytes", CLIENT.subarray(0, CLIENT.length - 40)],
    ["bytes that only start like a PDF", fakePdf("client-signed")],
    // #H4 A link starts from the client's stage of the page: Section I signed, Section II untouched.
    ["the bundled blank page, which nobody has signed", TEMPLATE],
    ["the blank page signed only by the QP", await dualSigned(TEMPLATE, "Jordan Quinn")],
    ["a page that is already dual-signed", DUAL],
    ["the client's page turned on its side by its page list", await altered(CLIENT, inheritRotation(90))]
  ];
  for (const [label, bytes] of refused) {
    const res = await create(env, { pdfBase64: toBase64(bytes) });
    assert.equal(res.status, 422, label);
    assert.deepEqual(await res.json(), { ok: false, error: NOT_OUR_PAGE }, label);
  }
  assert.deepEqual(env.SESSIONS.keys(), [], "nothing is stored for a refused page");
  assert.deepEqual(env.SESSION_STATE.names(), []);

  // What the page really uploads is taken: with pdf-lib's packed objects or without.
  for (const [label, bytes] of [
    ["client-signed page", CLIENT],
    ["client-signed page saved without object streams", await clientSigned("Alex Sample", { useObjectStreams: false })]
  ]) {
    assert.equal((await create(env, { pdfBase64: toBase64(bytes) })).status, 201, label);
  }
});

/* ---------------------------- #H4 each stage holds all its required marks */

const SECTION_I = [...CLIENT_CHECKS, "personSig", "personPrint", "personDate", "personTime"];
const SECTION_II = ["qpSig", "qpDate", "qpTime", "qpAgency"];
const SECTION_III = [...NP_CHECKS, "npSig", "npPrint", "npLicense", "npDate"];
const HEADER = { header: "Header" };

// A check consists of two strokes, as in drawCheckPdf in the signing page.
function checkAt(x, top) {
  return (pdf, page) => {
    const a = { x: x + 1.3, y: PAGE_HEIGHT - top - 3.6 };
    const b = { x: x + 2.9, y: PAGE_HEIGHT - top - 5.6 };
    const c = { x: x + 5.7, y: PAGE_HEIGHT - top - 1.4 };
    page.drawLine({ start: a, end: b, thickness: 0.95, lineCap: 1 });
    page.drawLine({ start: b, end: c, thickness: 0.95, lineCap: 1 });
  };
}

// Exercise drawing operators that pdf-lib does not emit via page.drawText.
function withDrawing(source, operations) {
  return altered(source, (pdf, page) => {
    const stream = pdf.context.flateStream("q\n" + operations + "\nQ\n");
    page.node.Contents().push(pdf.context.register(stream));
  });
}

test("#H4 what the page draws in client mode starts a link, whatever shape the signature takes", async () => {
  const env = makeEnv();
  const accepted = [
    ["every Section I mark at its largest, with typed header values", await stamped(TEMPLATE, SECTION_I, HEADER)],
    ["the same page saved without object streams", await stamped(TEMPLATE, SECTION_I, { ...HEADER, save: { useObjectStreams: false } })],
    ["a tall, narrow signature", await stamped(TEMPLATE, [...CLIENT_CHECKS, { field: "personSig", width: 1.2 }, "personPrint", "personDate"])],
    ["a long, flat signature", await stamped(TEMPLATE, [...CLIENT_CHECKS, { field: "personSig", height: 0.9 }, "personPrint", "personDate"])],
    ["a typed print name", await stamped(TEMPLATE, [...CLIENT_CHECKS, "personSig", { field: "personPrint", text: "Test" }, "personDate"])],
    ["a typed value in the rightmost header field", await stamped(CLIENT, [{ x: 528, bottom: 46.2, text: "TESTTEST00" }])],
    ["a Section I checkbox", await altered(CLIENT, checkAt(57.31, 73.97))],
    ["the client and the legally responsible person", await stamped(TEMPLATE, [...SECTION_I, "lrpSig", "lrpPrint", "lrpDate", "lrpTime"])],
    ["a typed LRP name", await stamped(TEMPLATE, [...SECTION_I, "lrpSig", { field: "lrpPrint", text: "Test" }, "lrpDate"])]
  ];
  for (const [label, bytes] of accepted) {
    assert.equal((await create(env, { pdfBase64: toBase64(bytes) })).status, 201, label);
  }

  const strict = makeEnv();
  const refused = [
    ["missing Section I checkboxes", await stamped(TEMPLATE, ["personSig", "personPrint", "personDate"])],
    ["a signature alone", await stamped(TEMPLATE, ["personSig"])],
    ["no printed name", await stamped(TEMPLATE, ["personSig", "personDate"], HEADER)],
    ["no date", await stamped(TEMPLATE, ["personSig", "personPrint", "personTime"])],
    ["print in the signature column", await stamped(TEMPLATE, ["personSig", { field: "personPrint", x: 75 }, "personDate"])],
    ["a typed date", await stamped(TEMPLATE, ["personSig", "personPrint", { field: "personDate", text: "Date" }])],
    ["a typed signature", await stamped(TEMPLATE, [{ field: "personSig", text: "Test" }, "personPrint", "personDate"])],
    ["the legally responsible person alone", await stamped(TEMPLATE, ["lrpSig", "lrpPrint", "lrpDate"])],
    ["the LRP signature and date alone", await stamped(TEMPLATE, ["lrpSig", "lrpDate"])],
    ["incomplete LRP row without print", await stamped(CLIENT, ["lrpSig", "lrpDate"])],
    ["incomplete LRP row without signature", await stamped(CLIENT, ["lrpPrint", "lrpDate"])],
    ["incomplete LRP row without date", await stamped(CLIENT, ["lrpSig", "lrpPrint"])],
    ["LRP time alone", await stamped(CLIENT, ["lrpTime"])],
    ["LRP text alone", await stamped(CLIENT, [{ field: "lrpPrint", text: "Test" }])],
    ["a date and a printed name with no signature", await stamped(TEMPLATE, ["personPrint", "personDate", "personTime"])],
    ["typed header values and nothing else", await stamped(TEMPLATE, [], HEADER)],
    ["a signature that sits below Section I", await stamped(TEMPLATE, [{ field: "personSig", bottom: 330 }, "personPrint", "personDate"])],
    ["a signature whose numbers say Section I but which is moved off it", await stamped(TEMPLATE, [{ field: "personSig", shift: [0, -300] }, "personPrint", "personDate"])],
    ["a signature squeezed to no height at all", await stamped(TEMPLATE, [{ field: "personSig", height: 0.001 }, "personPrint", "personDate"])],
    // Every stream is the client's own, but a new one ahead of them slides the printed form across the sheet.
    ["a signed client page whose printed form was moved on the sheet", await altered(CLIENT, moveDrawingAt(0, 12, 0))],
    ["a signed client page with a drawing on it that is not a picture", await altered(CLIENT, drawForm(300, 400, 120, 40))],
    ["a signed client page with the QP's date already on it", await stamped(CLIENT, ["qpDate"])],
    ["a signed client page with the agency already printed in Section II", await stamped(CLIENT, ["qpAgency"])],
    ["typed agency in Section II", await stamped(CLIENT, [{ field: "qpAgency", text: "Test" }])],
    ["a picture overlapping the top of Section II", await stamped(CLIENT, [{ x: 90, bottom: 244, width: 7, height: 10 }])],
    ["a picture overlapping the bottom of Section III", await stamped(CLIENT, [{ x: 90, bottom: 470, width: 7, height: 10 }])],
    ["a Section III date", await stamped(CLIENT, ["npDate"])],
    ["a Section III checkbox", await altered(CLIENT, checkAt(458.22, 424.41))],
    ["a page signed in both sections in one go", await stamped(TEMPLATE, [...SECTION_I, ...SECTION_II])]
  ];
  for (const [label, bytes] of refused) {
    const res = await create(strict, { pdfBase64: toBase64(bytes) });
    assert.equal(res.status, 422, label);
    assert.deepEqual(await res.json(), { ok: false, error: NOT_OUR_PAGE }, label);
  }
  assert.deepEqual(strict.SESSIONS.keys(), [], "nothing is stored for a page at the wrong stage");
  assert.deepEqual(strict.SESSION_STATE.names(), []);
});

test("#H4 QP requires a signature, agency and date with no edits outside Section II", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const stored = env.SESSIONS.keys().length;
  const refused = [
    ["typed header values and nothing else", await stamped(CLIENT, [], HEADER)],
    ["a signature alone", await stamped(CLIENT, ["qpSig"])],
    ["no agency", await stamped(CLIENT, ["qpSig", "qpDate"])],
    ["no date", await stamped(CLIENT, ["qpSig", "qpAgency", "qpTime"])],
    ["signature outside its column", await stamped(CLIENT, [{ field: "qpSig", x: 90 }, "qpAgency", "qpDate"])],
    ["date in the time column", await stamped(CLIENT, ["qpSig", "qpAgency", { field: "qpDate", x: 510 }])],
    ["a typed date", await stamped(CLIENT, ["qpSig", "qpAgency", { field: "qpDate", text: "Date" }])],
    ["a typed signature", await stamped(CLIENT, [{ field: "qpSig", text: "Test" }, "qpAgency", "qpDate"])],
    ["a whitespace-only agency", await stamped(CLIENT, ["qpSig", "qpDate", { field: "qpAgency", text: "    " }])],
    ["full Section II with new header text", await stamped(CLIENT, SECTION_II, HEADER)],
    ["full Section II with extra NP text", await stamped(CLIENT, [...SECTION_II, { field: "npPrint", text: "Test" }])],
    ["full Section II with an extra NP picture", await stamped(CLIENT, [...SECTION_II, "npDate"])],
    ["the QP's date, time and agency with no signature", await stamped(CLIENT, ["qpDate", "qpTime", "qpAgency"])],
    ["a second signature in Section I", await stamped(CLIENT, ["lrpSig", "lrpDate"])],
    ["a signature that sits below Section II", await stamped(CLIENT, [{ field: "qpSig", bottom: 330 }, "qpAgency", "qpDate"])],
    ["a signature whose numbers say Section II but which is moved off it", await stamped(CLIENT, [{ field: "qpSig", shift: [0, -200] }, "qpAgency", "qpDate"])],
    ["a signature squeezed to no width at all", await stamped(CLIENT, [{ field: "qpSig", width: 0.001 }, "qpAgency", "qpDate"])],
    ["the QP's signature together with a picture over Section I", await stamped(CLIENT, [...SECTION_II, { field: "personSig", width: 100 }])],
    ["the QP's signature together with drawing that cannot be read", await alteredDual(CLIENT, (pdf, page) => {
      page.pushOperators(PDFOperator.of("BI"), PDFOperator.of("ID"), PDFOperator.of("EI"));
    })],
    ["the QP's signature together with a drawing that is not a picture", await alteredDual(CLIENT, drawForm(75, 150, 146, 60))],
    ["the QP's signature with the client's marks drawn a second time", await altered(DUAL, (pdf, page) => {
      const contents = page.node.Contents();
      contents.push(contents.get(4));
    })]
  ];
  for (const [label, bytes] of refused) {
    const res = await complete(env, token, { pdfBase64: toBase64(bytes), agencyName: "Wrong File Agency" });
    assert.equal(res.status, 422, label);
    assert.deepEqual(await res.json(), { ok: false, error: NOT_THIS_CLIENT }, label);
    const found = await meta(env, token);
    assert.equal(found.status, "awaiting_qp", label);
    assert.equal(found.agencyName, "Welliance Care", label);
    assert.equal(env.SESSIONS.keys().length, stored, label + ": nothing is staged");
  }

  // The same session is still usable with a full Section II and an unchanged header.
  const finished = await stamped(CLIENT, SECTION_II);
  assert.equal((await complete(env, token, { pdfBase64: toBase64(finished) })).status, 200);
  assert.deepEqual(await completedPdfBytes(env, token), finished);
});

test("#H4 a Section II signature counts where it lands on the page, at every size the page can draw it", async () => {
  const env = makeEnv();
  const finishes = [
    ["a typed agency", await stamped(CLIENT, ["qpSig", { field: "qpAgency", text: "Test" }, "qpDate"])],
    ["a tall, narrow signature", await stamped(CLIENT, [{ field: "qpSig", width: 1.2 }, "qpAgency", "qpDate"])],
    ["a long, flat signature", await stamped(CLIENT, [{ field: "qpSig", height: 0.9 }, "qpAgency", "qpDate"])],
    ["a signature saved without object streams", await stamped(CLIENT, SECTION_II, { save: { useObjectStreams: false } })],
    // Its own numbers put it off the page. The move before it brings it onto the Section II line.
    ["a signature moved onto Section II", await stamped(CLIENT, [{ field: "qpSig", x: -71.6, bottom: 221.95, shift: [150, -40] }, "qpAgency", "qpDate"])]
  ];
  for (const [label, bytes] of finishes) {
    const { token } = await createSession(env);
    assert.equal((await complete(env, token, { pdfBase64: toBase64(bytes) })).status, 200, label);
    assert.deepEqual(await completedPdfBytes(env, token), bytes, label);
  }
});

test("#H4 Section III needs all four fields and preserves the exact QP page", async () => {
  const env = makeEnv();
  const { token } = await createSession(env, { includeNp: true });
  assert.equal((await complete(env, token)).status, 200);
  const submit = (bytes) => call(env, "POST", "/api/sessions/" + token + "/complete-np", {
    json: { pdfBase64: toBase64(bytes), npName: "Test", npLicense: "Test" }
  });
  const stored = env.SESSIONS.keys();
  const signed = await npSigned(DUAL);
  const refused = [
    ["missing Section III checkboxes", await stamped(DUAL, ["npSig", "npPrint", "npLicense", "npDate"])],
    ["signature alone", await stamped(DUAL, ["npSig"])],
    ["missing signature", await stamped(DUAL, ["npPrint", "npLicense", "npDate"])],
    ["missing printed name", await stamped(DUAL, ["npSig", "npLicense", "npDate"])],
    ["missing license", await stamped(DUAL, ["npSig", "npPrint", "npDate"])],
    ["missing date", await stamped(DUAL, ["npSig", "npPrint", "npLicense"])],
    ["a typed signature", await stamped(DUAL, [{ field: "npSig", text: "Test" }, "npPrint", "npLicense", "npDate"])],
    ["typed date", await stamped(DUAL, ["npSig", "npPrint", "npLicense", { field: "npDate", text: "Date" }])],
    ["license above the signature row", await stamped(DUAL, ["npSig", "npPrint", { field: "npLicense", bottom: 434 }, "npDate"])],
    ["license in another column", await stamped(DUAL, ["npSig", "npPrint", { field: "npLicense", x: 344 }, "npDate"])],
    ["extra header text", await stamped(DUAL, SECTION_III, HEADER)],
    ["extra Section I picture", await stamped(DUAL, [...SECTION_III, "personDate"])],
    ["extra Section II text", await stamped(DUAL, [...SECTION_III, { field: "qpAgency", text: "Test" }])],
    ["extra picture past the right edge", await stamped(DUAL, [...SECTION_III, { x: 578, bottom: 448, width: 5, height: 5 }])],
    ["extra check outside Section III (A)", await altered(signed, checkAt(458.22, 470))],
    ["client alone as base", await npSigned(CLIENT)],
    ["a different QP as base", await npSigned(DUAL_RIVAL)],
    // pdf-lib appends a restore and the NP overlay immediately after the QP stream.
    ["prior QP marks moved", await altered(signed, moveDrawingAt(-3, 12, 0))],
    ["changed prior resources", await altered(signed, swapFormPicture)],
    ["changed prior catalog", await altered(signed, (pdf) => pdf.catalog.set(PDFName.of("PageMode"), PDFName.of("FullScreen")))],
    ["changed prior document title", await altered(signed, (pdf) => pdf.setTitle("Test"))],
    ["new annotation", await altered(signed, (pdf, page) => {
      page.node.addAnnot(pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "Square", Rect: [80, 700, 150, 720] })));
    })]
  ];
  for (const [label, bytes] of refused) {
    assert.equal((await submit(bytes)).status, 422, label);
    assert.equal((await meta(env, token)).status, "awaiting_np", label);
    assert.deepEqual(env.SESSIONS.keys(), stored, label);
  }
  const typed = await stamped(DUAL, [
    ...NP_CHECKS, "npSig", { field: "npPrint", text: "Test NP" }, { field: "npLicense", text: "Test" }, "npDate"
  ]);
  assert.equal((await submit(typed)).status, 200);
  assert.deepEqual(await completedPdfBytes(env, token), typed);
});

test("#H4 position all text-showing operators using the current text and graphics matrices", async () => {
  const client = await inspectPlanPage(CLIENT);
  const partial = await stamped(CLIENT, ["qpSig", "qpDate"]);
  // Each draws the agency at (270, 510) in PDF coordinates, in the Section II row.
  for (const operations of [
    "BT /F1 8 Tf 1 0 0 1 270 510 Tm (Test) Tj ET",
    "1 0 0 1 20 10 cm BT /F1 8 Tf 250 500 Td [(Te) 20 (st)] TJ ET",
    "BT /F1 8 Tf 1 0 0 1 270 530 Tm 0 -10 TD (Test) ' ET",
    'BT /F1 8 Tf 10 TL 270 520 Td 0 0 (Test) " ET'
  ]) {
    sameClientPage(client, await inspectPlanPage(await withDrawing(partial, operations)), { stage: "qp" });
  }
  for (const operations of [
    "1 0 0 1 0 90 cm BT /F1 8 Tf 1 0 0 1 270 510 Tm (Test) Tj ET",
    "BT /F1 8 Tf 270 510 Td 0 90 Td [(Test)] TJ ET",
    "BT /F1 8 Tf 270 510 Td [(A) -50000 (B)] TJ ET",
    "BT /F1 8 Tf 270 510 Td 90 Ts (Test) Tj ET",
    "BT /F1 72 Tf 270 510 Td (Test) Tj ET",
    "BT /F1 8 Tf 270 510 Td 100 TL (Test) ' ET",
    'BT /F1 8 Tf 270 510 Td 100 TL 0 0 (Test) " ET'
  ]) {
    const upload = await inspectPlanPage(await withDrawing(DUAL, operations));
    assert.throws(() => sameClientPage(client, upload), PdfCheckError, operations);
  }
  for (const show of ["() Tj", "<202020> Tj", "[( ) 10 <>] TJ", "3 Tr (Test) Tj"]) {
    const upload = await inspectPlanPage(await withDrawing(partial, "BT /F1 8 Tf 270 510 Td " + show + " ET"));
    assert.throws(() => sameClientPage(client, upload), PdfCheckError, show);
  }
});

test("#H4 vector lines and rectangles must stay inside the current signing area", async () => {
  const client = await inspectPlanPage(CLIENT);
  const dual = await inspectPlanPage(DUAL);
  const signed = await npSigned(DUAL);
  const check = "0.95 w 1 3 m 3 1 l 6 6 l S";
  const inside = await withDrawing(signed, "1 0 0 1 458 340 cm " + check);
  sameClientPage(dual, await inspectPlanPage(inside), { stage: "np" });
  for (const [previous, source, stage, operations] of [
    [client, DUAL, "qp", "90 510 m 110 600 l S"],
    [client, DUAL, "qp", "90 510 m 110 510 l 100 w S"],
    [client, DUAL, "qp", "90 510 100 90 re f"],
    [client, DUAL, "qp", "1 0 0 1 458 340 cm " + check],
    [dual, signed, "np", "1 0 0 1 458 510 cm " + check],
    [dual, signed, "np", "90 310 100 -10 re f"]
  ]) {
    const upload = await inspectPlanPage(await withDrawing(source, operations));
    assert.throws(() => sameClientPage(previous, upload, { stage }), PdfCheckError, operations);
  }
});

test("#H4 the stage checks give each failure its own reason", async () => {
  const clientStage = { template: true, stage: "client" };
  const starting = [
    [TEMPLATE, /no Section I signature/],
    [await stamped(TEMPLATE, [], HEADER), /no Section I signature/],
    [await stamped(TEMPLATE, ["personPrint", "personDate"]), /no Section I signature/],
    [await stamped(TEMPLATE, [{ field: "personSig", shift: [0, -40] }]), /no Section I signature/],
    [DUAL, /already holds Section II marks/],
    [await dualSigned(TEMPLATE, "Jordan Quinn"), /already holds Section II marks/],
    [await stamped(CLIENT, ["qpDate"]), /already holds Section II marks/],
    [await altered(CLIENT, (pdf, page) => { page.pushOperators(PDFOperator.of("BI")); }), /inline image/],
    [await altered(CLIENT, drawForm(300, 400, 120, 40)), /not a picture/],
    [await altered(CLIENT, moveDrawingAt(0, 12, 0)), /printed form is not where it belongs/],
    [await altered(CLIENT, moveDrawingAt(1, 0, -30)), /printed form is not where it belongs/]
  ];
  for (const [bytes, reason] of starting) {
    await assert.rejects(inspectPlanPage(bytes, clientStage), (err) => err instanceof PdfCheckError && reason.test(err.message), String(reason));
  }
  await inspectPlanPage(CLIENT, clientStage);
  // The client's stage is a stage of the bundled page, so asking for the stage alone checks the page as well.
  await inspectPlanPage(CLIENT, { stage: "client" });
  await assert.rejects(inspectPlanPage(await otherPage(), { stage: "client" }),
    (err) => err instanceof PdfCheckError && /blank page is not in the file/.test(err.message));
  // A stage this check does not know is a mistake in the caller, never a pass.
  await assert.rejects(inspectPlanPage(CLIENT, { template: true, stage: "Client" }), TypeError);
  // Without a stage the check means what it always did: one upright Plan Signatures page, signed or not.
  await inspectPlanPage(TEMPLATE, { template: true });
  await inspectPlanPage(DUAL, { template: true });
  await inspectPlanPage(await altered(CLIENT, (pdf, page) => { page.pushOperators(PDFOperator.of("BI")); }), { template: true });

  const client = await inspectPlanPage(CLIENT);
  const dual = await inspectPlanPage(DUAL);
  assert.throws(() => sameClientPage(client, dual, { stage: "other" }), TypeError);
  const finishing = [
    [await stamped(CLIENT, [], HEADER), /no Section II signature/],
    [await stamped(CLIENT, ["qpDate", "qpTime", "qpAgency"]), /no Section II signature/],
    [await stamped(CLIENT, [{ field: "qpSig", shift: [0, -200] }]), /no Section II signature/],
    [await stamped(CLIENT, [...SECTION_II, { field: "personSig", width: 100 }]), /outside Section II/],
    [await alteredDual(CLIENT, (pdf, page) => { page.pushOperators(PDFOperator.of("BI")); }), /inline image/],
    [await altered(DUAL, moveDrawingAt(1, 0, -90)), /no longer sit where they were/],
    [await altered(DUAL, moveDrawingAt(4, 12, 0)), /no longer sit where they were/],
    [await altered(DUAL, (pdf, page) => { const c = page.node.Contents(); c.push(c.get(4)); }), /no longer sit where they were/],
    [await alteredDual(CLIENT, drawForm(75, 150, 146, 60)), /not a picture/],
    // Two megabytes of spaces pack down to a couple of kilobytes. The drawing is only followed so far.
    [await alteredDual(CLIENT, (pdf, page) => {
      page.node.Contents().push(pdf.context.register(pdf.context.flateStream(new Uint8Array(2 * 1024 * 1024).fill(32))));
    }), /drawing instructions are too large/],
    [await alteredDual(CLIENT, (pdf, page) => {
      const contents = page.node.Contents();
      for (let extra = 0; extra < 60; extra++) contents.push(contents.get(0));
    }), /too many content streams/]
  ];
  for (const [bytes, reason] of finishing) {
    const upload = await inspectPlanPage(bytes);
    assert.throws(() => sameClientPage(client, upload), (err) => err instanceof PdfCheckError && reason.test(err.message), String(reason));
  }
  sameClientPage(client, await inspectPlanPage(await stamped(CLIENT, SECTION_II)));
});

test("NEW-M1 checks the origin and actual width and height independently", async () => {
  const env = makeEnv();
  const withBox = (x, y, width, height, box = "MediaBox") =>
    altered(CLIENT, (pdf, page) => page.node.set(PDFName.of(box), pdf.context.obj([x, y, x + width, y + height])));
  for (const [label, bytes] of [
    ["narrow page with both endpoints within tolerance", await withBox(2, 0, PAGE_WIDTH - 4, PAGE_HEIGHT)],
    ["tall page with both endpoints within tolerance", await withBox(0, -2, PAGE_WIDTH, PAGE_HEIGHT + 4)],
    ["horizontal origin outside tolerance", await withBox(-4, 0, PAGE_WIDTH, PAGE_HEIGHT)],
    ["vertical origin outside tolerance", await withBox(0, 4, PAGE_WIDTH, PAGE_HEIGHT)],
    ["mismatched crop", await withBox(0, 2, PAGE_WIDTH, PAGE_HEIGHT - 4, "CropBox")]
  ]) {
    await assert.rejects(inspectPlanPage(bytes, { stage: "client" }), PdfCheckError, label);
    assert.equal((await create(env, { pdfBase64: toBase64(bytes) })).status, 422, label);
  }
  // These endpoints are four points off, but width, height and origin are all within two points.
  const valid = await withBox(2, -2, PAGE_WIDTH + 2, PAGE_HEIGHT - 2);
  assert.equal((await create(env, { pdfBase64: toBase64(valid) })).status, 201);
});

test("#H4 a page takes its rotation and size from its page list, the way pdf-lib reads them", async () => {
  const angleOf = async (bytes) => (await PDFDocument.load(bytes)).getPages()[0].getRotation().angle;
  const rejects = (bytes, reason, options = { template: true }) => assert.rejects(inspectPlanPage(bytes, options),
    (err) => err instanceof PdfCheckError && reason.test(err.message), String(reason));

  // The file from the review: nothing on the page itself, a quarter turn inherited from the page list.
  const sideways = await altered(CLIENT, inheritRotation(90));
  assert.equal(await angleOf(sideways), 90, "pdf-lib, and so the signing page, sees the page on its side");
  await rejects(sideways, /rotated/);
  await rejects(sideways, /rotated/, {});
  await rejects(await altered(CLIENT, inheritRotation(90), { useObjectStreams: false }), /rotated/);
  for (const angle of [180, 270, -90, 45]) await rejects(await altered(CLIENT, inheritRotation(angle)), /rotated/);
  await rejects(await alteredDual(CLIENT, inheritRotation(90)), /rotated/, {});

  // No turn, or whole turns, inherited the same way is an upright page to both.
  for (const angle of [0, 360, -360, 720]) {
    const upright = await altered(CLIENT, inheritRotation(angle));
    assert.ok((await angleOf(upright)) % 360 === 0, "pdf-lib sees " + angle + " as upright too");
    await inspectPlanPage(upright, { template: true, stage: "client" });
  }

  // The page's own entry wins over the page list's, as it does in pdf-lib.
  const ownUpright = await altered(CLIENT, (pdf, page) => { inheritRotation(90)(pdf, page); page.setRotation(degrees(0)); });
  assert.equal(await angleOf(ownUpright), 0);
  await inspectPlanPage(ownUpright, { template: true });
  const ownTurn = await altered(CLIENT, (pdf, page) => { inheritRotation(0)(pdf, page); page.setRotation(degrees(90)); });
  assert.equal(await angleOf(ownTurn), 90);
  await rejects(ownTurn, /rotated/);

  // Size is inherited the same way.
  const inheritedSize = await altered(CLIENT, inheritSize(PAGE_WIDTH, PAGE_HEIGHT));
  const sized = (await PDFDocument.load(inheritedSize)).getPages()[0];
  assert.deepEqual([sized.getWidth(), sized.getHeight()], [PAGE_WIDTH, PAGE_HEIGHT]);
  await inspectPlanPage(inheritedSize, { template: true, stage: "client" });
  await rejects(await altered(CLIENT, inheritSize(PAGE_HEIGHT, PAGE_WIDTH)), /portrait/);
  await rejects(await altered(CLIENT, (pdf) => { pdf.catalog.Pages().set(PDFName.of("CropBox"), pdf.context.obj([0, 0, 300, 300])); }), /portrait/);
  await rejects(await altered(CLIENT, (pdf, page) => { page.node.delete(PDFName.of("MediaBox")); }), /no usable MediaBox/);

  // A page list with a parent of its own could inherit from somewhere this check does not look.
  await rejects(await altered(CLIENT, (pdf) => {
    pdf.catalog.Pages().set(PDFName.of("Parent"), pdf.context.register(pdf.context.obj({ Rotate: 90 })));
  }), /top of the page tree/);
});

test("#H4 a page turned by its page list cannot start a link or finish one, and an inherited whole turn can do both", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const res = await complete(env, token, { pdfBase64: toBase64(await alteredDual(CLIENT, inheritRotation(90))) });
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { ok: false, error: NOT_THIS_CLIENT });
  assert.equal((await meta(env, token)).status, "awaiting_qp");

  const turned = await create(env, { pdfBase64: toBase64(await altered(CLIENT, inheritRotation(270))) });
  assert.equal(turned.status, 422);
  assert.deepEqual(await turned.json(), { ok: false, error: NOT_OUR_PAGE });

  const wholeTurn = await altered(CLIENT, inheritRotation(360));
  const link = await createSession(env, { pdfBase64: toBase64(wholeTurn) });
  const finished = await dualSigned(wholeTurn, "Jordan Quinn");
  assert.equal((await complete(env, link.token, { pdfBase64: toBase64(finished) })).status, 200);
  assert.deepEqual(await completedPdfBytes(env, link.token), finished);
});

test("a finish is only saved when it is this link's client page with Section II added", async () => {
  const env = makeEnv();
  const { token } = await createSession(env);
  const refused = [
    ["another client's dual-signed page", OTHER_CLIENT_DUAL],
    ["another client's signed page", OTHER_CLIENT],
    ["the blank page", TEMPLATE],
    ["the blank page signed only by the QP", await dualSigned(TEMPLATE, "Jordan Quinn")],
    ["a different page of the same size", await otherPage()],
    ["this client's page with nothing added", CLIENT],
    ["the dual-signed page turned on its side", await alteredDual(CLIENT, (pdf, page) => page.setRotation(degrees(90)))],
    ["the dual-signed page as landscape", await alteredDual(CLIENT, (pdf, page) => page.setSize(PAGE_HEIGHT, PAGE_WIDTH))],
    ["the dual-signed page with a second page", await alteredDual(CLIENT, (pdf) => { pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]); })],
    ["the dual-signed page cut short", DUAL.subarray(0, Math.floor(DUAL.length * 0.7))],
    ["the dual-signed page missing its last bytes", DUAL.subarray(0, DUAL.length - 40)],
    ["a page that no longer draws the client's marks", await alteredDual(CLIENT, (pdf, page) => {
      const contents = page.node.Contents();
      contents.remove(contents.size() - 3);
    })],
    ["a page whose form picture was swapped", await alteredDual(CLIENT, swapFormPicture)],
    ["the dual-signed page with one byte of the client page changed", await oneByteChanged(DUAL)],
    // #H4 Every client stream is still there, unchanged and in order, but a new one ahead of them slides the
    // client's page 90 points down the sheet, which would put the client's signature on the Section II line.
    ["the dual-signed page with the client's page moved down the sheet", await altered(DUAL, moveDrawingAt(1, 0, -90))]
  ];
  for (const [label, bytes] of refused) {
    const res = await complete(env, token, { pdfBase64: toBase64(bytes), agencyName: "Wrong File Agency" });
    assert.equal(res.status, 422, label);
    assert.deepEqual(await res.json(), { ok: false, error: NOT_THIS_CLIENT }, label);
    const found = await meta(env, token);
    assert.equal(found.status, "awaiting_qp", label);
    assert.equal(found.agencyName, "Welliance Care", label);
    assert.deepEqual(stagedKeys(env, token), [], label);
  }

  // The right page still goes through afterwards, signed by either QP.
  assert.equal((await complete(env, token, { pdfBase64: toBase64(DUAL_RIVAL) })).status, 200);
  assert.deepEqual(await completedPdfBytes(env, token), DUAL_RIVAL);

  // The same holds the other way round: Alex's dual-signed page cannot finish Blake's link.
  const blake = await createSession(env, { pdfBase64: toBase64(OTHER_CLIENT) });
  assert.equal((await complete(env, blake.token)).status, 422);
  assert.equal((await complete(env, blake.token, { pdfBase64: toBase64(OTHER_CLIENT_DUAL) })).status, 200);
});

test("pages saved without packed objects are checked the same way", async () => {
  const env = makeEnv();
  const plainClient = await clientSigned("Alex Sample", { useObjectStreams: false });
  const plainDual = await dualSigned(plainClient, "Jordan Quinn", { useObjectStreams: false });
  const { token } = await createSession(env, { pdfBase64: toBase64(plainClient) });
  assert.equal((await complete(env, token, { pdfBase64: toBase64(OTHER_CLIENT_DUAL) })).status, 422);
  assert.equal((await complete(env, token, { pdfBase64: toBase64(plainDual) })).status, 200);
  // And a packed finish over a plain client page, which is what a mixed pair of browsers could send.
  const mixed = await createSession(env, { pdfBase64: toBase64(plainClient) });
  assert.equal((await complete(env, mixed.token, { pdfBase64: toBase64(await dualSigned(plainClient, "Jordan Quinn")) })).status, 200);
});

test("the page check gives each kind of wrong file its own reason", async () => {
  const reasons = [
    [CLIENT.subarray(0, CLIENT.length - 40), /cut short/],
    [await altered(CLIENT, (pdf) => { pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]); }), /has 2 pages/],
    [await altered(CLIENT, (pdf, page) => page.setRotation(degrees(90))), /rotated/],
    [await altered(CLIENT, (pdf, page) => page.setRotation(degrees(270))), /rotated/],
    [await altered(CLIENT, (pdf, page) => page.setSize(PAGE_HEIGHT, PAGE_WIDTH)), /portrait/],
    [await altered(CLIENT, (pdf, page) => page.setCropBox(0, 0, 300, 300)), /portrait/],
    [await altered(CLIENT, (pdf, page) => page.node.set(PDFName.of("UserUnit"), pdf.context.obj(2))), /scaled/],
    [await otherPage(), /blank page is not in the file/]
  ];
  for (const [bytes, reason] of reasons) {
    await assert.rejects(inspectPlanPage(bytes, { template: true }), (err) => err instanceof PdfCheckError && reason.test(err.message), String(reason));
  }
  // A full turn is no turn.
  await inspectPlanPage(await altered(CLIENT, (pdf, page) => page.setRotation(degrees(360))), { template: true });

  const client = await inspectPlanPage(CLIENT, { template: true });
  const binding = [
    [OTHER_CLIENT_DUAL, /stream \d+ of the client page/],
    [TEMPLATE, /stream \d+ of the client page is missing/],
    [CLIENT, /nothing was added/],
    [await alteredDual(CLIENT, (pdf, page) => { const c = page.node.Contents(); c.remove(c.size() - 3); }), /no longer draws the client page/],
    [await alteredDual(CLIENT, swapFormPicture), /resource XObject\/X1 changed/],
    [await oneByteChanged(DUAL), /stream \d+ of the client page has different bytes/],
    [await alteredDual(CLIENT, (pdf) => { pdf.catalog.set(PDFName.of("OpenAction"), pdf.context.obj([0])); }), /object \d+ of the client page changed/]
  ];
  for (const [bytes, reason] of binding) {
    const upload = await inspectPlanPage(bytes);
    assert.throws(() => sameClientPage(client, upload), (err) => err instanceof PdfCheckError && reason.test(err.message), String(reason));
  }
  sameClientPage(client, await inspectPlanPage(DUAL));
});

test("the pinned template streams are the ones in assets/plan-signatures-blank.pdf", async () => {
  const pdf = await PDFDocument.load(TEMPLATE);
  const page = pdf.getPages()[0];
  const describe = (ref) => {
    const stream = pdf.context.lookup(ref);
    assert.ok(stream instanceof PDFRawStream);
    return { bytes: stream.contents.length, sha256: createHash("sha256").update(stream.contents).digest("hex") };
  };
  const content = describe(page.node.get(PDFName.of("Contents")));
  const image = describe(page.node.Resources().lookup(PDFName.of("XObject")).get(PDFName.of("X1")));
  assert.deepEqual(TEMPLATE_STREAMS, [{ role: "content", ...content }, { role: "image", ...image }],
    "the blank page changed: update TEMPLATE_STREAMS in worker/src/pdf-check.js");
});

/* ------------------------------------- optional audit timestamp footer */

const FOOTER_TEXT = { text: "Electronically signed 2026-12-21 10:00 AM ET", x: 40, bottom: 750 };
const OUTSIDE_TEXT = { text: "Stray typed text", x: 40, bottom: 700 };
const QP_FIELDS = ["qpSig", "qpAgency", "qpDate"];
const NP_FIELDS = [...NP_CHECKS, "npSig", "npPrint", "npLicense", "npDate"];
const CLIENT_FIELDS = [...CLIENT_CHECKS, "personSig", "personPrint", "personDate"];
const FOOTER_PICTURE = { x: 40, bottom: 750, width: 60, height: 12 };

const acceptsClient = (bytes) => inspectPlanPage(bytes, { template: true, stage: "client" });
const acceptsStage = async (previous, bytes, stage) =>
  sameClientPage(await inspectPlanPage(previous), await inspectPlanPage(bytes), { stage });

test("TIMESTAMP_FOOTER_AREA sits well below Section III, inside the page", () => {
  assert.deepEqual(TIMESTAMP_FOOTER_AREA, { left: 36, right: 560, top: 728, bottom: 764 });
  assert.ok(TIMESTAMP_FOOTER_AREA.bottom <= PAGE_HEIGHT);
  assert.ok(TIMESTAMP_FOOTER_AREA.right <= PAGE_WIDTH);
});

test("typed text inside the timestamp footer passes the client, QP and NP stage checks", async () => {
  const header = { header: "Alex Sample", seed: "footer-client" };
  await acceptsClient(await stamped(TEMPLATE, [...CLIENT_FIELDS, FOOTER_TEXT], header));
  await acceptsStage(CLIENT, await stamped(CLIENT, [...QP_FIELDS, FOOTER_TEXT], { seed: "footer-qp" }), "qp");
  await acceptsStage(DUAL, await stamped(DUAL, [...NP_FIELDS, FOOTER_TEXT], { seed: "footer-np" }), "np");
  await acceptsStage(CLIENT, await stamped(CLIENT, [...NP_FIELDS, FOOTER_TEXT], { seed: "footer-np-direct" }), "np");
});

test("a footer timestamp stamped sequentially on client, then QP, then NP keeps sameClientPage passing at every step", async () => {
  const client = await stamped(TEMPLATE, [...CLIENT_FIELDS, FOOTER_TEXT], { header: "Alex Sample", seed: "seq-client" });
  await acceptsClient(client);
  const qp = await stamped(client, [...QP_FIELDS, { ...FOOTER_TEXT, text: "Electronically signed 2026-12-21 11:00 AM ET" }], { seed: "seq-qp" });
  await acceptsStage(client, qp, "qp");
  const np = await stamped(qp, [...NP_FIELDS, { ...FOOTER_TEXT, text: "Electronically signed 2026-12-21 12:00 PM ET" }], { seed: "seq-np" });
  await acceptsStage(qp, np, "np");
});

test("the same stages still pass without a footer (the footer is optional)", async () => {
  await acceptsClient(CLIENT);
  await acceptsStage(CLIENT, DUAL, "qp");
  await acceptsStage(DUAL, await npSigned(DUAL), "np");
});

test("typed text outside the footer and outside the stage area still fails", async () => {
  const header = { header: "Alex Sample", seed: "stray-client" };
  await assert.rejects(acceptsClient(await stamped(TEMPLATE, [...CLIENT_FIELDS, OUTSIDE_TEXT], header)), PdfCheckError);
  await assert.rejects(
    acceptsStage(CLIENT, await stamped(CLIENT, [...QP_FIELDS, OUTSIDE_TEXT], { seed: "stray-qp" }), "qp"), PdfCheckError);
  await assert.rejects(
    acceptsStage(DUAL, await stamped(DUAL, [...NP_FIELDS, OUTSIDE_TEXT], { seed: "stray-np" }), "np"), PdfCheckError);
  // Just above the footer's top edge and straddling its bottom edge are outside it too.
  const above = { ...FOOTER_TEXT, bottom: 726 };
  const below = { ...FOOTER_TEXT, bottom: PAGE_HEIGHT - 1 };
  const left = { ...FOOTER_TEXT, x: 10 };
  for (const stray of [above, below, left]) {
    await assert.rejects(
      acceptsStage(CLIENT, await stamped(CLIENT, [...QP_FIELDS, stray], { seed: "edge" }), "qp"), PdfCheckError, JSON.stringify(stray));
  }
});

test("a picture or a vector drawing inside the timestamp footer is still refused", async () => {
  const vector = { check: { x: 60, top: 740 } };
  for (const mark of [FOOTER_PICTURE, vector]) {
    const label = mark.check ? "vector" : "picture";
    await assert.rejects(acceptsClient(await stamped(TEMPLATE, [...CLIENT_FIELDS, mark], { header: "Alex Sample", seed: label })), PdfCheckError, "client " + label);
    await assert.rejects(
      acceptsStage(CLIENT, await stamped(CLIENT, [...QP_FIELDS, mark], { seed: label }), "qp"), PdfCheckError, "qp " + label);
    await assert.rejects(
      acceptsStage(DUAL, await stamped(DUAL, [...NP_FIELDS, mark], { seed: label }), "np"), PdfCheckError, "np " + label);
  }
});
