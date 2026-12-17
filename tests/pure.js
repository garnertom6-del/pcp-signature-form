"use strict";

var assert = require("assert");
var PCP = require("../pcp-form.js");

var checks = 0;
function eq(actual, expected, label) {
  assert.strictEqual(actual, expected, label + " — got " + JSON.stringify(actual));
  checks++;
}
function ok(cond, label) {
  assert.ok(cond, label);
  checks++;
}

eq(PCP.cleanField("  Alex   Sample "), "Alex Sample", "clean spaces");
eq(PCP.cleanField("None reported by client"), "", "placeholder removed");
eq(PCP.cleanField("none reported by client"), "", "placeholder case");
eq(PCP.normalizeDob("1990-04-02"), "1990-04-02", "iso dob");
eq(PCP.normalizeDob("4/2/1990"), "1990-04-02", "us dob");
eq(PCP.normalizeDob("None reported by client"), "", "dob placeholder");
eq(PCP.formatMDYYYY("1990-04-02"), "04/02/1990", "format dob");

var parsed = PCP.parseHash("#name=Alex%20Sample&dob=04/02/1990&mid=M900000000&rec=REC1001&provider=Welliance%20Care");
eq(parsed.name, "Alex Sample", "hash name");
eq(parsed.dob, "1990-04-02", "hash dob");
eq(parsed.mid, "M900000000", "hash mid");
eq(parsed.rec, "REC1001", "hash rec");
eq(parsed.provider, "Welliance Care", "hash provider");
eq(PCP.parseHash("#name=None%20reported%20by%20client").name, "", "hash placeholder");

var quiet = PCP.buildClientLink({
  origin: "https://example.test",
  pathname: "/pcp-signature-form/",
  search: "?reply=REF123&name=Alex%20Sample&provider=Welliance%20Care",
  includePrivate: false,
  fields: { name: "Alex Sample", dob: "1990-04-02", mid: "M900000000", rec: "REC1001", provider: "Welliance Care" }
});
ok(quiet.indexOf("#") === -1, "privacy off has no hash");
ok(quiet.indexOf("for=client") !== -1, "privacy off keeps for=client");
ok(quiet.indexOf("reply=REF123") !== -1, "privacy off keeps reply");
ok(quiet.indexOf("Alex") === -1, "privacy off omits name");
ok(quiet.indexOf("M900") === -1, "privacy off omits medicaid");
ok(quiet.indexOf("Welliance") === -1, "privacy off omits provider from query");

var loud = PCP.buildClientLink({
  origin: "https://example.test",
  pathname: "/pcp-signature-form/",
  search: "?reply=REF123",
  includePrivate: true,
  fields: { name: "Alex Sample", dob: "04/02/1990", mid: "M900000000", rec: "REC1001", provider: "Welliance Care" }
});
var parts = loud.split("#");
eq(parts.length, 2, "privacy on has one hash");
ok(parts[0].indexOf("Alex") === -1 && parts[0].indexOf("M900") === -1, "phi stays out of the query");
ok(parts[0].indexOf("for=client") !== -1 && parts[0].indexOf("reply=REF123") !== -1, "query keeps for and reply");
var hash = new URLSearchParams(parts[1]);
eq(hash.get("name"), "Alex Sample", "hash carries name");
eq(hash.get("dob"), "1990-04-02", "hash carries dob");
eq(hash.get("mid"), "M900000000", "hash carries mid");
eq(hash.get("rec"), "REC1001", "hash carries record");
eq(hash.get("provider"), "Welliance Care", "hash carries provider");

var expectedProviders = [
  "Abundant Care of NC",
  "Empower Community Care",
  "Essential Wellness",
  "Good Karma",
  "GSO Family Services",
  "Mindful Healings",
  "Moore Divine Care",
  "NC Integrated Care",
  "Prayers of Care",
  "Seanar Achievement",
  "Total Access",
  "Turning Point Relations",
  "Welliance Care"
];
ok(PCP.PROVIDERS.length === expectedProviders.length, "provider count");
expectedProviders.forEach(function (name) {
  ok(PCP.PROVIDERS.indexOf(name) !== -1, "provider " + name);
});
ok(PCP.PRINT_STYLES.length >= 6 && PCP.PRINT_STYLES.length <= 7, "print style count");
ok(PCP.SIGNATURE_STYLES.length >= 6, "signature style count");
var sigFonts = PCP.SIGNATURE_STYLES.map(function (s) { return s.fontFamily; });
PCP.PRINT_STYLES.forEach(function (style) {
  ok(sigFonts.indexOf(style.fontFamily) === -1, "print font is not a signature font: " + style.fontFamily);
  ok(style.uprightSlant > -3 && style.uprightSlant < 3, "print slant stays upright");
});

var stamps = PCP.fieldsToStamp({
  mode: "new",
  fullName: "None reported by client",
  dob: "",
  medicaidId: "",
  recordNumber: "",
  agree: true,
  choiceOfProviders: true,
  iddChoice: true,
  lrpSelf: "yes",
  providerName: "Welliance Care"
});
ok(!stamps.some(function (s) { return s.key === "idd" || s.key === "name"; }), "idd and placeholder are not stamped");
ok(stamps.some(function (s) { return s.key === "agree"; }), "agree check stamped on a new form");
ok(stamps.some(function (s) { return s.text === "None reported by client"; }) === false, "placeholder text absent");

var uploaded = PCP.fieldsToStamp({
  mode: "upload",
  fullName: "Alex Sample",
  agree: true,
  choiceOfProviders: true,
  iddChoice: true,
  lrpSelf: "yes",
  personSigPng: "data:image/png,xx",
  providerName: "Welliance Care"
});
ok(uploaded.some(function (s) { return s.key === "name" && s.text === "Alex Sample"; }), "upload can stamp a typed name");
ok(!uploaded.some(function (s) { return s.kind === "check"; }), "upload does not redraw checks");
ok(!uploaded.some(function (s) { return s.key === "idd"; }), "upload never stamps I/DD");

var thin = PCP.penFromDrawing(1);
var thick = PCP.penFromDrawing(3);
ok(thick.weight > thin.weight, "drawn pen thickness follows stroke width");
var gel = PCP.SIGNATURE_STYLES.filter(function (s) { return s.id === "gel"; })[0];
var fine = PCP.SIGNATURE_STYLES.filter(function (s) { return s.id === "fine"; })[0];
ok(gel.pen.weight > fine.pen.weight, "gel pen is heavier than the fine liner");
ok(gel.pen.wetness > fine.pen.wetness, "gel pen is wetter than the fine liner");
var printPen = PCP.penForPrint(gel.pen, "round");
eq(printPen.rgb.join(","), gel.pen.rgb.join(","), "print ink color matches the signature pen");
eq(printPen.wetness, gel.pen.wetness, "print wetness matches the signature pen");
eq(printPen.weight, gel.pen.weight, "print stroke weight matches the signature pen");
ok(Math.abs(printPen.slant) < Math.abs(gel.pen.slant), "print slant is more upright than the signature");

console.log("pure tests passed: " + checks);
