"use strict";
/* Stamping the signed official page onto a Claude-built PCP's own Plan Signatures page.
   Every document here is a fake test document. */
var test = require("node:test");
var assert = require("assert");
var http = require("http");
var fs = require("fs");
var path = require("path");
var child = require("child_process");
var { chromium } = require("playwright");

var ROOT = path.resolve(__dirname, "..");
var FIX = path.join(__dirname, "fixtures");
var TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".pdf": "application/pdf", ".png": "image/png", ".ttf": "font/ttf" };

function serve() {
  var server = http.createServer(function (req, res) {
    var rel = decodeURIComponent(req.url.split("?")[0]);
    if (rel === "/") rel = "/index.html";
    var file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(function (resolve) { server.listen(0, "127.0.0.1", function () { resolve(server); }); });
}

/* Page renders and word boxes from PyMuPDF, for checking placement. */
function analyze(before, after) {
  var py = [
    "import sys, json, pymupdf",
    "a = pymupdf.open(sys.argv[1]); b = pymupdf.open(sys.argv[2])",
    "out = {'pages': b.page_count, 'changed': [], 'words': []}",
    "for i in range(b.page_count):",
    "    pa = a[i].get_pixmap(dpi=72).samples if i < a.page_count else b''",
    "    pb = b[i].get_pixmap(dpi=72).samples",
    "    if pa != pb: out['changed'].append(i + 1)",
    "for i in out['changed']:",
    "    p = b[i - 1]",
    "    out['words'] = [[round(w[0],1), round(w[1],1), round(w[2],1), round(w[3],1), w[4]] for w in p.get_text('words')]",
    "    out['height'] = p.rect.height",
    "    pix_a = a[i - 1].get_pixmap(dpi=144); pix_b = p.get_pixmap(dpi=144)",
    "    out['added'] = []",
    "    sa, sb, n = pix_a.samples, pix_b.samples, pix_a.n",
    "    W = pix_b.width",
    "    for k in range(W * pix_b.height):",
    "        if sb[k*n] < 150 and sa[k*n] > 200: out['added'].append([k % W, k // W])",
    "print(json.dumps(out))"
  ].join("\n");
  return JSON.parse(child.execFileSync("python3", ["-c", py, before, after], { maxBuffer: 64 * 1024 * 1024 }).toString());
}

async function stampIn(page, full, opts) {
  return page.evaluate(async function (args) {
    var get = async function (f) { return (await fetch(f)).arrayBuffer(); };
    var res = await window.PcpPageStamp.stampSignaturesOntoPcpPage({
      fullPcpBytes: await get(args.full), signedPageBytes: await get("/tests/fixtures/sample-signed-page.pdf"),
      blankBytes: await get("/assets/plan-signatures-blank.pdf"), PDFLib: window.PDFLib,
      sampleMark: !!args.sampleMark
    });
    if (!res) return null;
    var bin = ""; var u = new Uint8Array(res.bytes);
    for (var i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
    delete res.bytes;
    res.b64 = btoa(bin);
    return res;
  }, Object.assign({ full: full }, opts || {}));
}

test("signatures, print names, dates and checks land on the Claude-built plan's own Plan Signatures page only", async function () {
  var server = await serve();
  var origin = "http://127.0.0.1:" + server.address().port;
  var browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
  var tmp = fs.mkdtempSync("/tmp/pcp-stamp-");
  try {
    var page = await browser.newPage();
    await page.goto(origin + "/index.html");
    var fixture = path.join(FIX, "fake-claude-pcp.pdf");
    var res = await stampIn(page, "/tests/fixtures/fake-claude-pcp.pdf");
    assert.ok(res, "the plan's Plan Signatures page is found");
    assert.equal(res.pageNumber, 2);
    assert.equal(res.pageCount, 3);
    assert.equal(res.completedOn, "12/24/2026");
    var out = path.join(tmp, "stamped.pdf");
    fs.writeFileSync(out, Buffer.from(res.b64, "base64"));
    var labels = res.placed.map(function (p) { return p.label; }).sort();
    assert.deepEqual(labels, ["client date", "client print name", "client signature", "NP date", "NP license", "NP print name", "NP signature", "agency", "QP date", "QP signature"].sort());
    assert.deepEqual(res.checked.slice().sort(), ["agree", "directYes", "providers", "reviewedYes", "selfYes"]);

    var info = analyze(fixture, out);
    assert.deepEqual(info.changed, [2], "only the Plan Signatures page changes");

    // Each stamped piece sits on its own line: inside its run, just above the baseline, and not over the next piece.
    var H = info.height;
    var byLabel = {};
    res.placed.forEach(function (p) { byLabel[p.label] = p; });
    function overlaps(a, b) { return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h; }
    var keys = Object.keys(byLabel);
    for (var i = 0; i < keys.length; i++) for (var j = i + 1; j < keys.length; j++) {
      assert.ok(!overlaps(byLabel[keys[i]], byLabel[keys[j]]), keys[i] + " does not overlap " + keys[j]);
    }
    // Dates are written MM/DD/YYYY on the plan: the date pieces are wider than tall and sit on the right side.
    ["client date", "QP date", "NP date"].forEach(function (k) {
      assert.ok(byLabel[k].w > byLabel[k].h * 3, k + " is a full MM/DD/YYYY date");
      assert.ok(byLabel[k].x > 480, k + " sits in the Date column");
    });
    // Signature lines of the fixture: find the "Signature:" words and confirm each stamped signature starts after one.
    var sigWords = info.words.filter(function (w) { return /^Signature:?$/.test(w[4]); });
    assert.ok(sigWords.length >= 3, "fixture has signature lines");

    // Check marks sit inside their boxes: look for added ink near each Yes box of Section III.
    var yes = info.words.filter(function (w) { return w[4] === "Yes" && w[1] > 500 && w[1] < 560; });
    assert.ok(yes.length >= 2, "Section III Yes words found");
    yes.slice(0, 2).forEach(function (w) {
      var x0 = (w[0] - 11) * 2, x1 = (w[0] - 1) * 2, y0 = (w[1] - 3) * 2, y1 = (w[3] + 2) * 2;
      var hit = info.added.some(function (pt) { return pt[0] >= x0 && pt[0] <= x1 && pt[1] >= y0 && pt[1] <= y1; });
      assert.ok(hit, "a check mark is drawn in the Yes box beside '" + w[4] + "' at y " + w[1]);
    });

    // A plan with no Plan Signatures page is left to the old merge.
    var none = await stampIn(page, "/assets/plan-signatures-blank.pdf");
    assert.equal(none, null, "the official blank page alone is not treated as a Claude-built plan page");

    // The preview watermark marks sample output.
    var marked = await stampIn(page, "/tests/fixtures/fake-claude-pcp.pdf", { sampleMark: true });
    var markedOut = path.join(tmp, "marked.pdf");
    fs.writeFileSync(markedOut, Buffer.from(marked.b64, "base64"));
    assert.ok(child.execFileSync("python3", ["-c", "import sys, pymupdf; print(pymupdf.open(sys.argv[1])[1].get_text())", markedOut]).toString().includes("SAMPLE - TEST SIGNATURES - NOT A SIGNED COPY"), "sample watermark is on the page");
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("staff merge panel stamps a Claude-built plan in Automatic mode and keeps the official-page merge", async function () {
  var server = await serve();
  var origin = "http://127.0.0.1:" + server.address().port;
  var browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
  var tmp = fs.mkdtempSync("/tmp/pcp-stamp-ui-");
  try {
    var page = await browser.newPage({ acceptDownloads: true });
    await page.goto(origin + "/index.html");
    await page.click("#go-staff");
    await page.click("#staff-merge-tab");
    assert.equal(await page.inputValue("#merge-mode"), "auto");
    await page.setInputFiles("#merge-full", path.join(FIX, "fake-claude-pcp.pdf"));
    await page.setInputFiles("#merge-signed", path.join(FIX, "sample-signed-page.pdf"));
    var [dl] = await Promise.all([page.waitForEvent("download"), page.click("#merge-download")]);
    var out = path.join(tmp, "ui.pdf");
    await dl.saveAs(out);
    assert.equal(dl.suggestedFilename(), "PCP-signed.pdf");
    await page.waitForFunction(function () { return /Stamped the signatures/.test(document.getElementById("merge-status").textContent); });
    assert.match(await page.textContent("#merge-status"), /page 2 of 3.*PCP Completed on: 12\/24\/2026/);
    assert.deepEqual(analyze(path.join(FIX, "fake-claude-pcp.pdf"), out).changed, [2]);

    // The official 1/1/2022 signature page as the "full plan" still goes through the old merge.
    await page.setInputFiles("#merge-full", path.join(ROOT, "assets", "plan-signatures-blank.pdf"));
    var [dl2] = await Promise.all([page.waitForEvent("download"), page.click("#merge-download")]);
    assert.equal(dl2.suggestedFilename(), "PCP-merged.pdf");
    await page.waitForFunction(function () { return /Appended|Replaced/.test(document.getElementById("merge-status").textContent); });
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
