var assert = require("node:assert");
var test = require("node:test");
var stamp = require("./form-stamp.js");

test("audit text uses Eastern time in winter and summer, ordered by signing stage", function () {
  assert.strictEqual(stamp.formatAuditTimestamp({
    qpSignedAt: new Date("2026-12-24T14:30:00Z"),
    clientSignedAt: "2026-12-24T14:15:00Z",
    exportedAt: new Date("2026-12-30T00:00:00Z"),
    label: "Synthetic reference"
  }), "Electronic Signature Audit: Client signed 2026-12-24 09:15 AM ET | QP signed 2026-12-24 09:30 AM ET");
  assert.strictEqual(stamp.formatAuditTimestamp({ npSignedAt: Date.parse("2026-07-01T03:45:00Z") }),
    "Electronic Signature Audit: NP signed 2026-06-30 11:45 PM ET");
});

test("audit text never substitutes a current signing time or copies untrusted fields", function () {
  assert.strictEqual(stamp.formatAuditTimestamp(), "");
  assert.strictEqual(stamp.formatAuditTimestamp({ clientSignedAt: null, qpSignedAt: "", npSignedAt: "invalid", name: "Alex Sample" }), "");
  assert.strictEqual(stamp.formatAuditTimestamp({ exportedAt: "2026-12-24T05:00:00Z" }),
    "Electronic Signature Audit: Exported 2026-12-24 12:00 AM ET");
});

test("all three stages fit on one line in the reserved footer", async function () {
  var f = stamp.TIMESTAMP_FOOTER;
  assert.deepStrictEqual(f, { left: 36, right: 560, top: 728, bottom: 764, x: 42, baselineTop: 746, maxW: 512, size: 6.5 });
  var PDFLib = require("./pdf-lib.min.js");
  var doc = await PDFLib.PDFDocument.create();
  var font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  var when = "2026-12-24T21:15:00Z";
  var line = stamp.formatAuditTimestamp({ clientSignedAt: when, qpSignedAt: when, npSignedAt: when });
  assert.strictEqual(line, "Electronic Signature Audit: Client signed 2026-12-24 04:15 PM ET | QP signed 2026-12-24 04:15 PM ET | NP signed 2026-12-24 04:15 PM ET");
  assert.ok(font.widthOfTextAtSize(line, f.size) <= f.maxW);
});

var FILLED = {
  name: "Alex Sample",
  dob: "1990-04-02",
  medicaidId: "M900000000",
  recordNumber: "REC1001"
};

test("a typed header is stamped for a new client form", function () {
  var parts = stamp.stampParts("client", FILLED);
  assert.strictEqual(parts.header, true);
  assert.strictEqual(parts.sectionI, true);
  assert.strictEqual(parts.sectionII, false);
});

test("a blank header stays off a new client form", function () {
  var parts = stamp.stampParts("client", { name: "", dob: "", medicaidId: "", recordNumber: "" });
  assert.strictEqual(parts.header, false);
});

test("any one of the four header fields is enough to stamp the header", function () {
  ["name", "dob", "medicaidId", "recordNumber"].forEach(function (key) {
    var fields = { name: "", dob: "", medicaidId: "", recordNumber: "" };
    fields[key] = key === "dob" ? "1990-04-02" : "X";
    assert.strictEqual(stamp.stampParts("client", fields).header, true, key);
  });
});

test("upload / QP mode always allows a typed header onto the current PDF", function () {
  assert.strictEqual(stamp.stampParts("qp", FILLED).header, true);
  assert.strictEqual(stamp.stampParts("qp", {}).header, true);
  assert.strictEqual(stamp.stampParts("qp", FILLED).sectionI, false);
  assert.strictEqual(stamp.stampParts("qp", FILLED).sectionII, true);
});

test("a none-reported value is not a header value", function () {
  assert.strictEqual(stamp.cleanLine("None reported by client"), "");
  assert.strictEqual(stamp.hasHeaderValues({ name: "None reported by client", dob: "", medicaidId: "  ", recordNumber: "" }), false);
  assert.strictEqual(stamp.stampParts("client", { name: "None reported by client" }).header, false);
});

test("header text sits in the blank after each label and on one line", function () {
  var fields = stamp.HEADER_FIELDS;
  var gaps = stamp.HEADER_GAPS;
  Object.keys(fields).forEach(function (key) {
    var field = fields[key];
    var gap = gaps[key];
    assert.ok(field.x >= gap.after + 2, key + " starts after its label");
    assert.ok(field.x + field.maxW <= gap.before - 2, key + " ends before the next label");
    assert.ok(Math.abs(field.baselineTop - 46.2) < 0.6, key + " shares the header baseline");
  });
});

/* ---- Section II (person responsible for the PCP) ---- */

var fs = require("node:fs");
var path = require("node:path");
var PAGE = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");

/* The darker, larger date from commit 700ac1a draws month, day and year in
   three slots: [left edge, width] in points from the left of the date image. */
var EMPHASIS_SLOTS = [[0.0, 7.85], [10.85, 7.75], [21.45, 16.95]];

test("the darker, larger client date from 700ac1a is still in the page as committed", function () {
  [
    "var CLIENT_DATE_SCALE = 1.18;",
    "{ text: parts[0], x: 0.0, w: 7.85 },",
    "{ text: parts[1], x: 10.85, w: 7.75 },",
    "{ text: parts[2], x: 21.45, w: 16.95 }",
    'g.fillStyle = dateEmphasis ? "#08101f" : INK;',
    "g.lineWidth = fontSize * 0.045;",
    "var size = 13.2 * (dateEmphasis ? CLIENT_DATE_SCALE : 1) * PT;",
    "personDate: personOn ? datePng(record.signatureDate, client, true) : \"\",",
    "date: { x: 457.4, lineTop: 170.6, maxW: 38.4, maxH: 15.2, hang: 2.0 },"
  ].forEach(function (line) {
    assert.ok(PAGE.indexOf(line) !== -1, "index.html no longer has: " + line);
  });
});

test("Section II uses the same darker, larger date as the client date", function () {
  assert.ok(PAGE.indexOf("qpDate: qpOn ? datePng(record.sectionII.signatureDate, qpHand, true) : \"\",") !== -1);
  assert.ok(PAGE.indexOf("qp: window.FormStamp.SECTION_II_FIELDS") !== -1, "the page takes Section II positions from form-stamp.js");
});

test("Section II signature and agency start on their own line and end before it does", function () {
  var fields = stamp.SECTION_II_FIELDS;
  var lines = stamp.SECTION_II_LINES;
  ["sig", "agency"].forEach(function (key) {
    var field = fields[key];
    var line = lines[key];
    assert.ok(field.x >= line.from + 1.5, key + " starts on its line");
    assert.ok(field.x + field.maxW <= line.to - 1.5, key + " ends before its line does");
    assert.ok(field.x - line.from <= 5, key + " starts near the beginning of its line");
  });
  assert.ok(fields.sig.x + fields.sig.maxW < lines.agency.from, "the signature cannot reach the agency line");
  assert.ok(fields.agency.x + fields.agency.maxW < lines.date.from - 20, "the agency name cannot reach the Date label");
});

test("Section II ink rests on the rule and stays clear of the captions under it", function () {
  var fields = stamp.SECTION_II_FIELDS;
  var lines = stamp.SECTION_II_LINES;
  ["sig", "agency"].forEach(function (key) {
    var bottom = fields[key].lineTop + fields[key].hang;
    assert.ok(bottom >= lines.rule.top, key + " comes down to the rule");
    assert.ok(bottom <= lines.captionTop - 1.4, key + " stays above the caption");
    assert.ok(fields[key].lineTop - fields[key].h + fields[key].hang >= lines.clearAbove + 4, key + " stays below the Section II heading");
  });
  var date = fields.date;
  assert.ok(date.lineTop <= lines.rule.top, "date digits stand on the rule, not through it");
  assert.ok(date.lineTop >= lines.rule.top - 0.5, "date digits do not float above the rule");
  assert.strictEqual(fields.time.lineTop, date.lineTop, "the time shares the date baseline");
  assert.ok(date.lineTop - date.maxH + date.hang >= lines.clearAbove + 2, "date stays below the Section II heading");
});

test("Section II date digits fit between the printed slashes and end with the date line", function () {
  var date = stamp.SECTION_II_FIELDS.date;
  var lines = stamp.SECTION_II_LINES;
  var first = lines.slashes[0];
  var second = lines.slashes[1];
  var month = { left: date.x + EMPHASIS_SLOTS[0][0], right: date.x + EMPHASIS_SLOTS[0][0] + EMPHASIS_SLOTS[0][1] };
  var day = { left: date.x + EMPHASIS_SLOTS[1][0], right: date.x + EMPHASIS_SLOTS[1][0] + EMPHASIS_SLOTS[1][1] };
  var year = { left: date.x + EMPHASIS_SLOTS[2][0], right: date.x + EMPHASIS_SLOTS[2][0] + EMPHASIS_SLOTS[2][1] };
  var CLEAR = 0.4;
  assert.ok(month.left >= lines.date.from - 0.3, "month starts with the date line");
  assert.ok(month.right <= first.foot[0] - CLEAR, "month ends before the first slash");
  assert.ok(day.left >= first.foot[1] + CLEAR, "day starts after the foot of the first slash");
  assert.ok(day.right <= second.foot[0] - CLEAR, "day ends before the second slash");
  assert.ok(year.left >= second.foot[1] + CLEAR, "year starts after the foot of the second slash");
  assert.ok(year.right <= lines.date.to + 0.05, "year ends with the date line");
  assert.ok(date.maxW >= 38.4 && date.maxH === 15.2 && date.hang === 2.0, "same date box as the client date");
});

test("Section II time sits after the date line and inside the page border", function () {
  var time = stamp.SECTION_II_FIELDS.time;
  var lines = stamp.SECTION_II_LINES;
  assert.ok(time.x >= lines.date.to + 0.5, "time starts after the date line");
  assert.ok(time.x + time.maxW <= lines.pageRight - 2, "time ends inside the page border");
});

test("the hand-printed agency name is never shrunk below the size the typed header lines stop at", function () {
  var agency = stamp.SECTION_II_FIELDS.agency;
  assert.strictEqual(agency.minPrintSize, 5.5);
  assert.ok(agency.minPrintSize < agency.size, "smaller than the usual size, so ordinary names are untouched");
  // A 120 character name fitted to this line would print near 3 points: the floor has to stop that.
  assert.ok(agency.minPrintSize > 4.5);
});

test("the QP header stamp is a manual-file choice: a signing session turns it off, and the part list says so", function () {
  var parts = stamp.stampParts("qp", FILLED);
  assert.deepStrictEqual(Object.keys(parts).sort(), ["header", "sectionI", "sectionII", "sectionIII"]);
  assert.strictEqual(parts.sectionIII, false);
  // The page does this for #qp= links: parts.header = false, leaving only Section II.
  parts.header = false;
  assert.deepStrictEqual(parts, { header: false, sectionI: false, sectionII: true, sectionIII: false });
});

test("Section III mode stamps Section III and nothing else, whatever header was typed", function () {
  [FILLED, {}, undefined].forEach(function (fields) {
    var parts = stamp.stampParts("np", fields);
    assert.deepStrictEqual(parts, { header: false, sectionI: false, sectionII: false, sectionIII: true });
  });
  assert.strictEqual(stamp.stampParts("client", FILLED).sectionIII, false);
});

test("Section III (A) fields sit on one rule between the page edges, below their own heading", function () {
  var f = stamp.SECTION_III_FIELDS;
  var lines = stamp.SECTION_III_LINES;
  ["sig", "print", "license"].forEach(function (key) {
    var bottom = f[key].lineTop + f[key].hang;
    assert.ok(bottom >= lines.rule.top - 0.5 && bottom <= lines.rule.bottom + 1.8, key + " stands on the rule");
    assert.ok(f[key].lineTop - f[key].h + f[key].hang >= lines.clearAbove, key + " stays below the Section III heading and its check boxes");
    assert.ok(f[key].x >= lines[key].from - 1.5, key + " starts with its own line");
    assert.ok(f[key].x + f[key].maxW <= lines[key].to + 0.5, key + " ends with its own line");
  });
  assert.ok(f.date.x >= lines.date.from - 0.1 && f.date.x + f.date.maxW <= lines.date.to + 0.2, "date sits on its own line");
  assert.ok(f.date.maxW >= 38.4 && f.date.maxH === 15.2 && f.date.hang === 2.0, "same darker date box as Sections I and II");
  assert.ok(f.print.minPrintSize === 5.5 && f.license.minPrintSize === 5.5, "the hand-printed lines keep the readable floor");
  assert.ok(f.date.x + f.date.maxW <= lines.pageRight - 2, "inside the page border");
});

test("Section III check boxes are the four attestation boxes, all above the signature row", function () {
  var checks = stamp.SECTION_III_FIELDS.checks;
  assert.deepStrictEqual(Object.keys(checks).sort(), ["directContactNo", "directContactYes", "reviewedAssessmentNo", "reviewedAssessmentYes"]);
  Object.keys(checks).forEach(function (key) {
    assert.ok(checks[key].top + 8 < stamp.SECTION_III_FIELDS.sig.lineTop - stamp.SECTION_III_FIELDS.sig.h, key + " is clear of the signature row");
    assert.ok(checks[key].x > 0 && checks[key].x < 575, key);
  });
  assert.ok(checks.directContactYes.x < checks.directContactNo.x && checks.reviewedAssessmentYes.x < checks.reviewedAssessmentNo.x);
});
