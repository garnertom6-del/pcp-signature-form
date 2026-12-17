/* PCP signature form engine. Runs in the browser and in Node (pure helpers).
   Nothing in this file sends data anywhere. */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PCP = api;
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this), function () {
  "use strict";

  var PROVIDERS = [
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

  /* Pen profiles are shared by a signature and the date written with that
     signature, so wetness, stroke weight, slant, and texture match. */
  var PENS = {
    ballpoint: { rgb: [28, 44, 72], wetness: 0.92, weight: 0.032, grain: 0.05, skip: 0.006, texture: "ballpoint", slant: -6.5, baseline: 0.040, pressure: 0.08, tracking: -0.012 },
    school: { rgb: [32, 48, 78], wetness: 0.88, weight: 0.018, grain: 0.04, skip: 0.004, texture: "ballpoint", slant: -8.0, baseline: 0.034, pressure: 0.07, tracking: -0.018 },
    gel: { rgb: [16, 26, 48], wetness: 0.98, weight: 0.040, grain: 0.025, skip: 0.001, texture: "gel", slant: -5.0, baseline: 0.030, pressure: 0.06, tracking: -0.010 },
    fine: { rgb: [24, 40, 74], wetness: 0.84, weight: 0.010, grain: 0.05, skip: 0.008, texture: "ballpoint", slant: -9.0, baseline: 0.040, pressure: 0.08, tracking: -0.008 },
    felt: { rgb: [36, 44, 64], wetness: 0.78, weight: 0.052, grain: 0.09, skip: 0.012, texture: "felt", slant: -4.0, baseline: 0.046, pressure: 0.12, tracking: -0.004 },
    nib: { rgb: [18, 30, 56], wetness: 0.93, weight: 0.028, grain: 0.035, skip: 0.002, texture: "gel", slant: -12.0, baseline: 0.048, pressure: 0.14, tracking: -0.014 }
  };

  var SIGNATURE_STYLES = [
    { id: "ballpoint", label: "Everyday ballpoint", fontFamily: "HomemadeApple", pen: PENS.ballpoint },
    { id: "school", label: "School pen", fontFamily: "CedarvilleCursive", pen: PENS.school },
    { id: "gel", label: "Soft gel", fontFamily: "Caveat", pen: PENS.gel },
    { id: "fine", label: "Fine liner", fontFamily: "ReenieBeanie", pen: PENS.fine },
    { id: "felt", label: "Felt tip", fontFamily: "NothingYouCouldDo", pen: PENS.felt },
    { id: "nib", label: "Slanted nib", fontFamily: "LaBelleAurore", pen: PENS.nib }
  ];

  var PRINT_STYLES = [
    { id: "neat", label: "Neat print", fontFamily: "PatrickHand", uprightSlant: -1.2, baseline: 0.028, pressure: 0.06, tracking: 0.045 },
    { id: "school", label: "School print", fontFamily: "ShortStack", uprightSlant: 0.4, baseline: 0.034, pressure: 0.07, tracking: 0.055 },
    { id: "round", label: "Round print", fontFamily: "GochiHand", uprightSlant: -0.6, baseline: 0.040, pressure: 0.08, tracking: 0.050 },
    { id: "relaxed", label: "Relaxed print", fontFamily: "Handlee", uprightSlant: 1.1, baseline: 0.036, pressure: 0.07, tracking: 0.060 },
    { id: "quick", label: "Quick print", fontFamily: "Neucha", uprightSlant: -1.8, baseline: 0.046, pressure: 0.09, tracking: 0.040 },
    { id: "open", label: "Open print", fontFamily: "Dekko", uprightSlant: 0.2, baseline: 0.032, pressure: 0.06, tracking: 0.070 },
    { id: "draft", label: "Draft print", fontFamily: "ArchitectsDaughter", uprightSlant: -0.4, baseline: 0.030, pressure: 0.05, tracking: 0.038 }
  ];

  var FONT_FAMILIES = ["HomemadeApple", "PatrickHand", "CedarvilleCursive", "Caveat", "ReenieBeanie", "NothingYouCouldDo", "LaBelleAurore", "ShortStack", "GochiHand", "Handlee", "Neucha", "Dekko", "ArchitectsDaughter"];

  /* Official Plan Signatures page, 612 x 792. lineTop is the underline,
     measured from the top of the page. I/DD is intentionally absent. */
  var FIELDS = {
    header: {
      name: { x: 60, baselineTop: 46.55, maxW: 134, size: 10 },
      dob: { x: 228, baselineTop: 46.55, maxW: 76, size: 10 },
      medicaid: { x: 371, baselineTop: 46.55, maxW: 80, size: 9.5 },
      record: { x: 506, baselineTop: 46.55, maxW: 80, size: 9.5 }
    },
    checks: {
      agree: { x: 53.28, top: 76.8 },
      providers: { x: 53.28, top: 95.18 },
      selfYes: { x: 194.78, top: 147.98 },
      selfNo: { x: 225.77, top: 147.98 }
    },
    person: {
      sig: { x: 76, lineTop: 176, maxW: 170, h: 13.2, hang: 1.8 },
      print: { x: 296.5, lineTop: 176, maxW: 172, h: 11.0, hang: 1.05 },
      date: { x: 518.4, lineTop: 176, maxW: 44.5, h: 11.6, hang: 1.15, exact: true }
    },
    lrp: {
      sig: { x: 76, lineTop: 205.55, maxW: 170, h: 13.2, hang: 1.8 },
      print: { x: 296.5, lineTop: 205.55, maxW: 172, h: 11.0, hang: 1.05 },
      date: { x: 518.4, lineTop: 205.55, maxW: 44.5, h: 11.6, hang: 1.15, exact: true },
      relationship: { x: 152, lineTop: 225.15, maxW: 138, h: 11, hang: 1.15 }
    },
    qp: {
      sig: { x: 79.5, lineTop: 275, maxW: 92, h: 13.0, hang: 1.6 },
      sigWide: { x: 79.5, lineTop: 275, maxW: 165, h: 13.0, hang: 1.6 },
      print: { x: 174, lineTop: 275, maxW: 70, h: 11.2, hang: 1.35 },
      agency: { x: 297, lineTop: 275, maxW: 165, h: 12.0, hang: 1.45 },
      date: { x: 519.7, lineTop: 275, maxW: 44.5, h: 11.6, hang: 1.15, exact: true }
    }
  };

  var PHI_QUERY_KEYS = ["name", "dob", "mid", "rec", "medicaid", "record", "fullname", "provider", "print"];

  function cleanField(value) {
    var v = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
    if (!v) return "";
    if (/none reported by client/i.test(v)) return "";
    return v.slice(0, 200);
  }

  function normalizeDob(value) {
    var v = cleanField(value);
    if (!v) return "";
    var iso = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (iso) return iso[1] + "-" + pad2(iso[2]) + "-" + pad2(iso[3]);
    var us = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (us) return us[3] + "-" + pad2(us[1]) + "-" + pad2(us[2]);
    return "";
  }

  function pad2(n) { return String(n).padStart(2, "0"); }

  function formatMDYYYY(iso) {
    var n = normalizeDob(iso);
    if (!n) return "";
    var p = n.split("-");
    return p[1] + "/" + p[2] + "/" + p[0];
  }

  function parseHash(hash) {
    var raw = String(hash || "");
    if (raw.charAt(0) === "#") raw = raw.slice(1);
    var q = new URLSearchParams(raw);
    return {
      name: cleanField(q.get("name")),
      dob: normalizeDob(q.get("dob")),
      mid: cleanField(q.get("mid")),
      rec: cleanField(q.get("rec")),
      provider: cleanField(q.get("provider"))
    };
  }

  function buildClientLink(opts) {
    opts = opts || {};
    var params = new URLSearchParams(opts.search || "");
    var kept = new URLSearchParams();
    params.forEach(function (value, key) {
      if (PHI_QUERY_KEYS.indexOf(String(key).toLowerCase()) !== -1) return;
      kept.append(key, value);
    });
    kept.set("for", "client");
    var origin = opts.origin || "";
    var pathname = opts.pathname || "/";
    var url = origin + pathname + "?" + kept.toString();
    if (!opts.includePrivate) return url;
    var fields = opts.fields || {};
    var h = new URLSearchParams();
    var name = cleanField(fields.name);
    var dob = normalizeDob(fields.dob);
    var mid = cleanField(fields.mid);
    var rec = cleanField(fields.rec);
    var provider = cleanField(fields.provider);
    if (name) h.set("name", name);
    if (dob) h.set("dob", dob);
    if (mid) h.set("mid", mid);
    if (rec) h.set("rec", rec);
    if (provider) h.set("provider", provider);
    var hs = h.toString();
    return hs ? url + "#" + hs : url;
  }

  function hashSeed(str) {
    var h = 2166136261;
    var s = String(str || "");
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) || 1;
  }

  function rngFrom(seed) {
    var s = seed || 1;
    return function () {
      s = (Math.imul(16807, s)) % 2147483647;
      if (s <= 0) s += 2147483646;
      return (s - 1) / 2147483646;
    };
  }

  function signatureStyle(id) {
    for (var i = 0; i < SIGNATURE_STYLES.length; i++) {
      if (SIGNATURE_STYLES[i].id === id) return SIGNATURE_STYLES[i];
    }
    return SIGNATURE_STYLES[0];
  }

  function printStyle(id) {
    for (var i = 0; i < PRINT_STYLES.length; i++) {
      if (PRINT_STYLES[i].id === id) return PRINT_STYLES[i];
    }
    return PRINT_STYLES[0];
  }

  function penFromDrawing(avgWidth) {
    var w = typeof avgWidth === "number" ? avgWidth : 2.1;
    var weight = 0.014 + Math.max(0, w - 0.85) * 0.016;
    if (weight < 0.016) weight = 0.016;
    if (weight > 0.062) weight = 0.062;
    return {
      rgb: [26, 42, 74],
      wetness: 0.90,
      weight: weight,
      grain: 0.15,
      skip: 0.012,
      texture: "ballpoint",
      slant: -6.5,
      baseline: 0.045,
      pressure: 0.11,
      tracking: -0.01,
      fontFamily: "HomemadeApple"
    };
  }

  function penForSignature(styleId, drawAvgWidth) {
    if (styleId === "draw") return penFromDrawing(drawAvgWidth);
    var style = signatureStyle(styleId);
    var pen = clonePen(style.pen);
    pen.fontFamily = style.fontFamily;
    return pen;
  }

  function penForPrint(sigPen, styleOrId) {
    var style = typeof styleOrId === "string" ? printStyle(styleOrId) : styleOrId;
    var pen = clonePen(sigPen);
    pen.slant = style.uprightSlant;
    pen.baseline = style.baseline;
    pen.pressure = style.pressure;
    pen.tracking = style.tracking;
    pen.fontFamily = style.fontFamily;
    return pen;
  }

  function clonePen(pen) {
    return {
      rgb: pen.rgb.slice(),
      wetness: pen.wetness,
      weight: pen.weight,
      grain: pen.grain,
      skip: pen.skip,
      texture: pen.texture,
      slant: pen.slant,
      baseline: pen.baseline,
      pressure: pen.pressure,
      tracking: pen.tracking,
      fontFamily: pen.fontFamily || ""
    };
  }

  function cssColor(rgb) {
    return "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")";
  }

  function fontCss(size, family) {
    return size + 'px "' + family + '"';
  }

  function renderInkCanvas(opts) {
    opts = opts || {};
    var text = String(opts.text || "");
    var pen = opts.pen;
    var family = opts.fontFamily || pen.fontFamily;
    var kind = opts.kind || "cursive";
    var base = opts.fontSize || 78;
    var rand = rngFrom(hashSeed([text, family, kind, opts.salt || "", pen.texture, String(pen.weight), String(pen.slant)].join("|")));
    var dpr = opts.dpr || 2;
    var doc = opts.document || (typeof document !== "undefined" ? document : null);
    if (!doc) throw new Error("canvas unavailable");
    var measure = doc.createElement("canvas").getContext("2d");
    var glyphs = [];
    var natural = 0;
    var i;
    for (i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (ch === " ") {
        var sp = base * (kind === "print" ? 0.42 : 0.30);
        glyphs.push({ ch: " ", size: base, w: sp, gap: 0, yj: 0, rot: 0, sw: 0 });
        natural += sp;
        continue;
      }
      var size = base * (1 + (rand() - 0.5) * 2 * (pen.pressure || 0.08));
      measure.font = fontCss(size, family);
      var w = measure.measureText(ch).width;
      if (!w || w < size * 0.15) w = size * 0.45;
      var gap;
      if (kind === "print") gap = base * ((pen.tracking || 0.04) + (rand() - 0.4) * 0.045);
      else if (kind === "date") gap = base * (0.07 + rand() * 0.03);
      else gap = base * ((pen.tracking || -0.01) + (rand() - 0.5) * 0.012);
      var yj = Math.sin(i * 0.95 + rand()) * base * (pen.baseline || 0.04) + (rand() - 0.5) * base * (pen.baseline || 0.04) * 0.6;
      var rot = (rand() - 0.5) * (kind === "print" ? 0.07 : 0.05);
      glyphs.push({ ch: ch, size: size, w: w, gap: gap, yj: yj, rot: rot, sw: Math.max(0.35, size * pen.weight) });
      natural += w + gap;
    }
    var pad = base * 0.85;
    var width = Math.max(8, Math.ceil(natural + pad * 2));
    var height = Math.ceil(base * 2.35);
    var canvas = doc.createElement("canvas");
    canvas.width = Math.ceil(width * dpr);
    canvas.height = Math.ceil(height * dpr);
    var ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(pad, height * 0.62);
    ctx.transform(1, 0, Math.tan(((pen.slant || 0) * Math.PI) / 180), 1, 0, 0);
    ctx.globalAlpha = pen.wetness == null ? 1 : pen.wetness;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.fillStyle = cssColor(pen.rgb);
    ctx.strokeStyle = cssColor(pen.rgb);
    ctx.textBaseline = "alphabetic";
    var x = 0;
    for (i = 0; i < glyphs.length; i++) {
      var g = glyphs[i];
      if (g.ch !== " ") {
        ctx.save();
        ctx.translate(x, g.yj);
        ctx.rotate(g.rot);
        ctx.font = fontCss(g.size, family);
        ctx.lineWidth = g.sw;
        ctx.strokeText(g.ch, 0, 0);
        ctx.fillText(g.ch, 0, 0);
        ctx.restore();
      }
      x += g.w + g.gap;
    }
    if (opts.trimLeadIn) trimOneLeadIn(canvas);
    if (kind === "cursive") trimTrailingSwash(canvas);
    applyInkTexture(canvas, pen);
    return tightCropCanvas(canvas);
  }

  function renderDateCanvas(opts) {
    opts = opts || {};
    var text = String(opts.text || "");
    var parts = text.split("/");
    if (parts.length !== 3) parts = ["", "", text];
    var doc = opts.document || document;
    var dpr = opts.dpr || 2;
    /* Aspect matches the date rule. Gutters sit on the printed slashes
       (about 25.7% and 53.7% along that rule) so digits do not cross them. */
    var width = 980;
    var height = Math.round(width * (11.6 / 44.5));
    var canvas = doc.createElement("canvas");
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    var ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);
    var slots = [
      { text: parts[0], x0: 0.012, x1: 0.208 },
      { text: parts[1], x0: 0.308, x1: 0.488 },
      { text: parts[2], x0: 0.586, x1: 0.988 }
    ];
    var targetH = height * 0.78;
    for (var s = 0; s < slots.length; s++) {
      var str = slots[s].text || "";
      var glyphs = [];
      var gi;
      for (gi = 0; gi < str.length; gi++) {
        var ch = str.charAt(gi);
        glyphs.push(renderInkCanvas({
          text: ch,
          fontFamily: opts.fontFamily,
          pen: opts.pen,
          kind: "date",
          salt: (opts.salt || "date") + ":" + s + ":" + gi + ":" + ch,
          fontSize: 110,
          trimLeadIn: ch === "1",
          dpr: dpr,
          document: doc
        }));
      }
      if (!glyphs.length) continue;
      var gap = targetH * 0.10;
      var widths = [];
      var total = 0;
      for (gi = 0; gi < glyphs.length; gi++) {
        var gw = targetH * (glyphs[gi].width / glyphs[gi].height);
        widths.push(gw);
        total += gw;
      }
      total += gap * Math.max(0, glyphs.length - 1);
      var slotW = (slots[s].x1 - slots[s].x0) * width;
      var scale = total > slotW ? slotW / total : 1;
      var drawH = targetH * scale;
      var drawTotal = total * scale;
      var x = slots[s].x0 * width + Math.max(0, (slotW - drawTotal) * 0.08);
      var baselineY = height * 0.90;
      for (gi = 0; gi < glyphs.length; gi++) {
        var dw = widths[gi] * scale;
        var dh = drawH;
        ctx.drawImage(glyphs[gi], x, baselineY - dh, dw, dh);
        x += dw + gap * scale;
      }
    }
    return canvas;
  }

  function applyInkTexture(canvas, pen) {
    var ctx = canvas.getContext("2d");
    var w = canvas.width;
    var h = canvas.height;
    var img = ctx.getImageData(0, 0, w, h);
    var d = img.data;
    var grain = pen.grain || 0;
    var skip = pen.skip || 0;
    var salt = (pen.texture || "") + ":" + String(pen.weight);
    var saltN = hashSeed(salt);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = (y * w + x) * 4;
        var a = d[i + 3];
        if (a < 12) continue;
        var n = hashNoise(x, y, saltN);
        var factor = 1 - grain * (n - 0.5);
        if (skip > 0 && n < skip) factor *= 0.55;
        if (pen.texture === "felt") factor = 0.9 + 0.1 * factor;
        if (pen.texture === "gel") factor = 0.97 + 0.03 * factor;
        if (factor < 0.7) factor = 0.7;
        if (factor > 1.05) factor = 1.05;
        var na = a * factor;
        if (na < 0) na = 0;
        if (na > 255) na = 255;
        d[i + 3] = na;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  function hashNoise(x, y, salt) {
    var h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + salt) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    h = Math.imul(h, 1274126177) >>> 0;
    return (h & 1023) / 1023;
  }

  function trimTrailingSwash(canvas) {
    var ctx = canvas.getContext("2d");
    var w = canvas.width;
    var h = canvas.height;
    var img = ctx.getImageData(0, 0, w, h);
    var d = img.data;
    var colTop = new Array(w);
    var colBot = new Array(w);
    var colH = new Array(w);
    var heights = [];
    var minY = h;
    var maxY = 0;
    var x, y;
    for (x = 0; x < w; x++) {
      var top = h;
      var bot = -1;
      for (y = 0; y < h; y++) {
        if (d[(y * w + x) * 4 + 3] > 28) {
          if (y < top) top = y;
          if (y > bot) bot = y;
        }
      }
      colTop[x] = top;
      colBot[x] = bot;
      colH[x] = bot >= 0 ? (bot - top + 1) : 0;
      if (colH[x]) {
        heights.push(colH[x]);
        if (top < minY) minY = top;
        if (bot > maxY) maxY = bot;
      }
    }
    if (heights.length < 8) return;
    var inkH = maxY - minY + 1;
    var xHeightCut = minY + inkH * 0.58;
    var right = w - 1;
    while (right > 0 && colH[right] === 0) right--;
    var lastBody = 0;
    for (x = 0; x <= right; x++) {
      if (colH[x] && colTop[x] < xHeightCut) lastBody = x;
    }
    var tailW = right - lastBody;
    if (tailW > Math.max(8, w * 0.045) && tailW < w * 0.22) {
      for (x = lastBody + 1; x < w; x++) {
        for (y = 0; y < h; y++) d[(y * w + x) * 4 + 3] = 0;
      }
      ctx.putImageData(img, 0, 0);
    }
  }

  function trimOneLeadIn(canvas) {
    var ctx = canvas.getContext("2d");
    var w = canvas.width;
    var h = canvas.height;
    var img = ctx.getImageData(0, 0, w, h);
    var px = img.data;
    var minX = w, minY = h, maxX = 0, maxY = 0, found = false;
    var x, y;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        if (px[(y * w + x) * 4 + 3] > 24) {
          found = true;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (!found) return;
    var cut = minX + Math.floor((maxX - minX) * 0.22);
    var midy = minY + Math.floor((maxY - minY) * 0.58);
    for (y = minY; y <= midy; y++) {
      for (x = minX; x <= cut; x++) px[(y * w + x) * 4 + 3] = 0;
    }
    ctx.putImageData(img, 0, 0);
  }

  function tightCropCanvas(source) {
    var ctx = source.getContext("2d");
    var w = source.width;
    var h = source.height;
    var data = ctx.getImageData(0, 0, w, h).data;
    var minX = w, minY = h, maxX = 0, maxY = 0, found = false;
    var y, x;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 18) {
          found = true;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (!found) return source;
    var pad = 2;
    minX = Math.max(0, minX - pad);
    minY = Math.max(0, minY - pad);
    maxX = Math.min(w - 1, maxX + pad);
    maxY = Math.min(h - 1, maxY + pad);
    var cw = maxX - minX + 1;
    var ch = maxY - minY + 1;
    var doc = source.ownerDocument || document;
    var out = doc.createElement("canvas");
    out.width = cw;
    out.height = ch;
    out.getContext("2d").drawImage(source, minX, minY, cw, ch, 0, 0, cw, ch);
    return out;
  }

  function inkStats(canvas) {
    var ctx = canvas.getContext("2d");
    var w = canvas.width;
    var h = canvas.height;
    var data = ctx.getImageData(0, 0, w, h).data;
    var count = 0, r = 0, g = 0, b = 0, a = 0;
    var minX = w, minY = h, maxX = 0, maxY = 0;
    var runSum = 0, runN = 0;
    var y, x;
    for (y = 0; y < h; y++) {
      var run = 0;
      for (x = 0; x < w; x++) {
        var i = (y * w + x) * 4;
        var al = data[i + 3];
        if (al > 40) {
          count++;
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
          a += al;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
          run++;
        } else if (run) {
          runSum += run;
          runN++;
          run = 0;
        }
      }
      if (run) { runSum += run; runN++; }
    }
    var inkH = count ? (maxY - minY + 1) : 1;
    var meanRun = runN ? runSum / runN : 0;
    return {
      count: count,
      meanR: count ? r / count : 0,
      meanG: count ? g / count : 0,
      meanB: count ? b / count : 0,
      meanA: count ? a / count : 0,
      inkWidth: count ? (maxX - minX + 1) : 0,
      inkHeight: count ? inkH : 0,
      meanRun: meanRun,
      thicknessRatio: inkH ? meanRun / inkH : 0
    };
  }

  function canvasToPng(canvas) {
    return canvas.toDataURL("image/png");
  }

  function dataUrlToBytes(dataUrl) {
    var bin = atob(String(dataUrl).split(",")[1]);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function whenFontsReady() {
    if (typeof document === "undefined" || !document.fonts || !document.fonts.load) {
      return Promise.resolve();
    }
    var jobs = FONT_FAMILIES.map(function (family) {
      return document.fonts.load('72px "' + family + '"');
    });
    return Promise.all(jobs).then(function () { return document.fonts.ready; }).catch(function () { return null; });
  }

  function fieldsToStamp(model) {
    model = model || {};
    var out = [];
    function addText(key, value) {
      var v = cleanField(value);
      if (!v) return;
      if (key === "dob") {
        v = formatMDYYYY(v) || (/^\d{2}\/\d{2}\/\d{4}$/.test(v) ? v : "");
        if (!v) return;
      }
      out.push({ kind: "text", key: key, text: v });
    }
    addText("name", model.fullName);
    addText("dob", model.dob);
    addText("medicaid", model.medicaidId);
    addText("record", model.recordNumber);
    if (model.mode !== "upload") {
      if (model.agree) out.push({ kind: "check", key: "agree" });
      if (model.choiceOfProviders) out.push({ kind: "check", key: "providers" });
      if (model.lrpSelf === "yes") out.push({ kind: "check", key: "selfYes" });
      if (model.lrpSelf === "no") out.push({ kind: "check", key: "selfNo" });
    }
    function addImage(key, present) {
      if (present) out.push({ kind: "image", key: key });
    }
    addImage("personSig", model.personSigPng);
    addImage("personPrint", model.personPrintPng);
    addImage("personDate", model.personDatePng);
    if (model.lrpSelf === "no") {
      addImage("lrpSig", model.lrpSigPng);
      addImage("lrpPrint", model.lrpPrintPng);
      addImage("lrpDate", model.lrpDatePng);
      if (model.lrpRelationshipPng) addImage("relationship", true);
      else addText("relationship", model.lrpRelationship);
    }
    if (model.qpEnabled) {
      addImage("qpSig", model.qpSigPng);
      addImage("qpPrint", model.qpPrintPng);
      addImage("qpDate", model.qpDatePng);
    }
    if (model.agencyPng || cleanField(model.providerName)) addImage("agency", true);
    return out;
  }

  function fitImage(img, maxW, maxH) {
    var aw = img.width;
    var ah = img.height;
    if (!aw || !ah) return { w: maxW, h: maxH };
    var a = aw / ah;
    var h = maxH;
    var w = h * a;
    if (w > maxW) {
      w = maxW;
      h = w / a;
    }
    return { w: w, h: h };
  }

  function drawFittedText(page, text, field, font, color, scaleX, scaleY, pageH) {
    var size = field.size;
    while (size > 6.5 && font.widthOfTextAtSize(text, size) > field.maxW) size -= 0.25;
    page.drawText(text, {
      x: field.x * scaleX,
      y: pageH - field.baselineTop * scaleY,
      size: size * Math.min(scaleX, scaleY),
      font: font,
      color: color
    });
  }

  function drawCheck(page, box, scaleX, scaleY, pageH, rgb, cap) {
    var ink = rgb(0.10, 0.15, 0.27);
    var x = box.x * scaleX;
    var top = box.top * scaleY;
    var s = Math.min(scaleX, scaleY);
    var p1 = { x: x + 1.3 * s, y: pageH - (top + 3.6 * s) };
    var p2 = { x: x + 2.9 * s, y: pageH - (top + 5.6 * s) };
    var p3 = { x: x + 5.7 * s, y: pageH - (top + 1.4 * s) };
    page.drawLine({ start: p1, end: p2, thickness: 0.95 * s, color: ink, lineCap: cap });
    page.drawLine({ start: p2, end: p3, thickness: 0.95 * s, color: ink, lineCap: cap });
  }

  function placeImage(page, img, field, scaleX, scaleY, pageH) {
    var maxW = field.maxW * scaleX;
    var maxH = (field.h || field.maxH || 13) * scaleY;
    var dim = field.exact ? { w: maxW, h: maxH } : fitImage(img, maxW, maxH);
    var top = field.lineTop * scaleY - dim.h + (field.hang || 0) * scaleY;
    page.drawImage(img, {
      x: field.x * scaleX,
      y: pageH - (top + dim.h),
      width: dim.w,
      height: dim.h
    });
  }

  function buildPdf(opts) {
    var PDFLib = opts.PDFLib || (typeof window !== "undefined" ? window.PDFLib : null);
    if (!PDFLib) return Promise.reject(new Error("pdf"));
    var model = opts.model || {};
    return PDFLib.PDFDocument.load(opts.templateBytes).then(function (pdf) {
      var page = pdf.getPages()[opts.pageIndex || 0];
      var pageW = page.getWidth();
      var pageH = page.getHeight();
      var scaleX = pageW / 612;
      var scaleY = pageH / 792;
      return pdf.embedFont(PDFLib.StandardFonts.Helvetica).then(function (helv) {
        var stamps = fieldsToStamp(model);
        var images = opts.images || {};
        var jobs = [];
        var keys = [];
        stamps.forEach(function (stamp) {
          if (stamp.kind !== "image") return;
          var src = images[stamp.key];
          if (!src) return;
          var bytes = src instanceof Uint8Array ? src : dataUrlToBytes(src);
          keys.push(stamp.key);
          jobs.push(pdf.embedPng(bytes));
        });
        return Promise.all(jobs).then(function (embedded) {
          var emb = {};
          for (var i = 0; i < keys.length; i++) emb[keys[i]] = embedded[i];
          var black = PDFLib.rgb(0, 0, 0);
          var byKey = {};
          stamps.forEach(function (stamp) { byKey[stamp.key] = stamp; });
          if (byKey.name) drawFittedText(page, byKey.name.text, FIELDS.header.name, helv, black, scaleX, scaleY, pageH);
          if (byKey.dob) drawFittedText(page, byKey.dob.text, FIELDS.header.dob, helv, black, scaleX, scaleY, pageH);
          if (byKey.medicaid) drawFittedText(page, byKey.medicaid.text, FIELDS.header.medicaid, helv, black, scaleX, scaleY, pageH);
          if (byKey.record) drawFittedText(page, byKey.record.text, FIELDS.header.record, helv, black, scaleX, scaleY, pageH);
          var cap = PDFLib.LineCapStyle.Round;
          if (byKey.agree) drawCheck(page, FIELDS.checks.agree, scaleX, scaleY, pageH, PDFLib.rgb, cap);
          if (byKey.providers) drawCheck(page, FIELDS.checks.providers, scaleX, scaleY, pageH, PDFLib.rgb, cap);
          if (byKey.selfYes) drawCheck(page, FIELDS.checks.selfYes, scaleX, scaleY, pageH, PDFLib.rgb, cap);
          if (byKey.selfNo) drawCheck(page, FIELDS.checks.selfNo, scaleX, scaleY, pageH, PDFLib.rgb, cap);
          if (emb.personSig) placeImage(page, emb.personSig, FIELDS.person.sig, scaleX, scaleY, pageH);
          if (emb.personPrint) placeImage(page, emb.personPrint, FIELDS.person.print, scaleX, scaleY, pageH);
          if (emb.personDate) placeImage(page, emb.personDate, FIELDS.person.date, scaleX, scaleY, pageH);
          if (emb.lrpSig) placeImage(page, emb.lrpSig, FIELDS.lrp.sig, scaleX, scaleY, pageH);
          if (emb.lrpPrint) placeImage(page, emb.lrpPrint, FIELDS.lrp.print, scaleX, scaleY, pageH);
          if (emb.lrpDate) placeImage(page, emb.lrpDate, FIELDS.lrp.date, scaleX, scaleY, pageH);
          if (emb.relationship) placeImage(page, emb.relationship, FIELDS.lrp.relationship, scaleX, scaleY, pageH);
          else if (byKey.relationship) drawFittedText(page, byKey.relationship.text, {
            x: FIELDS.lrp.relationship.x,
            baselineTop: FIELDS.lrp.relationship.lineTop - 1.2,
            maxW: FIELDS.lrp.relationship.maxW,
            size: 10
          }, helv, black, scaleX, scaleY, pageH);
          var qpSigField = emb.qpPrint ? FIELDS.qp.sig : FIELDS.qp.sigWide;
          if (emb.qpSig) placeImage(page, emb.qpSig, qpSigField, scaleX, scaleY, pageH);
          if (emb.qpPrint) placeImage(page, emb.qpPrint, FIELDS.qp.print, scaleX, scaleY, pageH);
          if (emb.agency) placeImage(page, emb.agency, FIELDS.qp.agency, scaleX, scaleY, pageH);
          if (emb.qpDate) placeImage(page, emb.qpDate, FIELDS.qp.date, scaleX, scaleY, pageH);
          pdf.setTitle("Plan Signatures");
          pdf.setAuthor("");
          pdf.setSubject("Person-Centered Plan signatures");
          return pdf.save();
        });
      });
    });
  }

  function SignaturePad(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.strokes = [];
    this.current = null;
    this.inkLength = 0;
    this._wSum = 0;
    this._wN = 0;
    this._drawing = false;
    this.color = "#1a2a4a";
    var self = this;
    this._onDown = function (e) { self.start(e); };
    this._onMove = function (e) { self.move(e); };
    this._onUp = function (e) { self.end(e); };
    canvas.addEventListener("pointerdown", this._onDown);
    canvas.addEventListener("pointermove", this._onMove);
    canvas.addEventListener("pointerup", this._onUp);
    canvas.addEventListener("pointercancel", this._onUp);
    canvas.addEventListener("pointerleave", this._onUp);
    this.fit();
  }
  SignaturePad.prototype.avgWidth = function () {
    return this._wN ? this._wSum / this._wN : 2.1;
  };
  SignaturePad.prototype.fit = function () {
    var cssW = this.canvas.clientWidth || 343;
    var cssH = this.canvas.clientHeight || 160;
    var dpr = Math.max((typeof window !== "undefined" && window.devicePixelRatio) || 1, 1);
    this.canvas.width = Math.round(cssW * dpr);
    this.canvas.height = Math.round(cssH * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.redraw();
  };
  SignaturePad.prototype.pos = function (e) {
    var r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, t: (typeof performance !== "undefined" ? performance.now() : Date.now()) };
  };
  SignaturePad.prototype.start = function (e) {
    if (e.buttons !== undefined && e.buttons !== 1 && e.pointerType === "mouse") return;
    e.preventDefault();
    this._drawing = true;
    var p = this.pos(e);
    p.w = 2.3;
    this.current = [p];
    this.strokes.push(this.current);
    this._wSum += p.w;
    this._wN++;
    if (this.canvas.setPointerCapture) {
      try { this.canvas.setPointerCapture(e.pointerId); } catch (err) {}
    }
    this.redraw();
  };
  SignaturePad.prototype.move = function (e) {
    if (!this._drawing || !this.current) return;
    e.preventDefault();
    var p = this.pos(e);
    var prev = this.current[this.current.length - 1];
    var dist = Math.hypot(p.x - prev.x, p.y - prev.y);
    if (dist < 0.4) return;
    var dt = Math.max(1, p.t - prev.t);
    var v = dist / dt;
    var raw = 3.05 - Math.min(v, 1.8) / 1.8 * 2.15;
    if (raw < 0.9) raw = 0.9;
    p.w = prev.w * 0.62 + raw * 0.38;
    this.current.push(p);
    this.inkLength += dist;
    this._wSum += p.w;
    this._wN++;
    this.redraw();
  };
  SignaturePad.prototype.end = function (e) {
    if (!this._drawing) return;
    this._drawing = false;
    if (this.current && this.current.length === 1) this.inkLength += 8;
    this.current = null;
    if (e && this.canvas.releasePointerCapture) {
      try { this.canvas.releasePointerCapture(e.pointerId); } catch (err) {}
    }
    this.redraw();
  };
  SignaturePad.prototype.clear = function () {
    this.strokes = [];
    this.current = null;
    this.inkLength = 0;
    this._wSum = 0;
    this._wN = 0;
    this.redraw();
  };
  SignaturePad.prototype.smooth = function (pts) {
    if (pts.length < 3) return pts.slice();
    var out = [pts[0]];
    for (var i = 1; i < pts.length - 1; i++) {
      var p0 = pts[i - 1], p1 = pts[i], p2 = pts[i + 1];
      out.push({ x: (p0.x + 2 * p1.x + p2.x) / 4, y: (p0.y + 2 * p1.y + p2.y) / 4, w: p1.w, t: p1.t });
    }
    out.push(pts[pts.length - 1]);
    return out;
  };
  SignaturePad.prototype.redraw = function () {
    var ctx = this.ctx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.restore();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = this.color;
    ctx.fillStyle = this.color;
    for (var s = 0; s < this.strokes.length; s++) {
      var raw = this.strokes[s];
      if (!raw.length) continue;
      var pts = this.smooth(raw);
      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(pts[0].x, pts[0].y, (pts[0].w || 2) / 2, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      for (var i = 1; i < pts.length; i++) {
        var a = pts[i - 1], b = pts[i];
        var midX = (a.x + b.x) / 2;
        var midY = (a.y + b.y) / 2;
        ctx.beginPath();
        ctx.lineWidth = b.w || 2;
        if (i === 1) ctx.moveTo(a.x, a.y);
        else ctx.moveTo((pts[i - 2].x + a.x) / 2, (pts[i - 2].y + a.y) / 2);
        ctx.quadraticCurveTo(a.x, a.y, midX, midY);
        ctx.stroke();
      }
    }
  };
  SignaturePad.prototype.toPng = function () {
    if (!this.strokes.length) return null;
    var cssW = this.canvas.clientWidth || 343;
    var cssH = this.canvas.clientHeight || 160;
    var dpr = 2;
    var c = this.canvas.ownerDocument.createElement("canvas");
    c.width = Math.round(cssW * dpr);
    c.height = Math.round(cssH * dpr);
    var ctx = c.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = this.color;
    ctx.fillStyle = this.color;
    for (var s = 0; s < this.strokes.length; s++) {
      var raw = this.strokes[s];
      if (!raw.length) continue;
      var pts = this.smooth(raw);
      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(pts[0].x, pts[0].y, (pts[0].w || 2) / 2, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      for (var i = 1; i < pts.length; i++) {
        var a = pts[i - 1], b = pts[i];
        ctx.beginPath();
        ctx.lineWidth = b.w || 2;
        if (i === 1) ctx.moveTo(a.x, a.y);
        else ctx.moveTo((pts[i - 2].x + a.x) / 2, (pts[i - 2].y + a.y) / 2);
        ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
        ctx.stroke();
      }
    }
    return tightCropCanvas(c).toDataURL("image/png");
  };

  return {
    PROVIDERS: PROVIDERS,
    SIGNATURE_STYLES: SIGNATURE_STYLES,
    PRINT_STYLES: PRINT_STYLES,
    FONT_FAMILIES: FONT_FAMILIES,
    FIELDS: FIELDS,
    PENS: PENS,
    cleanField: cleanField,
    normalizeDob: normalizeDob,
    formatMDYYYY: formatMDYYYY,
    parseHash: parseHash,
    buildClientLink: buildClientLink,
    hashSeed: hashSeed,
    penFromDrawing: penFromDrawing,
    penForSignature: penForSignature,
    penForPrint: penForPrint,
    signatureStyle: signatureStyle,
    printStyle: printStyle,
    renderInkCanvas: renderInkCanvas,
    renderDateCanvas: renderDateCanvas,
    inkStats: inkStats,
    canvasToPng: canvasToPng,
    dataUrlToBytes: dataUrlToBytes,
    whenFontsReady: whenFontsReady,
    fieldsToStamp: fieldsToStamp,
    fitImage: fitImage,
    buildPdf: buildPdf,
    SignaturePad: SignaturePad
  };
});
