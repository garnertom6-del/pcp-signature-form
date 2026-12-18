var assert = require("node:assert");
var test = require("node:test");
var stamp = require("./form-stamp.js");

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
