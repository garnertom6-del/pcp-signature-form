"use strict";

var assert = require("assert");
var http = require("http");
var fs = require("fs");
var path = require("path");
var child = require("child_process");
var { pathToFileURL } = require("url");
var { chromium } = require("playwright");
var PDFLib = require("../pdf-lib.min.js");

var ROOT = path.resolve(__dirname, "..");
/* The signing service under test. PCP_WORKER_DIR points at another copy of worker/. */
var WORKER_DIR = process.env.PCP_WORKER_DIR || path.join(ROOT, "worker");
var ARTIFACTS = "/opt/cursor/artifacts";
/* The dual-signed proof crop goes here. Set PCP_PROOF_DIR to write it somewhere else. */
var PROOF_DIR = process.env.PCP_PROOF_DIR || ARTIFACTS;
var PORT = 8766;
var VIEW = { width: 1280, height: 1800 };
var PAGE_HEIGHT_PT = 770.57;
/* Everything the synthetic client typed. None of it may show up in a link, a text, or a request path. */
var CLIENT_DETAILS = ["Alex", "Sample", "1990", "M900000000", "REC1001", "Welliance"];
var QP_PHONE = "+15555550100";
var DEFAULT_API = "https://pcp-signature-sessions.garnertom6.workers.dev";
/* Where the Worker sends a Quo text unless QUO_API_URL says otherwise. */
var QUO_MESSAGES_URL = "https://api.quo.com/v1/messages";

/* The key in a #client=, #qp= or #np= link. It lives after the #, so no server ever sees it. */
function tokenIn(link, key) {
  return new URLSearchParams(new URL(link).hash.slice(1)).get(key || "qp");
}

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".pdf")) return "application/pdf";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".ttf")) return "font/ttf";
  return "application/octet-stream";
}

/* apiBase, when set, is written into the page as <meta name="pcp-api-base">,
   the way a local server points its pages at a local signing service. Links
   stay token-only, and a link opens against that service exactly as issued.
   Left empty, the page is served as published. */
function startServer() {
  var hits = [];
  /* What each request said about the page it came from. */
  var referers = [];
  var started = { server: null, hits: hits, referers: referers, origin: "http://127.0.0.1:" + PORT, apiBase: "" };
  var server = started.server = http.createServer(function (req, res) {
    hits.push(req.url);
    referers.push({ url: req.url, referer: req.headers.referer || "" });
    var rel = decodeURIComponent(req.url.split("?")[0]);
    if (rel === "/") rel = "/index.html";
    var file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end("missing");
      return;
    }
    res.writeHead(200, { "Content-Type": contentType(file), "Cache-Control": "no-store" });
    if (rel === "/index.html" && started.apiBase) {
      var html = fs.readFileSync(file, "utf8");
      assert.ok(html.indexOf("<head>") !== -1 && html.indexOf("pcp-api-base\" content") === -1, "the published page names no local service");
      res.end(html.replace("<head>", '<head>\n  <meta name="pcp-api-base" content="' + started.apiBase + '">'));
      return;
    }
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(function (resolve) {
    server.listen(PORT, "127.0.0.1", function () { resolve(started); });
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

/* Same, but saved under a fixed artifact name, with the name the page suggested. */
async function downloadAs(page, selector, name) {
  var pending = page.waitForEvent("download", { timeout: 30000 });
  pending.catch(function () {}); // a click that fails is reported by the click itself
  await page.locator(selector).click();
  var download = await pending;
  var file = path.join(ARTIFACTS, name);
  await download.saveAs(file);
  return { file: file, suggested: download.suggestedFilename() };
}

/* ------------------------------------------------------------------------
   QP (Section II) handoff: the real Worker behind a local HTTP server.
   ------------------------------------------------------------------------ */

/* worker/src/index.js with the in-memory stores from the Worker's own tests.
   Server texting is off, as it is in production, so POST .../sms answers 501. */
async function startApi(pageOrigin) {
  var worker = (await import(pathToFileURL(path.join(WORKER_DIR, "src/index.js")).href)).default;
  var harness = await import(pathToFileURL(path.join(WORKER_DIR, "test/harness.js")).href);
  var env = harness.createTestEnv({ PUBLIC_APP_URL: pageOrigin + "/index.html" });
  var calls = [];
  function bytes(found) { return found ? Buffer.from(found) : null; }
  /* delayMs holds every answer back, to see what the page does meanwhile.
     dropAnswer(call) says which answers are lost after the service has acted.
     garbleAnswer(call) says which answers arrive unreadable.
     gate holds matching requests until `count` of them are in, then lets
     them into the service in the same tick.
     session, clientPdf, completedPdf, seed and drop look into the service's
     own store. */
  var api = {
    server: null, env: env, kv: env.SESSIONS, calls: calls, origin: "", delayMs: 0,
    dropAnswer: null, garbleAnswer: null, gate: null,
    session: function (token) { return harness.readSession(env, token); },
    clientPdf: async function (token) { return bytes(await harness.clientPdfBytes(env, token)); },
    completedPdf: async function (token) { return bytes(await harness.completedPdfBytes(env, token)); },
    seed: function (token, fields) { return harness.seedSession(env, token, fields); },
    drop: function (token) { return harness.dropSession(env, token); }
  };
  var held = [];
  var server = api.server = http.createServer(function (req, res) {
    var chunks = [];
    req.on("data", function (chunk) { chunks.push(chunk); });
    req.on("end", function () {
      var body = Buffer.concat(chunks);
      var call = { method: req.method, path: req.url, origin: req.headers.origin || "", referer: req.headers.referer || "", status: 0, json: null };
      try { call.json = body.length ? JSON.parse(body.toString("utf8")) : null; } catch (e) { call.json = null; }
      var headers = new Headers();
      Object.keys(req.headers).forEach(function (name) {
        headers.set(name, [].concat(req.headers[name]).join(", "));
      });
      var init = { method: req.method, headers: headers };
      if (req.method !== "GET" && req.method !== "HEAD" && body.length) init.body = body;
      function run() {
        worker.fetch(new Request("http://" + req.headers.host + req.url, init), env).then(function (response) {
          return response.arrayBuffer().then(function (out) {
            var sent = {};
            response.headers.forEach(function (value, name) { sent[name] = value; });
            call.status = response.status;
            try { call.answer = JSON.parse(Buffer.from(out).toString("utf8")); } catch (e) { call.answer = null; }
            calls.push(call);
            if (api.dropAnswer && api.dropAnswer(call)) {
              // The service has done its part. The answer is lost on the way back.
              call.dropped = true;
              req.socket.destroy();
              return;
            }
            if (api.garbleAnswer && api.garbleAnswer(call)) {
              call.garbled = true;
              sent["content-type"] = "text/html";
              out = Buffer.from("<html><body>proxy error</body></html>");
            }
            setTimeout(function () {
              res.writeHead(response.status, sent);
              res.end(Buffer.from(out));
            }, api.delayMs);
          });
        }).catch(function (err) {
          call.status = 500;
          call.error = String(err);
          calls.push(call);
          res.writeHead(500);
          res.end("worker wrapper failed");
        });
      }
      if (api.gate && req.method === api.gate.method && api.gate.path.test(req.url)) {
        held.push(run);
        if (held.length >= api.gate.count) held.splice(0).forEach(function (go) { go(); });
        return;
      }
      run();
    });
  });
  await new Promise(function (resolve) { server.listen(0, "127.0.0.1", resolve); });
  api.origin = "http://127.0.0.1:" + server.address().port;
  return api;
}

/* Keeps one handwriting font from arriving, so the page is still waiting for
   its fonts while the test acts. Call what this returns to let the font in. */
async function holdFont(page) {
  var release;
  var gate = new Promise(function (resolve) { release = resolve; });
  await page.route("**/assets/PatrickHand-Regular.ttf", function (route) {
    return gate.then(function () { return route.continue(); });
  });
  return release;
}

/* A hand-drawn squiggle on a signature pad. */
async function drawOn(page, selector) {
  await page.locator(selector).scrollIntoViewIfNeeded();
  var box = await page.locator(selector).boundingBox();
  var mid = box.y + box.height / 2;
  await page.mouse.move(box.x + 30, mid);
  await page.mouse.down();
  for (var i = 1; i <= 12; i++) await page.mouse.move(box.x + 30 + i * 18, mid + (i % 2 ? -22 : 22));
  await page.mouse.up();
}

/* How much ink a signature pad is showing right now. */
function padInk(page, selector) {
  return page.evaluate(function (sel) {
    var canvas = document.querySelector(sel);
    var data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    var count = 0;
    for (var i = 3; i < data.length; i += 4) if (data[i] > 20) count++;
    return count;
  }, selector);
}

/* A change that gets past a frozen form: what an older browser, or anything
   other than a tap or a key, could still do. */
function forceInput(page, selector, value) {
  return page.evaluate(function (args) {
    var el = document.querySelector(args.selector);
    if (el.type === "checkbox") el.checked = args.value;
    else el.value = args.value;
    el.dispatchEvent(new Event(el.type === "checkbox" ? "change" : "input", { bubbles: true }));
  }, { selector: selector, value: value });
}

function formFrozen(page) {
  return page.evaluate(function () { return document.getElementById("sign-form").inert === true; });
}

/* Answers one address of the signing service from the test instead (or
   lets nothing through, with no status). Resolves to a function that puts
   the real service back. */
async function answerInstead(page, address, status, body) {
  function match(url) { return url.href === address; }
  await page.route(match, function (route) {
    if (!status) return route.abort();
    return route.fulfill({
      status: status,
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": new URL(page.url()).origin },
      body: JSON.stringify(body)
    });
  });
  return function () { return page.unroute(match); };
}

function fitsScreen(page) {
  return page.evaluate(function () {
    return document.documentElement.scrollWidth <= document.documentElement.clientWidth;
  });
}

function freshPage(browser) {
  return browser.newContext({ viewport: VIEW, acceptDownloads: true }).then(function (context) {
    return context.newPage();
  });
}

async function pick(page, selectors) {
  await page.evaluate(function (list) {
    list.forEach(function (sel) {
      var el = document.querySelector(sel);
      el.checked = true;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }, selectors);
}

async function typeClient(page) {
  await page.click("#go-client");
  await page.fill("#sign-name", "Alex Sample");
  await page.fill("#full-name", "Alex Sample");
  await page.fill("#dob", "1990-04-02");
  await page.fill("#medicaid-id", "M900000000");
  await page.fill("#record-number", "REC1001");
  await page.selectOption("#provider-select", "Welliance Care");
  await page.fill("#sign-date", "2026-12-22");
}

async function signSectionII(page, who, style, date) {
  await pick(page, ["#qp-method-adopted", "#qp-style-grid input[value='" + style + "']", "#consent"]);
  await page.fill("#qp-name", who);
  await page.fill("#qp-date", date);
}

async function textOf(page, selector) {
  return ((await page.locator(selector).textContent()) || "").replace(/\s+/g, " ").trim();
}

async function waitForText(page, selector, pattern) {
  await page.waitForFunction(function (args) {
    var el = document.querySelector(args.selector);
    return !!el && new RegExp(args.source, args.flags).test(el.textContent);
  }, { selector: selector, source: pattern.source, flags: pattern.flags });
}

function visible(page, selector) {
  return page.locator(selector).isVisible();
}

function assertNoClientDetails(text, label) {
  CLIENT_DETAILS.forEach(function (bit) {
    assert.strictEqual(String(text).indexOf(bit), -1, label + " must not carry " + bit + ": " + text);
  });
}

/* Page one of a PDF as raw RGB pixels (pdftoppm writes a binary PPM). */
var renders = 0;
function renderPage(pdfPath, dpi) {
  var prefix = path.join(ARTIFACTS, "render-" + process.pid + "-" + (renders++));
  child.execFileSync("pdftoppm", ["-r", String(dpi), "-f", "1", "-l", "1", "-singlefile", pdfPath, prefix]);
  var raw = fs.readFileSync(prefix + ".ppm");
  fs.unlinkSync(prefix + ".ppm");
  var header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(raw.subarray(0, 40).toString("latin1"));
  assert.ok(header, "pdftoppm did not write a binary PPM for " + pdfPath);
  var img = { dpi: dpi, width: Number(header[1]), height: Number(header[2]), data: raw.subarray(header[0].length) };
  assert.strictEqual(img.data.length, img.width * img.height * 3, "unexpected PPM size for " + pdfPath);
  return img;
}

/* Dark pixels inside a box given in points from the top-left of the page. */
function inkIn(img, box) {
  var s = img.dpi / 72;
  var count = 0;
  for (var y = Math.round(box.top * s); y < Math.round(box.bottom * s); y++) {
    for (var x = Math.round(box.left * s); x < Math.round(box.right * s); x++) {
      var i = (y * img.width + x) * 3;
      if (img.data[i] + img.data[i + 1] + img.data[i + 2] < 384) count++;
    }
  }
  return count;
}

/* Dark pixels in a box beyond what the blank page already prints there (the
   words above the Section I signature line reach into its box). What is left
   is what was signed. */
var blankInk = {};
function addedInk(img, box) {
  var key = [img.dpi, box.left, box.top, box.right, box.bottom].join(",");
  if (blankInk[key] === undefined) {
    blankInk[key] = inkIn(renderPage(path.join(ROOT, "assets/plan-signatures-blank.pdf"), img.dpi), box);
  }
  return inkIn(img, box) - blankInk[key];
}

/* True when two renders match pixel for pixel between two heights (points from the top). */
function sameBand(a, b, topPt, bottomPt) {
  if (a.width !== b.width || a.height !== b.height) return false;
  var s = a.dpi / 72;
  var from = Math.max(0, Math.floor(topPt * s)) * a.width * 3;
  var to = Math.min(a.height, Math.ceil(bottomPt * s)) * a.width * 3;
  return a.data.subarray(from, to).equals(b.data.subarray(from, to));
}

/* Where Section II ink may land: under the Section II heading, down to just
   above the captions. The boxes sit above the printed rule (260.75 points). */
var SECTION_II_BAND = { top: 246, bottom: 263.2 };
var SECTION_II_BOXES = {
  sig: { left: 77.5, right: 223, top: 246.5, bottom: 259.9 },
  agency: { left: 265.5, right: 411, top: 246.5, bottom: 259.9 },
  date: { left: 459.5, right: 497, top: 246.5, bottom: 259.9 }
};
var SECTION_I_SIG_BOX = { left: 75.5, right: 221, top: 157, bottom: 169.9 };

/* Section II was added, and nothing outside its band moved by a single pixel. */
function assertSectionIIAdded(clientPdf, dualPdf, label) {
  var before = renderPage(clientPdf, 150);
  var after = renderPage(dualPdf, 150);
  assert.ok(addedInk(before, SECTION_I_SIG_BOX) > 100, label + ": the client signature is on the page that was handed off");
  assert.strictEqual(inkIn(before, SECTION_II_BOXES.sig), 0, label + ": Section II signature line starts empty");
  assert.strictEqual(inkIn(before, SECTION_II_BOXES.agency), 0, label + ": Section II agency line starts empty");
  assert.ok(inkIn(after, SECTION_II_BOXES.sig) > 150, label + ": QP signature is on its line");
  assert.ok(inkIn(after, SECTION_II_BOXES.agency) > 150, label + ": agency name is on its line");
  assert.ok(inkIn(after, SECTION_II_BOXES.date) > inkIn(before, SECTION_II_BOXES.date) + 60, label + ": Section II date is on its line");
  assert.ok(sameBand(before, after, 0, SECTION_II_BAND.top), label + ": the header and Section I are untouched");
  assert.ok(sameBand(before, after, SECTION_II_BAND.bottom, PAGE_HEIGHT_PT), label + ": the captions and everything under Section II are untouched");
  assert.ok(!sameBand(before, after, SECTION_II_BAND.top, SECTION_II_BAND.bottom), label + ": Section II changed");
}

/* A crisp crop of the Section I + Section II signature area (pdftoppm + PIL). */
function renderProofCrop(pdfPath) {
  var out = path.join(PROOF_DIR, "dual-signed-crop.png");
  try {
    child.execFileSync("python3", ["-c", "import PIL"], { stdio: "ignore" });
  } catch (e) {
    // Asked for by name, the proof is required. Otherwise it is a courtesy.
    if (process.env.PCP_PROOF_DIR) throw new Error("PCP_PROOF_DIR is set, but python3 with Pillow is not installed");
    console.warn("proof crop skipped: python3 with Pillow is not installed");
    return "";
  }
  fs.mkdirSync(PROOF_DIR, { recursive: true });
  child.execFileSync("python3", [path.join(__dirname, "proof-crop.py"), pdfPath, out], { stdio: "inherit" });
  assert.ok(fs.statSync(out).size > 20000, "proof crop was written");
  return out;
}

/* Stage 1 on the client's page: sign Section I, create the QP link, and use
   each way of handing it off. Returns what the QP stage needs. */
async function clientHandsOff(browser, started, api) {
  var context = await browser.newContext({ viewport: VIEW, acceptDownloads: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: started.origin });
  var page = await context.newPage();
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await page.click("#go-client");

  // The card sits with the other send-back controls and starts with no link.
  assert.equal(await visible(page, "#client-send #qp-handoff"), true);
  assert.match(await textOf(page, "#qp-handoff"), /Hand off to QP \(Section II\)/);
  assert.equal(await textOf(page, "#create-qp-link"), "Create QP Signing Link");
  assert.equal(await visible(page, "#qp-handoff-result"), false);

  // Section I has to be valid first. Nothing is uploaded for an unsigned page.
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /Finish Section I/);
  assert.match(await textOf(page, "#status"), /Check the first two boxes/);
  assert.equal(await visible(page, "#qp-handoff-result"), false);
  assert.deepEqual(api.calls, [], "an unsigned page is never sent to the signing service");

  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await typeClient(page);
  await signClient(page);
  var downloaded = await downloadAs(page, "#client-download", "qp-e2e-client-download.pdf");
  assertHeader(downloaded.file);
  assert.deepEqual(api.calls, [], "signing and downloading never call the signing service");

  await page.click("#create-qp-link");
  await page.locator("#qp-handoff-result").waitFor({ state: "visible" });
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  // The link stops working at a time of day, so the time is shown with the date.
  assert.match(await textOf(page, "#qp-handoff-status"), /It works until .*\d{4}.*\d{1,2}:\d{2}/);
  var link = await textOf(page, "#qp-handoff-link");
  var token = tokenIn(link);
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  // #16: the link, as issued, is the page plus the key. It names no service.
  assert.equal(link, started.origin + "/index.html#qp=" + token);
  assert.equal(link, await page.evaluate(function (t) { return window.LinkMessages.qpLink(window.location.href, t); }, token));
  assertNoClientDetails(link, "QP link");

  // One upload: exactly { pdfBase64, agencyName, filename, operationId }, from the page's own origin.
  assert.equal(api.calls.filter(function (c) { return c.method !== "OPTIONS"; }).length, 1);
  var created = api.calls.filter(function (c) { return c.method === "POST" && c.path === "/api/sessions"; });
  assert.equal(created.length, 1);
  assert.equal(created[0].status, 201);
  assert.equal(created[0].origin, started.origin);
  assert.deepEqual(Object.keys(created[0].json).sort(), ["agencyName", "filename", "operationId", "pdfBase64", "signatureDate"]);
  assert.match(created[0].json.operationId, /^[A-Za-z0-9_-]{16,64}$/);
  assert.equal(created[0].json.agencyName, "Welliance Care");
  assert.match(created[0].json.filename, /^PCP-Plan-Signatures-\d{4}-\d{2}-\d{2}\.pdf$/);

  // The Worker holds the client-signed page byte for byte, and it is the same
  // page the client downloads.
  var meta = await api.session(token);
  assert.equal(meta.status, "awaiting_qp");
  assert.equal(meta.agencyName, "Welliance Care");
  var stored = await api.clientPdf(token);
  assert.equal(stored.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.ok(Buffer.from(created[0].json.pdfBase64, "base64").equals(stored), "the stored PDF is the uploaded PDF");
  var clientPdf = path.join(ARTIFACTS, "qp-e2e-client-signed.pdf");
  fs.writeFileSync(clientPdf, stored);
  assertHeader(clientPdf);
  assert.ok(sameBand(renderPage(clientPdf, 100), renderPage(downloaded.file, 100), 0, PAGE_HEIGHT_PT), "the uploaded page is the page the client downloads");

  // Copy QP Link
  await page.click("#copy-qp-link");
  await waitForText(page, "#qp-handoff-status", /QP link copied/);
  assert.equal(await page.evaluate(function () { return navigator.clipboard.readText(); }), link);

  // Text Link to QP: the phone's own text app, generic words plus the link.
  assert.equal(await page.evaluate(function () { return document.getElementById("text-qp-link").tagName; }), "A");
  assert.equal(await textOf(page, "#text-qp-link"), "Text Link to QP");
  var invite = "A PCP signature page is ready for your Section II signature: " + link;
  var blankSms = await page.getAttribute("#text-qp-link", "href");
  assert.equal(blankSms, "sms:?body=" + encodeURIComponent(invite));
  await page.fill("#qp-handoff-phone", "(555) 555-0100");
  var sms = await page.getAttribute("#text-qp-link", "href");
  assert.equal(sms, "sms:" + QP_PHONE + "?body=" + encodeURIComponent(invite));
  assert.equal(decodeURIComponent(sms.split("?body=")[1]), await page.evaluate(function (l) { return window.LinkMessages.qpInviteBody(l); }, link));
  assertNoClientDetails(decodeURIComponent(sms), "QP text");
  // #12: a number with an extension, or half a number, gets no link at all. It
  // used to be cut down into a different number.
  var notNumbers = ["(555) 555-0100 ext. 2", "555-0100", "call me"];
  for (var n = 0; n < notNumbers.length; n++) {
    await page.fill("#qp-handoff-phone", notNumbers[n]);
    assert.equal(await page.getAttribute("#text-qp-link", "href"), null, notNumbers[n]);
    assert.equal(await page.getAttribute("#text-qp-link", "aria-disabled"), "true", notNumbers[n]);
  }
  await page.click("#text-qp-link");
  await waitForText(page, "#qp-text-status", /not a full mobile number/);
  await page.fill("#qp-handoff-phone", "");
  assert.equal(await page.getAttribute("#text-qp-link", "href"), blankSms, "a blank number still opens the phone's own picker");
  assert.equal(await page.getAttribute("#text-qp-link", "aria-disabled"), null);

  // Send SMS via Server: a bad number never leaves the page, a good one gets
  // the Worker's own "not configured" answer.
  assert.equal(await textOf(page, "#send-qp-sms-api"), "Send SMS via Server");
  await page.fill("#qp-handoff-phone", "555-0100");
  await page.click("#send-qp-sms-api");
  await waitForText(page, "#qp-text-status", /Enter the QP.s mobile number/);
  assert.equal(api.calls.filter(function (c) { return /\/sms$/.test(c.path); }).length, 0);
  await page.fill("#qp-handoff-phone", "(555) 555-0100");
  await page.click("#send-qp-sms-api");
  await waitForText(page, "#qp-text-status", /SMS provider is not configured on this server\. Use Copy QP Link or the native Text Link to QP button\./);
  assert.ok(await page.evaluate(function () {
    var button = document.getElementById("send-qp-sms-api").getBoundingClientRect();
    var said = document.getElementById("qp-text-status").getBoundingClientRect();
    return said.top >= button.bottom && said.top - button.bottom < 40;
  }), "the answer shows right under the button that asked");
  var texted = api.calls.filter(function (c) { return c.method === "POST" && c.path === "/api/sessions/" + token + "/sms"; });
  assert.equal(texted.length, 1);
  assert.equal(texted[0].status, 501);
  assert.deepEqual(Object.keys(texted[0].json).sort(), ["operationId", "to"]);
  assert.equal(texted[0].json.to, QP_PHONE);
  assert.match(texted[0].json.operationId, /^[A-Za-z0-9_-]{16,64}$/);

  // None of this gets in the way of the plain download.
  assertHeader((await downloadAs(page, "#client-download", "qp-e2e-client-download-after.pdf")).file);

  // A link is a snapshot. Changing the form afterwards says so at once, even
  // while a text is on its way.
  api.delayMs = 700;
  await page.click("#send-qp-sms-api");
  await waitForText(page, "#qp-text-status", /Sending the text/);
  await page.fill("#record-number", "REC1002");
  // #11: the warning has a place of its own, apart from the line that reports a copy.
  await waitForText(page, "#qp-handoff-stale", /form changed after this link was created/);
  await waitForText(page, "#qp-text-status", /not configured/);
  api.delayMs = 0;
  assert.equal(await textOf(page, "#qp-handoff-link"), link);
  await page.click("#copy-qp-link");
  await waitForText(page, "#qp-handoff-status", /Earlier QP link copied/);
  assert.equal(await visible(page, "#qp-handoff-stale"), true, "copying the link leaves the warning up");
  assert.equal(await page.evaluate(function () { return navigator.clipboard.readText(); }), link);

  // #10 and #11: while a new link is being made the form is frozen, so the
  // page that was checked is the page that goes up. The earlier link stays on
  // screen, but it cannot be copied or texted until the new one is there.
  api.delayMs = 700;
  var uploading = page.waitForRequest(function (request) {
    return request.method() === "POST" && request.url() === api.origin + "/api/sessions";
  });
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /Creating the QP signing link/);
  assert.equal(await textOf(page, "#qp-handoff-link"), link);
  assert.equal(await formFrozen(page), true);
  assert.equal(await page.isDisabled("#copy-qp-link"), true);
  assert.equal(await page.isDisabled("#send-qp-sms-api"), true);
  assert.equal(await page.getAttribute("#text-qp-link", "href"), null);
  await page.click("#text-qp-link");
  await waitForText(page, "#qp-text-status", /A new link is being made/);
  await uploading;
  // A change that still gets through after the upload has left is called out
  // when the link arrives.
  await forceInput(page, "#record-number", "REC1003");
  await page.waitForFunction(function (earlier) {
    var shown = document.getElementById("qp-handoff-link").textContent;
    return !!shown && shown !== earlier;
  }, link);
  api.delayMs = 0;
  await waitForText(page, "#qp-handoff-stale", /form changed after this link was created/);
  await page.waitForFunction(function () { return !document.getElementById("copy-qp-link").disabled; });
  assert.equal(await formFrozen(page), false);
  assert.notEqual(await page.getAttribute("#text-qp-link", "href"), null);
  var second = await textOf(page, "#qp-handoff-link");
  assert.match(second, /#qp=[A-Za-z0-9_-]{32}$/);

  // A new link that cannot be made leaves the one on screen alone.
  await page.route(api.origin + "/**", function (route) { return route.abort(); });
  await page.click("#create-qp-link");
  // #9: with no answer the page cannot know, so it does not claim to.
  await waitForText(page, "#qp-handoff-status", /not confirmed whether a link was created/);
  assert.match(await textOf(page, "#qp-handoff-status"), /could not be reached/);
  assert.match(await textOf(page, "#qp-handoff-status"), /The link shown is the earlier one/);
  assert.equal(await visible(page, "#qp-handoff-result"), true);
  assert.equal(await textOf(page, "#qp-handoff-link"), second);
  await page.unroute(api.origin + "/**");

  // An error from the service is shown in the service's own words.
  var realPut = api.kv.put;
  var realError = console.error;
  api.kv.put = function () { return Promise.reject(new Error("synthetic storage failure")); };
  console.error = function () {}; // the Worker reports its own failure; keep the test output quiet
  try {
    await page.click("#create-qp-link");
    await waitForText(page, "#qp-handoff-status", /The signing service had a problem\. Try again\. It is not confirmed whether a link was created\..*The link shown is the earlier one/);
  } finally {
    api.kv.put = realPut;
    console.error = realError;
  }
  assert.equal(await textOf(page, "#qp-handoff-link"), second);
  assert.equal(await page.isEnabled("#create-qp-link"), true);

  // The card says what is uploaded and who handles a server text, and fits a phone.
  assert.match(await textOf(page, "#qp-handoff"), /uploads your signed page and the provider name/);
  assert.match(await textOf(page, "#qp-handoff"), /texting provider/);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await fitsScreen(page), true, "the handoff card fits a phone-width screen");
  await context.close();

  return { link: link, token: token, clientPdf: clientPdf };
}

/* Stage 2 on the QP's page, opened from the link in a fresh browser context. */
async function qpFinishes(browser, started, api, handoff) {
  var token = handoff.token;
  var sessionPath = "/api/sessions/" + token;
  function callsTo(method, suffix) {
    return api.calls.filter(function (c) { return c.method === method && c.path === sessionPath + suffix; });
  }

  // The start screen never shows on a QP link, not even while the page script is still loading.
  var early = await freshPage(browser);
  var release;
  var gate = new Promise(function (resolve) { release = resolve; });
  await early.route("**/pdf-lib.min.js", function (route) { return gate.then(function () { return route.continue(); }); });
  await early.goto(handoff.link, { waitUntil: "commit" });
  await early.locator("#start-screen").waitFor({ state: "attached" });
  assert.equal(await early.evaluate(function () { return typeof window.PDFLib; }), "undefined", "the page script has not run yet");
  assert.equal(await visible(early, "#start-screen"), false);
  assert.equal(await visible(early, "#top-note"), false);
  release();
  await waitForText(early, "#qp-session-banner", /Loaded client-signed PDF/);
  await early.context().close();

  var opened = { meta: callsTo("GET", "").length, pdf: callsTo("GET", "/pdf?stage=client").length };
  var page = await freshPage(browser);
  await page.goto(handoff.link, { waitUntil: "networkidle" });
  await waitForText(page, "#qp-session-banner", /Loaded client-signed PDF — ready for Section II \(Person Responsible for the PCP\)/);
  await page.waitForFunction(function () { return document.querySelectorAll("#qp-style-grid input").length === 7; });

  // Straight into Section II: no start screen, no file box, the session banner instead.
  assert.equal(await visible(page, "#start-screen"), false);
  assert.equal(await visible(page, "#qp-upload"), false);
  assert.equal(await visible(page, "#qp-session-banner"), true);
  assert.ok(await page.evaluate(function () {
    var banner = document.getElementById("qp-session-banner").getBoundingClientRect();
    return banner.bottom <= document.getElementById("mode-blurb").getBoundingClientRect().top
      && banner.bottom <= document.getElementById("sign-form").getBoundingClientRect().top;
  }), "the session banner sits above the instructions and the form");
  assert.match(await textOf(page, "#privacy-note"), /QP signing link/);
  assert.doesNotMatch(await textOf(page, "#privacy-note"), /Nothing you enter is sent to a server/);
  assert.equal(await visible(page, "#qp-manual-upload"), true, "a quiet way to use a file instead stays available");
  assert.equal(await visible(page, "#sign-form"), true);
  assert.equal(await visible(page, "#qp-fields"), true);
  assert.equal(await page.isChecked("#qp-include"), true);
  assert.equal(await visible(page, "#qp-completed-panel"), false);
  // One read of the session and one of the client-signed PDF, nothing more.
  assert.equal(callsTo("GET", "").length, opened.meta + 1);
  assert.equal(callsTo("GET", "").pop().status, 200);
  assert.equal(callsTo("GET", "/pdf?stage=client").length, opened.pdf + 1);
  assert.equal(callsTo("GET", "/pdf?stage=client").pop().status, 200);

  // A session signs Section II and nothing else. The header boxes and the
  // provider list stay away, so nothing can be typed over the client's lines.
  var headerBoxes = ["#full-name", "#dob", "#medicaid-id", "#record-number", "#provider-select"];
  for (var h = 0; h < headerBoxes.length; h++) assert.equal(await visible(page, headerBoxes[h]), false, headerBoxes[h]);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await fitsScreen(page), true, "the signing session fits a phone-width screen");
  await page.setViewportSize(VIEW);

  // The agency arrives filled in, clearly labeled, and stays editable.
  assert.equal(await page.inputValue("#qp-agency"), "Welliance Care");
  assert.equal(await page.isEditable("#qp-agency"), true);
  assert.match(await textOf(page, 'label[for="qp-agency"]'), /^Provider \/ Case Management Agency/);

  // #3: what the QP agrees to is Section II's own statement, not the client's.
  assert.match(await textOf(page, "#consent-label"), /confirms my responsibility as the QP\/LP for the development of this PCP and indicates agreement with the services\/supports to be provided/);
  assert.doesNotMatch(await textOf(page, "#consent-label"), /my Person-Centered Plan/);
  // #14: the office proof file is about the client's own signing, so a signing link does not offer it.
  assert.equal(await visible(page, "#btn-json"), false);

  // Draw or Type and adopt, seven hands, today's date, time off unless asked for.
  assert.equal(await visible(page, "#qp-signature-pad"), true);
  assert.equal(await page.isChecked("#qp-method-drawn"), true);
  assert.equal(await page.locator("#qp-method-adopted").count(), 1);
  // Mapping fix 2026-12-24: the QP date starts on the date the client signed.
  assert.equal(await page.inputValue("#qp-date"), "2026-12-22");
  assert.equal(await page.isEditable("#qp-date"), true);
  assert.equal(await page.isChecked("#qp-time-on"), false);
  assert.equal(await visible(page, "#qp-time-wrap"), false);

  // Session mode has one way to finish. The file-based buttons stay out of the way.
  assert.equal(await textOf(page, "#qp-finish-session"), "Finish & Save Dual-Signed PDF");
  assert.equal(await visible(page, "#qp-finish-session"), true);
  assert.equal(await visible(page, "#btn-pdf"), false);

  // Finishing checks Section II first.
  await page.click("#qp-finish-session");
  await waitForText(page, "#status", /Draw your signature, or switch to Type and adopt/);
  assert.equal(callsTo("POST", "/complete").length, 0);

  // A second QP page opens the same link before anyone has signed.
  var rival = await freshPage(browser);
  await rival.goto(handoff.link, { waitUntil: "networkidle" });
  await waitForText(rival, "#qp-session-banner", /Loaded client-signed PDF/);
  await rival.waitForFunction(function () { return document.querySelectorAll("#qp-style-grid input").length === 7; });
  await signSectionII(rival, "Riley Stone", "quick", "2026-12-22");
  // Even a value sitting in a header box that is out of sight is never printed in a session.
  await rival.evaluate(function () {
    document.getElementById("full-name").value = "Riley Stone";
    document.getElementById("record-number").value = "REC9999";
  });

  // If the signing service drops out, nothing is lost. With no answer the page
  // cannot know whether the copy arrived, so it says "not confirmed" and
  // brings back the plain download.
  await rival.route(api.origin + "/**", function (route) { return route.abort(); });
  await rival.click("#qp-finish-session");
  await waitForText(rival, "#status", /not confirmed whether the dual-signed page was saved/);
  assert.match(await textOf(rival, "#status"), /could not be reached/);
  assert.match(await textOf(rival, "#status"), /Press Finish to try again/);
  assert.equal(await visible(rival, "#qp-manual-upload"), true, "the file route is offered again once Finish has stopped");
  assert.equal(await visible(rival, "#sign-form"), true);
  assert.equal(await visible(rival, "#qp-completed-panel"), false);
  var unsaved = await downloadAs(rival, "#btn-pdf", "qp-e2e-unsaved-copy.pdf");
  assertSectionIIAdded(handoff.clientPdf, unsaved.file, "unsaved copy");
  assert.equal(callsTo("POST", "/complete").length, 0);
  assert.equal((await api.session(token)).status, "awaiting_qp");
  await rival.unroute(api.origin + "/**");

  // The QP edits the agency, adopts a signature in a hand of their own, and finishes.
  await page.fill("#qp-agency", "Welliance Care Inc.");
  await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
  var dual = await downloadAs(page, "#qp-finish-session", "qp-e2e-dual-signed.pdf");
  await page.locator("#qp-completed-panel").waitFor({ state: "visible" });
  assert.equal(dual.suggested, "PCP-Plan-Signatures-dual-signed-2026-12-22.pdf");
  var dualBytes = fs.readFileSync(dual.file);

  // The Worker took it, once, and holds exactly the file that downloaded.
  var completed = callsTo("POST", "/complete");
  assert.equal(completed.length, 1);
  assert.equal(completed[0].status, 200);
  assert.equal(completed[0].origin, started.origin);
  assert.deepEqual(Object.keys(completed[0].json).sort(), ["agencyName", "filename", "operationId", "pdfBase64"]);
  assert.equal(completed[0].json.agencyName, "Welliance Care Inc.");
  assert.equal(completed[0].json.filename, "PCP-Plan-Signatures-dual-signed-2026-12-22.pdf");
  var done = await api.session(token);
  assert.equal(done.status, "completed");
  assert.equal(done.agencyName, "Welliance Care Inc.");
  assert.ok((await api.completedPdf(token)).equals(dualBytes), "the saved dual-signed PDF is the downloaded one");
  assert.ok((await api.clientPdf(token)).equals(fs.readFileSync(handoff.clientPdf)), "the client-signed copy is kept as uploaded");

  // The page shows it is done, hides the form, and offers the file again at once.
  assert.match(await textOf(page, "#qp-completed-panel"), /saved/i);
  assert.equal(await visible(page, "#sign-form"), false);
  assert.equal(await visible(page, "#qp-finish-session"), false);
  assert.equal(await visible(page, "#qp-manual-upload"), false);
  assert.equal(await textOf(page, "#qp-download-completed"), "Download Dual-Signed PDF");
  var again = await downloadAs(page, "#qp-download-completed", "qp-e2e-dual-signed-again.pdf");
  assert.ok(fs.readFileSync(again.file).equals(dualBytes));
  assert.equal(callsTo("GET", "/pdf?stage=completed").length, 0, "the copy just signed is handed over without another request");

  // The dual-signed page: header and Section I exactly as the client left
  // them, Section II on its own lines.
  assertHeader(dual.file);
  assertSectionIIAdded(handoff.clientPdf, dual.file, "dual-signed");

  // The other QP page cannot overwrite it. It is told so and gets the saved copy.
  // #8: the 409 itself ends the signing. The page does not go back and ask,
  // so even a read that still said "awaiting" could not bring the form back.
  var readsBefore = callsTo("GET", "").length;
  var realRead = await answerInstead(rival, api.origin + sessionPath, 200, { ok: true, status: "awaiting_qp", agencyName: "Welliance Care", hasClientPdf: true, hasCompletedPdf: false });
  await rival.click("#qp-finish-session");
  await rival.locator("#qp-completed-panel").waitFor({ state: "visible" });
  await realRead();
  assert.equal(callsTo("GET", "").length, readsBefore, "nothing is read again after the 409");
  assert.equal(await visible(rival, "#qp-finish-session"), false);
  assert.match(await textOf(rival, "#qp-completed-panel"), /Already Completed/);
  // Said plainly, above the panel, and without guessing who finished first.
  assert.match(await textOf(rival, "#qp-session-banner"), /already completed, so the copy you just signed was not saved over it/);
  assert.equal(await textOf(rival, "#qp-completed-status"), "");
  assert.equal(await visible(rival, "#sign-form"), false);
  assert.equal(await visible(rival, "#btn-pdf"), false);
  assert.deepEqual(callsTo("POST", "/complete").map(function (c) { return c.status; }), [200, 409]);
  assert.ok((await api.completedPdf(token)).equals(dualBytes), "a second finish never replaces the first");
  // #8: a completed copy that cannot be fetched for a moment never reopens
  // the form. The download is simply tried again.
  var completedPdfUrl = api.origin + sessionPath + "/pdf?stage=completed";
  var misses = [
    [404, "The dual-signed PDF is not available yet.", /not available yet/],
    [503, "The PDF is not available right now. Try again in a moment.", /not available right now/],
    [0, "", /could not be reached/]
  ];
  for (var m = 0; m < misses.length; m++) {
    var realPdf = await answerInstead(rival, completedPdfUrl, misses[m][0], { ok: false, error: misses[m][1] });
    await rival.click("#qp-download-completed");
    await waitForText(rival, "#qp-completed-status", misses[m][2]);
    await realPdf();
    assert.equal(await visible(rival, "#qp-completed-panel"), true);
    assert.equal(await visible(rival, "#sign-form"), false);
    assert.equal(await visible(rival, "#qp-finish-session"), false);
    assert.equal(await rival.isEnabled("#qp-download-completed"), true, "the download can be tried again");
  }
  var fromRival = await downloadAs(rival, "#qp-download-completed", "qp-e2e-completed-from-rival.pdf");
  assert.ok(fs.readFileSync(fromRival.file).equals(dualBytes));

  // Reopening the link later shows the completed state, not the form.
  var reopened = await freshPage(browser);
  await reopened.goto(handoff.link, { waitUntil: "networkidle" });
  await reopened.locator("#qp-completed-panel").waitFor({ state: "visible" });
  assert.match(await textOf(reopened, "#qp-completed-panel"), /Already Completed/);
  assert.equal(await textOf(reopened, "#qp-download-completed"), "Download Completed Dual-Signed PDF");
  assert.equal(await visible(reopened, "#qp-session-banner"), true);
  assert.doesNotMatch(await textOf(reopened, "main"), /press Finish/i);
  assert.equal(await visible(reopened, "#start-screen"), false);
  assert.equal(await visible(reopened, "#qp-upload"), false);
  assert.equal(await visible(reopened, "#sign-form"), false);
  assert.equal(await visible(reopened, "#qp-finish-session"), false);
  assert.equal(await visible(reopened, "#qp-manual-upload"), false);
  await reopened.route(api.origin + "/**", function (route) { return route.abort(); });
  await reopened.click("#qp-download-completed");
  await waitForText(reopened, "#qp-completed-status", /could not be reached/);
  await reopened.unroute(api.origin + "/**");
  var before = callsTo("GET", "/pdf?stage=completed").length;
  var fetched = await downloadAs(reopened, "#qp-download-completed", "qp-e2e-completed-download.pdf");
  assert.ok(fs.readFileSync(fetched.file).equals(dualBytes), "the completed download is the dual-signed PDF");
  assert.equal(fetched.suggested, "PCP-Plan-Signatures-dual-signed-2026-12-22.pdf");
  assert.equal(callsTo("GET", "/pdf?stage=completed").length, before + 1);
  assert.equal(callsTo("GET", "/pdf?stage=completed").pop().status, 200);
  assert.deepEqual(callsTo("POST", "/complete").map(function (c) { return c.status; }), [200, 409]);

  await Promise.all([page, rival, reopened].map(function (p) { return p.context().close(); }));
  return dual.file;
}

/* Links that cannot open a session say why and leave the file route open. */
async function brokenLinks(browser, started, api, handoff) {
  var seen = api.calls.length;

  // Not a token at all: no request is made for it.
  var cut = await freshPage(browser);
  await cut.goto(started.origin + "/index.html#qp=short", { waitUntil: "networkidle" });
  await waitForText(cut, "#qp-session-banner", /not complete/);
  assert.equal(await visible(cut, "#start-screen"), false);
  assert.equal(await visible(cut, "#sign-form"), false);
  assert.equal(await visible(cut, "#qp-upload"), false);
  assert.equal(api.calls.length, seen);

  // The quiet fallback is the ordinary file route, with nothing left of the session.
  await cut.click("#qp-manual-upload");
  assert.equal(new URL(cut.url()).searchParams.has("qp"), false, "the broken key is gone from the address");
  assert.match(await textOf(cut, "#privacy-note"), /Nothing you enter is sent to a server unless you use Hand off to QP/);
  assert.equal(await visible(cut, "#qp-upload"), true);
  assert.equal(await visible(cut, "#qp-session-banner"), false);
  assert.equal(await visible(cut, "#back-start"), true);
  await cut.setInputFiles("#qp-file", handoff.clientPdf);
  await cut.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  assert.equal(await visible(cut, "#btn-pdf"), true);
  assert.equal(await visible(cut, "#qp-finish-session"), false);
  assert.equal(await visible(cut, "#provider-select"), true);
  await cut.click("#back-start");
  assert.equal(await visible(cut, "#start-screen"), true);
  assert.equal(await visible(cut, "#go-client"), true);
  assert.equal(api.calls.length, seen);

  // Well formed but unknown or expired.
  var gone = await freshPage(browser);
  await gone.goto(started.origin + "/index.html#qp=" + "A".repeat(32), { waitUntil: "networkidle" });
  await waitForText(gone, "#qp-session-banner", /not found or has expired/);
  assert.equal(await visible(gone, "#sign-form"), false);
  assert.equal(await visible(gone, "#qp-manual-upload"), true);
  assert.equal(api.calls[api.calls.length - 1].status, 404);

  // The signing service cannot be reached, then comes back.
  var down = await freshPage(browser);
  await down.route(api.origin + "/**", function (route) { return route.abort(); });
  await down.goto(handoff.link, { waitUntil: "networkidle" });
  await waitForText(down, "#qp-session-banner", /could not be reached/);
  assert.equal(await visible(down, "#start-screen"), false);
  assert.equal(await visible(down, "#sign-form"), false);
  assert.equal(await visible(down, "#qp-manual-upload"), true);
  assert.equal(await visible(down, "#qp-session-retry"), true);
  await down.unroute(api.origin + "/**");
  // A double tap on Try again must not land on the link under it and leave the session.
  await down.dblclick("#qp-session-retry");
  await down.locator("#qp-completed-panel").waitFor({ state: "visible" });
  assert.match(await textOf(down, "#qp-completed-panel"), /Already Completed/);

  // ?agency= fills the agency only when the session has none of its own.
  var hinted = await freshPage(browser);
  await hinted.goto((await spareSession(api, started, handoff, "B", "")) + "&agency=Example%20Care%20Agency", { waitUntil: "networkidle" });
  await waitForText(hinted, "#qp-session-banner", /Loaded client-signed PDF/);
  await hinted.waitForFunction(function () { return document.querySelectorAll("#qp-style-grid input").length === 7; });
  assert.equal(await hinted.inputValue("#qp-agency"), "Example Care Agency");
  assert.equal(await hinted.isEditable("#qp-agency"), true);

  // The link runs out while the QP is signing: the page says so and hands over the copy.
  await api.drop("B".repeat(32));
  await signSectionII(hinted, "Jordan Quinn", "formal", "2026-12-22");
  await hinted.click("#qp-finish-session");
  await waitForText(hinted, "#status", /not found or has expired/);
  assert.match(await textOf(hinted, "#status"), /is not saved to the signing link\. Use the buttons below/);
  var kept = await downloadAs(hinted, "#btn-pdf", "qp-e2e-expired-link-copy.pdf");
  assertSectionIIAdded(handoff.clientPdf, kept.file, "copy kept after the link ran out");

  // Leaving a loaded session for the file route lets go of the session's page:
  // the form goes away until a file is chosen, and the standalone page is back.
  var leaver = await freshPage(browser);
  await leaver.goto(await spareSession(api, started, handoff, "C", "Welliance Care"), { waitUntil: "networkidle" });
  await waitForText(leaver, "#qp-session-banner", /Loaded client-signed PDF/);
  await leaver.click("#qp-manual-upload");
  assert.equal(await visible(leaver, "#qp-session-banner"), false);
  assert.equal(await visible(leaver, "#sign-form"), false);
  assert.equal(await visible(leaver, "#qp-upload"), true);
  assert.equal(await visible(leaver, "#back-start"), true);
  await leaver.setInputFiles("#qp-file", handoff.clientPdf);
  await leaver.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  assert.equal(await visible(leaver, "#full-name"), true);
  assert.equal(await visible(leaver, "#provider-select"), true);
  assert.equal(await visible(leaver, "#btn-pdf"), true);
  assert.equal(await visible(leaver, "#qp-finish-session"), false);

  // Leaving while the session is still loading stays left: the late answer is dropped.
  var hasty = await freshPage(browser);
  var hastyPath = "/api/sessions/" + "D".repeat(32);
  var hastyUrl = await spareSession(api, started, handoff, "D", "Welliance Care");
  api.delayMs = 800;
  await hasty.goto(hastyUrl, { waitUntil: "domcontentloaded" });
  await waitForText(hasty, "#qp-session-banner", /Opening the client-signed page/);
  await hasty.click("#qp-manual-upload");
  await hasty.waitForTimeout(1500);
  api.delayMs = 0;
  assert.equal(api.calls.filter(function (c) { return c.path === hastyPath; }).length, 1);
  assert.equal(api.calls.filter(function (c) { return c.path.indexOf(hastyPath + "/pdf") === 0; }).length, 0, "nothing more is fetched for a session that was left");
  assert.equal(await visible(hasty, "#qp-upload"), true);
  assert.equal(await visible(hasty, "#qp-session-banner"), false);
  assert.equal(await visible(hasty, "#sign-form"), false);

  // A link whose stored file is not a Plan Signatures page never opens the form.
  var wrong = await freshPage(browser);
  var wrongUrl = await spareSession(api, started, handoff, "G", "Welliance Care");
  await swapStoredPage(api, "G".repeat(32), Buffer.from("%PDF-1.7\n% synthetic, not a page\n%%EOF\n"));
  await wrong.goto(wrongUrl, { waitUntil: "networkidle" });
  await waitForText(wrong, "#qp-session-banner", /not a Plan Signatures page|could not be opened/);
  assert.equal(await visible(wrong, "#sign-form"), false);
  assert.equal(await visible(wrong, "#qp-finish-session"), false);
  assert.equal(await visible(wrong, "#qp-manual-upload"), true);

  // #2: neither does a page that is turned or lying on its side. Section II
  // is placed for the upright page and no other.
  var turns = [
    ["R", function (pdfPage) { pdfPage.setRotation(PDFLib.degrees(90)); }],
    ["S", function (pdfPage) { pdfPage.setSize(770.57, 595.44); }]
  ];
  for (var t = 0; t < turns.length; t++) {
    var turnedDoc = await PDFLib.PDFDocument.load(fs.readFileSync(handoff.clientPdf));
    turns[t][1](turnedDoc.getPages()[0]);
    var turnedUrl = await spareSession(api, started, handoff, turns[t][0], "Welliance Care");
    await swapStoredPage(api, turns[t][0].repeat(32), Buffer.from(await turnedDoc.save()));
    var turned = await freshPage(browser);
    await turned.goto(turnedUrl, { waitUntil: "networkidle" });
    await waitForText(turned, "#qp-session-banner", /not a Plan Signatures page/);
    assert.equal(await visible(turned, "#sign-form"), false, "turned page " + turns[t][0]);
    assert.equal(await visible(turned, "#qp-finish-session"), false, "turned page " + turns[t][0]);
    assert.equal(await visible(turned, "#qp-review-client"), false, "turned page " + turns[t][0]);
    await turned.context().close();
  }

  await Promise.all([cut, gone, down, hinted, leaver, hasty, wrong].map(function (p) { return p.context().close(); }));
}

/* Another awaiting session on the local Worker. It holds the same
   client-signed page unless another one is given. The link is the key alone. */
async function spareSession(api, started, handoff, letter, agencyName, pdf) {
  var token = letter.repeat(32);
  await api.seed(token, {
    pdf: pdf || fs.readFileSync(handoff.clientPdf),
    agencyName: agencyName,
    filename: "PCP-Plan-Signatures-2026-12-22.pdf"
  });
  return started.origin + "/index.html#qp=" + token;
}

/* Puts other bytes behind a live link, past the service's own checks. */
async function swapStoredPage(api, token, bytes) {
  var state = await api.session(token);
  await api.kv.put(state.clientKey, bytes);
}

/* The page waits for its fonts before it builds a PDF. Nothing is uploaded
   unless the page is still the one that was checked when the button was pressed. */
async function whileFontsLoad(browser, started, api, handoff) {
  function posts(suffix) {
    return api.calls.filter(function (c) { return c.method === "POST" && c.path.slice(-suffix.length) === suffix; });
  }

  // A QP cannot leave the session while Finish is working, so a finish can
  // never land on another page's bytes or on a file that was meant to stay local.
  var qp = await freshPage(browser);
  var letFontIn = await holdFont(qp);
  await qp.goto(await spareSession(api, started, handoff, "E", "Welliance Care"), { waitUntil: "domcontentloaded" });
  await waitForText(qp, "#qp-session-banner", /Loaded client-signed PDF/);
  await pick(qp, ["#qp-method-adopted", "#consent"]);
  await qp.fill("#qp-name", "Jordan Quinn");
  await qp.fill("#qp-date", "2026-12-22");
  await qp.click("#qp-finish-session");
  await waitForText(qp, "#status", /Saving the dual-signed PDF/);
  assert.equal(await visible(qp, "#qp-manual-upload"), false, "no way out of the session while Finish is working");
  await qp.evaluate(function () { document.getElementById("qp-manual-upload").click(); });
  assert.equal(await visible(qp, "#qp-session-banner"), true);
  assert.equal(await visible(qp, "#qp-upload"), false);
  // #10: nothing on the form can be changed while the page is being saved.
  assert.equal(await formFrozen(qp), true);
  await qp.locator("#consent").scrollIntoViewIfNeeded();
  var consentBox = await qp.locator("#consent").boundingBox();
  await qp.mouse.click(consentBox.x + consentBox.width / 2, consentBox.y + consentBox.height / 2);
  assert.equal(await qp.isChecked("#consent"), true, "a tap on the frozen form changes nothing");
  // #4: a signing link signs its own page. A file pushed into the out-of-sight
  // file box is not taken, during a save or at any other time.
  await qp.setInputFiles("#qp-file", path.join(ROOT, "assets/plan-signatures-blank.pdf"));
  assert.equal(await qp.evaluate(function () { return document.getElementById("qp-file").files.length; }), 0);
  assert.match(await textOf(qp, "#status"), /Saving the dual-signed PDF/);
  var slowSave = qp.waitForEvent("download", { timeout: 30000 });
  letFontIn();
  var slowFile = path.join(ARTIFACTS, "qp-e2e-slow-font-dual.pdf");
  await (await slowSave).saveAs(slowFile);
  await qp.locator("#qp-completed-panel").waitFor({ state: "visible" });
  assert.ok((await api.completedPdf("E".repeat(32))).equals(fs.readFileSync(slowFile)));
  assertSectionIIAdded(handoff.clientPdf, slowFile, "finish while fonts load");

  // #10: any change in that wait stops the save: one that leaves the form
  // incomplete, one from a valid name to another valid name, and consent
  // taken back. The page that was checked is the only page that can be saved.
  var edits = [
    ["F", "#qp-name", ""],
    ["T", "#qp-name", "Morgan Lee"],
    ["U", "#consent", false]
  ];
  var undone = null;
  var edited = [];
  for (var e = 0; e < edits.length; e++) {
    var editToken = edits[e][0].repeat(32);
    undone = await freshPage(browser);
    edited.push(undone);
    var letFontIn2 = await holdFont(undone);
    await undone.goto(await spareSession(api, started, handoff, edits[e][0], "Welliance Care"), { waitUntil: "domcontentloaded" });
    await waitForText(undone, "#qp-session-banner", /Loaded client-signed PDF/);
    await pick(undone, ["#qp-method-adopted", "#consent"]);
    await undone.fill("#qp-name", "Jordan Quinn");
    await undone.fill("#qp-date", "2026-12-22");
    var completions = posts("/complete").length;
    await undone.click("#qp-finish-session");
    await waitForText(undone, "#status", /Saving the dual-signed PDF/);
    assert.equal(await formFrozen(undone), true);
    await forceInput(undone, edits[e][1], edits[e][2]);
    letFontIn2();
    await waitForText(undone, "#status", /form changed before/);
    assert.equal(posts("/complete").length, completions, "nothing is saved after a change to " + edits[e][1]);
    assert.equal((await api.session(editToken)).status, "awaiting_qp");
    assert.equal(await visible(undone, "#sign-form"), true);
    assert.equal(await formFrozen(undone), false);
    assert.equal(await undone.isEnabled("#qp-finish-session"), true);
    assert.equal(await visible(undone, "#qp-manual-upload"), true);
  }
  // Pressed again with the new name on the form, that page is what is saved.
  var renamed = edited[1];
  await renamed.click("#qp-finish-session");
  await renamed.locator("#qp-completed-panel").waitFor({ state: "visible" });
  assert.equal((await api.session("T".repeat(32))).status, "completed");

  // The same on the client's page: no link is made from a page that stopped being valid.
  var client = await freshPage(browser);
  var letFontIn3 = await holdFont(client);
  await client.goto(started.origin + "/index.html", { waitUntil: "domcontentloaded" });
  await client.click("#go-client");
  await client.fill("#sign-name", "Alex Sample");
  await pick(client, ["#chk-agree", "#chk-providers", "#lrp-yes", "#consent"]);
  await drawOn(client, "#signature-pad");
  var uploads = posts("/api/sessions").length;
  await client.click("#create-qp-link");
  await waitForText(client, "#qp-handoff-status", /Creating the QP signing link/);
  assert.equal(await formFrozen(client), true);
  await forceInput(client, "#consent", false);
  letFontIn3();
  await waitForText(client, "#qp-handoff-status", /form changed before/);
  assert.equal(posts("/api/sessions").length, uploads);
  assert.equal(await visible(client, "#qp-handoff-result"), false);
  assert.equal(await client.isEnabled("#create-qp-link"), true);

  // Checked again, the same page makes its link from the drawn signature.
  await client.check("#consent");
  await client.click("#create-qp-link");
  await client.locator("#qp-handoff-result").waitFor({ state: "visible" });
  var drawn = posts("/api/sessions").pop();
  assert.equal(drawn.status, 201);
  var drawnPdf = path.join(ARTIFACTS, "qp-e2e-drawn-client.pdf");
  fs.writeFileSync(drawnPdf, await api.clientPdf(drawn.answer.token));
  assert.ok(addedInk(renderPage(drawnPdf, 150), SECTION_I_SIG_BOX) > 100, "the drawn signature is on the uploaded page");

  await Promise.all([qp, client].concat(edited).map(function (p) { return p.context().close(); }));
}

/* A second synthetic client, for the tests that need two different pages. */
async function otherClientPdf(browser, started, name) {
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await page.click("#go-client");
  await page.fill("#sign-name", "Blake Example");
  await page.fill("#full-name", "Blake Example");
  await page.fill("#record-number", "REC2002");
  await page.selectOption("#provider-select", "Welliance Care");
  await page.fill("#sign-date", "2026-12-22");
  await signClient(page);
  var out = await downloadAs(page, "#client-download", name);
  await page.context().close();
  return out.file;
}

async function openSession(browser, url) {
  var page = await freshPage(browser);
  await page.goto(url, { waitUntil: "networkidle" });
  await waitForText(page, "#qp-session-banner", /Loaded client-signed PDF/);
  await page.waitForFunction(function () { return document.querySelectorAll("#qp-style-grid input").length === 7; });
  return page;
}

/* The first thing a click on a link opens: a new tab, or a download. */
function popupOrDownload(page) {
  var popup = page.waitForEvent("popup", { timeout: 15000 }).then(function (opened) { return { popup: opened }; });
  var download = page.waitForEvent("download", { timeout: 15000 }).then(function (file) { return { download: file }; });
  popup.catch(function () {});
  download.catch(function () {});
  return Promise.race([popup, download]);
}

/* #3: before agreeing to anything, the QP can open the exact page behind the
   link. Two links for the same agency look alike until that page is opened. */
async function reviewBeforeSigning(browser, started, api, handoff, otherPdf) {
  var sources = [handoff.clientPdf, otherPdf];
  assert.ok(!fs.readFileSync(sources[0]).equals(fs.readFileSync(sources[1])), "two different clients");
  var letters = ["H", "J"];
  for (var i = 0; i < 2; i++) {
    var token = letters[i].repeat(32);
    var page = await openSession(browser, await spareSession(api, started, handoff, letters[i], "Welliance Care", fs.readFileSync(sources[i])));
    // Same agency, same banner: nothing but the page itself tells the two apart.
    assert.equal(await page.inputValue("#qp-agency"), "Welliance Care");
    assert.match(await textOf(page, "#qp-session-text"), /^Loaded client-signed PDF — ready for Section II \(Person Responsible for the PCP\)$/);
    assert.equal(await visible(page, "#qp-review-client"), true);
    assert.equal(await textOf(page, "#qp-review-client"), "Review client-signed PDF");
    assert.equal(await visible(page, "#qp-review-note a"), true);
    // It is offered before the consent box, and that box starts unticked.
    assert.ok(await page.evaluate(function () {
      var review = document.getElementById("qp-review-client").getBoundingClientRect();
      var again = document.querySelector("#qp-review-note a").getBoundingClientRect();
      var box = document.getElementById("consent").getBoundingClientRect();
      return review.bottom <= box.top && again.top <= box.top && !document.getElementById("consent").checked;
    }), "the review comes before the consent");
    // What it opens is, byte for byte, the page this session signs on.
    var reviewed = Buffer.from(await page.evaluate(async function () {
      var links = document.querySelectorAll(".qp-review-link");
      if (links.length !== 2 || links[0].href !== links[1].href || links[0].href.indexOf("blob:") !== 0) throw new Error("review links");
      var res = await fetch(links[0].href);
      if (res.headers.get("Content-Type") !== "application/pdf") throw new Error("the review is not a PDF");
      return Array.from(new Uint8Array(await res.arrayBuffer()));
    }));
    assert.ok(reviewed.equals(fs.readFileSync(sources[i])), "the reviewed file is the client-signed page behind link " + letters[i]);
    assert.ok(reviewed.equals(await api.clientPdf(token)), "and it is what the signing service holds");
    if (i === 0) {
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await fitsScreen(page), true, "the review link fits a phone-width screen");
      await page.screenshot({ path: path.join(ARTIFACTS, "qp-e2e-session-review-phone.png"), fullPage: true });
      await page.setViewportSize(VIEW);
    }
    // Looking is read-only: a new tab or a download, no request, nothing signed.
    var requests = api.calls.length;
    var opening = popupOrDownload(page);
    await page.click("#qp-review-client");
    var opened = await opening;
    if (opened.popup) await opened.popup.close();
    assert.equal(api.calls.length, requests, "reviewing asks the signing service for nothing");
    assert.equal((await api.session(token)).status, "awaiting_qp");
    assert.equal(await visible(page, "#sign-form"), true);
    // Finish then signs that same page, and no other.
    await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
    var dual = await downloadAs(page, "#qp-finish-session", "qp-e2e-reviewed-" + letters[i] + ".pdf");
    await page.locator("#qp-completed-panel").waitFor({ state: "visible" });
    assertSectionIIAdded(sources[i], dual.file, "reviewed link " + letters[i]);
    assert.equal(await visible(page, "#qp-review-client"), false, "nothing left to review once the link is completed");
    await page.context().close();
  }
}

/* #4: a signature and a consent belong to one document. Leaving a signing
   link for a file, or one file for another, starts Section II over. */
async function switchingDocuments(browser, started, api, handoff, otherPdf) {
  var ways = [["K", "adopt"], ["L", "draw"]];
  for (var i = 0; i < ways.length; i++) {
    var how = ways[i][1];
    var page = await openSession(browser, await spareSession(api, started, handoff, ways[i][0], "Welliance Care"));
    if (how === "adopt") {
      await signSectionII(page, "Jordan Quinn", "formal", "2026-12-20");
    } else {
      await drawOn(page, "#qp-signature-pad");
      await pick(page, ["#consent"]);
      await page.fill("#qp-date", "2026-12-20");
      assert.ok(await padInk(page, "#qp-signature-pad") > 200);
    }
    await pick(page, ["#qp-time-on"]);
    // Section II for link A is complete. Now the QP takes the file route.
    await page.click("#qp-manual-upload");
    var address = new URL(page.url());
    assert.equal(address.searchParams.has("qp"), false, "the link's key is gone from the address");
    assert.equal(await visible(page, "#qp-upload"), true);
    assert.equal(await visible(page, "#sign-form"), false);
    await page.setInputFiles("#qp-file", otherPdf);
    await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
    // Nothing signed, agreed or typed for link A came along.
    assert.equal(await page.isChecked("#consent"), false, how + ": fresh consent");
    assert.equal(await page.inputValue("#qp-name"), "", how);
    assert.equal(await page.inputValue("#qp-agency"), "", how + ": the link's agency");
    assert.equal(await page.isChecked("#qp-method-drawn"), true, how);
    assert.equal(await page.isChecked("#qp-time-on"), false, how);
    assert.notEqual(await page.inputValue("#qp-date"), "2026-12-20", how);
    assert.equal(await padInk(page, "#qp-signature-pad"), 0, how + ": the pad is empty");
    // So the second document cannot be finished on the first one's signature.
    await page.fill("#qp-agency", "Welliance Care");
    await page.click("#btn-pdf");
    await waitForText(page, "#status", /Draw your signature, or switch to Type and adopt/);
    assert.match(await textOf(page, "#status"), /Check the box to agree/);
    // Signed and agreed again, the file route works as it always did.
    if (how === "adopt") {
      await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
    } else {
      await drawOn(page, "#qp-signature-pad");
      await pick(page, ["#consent"]);
      await page.fill("#qp-date", "2026-12-22");
    }
    var out = await downloadAs(page, "#btn-pdf", "qp-e2e-switched-" + how + ".pdf");
    assertSectionIIAdded(otherPdf, out.file, "a file opened after leaving a link (" + how + ")");

    // One file to another: the same. The agency the QP typed is theirs and stays.
    await page.fill("#full-name", "Blake Example");
    await page.setInputFiles("#qp-file", handoff.clientPdf);
    await waitForText(page, "#status", /Client PDF opened/);
    assert.equal(await page.isChecked("#consent"), false, how + ": fresh consent for the next file");
    assert.equal(await page.inputValue("#qp-name"), "", how);
    assert.equal(await page.inputValue("#full-name"), "", how + ": the last file's header lines");
    assert.equal(await padInk(page, "#qp-signature-pad"), 0, how);
    assert.equal(await page.inputValue("#qp-agency"), "Welliance Care", how);
    await page.click("#btn-pdf");
    await waitForText(page, "#status", /Check the box to agree/);

    // A refresh opens the plain page. The session does not come back.
    var reads = api.calls.length;
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await visible(page, "#start-screen"), true);
    assert.equal(await visible(page, "#qp-session-banner"), false);
    assert.equal(api.calls.length, reads);
    assert.equal((await api.session(ways[i][0].repeat(32))).status, "awaiting_qp");
    await page.context().close();
  }

  // Consent does not follow the person from the client's part to the QP's either.
  var both = await freshPage(browser);
  await both.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await typeClient(both);
  await signClient(both);
  assert.equal(await both.isChecked("#consent"), true);
  await both.click("#back-start");
  await both.click("#go-qp");
  await both.setInputFiles("#qp-file", otherPdf);
  await both.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  assert.equal(await both.isChecked("#consent"), false);
  await both.context().close();
}

/* #5: a signature drawn on a wide pad still shows, and still prints, after
   the pad gets narrower than where the ink was. */
async function resizedDrawing(browser, started, api, handoff) {
  var page = await openSession(browser, await spareSession(api, started, handoff, "M", "Welliance Care"));
  await page.locator("#qp-signature-pad").scrollIntoViewIfNeeded();
  var wide = await page.locator("#qp-signature-pad").boundingBox();
  assert.ok(wide.width > 500, "the pad is wide on a wide screen: " + wide.width);
  // Draw on the right-hand third only.
  var mid = wide.y + wide.height / 2;
  var from = wide.x + wide.width * 0.68;
  await page.mouse.move(from, mid);
  await page.mouse.down();
  for (var i = 1; i <= 10; i++) await page.mouse.move(from + i * wide.width * 0.028, mid + (i % 2 ? -24 : 24));
  await page.mouse.up();
  assert.ok(await padInk(page, "#qp-signature-pad") > 200);
  // The phone is turned upright.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(function () { return document.getElementById("qp-signature-pad").clientWidth < 360; });
  var narrow = await page.locator("#qp-signature-pad").boundingBox();
  assert.ok(narrow.width < from - wide.x, "every stroke was drawn beyond the narrow pad's edge");
  assert.ok(await padInk(page, "#qp-signature-pad") > 100, "the drawing is still on the narrow pad");
  await pick(page, ["#consent"]);
  await page.fill("#qp-date", "2026-12-22");
  var dual = await downloadAs(page, "#qp-finish-session", "qp-e2e-resized-draw-dual.pdf");
  await page.locator("#qp-completed-panel").waitFor({ state: "visible" });
  assert.ok(inkIn(renderPage(dual.file, 150), SECTION_II_BOXES.sig) > 150, "the drawn QP signature is on the completed page");
  assertSectionIIAdded(handoff.clientPdf, dual.file, "drawn wide, finished narrow");
  assert.ok((await api.completedPdf("M".repeat(32))).equals(fs.readFileSync(dual.file)));
  await page.context().close();

  // The client's pad is the same pad: narrow to wide and back keeps the drawing.
  var client = await freshPage(browser);
  await client.setViewportSize({ width: 390, height: 844 });
  await client.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await client.click("#go-client");
  await client.fill("#sign-name", "Alex Sample");
  await pick(client, ["#chk-agree", "#chk-providers", "#lrp-yes", "#consent"]);
  await drawOn(client, "#signature-pad");
  var drawn = await padInk(client, "#signature-pad");
  assert.ok(drawn > 200);
  await client.setViewportSize(VIEW);
  await client.setViewportSize({ width: 390, height: 844 });
  await client.waitForFunction(function () { return document.getElementById("signature-pad").clientWidth < 360; });
  assert.ok(Math.abs(await padInk(client, "#signature-pad") - drawn) < drawn * 0.1, "the drawing comes back as it was");
  var signed = await downloadAs(client, "#client-download", "qp-e2e-resized-client.pdf");
  assert.ok(addedInk(renderPage(signed.file, 150), SECTION_I_SIG_BOX) > 100, "the drawn client signature prints");
  await client.context().close();
}

/* Where the dark pixels inside a box sit, in points from the top-left of the page. */
function inkExtent(img, box) {
  var s = img.dpi / 72;
  var top = Infinity, bottom = -Infinity, left = Infinity, right = -Infinity;
  for (var y = Math.round(box.top * s); y < Math.round(box.bottom * s); y++) {
    for (var x = Math.round(box.left * s); x < Math.round(box.right * s); x++) {
      var i = (y * img.width + x) * 3;
      if (img.data[i] + img.data[i + 1] + img.data[i + 2] < 384) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  return { top: top / s, bottom: (bottom + 1) / s, left: left / s, right: (right + 1) / s, height: (bottom + 1 - top) / s, width: (right + 1 - left) / s };
}

/* #15: an agency name too long to read on its line is turned away before
   Finish. A long name that still fits is printed at a size that can be read. */
async function longAgencyName(browser, started, api, handoff) {
  var token = "P".repeat(32);
  var page = await openSession(browser, await spareSession(api, started, handoff, "P", "Welliance Care"));
  await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
  var tooLong = "Carolina Regional Behavioral Health, Developmental Disabilities and Substance Use Recovery Services";
  assert.ok(tooLong.length > 90 && tooLong.length <= 120, "fits the box, not the line: " + tooLong.length);
  await page.fill("#qp-agency", tooLong);
  assert.equal(await page.inputValue("#qp-agency"), tooLong);
  await page.click("#qp-finish-session");
  await waitForText(page, "#status", /agency name is too long to print at a readable size/);
  assert.equal(api.calls.filter(function (c) { return c.path === "/api/sessions/" + token + "/complete"; }).length, 0);
  assert.equal((await api.session(token)).status, "awaiting_qp");
  assert.equal(await visible(page, "#sign-form"), true);

  var long = "Carolina Behavioral Health and Recovery Partners";
  await page.fill("#qp-agency", long);
  var dual = await downloadAs(page, "#qp-finish-session", "qp-e2e-long-agency-dual.pdf");
  await page.locator("#qp-completed-panel").waitFor({ state: "visible" });
  assert.equal((await api.session(token)).agencyName, long);
  // At page size: the name fills most of its line and its letters are a readable height.
  var ink = inkExtent(renderPage(dual.file, 300), SECTION_II_BOXES.agency);
  assert.ok(ink.width > 100, "the long name uses its line: " + ink.width);
  assert.ok(ink.height >= 4.5, "the long name prints at a readable height: " + ink.height.toFixed(2) + " pt");
  var usual = inkExtent(renderPage(handoff.dualPdf, 300), SECTION_II_BOXES.agency);
  assert.ok(ink.height >= usual.height * 0.8, "about as tall as a short name: " + ink.height.toFixed(2) + " vs " + usual.height.toFixed(2));
  await page.context().close();
}

/* #11: Clear is a change like any other. The link made before it is marked,
   the copy made before it can no longer be shared, and while a new link is
   being made the earlier one cannot be copied or texted. */
async function clearedSignature(browser, started, api) {
  var context = await browser.newContext({ viewport: VIEW, acceptDownloads: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: started.origin });
  var page = await context.newPage();
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await page.click("#go-client");
  await page.fill("#sign-name", "Alex Sample");
  await pick(page, ["#chk-agree", "#chk-providers", "#lrp-yes", "#consent"]);
  await drawOn(page, "#signature-pad");
  await page.waitForFunction(function () { return !document.getElementById("back-text").disabled; });
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  var link = await textOf(page, "#qp-handoff-link");
  assert.equal(await visible(page, "#qp-handoff-stale"), false);

  await page.click("#clear-pad");
  await page.locator("#qp-handoff-stale").waitFor({ state: "visible" });
  assert.match(await textOf(page, "#qp-handoff-stale"), /form changed after this link was created/);
  assert.equal(await page.isDisabled("#back-text"), true, "the signed copy made before Clear can no longer be shared");
  assert.equal(await page.isDisabled("#back-mail"), true);
  await page.locator("#qp-handoff").screenshot({ path: path.join(ARTIFACTS, "qp-e2e-handoff-stale.png") });
  // Copying still works, says which link it is, and leaves the warning where it is.
  await page.click("#copy-qp-link");
  await waitForText(page, "#qp-handoff-status", /Earlier QP link copied\. It opens the page as it was before the change\./);
  assert.equal(await visible(page, "#qp-handoff-stale"), true);
  assert.equal(await page.evaluate(function () { return navigator.clipboard.readText(); }), link);
  // A page with no signature makes no link.
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /Finish Section I first/);
  assert.match(await textOf(page, "#status"), /Draw your signature/);

  // Signed again, a new link replaces the marked one.
  await drawOn(page, "#signature-pad");
  await page.waitForFunction(function () { return !document.getElementById("back-text").disabled; });
  await page.click("#create-qp-link");
  await page.waitForFunction(function (earlier) {
    var shown = document.getElementById("qp-handoff-link").textContent;
    return !!shown && shown !== earlier;
  }, link);
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  assert.equal(await visible(page, "#qp-handoff-stale"), false);
  await page.click("#copy-qp-link");
  await waitForText(page, "#qp-handoff-status", /^QP link copied\.$/);

  // The legally responsible person's pad goes the same way.
  await pick(page, ["#lrp-no"]);
  await page.fill("#lrp-name", "Casey Example");
  await page.fill("#lrp-relationship", "Parent");
  await drawOn(page, "#lrp-signature-pad");
  await page.waitForFunction(function () { return !document.getElementById("back-text").disabled; });
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  assert.equal(await visible(page, "#qp-handoff-stale"), false);
  await page.click("#clear-lrp-pad");
  await page.locator("#qp-handoff-stale").waitFor({ state: "visible" });
  assert.equal(await page.isDisabled("#back-text"), true);
  await context.close();
}

/* #1: two QPs press Finish on the same link at the same moment. One copy is
   kept, one QP is told theirs was not, and both get the kept copy. */
async function racingFinish(browser, started, api, handoff) {
  var token = "Q".repeat(32);
  var url = await spareSession(api, started, handoff, "Q", "Welliance Care");
  var a = await openSession(browser, url);
  var b = await openSession(browser, url);
  await signSectionII(a, "Jordan Quinn", "formal", "2026-12-22");
  await a.fill("#qp-agency", "Welliance Care North");
  await signSectionII(b, "Riley Stone", "quick", "2026-12-22");
  await b.fill("#qp-agency", "Welliance Care South");
  // Both uploads are let into the signing service in the same tick.
  api.gate = { method: "POST", path: /\/complete$/, count: 2 };
  await Promise.all([a.click("#qp-finish-session"), b.click("#qp-finish-session")]);
  await Promise.all([a, b].map(function (p) { return p.locator("#qp-completed-panel").waitFor({ state: "visible" }); }));
  api.gate = null;
  var sent = api.calls.filter(function (c) { return c.method === "POST" && c.path === "/api/sessions/" + token + "/complete"; });
  assert.deepEqual(sent.map(function (c) { return c.status; }).sort(), [200, 409], "one copy is kept, one is turned away");
  var winner = sent.filter(function (c) { return c.status === 200; })[0];
  var kept = await api.completedPdf(token);
  assert.ok(kept.equals(Buffer.from(winner.json.pdfBase64, "base64")), "the kept copy is the one that was answered 200");
  var state = await api.session(token);
  assert.equal(state.status, "completed");
  assert.equal(state.agencyName, winner.json.agencyName, "its details are the winner's too");
  var titles = [await textOf(a, "#qp-completed-title"), await textOf(b, "#qp-completed-title")].sort();
  assert.deepEqual(titles, ["Already Completed", "Section II Signed and Saved"]);
  var pages = [a, b];
  for (var i = 0; i < pages.length; i++) {
    var lost = (await textOf(pages[i], "#qp-completed-title")) === "Already Completed";
    assert.equal(/was not saved over it/.test(await textOf(pages[i], "#qp-session-banner")), lost);
    assert.equal(await visible(pages[i], "#sign-form"), false);
    var got = await downloadAs(pages[i], "#qp-download-completed", "qp-e2e-race-" + i + ".pdf");
    assert.ok(fs.readFileSync(got.file).equals(kept), "both QPs are handed the copy that was kept");
  }
  await Promise.all(pages.map(function (p) { return p.context().close(); }));
}

/* Server texting with a stand-in provider. It is off unless the service is
   told to turn it on, and a lost answer never costs a second text. */
async function serverTexting(browser, started, api) {
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await typeClient(page);
  await signClient(page);
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  var link = await textOf(page, "#qp-handoff-link");
  var token = tokenIn(link);
  var invite = "A PCP signature page is ready for your Section II signature: " + link;
  await page.fill("#qp-handoff-phone", "(555) 555-0100");
  function texts() {
    return api.calls.filter(function (c) { return c.method === "POST" && c.path === "/api/sessions/" + token + "/sms"; });
  }
  var sentTexts = [];
  var realFetch = globalThis.fetch;
  globalThis.fetch = function (target, init) {
    sentTexts.push({ url: String(target), body: JSON.parse(init.body) });
    return Promise.resolve(new Response("{}", { status: 202 }));
  };
  try {
    // #6: provider keys alone do not turn texting on.
    api.env.QUO_API_KEY = "test-quo-key";
    api.env.QUO_FROM_NUMBER = "+15555550123";
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /SMS provider is not configured on this server/);
    assert.equal(texts().pop().status, 501);
    assert.deepEqual(sentTexts, []);

    // Turned on, the button sends one generic text: the Worker's words and the
    // Worker's link, nothing from the form. The page says the text was handed
    // to the provider, which is all it knows.
    api.env.SMS_ENABLED = "true";
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /Text submitted to the texting provider/);
    assert.deepEqual(sentTexts, [{ url: QUO_MESSAGES_URL, body: { content: invite, from: "+15555550123", to: [QP_PHONE] } }]);
    assertNoClientDetails(JSON.stringify(sentTexts), "server text");
    // #16: the copied link, the phone's own text and the server's text all
    // carry one and the same address.
    assert.ok(sentTexts[0].body.content.endsWith(": " + link));
    assert.ok(decodeURIComponent(await page.getAttribute("#text-qp-link", "href")).endsWith(": " + link));

    // #9: the provider takes the text, but the answer to the page is lost.
    api.dropAnswer = function (call) { return call.method === "POST" && /\/sms$/.test(call.path); };
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /not confirmed whether the text was sent/);
    api.dropAnswer = null;
    assert.equal(sentTexts.length, 2);
    // Asking again repeats the same request, and no second text goes out.
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /already handed to the texting provider, so it was not sent a second time/);
    assert.equal(sentTexts.length, 2, "the lost answer did not cost a second text");
    var pair = texts().slice(-2);
    assert.equal(pair[0].json.operationId, pair[1].json.operationId);
    assert.equal(pair[1].status, 200);
    assert.equal(pair[1].answer.repeated, true);
    // After a clear answer, the next press is a new text.
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /Text submitted to the texting provider/);
    assert.equal(sentTexts.length, 3);
    assert.notEqual(texts().pop().json.operationId, pair[1].json.operationId);
  } finally {
    globalThis.fetch = realFetch;
    api.dropAnswer = null;
    delete api.env.QUO_API_KEY;
    delete api.env.QUO_FROM_NUMBER;
    delete api.env.SMS_ENABLED;
  }
  await page.context().close();
}

/* #9: an answer lost after the signing service acted is "not confirmed",
   never "it failed", and asking again does not do the thing twice. */
async function lostAnswers(browser, started, api, handoff) {
  function posts(route) {
    return api.calls.filter(function (c) { return c.method === "POST" && c.path === route; });
  }
  function isPost(route) {
    return function (call) { return call.method === "POST" && call.path === route; };
  }

  // Create: the upload is stored, the answer is lost. (A browser may quietly
  // send a request again when its connection drops, so these checks go by
  // the request's name and not by how many times it was seen.)
  var client = await freshPage(browser);
  await client.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await typeClient(client);
  await signClient(client);
  var before = posts("/api/sessions").length;
  function uploads() { return posts("/api/sessions").slice(before); }
  api.dropAnswer = isPost("/api/sessions");
  await client.click("#create-qp-link");
  await waitForText(client, "#qp-handoff-status", /not confirmed whether a link was created/);
  assert.match(await textOf(client, "#qp-handoff-status"), /could not be reached/);
  assert.equal(await visible(client, "#qp-handoff-result"), false);
  api.dropAnswer = null;
  var first = uploads()[0];
  assert.equal(first.status, 201, "the service did store the upload");
  var lostSoFar = uploads().length;
  // Pressing again asks about the same upload and gets the link that was made.
  // M3: the name stands for one page, so the very same bytes go again, even
  // though a PDF built a moment later would carry a later time stamp.
  await client.waitForTimeout(1100);
  await client.click("#create-qp-link");
  await waitForText(client, "#qp-handoff-status", /QP signing link created/);
  assert.equal(uploads().length, lostSoFar + 1);
  uploads().forEach(function (call) {
    assert.equal(call.json.operationId, first.json.operationId);
    assert.equal(call.json.pdfBase64 === first.json.pdfBase64, true, "the very same page went again under that name");
    assert.equal(call.json.agencyName, first.json.agencyName);
    assert.equal(call.json.filename, first.json.filename);
    assert.equal(call.status, 201);
    assert.equal(call.answer.token, first.answer.token, "no second copy was stored");
  });
  assert.equal(tokenIn(await textOf(client, "#qp-handoff-link")), first.answer.token);
  // An answer that cannot be read is the same: not confirmed, and safe to ask again.
  await client.fill("#record-number", "REC1009");
  api.garbleAnswer = isPost("/api/sessions");
  await client.click("#create-qp-link");
  await waitForText(client, "#qp-handoff-status", /did not give a clear answer\. It is not confirmed whether a link was created/);
  api.garbleAnswer = null;
  await client.click("#create-qp-link");
  await waitForText(client, "#qp-handoff-status", /QP signing link created/);
  var changed = uploads().filter(function (call) { return call.json.operationId !== first.json.operationId; });
  assert.equal(changed.length, 2, "a changed page goes up under a new name, once per press");
  assert.equal(changed[0].json.operationId, changed[1].json.operationId);
  assert.equal(changed[0].answer.token, changed[1].answer.token);
  assert.notEqual(changed[0].answer.token, first.answer.token);
  assert.equal(tokenIn(await textOf(client, "#qp-handoff-link")), changed[0].answer.token);
  // M3: the service refuses a name that was already used for a different
  // page. That is a plain no, so the next press goes up under a new name.
  var names = [];
  client.on("request", function (request) {
    if (request.method() === "POST" && request.url() === api.origin + "/api/sessions") names.push(JSON.parse(request.postData()).operationId);
  });
  await client.fill("#record-number", "REC1010");
  var realCreate = await answerInstead(client, api.origin + "/api/sessions", 409,
    { ok: false, code: "operation_conflict", error: "This request was already used for a different page, so no link was made." });
  await client.click("#create-qp-link");
  await waitForText(client, "#qp-handoff-status", /already used for a different page, so no link was made\./);
  assert.doesNotMatch(await textOf(client, "#qp-handoff-status"), /not confirmed/);
  await realCreate();
  await client.click("#create-qp-link");
  await waitForText(client, "#qp-handoff-status", /QP signing link created/);
  assert.equal(names.length, 2);
  assert.notEqual(names[0], names[1], "a refused name is not used again");
  await client.context().close();

  // Finish: the copy is saved, but every answer is lost or unreadable until
  // the page asks the signing service what happened. It then ends on "saved",
  // with the one copy it sent.
  var kinds = [["V", "dropAnswer"], ["X", "garbleAnswer"]];
  for (var k = 0; k < kinds.length; k++) {
    var token = kinds[k][0].repeat(32);
    var route = "/api/sessions/" + token + "/complete";
    var qp = await openSession(browser, await spareSession(api, started, handoff, kinds[k][0], "Welliance Care"));
    await signSectionII(qp, "Jordan Quinn", "formal", "2026-12-22");
    var asked = function () {
      var firstSave = api.calls.findIndex(isPost(route));
      return firstSave !== -1 && api.calls.slice(firstSave).some(function (c) { return c.method === "GET" && c.path === "/api/sessions/" + token; });
    };
    api[kinds[k][1]] = function (call) { return isPost(route)(call) && !asked(); };
    var saved = await downloadAs(qp, "#qp-finish-session", "qp-e2e-lost-answer-" + kinds[k][0] + ".pdf");
    await qp.locator("#qp-completed-panel").waitFor({ state: "visible" });
    api[kinds[k][1]] = null;
    assert.equal(await textOf(qp, "#qp-completed-title"), "Section II Signed and Saved", kinds[k][1]);
    assert.equal(asked(), true, kinds[k][1] + ": the page asked the signing service what happened");
    var sent = posts(route);
    assert.ok(sent.length >= 2, kinds[k][1]);
    sent.forEach(function (call) {
      assert.equal(call.status, 200, kinds[k][1]);
      assert.equal(call.json.operationId, sent[0].json.operationId);
      assert.equal(call.json.pdfBase64, sent[0].json.pdfBase64, "the very same copy went again");
    });
    assert.ok((await api.completedPdf(token)).equals(fs.readFileSync(saved.file)), "one copy is kept, and it is the one that downloaded");
    await qp.context().close();
  }

  // Finish: the copy never arrives. The service says so, and the page says so plainly.
  var lostToken = "W".repeat(32);
  var lostRoute = api.origin + "/api/sessions/" + lostToken + "/complete";
  var unsent = await openSession(browser, await spareSession(api, started, handoff, "W", "Welliance Care"));
  await signSectionII(unsent, "Jordan Quinn", "formal", "2026-12-22");
  var realSave = await answerInstead(unsent, lostRoute, 0);
  await unsent.click("#qp-finish-session");
  // M6: one look that finds no saved page does not prove the copy never
  // arrived. It may still be on its way, so the page does not say it failed.
  await waitForText(unsent, "#status", /has not recorded the dual-signed page, so it is not confirmed whether it was saved to the signing link\. Press Finish to try again/);
  assert.doesNotMatch(await textOf(unsent, "#status"), /did not reach/);
  await realSave();
  assert.equal(await visible(unsent, "#sign-form"), true);
  assert.equal(await visible(unsent, "#btn-pdf"), true, "the copy can still be downloaded by hand");
  await downloadAs(unsent, "#qp-finish-session", "qp-e2e-lost-then-saved.pdf");
  await unsent.locator("#qp-completed-panel").waitFor({ state: "visible" });
  assert.deepEqual(posts("/api/sessions/" + lostToken + "/complete").map(function (c) { return c.status; }), [200]);
  await unsent.context().close();

  // A plain no is not "not confirmed". It is said once, in the service's own
  // words, and the copy stays on this device: a link in its last minute (#7),
  // and a page that is not this link's client page (#2).
  var refusedToken = "Y".repeat(32);
  var refusedRoute = api.origin + "/api/sessions/" + refusedToken + "/complete";
  var refused = await openSession(browser, await spareSession(api, started, handoff, "Y", "Welliance Care"));
  await signSectionII(refused, "Jordan Quinn", "formal", "2026-12-22");
  var refusals = [
    [410, { ok: false, status: "expiring", error: "This signing link expires in less than a minute, so the dual-signed page was not saved to it. Keep the copy on this device." },
      /expires in less than a minute, so the dual-signed page was not saved to it\. Keep the copy on this device\. Use the buttons below/],
    [422, { ok: false, error: "This dual-signed PDF does not contain the client-signed page behind this link, so it was not saved." },
      /does not contain the client-signed page behind this link, so it was not saved\. Use the buttons below/]
  ];
  for (var r = 0; r < refusals.length; r++) {
    var realFinish = await answerInstead(refused, refusedRoute, refusals[r][0], refusals[r][1]);
    await refused.click("#qp-finish-session");
    await waitForText(refused, "#status", refusals[r][2]);
    await realFinish();
    assert.doesNotMatch(await textOf(refused, "#status"), /not confirmed|Press Finish to try again/, "a refusal is definite: " + refusals[r][0]);
    assert.equal(await visible(refused, "#sign-form"), true);
    assert.equal(await visible(refused, "#btn-pdf"), true, "the copy can still be downloaded by hand");
    assert.equal(await visible(refused, "#qp-completed-panel"), false);
  }
  assert.equal(posts("/api/sessions/" + refusedToken + "/complete").length, 0);
  assert.equal((await api.session(refusedToken)).status, "awaiting_qp");
  await refused.context().close();

  // M6: the save landed, the signing service says the link is completed, and
  // the check of whose copy it kept gets no answer either. A completed link is
  // never left open for signing: the form goes, and the copy on offer is the
  // one the service holds.
  var knownToken = "2".repeat(32);
  var knownRoute = "/api/sessions/" + knownToken + "/complete";
  var known = await openSession(browser, await spareSession(api, started, handoff, "2", "Welliance Care"));
  await signSectionII(known, "Jordan Quinn", "formal", "2026-12-22");
  api.dropAnswer = isPost(knownRoute);
  await known.click("#qp-finish-session");
  await known.locator("#qp-completed-panel").waitFor({ state: "visible", timeout: 15000 });
  // The panel appears after the status read, before the retry has finished.
  // Keep dropping replies until the whole save operation has settled.
  await known.waitForFunction(function () { return !document.getElementById("qp-finish-session").disabled; });
  api.dropAnswer = null;
  assert.ok(posts(knownRoute).length >= 2 && posts(knownRoute).every(function (call) { return call.dropped; }));
  assert.equal((await api.session(knownToken)).status, "completed");
  assert.equal(await visible(known, "#sign-form"), false, "a completed link cannot be signed again");
  assert.equal(await visible(known, "#qp-finish-session"), false);
  assert.equal(await visible(known, "#btn-pdf"), false, "and no local copy is offered in its place");
  assert.equal(await textOf(known, "#qp-completed-title"), "Already Completed");
  assert.match(await textOf(known, "#qp-session-text"), /completed.*not confirmed whether the copy saved to it is the one you just signed/);
  var kept = await downloadAs(known, "#qp-download-completed", "qp-e2e-known-completed.pdf");
  assert.ok((await api.completedPdf(knownToken)).equals(fs.readFileSync(kept.file)), "the copy on offer is the one the signing service holds");
  await known.context().close();
}

/* ------------------------------------------------------------------------
   Regressions from the verification pass: H2, H3, M4, M6, M9, the manual
   file route, and the Referer.
   ------------------------------------------------------------------------ */

/* The shape of some ink: the box around it, and how it is shared out over a
   4 x 2 grid laid on that box. source is { pad: selector } for what a pad is
   showing, or { png: dataUrl } for an exported picture. */
function inkShapeOf(page, source) {
  return page.evaluate(async function (src) {
    function shape(canvas) {
      var w = canvas.width, h = canvas.height;
      var data = canvas.getContext("2d").getImageData(0, 0, w, h).data;
      var minX = w, minY = h, maxX = -1, maxY = -1, x, y;
      for (y = 0; y < h; y++) {
        for (x = 0; x < w; x++) {
          if (data[(y * w + x) * 4 + 3] > 40) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < 0) return null;
      var bw = maxX - minX + 1, bh = maxY - minY + 1;
      var cells = [0, 0, 0, 0, 0, 0, 0, 0], total = 0;
      for (y = minY; y <= maxY; y++) {
        for (x = minX; x <= maxX; x++) {
          if (data[(y * w + x) * 4 + 3] > 40) {
            cells[Math.min(1, Math.floor((y - minY) * 2 / bh)) * 4 + Math.min(3, Math.floor((x - minX) * 4 / bw))]++;
            total++;
          }
        }
      }
      return { width: bw, height: bh, aspect: bw / bh, cells: cells.map(function (c) { return c / total; }), canvasWidth: w, canvasHeight: h };
    }
    if (src.pad) return shape(document.querySelector(src.pad));
    var img = new Image();
    await new Promise(function (resolve, reject) { img.onload = resolve; img.onerror = reject; img.src = src.png; });
    var canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d").drawImage(img, 0, 0);
    return shape(canvas);
  }, source);
}

/* A zigzag that fills one part of a pad, given as fractions of the pad as it
   is now. Each turn is held for three points: the pad smooths its strokes,
   and a zigzag that turns at every point comes out as a nearly flat line. */
async function strokeOn(page, selector, fx, fy, fw, fh) {
  await page.locator(selector).scrollIntoViewIfNeeded();
  var box = await page.locator(selector).boundingBox();
  var x0 = box.x + box.width * fx, y0 = box.y + box.height * fy;
  var w = box.width * fw, h = box.height * fh;
  var steps = 18;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (var i = 1; i <= steps; i++) await page.mouse.move(x0 + w * i / steps, y0 + (Math.floor(i / 3) % 2 ? h : 0));
  await page.mouse.up();
}

/* One part of page one, rendered on its own at a high resolution. */
function renderRegion(pdfPath, dpi, box) {
  var s = dpi / 72;
  var prefix = path.join(ARTIFACTS, "region-" + process.pid + "-" + (renders++));
  child.execFileSync("pdftoppm", ["-r", String(dpi), "-f", "1", "-l", "1", "-singlefile",
    "-x", String(Math.round(box.left * s)), "-y", String(Math.round(box.top * s)),
    "-W", String(Math.round((box.right - box.left) * s)), "-H", String(Math.round((box.bottom - box.top) * s)), pdfPath, prefix]);
  var raw = fs.readFileSync(prefix + ".ppm");
  fs.unlinkSync(prefix + ".ppm");
  var header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(raw.subarray(0, 40).toString("latin1"));
  assert.ok(header, "pdftoppm did not write a binary PPM for " + pdfPath);
  return { dpi: dpi, width: Number(header[1]), height: Number(header[2]), data: raw.subarray(header[0].length) };
}

/* The box, in points, around what a signed page prints inside `box` that the
   blank page does not. */
function printedInkExtent(pdfPath, box) {
  var dpi = 600;
  var signed = renderRegion(pdfPath, dpi, box);
  var blank = renderRegion(path.join(ROOT, "assets/plan-signatures-blank.pdf"), dpi, box);
  assert.strictEqual(signed.data.length, blank.data.length);
  var top = Infinity, bottom = -Infinity, left = Infinity, right = -Infinity;
  for (var y = 0; y < signed.height; y++) {
    for (var x = 0; x < signed.width; x++) {
      var i = (y * signed.width + x) * 3;
      var inked = signed.data[i] + signed.data[i + 1] + signed.data[i + 2] < 640;
      var printed = blank.data[i] + blank.data[i + 1] + blank.data[i + 2] < 700;
      if (inked && !printed) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
  }
  assert.ok(right >= left, "nothing was printed in the box on " + pdfPath);
  return { width: (right + 1 - left) * 72 / dpi, height: (bottom + 1 - top) * 72 / dpi };
}

/* The size a drawn signature's ink prints at: the page's own fitting of a
   signature picture to its line (overlayPdf, fitImage with a stretch of 1.7). */
function fittedInk(shape, field) {
  var a = shape.canvasWidth / shape.canvasHeight;
  var h = field.h, w = h * a;
  if (w < field.maxW) w = Math.min(field.maxW, w * 1.7);
  if (w > field.maxW) { w = field.maxW; h = w / a; }
  return { width: w * shape.width / shape.canvasWidth, height: h * shape.height / shape.canvasHeight };
}

var PAD_VIEWS = { wide: { width: 900, height: 1500 }, narrow: { width: 390, height: 844 } };
/* Each pad, the line its signature is fitted to, and the part of the page it prints in (points). */
var DRAWN_SIGNATURES = {
  client: { pad: "#signature-pad", field: { maxW: 146, h: 10.2 }, box: { left: 74, right: 222, top: 160.5, bottom: 173 } },
  lrp: { pad: "#lrp-signature-pad", field: { maxW: 146, h: 10.2 }, box: { left: 74, right: 222, top: 187.5, bottom: 200 } },
  qp: { pad: "#qp-signature-pad", field: { maxW: 142, h: 11.0 }, box: { left: 77.4, right: 221.4, top: 249.7, bottom: 263.3 } }
};

/* H2 and #5: a drawing that is carried on after the pad changed shape (a
   phone turned round) prints whole. On each of the three pads, turned each
   way: ink goes down before the turn and after it, the second stroke where
   the first pad had no room. What the pad shows is what is exported, and what
   is exported is what prints. */
async function continuedDrawing(browser, started, api, handoff, otherPdf) {
  var kinds = ["client", "lrp", "qp"];
  var turns = [["wide", "narrow"], ["narrow", "wide"]];
  for (var k = 0; k < kinds.length; k++) {
    for (var t = 0; t < turns.length; t++) {
      var kind = kinds[k];
      var from = turns[t][0], to = turns[t][1];
      var label = kind + " pad, " + from + " then " + to;
      var spec = DRAWN_SIGNATURES[kind];
      var page = await freshPage(browser);
      await page.setViewportSize(PAD_VIEWS[from]);
      await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
      if (kind === "qp") {
        await page.click("#go-qp");
        await page.setInputFiles("#qp-file", otherPdf);
        await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
        await page.fill("#qp-agency", "Welliance Care");
        await page.fill("#qp-date", "2026-12-22");
      } else {
        await page.click("#go-client");
        await page.fill("#sign-name", "Alex Sample");
        await page.fill("#sign-date", "2026-12-22");
        await pick(page, ["#chk-agree", "#chk-providers", kind === "lrp" ? "#lrp-no" : "#lrp-yes"]);
        if (kind === "lrp") {
          await pick(page, ["#method-adopted"]);
          await page.fill("#lrp-name", "Pat Guardian");
          await page.fill("#lrp-relationship", "Parent");
          await page.fill("#lrp-date", "2026-12-22");
        }
      }
      var first = await page.locator(spec.pad).boundingBox();
      assert.ok(from === "wide" ? first.width > 500 : first.width < 360, label + ": the pad starts " + from + " (" + first.width + ")");
      await strokeOn(page, spec.pad, 0.08, 0.32, from === "wide" ? 0.5 : 0.8, 0.3);
      var before = await inkShapeOf(page, { pad: spec.pad });
      assert.ok(before && before.aspect > 3, label + ": the first stroke is on the pad");

      // The phone is turned round, and the drawing is carried on.
      await page.setViewportSize(PAD_VIEWS[to]);
      await page.waitForFunction(function (args) {
        return Math.abs(document.querySelector(args.pad).clientWidth - args.was) > 100;
      }, { pad: spec.pad, was: first.width });
      // Under the first stroke on a pad that got narrower, to the right of it on one that got wider.
      if (from === "wide") await strokeOn(page, spec.pad, 0.1, 0.72, 0.7, 0.2);
      else await strokeOn(page, spec.pad, 0.66, 0.3, 0.28, 0.3);
      var shown = await inkShapeOf(page, { pad: spec.pad });
      if (from === "wide") assert.ok(shown.aspect < before.aspect * 0.6, label + ": the second stroke shows under the first");
      else assert.ok(shown.aspect > before.aspect * 1.2, label + ": the second stroke shows beside the first");

      // What is exported is the drawing on the pad: all of it, in the same shape.
      await pick(page, ["#consent"]);
      var proofFile = await downloadAs(page, "#btn-json", "h2-" + kind + "-" + from + "-" + to + ".json");
      var proof = JSON.parse(fs.readFileSync(proofFile.file, "utf8"));
      var png = kind === "client" ? proof.signaturePngDataUrl : kind === "lrp" ? proof.sectionI.lrpSignaturePngDataUrl : proof.sectionII.signaturePngDataUrl;
      assert.match(png, /^data:image\/png;base64,/, label);
      var exported = await inkShapeOf(page, { png: png });
      assert.ok(Math.abs(exported.aspect / shown.aspect - 1) < 0.08,
        label + ": the exported signature is the drawing on the pad (" + shown.aspect.toFixed(2) + " wide-to-tall on the pad, " + exported.aspect.toFixed(2) + " exported)");
      for (var c = 0; c < 8; c++) {
        assert.ok(Math.abs(exported.cells[c] - shown.cells[c]) < 0.1,
          label + ": part " + c + " of the drawing holds " + shown.cells[c].toFixed(2) + " of the ink on the pad and " + exported.cells[c].toFixed(2) + " of it exported");
      }

      // And it prints whole, fitted to its line.
      var signed = await downloadAs(page, kind === "qp" ? "#btn-pdf" : "#client-download", "h2-" + kind + "-" + from + "-" + to + ".pdf");
      var printed = printedInkExtent(signed.file, spec.box);
      var fitted = fittedInk(exported, spec.field);
      if (process.env.PCP_DEBUG) {
        console.log(label + ": pad " + shown.aspect.toFixed(3) + ", exported " + exported.aspect.toFixed(3)
          + ", largest difference in a part " + Math.max.apply(null, shown.cells.map(function (share, i) { return Math.abs(share - exported.cells[i]); })).toFixed(3)
          + ", printed " + printed.width.toFixed(2) + " x " + printed.height.toFixed(2) + " pt, fitted " + fitted.width.toFixed(2) + " x " + fitted.height.toFixed(2) + " pt");
      }
      // The width is exact. The height can read a little short: the foot of
      // a signature hangs just under its line, and ink on the printed line
      // cannot be told from the line.
      assert.ok(Math.abs(printed.width - fitted.width) < Math.max(1, fitted.width * 0.04)
        && printed.height < fitted.height + 0.6 && printed.height > fitted.height - 1.8,
        label + ": the printed signature is the exported one (" + printed.width.toFixed(1) + " x " + printed.height.toFixed(1) + " pt printed, " + fitted.width.toFixed(1) + " x " + fitted.height.toFixed(1) + " pt fitted)");
      await page.context().close();
    }
  }
}

/* Holds back every SHA-256 the page asks for from now on (the digest of a
   signing record), so a copy is still being made while the test acts.
   releaseDigests lets them all through, in order. */
function holdDigests(page) {
  return page.evaluate(function () {
    var subtle = window.crypto.subtle;
    var real = subtle.digest.bind(subtle);
    window.__heldDigests = [];
    subtle.digest = function () {
      var args = arguments;
      return new Promise(function (resolve, reject) {
        window.__heldDigests.push(function () { real.apply(null, args).then(resolve, reject); });
      });
    };
    window.__releaseDigests = function () {
      subtle.digest = real;
      window.__heldDigests.splice(0).forEach(function (go) { go(); });
    };
  });
}
function digestsHeld(page) {
  return page.evaluate(function () { return window.__heldDigests.length; });
}
function releaseDigests(page) {
  return page.evaluate(function () { window.__releaseDigests(); });
}

/* H3 and #4: a local copy is made from the document, the form and the part of
   the page it was asked for on. If any of them moves on before the copy is
   ready, the copy is dropped: an earlier signature is never put on another
   document. */
async function pendingLocalExport(browser, started, api, handoff, otherPdf) {
  var token = "1".repeat(32);
  var page = await openSession(browser, await spareSession(api, started, handoff, "1", "Welliance Care"));
  var downloads = [];
  page.on("download", function (download) { downloads.push(download.suggestedFilename()); });
  await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
  // The save to the link is refused, so the buttons for a local copy come back.
  var realFinish = await answerInstead(page, api.origin + "/api/sessions/" + token + "/complete", 422,
    { ok: false, error: "This dual-signed PDF does not contain the client-signed page behind this link, so it was not saved." });
  await page.click("#qp-finish-session");
  await waitForText(page, "#status", /Use the buttons below/);
  await realFinish();
  assert.equal(await visible(page, "#btn-pdf"), true);

  // A local copy of link A is asked for and is slow to make.
  await holdDigests(page);
  await page.click("#btn-pdf");
  await page.waitForFunction(function () { return window.__heldDigests.length === 1; });
  // Meanwhile the QP leaves the link and opens another client's file.
  await page.click("#qp-manual-upload");
  await page.setInputFiles("#qp-file", otherPdf);
  await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  await releaseDigests(page);
  await waitForText(page, "#status", /changed before the copy was ready, so nothing was downloaded/);
  await page.waitForTimeout(500);
  assert.deepEqual(downloads, [], "link A's Section II was not put on the other client's file");
  assert.equal(await page.isChecked("#consent"), false, "and nothing was agreed for that file");
  assert.equal(await padInk(page, "#qp-signature-pad"), 0);
  assert.equal(await page.inputValue("#qp-name"), "");
  assert.equal((await api.session(token)).status, "awaiting_qp");
  // Signed and agreed for itself, the second file is finished as usual.
  await page.fill("#qp-agency", "Welliance Care");
  await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
  var out = await downloadAs(page, "#btn-pdf", "qp-e2e-h3-second-file.pdf");
  assertSectionIIAdded(otherPdf, out.file, "the file opened after a dropped copy");
  assert.equal(downloads.length, 1);

  // One file to another, with a copy of the first still being made: the same.
  await holdDigests(page);
  await page.click("#btn-pdf");
  await page.waitForFunction(function () { return window.__heldDigests.length === 1; });
  await page.setInputFiles("#qp-file", handoff.clientPdf);
  await waitForText(page, "#status", /Client PDF opened/);
  await releaseDigests(page);
  await waitForText(page, "#status", /changed before the copy was ready, so nothing was downloaded/);
  await page.waitForTimeout(500);
  assert.equal(downloads.length, 1, "the first file's Section II was not put on the next file");
  assert.equal(await page.isChecked("#consent"), false);
  await page.context().close();

  // The client's part of the page: a copy asked for before a change is not
  // handed over as if it were the page after the change.
  var client = await freshPage(browser);
  var clientDownloads = [];
  client.on("download", function (download) { clientDownloads.push(download.suggestedFilename()); });
  await client.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await typeClient(client);
  await signClient(client);
  await client.waitForFunction(function () { return !document.getElementById("back-text").disabled; });
  await holdDigests(client);
  await client.click("#client-download");
  await client.waitForFunction(function () { return window.__heldDigests.length === 1; });
  await client.fill("#record-number", "REC1004");
  await releaseDigests(client);
  await waitForText(client, "#status", /changed before the copy was ready, so nothing was downloaded/);
  await client.waitForTimeout(500);
  assert.deepEqual(clientDownloads, []);
  // Pressed again, the page as it now stands is what downloads.
  var after = await downloadAs(client, "#client-download", "qp-e2e-h3-client-after-change.pdf");
  assert.ok(headerWords(after.file).some(function (word) { return word.text === "REC1004"; }), "the copy holds the changed record number");
  await client.context().close();
}

/* The manual file route, inherited: when a second file is chosen while the
   first is still opening, the page works on the file chosen last, and the
   slow one is dropped when it arrives. */
async function overlappingFiles(browser, started, api, handoff, otherPdf) {
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await page.click("#go-qp");
  // The first file to be opened is held back.
  await page.evaluate(function () {
    var PDFDocument = window.PDFLib.PDFDocument;
    var real = PDFDocument.load;
    var held = false;
    PDFDocument.load = function () {
      var args = arguments;
      if (held) return real.apply(PDFDocument, args);
      held = true;
      return new Promise(function (resolve, reject) {
        window.__openFirstFile = function () { real.apply(PDFDocument, args).then(resolve, reject); };
      });
    };
  });
  await page.setInputFiles("#qp-file", handoff.clientPdf);
  await page.waitForFunction(function () { return typeof window.__openFirstFile === "function"; });
  await page.setInputFiles("#qp-file", otherPdf);
  await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  await page.fill("#qp-agency", "Welliance Care");
  await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
  // Now the first file finishes opening. Another was chosen since, so it is not taken.
  await page.evaluate(function () { window.__openFirstFile(); });
  await page.waitForTimeout(500);
  assert.equal(await page.isChecked("#consent"), true, "the consent given for the chosen file stands");
  assert.equal(await page.evaluate(function () { return document.getElementById("qp-file").files[0].name; }), path.basename(otherPdf));
  var out = await downloadAs(page, "#btn-pdf", "qp-e2e-overlapping-files.pdf");
  var header = headerWords(out.file).map(function (word) { return word.text; }).join(" ");
  assert.ok(header.indexOf("Blake") !== -1 && header.indexOf("Alex") === -1, "the signed page is the file chosen last: " + header);
  assertSectionIIAdded(otherPdf, out.file, "the file chosen last");
  await page.context().close();

  // Leaving this part of the page while a file is still opening drops that
  // file as well. It does not pull the page back, and the same file can be
  // chosen again afterwards.
  var leaver = await freshPage(browser);
  await leaver.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await leaver.click("#go-qp");
  await leaver.evaluate(function () {
    var PDFDocument = window.PDFLib.PDFDocument;
    var real = PDFDocument.load;
    var held = false;
    PDFDocument.load = function () {
      var args = arguments;
      if (held) return real.apply(PDFDocument, args);
      held = true;
      return new Promise(function (resolve, reject) {
        window.__openFirstFile = function () { real.apply(PDFDocument, args).then(resolve, reject); };
      });
    };
  });
  await leaver.setInputFiles("#qp-file", otherPdf);
  await leaver.waitForFunction(function () { return typeof window.__openFirstFile === "function"; });
  await leaver.click("#back-start");
  await leaver.evaluate(function () { window.__openFirstFile(); });
  await leaver.waitForTimeout(500);
  assert.equal(await visible(leaver, "#start-screen"), true, "a file that arrives late does not pull the page back");
  assert.equal(await visible(leaver, "#sign-form"), false);
  await leaver.click("#go-qp");
  assert.equal(await visible(leaver, "#sign-form"), false, "no document is open");
  assert.equal(await leaver.evaluate(function () { return document.getElementById("qp-file").files.length; }), 0, "the dropped choice is forgotten, so the same file can be chosen again");
  await leaver.setInputFiles("#qp-file", otherPdf);
  await leaver.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  await waitForText(leaver, "#status", /Client PDF opened/);
  await leaver.context().close();
}

/* How many pictures a PDF holds. */
async function imageCount(pdfPath) {
  var pdf = await PDFLib.PDFDocument.load(fs.readFileSync(pdfPath));
  return pdf.context.enumerateIndirectObjects().filter(function (entry) {
    var object = entry[1];
    return object && object.dict && String(object.dict.get(PDFLib.PDFName.of("Subtype"))) === "/Image";
  }).length;
}

/* Every object of a PDF, decompressed, with the save time left out. */
async function pdfObjects(pdfPath) {
  var pdf = await PDFLib.PDFDocument.load(fs.readFileSync(pdfPath));
  return pdf.context.enumerateIndirectObjects().map(function (entry) {
    var text = String(entry[0]) + " " + String(entry[1]);
    var raw = entry[1] && entry[1].contents ? Buffer.from(entry[1].contents).toString("latin1") : "";
    return (text + " " + raw).replace(/\/ModDate \([^)]*\)/g, "");
  }).sort();
}

/* The manual file route, inherited: a file opened after the client's part of
   the page was used takes nothing from that case. Not its header lines, and
   not its signature hidden inside the file. */
async function crossCaseManual(browser, started, api, handoff, otherPdf) {
  async function finishFile(page, name) {
    await page.fill("#qp-agency", "Welliance Care");
    await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
    return downloadAs(page, "#btn-pdf", name);
  }
  // A page that only ever did this one thing, to compare with.
  var plain = await freshPage(browser);
  await plain.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await plain.click("#go-qp");
  await plain.setInputFiles("#qp-file", otherPdf);
  await plain.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  var clean = await finishFile(plain, "qp-e2e-crosscase-clean.pdf");
  await plain.context().close();

  // Case A is signed on this device in the client's part of the page, by hand,
  // with a legally responsible person.
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await typeClient(page);
  await pick(page, ["#chk-agree", "#chk-providers", "#lrp-no", "#consent"]);
  await drawOn(page, "#signature-pad");
  await page.fill("#lrp-name", "Pat Guardian");
  await page.fill("#lrp-relationship", "Parent");
  await drawOn(page, "#lrp-signature-pad");
  await downloadAs(page, "#client-download", "qp-e2e-crosscase-client.pdf");
  // The same device then opens case B's file as the QP.
  await page.click("#back-start");
  await page.click("#go-qp");
  await page.setInputFiles("#qp-file", otherPdf);
  await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  // Nothing typed for case A is waiting in the header boxes.
  assert.equal(await page.inputValue("#full-name"), "");
  assert.equal(await page.inputValue("#dob"), "");
  assert.equal(await page.inputValue("#medicaid-id"), "");
  assert.equal(await page.inputValue("#record-number"), "");
  var out = await finishFile(page, "qp-e2e-crosscase-qp.pdf");
  var header = headerWords(out.file).map(function (word) { return word.text; }).join(" ");
  assert.ok(header.indexOf("Blake") !== -1, header);
  ["Alex", "04/02/1990", "M900000000", "REC1001"].forEach(function (bit) {
    assert.equal(header.indexOf(bit), -1, "case A's " + bit + " is not printed on case B's page: " + header);
  });
  assertSectionIIAdded(otherPdf, out.file, "a file opened after the client's part of the page was used");
  // The file holds the pictures Section II needs and no others: the same as
  // a page that never saw case A, down to its size.
  assert.equal(await imageCount(out.file), await imageCount(clean.file), "no picture from case A is hidden in the file");
  // Byte size moves by a byte when the two files are saved in different
  // seconds (the compressed ModDate), so compare every object instead.
  assert.deepEqual(await pdfObjects(out.file), await pdfObjects(clean.file), "the file holds what it holds on a page that never saw case A");
  // The proof file for this page says nothing about case A either.
  var proof = fs.readFileSync((await downloadAs(page, "#btn-json", "qp-e2e-crosscase-proof.json")).file, "utf8");
  ["Alex", "Pat Guardian", "Parent", "M900000000", "REC1001", "1990-04-02"].forEach(function (bit) {
    assert.equal(proof.indexOf(bit), -1, "case A's " + bit + " is not in case B's proof file");
  });
  var record = JSON.parse(proof);
  assert.equal(record.signaturePngDataUrl, "");
  assert.equal(record.sectionI.lrpSignaturePngDataUrl, "");
  assert.match(record.sectionII.signaturePngDataUrl, /^data:image\/png;base64,/);
  await page.context().close();
}

/* M9: the handoff card belongs to the page that was signed. Its link and its
   recipient do not follow the device into another case, and a new link does
   not inherit the number typed for the last one. */
async function handoffAcrossCases(browser, started, api) {
  function inviteHref(number, link) {
    return "sms:" + number + "?body=" + encodeURIComponent("A PCP signature page is ready for your Section II signature: " + link);
  }
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await typeClient(page);
  await signClient(page);
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  var first = await textOf(page, "#qp-handoff-link");
  await page.fill("#qp-handoff-phone", "(555) 555-0100");
  assert.equal(await page.getAttribute("#text-qp-link", "href"), inviteHref(QP_PHONE, first));

  // The device moves on to another case by way of the QP's part of the page.
  await page.click("#back-start");
  await page.click("#go-qp");
  await page.click("#back-start");
  await page.click("#go-client");
  // Nothing of the earlier handoff is on show: no link, no number, nothing to copy or text.
  assert.equal(await visible(page, "#qp-handoff-result"), false, "the earlier link is not shown for the next case");
  assert.equal(await textOf(page, "#qp-handoff-link"), "");
  assert.equal(await page.inputValue("#qp-handoff-phone"), "", "the earlier QP's number is gone");
  assert.equal(await page.getAttribute("#text-qp-link", "href"), null);
  assert.equal(await page.isDisabled("#copy-qp-link"), true);
  assert.equal(await textOf(page, "#qp-handoff-status"), "");

  // The next case gets a link of its own, with no recipient until one is typed.
  await page.fill("#sign-name", "Blake Example");
  await page.fill("#full-name", "Blake Example");
  await signClient(page);
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  var second = await textOf(page, "#qp-handoff-link");
  assert.notEqual(second, first);
  // NEW-H1: the second case's stored page holds none of the first case's header.
  var secondPdf = path.join(ARTIFACTS, "qp-e2e-isolated-case-b2.pdf");
  fs.writeFileSync(secondPdf, await api.clientPdf(tokenIn(second)));
  var secondWords = headerWords(secondPdf).map(function (word) { return word.text; }).join(" ");
  ["Alex", "Sample", "04/02/1990", "M900000000", "REC1001"].forEach(function (bit) {
    assert.equal(secondWords.indexOf(bit), -1, "case B's page carries nothing of case A: " + bit);
  });
  assert.equal((await api.session(tokenIn(second))).agencyName, "", "no agency from case A");
  assert.equal(await page.inputValue("#qp-handoff-phone"), "");
  assert.equal(await page.getAttribute("#text-qp-link", "href"), inviteHref("", second));

  // In one visit too: a replacement link starts with no recipient.
  await page.fill("#qp-handoff-phone", "(555) 555-0100");
  await page.fill("#record-number", "REC3003");
  await waitForText(page, "#qp-handoff-stale", /form changed after this link was created/);
  assert.equal(await page.inputValue("#qp-handoff-phone"), "(555) 555-0100", "the earlier link keeps its number while it is on show");
  await page.click("#create-qp-link");
  await page.waitForFunction(function (earlier) {
    var shown = document.getElementById("qp-handoff-link").textContent;
    return !!shown && shown !== earlier;
  }, second);
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  var third = await textOf(page, "#qp-handoff-link");
  assert.equal(await page.inputValue("#qp-handoff-phone"), "", "a new link is not addressed to the last link's number");
  assert.equal(await page.getAttribute("#text-qp-link", "href"), inviteHref("", third));
  await page.context().close();
}

/* M4: when the texting provider cannot be reached the text may have gone out
   all the same. The page keeps that request's name, so asking again sends
   nothing. A plain no from the provider is different: the next press is a
   new text. No text leaves this machine: the provider is a stub. */
async function uncertainProvider(browser, started, api) {
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await typeClient(page);
  await signClient(page);
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  var token = tokenIn(await textOf(page, "#qp-handoff-link"));
  await page.fill("#qp-handoff-phone", "(555) 555-0100");
  function texts() {
    return api.calls.filter(function (c) { return c.method === "POST" && c.path === "/api/sessions/" + token + "/sms"; });
  }
  var provider = "outage";
  var attempts = 0;
  var realFetch = globalThis.fetch;
  var realError = console.error;
  globalThis.fetch = function () {
    attempts++;
    if (provider === "outage") return Promise.reject(new Error("synthetic provider outage"));
    return Promise.resolve(new Response("{}", { status: provider === "refuses" ? 400 : 202 }));
  };
  console.error = function () {}; // the Worker reports the provider's trouble; keep the test output quiet
  api.env.QUO_API_KEY = "test-quo-key";
  api.env.QUO_FROM_NUMBER = "+15555550123";
  api.env.SMS_ENABLED = "true";
  try {
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /may not have been sent.*It is not confirmed whether the text was sent/);
    assert.equal(texts().pop().status, 502);
    assert.equal(attempts, 1);
    // The provider is back. Pressing again asks about the same text and sends nothing.
    provider = "accepts";
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /already submitted and may have been sent, so it was not sent again/);
    assert.equal(attempts, 1, "an unreachable provider did not cost a second text");
    var unsure = texts().slice(-2);
    assert.equal(unsure[0].json.operationId, unsure[1].json.operationId, "the same request was asked about");
    assert.equal(unsure[1].status, 409);

    // A plain no: the provider answered and refused. Nothing went out, so the
    // next press is a new text under a new name.
    await page.fill("#qp-handoff-phone", "(555) 555-0101");
    provider = "refuses";
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /could not send the text/);
    assert.doesNotMatch(await textOf(page, "#qp-text-status"), /not confirmed/);
    assert.equal(attempts, 2);
    var refused = texts().pop();
    assert.equal(refused.status, 502);
    assert.equal(refused.answer.outcome, "not_sent");
    provider = "accepts";
    await page.click("#send-qp-sms-api");
    await waitForText(page, "#qp-text-status", /Text submitted to the texting provider/);
    assert.equal(attempts, 3);
    assert.notEqual(texts().pop().json.operationId, refused.json.operationId);
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
    delete api.env.QUO_API_KEY;
    delete api.env.QUO_FROM_NUMBER;
    delete api.env.SMS_ENABLED;
  }
  await page.context().close();
}

/* Privacy: the link's key is in the page's address. Nothing the page asks
   for, from its own server or from the signing service, says what that
   address was. */
async function noReferrer(browser, started, api, handoff) {
  assert.match(fs.readFileSync(path.join(ROOT, "index.html"), "utf8"), /<meta name="referrer" content="no-referrer">/);
  var token = "3".repeat(32);
  var firstHit = started.referers.length;
  var firstCall = api.calls.length;
  var page = await openSession(browser, await spareSession(api, started, handoff, "3", "Welliance Care"));
  var asked = started.referers.slice(firstHit);
  assert.ok(asked.length >= 6, "the page asked its server for its files: " + asked.length);
  assert.ok(asked.some(function (hit) { return /pdf-lib\.min\.js$/.test(hit.url); }));
  await page.waitForFunction(function () {
    var cards = Array.from(document.querySelectorAll("#qp-style-grid img, #print-grid img"));
    return cards.length >= 7 && cards.every(function (img) { return /^data:image\/png;base64,/.test(img.src); });
  });
  asked = started.referers.slice(firstHit);
  assert.ok(asked.filter(function (hit) { return /\.ttf$/.test(hit.url); }).length >= 2, "the signing page asked for the handwriting fonts it writes with");
  asked.forEach(function (hit) {
    assert.ok(hit.referer.indexOf(token) === -1 && hit.referer.indexOf("?") === -1,
      hit.url.split("?")[0] + " was asked for with the page's address: " + hit.referer);
    // A font names the stylesheet that asked for it, which is why the
    // @font-face rules are in a file of their own. Nothing else names anything.
    assert.equal(hit.referer, /\.ttf$/.test(hit.url) && hit.referer ? started.origin + "/fonts.css" : "",
      hit.url.split("?")[0] + " was asked for with a Referer: " + hit.referer);
  });
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "index.html"), "utf8"), /@font-face/, "every @font-face rule is in fonts.css");
  var calls = api.calls.slice(firstCall);
  assert.ok(calls.length >= 2);
  calls.forEach(function (call) {
    assert.equal(call.referer, "", call.method + " " + call.path.replace(token, "…") + " carried a Referer");
  });
  await page.context().close();
}

/* The handwriting fonts are declared in fonts.css (noReferrer says why).
   Every one of them arrives, the page writes with it and not with a stand-in,
   and each style on offer is a hand of its own. */
async function handwritingFonts(browser, started) {
  var declared = fs.readFileSync(path.join(ROOT, "fonts.css"), "utf8").match(/font-family:\s*[A-Za-z]+/g).map(function (rule) {
    return rule.split(":")[1].trim();
  });
  assert.equal(declared.length, 14, "fonts.css declares the seven signature fonts and the seven print fonts");
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await page.click("#go-client");
  await page.fill("#sign-name", "Alex Sample");
  await page.waitForFunction(function () {
    var cards = Array.from(document.querySelectorAll("#style-grid img, #print-grid img"));
    return cards.length === 14 && cards.every(function (img) { return /^data:image\/png;base64,/.test(img.src); });
  });
  var seen = await page.evaluate(async function () {
    await document.fonts.ready;
    var faces = [];
    document.fonts.forEach(function (face) { faces.push({ family: face.family.replace(/["']/g, ""), status: face.status }); });
    var ctx = document.createElement("canvas").getContext("2d");
    function width(family) {
      ctx.font = "72px " + family;
      return ctx.measureText("Alex Sample 0123456789").width;
    }
    return {
      faces: faces,
      standIn: width("NoSuchHandwritingFont"),
      widths: faces.map(function (face) { return width(face.family); }),
      cards: Array.from(document.querySelectorAll("#style-grid img, #print-grid img")).map(function (img) { return img.src; })
    };
  });
  assert.deepEqual(seen.faces.map(function (face) { return face.family; }).sort(), declared.slice().sort(), "the page knows every font fonts.css declares");
  seen.faces.forEach(function (face, i) {
    assert.equal(face.status, "loaded", face.family + " arrived");
    assert.ok(Math.abs(seen.widths[i] - seen.standIn) > 1, face.family + " is what the page writes with, not a stand-in");
  });
  assert.equal(new Set(seen.widths.map(function (w) { return w.toFixed(2); })).size, 14, "no two fonts are the same font");
  assert.equal(seen.cards.length, 14);
  seen.cards.forEach(function (card) { assert.match(card, /^data:image\/png;base64,/); });
  assert.equal(new Set(seen.cards).size, 14, "each signature style and print style on offer is drawn in its own hand");

  // The adopted signature and the print name are written in the chosen hands.
  async function adopted() {
    return page.evaluate(function () { return document.querySelector("#adopt-script img").src; });
  }
  await pick(page, ["#method-adopted", "#style-grid input[value='flowing']"]);
  var flowing = await adopted();
  await pick(page, ["#style-grid input[value='brush']"]);
  var brush = await adopted();
  assert.notEqual(flowing, brush, "another signature style is another hand");
  await page.context().close();
}

/* No #qp= and no network: the three start-screen choices work as before. */
async function standaloneOffline(browser, started, api, sessionDual) {
  var context = await browser.newContext({ viewport: VIEW, acceptDownloads: true });
  var outside = [];
  await context.route("**/*", function (route) {
    var target = route.request().url();
    if (target.indexOf(started.origin + "/") === 0 || /^(blob|data):/.test(target)) return route.continue();
    outside.push(route.request().method() + " " + target);
    return route.abort();
  });
  var apiCalls = api.calls.length;
  var page = await context.newPage();
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  assert.equal(await visible(page, "#start-screen"), true);
  assert.equal(await visible(page, "#go-client"), true);
  assert.equal(await visible(page, "#go-qp"), true);
  assert.equal(await visible(page, "#go-send"), true);
  assert.equal(await visible(page, "#qp-session-banner"), false);
  assert.equal(await visible(page, "#qp-completed-panel"), false);
  assert.equal(await page.evaluate(function () { return window.LinkMessages.apiBase(window.location.href); }), DEFAULT_API);

  // The blank page and the default hands load when signing starts, while the
  // phone is still online. After that, signing itself needs no network.
  await page.click("#go-client");
  await page.waitForFunction(function () {
    var cards = Array.from(document.querySelectorAll("#style-grid img, #print-grid img"));
    return cards.length === 14 && cards.every(function (img) { return /^data:image\/png;base64,/.test(img.src); });
  });
  await page.waitForLoadState("networkidle");
  await context.setOffline(true);

  // Client signs Section I and downloads it with the network off.
  await page.fill("#sign-name", "Alex Sample");
  await page.fill("#full-name", "Alex Sample");
  await page.fill("#dob", "1990-04-02");
  await page.fill("#medicaid-id", "M900000000");
  await page.fill("#record-number", "REC1001");
  await page.selectOption("#provider-select", "Welliance Care");
  await page.fill("#sign-date", "2026-12-22");
  assert.match(await textOf(page, "#consent-label"), /I have reviewed and agree with my Person-Centered Plan and crisis plan/);
  await signClient(page);
  var signed = await downloadAs(page, "#client-download", "qp-e2e-offline-client.pdf");
  assertHeader(signed.file);
  assert.ok(addedInk(renderPage(signed.file, 150), SECTION_I_SIG_BOX) > 100, "Section I is signed offline");
  await page.waitForFunction(function () { return !document.getElementById("back-text").disabled; });
  assertHeader((await downloadAs(page, "#back-text", "qp-e2e-offline-share.pdf")).file);
  assert.deepEqual(outside, [], "signing on its own never calls out");

  // The handoff card says the service is out of reach and blocks nothing.
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /could not be reached/);
  assert.match(await textOf(page, "#qp-handoff-status"), /Download PDF/);
  assert.equal(await visible(page, "#qp-handoff-result"), false);
  assert.deepEqual(outside, ["POST " + DEFAULT_API + "/api/sessions"], "the published page only ever calls its own Worker");
  assertHeader((await downloadAs(page, "#client-download", "qp-e2e-offline-client-after.pdf")).file);

  // Send link to client still builds its text on this device.
  await page.click("#back-start");
  await page.click("#go-send");
  await page.fill("#send-phone", QP_PHONE);
  await page.click("#send-text");
  await page.check("#send-from-phone");
  await page.click("#send-go");
  var invite = await page.getAttribute("#do-sms", "href");
  assert.equal(invite.indexOf("sms:" + QP_PHONE + "?body="), 0);
  assert.ok(decodeURIComponent(invite).indexOf(started.origin + "/index.html?for=client") !== -1, invite);

  // QP opens that PDF from a file on another page and finishes Section II offline.
  await context.setOffline(false);
  var qp = await context.newPage();
  await qp.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await qp.click("#go-qp");
  await qp.waitForFunction(function () {
    var cards = Array.from(document.querySelectorAll("#qp-style-grid img"));
    return cards.length === 7 && cards.every(function (img) { return /^data:image\/png;base64,/.test(img.src); });
  });
  await qp.waitForLoadState("networkidle");
  await context.setOffline(true);
  assert.equal(await visible(qp, "#qp-upload"), true);
  assert.equal(await visible(qp, "#qp-session-banner"), false);
  await qp.setInputFiles("#qp-file", signed.file);
  await qp.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  assert.equal(await visible(qp, "#qp-finish-session"), false);
  assert.equal(await visible(qp, "#back-start"), true);
  // A file opened by hand keeps the office proof file and has nothing to review from a link.
  assert.equal(await visible(qp, "#btn-json"), true);
  assert.equal(await visible(qp, "#qp-review-client"), false);
  assert.match(await textOf(qp, "#consent-label"), /confirms my responsibility as the QP\/LP/);
  await qp.fill("#qp-agency", "Welliance Care Inc.");
  await signSectionII(qp, "Jordan Quinn", "formal", "2026-12-22");
  var finished = await downloadAs(qp, "#btn-pdf", "qp-e2e-offline-qp.pdf");
  assertHeader(finished.file);
  assertSectionIIAdded(signed.file, finished.file, "offline file route");
  // Same client, same QP, same agency and date: the signing link and the file
  // route put exactly the same marks on the page.
  assert.ok(sameBand(renderPage(sessionDual, 150), renderPage(finished.file, 150), 0, PAGE_HEIGHT_PT), "a signing link prints what the file route prints");

  assert.equal(outside.length, 1, "nothing else tried to leave the page: " + outside.join(", "));
  assert.equal(api.calls.length, apiCalls, "the local signing service was never called");
  await context.close();
}

/* ------------------------------------------------------------------------
   Round 3: one-tap client links, optional Section II and Section III, case
   isolation, clean return messages, stale invitations, terminal completion.
   ------------------------------------------------------------------------ */

var SECTION_III_BAND = { top: 418, bottom: 457 };
var SECTION_III_BOXES = {
  sig: { left: 76, right: 212, top: 441, bottom: 453.5 },
  print: { left: 221, right: 337, top: 443, bottom: 453.5 },
  date: { left: 458.5, right: 496.5, top: 440, bottom: 453.5 }
};

function localToday() {
  var d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

function posts(api, suffix) {
  return api.calls.filter(function (c) { return c.method === "POST" && c.path.slice(-suffix.length) === suffix; });
}

/* The stored page of one stage, straight from the signing service. */
async function storedStage(api, started, token, stage, name) {
  var res = await fetch(api.origin + "/api/sessions/" + token + "/pdf?stage=" + stage, { headers: { Origin: started.origin } });
  assert.equal(res.status, 200, stage + " page");
  var file = path.join(ARTIFACTS, name);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

function headerText(pdfPath) {
  return headerWords(pdfPath).map(function (word) { return word.text; }).join(" ");
}

/* Section III was added to the page before it, and nothing outside its band moved by a pixel. */
function assertSectionIIIAdded(beforePdf, afterPdf, label) {
  var before = renderPage(beforePdf, 150);
  var after = renderPage(afterPdf, 150);
  ["sig", "print", "date"].forEach(function (key) {
    var min = key === "sig" ? 150 : 60;
    assert.ok(inkIn(after, SECTION_III_BOXES[key]) > inkIn(before, SECTION_III_BOXES[key]) + min, label + ": Section III " + key + " was added");
  });
  assert.ok(sameBand(before, after, 0, SECTION_III_BAND.top), label + ": the header, Section I and Section II are untouched");
  assert.ok(sameBand(before, after, SECTION_III_BAND.bottom, PAGE_HEIGHT_PT), label + ": everything under Section III is untouched");
  assert.ok(!sameBand(before, after, SECTION_III_BAND.top, SECTION_III_BAND.bottom), label + ": Section III changed");
}

/* Fills the one-tap form on the start screen and makes the link. */
async function createInviteOnPage(page, opts) {
  opts = opts || {};
  await page.fill("#invite-name", "Alex Sample");
  await page.fill("#invite-dob", "1990-04-02");
  await page.fill("#invite-mid", "M900000000");
  await page.fill("#invite-rec", "REC1001");
  await page.fill("#invite-pcp-date", "2026-12-22");
  await page.fill("#invite-agency", "Welliance Care");
  await page.fill("#invite-notify-phone", "+1 743 209 4763");
  if (opts.qp) {
    await page.check("#invite-include-qp");
    await page.fill("#invite-qp-phone", "(555) 555-0101");
    await page.fill("#invite-qp-agency", "Welliance Care");
  }
  if (opts.np) {
    await page.check("#invite-include-np");
    await page.fill("#invite-np-phone", "(555) 555-0102");
  }
  await page.click("#invite-create");
  await page.locator("#invite-link-result").waitFor({ state: "visible" });
  return textOf(page, "#invite-link-visible");
}

async function clientOpensLink(browser, link) {
  var page = await freshPage(browser);
  await page.goto(link, { waitUntil: "networkidle" });
  await page.locator("#client-submit-session").waitFor({ state: "visible" });
  await page.waitForFunction(function () { return document.querySelectorAll("#print-grid input").length >= 7; });
  return page;
}

async function clientSubmits(client) {
  await pick(client, ["#method-adopted", "#consent", "#style-grid input[value='flowing']", "#print-grid input[value='round']"]);
  await client.click("#client-submit-session");
  await client.locator("#client-result-panel").waitFor({ state: "visible", timeout: 30000 });
}

/* CEO-466: on a client-facing view the header lines belong to staff. They stay
   in the page (the PDF header is stamped from them) but cannot be seen, focused
   or typed into. */
var HEADER_INPUTS = ["#full-name", "#dob", "#medicaid-id", "#record-number", "#provider-select", "#provider-name"];
async function assertHeadersLocked(page, label) {
  assert.equal(await visible(page, "#office-fields"), false, label + ": the header block is hidden");
  for (var i = 0; i < HEADER_INPUTS.length; i++) {
    var sel = HEADER_INPUTS[i];
    assert.equal(await page.locator(sel).count(), 1, label + ": " + sel + " stays in the page");
    assert.equal(await visible(page, sel), false, label + ": " + sel + " is not shown");
    var focused = await page.evaluate(function (q) {
      var el = document.querySelector(q);
      el.focus();
      return document.activeElement === el;
    }, sel);
    assert.equal(focused, false, label + ": " + sel + " cannot take focus");
    await assert.rejects(page.fill(sel, "Tampered", { timeout: 400 }), label + ": " + sel + " cannot be typed into");
  }
  assert.equal(await page.evaluate(function () { return document.getElementById("office-fields").inert; }), true, label + ": inert as well as hidden");
  // Walking the page with Tab never lands in a header box.
  var reached = await page.evaluate(function () {
    return Array.prototype.filter.call(document.querySelectorAll("#office-fields input, #office-fields select"), function (el) {
      return el.offsetParent !== null || el.getClientRects().length > 0;
    }).length;
  });
  assert.equal(reached, 0, label + ": no header box is laid out");
  assert.equal(await visible(page, "#back-start"), false, label + ": no way round to the office form");
  var words = (await textOf(page, "#mode-blurb")) + " " + (await textOf(page, "#qp-session-banner"));
  assert.doesNotMatch(words, /details|header/i, label + ": the client is not asked to check header details");
}
async function assertHeadersOpen(page, label) {
  assert.equal(await visible(page, "#office-fields"), true, label + ": the header block shows");
  assert.equal(await page.evaluate(function () { return document.getElementById("office-fields").inert; }), false, label);
  var boxes = ["#full-name", "#dob", "#medicaid-id", "#record-number", "#provider-select"];
  for (var i = 0; i < boxes.length; i++) {
    assert.equal(await visible(page, boxes[i]), true, label + ": " + boxes[i] + " shows");
    assert.equal(await page.isEditable(boxes[i]), true, label + ": " + boxes[i] + " can be changed");
  }
  assert.equal(await page.isEditable("#sign-name"), true, label + ": Print Name can be typed");
  assert.equal(await textOf(page, "#sign-name-label"), "Your name", label);
}
/* A pre-filled #client= link: locked header, read-only Print Name, exact header on the stored page. */
async function lockedClientHeaders(browser, started, api) {
  var context = await browser.newContext({ viewport: VIEW, acceptDownloads: true });
  var page = await context.newPage();
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  var link = await createInviteOnPage(page);
  var token = tokenIn(link, "client");
  var client = await clientOpensLink(browser, link);
  await assertHeadersLocked(client, "client link");
  // Section I only: name, self yes/no, signature, date, Submit.
  assert.equal(await visible(client, "#sign-name"), true);
  assert.equal(await textOf(client, "#sign-name-label"), "Print Name");
  assert.equal(await client.inputValue("#sign-name"), "Alex Sample");
  assert.equal(await client.getAttribute("#sign-name", "readonly"), "", "a pre-filled Print Name is read-only");
  assert.equal(await client.isEditable("#sign-name"), false);
  assert.equal(await client.isDisabled("#sign-name"), false, "read-only, not disabled: it is still read");
  await client.locator("#sign-name").click();
  await client.keyboard.type("XYZ");
  assert.equal(await client.inputValue("#sign-name"), "Alex Sample", "typing does not change it");
  assert.equal(await visible(client, "#lrp-yes"), true);
  assert.equal(await visible(client, "#sign-date"), true);
  assert.equal(await visible(client, "#qp-panel"), false, "no Section II");
  assert.equal(await visible(client, "#np-panel"), false, "no Section III");
  assert.equal(await visible(client, "#client-send"), false);
  // The hidden boxes still hold exactly what staff sent.
  assert.equal(await client.inputValue("#full-name"), "Alex Sample");
  assert.equal(await client.inputValue("#dob"), "1990-04-02");
  assert.equal(await client.inputValue("#medicaid-id"), "M900000000");
  assert.equal(await client.inputValue("#record-number"), "REC1001");
  assert.equal(await client.inputValue("#provider-select"), "Welliance Care");

  await clientSubmits(client);
  // Thank-you only: no download, no Section II, no form, no header boxes.
  assert.equal(await textOf(client, "#client-result-title"), "Thank you!");
  assert.equal(await visible(client, "#client-download-copy"), false, "no download");
  assert.equal(await visible(client, "#sign-form"), false);
  assert.equal(await visible(client, "#next-handoff"), false, "no Section II link");
  assert.equal(await visible(client, "#qp-panel"), false);
  assert.equal(await visible(client, "#client-download"), false);
  assert.equal(await visible(client, "#office-fields"), false);
  assert.equal(await visible(client, "#back-start"), false);
  // Nothing was blanked on the way out, and the stored page carries the exact header.
  assert.equal(await client.inputValue("#full-name"), "Alex Sample");
  assert.equal(await client.inputValue("#medicaid-id"), "M900000000");
  var sent = posts(api, "/api/sessions/" + token + "/client-submit");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].json.agencyName, "Welliance Care");
  var stored = await storedStage(api, started, token, "completed", "ceo466-locked-client-completed.pdf");
  assertHeader(stored);
  var all = child.execSync("pdftotext -layout " + JSON.stringify(stored) + " -", { encoding: "utf8" });
  assert.ok(all.indexOf("XYZ") === -1 && all.indexOf("Tampered") === -1, "nothing the client tried to type reached the page");
  await context.close();
}

/* A tokenized client link: ZERO details in it, client-only completion. */
async function oneTapClient(browser, started, api) {
  var context = await browser.newContext({ viewport: VIEW, acceptDownloads: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: started.origin });
  var page = await context.newPage();
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  assert.equal(await visible(page, "#invite-panel"), true);
  assert.equal(await textOf(page, "#invite-create"), "Create One-Tap Client SMS Link");
  assert.equal(await page.isChecked("#invite-agree"), true, "Agree with PCP starts checked");
  assert.equal(await page.isChecked("#invite-providers"), true, "Choice of providers starts checked");
  assert.equal(await page.isChecked("#invite-idd"), false, "I/DD is never checked");
  assert.equal(await page.isDisabled("#invite-idd"), true);
  assert.equal(await page.isChecked("#invite-include-qp"), false, "the QP link is off by default");
  assert.equal(await page.isChecked("#invite-include-np"), false, "the Section III link is off by default");
  assert.equal(await visible(page, "#invite-qp-fields"), false);
  assert.equal(await visible(page, "#invite-np-fields"), false);
  assert.equal(await page.getAttribute("#invite-notify-phone", "placeholder"), "+1 743 209 4763");

  var link = await createInviteOnPage(page);
  var token = tokenIn(link, "client");
  assert.match(token, /^[A-Za-z0-9_-]{24,64}$/);
  assert.equal(link, started.origin + "/index.html#client=" + token, "the link is the page plus the key");
  assertNoClientDetails(link, "client link");
  var made = posts(api, "/api/invites");
  assert.equal(made.length, 1);
  assert.equal(made[0].status, 201);
  assert.equal(made[0].origin, started.origin);
  assert.equal(made[0].json.includeQp, false);
  assert.equal(made[0].json.includeNp, false);
  assert.equal(made[0].json.notifyPhone, "+17432094763");
  assert.equal(made[0].json.prefill.name, "Alex Sample");
  assert.equal(made[0].json.prefill.pcpDate, "2026-12-22");
  assert.equal(made[0].json.prefill.agreeWithPcp, true);
  assert.equal(made[0].json.prefill.choiceOfProviders, true);
  assert.equal(made[0].json.prefill.idd, undefined, "I/DD is never sent");
  assert.match(made[0].json.operationId, /^[A-Za-z0-9_-]{16,64}$/);
  assertNoClientDetails(made[0].path, "invite request path");

  // Copy Client Link and Text Client (SMS): generic words and the link.
  await page.click("#invite-copy-link");
  assert.equal(await page.evaluate(function () { return navigator.clipboard.readText(); }), link);
  var body = await page.evaluate(function (l) { return window.LinkMessages.clientInviteBody(l); }, link);
  assert.equal(await page.getAttribute("#invite-text-client", "href"), "sms:?body=" + encodeURIComponent(body));
  await page.fill("#invite-client-phone", "(555) 555-0100");
  var sms = await page.getAttribute("#invite-text-client", "href");
  assert.equal(sms, "sms:" + QP_PHONE + "?body=" + encodeURIComponent(body));
  assertNoClientDetails(decodeURIComponent(sms), "client text");

  // The client opens the link: the header, the date and the checkmarks are in.
  var client = await clientOpensLink(browser, link);
  assert.equal(await visible(client, "#start-screen"), false, "no start screen on a client link");
  assert.equal(await visible(client, "#client-send"), false, "no return buttons: one button only");
  assert.equal(await visible(client, "#qp-handoff"), false);
  assert.equal(await textOf(client, "#client-submit-session"), "Submit Signed Page");
  assert.equal(await client.inputValue("#full-name"), "Alex Sample");
  assert.equal(await client.inputValue("#sign-name"), "Alex Sample");
  assert.equal(await client.inputValue("#dob"), "1990-04-02");
  assert.equal(await client.inputValue("#medicaid-id"), "M900000000");
  assert.equal(await client.inputValue("#record-number"), "REC1001");
  assert.equal(await client.inputValue("#sign-date"), "2026-12-22", "the matching PCP date");
  assert.equal(await client.isChecked("#chk-agree"), true);
  assert.equal(await client.isChecked("#chk-providers"), true);
  assert.ok(client.url().indexOf("#client=" + token) !== -1, "the token stays in the address while the page is in use");

  // Consent comes first: nothing is sent for an unagreed page.
  await client.click("#client-submit-session");
  assert.match(await textOf(client, "#status"), /Check the box to agree/);
  assert.equal(posts(api, "/client-submit").length, 0);
  await clientSubmits(client);
  assert.equal(await textOf(client, "#client-result-title"), "Thank you!");
  assert.equal(await textOf(client, "#client-result-text"), "Thank you, your signed page was sent. You're done.");
  assert.equal(await visible(client, "#client-download-copy"), false, "client link: no download step");
  assert.equal(await visible(client, "#sign-form"), false, "a submitted page cannot be signed again");
  assert.equal(await visible(client, "#next-handoff"), false, "client-only: no QP or NP link");
  var sent = posts(api, "/api/sessions/" + token + "/client-submit");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].answer.status, "completed");
  // signatureDate (mapping fix 2026-12-24) is the date beside the client's signature.
  assert.deepEqual(Object.keys(sent[0].json).sort(), ["agencyName", "filename", "operationId", "pdfBase64", "signatureDate"]);
  assert.match(sent[0].json.signatureDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((await api.session(token)).status, "completed");

  // The stored page is the client's Section I, the header, and nothing else.
  var completed = await storedStage(api, started, token, "completed", "onetap-client-completed.pdf");
  assertHeader(completed);
  var img = renderPage(completed, 150);
  assert.ok(addedInk(img, SECTION_I_SIG_BOX) > 100, "the client signed Section I");
  assert.equal(inkIn(img, SECTION_II_BOXES.sig), 0, "Section II is blank");
  assert.equal(addedInk(img, SECTION_III_BOXES.sig), 0, "Section III is blank");
  // Submitting again from the same link finds it done.
  var again = await freshPage(browser);
  await again.goto(link, { waitUntil: "networkidle" });
  await again.locator("#client-result-panel").waitFor({ state: "visible" });
  assert.equal(await visible(again, "#sign-form"), false);
  assert.equal(await visible(again, "#client-submit-session"), false);
  await context.close();
  return { token: token };
}

/* Follow an issued fragment in a tab where staff already turned timestamps on.
   Even reading the saved preference on a signing link would be a regression. */
async function signerFromStaff(context, link) {
  var signer = await context.newPage();
  await signer.goto(link.split("#")[0]);
  await signer.evaluate(function () { sessionStorage.setItem("pcp_staff_key", "synthetic-key"); });
  await signer.click("#go-staff");
  assert.equal(await signer.inputValue("#staff-key"), "synthetic-key");
  await signer.click("#staff-timestamp-toggle");
  assert.equal(await signer.evaluate(function () { return sessionStorage.getItem("pcp_timestamp_enabled"); }), "true");
  await signer.addInitScript(function () {
    window.timestampReads = 0;
    var getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key === "pcp_timestamp_enabled") window.timestampReads++;
      return getItem.call(this, key);
    };
  });
  await Promise.all([
    signer.waitForEvent("load"),
    signer.evaluate(function (hash) { location.hash = hash; }, new URL(link).hash)
  ]);
  await signer.waitForFunction(function () { return document.querySelectorAll("#print-grid input").length >= 7; });
  assert.strictEqual(await signer.evaluate(function () { return sessionStorage.getItem("pcp_staff_key"); }), null);
  assert.strictEqual(await signer.evaluate(function () { return window.timestampReads; }), 0);
  assert.equal(await visible(signer, "#go-staff"), false);
  assert.equal(await visible(signer, "#staff-dashboard"), false);
  return signer;
}

/* Client -> optional QP Section II -> (optional NP Section III) -> completed. */
async function fullChain(browser, started, api, withNp) {
  var label = withNp ? "client-qp-np" : "client-qp";
  var context = await browser.newContext({ viewport: VIEW, acceptDownloads: true });
  var page = await context.newPage();
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  var link = await createInviteOnPage(page, { qp: true, np: withNp });
  var token = tokenIn(link, "client");
  var made = posts(api, "/api/invites").pop();
  assert.equal(made.json.includeQp, true);
  assert.equal(made.json.includeNp, !!withNp);
  assert.equal(made.json.qpPhone, "+15555550101");
  assert.equal(made.json.qpAgency, "Welliance Care");
  assert.equal(made.json.npPhone, withNp ? "+15555550102" : "");

  var client = withNp ? await signerFromStaff(context, link) : await clientOpensLink(browser, link);
  await client.locator("#client-submit-session").waitFor();
  await clientSubmits(client);
  assert.equal((await api.session(token)).status, "awaiting_qp");
  // Tom's rule: the client is never asked to send the Section II link; it goes to the QP automatically.
  assert.equal(await visible(client, "#next-handoff"), false, "client link: no manual Send the Section II link panel");
  assert.equal(await textOf(client, "#client-result-text"), "Thank you, your signed page was sent. You're done.");
  var qpLink = started.origin + "/index.html#qp=" + token;
  assertNoClientDetails(qpLink, "QP link");
  var clientPdf = await storedStage(api, started, token, "client", label + "-client.pdf");
  assertHeader(clientPdf);
  assert.equal(await visible(client, "#client-download-copy"), false, "client link: no download step");

  // The QP opens the link and signs Section II. The header is the client's.
  var qp = withNp ? await signerFromStaff(context, qpLink) : await openSession(browser, qpLink);
  await waitForText(qp, "#qp-session-banner", /Loaded client-signed PDF/);
  assert.equal(await visible(qp, "#go-staff"), false);
  assert.equal(await visible(qp, "#staff-dashboard"), false);
  assert.equal(await qp.inputValue("#qp-agency"), "Welliance Care");
  await signSectionII(qp, "Jordan Quinn", "formal", "2026-12-23");
  await qp.click("#qp-finish-session");
  await qp.locator("#qp-completed-panel").waitFor({ state: "visible", timeout: 30000 });
  assert.equal(await textOf(qp, "#qp-completed-title"), "Section II Signed and Saved");
  assert.equal(await visible(qp, "#sign-form"), false);
  var qpStatus = (await api.session(token)).status;
  if (!withNp) {
    assert.equal(qpStatus, "completed");
    assert.equal(await visible(qp, "#next-handoff"), false, "no Section III link when it was not asked for");
    var dual = await storedStage(api, started, token, "completed", label + "-completed.pdf");
    assertHeader(dual);
    assert.equal(headerText(dual), headerText(clientPdf), "the QP session printed nothing in the header");
    assertSectionIIAdded(clientPdf, dual, label);
    await context.close();
    return;
  }
  assert.equal(qpStatus, "awaiting_np");
  assert.match(await textOf(qp, "#qp-completed-text"), /Section II is saved.*Section III/);
  assert.equal(await visible(qp, "#next-handoff"), true);
  var npLink = await textOf(qp, "#next-handoff-link");
  assert.equal(npLink, started.origin + "/index.html#np=" + tokenIn(npLink, "np"));
  assertNoClientDetails(npLink, "NP link");
  var npBody = await qp.evaluate(function (l) { return window.LinkMessages.npInviteBody(l); }, npLink);
  assert.equal(await qp.getAttribute("#next-handoff-sms", "href"), "sms:?body=" + encodeURIComponent(npBody));
  var qpPdf = await storedStage(api, started, token, "qp", label + "-qp.pdf");
  var qpCopy = await downloadFrom(qp, "#qp-download-completed");
  assert.ok(fs.readFileSync(qpCopy).equals(fs.readFileSync(qpPdf)), "no staff timestamp on the QP copy");
  assert.equal(headerText(qpPdf), headerText(clientPdf), "the QP session printed nothing in the header");
  assertSectionIIAdded(clientPdf, qpPdf, label + " (qp stage)");

  // The NP opens the Section III link.
  var np = await signerFromStaff(context, npLink);
  await waitForText(np, "#qp-session-banner", /Loaded signed PDF/);
  await np.locator("#np-panel").waitFor({ state: "visible" });
  assert.equal(await visible(np, "#client-block"), false);
  assert.equal(await visible(np, "#office-fields"), false, "no header fields: Section III only");
  assert.equal(await visible(np, "#qp-panel"), false);
  assert.equal(await visible(np, "#np-finish-session"), true);
  // Everything required is checked first.
  await np.click("#np-finish-session");
  var said = await textOf(np, "#status");
  ["direct contact", "assessment", "printed name", "credentials", "license", "Draw your signature", "agree"].forEach(function (bit) {
    assert.match(said, new RegExp(bit, "i"), bit);
  });
  assert.equal(posts(api, "/complete-np").length, 0, "nothing is sent for an incomplete Section III");
  await np.check("#np-direct-yes");
  await np.check("#np-reviewed-yes");
  await np.fill("#np-name", "Jane Doe");
  await np.fill("#np-credentials", "NP");
  await np.fill("#np-license", "NP12345");
  await np.fill("#np-date", "2026-12-24");
  await pick(np, ["#np-method-adopted", "#np-style-grid input[value='quick']", "#consent"]);
  await np.click("#np-finish-session");
  await np.locator("#np-completed-panel").waitFor({ state: "visible", timeout: 30000 });
  assert.equal(await textOf(np, "#np-completed-title"), "Section III Signed and Saved");
  assert.equal(await visible(np, "#sign-form"), false);
  var sentNp = posts(api, "/api/sessions/" + tokenIn(npLink, "np") + "/complete-np");
  assert.equal(sentNp.length, 1);
  assert.equal(sentNp[0].status, 200);
  assert.equal(sentNp[0].json.npLicense, "NP12345");
  assert.match(sentNp[0].json.npName, /Jane Doe/);
  assert.equal((await api.session(token)).status, "completed");
  var done = await storedStage(api, started, token, "completed", label + "-completed.pdf");
  assertHeader(done);
  assertSectionIIIAdded(qpPdf, done, label);
  assert.equal(headerText(done), headerText(clientPdf));
  var dl = await downloadAs(np, "#np-download-completed", label + "-np-copy.pdf");
  assert.ok(fs.readFileSync(dl.file).equals(fs.readFileSync(done)), "the copy on offer is the one the service holds");
  await context.close();
}

/* The Section III file route: only Section III is added to a chosen file. */
async function manualSectionIII(browser, started, api, handoff) {
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  assert.equal(await textOf(page, "#go-np"), "Sign Section III — NP / Licensed Professional");
  await page.click("#go-np");
  await page.setInputFiles("#np-file", handoff.clientPdf);
  await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  assert.equal(await visible(page, "#np-panel"), true);
  assert.equal(await visible(page, "#office-fields"), false);
  await page.check("#np-direct-no");
  await page.check("#np-reviewed-yes");
  await page.fill("#np-name", "Jane Doe");
  await page.fill("#np-credentials", "LCSW");
  await page.fill("#np-license", "L-4321");
  await page.fill("#np-date", "2026-12-24");
  await drawOn(page, "#np-signature-pad");
  await pick(page, ["#consent"]);
  var out = await downloadAs(page, "#np-btn-pdf", "manual-np.pdf");
  assertHeader(out.file);
  assertSectionIIIAdded(handoff.clientPdf, out.file, "manual Section III");
  // A text or email for it carries the generic wording and nothing else.
  var other = await downloadAs(page, "#np-text", "manual-np-text.pdf");
  assert.ok(other.file);
  var smsHref = await page.getAttribute("#np-do-sms", "href");
  assert.equal(decodeURIComponent(smsHref.split("?body=")[1]), await page.evaluate(function () { return window.LinkMessages.ATTACH_TEXT; }));
  await page.context().close();
}

/* NEW-H1: every new case starts empty, and nothing of the last one reaches a PDF. */
async function caseIsolation(browser, started, api, handoff) {
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  async function assertEmptyCase(label) {
    var empties = ["#full-name", "#sign-name", "#dob", "#medicaid-id", "#record-number", "#provider-name", "#lrp-name", "#lrp-relationship",
      "#qp-name", "#qp-agency", "#np-name", "#np-credentials", "#np-license", "#back-phone", "#back-email", "#qp-send-phone", "#qp-send-email",
      "#np-send-phone", "#np-send-email", "#send-phone", "#send-email", "#prefill-name", "#prefill-dob", "#prefill-mid", "#prefill-rec",
      "#invite-name", "#invite-dob", "#invite-mid", "#invite-rec", "#invite-pcp-date", "#invite-client-phone", "#invite-notify-phone", "#invite-qp-phone", "#invite-np-phone",
      "#qp-handoff-phone", "#sign-time", "#qp-time", "#qp-file", "#np-file"];
    for (var i = 0; i < empties.length; i++) {
      assert.equal(await page.inputValue(empties[i]), "", label + ": " + empties[i] + " is empty");
    }
    assert.equal(await page.inputValue("#provider-select"), "", label + ": no provider");
    var unchecked = ["#chk-agree", "#chk-providers", "#consent", "#time-on", "#include-prefill", "#invite-include-qp", "#invite-include-np", "#invite-idd"];
    for (var j = 0; j < unchecked.length; j++) {
      assert.equal(await page.isChecked(unchecked[j]), false, label + ": " + unchecked[j] + " is unchecked");
    }
    assert.equal(await page.isChecked("#lrp-yes"), true, label + ": Self is Yes");
    assert.equal(await page.isChecked("#method-drawn"), true);
    assert.equal(await page.inputValue("#sign-date"), localToday(), label + ": the date is today");
    assert.equal(await padInk(page, "#signature-pad"), 0, label + ": the client pad is blank");
    assert.equal(await padInk(page, "#lrp-signature-pad"), 0, label + ": the LRP pad is blank");
    assert.equal(await padInk(page, "#qp-signature-pad"), 0, label + ": the QP pad is blank");
    assert.equal(await padInk(page, "#np-signature-pad"), 0, label + ": the NP pad is blank");
    assert.equal(await visible(page, "#qp-handoff-result"), false);
    assert.equal(await visible(page, "#send-actions"), false);
    assert.equal(await visible(page, "#invite-link-result"), false);
    assert.equal(await visible(page, "#back-actions"), false);
    assert.equal(await visible(page, "#qp-actions"), false);
    assert.equal(await visible(page, "#np-actions"), false);
  }

  // Case A, every part filled in and signed, then a new form.
  await typeClient(page);
  await pick(page, ["#chk-agree", "#chk-providers", "#lrp-no", "#consent"]);
  await drawOn(page, "#signature-pad");
  await page.fill("#lrp-name", "Pat Guardian");
  await page.fill("#lrp-relationship", "Parent");
  await drawOn(page, "#lrp-signature-pad");
  await page.fill("#back-phone", "(555) 555-0100");
  await page.fill("#back-email", "someone@example.com");
  await page.click("#back-start");
  await assertEmptyCase("after Back to start");
  await page.click("#go-client");
  await assertEmptyCase("after Create a new form");

  // Case B types only its own name. The stored page carries nothing of case A.
  await page.fill("#sign-name", "Blake Example");
  await page.fill("#full-name", "Blake Example");
  await signClient(page);
  await page.click("#create-qp-link");
  await waitForText(page, "#qp-handoff-status", /QP signing link created/);
  var token = tokenIn(await textOf(page, "#qp-handoff-link"));
  var stored = await storedStage(api, started, token, "client", "isolated-case-b.pdf");
  var words = headerText(stored);
  assert.match(words, /Blake/);
  assert.match(words, /Example/);
  ["Alex", "Sample", "04/02/1990", "M900000000", "REC1001"].forEach(function (bit) {
    assert.equal(words.indexOf(bit), -1, "case B's page carries nothing of case A: " + bit);
  });
  assert.equal((await api.session(token)).agencyName, "", "no agency from case A");
  assert.equal(await imageCount(stored), await imageCount(handoff.clientPdf), "one signature, one printed name and one date: no leftovers from case A");

  // The same through each way of switching cases from the start screen.
  var routes = [["#go-qp", "QP"], ["#go-np", "NP"]];
  await page.click("#back-start");
  for (var r = 0; r < routes.length; r++) {
    await page.click("#go-client");
    await typeClient2(page);
    await page.click("#back-start");
    await page.click(routes[r][0]);
    await page.click("#back-start");
    await assertEmptyCase("through " + routes[r][1]);
  }

  // A manual file is not kept from one case to the next, and a read still in
  // flight when the part of the page is left lands nowhere.
  await page.click("#go-qp");
  await page.setInputFiles("#qp-file", handoff.clientPdf);
  await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  await page.fill("#full-name", "Alex Sample");
  await page.click("#back-start");
  await page.click("#go-client");
  await page.fill("#full-name", "Blake Example");
  await page.click("#back-start");
  await page.click("#go-qp");
  assert.equal(await visible(page, "#sign-form"), false, "the file of the last case is gone");
  assert.equal(await page.inputValue("#full-name"), "");
  assert.equal(await visible(page, "#qp-upload"), true);
  await page.click("#back-start");
  await page.click("#go-np");
  await page.setInputFiles("#np-file", handoff.clientPdf);
  await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  await page.click("#back-start");
  await page.click("#go-np");
  assert.equal(await visible(page, "#sign-form"), false, "the Section III file of the last case is gone");
  await page.context().close();

  // Leaving a link takes its token out of the address and its case out of the page.
  var qp = await openSession(browser, await spareSession(api, started, handoff, "6", "Welliance Care"));
  assert.ok(qp.url().indexOf("#qp=") !== -1);
  await signSectionII(qp, "Jordan Quinn", "formal", "2026-12-22");
  await qp.click("#qp-manual-upload");
  assert.equal(qp.url().indexOf("qp="), -1, "the token left the address: " + qp.url());
  assert.equal(await visible(qp, "#sign-form"), false);
  assert.equal(await visible(qp, "#qp-upload"), true);
  assert.equal(await qp.inputValue("#qp-name"), "");
  assert.equal(await qp.inputValue("#qp-agency"), "");
  assert.equal(await qp.isChecked("#consent"), false);
  await qp.context().close();
}

async function typeClient2(page) {
  await page.fill("#sign-name", "Alex Sample");
  await page.fill("#full-name", "Alex Sample");
  await page.fill("#dob", "1990-04-02");
  await page.fill("#medicaid-id", "M900000000");
  await page.fill("#record-number", "REC1001");
  await page.selectOption("#provider-select", "Welliance Care");
  await pick(page, ["#chk-agree", "#chk-providers", "#consent"]);
  await drawOn(page, "#signature-pad");
}

/* NEW-H2: a manual return message is the generic wording and nothing else. */
async function cleanReturnMessages(browser, started, api, handoff) {
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  // Another client's invitation details are on the start screen.
  await page.click("#go-send");
  await page.fill("#send-phone", "(555) 555-0100");
  await page.check("#include-prefill");
  await page.fill("#prefill-name", "Alex Sample");
  await page.fill("#prefill-dob", "1990-04-02");
  await page.fill("#prefill-mid", "M900000000");
  await page.fill("#prefill-rec", "REC1001");
  await page.click("#go-qp");
  await page.setInputFiles("#qp-file", handoff.clientPdf);
  await page.waitForFunction(function () { return document.getElementById("sign-form").hidden === false; });
  await page.fill("#qp-agency", "Other Care Agency");
  await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
  await page.fill("#qp-send-phone", "(555) 555-0100");
  await page.fill("#qp-send-email", "someone@example.com");
  var attach = await page.evaluate(function () { return window.LinkMessages.ATTACH_TEXT; });
  assert.equal(await page.locator("#qp-link-visible").count(), 0, "no client link is shown with a finished page");
  assert.equal(await page.locator("#qp-copy-link").count(), 0);
  await downloadAs(page, "#qp-both", "clean-return.pdf");
  var sms = await page.getAttribute("#qp-do-sms", "href");
  assert.equal(decodeURIComponent(sms.split("?body=")[1]), attach);
  var mailto = await page.getAttribute("#qp-do-mailto", "href");
  assert.equal(new URLSearchParams(mailto.slice(mailto.indexOf("?") + 1)).get("body"), attach);
  var gmail = new URL(await page.getAttribute("#qp-gmail", "href"));
  assert.equal(gmail.searchParams.get("body"), attach);
  var outlook = new URL(await page.getAttribute("#qp-outlook", "href"));
  assert.equal(outlook.searchParams.get("body"), attach);
  [sms, mailto, gmail.href, outlook.href].forEach(function (href) {
    assertNoClientDetails(decodeURIComponent(href), "return message");
    assert.equal(/https?%3A|http:|#|name=|dob=/.test(decodeURIComponent(href).replace(/^https:\/\/(mail\.google\.com|outlook\.office\.com)[^?]*/, "")), false, "no link or details: " + href);
  });
  await page.context().close();
}

/* NEW-M2: changing what an invitation was made from takes its actions away. */
async function staleInvitations(browser, started, api) {
  var page = await freshPage(browser);
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  await page.click("#go-send");

  // The older send-a-link panel.
  async function prepare() {
    await page.fill("#send-email", "first@example.com");
    await page.fill("#send-phone", "(555) 555-0100");
    await page.click("#send-both");
    await page.check("#send-from-phone");
    await page.click("#send-go");
    await page.locator("#send-actions").waitFor({ state: "visible" });
    assert.match(decodeURIComponent(await page.getAttribute("#do-gmail", "href")), /first@example\.com/);
  }
  var olderChanges = [
    ["#send-email", function () { return page.fill("#send-email", "second@example.com"); }],
    ["#send-phone", function () { return page.fill("#send-phone", "(555) 555-0199"); }],
    ["#include-prefill", function () { return page.check("#include-prefill"); }],
    ["#prefill-name", function () { return page.fill("#prefill-name", "Alex Sample"); }],
    ["#prefill-dob", function () { return page.fill("#prefill-dob", "1990-04-02"); }],
    ["#prefill-mid", function () { return page.fill("#prefill-mid", "M900000000"); }],
    ["#prefill-rec", function () { return page.fill("#prefill-rec", "REC1001"); }],
    ["#prefill-provider", function () { return page.selectOption("#prefill-provider", "Welliance Care"); }],
    ["#send-from-quo", function () { return page.check("#send-from-quo"); }]
  ];
  for (var i = 0; i < olderChanges.length; i++) {
    await prepare();
    await olderChanges[i][1]();
    assert.equal(await visible(page, "#send-actions"), false, olderChanges[i][0] + " removes the prepared actions");
    assert.equal(await page.getAttribute("#do-gmail", "href"), null, olderChanges[i][0] + ": the Gmail action no longer points at the old recipient");
    assert.equal(await page.getAttribute("#do-mailto", "href"), null);
    assert.equal(await page.getAttribute("#do-sms", "href"), null);
  }

  // The one-tap link.
  var oneTap = [
    ["#invite-name", function () { return page.fill("#invite-name", "Someone Else"); }],
    ["#invite-notify-phone", function () { return page.fill("#invite-notify-phone", "+1 743 209 4764"); }],
    ["#invite-notify-email", function () { return page.fill("#invite-notify-email", "other@example.com"); }],
    ["#invite-include-qp", function () { return page.check("#invite-include-qp"); }],
    ["#invite-qp-phone", function () { return page.fill("#invite-qp-phone", "(555) 555-0111"); }],
    ["#invite-include-np", function () { return page.check("#invite-include-np"); }],
    ["#invite-np-phone", function () { return page.fill("#invite-np-phone", "(555) 555-0112"); }],
    ["#invite-agree", function () { return page.uncheck("#invite-agree"); }]
  ];
  for (var k = 0; k < oneTap.length; k++) {
    // Each pass starts from a fresh start screen so the change is the only thing that differs.
    await page.click("#go-client");
    await page.click("#back-start");
    await createInviteOnPage(page, k === 4 ? { qp: true } : k === 6 ? { np: true } : {});
    await oneTap[k][1]();
    assert.equal(await visible(page, "#invite-link-result"), false, oneTap[k][0] + " removes the prepared client link");
    assert.equal(await textOf(page, "#invite-link-visible"), "");
    assert.equal(await page.getAttribute("#invite-text-client", "href"), null);
  }

  // A change while the link is on its way: that link is never shown.
  await page.click("#go-client");
  await page.click("#back-start");
  api.delayMs = 600;
  await page.fill("#invite-name", "Alex Sample");
  await page.click("#invite-create");
  await waitForText(page, "#invite-status", /Creating/);
  await page.fill("#invite-notify-phone", "+1 743 209 4765");
  await page.waitForTimeout(1200);
  api.delayMs = 0;
  assert.equal(await visible(page, "#invite-link-result"), false, "a link made for old values is not shown");
  await page.context().close();
}

/* M6: a completed link stays closed whatever the repeat is answered with. */
async function terminalCompleted(browser, started, api, handoff) {
  var cases = [["4", 404, "This signing link could not be found."], ["5", 429, "Too many requests. Try again later."]];
  for (var i = 0; i < cases.length; i++) {
    var token = cases[i][0].repeat(32);
    var route = "/api/sessions/" + token + "/complete";
    var page = await openSession(browser, await spareSession(api, started, handoff, cases[i][0], "Welliance Care"));
    await signSectionII(page, "Jordan Quinn", "formal", "2026-12-22");
    // After the completed page is up, nothing that signs or saves may show again.
    await page.evaluate(function () {
      window.__reopened = "";
      function shown(id) { return document.getElementById(id).getClientRects().length > 0; }
      new MutationObserver(function () {
        if (!shown("qp-completed-panel")) return;
        ["sign-form", "qp-send", "qp-session-send", "done-actions"].forEach(function (id) {
          if (shown(id)) window.__reopened = (window.__reopened || "") + id + " ";
        });
      }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ["hidden"] });
    });
    var seen = 0;
    var status = cases[i][1];
    var message = cases[i][2];
    await page.route(api.origin + route, function (r) {
      if (r.request().method() !== "POST") return r.continue();
      seen++;
      if (seen === 1) return r.continue();
      return r.fulfill({ status: status, contentType: "application/json", headers: { "Access-Control-Allow-Origin": started.origin }, body: JSON.stringify({ ok: false, error: message }) });
    });
    // The first save lands and its answer is lost. The service then says the link is completed.
    api.dropAnswer = function (call) { return call.method === "POST" && call.path === route; };
    await page.click("#qp-finish-session");
    await page.locator("#qp-completed-panel").waitFor({ state: "visible", timeout: 20000 });
    await page.waitForFunction(function () { return true; });
    await page.waitForTimeout(1500);
    api.dropAnswer = null;
    assert.ok(seen >= 2, status + ": the repeat was asked and refused");
    assert.equal((await api.session(token)).status, "completed");
    var reopened = await page.evaluate(function () { return window.__reopened; });
    assert.equal(reopened, "", "shown again: " + reopened + " / " + status + ": the page never went back to signing");
    assert.equal(await visible(page, "#sign-form"), false);
    assert.equal(await visible(page, "#qp-finish-session"), false);
    assert.equal(await visible(page, "#btn-pdf"), false, "no fallback copy is offered");
    assert.equal(await visible(page, "#qp-completed-panel"), true);
    assert.doesNotMatch(await textOf(page, "#status"), /not saved|not confirmed/);
    await page.context().close();
  }
}

/* Links are read from the #fragment, and the address is cleaned on the way out. */
async function hashTokens(browser, started, api, handoff) {
  var page = await freshPage(browser);
  var url = await spareSession(api, started, handoff, "7", "Welliance Care");
  assert.match(url, /#qp=7{32}$/);
  await page.goto(url, { waitUntil: "networkidle" });
  await waitForText(page, "#qp-session-banner", /Loaded client-signed PDF/);
  assert.equal(await visible(page, "#start-screen"), false);
  assert.ok(page.url().indexOf("#qp=") !== -1);
  // An older ?qp= link still opens.
  var older = await freshPage(browser);
  await older.goto(started.origin + "/index.html?qp=" + "7".repeat(32), { waitUntil: "networkidle" });
  await waitForText(older, "#qp-session-banner", /Loaded client-signed PDF/);
  await older.context().close();
  // A client link and a Section III link that are not ready say so, and show no start screen.
  var notReady = await freshPage(browser);
  await notReady.goto(started.origin + "/index.html#np=" + "7".repeat(32), { waitUntil: "networkidle" });
  await waitForText(notReady, "#qp-session-banner", /not ready for Section III/);
  assert.equal(await visible(notReady, "#start-screen"), false);
  await notReady.context().close();
  await page.context().close();
}

/* Check the download itself, including the signed page inside a merged PCP. */
async function checkStaffPdf(file, count, timestamp, exported) {
  var bytes = fs.readFileSync(file);
  var pdf = await PDFLib.PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), count);
  var text = child.execFileSync("pdftotext", [file, "-"], { encoding: "utf8" }).replace(/\s+/g, " ");
  if (count > 1) {
    assert.ok(text.includes("Synthetic cover"));
    assert.equal(text.includes("Synthetic last page"), count === 3, "only append keeps the old last page");
    var single = await PDFLib.PDFDocument.create();
    single.addPage((await single.copyPages(pdf, [count - 1]))[0]);
    bytes = await single.save();
  }
  var check = await import(pathToFileURL(path.join(WORKER_DIR, "src/pdf-check.js")).href);
  var inspected = await check.inspectPlanPage(bytes, { stage: "client" });
  var footer = inspected.page.marks.filter(function (mark) {
    return mark.kind === "text" && mark.top >= 728 && mark.bottom <= 764;
  });
  assert.equal(footer.length, timestamp ? 1 : 0);
  assert.equal((text.match(/Electronic Signature Audit/g) || []).length, timestamp ? 1 : 0);
  if (timestamp) {
    assert.ok(text.includes("Electronic Signature Audit: " + (exported ? "Exported" : "Client signed")));
    assert.ok(/\d{4}-\d\d-\d\d \d\d:\d\d [AP]M ET/.test(text));
  }
}

async function staffDashboard(browser, started, api) {
  var page = await freshPage(browser);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: started.origin });
  var key = crypto.randomUUID();
  api.env.STAFF_API_KEY = key;
  var toggle = "#staff-timestamp-toggle";
  async function checkToggle(enabled, tab = page) {
    assert.equal(await tab.getAttribute(toggle, "role"), "switch");
    assert.equal(await tab.getAttribute(toggle, "aria-checked"), String(enabled));
    assert.equal(await textOf(tab, toggle), "Timestamp: " + (enabled ? "ON" : "OFF"));
    assert.ok(!(await tab.evaluate(function () { return Object.keys(localStorage); })).includes("pcp_timestamp_enabled"));
  }
  async function refresh(status) {
    var [response] = await Promise.all([
      page.waitForResponse(function (res) {
        return res.request().method() === "GET" && res.url() === api.origin + "/api/staff/sessions";
      }),
      page.click("#staff-connect")
    ]);
    assert.equal(response.status(), status);
  }
  async function copied(links) {
    await page.waitForFunction(async function (expected) {
      var text = await navigator.clipboard.readText();
      return text.trim().split(/\s+/).sort().join("\n") === expected.slice().sort().join("\n");
    }, links);
  }
  async function manualCopy(enabled) {
    await page.reload({ waitUntil: "networkidle" });
    await typeClient(page);
    await signClient(page);
    var file = await downloadFrom(page, "#client-download");
    await checkStaffPdf(file, 1, enabled);
    await page.reload({ waitUntil: "networkidle" });
    await page.click("#go-staff");
    await checkToggle(enabled);
    return file;
  }
  try {
    await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
    await page.click("#go-staff");
    await page.locator("#staff-dashboard").waitFor();
    await checkToggle(false);
    // Ignore a storage event from an older version in a different tab.
    await page.evaluate(function () {
      window.dispatchEvent(new StorageEvent("storage", { key: "pcp_timestamp_enabled", newValue: "true" }));
    });
    await checkToggle(false);
    await page.fill("#staff-key", "incorrect-synthetic-key");
    await refresh(401);
    await waitForText(page, "#staff-status", /key|unauthorized|denied/i);
    assert.equal(await page.locator("#staff-sessions [data-badge]").count(), 0);
    assert.equal(await page.isDisabled("#batch-generate"), true);
    await page.fill("#staff-key", key);
    await refresh(200);
    await page.locator("#staff-disconnect").waitFor();
    assert.ok(await page.evaluate(function (value) {
      return Object.values(sessionStorage).includes(value) && !JSON.stringify(localStorage).includes(value);
    }, key));
    await page.click("#staff-back");
    assert.strictEqual(await page.evaluate(function () { return sessionStorage.getItem("pcp_staff_key"); }), null);
    await page.click("#go-staff");
    assert.equal(await page.inputValue("#staff-key"), "");
    await page.fill("#staff-key", key);
    await refresh(200);
    await page.locator("#staff-disconnect").waitFor();

    await page.click("#staff-batch-tab");
    assert.equal(await page.isDisabled("#batch-sms"), true);
    assert.equal(await page.isChecked("#batch-sms"), false);
    await page.setInputFiles("#batch-file", {
      name: "sample.csv", mimeType: "text/csv", buffer: Buffer.from("Ref,Client Name\nUpload,Alex Sample")
    });
    await waitForText(page, "#batch-status", /Loaded/);
    assert.equal(await page.inputValue('#batch-rows input[name="label"]'), "Upload");
    await page.click("#batch-add");
    await page.locator('#batch-rows input[name="label"]').last().fill("Manual");
    await page.locator('#batch-rows [data-action="remove"]').first().click();
    assert.equal(await page.inputValue('#batch-rows input[name="label"]'), "Manual");
    await page.click("#batch-clear");
    await page.fill("#batch-csv", [
      "Label/Ref,Client Name,DOB,Medicaid ID,Record #,PCP Date,Agency,Client Phone,Include QP,QP Phone,Include NP,NP Phone",
      "Run-A,Alex Sample,1990-04-02,M900000000,REC1001,2026-12-22,Sample Agency,+15555550100,yes,+15555550101,no,",
      "Run-B,Casey Sample,1991-04-03,M900000001,REC1002,2026-12-23,Sample Agency,+15555550102,no,,no,"
    ].join("\n"));
    await page.click("#batch-import");
    assert.equal(await page.locator("#batch-rows tr").count(), 2);
    await page.click("#batch-generate");
    var copyButtons = page.locator('#batch-results tr [data-action="copy"]');
    await copyButtons.nth(1).waitFor();
    var batches = posts(api, "/api/staff/batch-invites");
    assert.equal(batches.length, 1);
    assert.equal(batches[0].json.sendSms, false);
    assert.equal(batches[0].json.items.length, 2);
    var results = batches[0].answer.results;
    assert.equal(results.length, 2);
    var links = results.map(function (result) {
      assert.ok(result.ok && /^[A-Za-z0-9_-]{24,64}$/.test(result.token));
      assert.ok(result.clientUrl === started.origin + "/index.html#client=" + result.token);
      return result.clientUrl;
    });
    assert.ok(links[0] !== links[1]);
    await copyButtons.first().click();
    await copied([links[0]]);
    await page.click("#batch-copy-all");
    await copied(links);

    // A real client submission changes which signing link the row offers.
    var client = await clientOpensLink(browser, links[0]);
    assert.equal(await visible(client, "#go-staff"), false);
    assert.equal(await visible(client, "#staff-dashboard"), false);
    await clientSubmits(client);
    assert.equal(await visible(client, "#next-handoff"), false, "client link: no manual Send the Section II link panel");
    var qpLink = started.origin + "/index.html#qp=" + tokenIn(links[0], "client");
    await client.context().close();
    await page.bringToFront();
    await page.click("#staff-sessions-tab");
    await refresh(200);
    var signed = '#staff-sessions [data-badge="Waiting on QP"]:has-text("Run-A") ';
    var sent = '#staff-sessions [data-badge="Sent"]:has-text("Run-B") ';
    await page.click(signed + '[data-action="copy"]');
    await copied([qpLink]);
    var route = "/api/staff/sessions/" + results[1].token;
    for (var paused of [true, false]) {
      await page.click(sent + '[data-action="pause"]');
      await page.locator(sent + '[data-action="pause"]').filter({ hasText: paused ? /Resume/i : /Pause/i }).waitFor();
      assert.equal(posts(api, route + "/reminders").pop().json.paused, paused);
    }
    await page.click(sent + '[data-action="remind"]');
    await waitForText(page, "#staff-status", /SMS.*(?:off|disabled|not configured|not enabled|unavailable)/i);
    assert.deepEqual(posts(api, route + "/remind").map(function (call) { return call.status; }), [501]);
    page.once("dialog", function (dialog) { return dialog.dismiss(); });
    await page.click(sent + '[data-action="revoke"]');
    assert.equal(posts(api, route + "/revoke").length, 0);
    page.once("dialog", function (dialog) { return dialog.accept(); });
    await page.click(sent + '[data-action="revoke"]');
    var revoked = page.locator('#staff-sessions [data-badge="Revoked"]:has-text("Run-B")');
    await revoked.waitFor();
    assert.equal(posts(api, route + "/revoke").length, 1);
    await page.click('#staff-filters [data-filter="expired"]');
    assert.ok(await revoked.isVisible());
    assert.equal(await visible(page, signed), false);
    await page.click('#staff-filters [data-filter="open"]');
    assert.equal(await revoked.isVisible(), false);

    var full = await PDFLib.PDFDocument.create();
    full.addPage().drawText("Synthetic cover");
    var cover = { name: "cover.pdf", mimeType: "application/pdf", buffer: Buffer.from(await full.save()) };
    full.addPage().drawText("Synthetic last page");
    var input = { name: "sample-pcp.pdf", mimeType: "application/pdf", buffer: Buffer.from(await full.save()) };
    var original = await api.clientPdf(results[0].token);
    for (var enabled of [false, true]) {
      if (enabled) await page.click(toggle);
      await checkToggle(enabled);
      var copy = await downloadFrom(page, signed + '[data-action="download"]');
      await checkStaffPdf(copy, 1, enabled);
      if (!enabled) assert.ok(original.equals(fs.readFileSync(copy)));
      await page.click(signed + '[data-action="merge"]');
      await page.locator("#merge-source").waitFor();
      assert.match(await textOf(page, "#merge-source"), /Run-A/);
      assert.equal(await textOf(page, "#merge-timestamp"), await textOf(page, toggle));
      assert.equal(await page.inputValue("#merge-mode"), "auto");
      await page.setInputFiles("#merge-full", input);
      await checkStaffPdf(await downloadFrom(page, "#merge-download"), 2, enabled);
      assert.match(await textOf(page, "#merge-status"), /Replaced page 2 of 2/);
      await page.click("#staff-sessions-tab");
    }
    assert.ok(original.equals(await api.clientPdf(results[0].token)), "downloads leave the stored copy untouched");

    // The completed row uses both server signing instants for its audit line.
    var qp = await openSession(browser, qpLink);
    await signSectionII(qp, "Jordan Quinn", "formal", "2026-12-23");
    await qp.click("#qp-finish-session");
    await qp.locator("#qp-completed-panel").waitFor();
    await qp.context().close();
    await refresh(200);
    await page.click('#staff-filters [data-filter="completed"]');
    var dual = await downloadFrom(page, '#staff-sessions [data-badge="Completed"]:has-text("Run-A") [data-action="download"]');
    var audit = require("../form-stamp.js").formatAuditTimestamp(await api.session(results[0].token));
    assert.match(audit, /Client signed .* \| QP signed /);
    assert.ok(child.execFileSync("pdftotext", [dual, "-"], { encoding: "utf8" }).replace(/\s+/g, " ").includes(audit));

    // The same tab remembers ON across reloads. A new tab sharing the
    // browser context starts OFF and cannot change the first tab's setting.
    assert.equal(await page.evaluate(function () { return sessionStorage.getItem("pcp_timestamp_enabled"); }), "true");
    // window.open can clone sessionStorage, including the connected staff key.
    var [otherTab] = await Promise.all([
      page.waitForEvent("popup"),
      page.evaluate(function () { window.open(location.href); })
    ]);
    await otherTab.click("#go-staff");
    await checkToggle(false, otherTab);
    assert.equal(await otherTab.inputValue("#staff-key"), "");
    var stampedCopy = await manualCopy(true);
    await page.click(toggle);
    await checkToggle(false);
    assert.equal(await page.evaluate(function () { return sessionStorage.getItem("pcp_timestamp_enabled"); }), "false");
    await otherTab.click(toggle);
    await checkToggle(true, otherTab);
    await checkToggle(false);
    await otherTab.close();
    var localCopy = await manualCopy(false);
    await page.click("#staff-disconnect");
    assert.ok(await page.evaluate(function (value) { return !Object.values(sessionStorage).includes(value); }, key));
    var callsBeforeMerge = api.calls.length;
    await page.click("#staff-merge-tab");
    assert.equal(await page.inputValue("#merge-mode"), "auto");
    await page.setInputFiles("#merge-full", cover);
    await page.setInputFiles("#merge-signed", stampedCopy);
    await checkStaffPdf(await downloadFrom(page, "#merge-download"), 2, false);
    assert.match(await textOf(page, "#merge-status"), /Appended as page 2/);
    await page.setInputFiles("#merge-full", input);
    await page.selectOption("#merge-mode", "replace_last");
    await checkStaffPdf(await downloadFrom(page, "#merge-download"), 2, false);
    assert.match(await textOf(page, "#merge-status"), /Replaced page 2 of 2/);
    await page.selectOption("#merge-mode", "append");
    await checkStaffPdf(await downloadFrom(page, "#merge-download"), 3, false);
    assert.match(await textOf(page, "#merge-status"), /Appended as page 3/);
    await page.setInputFiles("#merge-signed", localCopy);
    await page.click(toggle);
    await checkStaffPdf(await downloadFrom(page, "#merge-download"), 3, true, true);
    await page.click("#merge-clear");
    assert.equal(await page.inputValue("#merge-mode"), "auto");
    assert.equal(api.calls.length, callsBeforeMerge, "standalone merges keep both PDFs on this device");
    assert.ok(!api.calls.some(function (call) { return call.path.includes(key); }));
    assert.ok(!started.hits.some(function (hit) { return hit.includes(key); }));
  } finally {
    delete api.env.STAFF_API_KEY;
    await page.context().close();
  }
}

/* CEO-467: the staff dashboard's Ready to Send section. Staged forms are listed
   with GET only; a form is released by a press on its own row, never with a text,
   and the released client link opens with the CEO-466 header lock. Synthetic data only. */
async function readyToSend(browser, started, api) {
  var STAGED = "Staged — Not Sent Yet";
  var key = crypto.randomUUID();
  api.env.STAFF_API_KEY = key;
  var page = await freshPage(browser);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: started.origin });
  async function stage(fields) {
    var res = await fetch(api.origin + "/api/staff/staged-sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(fields)
    });
    var body = await res.json();
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(body.status, "staged");
    assert.equal(body.badge, STAGED);
    assert.equal(body.sent, false);
    return body.id;
  }
  function card(id) { return '#staff-ready-list [data-ready-id="' + id + '"] '; }
  // A released or removed form keeps its place, with its buttons off, until the next Refresh press.
  function done(id) { return '#staff-ready-list [data-ready-done="' + id + '"] '; }
  async function assertKept(id, badge) {
    await page.locator(done(id)).waitFor();
    assert.equal(await page.locator(done(id) + ".staff-badge").textContent(), badge);
    assert.equal(await page.locator(done(id) + "button").count(), 3);
    assert.equal(await page.locator(done(id) + "button:disabled").count(), 3, "a " + badge + " card has no working button");
  }
  // Ready to Send presses are ignored for a moment after the screen changes; a deliberate press waits that out.
  async function press(selector) {
    await page.locator("#staff-ready-list:not([data-settling])").waitFor();
    await page.click(selector);
  }
  async function centre(selector) {
    var box = await page.locator(selector).boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
  function under(point) {
    return page.evaluate(function (p) {
      var el = document.elementFromPoint(p.x, p.y);
      var card = el && el.closest(".ready-card");
      return { action: el && el.dataset ? el.dataset.action || "" : "", disabled: Boolean(el && el.disabled),
        id: card ? card.dataset.readyId || "" : "", done: card ? card.dataset.readyDone || "" : "" };
    }, point);
  }
  // The browser's own CORS preflight (OPTIONS) releases nothing and is not a press; every other method counts.
  function sendCalls() {
    return api.calls.filter(function (c) { return c.method !== "GET" && c.method !== "OPTIONS" && /\/api\/staff\/staged-sessions\/[^/]+\/(send|discard)$/.test(c.path); });
  }
  async function clipboard() {
    return page.evaluate(function () { return navigator.clipboard.readText(); });
  }
  async function staffRows() {
    var res = await fetch(api.origin + "/api/staff/sessions", { headers: { Authorization: "Bearer " + key } });
    return (await res.json()).sessions;
  }
  try {
    var alex = await stage({
      name: "Alex Sample", dob: "1990-01-15", medicaidId: "999999999A", recordNumber: "TEST-0001",
      provider: "Sample Provider", clientPhone: "5555550100"
    });
    var casey = await stage({
      name: "Casey Sample", dob: "1985-07-04", medicaidId: "999999998B", recordNumber: "TEST-0002", provider: "Sample Provider"
    });
    // A name that would be markup if it were ever written as HTML.
    var riley = await stage({ name: 'Riley <b class="x">Sample</b>', recordNumber: "TEST-0003", provider: "Sample Provider" });
    for (var id of [alex, casey, riley]) assert.equal((await api.session(id)).status, "staged");
    // The staff list from the Worker: staged rows carry the staged badge and no link.
    (await staffRows()).filter(function (s) { return s.status === "staged"; }).forEach(function (s) {
      assert.equal(s.badge, STAGED);
      assert.deepEqual([s.clientUrl, s.qpUrl, s.npUrl, s.activeUrl], [null, null, null, null]);
    });
    var before = api.calls.length;

    await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
    await page.click("#go-staff");
    await page.locator("#staff-dashboard").waitFor();
    assert.equal(await visible(page, "#staff-ready"), false, "hidden until staff connect");
    assert.equal(api.calls.length, before, "opening the dashboard asks the service for nothing");
    await page.fill("#staff-key", key);
    await page.click("#staff-connect");
    await page.locator(card(alex)).waitFor();
    assert.equal(await visible(page, "#staff-ready"), true);
    assert.match(await textOf(page, "#staff-ready-title"), /^Ready to Send 3$/);
    assert.equal(await page.locator("#staff-ready-list [data-ready-id]").count(), 3);
    var words = await textOf(page, card(alex));
    ["Alex Sample", STAGED, "01/15/1990", "999999999A", "TEST-0001", "Sample Provider", "Client phoneOn file"].forEach(function (bit) {
      assert.ok(words.indexOf(bit) !== -1, "the Ready to Send card shows " + bit + ": " + words);
    });
    assert.match(words, /Staged ?[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M ET/, "staged time in Eastern Time: " + words);
    assert.ok(words.indexOf("5555550100") === -1, "the phone number itself is not shown");
    assert.match(await textOf(page, card(casey)), /Client phone ?Not on file/);
    // Server text is written as text, never as markup.
    assert.match(await textOf(page, card(riley)), /Riley <b class="x">Sample<\/b>/);
    assert.equal(await page.locator("#staff-ready b, #staff-sessions b").count(), 0);
    for (var action of ["ready-copy", "ready-send", "ready-remove"]) {
      assert.equal(await page.locator(card(alex) + '[data-action="' + action + '"]').count(), 1, action);
    }
    assert.equal(await visible(page, "#staff-ready-released"), false, "no link is shown before a release");

    // The Sessions list: a staged row is never "Sent", and offers no link or reminder.
    var rows = await staffRows();
    function count(badge) { return rows.filter(function (s) { return s.badge === badge; }).length; }
    assert.equal(count(STAGED), 3);
    var stagedRows = '#staff-sessions [data-badge="' + STAGED + '"]';
    assert.equal(await page.locator(stagedRows).count(), 3, "every staged row carries the staged badge");
    assert.equal(await page.locator('#staff-sessions [data-badge="Sent"]').count(), count("Sent"), "no staged row reads Sent");
    assert.equal(await page.locator(stagedRows + " .staff-badge").first().textContent(), STAGED);
    assert.equal(await page.locator(stagedRows + ' :is([data-action="copy"], [data-action="remind"], [data-action="pause"], [data-action="download"], a)').count(), 0);
    assert.equal(await page.locator(stagedRows + ' [data-action="revoke"]').count(), 3, "Revoke stays");
    assert.ok((await page.locator("#staff-dashboard").innerHTML()).indexOf("#client=") === -1, "no signing link anywhere before a release");

    // Loading and refreshing only list: GET, nothing else, and nothing is released.
    await Promise.all([
      page.waitForResponse(function (res) { return res.url() === api.origin + "/api/staff/staged-sessions" && res.request().method() === "GET"; }),
      page.click("#staff-ready-refresh")
    ]);
    await waitForText(page, "#staff-ready-status", /3 forms waiting to send/);
    var loaded = api.calls.slice(before);
    assert.ok(loaded.length >= 4);
    loaded.forEach(function (c) {
      assert.ok(c.method === "GET" || c.method === "OPTIONS", "listing only: " + c.method + " " + c.path);
      assert.ok(["/api/staff/sessions", "/api/staff/staged-sessions"].indexOf(c.path) !== -1, c.path);
    });
    assert.equal(sendCalls().length, 0, "no send on load or refresh");
    for (var id2 of [alex, casey, riley]) assert.equal((await api.session(id2)).status, "staged");

    // Usable on a phone: cards stack, nothing runs off the side, buttons are 44px tall or more.
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await fitsScreen(page), true, "fits a phone screen");
    var sizes = await page.evaluate(function () {
      // The Copy button in the released-link panel is hidden until a release; it is measured after one, below.
      var buttons = Array.prototype.filter.call(document.querySelectorAll("#staff-ready button"), function (b) {
        return !b.closest("[hidden]");
      });
      return buttons.map(function (b) { return b.getBoundingClientRect().height; });
    });
    assert.ok(sizes.length >= 10);
    sizes.forEach(function (h) { assert.ok(h >= 44, "button height " + h); });
    var stacked = await page.evaluate(function (sel) {
      var el = document.querySelector(sel);
      var info = el.children[0].getBoundingClientRect();
      var actions = el.children[1].getBoundingClientRect();
      return actions.top >= info.bottom;
    }, card(alex).trim());
    assert.equal(stacked, true, "the buttons sit under the details on a narrow screen");
    await page.setViewportSize(VIEW);

    // Send Now, cancelled: the question names the client, and nothing is asked of the service.
    var asked = [];
    page.once("dialog", function (dialog) { asked.push(dialog.message()); return dialog.dismiss(); });
    var quiet = api.calls.length;
    await press(card(alex) + '[data-action="ready-send"]');
    assert.deepEqual(asked, ["Release the signing link for Alex Sample? Nothing is texted; you will get the link to send yourself."]);
    await page.waitForTimeout(300);
    assert.equal(api.calls.length, quiet, "a cancelled Send Now makes no request");
    assert.equal((await api.session(alex)).status, "staged");
    assert.equal(await visible(page, "#staff-ready-released"), false);
    assert.equal(await page.locator(card(alex)).count(), 1);

    // Copy Link: released without a text, the link is copied and shown.
    var alexLink = started.origin + "/index.html#client=" + alex;
    api.delayMs = 400;
    await press(card(alex) + '[data-action="ready-copy"]');
    await page.waitForFunction(function (sel) {
      var buttons = document.querySelectorAll(sel + " button");
      return buttons.length === 3 && Array.prototype.every.call(buttons, function (b) { return b.disabled; });
    }, card(alex).trim());
    assert.equal(await page.evaluate(function () { return document.getElementById("staff-dashboard").inert; }), true, "no second press while it is in flight");
    api.delayMs = 0;
    await waitForText(page, "#staff-ready-status", /^Released — link copied\. Not texted\.$/);
    assert.equal(await visible(page, "#staff-ready-link"), true);
    assert.equal(await page.inputValue("#staff-ready-link"), alexLink);
    assert.equal(await page.getAttribute("#staff-ready-link", "readonly"), "");
    assert.equal(await textOf(page, "#staff-ready-link-label"), "Signing link for Alex Sample");
    assert.equal(await clipboard(), alexLink);
    var sends = sendCalls();
    assert.equal(sends.length, 1, "one press, one request");
    assert.equal(sends[0].path, "/api/staff/staged-sessions/" + alex + "/send");
    assert.deepEqual(sends[0].json, {}, "the body is {}: no sendSms");
    assert.equal(sends[0].status, 200);
    assert.equal(sends[0].answer.status, "awaiting_client");
    assert.equal(sends[0].answer.headerLocked, true);
    assert.deepEqual(sends[0].answer.sms, { requested: false, sent: false, reason: "not_requested" });
    var released = await api.session(alex);
    assert.equal(released.status, "awaiting_client");
    assert.equal(released.nextReminderAt == null, true, "no automatic reminder");
    // Both lists were read again.
    await page.locator(card(alex)).waitFor({ state: "detached" });
    await assertKept(alex, "Released");
    assert.match(await textOf(page, "#staff-ready-title"), /^Ready to Send 2$/);
    assert.equal(await page.locator("#staff-ready-list [data-ready-id]").count(), 2);
    assert.equal(await page.locator(stagedRows).count(), 2);
    assert.equal(await page.locator('#staff-sessions [data-badge="Sent"]').count(), count("Sent") + 1, "the released form now reads Sent");

    // The released link is a client link with the CEO-466 header lock.
    var client = await clientOpensLink(browser, alexLink);
    await assertHeadersLocked(client, "released staged link");
    assert.equal(await client.inputValue("#full-name"), "Alex Sample");
    assert.equal(await client.inputValue("#dob"), "1990-01-15");
    assert.equal(await client.inputValue("#medicaid-id"), "999999999A");
    assert.equal(await client.inputValue("#record-number"), "TEST-0001");
    assert.equal(await client.inputValue("#provider-name"), "Sample Provider");
    assert.equal(await textOf(client, "#sign-name-label"), "Print Name");
    assert.equal(await client.inputValue("#sign-name"), "Alex Sample");
    assert.equal(await client.isEditable("#sign-name"), false, "a pre-filled Print Name is read-only");
    assert.equal(await visible(client, "#go-staff"), false);
    assert.equal(await visible(client, "#staff-dashboard"), false);
    await client.context().close();
    await page.bringToFront();

    // Send Now, confirmed: released without a text; the link is shown with a Copy button, not copied for them.
    var caseyLink = started.origin + "/index.html#client=" + casey;
    page.once("dialog", function (dialog) { asked.push(dialog.message()); return dialog.accept(); });
    await press(card(casey) + '[data-action="ready-send"]');
    await waitForText(page, "#staff-ready-status", /^Released\. Not texted — send the link yourself when ready\.$/);
    assert.match(asked[1], /^Release the signing link for Casey Sample\?/);
    assert.equal(await page.inputValue("#staff-ready-link"), caseyLink);
    assert.equal(await textOf(page, "#staff-ready-link-label"), "Signing link for Casey Sample");
    await assertKept(casey, "Released");
    assert.equal(await clipboard(), alexLink, "Send Now does not copy on its own");
    assert.ok(await page.evaluate(function () {
      return document.getElementById("staff-ready-copy").getBoundingClientRect().height >= 44;
    }), "the released-link Copy button is 44px tall or more");
    await page.click("#staff-ready-copy");
    await page.waitForFunction(async function (expected) { return (await navigator.clipboard.readText()) === expected; }, caseyLink);
    await waitForText(page, "#staff-ready-status", /Link copied\. Not texted\./);
    assert.equal((await api.session(casey)).status, "awaiting_client");

    // Remove: asks first, then discards. Nothing is released.
    page.once("dialog", function (dialog) { return dialog.dismiss(); });
    await press(card(riley) + '[data-action="ready-remove"]');
    await page.waitForTimeout(300);
    assert.equal(sendCalls().length, 2, "a cancelled Remove makes no request");
    page.once("dialog", function (dialog) { return dialog.accept(); });
    await press(card(riley) + '[data-action="ready-remove"]');
    await waitForText(page, "#staff-ready-status", /^Removed\. Nothing was sent\.$/);
    await assertKept(riley, "Removed");
    assert.equal(await visible(page, "#staff-ready-released"), false, "a removal takes the last client's link off the screen");
    assert.equal(await page.inputValue("#staff-ready-link"), "");
    assert.match(await textOf(page, "#staff-ready-title"), /^Ready to Send 0$/);
    assert.equal(await page.locator("#staff-ready-list [data-ready-id]").count(), 0);
    // The kept cards go at the next Refresh press.
    await page.click("#staff-ready-refresh");
    await waitForText(page, "#staff-ready-list", /^No forms waiting to send\.$/);
    assert.equal(await page.locator("#staff-ready-list .ready-card").count(), 0);
    // The service keeps a discarded form only as a revoked record: never released, and nothing that names the client.
    var discarded = await api.session(riley);
    assert.equal(discarded.status, "revoked", "the discarded form is revoked");
    assert.equal(discarded.releasedAt == null, true, "a discarded form was never released");
    ["Riley", "TEST-0003", "prefill", "recipients"].forEach(function (bit) {
      assert.ok(JSON.stringify(discarded).indexOf(bit) === -1, "a discarded form keeps no " + bit);
    });

    // An error lands in the section's own status line.
    var gone = await stage({ name: "Jordan Sample", recordNumber: "TEST-0004", provider: "Sample Provider" });
    await page.click("#staff-ready-refresh");
    await page.locator(card(gone)).waitFor();
    // First put another client's link on the screen: a failed release must not leave it there to copy.
    var morgan = await stage({ name: "Morgan Sample", recordNumber: "TEST-0005", provider: "Sample Provider" });
    var morganLink = started.origin + "/index.html#client=" + morgan;
    await page.click("#staff-ready-refresh");
    await page.locator(card(gone)).waitFor();
    await press(card(morgan) + '[data-action="ready-copy"]');
    await waitForText(page, "#staff-ready-status", /^Released — link copied\. Not texted\.$/);
    assert.equal(await page.inputValue("#staff-ready-link"), morganLink);
    assert.equal(await clipboard(), morganLink);
    var away = await fetch(api.origin + "/api/staff/staged-sessions/" + gone + "/discard", {
      method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: "{}"
    });
    assert.equal(away.status, 200);
    await press(card(gone) + '[data-action="ready-copy"]');
    await page.waitForFunction(function () { return /\berror\b/.test(document.getElementById("staff-ready-status").className); });
    assert.notEqual(await textOf(page, "#staff-ready-status"), "");
    assert.equal(await page.inputValue("#staff-ready-link"), "", "a failed release leaves no earlier link to copy");
    assert.equal(await visible(page, "#staff-ready-released"), false, "a failed release hides the link panel");
    assert.ok((await page.locator("#staff-ready").innerHTML()).indexOf("#client=") === -1, "no signing link is left in Ready to Send");
    assert.equal(await clipboard(), morganLink, "a failed release copies nothing");
    assert.equal(await page.isDisabled(card(gone) + '[data-action="ready-copy"]'), false, "the row can be tried again");

    // A real double-click on Copy Link, with fast answers, releases one form only: the card
    // stays under the pointer with its buttons off, and no other client's button moves there.
    var dana = await stage({ name: "Dana Sample", recordNumber: "TEST-0006", provider: "Sample Provider" });
    var evan = await stage({ name: "Evan Sample", recordNumber: "TEST-0007", provider: "Sample Provider" });
    var frankie = await stage({ name: "Frankie Sample", recordNumber: "TEST-0008", provider: "Sample Provider" });
    await page.click("#staff-ready-refresh");
    await page.locator(card(frankie)).waitFor();
    await page.locator("#staff-ready-list:not([data-settling])").waitFor();
    var order = await page.locator("#staff-ready-list [data-ready-id]").evaluateAll(function (cards) {
      return cards.map(function (c) { return c.dataset.readyId; });
    });
    var trio = order.filter(function (id) { return [dana, evan, frankie].indexOf(id) !== -1; });
    assert.equal(trio.length, 3);
    // The first of the three: before the fix the next card slid up under the pointer.
    var first = trio[0];
    var others = trio.slice(1);
    var firstLink = started.origin + "/index.html#client=" + first;
    function releasesOf(ids) {
      return sendCalls().filter(function (c) { return ids.some(function (id) { return c.path.indexOf("/" + id + "/") !== -1; }); });
    }
    await page.locator(card(first) + '[data-action="ready-copy"]').scrollIntoViewIfNeeded();
    var spot = await centre(card(first) + '[data-action="ready-copy"]');
    assert.deepEqual(await under(spot), { action: "ready-copy", disabled: false, id: first, done: "" });
    await page.mouse.dblclick(spot.x, spot.y);
    await waitForText(page, "#staff-ready-status", /^Released — link copied\. Not texted\.$/);
    await assertKept(first, "Released");
    assert.deepEqual(await under(spot), { action: "ready-copy", disabled: true, id: "", done: first },
      "the released card is still under the pointer, with its button off");
    // A third and fourth press at the same spot, right away and after the guard, release nothing more.
    await page.mouse.click(spot.x, spot.y);
    await page.waitForTimeout(900);
    await page.mouse.click(spot.x, spot.y);
    await page.waitForTimeout(300);
    assert.equal(releasesOf(trio).length, 1, "a double-click releases exactly one form");
    assert.equal(releasesOf([first]).length, 1);
    assert.deepEqual(releasesOf(trio)[0].json, {});
    assert.equal((await api.session(first)).status, "awaiting_client");
    for (var other of others) {
      assert.equal((await api.session(other)).status, "staged", "the other forms are still staged");
      assert.equal((await api.session(other)).releasedAt == null, true);
      assert.equal(await page.locator(card(other)).count(), 1);
    }
    assert.equal(await page.inputValue("#staff-ready-link"), firstLink);
    assert.equal(await clipboard(), firstLink);

    // A press that lands the moment the controls come back (the second half of a slow double-click)
    // is ignored, wherever it lands.
    var next = others[0];
    var last = others[1];
    await page.locator("#staff-ready-list:not([data-settling])").waitFor();
    await page.locator(card(next) + '[data-action="ready-copy"]').scrollIntoViewIfNeeded();
    var spot2 = await centre(card(next) + '[data-action="ready-copy"]');
    await page.mouse.click(spot2.x, spot2.y);
    await waitForText(page, "#staff-ready-status", /^Released — link copied\. Not texted\.$/);
    await page.locator(done(next)).waitFor();
    var spot3 = await centre(card(last) + '[data-action="ready-copy"]');
    await page.mouse.click(spot3.x, spot3.y);
    await page.waitForTimeout(300);
    assert.equal(releasesOf([last]).length, 0, "a press inside the guard window releases nothing");
    assert.equal((await api.session(last)).status, "staged");
    assert.equal(releasesOf([next]).length, 1);

    // A press that began somewhere else (pointer down off the button) is not a press on this button.
    await page.locator("#staff-ready-list:not([data-settling])").waitFor();
    spot3 = await centre(card(last) + '[data-action="ready-copy"]');
    await page.evaluate(function (sel) {
      var button = document.querySelector(sel);
      document.getElementById("staff-ready-title").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
    }, card(last).trim() + ' [data-action="ready-copy"]');
    await page.waitForTimeout(300);
    assert.equal(releasesOf([last]).length, 0, "a press begun elsewhere, or a second click, releases nothing");
    assert.equal((await api.session(last)).status, "staged");

    // A card that is out of date: the form was released (and here signed) somewhere else first.
    // The page says so, copies nothing, and does not call it newly released.
    var stale = await fetch(api.origin + "/api/staff/staged-sessions/" + last + "/send", {
      method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: "{}"
    });
    assert.equal(stale.status, 200);
    var lastLink = started.origin + "/index.html#client=" + last;
    await press(card(last) + '[data-action="ready-copy"]');
    await waitForText(page, "#staff-ready-status", /^This form was already released earlier\. Not texted\. Link shown below\.$/);
    assert.ok(!/\bok\b|\berror\b/.test(await page.getAttribute("#staff-ready-status", "class")), "not shown as a new release");
    await assertKept(last, "Already released");
    assert.equal(await page.inputValue("#staff-ready-link"), lastLink);
    assert.equal(await clipboard(), started.origin + "/index.html#client=" + next, "an already released link is not copied on its own");

    // Out of date and already signed: no link is offered, nothing is copied, and it is not called released.
    var harper = await stage({ name: "Harper Sample", recordNumber: "TEST-0009", provider: "Sample Provider" });
    await page.click("#staff-ready-refresh");
    await page.locator(card(harper)).waitFor();
    var harperSend = api.origin + "/api/staff/staged-sessions/" + harper + "/send";
    var posted = [];
    await page.route(harperSend, function (route) {
      if (route.request().method() !== "POST") return route.continue();
      posted.push(route.request().postData());
      return route.fulfill({
        status: 200,
        headers: { "Access-Control-Allow-Origin": started.origin, "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: true, id: harper, status: "awaiting_qp", released: true, alreadyReleased: true,
          releasedAt: new Date().toISOString(), clientUrl: started.origin + "/index.html#client=" + harper, headerLocked: true,
          sms: { requested: false, sent: false, reason: "not_requested" }
        })
      });
    });
    await press(card(harper) + '[data-action="ready-copy"]');
    await waitForText(page, "#staff-ready-status", /^This form was already released earlier and the client has already signed\. Nothing was released or texted now\./);
    await page.unroute(harperSend);
    assert.deepEqual(posted, ["{}"], "the body is {} here too");
    assert.ok(!/\bok\b/.test(await page.getAttribute("#staff-ready-status", "class")));
    assert.equal(await visible(page, "#staff-ready-released"), false, "no link is offered for a form the client already signed");
    assert.equal(await page.inputValue("#staff-ready-link"), "");
    assert.equal(await clipboard(), started.origin + "/index.html#client=" + next, "nothing is copied");
    assert.equal((await api.session(harper)).status, "staged", "the service was not asked: this form is still staged");

    // From the first page load to the last press: the page never asked for a text.
    var all = sendCalls();
    assert.deepEqual(all.map(function (c) { return c.path.split("/").pop(); }),
      ["send", "send", "discard", "send", "discard", "send", "send", "send", "send", "send"]);
    all.forEach(function (c) {
      // Exactly {}: a missing body would not do.
      assert.deepEqual(c.json, {}, c.path + " body " + JSON.stringify(c.json));
      assert.ok(!c.answer || !c.answer.sms || c.answer.sms.requested === false, "no text was requested");
    });
    assert.ok(!api.calls.slice(before).some(function (c) { return JSON.stringify(c.json || {}).indexOf("sendSms") !== -1; }));
    assert.ok(!api.calls.slice(before).some(function (c) { return /\/(sms|remind)$/.test(c.path); }), "no text or reminder route was called");
    // Disconnecting takes the released link off the screen.
    await page.click("#staff-disconnect");
    assert.equal(await visible(page, "#staff-ready"), false);
    assert.equal(await page.inputValue("#staff-ready-link"), "");
    assert.equal(await page.locator("#staff-ready-list .ready-card").count(), 0);

    // The once-a-minute background refresh only lists: GET, and nothing is released.
    var timed = await freshPage(browser);
    try {
      await timed.clock.install();
      await timed.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
      await timed.click("#go-staff");
      await timed.fill("#staff-key", key);
      await timed.click("#staff-connect");
      await timed.locator(card(harper)).waitFor();
      assert.equal((await api.session(harper)).status, "staged");
      // A form staged after the page loaded: only the background refresh can bring it in.
      var indy = await stage({ name: "Indy Sample", recordNumber: "TEST-0010", provider: "Sample Provider" });
      var mark = api.calls.length;
      await timed.clock.fastForward(61000);
      await timed.locator(card(indy)).waitFor();
      await timed.clock.fastForward(61000);
      await timed.waitForTimeout(500);
      var polled = api.calls.slice(mark);
      var lists = polled.filter(function (c) { return c.method === "GET"; }).map(function (c) { return c.path; });
      assert.ok(lists.filter(function (path) { return path === "/api/staff/staged-sessions"; }).length >= 2, "the queue was read on each tick: " + lists);
      assert.ok(lists.filter(function (path) { return path === "/api/staff/sessions"; }).length >= 2);
      polled.forEach(function (c) {
        assert.ok(c.method === "GET" || c.method === "OPTIONS", "the background refresh only lists: " + c.method + " " + c.path);
        assert.ok(["/api/staff/sessions", "/api/staff/staged-sessions"].indexOf(c.path) !== -1, c.path);
      });
      for (var waitingId of [harper, indy]) {
        var still = await api.session(waitingId);
        assert.equal(still.status, "staged", "the background refresh releases nothing");
        assert.equal(still.releasedAt == null, true);
      }
      assert.equal(await visible(timed, "#staff-ready-released"), false);
      assert.equal(await timed.locator("#staff-ready-list [data-ready-id] button:disabled").count(), 0);
    } finally {
      await timed.context().close();
    }
    assert.ok(!api.calls.some(function (call) { return call.path.includes(key); }));
  } finally {
    api.delayMs = 0;
    delete api.env.STAFF_API_KEY;
    await page.context().close();
  }
}

/* PCP_ONLY=name,name runs just those scenarios after the shared setup, for
   a quick look at one of them. Unset, as in npm test, everything runs. */
var ONLY = process.env.PCP_ONLY ? process.env.PCP_ONLY.split(",") : null;
/* PCP_KEEP_GOING=1 runs every wanted scenario even after one fails, and
   lists the failures at the end. Without it the first failure stops the run. */
var KEEP_GOING = !!process.env.PCP_KEEP_GOING;
var failed = [];
function wanted(name) {
  return !ONLY || ONLY.indexOf(name) !== -1;
}
/* Mapping fix 2026-12-24: QP and NP dates start on the date the client signed,
   and a QP or NP who signed with "Type and adopt" on this device finds their
   own staff details filled in next time. */
async function planDateAndRememberedStaff(browser, started, api) {
  var staffCtx = await browser.newContext({ viewport: VIEW, acceptDownloads: true });
  var page = await staffCtx.newPage();
  await page.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
  var device = await browser.newContext({ viewport: VIEW, acceptDownloads: true });
  async function run(expectRemembered) {
    var link = await createInviteOnPage(page, { qp: true, np: true });
    var token = tokenIn(link, "client");
    var client = await clientOpensLink(browser, link);
    await client.locator("#client-submit-session").waitFor();
    assert.equal(await client.inputValue("#sign-date"), "2026-12-22");
    await clientSubmits(client);
    assert.equal((await api.session(token)).planSignatureDate, "2026-12-22");
    var qpLink = started.origin + "/index.html#qp=" + token;
    var qp = await device.newPage();
    await qp.goto(qpLink, { waitUntil: "networkidle" });
    await waitForText(qp, "#qp-session-banner", /Loaded client-signed PDF/);
    assert.equal(await qp.inputValue("#qp-date"), "2026-12-22", "QP date matches the client's date");
    assert.equal(await visible(qp, "#qp-date-hint"), true);
    assert.equal(await qp.isEditable("#qp-date"), true, "the QP can still correct it");
    if (expectRemembered) {
      assert.equal(await qp.inputValue("#qp-name"), "Jordan Quinn", "QP name remembered on this device");
      // The method is not switched for them: on a shared device the next
      // person must choose to sign, and can clear the saved name.
      assert.equal(await qp.isChecked("#qp-method-drawn"), true);
      assert.equal(await visible(qp, "#qp-remembered"), true);
    } else {
      assert.equal(await qp.inputValue("#qp-name"), "");
      await signSectionII(qp, "Jordan Quinn", "formal", "2026-12-22");
    }
    await pick(qp, expectRemembered ? ["#qp-method-adopted", "#consent"] : ["#consent"]);
    await qp.click("#qp-finish-session");
    await qp.locator("#qp-completed-panel").waitFor({ state: "visible", timeout: 30000 });
    var npLink = await textOf(qp, "#next-handoff-link");
    var np = await device.newPage();
    await np.goto(npLink, { waitUntil: "networkidle" });
    await waitForText(np, "#qp-session-banner", /Loaded signed PDF/);
    await np.locator("#np-panel").waitFor({ state: "visible" });
    await np.waitForTimeout(300);
    assert.equal(await np.inputValue("#np-date"), "2026-12-22", "NP date matches the client's date");
    assert.equal(await visible(np, "#np-date-hint"), true);
    if (expectRemembered) {
      assert.equal(await np.inputValue("#np-name"), "Jane Doe");
      assert.equal(await np.inputValue("#np-credentials"), "NP");
      assert.equal(await np.inputValue("#np-license"), "NP12345", "license remembered per NP");
      assert.equal(await np.isChecked("#np-method-drawn"), true);
      assert.equal(await visible(np, "#np-remembered"), true);
    } else {
      assert.equal(await np.inputValue("#np-name"), "");
      await np.fill("#np-name", "Jane Doe");
      await np.fill("#np-credentials", "NP");
      await np.fill("#np-license", "NP12345");
    }
    await np.check("#np-direct-yes");
    await np.check("#np-reviewed-yes");
    await pick(np, ["#np-method-adopted", "#consent"]);
    await np.click("#np-finish-session");
    await np.locator("#np-completed-panel").waitFor({ state: "visible", timeout: 30000 });
    assert.equal((await api.session(token)).status, "completed");
    var stored = JSON.stringify(await device.pages()[0].evaluate(function () { return Object.assign({}, localStorage); }));
    assert.ok(!/Alex Sample|M900000000|REC1001/.test(stored), "no client details kept on the device");
    await client.context().close();
  }
  await run(false);
  await run(true);
  await device.close();
  await staffCtx.close();
}

async function scenario(name, run) {
  if (!wanted(name)) return;
  if (!KEEP_GOING) return run();
  try {
    await run();
    console.log("ok   " + name);
  } catch (err) {
    failed.push(name);
    console.error("FAIL " + name + ": " + (err && err.stack ? err.stack : err));
  }
}

(async function () {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  var started = await startServer();
  var browser = await chromium.launch({
    executablePath: "/opt/google/chrome/chrome",
    // Only this machine can be reached: no test page can call the published Worker.
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"]
  });
  var api = null;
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
    // CEO-466: an older pre-filled client link shows no header boxes. The provider is the one staff sent.
    await assertHeadersLocked(page, "older pre-filled link");
    assert.equal(await page.inputValue("#provider-select"), "Welliance Care");
    assert.equal(await visible(page, "#sign-name"), true);
    assert.equal(await textOf(page, "#sign-name-label"), "Print Name");
    assert.equal(await page.isEditable("#sign-name"), false, "a pre-filled Print Name is read-only");
    await page.locator("#sign-name").click();
    await page.keyboard.type("XYZ");
    assert.equal(await page.inputValue("#sign-name"), "Alex Sample");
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

    // CEO-466: a bare ?for=client link. No header boxes; the client types only a Print Name.
    var bare = await browser.newPage({ viewport: { width: 1280, height: 1800 } });
    await bare.goto(started.origin + "/index.html?for=client", { waitUntil: "networkidle" });
    await bare.waitForFunction(function () { return document.querySelectorAll("#print-grid input").length >= 7; });
    await assertHeadersLocked(bare, "bare client link");
    assert.equal(await visible(bare, "#sign-name"), true);
    assert.equal(await bare.isEditable("#sign-name"), true, "nothing pre-filled: the client types the name");
    assert.equal(await textOf(bare, "#sign-name-label"), "Your name");
    await bare.locator("#sign-name").click();
    await bare.keyboard.type("Casey Placeholder");
    assert.equal(await bare.inputValue("#sign-name"), "Casey Placeholder");
    assert.equal(await bare.inputValue("#full-name"), "", "the hidden header Name box is never written by the client's typing");
    await signClient(bare);
    var bareSigned = await downloadFrom(bare, "#client-download");
    var bareHeader = headerWords(bareSigned).map(function (word) { return word.text; }).join(" ");
    assert.ok(bareHeader.indexOf("Casey") !== -1 && bareHeader.indexOf("Placeholder") !== -1, "bare link: the typed name is the header Name: " + bareHeader);
    ["1990", "M9000", "REC1"].forEach(function (bit) { assert.ok(bareHeader.indexOf(bit) === -1, "bare link header stays blank otherwise: " + bareHeader); });
    assert.ok(addedInk(renderPage(bareSigned, 150), SECTION_I_SIG_BOX) > 100, "the bare-link page is signed in Section I");
    await bare.locator("#back-text").waitFor({ state: "visible" });
    await bare.close();
    // An older link that pre-filled other lines but no name: Print Name is still the client's to type.
    var noName = await browser.newPage({ viewport: { width: 1280, height: 1800 } });
    await noName.goto(started.origin + "/index.html?for=client#dob=1990-04-02&mid=M900000000", { waitUntil: "networkidle" });
    await noName.waitForFunction(function () { return document.querySelectorAll("#print-grid input").length >= 7; });
    await assertHeadersLocked(noName, "pre-filled link without a name");
    assert.equal(await noName.isEditable("#sign-name"), true);
    assert.equal(await noName.inputValue("#dob"), "1990-04-02");
    await noName.close();

    var typed = await browser.newPage({ viewport: { width: 1280, height: 1800 } });
    await typed.goto(started.origin + "/index.html", { waitUntil: "networkidle" });
    await typed.click("#go-client");
    // CEO-466: the office form is untouched: every header box shows and can be changed.
    await assertHeadersOpen(typed, "office form");
    assert.equal(await visible(typed, "#back-start"), true);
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

    // Two-stage signing through the Worker: client -> QP link -> dual-signed PDF.
    api = await startApi(started.origin);
    // #16: the local pages learn where the local signing service is from their
    // own server, so every link is opened exactly as it was issued.
    started.apiBase = api.origin;
    var firstHit = started.hits.length;
    var handoff = await clientHandsOff(browser, started, api);
    var dualSigned = handoff.dualPdf = await qpFinishes(browser, started, api, handoff);
    var otherPdf = await otherClientPdf(browser, started, "qp-e2e-other-client.pdf");
    await scenario("brokenLinks", function () { return brokenLinks(browser, started, api, handoff); });
    await scenario("whileFontsLoad", function () { return whileFontsLoad(browser, started, api, handoff); });
    await scenario("reviewBeforeSigning", function () { return reviewBeforeSigning(browser, started, api, handoff, otherPdf); });
    await scenario("switchingDocuments", function () { return switchingDocuments(browser, started, api, handoff, otherPdf); });
    await scenario("resizedDrawing", function () { return resizedDrawing(browser, started, api, handoff); });
    await scenario("longAgencyName", function () { return longAgencyName(browser, started, api, handoff); });
    await scenario("clearedSignature", function () { return clearedSignature(browser, started, api); });
    await scenario("racingFinish", function () { return racingFinish(browser, started, api, handoff); });
    await scenario("serverTexting", function () { return serverTexting(browser, started, api); });
    await scenario("lostAnswers", function () { return lostAnswers(browser, started, api, handoff); });
    await scenario("continuedDrawing", function () { return continuedDrawing(browser, started, api, handoff, otherPdf); });
    await scenario("pendingLocalExport", function () { return pendingLocalExport(browser, started, api, handoff, otherPdf); });
    await scenario("overlappingFiles", function () { return overlappingFiles(browser, started, api, handoff, otherPdf); });
    await scenario("crossCaseManual", function () { return crossCaseManual(browser, started, api, handoff, otherPdf); });
    await scenario("handoffAcrossCases", function () { return handoffAcrossCases(browser, started, api); });
    await scenario("uncertainProvider", function () { return uncertainProvider(browser, started, api); });
    await scenario("noReferrer", function () { return noReferrer(browser, started, api, handoff); });
    await scenario("handwritingFonts", function () { return handwritingFonts(browser, started); });
    await scenario("hashTokens", function () { return hashTokens(browser, started, api, handoff); });
    await scenario("oneTapClient", function () { return oneTapClient(browser, started, api); });
    await scenario("lockedClientHeaders", function () { return lockedClientHeaders(browser, started, api); });
    await scenario("clientThenQp", function () { return fullChain(browser, started, api, false); });
    await scenario("clientThenQpThenNp", function () { return fullChain(browser, started, api, true); });
    await scenario("planDateAndRememberedStaff", function () { return planDateAndRememberedStaff(browser, started, api); });
    await scenario("manualSectionIII", function () { return manualSectionIII(browser, started, api, handoff); });
    await scenario("caseIsolation", function () { return caseIsolation(browser, started, api, handoff); });
    await scenario("cleanReturnMessages", function () { return cleanReturnMessages(browser, started, api, handoff); });
    await scenario("staleInvitations", function () { return staleInvitations(browser, started, api); });
    await scenario("terminalCompleted", function () { return terminalCompleted(browser, started, api, handoff); });
    await scenario("staffDashboard", function () { return staffDashboard(browser, started, api); });
    await scenario("readyToSend", function () { return readyToSend(browser, started, api); });
    api.calls.forEach(function (call) { assertNoClientDetails(call.path, "signing service request " + call.method); });
    // Page addresses carry the token and nothing else, apart from the one
    // test of the ?agency= hint. (File names are not checked: one of the
    // bundled fonts is called AlexBrush.)
    started.hits.slice(firstHit).forEach(function (hit) {
      var query = hit.indexOf("?") === -1 ? "" : hit.slice(hit.indexOf("?"));
      assertNoClientDetails(query, "page request " + hit.split("?")[0]);
      if (query === "?qp=" + "7".repeat(32)) return; // the one deliberate older-link visit
      assert.equal(query, "", "a page address never carries a token or a detail: " + hit);
    });
    var proof = renderProofCrop(dualSigned);
    if (proof) console.log("dual-signed proof crop: " + proof);

    // The published page names no local service: served as it is, it goes to its own Worker.
    started.apiBase = "";
    await scenario("standaloneOffline", function () { return standaloneOffline(browser, started, api, dualSigned); });
    if (failed.length) throw new Error("scenarios failed: " + failed.join(", "));
    console.log(ONLY ? "browser tests passed (only: " + ONLY.join(", ") + ")" : "browser tests passed");
  } finally {
    await browser.close();
    started.server.close();
    if (api) api.server.close();
  }
})().catch(function (err) {
  console.error(err);
  process.exit(1);
});
