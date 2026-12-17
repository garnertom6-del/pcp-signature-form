"use strict";

var assert = require("assert");
var http = require("http");
var fs = require("fs");
var path = require("path");
var child = require("child_process");
var { chromium } = require("playwright");

var ROOT = path.resolve(__dirname, "..");
var ARTIFACTS = "/opt/cursor/artifacts";
var PORT = 8765;

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".pdf")) return "application/pdf";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".ttf")) return "font/ttf";
  if (file.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function startServer() {
  var hits = [];
  var server = http.createServer(function (req, res) {
    var url = req.url.split("?")[0];
    hits.push(req.url);
    var rel = decodeURIComponent(url);
    if (rel === "/") rel = "/index.html";
    var file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end("not found");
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

function nearly(a, b, tol, label) {
  assert.ok(Math.abs(a - b) <= tol, label + " " + a + " vs " + b + " tol " + tol);
}

async function inkCheck(page) {
  var stats = await page.evaluate(async function () {
    await window.PCP.whenFontsReady();
    function pack(canvas) { return window.PCP.inkStats(canvas); }
    var gel = window.PCP.signatureStyle("gel");
    var fine = window.PCP.signatureStyle("fine");
    var sig = window.PCP.renderInkCanvas({
      text: "Alex Sample", fontFamily: gel.fontFamily, pen: gel.pen, kind: "cursive", salt: "sig", fontSize: 84
    });
    var date = window.PCP.renderDateCanvas({
      text: "12/17/2026", fontFamily: gel.fontFamily, pen: gel.pen, salt: "date"
    });
    var printPen = window.PCP.penForPrint(gel.pen, "round");
    var printed = window.PCP.renderInkCanvas({
      text: "Alex Sample", fontFamily: printPen.fontFamily, pen: printPen, kind: "print", salt: "print", fontSize: 80
    });
    var thin = window.PCP.renderInkCanvas({
      text: "Alex", fontFamily: fine.fontFamily, pen: fine.pen, kind: "cursive", salt: "thin", fontSize: 84
    });
    var thickPen = window.PCP.penFromDrawing(3);
    var thick = window.PCP.renderInkCanvas({
      text: "Alex", fontFamily: "HomemadeApple", pen: thickPen, kind: "cursive", salt: "thick", fontSize: 84
    });
    var light = window.PCP.renderInkCanvas({
      text: "Alex", fontFamily: "HomemadeApple", pen: window.PCP.penFromDrawing(1), kind: "cursive", salt: "thick", fontSize: 84
    });
    return {
      sig: pack(sig),
      date: pack(date),
      printed: pack(printed),
      thin: pack(thin),
      thick: pack(thick),
      light: pack(light),
      fonts: {
        caveat: document.fonts.check('72px "Caveat"'),
        patrick: document.fonts.check('72px "PatrickHand"'),
        homemade: document.fonts.check('72px "HomemadeApple"')
      }
    };
  });
  assert.ok(stats.fonts.caveat && stats.fonts.patrick && stats.fonts.homemade, "handwriting fonts loaded " + JSON.stringify(stats.fonts));
  assert.ok(stats.sig.count > 50 && stats.date.count > 50 && stats.printed.count > 50, "ink present");
  nearly(stats.sig.meanR, stats.date.meanR, 18, "date red");
  nearly(stats.sig.meanG, stats.date.meanG, 18, "date green");
  nearly(stats.sig.meanB, stats.date.meanB, 18, "date blue");
  nearly(stats.sig.meanA, stats.date.meanA, 28, "date alpha");
  var ratio = stats.sig.thicknessRatio / stats.date.thicknessRatio;
  assert.ok(ratio > 0.55 && ratio < 1.8, "date thickness ratio " + ratio + " sig " + stats.sig.thicknessRatio + " date " + stats.date.thicknessRatio);
  nearly(stats.sig.meanR, stats.printed.meanR, 22, "print red");
  nearly(stats.sig.meanA, stats.printed.meanA, 35, "print alpha");
  assert.ok(stats.thick.thicknessRatio > stats.light.thicknessRatio, "thicker drawing pen writes a thicker date-style stroke " + stats.thick.thicknessRatio + " vs " + stats.light.thicknessRatio);
  return stats;
}

async function fillSignedForm(page) {
  await page.fill("#full-name", "Alex Sample");
  await page.fill("#print-name", "Alex Sample");
  await page.fill("#dob", "1990-04-02");
  await page.fill("#medicaid-id", "M900000000");
  await page.fill("#record-number", "REC1001");
  await page.selectOption("#provider-select", "Welliance Care");
  await page.fill("#sign-date", "2026-12-17");
  await page.check("#chk-agree");
  await page.check("#chk-providers");
  await page.check("#lrp-yes");
  await page.click('#sig-styles button[data-sig="gel"]');
  await page.click('#print-styles button[data-print="round"]');
  await page.check("#consent");
  await page.check("#qp-enable");
  await page.fill("#qp-name", "Jordan Quinn");
  await page.fill("#qp-print-name", "Jordan Quinn");
  await page.fill("#qp-date", "2026-12-17");
  await page.click('#qp-sig-styles button[data-sig="school"]');
  await page.click('#qp-print-styles button[data-print="neat"]');
  await page.waitForTimeout(200);
}

(async function () {
  child.execSync("node tests/pure.js", { cwd: ROOT, stdio: "inherit" });
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  var started = await startServer();
  var browser = await chromium.launch({
    executablePath: "/opt/google/chrome/chrome",
    args: ["--no-sandbox", "--disable-dev-shm-usage"]
  });
  try {
    var page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    await page.goto(started.origin + "/index.html", { waitUntil: "load" });
    await page.waitForFunction(function () {
      return document.querySelectorAll("#print-styles button[data-print]").length >= 7;
    });

    var printCount = await page.locator('#print-styles button[data-print]:not([data-print="draw"])').count();
    var sigCount = await page.locator('#sig-styles button[data-sig]:not([data-sig="draw"])').count();
    assert.ok(printCount >= 6 && printCount <= 7, "print options " + printCount);
    assert.ok(sigCount >= 6, "signature options " + sigCount);
    assert.equal(await page.locator('#print-styles button[data-print="draw"]').count(), 1);
    assert.equal(await page.locator('#sig-styles button[data-sig="draw"]').count(), 1);

    var labels = await page.locator("#provider-select option").allTextContents();
    ["Abundant Care of NC", "Empower Community Care", "Essential Wellness", "Good Karma", "GSO Family Services", "Mindful Healings", "Moore Divine Care", "NC Integrated Care", "Prayers of Care", "Seanar Achievement", "Total Access", "Turning Point Relations", "Welliance Care", "Other (type in)..."].forEach(function (name) {
      assert.ok(labels.indexOf(name) !== -1, "missing option " + name);
    });
    await page.selectOption("#provider-select", "other");
    assert.equal(await page.locator("#provider-custom-wrap").isVisible(), true);
    await page.fill("#provider-custom", "Sample Agency");
    assert.match(await page.textContent("#agency-line"), /Sample Agency/);
    await page.selectOption("#provider-select", "Welliance Care");
    assert.equal(await page.locator("#provider-custom-wrap").isHidden(), true);

    assert.equal(await page.locator("#upload-panel").isHidden(), true);
    await page.click("#form-mode-upload");
    assert.equal(await page.locator("#pdf-file").isVisible(), true);
    await page.click("#form-mode-new");
    assert.equal(await page.locator("#upload-panel").isHidden(), true);

    await page.fill("#full-name", "Alex Sample");
    await page.fill("#dob", "1990-04-02");
    await page.fill("#medicaid-id", "M900000000");
    await page.fill("#record-number", "REC1001");
    await page.selectOption("#provider-select", "Welliance Care");
    assert.equal(await page.locator("#include-prefill").isChecked(), false);
    var off = await page.inputValue("#client-link");
    assert.ok(off.indexOf("#") === -1, off);
    assert.ok(off.indexOf("for=client") !== -1, off);
    assert.ok(off.indexOf("Alex") === -1 && off.indexOf("M900") === -1, off);
    await page.check("#include-prefill");
    var on = await page.inputValue("#client-link");
    var bits = on.split("#");
    assert.equal(bits.length, 2);
    assert.ok(bits[0].indexOf("Alex") === -1 && bits[0].indexOf("M900") === -1, bits[0]);
    assert.ok(bits[1].indexOf("name=") !== -1 && bits[1].indexOf("Alex") !== -1, bits[1]);
    assert.ok(bits[1].indexOf("provider=") !== -1, bits[1]);
    await page.uncheck("#include-prefill");

    await inkCheck(page);

    var pre = await browser.newPage({ viewport: { width: 390, height: 1400 } });
    var before = started.hits.length;
    await pre.goto(started.origin + "/index.html?for=client&reply=REF123#name=Alex%20Sample&dob=1990-04-02&mid=M900000000&rec=REC1001&provider=Welliance%20Care", { waitUntil: "networkidle" });
    await pre.waitForFunction(function () { return document.getElementById("full-name").value === "Alex Sample"; });
    var landed = pre.url();
    assert.ok(landed.indexOf("#") === -1, landed);
    assert.ok(landed.indexOf("for=client") !== -1 && landed.indexOf("reply=REF123") !== -1, landed);
    assert.equal(await pre.inputValue("#print-name"), "Alex Sample");
    assert.equal(await pre.inputValue("#dob"), "1990-04-02");
    assert.equal(await pre.inputValue("#medicaid-id"), "M900000000");
    assert.equal(await pre.inputValue("#record-number"), "REC1001");
    assert.equal(await pre.inputValue("#provider-select"), "Welliance Care");
    assert.equal(await pre.locator("#staff-panel").isHidden(), true);
    assert.equal(await pre.locator("#client-banner").isVisible(), true);
    assert.match(await pre.textContent("#reply-note"), /REF123/);
    var leaked = started.hits.slice(before).filter(function (hit) {
      return hit.indexOf("Alex") !== -1 || hit.indexOf("M900") !== -1 || hit.indexOf("#") !== -1 || hit.indexOf("Sample") !== -1;
    });
    assert.deepEqual(leaked, [], "hash prefill leaked to the server");
    var kept = await pre.evaluate(function () {
      return PCP.buildClientLink({
        origin: location.origin,
        pathname: location.pathname,
        search: location.search,
        includePrivate: false,
        fields: { name: "Alex Sample" }
      });
    });
    assert.ok(kept.indexOf("reply=REF123") !== -1 && kept.indexOf("#") === -1, kept);

    await fillSignedForm(page);
    await page.screenshot({ path: path.join(ARTIFACTS, "pcp-style-picker.png"), fullPage: false });
    var styleShot = await page.locator("#section-form").screenshot({ path: path.join(ARTIFACTS, "pcp-signature-and-print.png") });
    void styleShot;

    var downloadPromise = page.waitForEvent("download");
    await page.click("#btn-pdf");
    var download = await downloadPromise;
    var pdfPath = path.join(ARTIFACTS, "alex-sample-signed.pdf");
    await download.saveAs(pdfPath);
    var text = child.execSync("pdftotext -layout " + JSON.stringify(pdfPath) + " -", { encoding: "utf8" });
    assert.ok(text.indexOf("Alex Sample") !== -1, text);
    assert.ok(text.indexOf("04/02/1990") !== -1, text);
    assert.ok(text.indexOf("M900000000") !== -1, text);
    assert.ok(text.indexOf("REC1001") !== -1, text);
    assert.ok(text.indexOf("None reported") === -1, text);
    function crop(pdf, dpi, yPt, hPt, out) {
      var y = Math.round(yPt * dpi / 72);
      var h = Math.round(hPt * dpi / 72);
      var x = Math.round(16 * dpi / 72);
      var w = Math.round(580 * dpi / 72);
      child.execSync("pdftoppm -png -r " + dpi + " -f 1 -l 1 -x " + x + " -y " + y + " -W " + w + " -H " + h + " " + JSON.stringify(pdf) + " " + JSON.stringify(out));
    }
    crop(pdfPath, 150, 30, 28, path.join(ARTIFACTS, "proof-header"));
    crop(pdfPath, 160, 155, 80, path.join(ARTIFACTS, "proof-section-i"));
    crop(pdfPath, 160, 255, 42, path.join(ARTIFACTS, "proof-section-ii"));
    child.execSync("pdftoppm -png -r 110 -f 1 -l 1 " + JSON.stringify(pdfPath) + " " + JSON.stringify(path.join(ARTIFACTS, "proof-full")));
    console.log("browser tests passed");
    console.log("proof", pdfPath);
  } finally {
    await browser.close();
    started.server.close();
  }
})().catch(function (err) {
  console.error(err);
  process.exit(1);
});
