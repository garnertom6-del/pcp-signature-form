/* Which header values get written on the Plan Signatures page.
   The bundled page is 595.44 x 770.57. Gaps are the blank space after each label. */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.FormStamp = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  var HEADER_FIELDS = {
    name: { x: 113, baselineTop: 46.2, maxW: 98, size: 8 },
    dob: { x: 244, baselineTop: 46.2, maxW: 72, size: 8 },
    medicaid: { x: 384, baselineTop: 46.2, maxW: 88, size: 8 },
    record: { x: 528, baselineTop: 46.2, maxW: 58, size: 8 }
  };
  /* Label boxes measured from the bundled template, top-origin points. */
  var HEADER_GAPS = {
    name: { after: 110, before: 215 },
    dob: { after: 241, before: 320 },
    medicaid: { after: 380, before: 477 },
    record: { after: 524, before: 588 }
  };

  var TIMESTAMP_FOOTER = {
    left: 36, right: 560, top: 728, bottom: 764,
    x: 42, baselineTop: 746, maxW: 512, size: 6.5
  };

  /* Only fixed labels and dates can reach the audit line. All three stages
     together fit in 412 pt at the footer's Helvetica size, even with PM. */
  function formatAuditTimestamp(opts) {
    opts = opts || {};
    var formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: true
    });
    var entries = [];
    function add(label, value) {
      if (!(value instanceof Date) && typeof value !== "number" && typeof value !== "string") return;
      var date = new Date(value);
      if (!Number.isFinite(date.getTime())) return;
      var p = {};
      formatter.formatToParts(date).forEach(function (part) { p[part.type] = part.value; });
      if (!/^\d{4}$/.test(p.year)) return;
      entries.push(label + " " + p.year + "-" + p.month + "-" + p.day +
        " " + p.hour + ":" + p.minute + " " + p.dayPeriod + " ET");
    }
    add("Client signed", opts.clientSignedAt);
    add("QP signed", opts.qpSignedAt);
    add("NP signed", opts.npSignedAt);
    // A file uploaded outside a signing session has no verified signing time.
    if (!entries.length) add("Exported", opts.exportedAt);
    return entries.length ? "Electronic Signature Audit: " + entries.join(" | ") : "";
  }

  /* Section II (person responsible for the PCP), top-origin points.
     Vertical offsets mirror Section I, which sits exactly 90 points higher.
     The date uses the darker, larger client-date drawing, placed so its
     month, day and year land between this line's own printed slashes. */
  var SECTION_II_FIELDS = {
    sig: { x: 78.4, lineTop: 260.6, maxW: 142, h: 11.0, hang: 1.35 },
    /* minPrintSize: the smallest the hand-printed agency name may be shrunk
       to, in points. It is the floor the typed header lines already use. */
    agency: { x: 268, lineTop: 260.6, maxW: 140, h: 9.2, hang: 1.15, baselineTop: 260.15, size: 8, minPrintSize: 5.5 },
    date: { x: 458.6, lineTop: 260.6, maxW: 38.4, maxH: 15.2, hang: 2.0 },
    time: { x: 498.2, lineTop: 260.6, maxW: 68, maxH: 12.4, hang: 1.7 }
  };
  /* Where the bundled page prints the Section II rule, slashes and captions.
     Measured from the page image (one image pixel is 0.49 point). Each slash
     leans right: "foot" is where it meets the rule, "top" is where it ends. */
  var SECTION_II_LINES = {
    rule: { top: 260.75, bottom: 261.23 },
    sig: { from: 76.38, to: 223.29 },
    agency: { from: 264.64, to: 411.55 },
    date: { from: 458.74, to: 497.17 },
    slashes: [
      { foot: [467.0, 468.0], top: [468.5, 469.45] },
      { foot: [477.71, 478.7], top: [479.2, 480.15] }
    ],
    captionTop: 263.67,
    clearAbove: 243.72,
    pageRight: 575.0
  };

  /* Section III (A) — Service Orders (Nurse Practitioner / Licensed Professional).
     Measured from assets/plan-signatures-blank.png (1241x1605 -> 595.44x770.57 pt). */
  var SECTION_III_FIELDS = {
    checks: {
      directContactYes: { x: 458.22, top: 424.41 },
      directContactNo: { x: 491.32, top: 424.41 },
      reviewedAssessmentYes: { x: 452.46, top: 434.02 },
      reviewedAssessmentNo: { x: 485.56, top: 434.02 }
    },
    sig: { x: 76.5, lineTop: 453.7, maxW: 135, h: 11.0, hang: 1.35 },
    print: { x: 221.5, lineTop: 453.7, maxW: 115, h: 9.2, hang: 1.15, baselineTop: 453.2, size: 8, minPrintSize: 5.5 },
    license: { x: 386.8, lineTop: 453.7, maxW: 36, h: 9.2, hang: 1.15, baselineTop: 453.2, size: 8, minPrintSize: 5.5 },
    date: { x: 458.2, lineTop: 453.7, maxW: 38.4, maxH: 15.2, hang: 2.0 }
  };
  var SECTION_III_LINES = {
    rule: { top: 453.7, bottom: 454.2 },
    sig: { from: 75.33, to: 213.51 },
    print: { from: 220.23, to: 338.74 },
    license: { from: 385.76, to: 424.15 },
    date: { from: 458.22, to: 496.60 },
    slashes: [
      { foot: [466.4, 467.3], top: [467.8, 468.8] },
      { foot: [477.4, 478.4], top: [478.8, 479.8] }
    ],
    clearAbove: 420.0,
    pageRight: 575.0
  };

  function cleanLine(value) {
    var v = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
    if (!v) return "";
    if (/none reported by client/i.test(v)) return "";
    return v;
  }

  function hasHeaderValues(fields) {
    fields = fields || {};
    return !!(cleanLine(fields.name) || cleanLine(fields.dob) || cleanLine(fields.medicaidId) || cleanLine(fields.recordNumber));
  }

  /* Every mode stamps only its own section.
     Client mode stamps typed header values + Section I.
     QP mode stamps optional manual header values + Section II.
     NP mode stamps Section III (A) only, leaving Sections I and II untouched. */
  function stampParts(mode, fields) {
    if (mode === "np") return { header: false, sectionI: false, sectionII: false, sectionIII: true };
    if (mode === "qp") return { header: true, sectionI: false, sectionII: true, sectionIII: false };
    var header = hasHeaderValues(fields);
    return { header: header, sectionI: true, sectionII: false, sectionIII: false };
  }

  return {
    HEADER_FIELDS: HEADER_FIELDS,
    HEADER_GAPS: HEADER_GAPS,
    TIMESTAMP_FOOTER: TIMESTAMP_FOOTER,
    formatAuditTimestamp: formatAuditTimestamp,
    SECTION_II_FIELDS: SECTION_II_FIELDS,
    SECTION_II_LINES: SECTION_II_LINES,
    SECTION_III_FIELDS: SECTION_III_FIELDS,
    SECTION_III_LINES: SECTION_III_LINES,
    cleanLine: cleanLine,
    hasHeaderValues: hasHeaderValues,
    stampParts: stampParts
  };
});
