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

function headerWords(pdfPath) {
  var xml = child.execSync("pdftotext -bbox " + JSON.stringify(pdfPath) + " -", { encoding: "utf8" });
  var words = [];
  var re = /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">(.*?)<\/word>/g;
  var match;
  while ((match = re.exec(xml))) {
    words.push({
      xMin: Number(match[1]), yMin: Number(match[2]), xMax: Number(match[3]), yMax: Number(match[4]),
      text: match[5]
    });
  }
  return words.filter(function (word) { return word.yMin < 56; });
}

function assertHeader(pdfPath) {
  var words = headerWords(pdfPath);
  var text = words.map(function (word) { return word.text; }).join(" ");
  ["Alex", "Sample", "04/02/1990", "M900000000", "REC1001"].forEach(function (bit) {
    assert.ok(text.indexOf(bit) !== -1, pdfPath + " header missing " + bit + " in: " + text);
  });
  assert.ok(text.indexOf("None") === -1, text);
  function inGap(bit, after, before) {
    var hits = words.filter(function (word) { return word.text.indexOf(bit) !== -1; });
    assert.ok(hits.length > 0, bit);
    hits.forEach(function (word) {
      assert.ok(word.xMin > after, bit + " overlaps the label at " + word.xMin);
      assert.ok(word.xMax < before, bit + " runs into the next label at " + word.xMax);
      assert.ok(word.yMin > 30 && word.yMax < 56, bit + " is off the header line");
    });
  }
  inGap("Alex", 110, 215);
  inGap("Sample", 110, 215);
  inGap("04/02/1990", 241, 320);
  inGap("M900000000", 380, 477);
  inGap("REC1001", 524, 590);
}

async function signClient(page) {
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
}

async function downloadFrom(page, selector) {
  var pending = page.waitForEvent("download", { timeout: 20000 });
  await page.locator(selector).click();
  var download = await pending;
  var file = path.join(ARTIFACTS, "dl-" + Date.now() + ".pdf");
  await download.saveAs(file);
  return file;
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

    await signClient(page);
    await page.screenshot({ path: path.join(ARTIFACTS, "pcp-signature-and-print.png"), fullPage: true });
    var hashed = await downloadFrom(page, "#client-download");
    assertHeader(hashed);
    await page.locator("#back-text").waitFor({ state: "visible" });
    await page.waitForFunction(function () { return !document.getElementById("back-text").disabled; });
    var shared = await downloadFrom(page, "#back-text");
    assertHeader(shared);

    var typed = await browser.newPage({ viewport: { width: 1280, height: 1800 } });
    await typed.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
    await typed.click("#go-client");
    await typed.fill("#sign-name", "Alex Sample");
    await typed.fill("#full-name", "Alex Sample");
    await typed.fill("#dob", "1990-04-02");
    await typed.fill("#medicaid-id", "M900000000");
    await typed.fill("#record-number", "REC1001");
    await typed.selectOption("#provider-select", "Welliance Care");
    await signClient(typed);
    var created = await downloadFrom(typed, "#client-download");
    assertHeader(created);
    fs.copyFileSync(created, path.join(ARTIFACTS, "alex-sample-signed.pdf"));

    var qp = await browser.newPage({ viewport: { width: 1280, height: 1800 } });
    await qp.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
    await qp.click("#go-qp");
    await qp.setInputFiles("#qp-file", path.join(ROOT, "assets/plan-signatures-blank.pdf"));
    await qp.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
    await qp.fill("#full-name", "Alex Sample");
    await qp.fill("#dob", "1990-04-02");
    await qp.fill("#medicaid-id", "M900000000");
    await qp.fill("#record-number", "REC1001");
    await qp.fill("#qp-agency", "Welliance Care");
    await qp.evaluate(function () {
      function pick(sel) {
        var el = document.querySelector(sel);
        el.checked = true;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      pick("#qp-method-adopted");
      pick("#consent");
    });
    await qp.fill("#qp-name", "Jordan Quinn");
    var uploaded = await downloadFrom(qp, "#btn-pdf");
    assertHeader(uploaded);

    function crop(pdf, dpi, yPt, hPt, out) {
      var y = Math.round(yPt * dpi / 72);
      var h = Math.round(hPt * dpi / 72);
      var x = Math.round(16 * dpi / 72);
      var w = Math.round(564 * dpi / 72);
      child.execSync("pdftoppm -png -r " + dpi + " -f 1 -l 1 -x " + x + " -y " + y + " -W " + w + " -H " + h + " " + JSON.stringify(pdf) + " " + JSON.stringify(out));
    }
    crop(created, 160, 28, 26, path.join(ARTIFACTS, "proof-header"));
    crop(created, 160, 145, 60, path.join(ARTIFACTS, "proof-section-i"));
    child.execSync("pdftoppm -png -r 120 -f 1 -l 1 " + JSON.stringify(created) + " " + JSON.stringify(path.join(ARTIFACTS, "proof-full")));
    console.log("browser tests passed");
  } finally {
    await browser.close();
    started.server.close();
  }
})().catch(function (err) {
  console.error(err);
  process.exit(1);
});
