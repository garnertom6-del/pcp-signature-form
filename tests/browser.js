"use strict";

var assert = require("assert");
var http = require("http");
var fs = require("fs");
var path = require("path");
var child = require("child_process");
var { chromium } = require("playwright");

var ROOT = path.resolve(__dirname, "..");
var ARTIFACTS = "/opt/cursor/artifacts";
var PORT = 8766;

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".pdf")) return "application/pdf";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".ttf")) return "font/ttf";
  return "application/octet-stream";
}

function startServer() {
  var hits = [];
  var server = http.createServer(function (req, res) {
    hits.push(req.url);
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

(async function () {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  var started = await startServer();
  var browser = await chromium.launch({
    executablePath: "/opt/google/chrome/chrome",
    args: ["--no-sandbox", "--disable-dev-shm-usage"]
  });
  try {
    var page = await browser.newPage({ viewport: { width: 1280, height: 1800 } });
    var before = started.hits.length;
    await page.goto(started.origin + "/index.html?for=client&reply=%2B15555550100#name=Alex%20Sample&dob=1990-04-02&mid=M900000000&rec=REC1001&provider=Welliance%20Care", { waitUntil: "networkidle" });
    await page.waitForFunction(function () {
      return document.getElementById("sign-name").value === "Alex Sample" && document.querySelectorAll('#print-grid input').length >= 7;
    });
    var landed = page.url();
    assert.ok(landed.indexOf("#") === -1, landed);
    assert.ok(landed.indexOf("for=client") !== -1, landed);
    assert.ok(landed.indexOf("reply=") !== -1, landed);
    assert.equal(await page.inputValue("#full-name"), "Alex Sample");
    assert.equal(await page.inputValue("#dob"), "1990-04-02");
    assert.equal(await page.inputValue("#medicaid-id"), "M900000000");
    assert.equal(await page.inputValue("#record-number"), "REC1001");
    assert.equal(await page.inputValue("#provider-select"), "Welliance Care");
    assert.match(await page.textContent("#agency-line"), /Welliance Care/);
    var leaked = started.hits.slice(before).filter(function (hit) {
      return hit.indexOf("Sample") !== -1 || hit.indexOf("M900") !== -1 || hit.indexOf("#") !== -1 || hit.indexOf("Alex%20") !== -1 || hit.indexOf("Alex+") !== -1;
    });
    assert.deepEqual(leaked, []);
    var labels = await page.locator("#provider-select option").allTextContents();
    ["Abundant Care of NC", "Empower Community Care", "Essential Wellness", "Good Karma", "GSO Family Services", "Mindful Healings", "Moore Divine Care", "NC Integrated Care", "Prayers of Care", "Seanar Achievement", "Total Access", "Turning Point Relations", "Welliance Care", "Other (type in)..."].forEach(function (name) {
      assert.ok(labels.indexOf(name) !== -1, name);
    });
    await page.selectOption("#provider-select", "other");
    assert.equal(await page.locator("#provider-custom-wrap").isVisible(), true);
    await page.selectOption("#provider-select", "Welliance Care");
    var quiet = await page.evaluate(function () {
      return window.LinkMessages.clientLink(location.href, "+15555550100");
    });
    assert.ok(quiet.indexOf("#") === -1 && quiet.indexOf("Alex") === -1, quiet);
    assert.ok(quiet.indexOf("for=client") !== -1 && quiet.indexOf("reply=") !== -1, quiet);

    await page.evaluate(function () {
      function pick(sel) {
        var el = document.querySelector(sel);
        el.checked = true;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      pick("#method-adopted");
      pick("#chk-agree");
      pick("#chk-providers");
      pick("#lrp-yes");
      pick("#consent");
      pick("#print-grid input[value='round']");
      pick("#style-grid input[value='flowing']");
    });
    await page.screenshot({ path: path.join(ARTIFACTS, "pcp-signature-and-print.png"), fullPage: true });
    var downloadPromise = page.waitForEvent("download", { timeout: 20000 });
    await page.locator("#client-download").click();
    var download = await downloadPromise;
    var pdfPath = path.join(ARTIFACTS, "alex-sample-signed.pdf");
    await download.saveAs(pdfPath);
    var text = child.execSync("pdftotext -layout " + JSON.stringify(pdfPath) + " -", { encoding: "utf8" });
    assert.ok(text.indexOf("Alex Sample") !== -1, text);
    assert.ok(text.indexOf("04/02/1990") !== -1, text);
    assert.ok(text.indexOf("M900000000") !== -1, text);
    assert.ok(text.indexOf("REC1001") !== -1, text);
    assert.ok(text.indexOf("None reported") === -1, text);
    function crop(dpi, yPt, hPt, out) {
      var y = Math.round(yPt * dpi / 72);
      var h = Math.round(hPt * dpi / 72);
      var x = Math.round(20 * dpi / 72);
      var w = Math.round(560 * dpi / 72);
      child.execSync("pdftoppm -png -r " + dpi + " -f 1 -l 1 -x " + x + " -y " + y + " -W " + w + " -H " + h + " " + JSON.stringify(pdfPath) + " " + JSON.stringify(out));
    }
    crop(150, 28, 28, path.join(ARTIFACTS, "proof-header"));
    crop(160, 150, 55, path.join(ARTIFACTS, "proof-section-i"));
    child.execSync("pdftoppm -png -r 110 -f 1 -l 1 " + JSON.stringify(pdfPath) + " " + JSON.stringify(path.join(ARTIFACTS, "proof-full")));
    console.log("browser tests passed");
  } finally {
    await browser.close();
    started.server.close();
  }
})().catch(function (err) {
  console.error(err);
  process.exit(1);
});
