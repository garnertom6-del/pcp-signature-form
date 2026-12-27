"use strict";

var assert = require("assert");
var http = require("http");
var fs = require("fs");
var path = require("path");
var { chromium } = require("playwright");

var ROOT = path.resolve(__dirname, "..");
var PORT = 8771;
var DEFAULT_FONTS = ["HomemadeApple-Regular.ttf", "PatrickHand-Regular.ttf"];

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".pdf")) return "application/pdf";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".ttf")) return "font/ttf";
  return "application/octet-stream";
}

function startServer() {
  var hits = [];
  var server = http.createServer(function (req, res) {
    hits.push(req.url.split("?")[0]);
    var rel = decodeURIComponent(req.url.split("?")[0]);
    if (rel === "/") rel = "/index.html";
    var file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end("missing");
      return;
    }
    res.writeHead(200, { "Content-Type": contentType(file), "Cache-Control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(function (resolve) {
    server.listen(PORT, "127.0.0.1", function () {
      resolve({ server: server, hits: hits, origin: "http://127.0.0.1:" + PORT });
    });
  });
}

function ttfHits(hits) {
  return hits.filter(function (hit) { return /\.ttf$/.test(hit); });
}

function named(hits, name) {
  return hits.some(function (hit) { return hit.indexOf(name) !== -1; });
}

async function launch() {
  return chromium.launch({
    executablePath: "/opt/google/chrome/chrome",
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"]
  });
}

async function freshPage(browser) {
  var context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    acceptDownloads: true
  });
  return context.newPage();
}

async function fontWidth(page, family) {
  return page.evaluate(function (name) {
    var ctx = document.createElement("canvas").getContext("2d");
    ctx.font = "72px " + name;
    return ctx.measureText("Alex Sample 0123456789").width;
  }, family);
}

function holdNamedFonts(page, names) {
  var held = {};
  var ready = page.route("**/*.ttf", function (route) {
    var name = route.request().url().split("/").pop();
    if (names.indexOf(name) !== -1) {
      return new Promise(function (resolve) { held[name] = resolve; }).then(function () { return route.continue(); });
    }
    return route.continue();
  });
  return ready.then(function () { return held; });
}

async function waitForHold(page, held, name) {
  var waited = 0;
  while (!held[name] && waited < 80) {
    await page.waitForTimeout(50);
    waited++;
  }
  assert.ok(held[name], "the page asked for " + name);
}

(async function () {
  var css = fs.readFileSync(path.join(ROOT, "fonts.css"), "utf8");
  var html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert.doesNotMatch(html, /@font-face/, "handwriting @font-face rules stay in fonts.css");
  assert.equal((css.match(/font-family:\s*[A-Za-z]+/g) || []).length, 14, "fonts.css still declares the 14 handwriting fonts");
  assert.equal((css.match(/font-display:\s*swap;/g) || []).length, 14, "every handwriting face uses font-display: swap");

  var started = await startServer();
  var browser = await launch();
  try {
    // Initial page load is the start screen. Handwriting fonts and the blank
    // page files are not needed until someone starts signing.
    var startHitsBefore = started.hits.length;
    var start = await freshPage(browser);
    await start.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
    assert.equal(await start.isVisible("#start-screen"), true);
    var startHits = started.hits.slice(startHitsBefore);
    assert.deepEqual(ttfHits(startHits), [], "the start screen does not download handwriting fonts: " + ttfHits(startHits).join(", "));
    assert.equal(named(startHits, "plan-signatures-blank.pdf"), false, "the start screen does not download the blank PDF");
    assert.equal(named(startHits, "plan-signatures-blank.png"), false, "the start screen does not download the blank PNG");
    await start.context().close();

    // Opening the client form loads the default signature and print fonts
    // first. The style picker can then fetch the other hands for its cards.
    var formHitsBefore = started.hits.length;
    var page = await freshPage(browser);
    var requested = [];
    page.on("request", function (req) {
      if (/\.ttf$/.test(req.url())) requested.push(req.url().split("/").pop());
    });
    await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
    assert.deepEqual(requested, [], "opening the start screen asks for no handwriting font");
    await page.click("#go-client");
    await page.waitForSelector("#style-grid input");
    await page.waitForFunction(function () {
      return document.fonts.check("72px HomemadeApple") && document.fonts.check("72px PatrickHand");
    });
    DEFAULT_FONTS.forEach(function (name) {
      assert.ok(requested.indexOf(name) !== -1, "opening the client form loads the default font " + name);
    });
    var formHits = started.hits.slice(formHitsBefore);
    assert.equal(named(formHits, "plan-signatures-blank.pdf"), true, "starting a form fetches the blank PDF used to build the signed page");
    assert.equal(named(formHits, "plan-signatures-blank.png"), false, "the blank PNG waits until an image download asks for it");

    await page.fill("#sign-name", "Alex Sample");
    await page.click("label:has(#method-adopted)");
    await page.waitForSelector("#adopt-script img");
    var homemade = await fontWidth(page, "HomemadeApple");
    var standIn = await fontWidth(page, "NoSuchHandwritingFont");
    assert.ok(Math.abs(homemade - standIn) > 1, "the default signature is drawn with Homemade Apple, not a stand-in");

    await page.waitForFunction(function () {
      var cards = Array.from(document.querySelectorAll("#style-grid img, #print-grid img"));
      return cards.length === 14 && cards.every(function (img) { return /^data:image\/png;base64,/.test(img.src); });
    });
    var cards = await page.evaluate(function () {
      return Array.from(document.querySelectorAll("#style-grid img, #print-grid img")).map(function (img) { return img.src; });
    });
    assert.equal(new Set(cards).size, 14, "each signature style and print style on offer is drawn in its own hand");
    await page.context().close();

    // Choosing a style waits for that font before the preview is redrawn.
    var pickPage = await freshPage(browser);
    var held = await holdNamedFonts(pickPage, ["GreatVibes-Regular.ttf"]);
    await pickPage.goto(started.origin + "/index.html", { waitUntil: "domcontentloaded" });
    await pickPage.click("#go-client");
    await pickPage.fill("#sign-name", "Alex Sample");
    await pickPage.click("label:has(#method-adopted)");
    await pickPage.waitForSelector("#adopt-script img");
    var beforePick = await pickPage.evaluate(function () { return document.querySelector("#adopt-script img").src; });
    await pickPage.click("#style-grid input[value='flowing']");
    await waitForHold(pickPage, held, "GreatVibes-Regular.ttf");
    assert.equal(await pickPage.evaluate(function () { return document.fonts.check("72px GreatVibes"); }), false);
    await pickPage.waitForTimeout(250);
    var duringHold = await pickPage.evaluate(function () {
      var img = document.querySelector("#adopt-script img");
      return img ? img.src : "";
    });
    assert.equal(duringHold, beforePick, "the adopted preview stays on the loaded hand until Great Vibes arrives");
    held["GreatVibes-Regular.ttf"]();
    await pickPage.waitForFunction(function () { return document.fonts.check("72px GreatVibes"); });
    await pickPage.waitForFunction(function (prev) {
      var img = document.querySelector("#adopt-script img");
      return img && img.src && img.src !== prev;
    }, beforePick);
    var great = await fontWidth(pickPage, "GreatVibes");
    var pickStandIn = await fontWidth(pickPage, "NoSuchHandwritingFont");
    var pickHomemade = await fontWidth(pickPage, "HomemadeApple");
    assert.ok(Math.abs(great - pickStandIn) > 1, "Flowing script is drawn with Great Vibes, not a stand-in");
    assert.ok(Math.abs(great - pickHomemade) > 1, "Great Vibes is a different hand from Homemade Apple");
    await pickPage.context().close();

    // A PDF is not built until the chosen fonts have arrived.
    var exportPage = await freshPage(browser);
    var exportHeld = await holdNamedFonts(exportPage, ["AlexBrush-Regular.ttf"]);
    await exportPage.goto(started.origin + "/index.html", { waitUntil: "domcontentloaded" });
    await exportPage.click("#go-client");
    await exportPage.fill("#sign-name", "Alex Sample");
    await exportPage.fill("#sign-date", "2026-12-22");
    await exportPage.click("label:has(#method-adopted)");
    await exportPage.click("#style-grid input[value='brush']");
    await waitForHold(exportPage, exportHeld, "AlexBrush-Regular.ttf");
    await exportPage.check("#chk-agree");
    await exportPage.check("#chk-providers");
    await exportPage.check("#lrp-yes");
    await exportPage.check("#consent");
    var downloadStarted = false;
    exportPage.once("download", function () { downloadStarted = true; });
    var downloadWait = exportPage.waitForEvent("download", { timeout: 15000 });
    await exportPage.click("#client-download");
    await exportPage.waitForTimeout(400);
    assert.equal(downloadStarted, false, "the PDF waits for the chosen signature font");
    assert.equal(await exportPage.evaluate(function () { return document.fonts.check("72px AlexBrush"); }), false);
    exportHeld["AlexBrush-Regular.ttf"]();
    var download = await downloadWait;
    var pdfPath = path.join("/tmp", "pcp-font-load-client.pdf");
    await download.saveAs(pdfPath);
    assert.ok(fs.statSync(pdfPath).size > 1000, "the signed PDF is written after the font arrives");
    assert.equal(await exportPage.evaluate(function () { return document.fonts.check("72px AlexBrush"); }), true);
    var alex = await fontWidth(exportPage, "AlexBrush");
    var exportStandIn = await fontWidth(exportPage, "NoSuchHandwritingFont");
    assert.ok(Math.abs(alex - exportStandIn) > 1, "the exported signature font is Alex Brush, not a stand-in");
    await exportPage.context().close();

    console.log("font-load tests passed");
  } finally {
    await browser.close();
    started.server.close();
  }
})().catch(function (err) {
  console.error(err);
  process.exit(1);
});
