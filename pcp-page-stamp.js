/* Stamp the signatures, print names, dates and check marks collected on the
   official Plan Signatures page onto the Plan Signatures page inside a full
   PCP (for example a Claude-built PCP whose signature lines are underscores).
   Positions come from the text of that page, not from fixed coordinates.
   Everything runs on the staff device; the full PCP is not uploaded. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PcpPageStamp = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  var RENDER_SCALE = 3; // pixels per point when reading ink

  /* Where each piece of ink sits on the official signed page (top-origin points). */
  var SOURCE = {
    checks: {
      agree: { x0: 54, x1: 68, t0: 71, t1: 82 },
      providers: { x0: 54, x1: 68, t0: 89, t1: 100 },
      selfYes: { x0: 178, x1: 192, t0: 143, t1: 154 },
      selfNo: { x0: 208, x1: 222, t0: 143, t1: 154 },
      directYes: { x0: 455, x1: 468, t0: 421, t1: 432 },
      directNo: { x0: 488, x1: 501, t0: 421, t1: 432 },
      reviewedYes: { x0: 449, x1: 462, t0: 431.5, t1: 441.5 },
      reviewedNo: { x0: 482, x1: 495, t0: 431.5, t1: 441.5 }
    },
    sectionI: {
      sig: { x0: 68, x1: 236, t0: 156, t1: 174 },
      print: { x0: 240, x1: 440, t0: 156, t1: 174 },
      date: { x0: 445, x1: 510, t0: 154, t1: 175 }
    },
    sectionII: {
      sig: { x0: 68, x1: 240, t0: 244, t1: 264 },
      agency: { x0: 245, x1: 440, t0: 244, t1: 264 },
      date: { x0: 445, x1: 510, t0: 243, t1: 265 }
    },
    sectionIII: {
      sig: { x0: 68, x1: 216, t0: 438, t1: 457 },
      print: { x0: 217, x1: 370, t0: 438, t1: 457 },
      license: { x0: 372, x1: 440, t0: 438, t1: 457 },
      date: { x0: 445, x1: 510, t0: 441.5, t1: 458 }
    }
  };

  var pdfjsPromise = null;
  function loadPdfJs() {
    if (!pdfjsPromise) {
      var base = new URL("./vendor/", document.baseURI).href;
      pdfjsPromise = import(base + "pdf.min.mjs").then(function (lib) {
        lib.GlobalWorkerOptions.workerSrc = base + "pdf.worker.min.mjs";
        return lib;
      });
    }
    return pdfjsPromise;
  }

  async function openDoc(bytes) {
    var lib = await loadPdfJs();
    return lib.getDocument({ data: new Uint8Array(bytes.slice(0)), isEvalSupported: false }).promise;
  }

  async function renderPage(page, scale) {
    var viewport = page.getViewport({ scale: scale });
    var canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    var ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: viewport }).promise;
    return canvas;
  }

  /* Ink on the signed official page that is not on the blank template. */
  async function signedInk(signedBytes, blankBytes) {
    var signedDoc = await openDoc(signedBytes);
    if (signedDoc.numPages !== 1) throw new Error("Choose a single signed Plan Signatures page.");
    var blankDoc = await openDoc(blankBytes);
    var signedPage = await signedDoc.getPage(1);
    var blankPage = await blankDoc.getPage(1);
    var a = await renderPage(signedPage, RENDER_SCALE);
    var b = await renderPage(blankPage, RENDER_SCALE);
    if (a.width !== b.width || a.height !== b.height) throw new Error("The signed page is not the official Plan Signatures page.");
    var pa = a.getContext("2d").getImageData(0, 0, a.width, a.height);
    var pb = b.getContext("2d").getImageData(0, 0, b.width, b.height);
    return { signed: pa, blank: pb, width: a.width, height: a.height, scale: RENDER_SCALE };
  }

  function isInk(data, i) {
    return data[i] < 200 || data[i + 1] < 200 || data[i + 2] < 200;
  }

  /* Cut one region of added ink out as a transparent PNG, trimmed to the ink. */
  function cutInk(ink, region) {
    var s = ink.scale;
    var x0 = Math.max(0, Math.floor(region.x0 * s)), x1 = Math.min(ink.width, Math.ceil(region.x1 * s));
    var y0 = Math.max(0, Math.floor(region.t0 * s)), y1 = Math.min(ink.height, Math.ceil(region.t1 * s));
    var A = ink.signed.data, B = ink.blank.data;
    var minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    for (var y = y0; y < y1; y++) {
      for (var x = x0; x < x1; x++) {
        var i = (y * ink.width + x) * 4;
        if (isInk(A, i) && !isInk(B, i)) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;
    var w = maxX - minX + 1, h = maxY - minY + 1;
    var canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext("2d");
    var out = ctx.createImageData(w, h);
    for (var yy = 0; yy < h; yy++) {
      for (var xx = 0; xx < w; xx++) {
        var j = ((minY + yy) * ink.width + (minX + xx)) * 4;
        var k = (yy * w + xx) * 4;
        if (isInk(A, j) && !isInk(B, j)) {
          out.data[k] = A[j];
          out.data[k + 1] = A[j + 1];
          out.data[k + 2] = A[j + 2];
          out.data[k + 3] = 255;
        }
      }
    }
    ctx.putImageData(out, 0, 0);
    return {
      url: canvas.toDataURL("image/png"),
      w: w / s, h: h / s,
      // Where the ink sits relative to the official page, top-origin points.
      left: minX / s, top: minY / s
    };
  }

  function lineGroups(items) {
    var lines = [];
    items.forEach(function (it) {
      if (!it.str) return;
      var y = it.transform[5];
      var line = lines.find(function (l) { return Math.abs(l.y - y) < 1.5; });
      if (!line) { line = { y: y, items: [] }; lines.push(line); }
      line.items.push(it);
    });
    lines.forEach(function (l) {
      l.items.sort(function (a, b) { return a.transform[4] - b.transform[4]; });
      l.text = l.items.map(function (it) { return it.str; }).join(" ").replace(/\s+/g, " ").trim();
    });
    lines.sort(function (a, b) { return b.y - a.y; });
    return lines;
  }

  function runsOf(line) {
    /* Underscore runs on one line, left to right, with the item text. */
    var runs = [];
    line.items.forEach(function (it) {
      var re = /_+/g, m;
      var n = it.str.length || 1;
      while ((m = re.exec(it.str))) {
        var x = it.transform[4];
        runs.push({
          from: x + it.width * (m.index / n),
          to: x + it.width * ((m.index + m[0].length) / n),
          item: it.str
        });
      }
    });
    return runs;
  }

  /* Read the Plan Signatures page layout from its text. Returns null when the
     page is not a text Plan Signatures page with underscore lines. */
  function readLayout(items, pageHeight) {
    var lines = lineGroups(items);
    var all = lines.map(function (l) { return l.text; }).join("\n");
    if (!/PLAN SIGNATURES/.test(all)) return null;
    var sigLines = lines.filter(function (l) { return l.items.some(function (it) { return /^Signature:/.test(it.str.trim()); }); });
    if (sigLines.length < 3) return null;
    var underscoreLines = sigLines.filter(function (l) { return /Signature:\s*_{5,}/.test(l.text); });
    if (underscoreLines.length < 3) return null;

    function below(line, pattern, maxGap) {
      return lines.find(function (l) { return l.y < line.y && line.y - l.y < (maxGap || 16) && pattern.test(l.text); });
    }
    var layout = { checks: {} };
    underscoreLines.forEach(function (line) {
      var runs = runsOf(line);
      var sigRun = runs.find(function (r) { return /^Signature:/.test(r.item); });
      var others = runs.filter(function (r) { return r !== sigRun && !/Date:/.test(r.item) && !/License/.test(r.item); });
      var dateItem = line.items.find(function (it) { return /Date:/.test(it.str) && /_/.test(it.str); });
      var licenseRun = runs.find(function (r) { return /License/.test(r.item); });
      var entry = {
        baseline: line.y,
        sig: sigRun,
        second: others[0] || null,
        license: licenseRun || null,
        date: dateItem ? { from: dateItem.transform[4], to: dateItem.transform[4] + dateItem.width, text: dateItem.str } : null
      };
      if (licenseRun || below(line, /Name\/Title Required/)) {
        if (!layout.np && below(line, /Name\/Title Required/)) layout.np = entry;
        return;
      }
      if (below(line, /Name of Case Management Agency/)) { layout.qp = entry; return; }
      if (below(line, /\(Print Name\)/)) {
        if (!layout.client) layout.client = entry;
        else if (!layout.lrp) layout.lrp = entry;
      }
    });
    if (!layout.client || !layout.qp) return null;

    // Checkboxes: the box glyph positions.
    var boxes = [];
    items.forEach(function (it) {
      if (it.str.trim() === "☐" || it.str.trim() === "□") {
        boxes.push({ x: it.transform[4], y: it.transform[5], w: it.width, h: it.height || 8 });
      }
    });
    function lineWith(pattern) { return lines.find(function (l) { return pattern.test(l.text); }); }
    function boxOn(line, minX, maxX) {
      if (!line) return null;
      return boxes.filter(function (b) { return Math.abs(b.y - line.y) < 2 && b.x >= minX && b.x <= maxX; })
        .sort(function (a, b) { return a.x - b.x; });
    }
    var agree = boxOn(lineWith(/I confirm and agree with my involvement/), 0, 200);
    var providers = boxOn(lineWith(/I understand that I have the choice of service providers/), 0, 200);
    var self = boxOn(lineWith(/Legally Responsible Person:?\s*:?\s*Self/), 0, 400);
    var direct = boxOn(lineWith(/had direct contact with the individual/), 300, 600);
    var reviewed = boxOn(lineWith(/reviewed the individual.s assessment/), 300, 600);
    layout.checks.agree = agree && agree[0];
    layout.checks.providers = providers && providers[0];
    layout.checks.selfYes = self && self[0];
    layout.checks.selfNo = self && self[1];
    layout.checks.directYes = direct && direct[0];
    layout.checks.directNo = direct && direct[1];
    layout.checks.reviewedYes = reviewed && reviewed[0];
    layout.checks.reviewedNo = reviewed && reviewed[1];

    var completed = /PCP Completed on:\s*(\d{1,2}\/\d{1,2}\/\d{4})/.exec(all);
    layout.completedOn = completed ? completed[1] : "";
    layout.pageHeight = pageHeight;
    return layout;
  }

  async function findSignaturePage(fullBytes) {
    var doc = await openDoc(fullBytes);
    var found = [];
    for (var i = 1; i <= doc.numPages; i++) {
      var page = await doc.getPage(i);
      var tc = await page.getTextContent();
      var view = page.view;
      var layout = readLayout(tc.items, view[3] - view[1]);
      if (layout) found.push({ index: i - 1, layout: layout, rotate: page.rotate });
    }
    return { doc: doc, found: found };
  }

  /* pdf.js does not report the ☐ glyph, so find each empty box on the
     rendered page: a small square outline just left of its statement. */
  function findBox(canvas, scale, x0, x1, baseTop, pageHeight) {
    var ctx = canvas.getContext("2d");
    var px0 = Math.max(0, Math.floor(x0 * scale)), px1 = Math.min(canvas.width, Math.ceil(x1 * scale));
    var py0 = Math.max(0, Math.floor((baseTop - 11) * scale)), py1 = Math.min(canvas.height, Math.ceil((baseTop + 3) * scale));
    var img = ctx.getImageData(px0, py0, px1 - px0, py1 - py0);
    var w = img.width, h = img.height, d = img.data;
    var dark = function (x, y) { var i = (y * w + x) * 4; return d[i] < 140 && d[i + 1] < 140 && d[i + 2] < 140; };
    var seen = new Uint8Array(w * h);
    var best = null;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var k = y * w + x;
        if (seen[k] || !dark(x, y)) continue;
        // Flood fill this dark shape.
        var stack = [[x, y]], minX = x, maxX = x, minY = y, maxY = y, count = 0;
        seen[k] = 1;
        while (stack.length) {
          var c = stack.pop(); count++;
          minX = Math.min(minX, c[0]); maxX = Math.max(maxX, c[0]);
          minY = Math.min(minY, c[1]); maxY = Math.max(maxY, c[1]);
          for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
            var nx = c[0] + dx, ny = c[1] + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            var nk = ny * w + nx;
            if (!seen[nk] && dark(nx, ny)) { seen[nk] = 1; stack.push([nx, ny]); }
          }
        }
        var bw = maxX - minX + 1, bh = maxY - minY + 1;
        if (bw < 3.5 * scale || bw > 9 * scale || bh < 3.5 * scale || bh > 9 * scale) continue;
        if (Math.abs(bw - bh) > 2 * scale) continue;
        // Outline, not a filled letter: the middle is light.
        var midDark = 0, midTotal = 0;
        for (var my = minY + Math.round(bh * 0.35); my <= minY + Math.round(bh * 0.65); my++) {
          for (var mx = minX + Math.round(bw * 0.35); mx <= minX + Math.round(bw * 0.65); mx++) {
            midTotal++;
            if (dark(mx, my)) midDark++;
          }
        }
        if (midTotal && midDark / midTotal > 0.2) continue;
        var cand = { x: (px0 + minX) / scale, top: (py0 + minY) / scale, w: bw / scale, h: bh / scale };
        if (!best || cand.x < best.x) best = cand;
      }
    }
    if (!best) return null;
    return { x: best.x, y: pageHeight - (best.top + best.h), w: best.w, h: best.h };
  }

  function placeOnRun(page, img, run, baseline, maxH, PDFLib) {
    var width = run.to - run.from;
    var scale = Math.min((width - 4) / img.w, maxH / img.h, 1.6);
    var w = img.w * scale, h = img.h * scale;
    var x = run.from + Math.max(2, (width - w) / 2);
    page.drawImage(img.embedded, { x: x, y: baseline - 0.5, width: w, height: h });
    return { x: x, y: baseline, w: w, h: h };
  }

  async function stampSignaturesOntoPcpPage(opts) {
    var PDFLib = opts.PDFLib;
    var blankBytes = opts.blankBytes;
    var search = await findSignaturePage(opts.fullPcpBytes);
    if (!search.found.length) return null;
    if (search.found.length > 1) throw new Error("This plan has more than one Plan Signatures page. Check the file.");
    var target = search.found[0];
    if (target.rotate) throw new Error("The Plan Signatures page in this plan is rotated.");
    var layout = target.layout;
    var targetPage = await search.doc.getPage(target.index + 1);
    var targetCanvas = await renderPage(targetPage, RENDER_SCALE);
    var tc = await targetPage.getTextContent();
    var lines = lineGroups(tc.items);
    function lineY(pattern) {
      var l = lines.find(function (x) { return pattern.test(x.text); });
      return l ? l.y : null;
    }
    function baseTop(y) { return layout.pageHeight - y; }
    var specs = [
      ["agree", /I confirm and agree with my involvement/, 40, 80, 0],
      ["providers", /I understand that I have the choice of service providers/, 40, 80, 0],
      ["selfYes", /Legally Responsible Person:?\s*:?\s*Self/, 150, 215, 0],
      ["selfNo", /Legally Responsible Person:?\s*:?\s*Self/, 150, 260, 1],
      ["directYes", /had direct contact with the individual/, 380, 600, 0],
      ["directNo", /had direct contact with the individual/, 380, 600, 1],
      ["reviewedYes", /reviewed the individual.s assessment/, 380, 600, 0],
      ["reviewedNo", /reviewed the individual.s assessment/, 380, 600, 1]
    ];
    var glyphs = tc.items.filter(function (it) { return /^[☐□]$/.test(it.str.trim()); })
      .map(function (it) { return { x: it.transform[4], y: it.transform[5], w: it.width || 7.2, h: it.height || 8 }; });
    function glyphBox(pattern, nth) {
      var y = lineY(pattern);
      if (y == null) return null;
      var on = glyphs.filter(function (g) { return Math.abs(g.y - y) < 2; }).sort(function (a, b) { return a.x - b.x; });
      return on[nth] || null;
    }
    // Yes/No boxes sit just left of their "Yes" and "No" words.
    function wordBox(pattern, word, nth) {
      var line = lines.find(function (l) { return pattern.test(l.text); });
      if (!line) return null;
      var words = line.items.filter(function (it) { return it.str.trim() === word; });
      var it = words[0];
      if (!it) return null;
      var size = it.height || 8;
      return { x: it.transform[4] - size * 1.15, y: it.transform[5], w: size * 0.9, h: size };
    }
    specs.forEach(function (sp) {
      if (/^(direct|reviewed)/.test(sp[0])) {
        var wb = wordBox(sp[1], sp[4] === 0 ? "Yes" : "No");
        if (wb) { layout.checks[sp[0]] = wb; return; }
      }
      var g = glyphBox(sp[1], sp[4]);
      if (g) { layout.checks[sp[0]] = g; return; }
      var y = lineY(sp[1]);
      if (y == null) { layout.checks[sp[0]] = null; return; }
      if (sp[4] === 0) {
        layout.checks[sp[0]] = findBox(targetCanvas, RENDER_SCALE, sp[2], sp[3], baseTop(y), layout.pageHeight);
      } else {
        var first = layout.checks[sp[0].replace(/No$/, "Yes")];
        layout.checks[sp[0]] = first ? findBox(targetCanvas, RENDER_SCALE, first.x + first.w + 3, sp[3], baseTop(y), layout.pageHeight) : null;
      }
    });

    var ink = await signedInk(opts.signedPageBytes, blankBytes);
    var pieces = {};
    ["sectionI", "sectionII", "sectionIII"].forEach(function (sec) {
      pieces[sec] = {};
      Object.keys(SOURCE[sec]).forEach(function (k) { pieces[sec][k] = cutInk(ink, SOURCE[sec][k]); });
    });
    var checks = {};
    Object.keys(SOURCE.checks).forEach(function (k) { checks[k] = cutInk(ink, SOURCE.checks[k]); });

    var full = await PDFLib.PDFDocument.load(opts.fullPcpBytes, { updateMetadata: false });
    var page = full.getPage(target.index);
    var placed = [];
    async function draw(piece, run, baseline, maxH, label) {
      if (!piece || !run) return;
      piece.embedded = await full.embedPng(piece.url);
      placed.push(Object.assign({ label: label }, placeOnRun(page, piece, run, baseline, maxH, PDFLib)));
    }
    function dateRun(entry) {
      if (!entry || !entry.date) return null;
      // The underscores start after "Date: ".
      var text = entry.date.text;
      var at = text.indexOf("_");
      var from = entry.date.from + (entry.date.to - entry.date.from) * (at / text.length);
      return { from: from, to: entry.date.to };
    }
    var c = layout.client, q = layout.qp, n = layout.np;
    await draw(pieces.sectionI.sig, c.sig, c.baseline, 16, "client signature");
    await draw(pieces.sectionI.print, c.second, c.baseline, 12, "client print name");
    await draw(pieces.sectionI.date, dateRun(c), c.baseline, 13, "client date");
    await draw(pieces.sectionII.sig, q.sig, q.baseline, 16, "QP signature");
    await draw(pieces.sectionII.agency, q.second, q.baseline, 12, "agency");
    await draw(pieces.sectionII.date, dateRun(q), q.baseline, 13, "QP date");
    if (n) {
      await draw(pieces.sectionIII.sig, n.sig, n.baseline, 16, "NP signature");
      await draw(pieces.sectionIII.print, n.second, n.baseline, 12, "NP print name");
      await draw(pieces.sectionIII.license, n.license, n.baseline, 12, "NP license");
      await draw(pieces.sectionIII.date, dateRun(n), n.baseline, 13, "NP date");
    }
    var checked = [];
    for (var key of Object.keys(checks)) {
      var box = layout.checks[key];
      if (!checks[key] || !box) continue;
      var img = await full.embedPng(checks[key].url);
      var size = Math.max(box.w, 7) * 0.95;
      var scale = size / Math.max(checks[key].w, checks[key].h);
      var w = checks[key].w * scale, h = checks[key].h * scale;
      page.drawImage(img, { x: box.x + (box.w - w) / 2, y: box.y + (box.h * 0.75 - h) / 2 + 0.5, width: w, height: h });
      checked.push(key);
    }
    if (opts.sampleMark) {
      var markFont = await full.embedFont(PDFLib.StandardFonts.HelveticaBold);
      page.drawText("SAMPLE - TEST SIGNATURES - NOT A SIGNED COPY", {
        font: markFont, size: 22, color: PDFLib.rgb(0.85, 0.1, 0.1), opacity: 0.35,
        x: 70, y: 330, rotate: PDFLib.degrees(35)
      });
    }
    if (opts.timestampText) {
      var font = await full.embedFont(PDFLib.StandardFonts.Helvetica);
      page.drawText(String(opts.timestampText).replace(/[^\x20-\x7e]+/g, " "), {
        font: font, size: 6.5, color: PDFLib.rgb(0.38, 0.38, 0.38), x: 40, y: 14
      });
    }
    return {
      bytes: await full.save(),
      pageNumber: target.index + 1,
      pageCount: full.getPageCount(),
      completedOn: layout.completedOn,
      placed: placed,
      checked: checked
    };
  }

  return { stampSignaturesOntoPcpPage: stampSignaturesOntoPcpPage, findSignaturePage: findSignaturePage };
});
