const test = require("node:test");
const assert = require("node:assert/strict");
const { inflateSync } = require("node:zlib");
const PDFLib = require("./pdf-lib.min.js");
const { TIMESTAMP_FOOTER: footer, formatAuditTimestamp } = require("./form-stamp.js");
const { mergeSignedPageIntoPcp, stampAuditTimestampOnPage } = require("./pcp-merge.js");

const timestampText = formatAuditTimestamp({ clientSignedAt: "2026-12-24T14:15:00Z" });
let signedPageBytes, inspectPlanPage, sameClientPage;
test.before(async () => {
  ({ inspectPlanPage, sameClientPage } = await import("./worker/src/pdf-check.js"));
  const { clientSigned } = await import("./worker/test/pdf-fixtures.js");
  signedPageBytes = await clientSigned("Alex Sample");
});

async function fullPcp(count) {
  const pdf = await PDFLib.PDFDocument.create();
  // Different widths let us check page order after replacement.
  for (let i = 0; i < count; i++) pdf.addPage([600 + i, 800]);
  return pdf.save();
}

async function extractPage(pdf, index) {
  const single = await PDFLib.PDFDocument.create();
  const [page] = await single.copyPages(pdf, [index]);
  single.addPage(page);
  return single.save();
}

function footerMarks(inspected) {
  return inspected.page.marks.filter(mark => mark.kind === "text" && mark.top >= footer.top);
}

function auditLine(inspected) {
  const marks = footerMarks(inspected);
  assert.equal(marks.length, 1);
  const [mark] = marks;
  assert.equal(mark.left, footer.x);
  assert.ok(Math.abs(mark.origin.top - footer.baselineTop) < 0.01);
  assert.ok(mark.left > footer.left && mark.right < footer.right && mark.right - mark.left <= footer.maxW);
  assert.ok(mark.top > footer.top && mark.bottom < footer.bottom);
  const { from, to } = inspected.streams.get(mark.stream);
  const operators = inflateSync(inspected.bytes.subarray(from, to)).toString("ascii");
  assert.match(operators, /\/Helvetica-\d+ 6\.5 Tf/);
  assert.match(operators, /0\.38 0\.38 0\.38 rg/);
  const hex = operators.match(/<([0-9A-F]+)> Tj/)[1];
  return Buffer.from(hex, "hex").toString("ascii");
}

test("OFF by default replaces or appends in order and adds no audit text", async () => {
  for (const [mode, count, expected, action, replaced] of [
    ["replace_last", 3, [600, 601, 595.44], "replace_last", 3],
    ["replace_last", 1, [595.44], "replace_last", 1],
    ["append", 2, [600, 601, 595.44], "append", null],
    ["replace_index", 3, [600, 595.44, 602], "replace_index", 2],
    [undefined, 1, [600, 595.44], "append", null],
    [undefined, 3, [600, 601, 595.44], "replace_last", 3],
    ["auto", 1, [600, 595.44], "append", null],
    ["auto", 2, [600, 595.44], "replace_last", 2]
  ]) {
    const fullPcpBytes = await fullPcp(count);
    const original = fullPcpBytes.slice();
    const result = await mergeSignedPageIntoPcp({
      PDFLib, fullPcpBytes, signedPageBytes, mode, replacePageIndex: 1, timestampText
    });
    assert.deepEqual(fullPcpBytes, original);
    assert.equal(result.action, action);
    assert.equal(result.replacedPageNumber, replaced);
    assert.equal(result.pageCount, expected.length);
    assert.equal(result.timestampStamped, false);
    const pdf = await PDFLib.PDFDocument.load(result.bytes);
    assert.deepEqual(pdf.getPages().map(page => page.getWidth()), expected);
    const bytes = await extractPage(pdf, (replaced || expected.length) - 1);
    assert.deepEqual(footerMarks(await inspectPlanPage(bytes, { stage: "client" })), []);
  }
});

test("ON stamps only the signed page and the worker accepts the copy before and after merging", async () => {
  const original = signedPageBytes.slice();
  const stamped = await stampAuditTimestampOnPage({ signedPageBytes, timestampText, PDFLib });
  assert.equal(auditLine(await inspectPlanPage(stamped, { stage: "client" })), timestampText);
  const result = await mergeSignedPageIntoPcp({
    PDFLib, fullPcpBytes: await fullPcp(3), signedPageBytes, timestampEnabled: true, timestampText
  });
  assert.equal(result.timestampStamped, true);
  const pdf = await PDFLib.PDFDocument.load(result.bytes);
  assert.equal(pdf.getPageCount(), 3);
  assert.equal(pdf.getPage(0).node.Contents(), undefined);
  assert.equal(pdf.getPage(1).node.Contents(), undefined);
  const last = await extractPage(pdf, 2);
  assert.equal(auditLine(await inspectPlanPage(last, { stage: "client" })), timestampText);
  assert.deepEqual(signedPageBytes, original);
});

test("the worker accepts QP and NP overlays with a timestamp and earlier marks preserved", async () => {
  const { dualSigned, npSigned } = await import("./worker/test/pdf-fixtures.js");
  const times = { clientSignedAt: "2026-12-24T14:15:00Z" };
  let previous = signedPageBytes;
  for (const [stage, sign, when] of [
    ["qp", dualSigned, "2026-12-24T14:30:00Z"],
    ["np", npSigned, "2026-12-24T14:45:00Z"]
  ]) {
    times[stage + "SignedAt"] = when;
    const text = formatAuditTimestamp(times);
    const signed = await sign(previous);
    const bytes = await stampAuditTimestampOnPage({ PDFLib, signedPageBytes: signed, timestampText: text });
    const page = await inspectPlanPage(bytes, { template: true });
    sameClientPage(await inspectPlanPage(previous, { template: true }), page, { stage });
    assert.equal(auditLine(page), text);
    previous = signed;
  }
});

test("an exported copy can be stamped again or switched OFF without overprinting", async () => {
  const stamped = await stampAuditTimestampOnPage({ signedPageBytes, timestampText, PDFLib });
  const text = formatAuditTimestamp({ clientSignedAt: "2026-12-24T14:20:00Z" });
  const updated = await stampAuditTimestampOnPage({ signedPageBytes: stamped, timestampText: text, PDFLib });
  assert.equal(auditLine(await inspectPlanPage(updated, { stage: "client" })), text);
  const off = await stampAuditTimestampOnPage({ signedPageBytes: updated, timestampText: "", PDFLib });
  assert.deepEqual(footerMarks(await inspectPlanPage(off, { stage: "client" })), []);
  assert.deepEqual(await stampAuditTimestampOnPage({ signedPageBytes, timestampText: "", PDFLib }), signedPageBytes);
  const merged = await mergeSignedPageIntoPcp({
    PDFLib, fullPcpBytes: await fullPcp(1), signedPageBytes: stamped, timestampEnabled: false, timestampText
  });
  const last = await extractPage(await PDFLib.PDFDocument.load(merged.bytes), 1);
  assert.deepEqual(footerMarks(await inspectPlanPage(last, { stage: "client" })), []);
});

test("oversize text is shortened to one safe line even for wide Helvetica glyphs", async () => {
  const stamped = await stampAuditTimestampOnPage({
    PDFLib, signedPageBytes, timestampText: timestampText + "\n" + "WWWW ".repeat(200)
  });
  const text = auditLine(await inspectPlanPage(stamped, { stage: "client" }));
  assert.ok(text.startsWith(timestampText));
  assert.ok(text.endsWith("..."));
});

test("invalid merge modes, indices and multi-page signature files are rejected", async () => {
  const opts = { PDFLib, fullPcpBytes: await fullPcp(2), signedPageBytes };
  for (const replacePageIndex of [null, -1, 2, 0.5, "0"]) {
    await assert.rejects(mergeSignedPageIntoPcp({ ...opts, mode: "replace_index", replacePageIndex }), RangeError);
  }
  await assert.rejects(mergeSignedPageIntoPcp({ ...opts, mode: "unknown" }), /mode/);
  await assert.rejects(mergeSignedPageIntoPcp({ ...opts, signedPageBytes: opts.fullPcpBytes }), /single/);
});
