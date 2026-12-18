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

  /* Every mode stamps a header value that was actually typed.
     An empty value is left off so an uploaded page keeps what it already has. */
  function stampParts(mode, fields) {
    var header = mode === "qp" || hasHeaderValues(fields);
    if (mode === "qp") return { header: true, sectionI: false, sectionII: true };
    return { header: header, sectionI: true, sectionII: false };
  }

  return {
    HEADER_FIELDS: HEADER_FIELDS,
    HEADER_GAPS: HEADER_GAPS,
    cleanLine: cleanLine,
    hasHeaderValues: hasHeaderValues,
    stampParts: stampParts
  };
});
