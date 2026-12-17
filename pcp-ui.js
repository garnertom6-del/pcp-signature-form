/* Page behavior for the PCP signature form. Stays on the device. */
(function () {
  "use strict";
  var PCP = window.PCP;
  var params = new URLSearchParams(location.search);
  var role = (params.get("for") || "").toLowerCase();
  var replyRef = params.get("reply") || "";
  var prefill = PCP.parseHash(location.hash);
  if (location.hash) {
    history.replaceState(null, document.title, location.pathname + location.search);
  }

  var $ = function (id) { return document.getElementById(id); };
  var nameInput = $("full-name");
  var printInput = $("print-name");
  var dobInput = $("dob");
  var midInput = $("medicaid-id");
  var recInput = $("record-number");
  var providerSelect = $("provider-select");
  var providerCustom = $("provider-custom");
  var providerWrap = $("provider-custom-wrap");
  var dateInput = $("sign-date");
  var lrpDate = $("lrp-date");
  var qpDate = $("qp-date");
  var statusEl = $("status");
  var printDirty = false;
  var qpPrintDirty = false;
  var uploadBytes = null;
  var assets = { pdf: null, blankImg: null };

  function todayISO() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  dateInput.value = todayISO();
  lrpDate.value = todayISO();
  qpDate.value = todayISO();

  PCP.PROVIDERS.forEach(function (name) {
    var opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    providerSelect.appendChild(opt);
  });
  var other = document.createElement("option");
  other.value = "other";
  other.textContent = "Other (type in)...";
  providerSelect.appendChild(other);

  function setStatus(message, kind) {
    statusEl.textContent = message || "";
    statusEl.className = "status" + (kind ? " " + kind : "");
  }
  function mode() {
    var el = document.querySelector('input[name="form-mode"]:checked');
    return el ? el.value : "new";
  }
  function lrpSelf() {
    var el = document.querySelector('input[name="lrp-self"]:checked');
    return el ? el.value : "";
  }
  function providerName() {
    if (providerSelect.value === "other") return PCP.cleanField(providerCustom.value);
    return PCP.cleanField(providerSelect.value);
  }
  function selected(container) {
    return container.getAttribute("data-selected") || "draw";
  }

  function applyProvider(name) {
    var cleaned = PCP.cleanField(name);
    if (!cleaned) {
      providerSelect.value = "";
      providerWrap.hidden = true;
      return;
    }
    var match = null;
    for (var i = 0; i < PCP.PROVIDERS.length; i++) {
      if (PCP.PROVIDERS[i].toLowerCase() === cleaned.toLowerCase()) match = PCP.PROVIDERS[i];
    }
    if (match) {
      providerSelect.value = match;
      providerWrap.hidden = true;
      providerCustom.value = "";
    } else {
      providerSelect.value = "other";
      providerWrap.hidden = false;
      providerCustom.value = cleaned;
    }
  }

  if (prefill.name) {
    nameInput.value = prefill.name;
    printInput.value = prefill.name;
  }
  if (prefill.dob) dobInput.value = prefill.dob;
  if (prefill.mid) midInput.value = prefill.mid;
  if (prefill.rec) recInput.value = prefill.rec;
  if (prefill.provider) applyProvider(prefill.provider);

  if (role === "client") {
    $("staff-panel").hidden = true;
    var banner = $("client-banner");
    banner.hidden = false;
    if (prefill.provider || providerName()) {
      banner.textContent = "You are signing your person-centered plan for " + (providerName() || prefill.provider) + ". Confirm your name and the header details, choose a signature and a handwritten print style, then sign. Nothing you type is sent to a server.";
    }
  }
  if (replyRef) {
    var note = $("reply-note");
    note.hidden = false;
    note.textContent = "Reply reference for your care team: " + replyRef;
  }

  function refreshAgency() {
    var name = providerName();
    $("agency-line").textContent = "Case management agency on the form: " + (name || "—");
  }
  function refreshLink() {
    var link = PCP.buildClientLink({
      origin: location.origin,
      pathname: location.pathname,
      search: location.search,
      includePrivate: $("include-prefill").checked,
      fields: {
        name: nameInput.value,
        dob: dobInput.value,
        mid: midInput.value,
        rec: recInput.value,
        provider: providerName()
      }
    });
    $("client-link").value = link;
  }

  providerSelect.addEventListener("change", function () {
    providerWrap.hidden = providerSelect.value !== "other";
    refreshAgency();
    refreshLink();
  });
  providerCustom.addEventListener("input", function () { refreshAgency(); refreshLink(); });
  ["full-name", "dob", "medicaid-id", "record-number"].forEach(function (id) {
    $(id).addEventListener("input", refreshLink);
  });
  $("include-prefill").addEventListener("change", refreshLink);
  nameInput.addEventListener("input", function () {
    if (!printDirty) printInput.value = nameInput.value;
    schedulePreviews();
  });
  printInput.addEventListener("input", function () {
    printDirty = true;
    schedulePreviews();
  });
  $("qp-name").addEventListener("input", function () {
    if (!qpPrintDirty) $("qp-print-name").value = $("qp-name").value;
    schedulePreviews();
  });
  $("qp-print-name").addEventListener("input", function () {
    qpPrintDirty = true;
    schedulePreviews();
  });

  document.querySelectorAll('input[name="form-mode"]').forEach(function (el) {
    el.addEventListener("change", function () {
      var upload = mode() === "upload";
      $("upload-panel").hidden = !upload;
      $("btn-image").hidden = upload;
    });
  });
  $("pdf-file").addEventListener("change", function () {
    var file = $("pdf-file").files && $("pdf-file").files[0];
    uploadBytes = null;
    if (!file) {
      $("upload-status").textContent = "Choose the one-page Plan Signatures sheet.";
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      uploadBytes = new Uint8Array(reader.result);
      $("upload-status").textContent = "PDF ready. Signatures you add will be stamped on this file. Existing writing stays.";
    };
    reader.readAsArrayBuffer(file);
  });

  document.querySelectorAll('input[name="lrp-self"]').forEach(function (el) {
    el.addEventListener("change", function () {
      $("lrp-panel").hidden = lrpSelf() !== "no";
      if (lrpSelf() === "no") fitPads();
    });
  });
  $("qp-enable").addEventListener("change", function () {
    $("qp-panel").hidden = !$("qp-enable").checked;
    if ($("qp-enable").checked) fitPads();
  });

  var pads = {};
  function makePad(id) {
    var canvas = $(id);
    var pad = new PCP.SignaturePad(canvas);
    pads[id] = pad;
    return pad;
  }
  var personPad = makePad("signature-pad");
  var printPad = makePad("print-pad");
  var lrpPad = makePad("lrp-signature-pad");
  var lrpPrintPad = makePad("lrp-print-pad");
  var qpPad = makePad("qp-signature-pad");
  var qpPrintPad = makePad("qp-print-pad");
  $("clear-pad").addEventListener("click", function () { personPad.clear(); });
  $("clear-print").addEventListener("click", function () { printPad.clear(); });
  $("clear-lrp-pad").addEventListener("click", function () { lrpPad.clear(); });
  $("clear-lrp-print").addEventListener("click", function () { lrpPrintPad.clear(); });
  $("clear-qp-pad").addEventListener("click", function () { qpPad.clear(); });
  $("clear-qp-print").addEventListener("click", function () { qpPrintPad.clear(); });
  window.addEventListener("resize", fitPads);
  function fitPads() {
    Object.keys(pads).forEach(function (id) {
      if (pads[id].canvas.offsetParent !== null) pads[id].fit();
    });
  }

  function mountStyles(container, kind) {
    var styles = kind === "sig" ? PCP.SIGNATURE_STYLES : PCP.PRINT_STYLES;
    var attr = kind === "sig" ? "data-sig" : "data-print";
    container.textContent = "";
    var draw = document.createElement("button");
    draw.type = "button";
    draw.className = "style-card";
    draw.setAttribute(attr, "draw");
    draw.innerHTML = '<span class="label">Draw</span><span class="hint">Use your finger</span>';
    container.appendChild(draw);
    styles.forEach(function (style) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "style-card";
      btn.setAttribute(attr, style.id);
      var label = document.createElement("span");
      label.className = "label";
      label.textContent = style.label;
      var canvas = document.createElement("canvas");
      canvas.width = 280;
      canvas.height = 96;
      btn.appendChild(label);
      btn.appendChild(canvas);
      container.appendChild(btn);
    });
    function press(id) {
      container.setAttribute("data-selected", id);
      container.querySelectorAll(".style-card").forEach(function (btn) {
        btn.setAttribute("aria-pressed", btn.getAttribute(attr) === id ? "true" : "false");
      });
      toggleDraw(container, id);
      schedulePreviews();
    }
    container.addEventListener("click", function (e) {
      var btn = e.target.closest(".style-card");
      if (!btn || !container.contains(btn)) return;
      press(btn.getAttribute(attr));
    });
    press(container.getAttribute("data-selected"));
  }
  function toggleDraw(container, id) {
    var map = {
      "sig-styles": "sig-draw-panel",
      "print-styles": "print-draw-panel",
      "lrp-sig-styles": "lrp-draw-panel",
      "lrp-print-styles": "lrp-print-draw-panel",
      "qp-sig-styles": "qp-draw-panel",
      "qp-print-styles": "qp-print-draw-panel"
    };
    var panel = $(map[container.id]);
    if (panel) panel.hidden = id !== "draw";
    if (id === "draw") fitPads();
  }
  mountStyles($("sig-styles"), "sig");
  mountStyles($("print-styles"), "print");
  mountStyles($("lrp-sig-styles"), "sig");
  mountStyles($("lrp-print-styles"), "print");
  mountStyles($("qp-sig-styles"), "sig");
  mountStyles($("qp-print-styles"), "print");

  function previewText(value) {
    var v = PCP.cleanField(value);
    return v || "Name";
  }
  function paintInto(canvas, rendered) {
    var cssW = canvas.clientWidth || canvas.width || 140;
    var cssH = canvas.clientHeight || 52;
    if (canvas.classList.contains("preview-canvas")) cssH = canvas.clientHeight || 84;
    var dpr = 2;
    canvas.width = Math.max(2, Math.round(cssW * dpr));
    canvas.height = Math.max(2, Math.round(cssH * dpr));
    var ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!rendered) return;
    var scale = Math.min(canvas.width / rendered.width, canvas.height / rendered.height);
    var w = rendered.width * scale;
    var h = rendered.height * scale;
    ctx.drawImage(rendered, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  }
  var previewTimer = 0;
  function schedulePreviews() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreviews, 60);
  }
  function refreshPreviews() {
    return PCP.whenFontsReady().then(function () {
      paintGroup($("sig-styles"), "sig", previewText(nameInput.value), null);
      paintGroup($("print-styles"), "print", previewText(printInput.value), selected($("sig-styles")));
      paintGroup($("lrp-sig-styles"), "sig", previewText($("lrp-name").value), null);
      paintGroup($("lrp-print-styles"), "print", previewText($("lrp-name").value), selected($("lrp-sig-styles")));
      paintGroup($("qp-sig-styles"), "sig", previewText($("qp-name").value), null);
      paintGroup($("qp-print-styles"), "print", previewText($("qp-print-name").value), selected($("qp-sig-styles")));
      var sigChoice = selected($("sig-styles"));
      var pen = PCP.penForSignature(sigChoice, personPad.avgWidth());
      if (sigChoice === "draw") {
        paintInto($("sig-preview"), null);
      } else {
        paintInto($("sig-preview"), PCP.renderInkCanvas({
          text: previewText(nameInput.value), fontFamily: pen.fontFamily, pen: pen, kind: "cursive", salt: "preview-sig", fontSize: 86
        }));
      }
      var printChoice = selected($("print-styles"));
      if (printChoice === "draw") paintInto($("print-preview"), null);
      else {
        var pp = PCP.penForPrint(pen, printChoice);
        paintInto($("print-preview"), PCP.renderInkCanvas({
          text: previewText(printInput.value), fontFamily: pp.fontFamily, pen: pp, kind: "print", salt: "preview-print", fontSize: 80
        }));
      }
    }).catch(function () {});
  }
  function paintGroup(container, kind, text, sigChoice) {
    var penBase = PCP.penForSignature(sigChoice || selected(container) || "ballpoint", 2.2);
    container.querySelectorAll("canvas").forEach(function (canvas) {
      var btn = canvas.parentNode;
      var id = btn.getAttribute(kind === "sig" ? "data-sig" : "data-print");
      if (!id || id === "draw") return;
      var rendered;
      if (kind === "sig") {
        var pen = PCP.penForSignature(id, 2.2);
        rendered = PCP.renderInkCanvas({ text: text, fontFamily: pen.fontFamily, pen: pen, kind: "cursive", salt: "card-" + id, fontSize: 64 });
      } else {
        var pp = PCP.penForPrint(penBase, id);
        rendered = PCP.renderInkCanvas({ text: text, fontFamily: pp.fontFamily, pen: pp, kind: "print", salt: "card-p-" + id, fontSize: 60 });
      }
      paintInto(canvas, rendered);
    });
  }

  function renderBundle(nameText, dateIso, sigChoice, printChoice, sigPad, printPad, salt) {
    var pen = PCP.penForSignature(sigChoice, sigPad ? sigPad.avgWidth() : 2.1);
    var sigPng = null;
    var printPng = null;
    var datePng = null;
    if (sigChoice === "draw") sigPng = sigPad ? sigPad.toPng() : null;
    else if (nameText) {
      sigPng = PCP.canvasToPng(PCP.renderInkCanvas({
        text: nameText, fontFamily: pen.fontFamily, pen: pen, kind: "cursive", salt: salt + "-sig", fontSize: 86
      }));
    }
    if (printChoice === "draw") printPng = printPad ? printPad.toPng() : null;
    else if (nameText) {
      var pp = PCP.penForPrint(pen, printChoice);
      printPng = PCP.canvasToPng(PCP.renderInkCanvas({
        text: nameText, fontFamily: pp.fontFamily, pen: pp, kind: "print", salt: salt + "-print", fontSize: 78
      }));
    }
    var md = PCP.formatMDYYYY(dateIso);
    if (md && (sigPng || nameText)) {
      datePng = PCP.canvasToPng(PCP.renderDateCanvas({
        text: md, fontFamily: pen.fontFamily, pen: pen, salt: salt + "-date"
      }));
    }
    return { pen: pen, sigPng: sigPng, printPng: printPng, datePng: datePng };
  }

  function handwritingPng(text, pen, styleId, salt) {
    var cleaned = PCP.cleanField(text);
    if (!cleaned) return null;
    var style = styleId === "draw" ? "neat" : styleId;
    var pp = PCP.penForPrint(pen, style);
    return PCP.canvasToPng(PCP.renderInkCanvas({
      text: cleaned, fontFamily: pp.fontFamily, pen: pp, kind: "print", salt: salt, fontSize: 72
    }));
  }

  function buildModel() {
    return PCP.whenFontsReady().then(function () {
      var clientName = PCP.cleanField(nameInput.value);
      var printName = PCP.cleanField(printInput.value) || clientName;
      var sigChoice = selected($("sig-styles"));
      var printChoice = selected($("print-styles"));
      var clientPen = PCP.penForSignature(sigChoice, personPad.avgWidth());
      var client = {
        pen: clientPen,
        sigPng: sigChoice === "draw" ? personPad.toPng() : (clientName ? PCP.canvasToPng(PCP.renderInkCanvas({
          text: clientName, fontFamily: clientPen.fontFamily, pen: clientPen, kind: "cursive", salt: "client-sig", fontSize: 86
        })) : null),
        printPng: printChoice === "draw" ? printPad.toPng() : (printName ? PCP.canvasToPng(PCP.renderInkCanvas({
          text: printName, fontFamily: PCP.penForPrint(clientPen, printChoice).fontFamily, pen: PCP.penForPrint(clientPen, printChoice), kind: "print", salt: "client-print", fontSize: 78
        })) : null),
        datePng: PCP.formatMDYYYY(dateInput.value) ? PCP.canvasToPng(PCP.renderDateCanvas({
          text: PCP.formatMDYYYY(dateInput.value), fontFamily: clientPen.fontFamily, pen: clientPen, salt: "client-date"
        })) : null
      };
      var lrp = { sigPng: null, printPng: null, datePng: null, pen: client.pen };
      if (lrpSelf() === "no") {
        lrp = renderBundle(
          PCP.cleanField($("lrp-name").value),
          lrpDate.value,
          selected($("lrp-sig-styles")),
          selected($("lrp-print-styles")),
          lrpPad,
          lrpPrintPad,
          "lrp"
        );
      }
      var qpOn = $("qp-enable").checked;
      var qp = { sigPng: null, printPng: null, datePng: null, pen: PCP.penForSignature(selected($("qp-sig-styles")), qpPad.avgWidth()) };
      if (qpOn) {
        var qpName = PCP.cleanField($("qp-name").value);
        var qpPrint = PCP.cleanField($("qp-print-name").value) || qpName;
        qp = renderBundle(qpName, qpDate.value, selected($("qp-sig-styles")), selected($("qp-print-styles")), qpPad, qpPrintPad, "qp");
        if (selected($("qp-print-styles")) !== "draw" && qpPrint) {
          var qpp = PCP.penForPrint(qp.pen, selected($("qp-print-styles")));
          qp.printPng = PCP.canvasToPng(PCP.renderInkCanvas({
            text: qpPrint, fontFamily: qpp.fontFamily, pen: qpp, kind: "print", salt: "qp-print", fontSize: 72
          }));
        }
      }
      var agencySourcePen = qpOn ? qp.pen : client.pen;
      var agencyStyle = qpOn ? selected($("qp-print-styles")) : selected($("print-styles"));
      var agencyPng = handwritingPng(providerName(), agencySourcePen, agencyStyle, "agency");
      var relationshipPng = null;
      if (lrpSelf() === "no") {
        relationshipPng = handwritingPng($("lrp-relationship").value, lrp.pen || client.pen, selected($("lrp-print-styles")), "rel");
      }
      var model = {
        mode: mode(),
        fullName: clientName,
        dob: dobInput.value,
        medicaidId: midInput.value,
        recordNumber: recInput.value,
        providerName: providerName(),
        signatureDate: dateInput.value,
        agree: $("chk-agree").checked,
        choiceOfProviders: $("chk-providers").checked,
        iddChoice: false,
        lrpSelf: lrpSelf(),
        lrpName: PCP.cleanField($("lrp-name").value),
        lrpRelationship: PCP.cleanField($("lrp-relationship").value),
        lrpDate: lrpDate.value,
        personSigPng: client.sigPng,
        personPrintPng: client.printPng,
        personDatePng: client.datePng,
        lrpSigPng: lrp.sigPng,
        lrpPrintPng: lrp.printPng,
        lrpDatePng: lrp.datePng,
        lrpRelationshipPng: relationshipPng,
        qpEnabled: qpOn,
        qpName: PCP.cleanField($("qp-name").value),
        qpDate: qpDate.value,
        qpSigPng: qp.sigPng,
        qpPrintPng: qp.printPng,
        qpDatePng: qp.datePng,
        agencyPng: agencyPng,
        signatureStyleId: selected($("sig-styles")),
        printStyleId: selected($("print-styles")),
        replyRef: replyRef
      };
      return {
        model: model,
        images: {
          personSig: model.personSigPng,
          personPrint: model.personPrintPng,
          personDate: model.personDatePng,
          lrpSig: model.lrpSigPng,
          lrpPrint: model.lrpPrintPng,
          lrpDate: model.lrpDatePng,
          relationship: model.lrpRelationshipPng,
          qpSig: model.qpSigPng,
          qpPrint: model.qpPrintPng,
          qpDate: model.qpDatePng,
          agency: model.agencyPng
        }
      };
    });
  }

  function validate(kind) {
    var errors = [];
    var focusEl = null;
    function need(cond, message, el) {
      if (!cond) { errors.push(message); focusEl = focusEl || el; }
    }
    if (kind === "prefill") {
      need(nameInput.value.trim() || dobInput.value || midInput.value.trim() || recInput.value.trim() || providerName(), "Enter at least one header field or a provider.", nameInput);
      if (mode() === "upload") need(!!uploadBytes, "Choose the current PCP PDF.", $("pdf-file"));
      return { ok: errors.length === 0, errors: errors, focusEl: focusEl };
    }
    if (mode() === "upload") need(!!uploadBytes, "Choose the current PCP PDF.", $("pdf-file"));
    need(nameInput.value.trim(), "Enter the name.", nameInput);
    need(dateInput.value, "Enter the date.", dateInput);
    if (mode() !== "upload") {
      need($("chk-agree").checked && $("chk-providers").checked, "Check the first two boxes in Section I to agree with the plan and the choice of providers.", $("chk-agree"));
      need(!!lrpSelf(), "Say whether you are your own legally responsible person.", $("lrp-yes"));
      need(!!providerName(), "Choose the provider, or type a provider name.", providerSelect);
    }
    if (selected($("sig-styles")) === "draw") need(personPad.inkLength >= 12, "Draw the signature, or choose a handwriting style.", $("signature-pad"));
    if (selected($("print-styles")) === "draw") need(printPad.inkLength >= 8, "Draw the printed name, or choose a print style.", $("print-pad"));
    need($("consent").checked, "Check the box to agree to use an electronic signature.", $("consent"));
    if (lrpSelf() === "no") {
      need($("lrp-name").value.trim(), "Enter the legally responsible person’s name.", $("lrp-name"));
      need($("lrp-relationship").value.trim(), "Enter the relationship to the individual.", $("lrp-relationship"));
      need(lrpDate.value, "Enter the legally responsible person’s date.", lrpDate);
      if (selected($("lrp-sig-styles")) === "draw") need(lrpPad.inkLength >= 12, "Draw the legally responsible person’s signature, or choose a style.", $("lrp-signature-pad"));
      if (selected($("lrp-print-styles")) === "draw") need(lrpPrintPad.inkLength >= 8, "Draw the legally responsible person’s printed name, or choose a print style.", $("lrp-print-pad"));
    }
    if ($("qp-enable").checked) {
      need($("qp-name").value.trim(), "Enter the QP name.", $("qp-name"));
      need(qpDate.value, "Enter the QP date.", qpDate);
      if (selected($("qp-sig-styles")) === "draw") need(qpPad.inkLength >= 12, "Draw the QP signature, or choose a style.", $("qp-signature-pad"));
      if (selected($("qp-print-styles")) === "draw") need(qpPrintPad.inkLength >= 8, "Draw the QP printed name, or choose a print style.", $("qp-print-pad"));
    }
    return { ok: errors.length === 0, errors: errors, focusEl: focusEl };
  }

  function loadAssets() {
    if (assets.pdf) return Promise.resolve(assets);
    return Promise.all([
      fetch("assets/plan-signatures-blank.pdf").then(function (r) { if (!r.ok) throw new Error("pdf"); return r.arrayBuffer(); }),
      new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () { resolve(img); };
        img.onerror = function () { reject(new Error("png")); };
        img.src = "assets/plan-signatures-blank.png";
      })
    ]).then(function (vals) {
      assets.pdf = vals[0];
      assets.blankImg = vals[1];
      return assets;
    });
  }

  function templateBytes() {
    if (mode() === "upload" && uploadBytes) return uploadBytes;
    return assets.pdf;
  }

  function makePdf(built) {
    return loadAssets().then(function () {
      return PCP.buildPdf({
        templateBytes: templateBytes(),
        model: built.model,
        images: built.images,
        PDFLib: window.PDFLib
      });
    });
  }

  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      if (!src) { resolve(null); return; }
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error("image")); };
      img.src = src;
    });
  }

  function makePagePng(built) {
    return loadAssets().then(function () {
      var imgs = built.images;
      var keys = Object.keys(imgs);
      return Promise.all(keys.map(function (k) { return loadImage(imgs[k]); })).then(function (loaded) {
        var map = {};
        keys.forEach(function (k, i) { map[k] = loaded[i]; });
        var scale = assets.blankImg.width / 612;
        var canvas = document.createElement("canvas");
        canvas.width = assets.blankImg.width;
        canvas.height = assets.blankImg.height;
        var ctx = canvas.getContext("2d");
        ctx.drawImage(assets.blankImg, 0, 0);
        ctx.fillStyle = "#000";
        ctx.textBaseline = "alphabetic";
        var stamps = PCP.fieldsToStamp(built.model);
        var byKey = {};
        stamps.forEach(function (s) { byKey[s.key] = s; });
        function textAt(key, field) {
          if (!byKey[key]) return;
          var size = field.size * scale;
          ctx.font = size + "px Helvetica, Arial, sans-serif";
          ctx.fillText(byKey[key].text, field.x * scale, field.baselineTop * scale);
        }
        textAt("name", PCP.FIELDS.header.name);
        textAt("dob", PCP.FIELDS.header.dob);
        textAt("medicaid", PCP.FIELDS.header.medicaid);
        textAt("record", PCP.FIELDS.header.record);
        function check(key, box) {
          if (!byKey[key]) return;
          ctx.strokeStyle = "#1a2a4a";
          ctx.lineWidth = 1.4 * scale / 1.5;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo((box.x + 1.3) * scale, (box.top + 3.6) * scale);
          ctx.lineTo((box.x + 2.9) * scale, (box.top + 5.6) * scale);
          ctx.lineTo((box.x + 5.7) * scale, (box.top + 1.4) * scale);
          ctx.stroke();
        }
        check("agree", PCP.FIELDS.checks.agree);
        check("providers", PCP.FIELDS.checks.providers);
        check("selfYes", PCP.FIELDS.checks.selfYes);
        check("selfNo", PCP.FIELDS.checks.selfNo);
        function place(img, field) {
          if (!img) return;
          var dim = field.exact ? { w: field.maxW, h: field.h || 13 } : PCP.fitImage(img, field.maxW, field.h || 13);
          var top = field.lineTop - dim.h + (field.hang || 0);
          ctx.drawImage(img, field.x * scale, top * scale, dim.w * scale, dim.h * scale);
        }
        place(map.personSig, PCP.FIELDS.person.sig);
        place(map.personPrint, PCP.FIELDS.person.print);
        place(map.personDate, PCP.FIELDS.person.date);
        place(map.lrpSig, PCP.FIELDS.lrp.sig);
        place(map.lrpPrint, PCP.FIELDS.lrp.print);
        place(map.lrpDate, PCP.FIELDS.lrp.date);
        place(map.relationship, PCP.FIELDS.lrp.relationship);
        place(map.qpSig, map.qpPrint ? PCP.FIELDS.qp.sig : PCP.FIELDS.qp.sigWide);
        place(map.qpPrint, PCP.FIELDS.qp.print);
        place(map.agency, PCP.FIELDS.qp.agency);
        place(map.qpDate, PCP.FIELDS.qp.date);
        return PCP.dataUrlToBytes(canvas.toDataURL("image/png"));
      });
    });
  }

  function downloadBytes(bytes, mime, filename) {
    var blob = new Blob([bytes], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    return blob;
  }
  function fileName(ext) {
    return "PCP-Plan-Signatures-" + (dateInput.value || todayISO()) + "." + ext;
  }

  function recordFrom(built) {
    var m = built.model;
    return {
      documentType: "PCP_Plan_Signatures",
      schemaVersion: 3,
      fullName: m.fullName,
      dob: PCP.normalizeDob(m.dob),
      medicaidId: PCP.cleanField(m.medicaidId),
      recordNumber: PCP.cleanField(m.recordNumber),
      providerName: m.providerName,
      signatureDate: m.signatureDate,
      signatureStyleId: m.signatureStyleId,
      printStyleId: m.printStyleId,
      mode: m.mode,
      replyRef: m.replyRef,
      iddChoice: false,
      sectionI: {
        agreeWithPcp: !!m.agree,
        choiceOfProviders: !!m.choiceOfProviders,
        iddChoice: false,
        legallyResponsibleSelf: m.lrpSelf === "yes",
        lrpPrintName: m.lrpSelf === "no" ? m.lrpName : "",
        lrpRelationship: m.lrpSelf === "no" ? m.lrpRelationship : ""
      },
      sectionII: {
        signed: !!m.qpEnabled,
        qpName: m.qpEnabled ? m.qpName : "",
        caseManagementAgency: m.providerName
      },
      signedAt: new Date().toISOString()
    };
  }

  function run(kind, fn) {
    var result = validate(kind);
    if (!result.ok) {
      setStatus(result.errors.join(" "), "error");
      if (result.focusEl && result.focusEl.focus) result.focusEl.focus();
      return;
    }
    setStatus("");
    buildModel().then(fn).catch(function () {
      setStatus("Could not create the file. Refresh and try again.", "error");
    });
  }

  $("btn-pdf").addEventListener("click", function () {
    run("signed", function (built) {
      return makePdf(built).then(function (bytes) {
        downloadBytes(bytes, "application/pdf", fileName("pdf"));
        var who = providerName();
        setStatus(who ? "Signed PDF downloaded. Send it back to " + who + "." : "Signed PDF downloaded.", "ok");
      });
    });
  });
  $("btn-prefill").addEventListener("click", function () {
    run("prefill", function (built) {
      built.model.personSigPng = null;
      built.model.personPrintPng = null;
      built.model.personDatePng = null;
      built.model.lrpSigPng = null;
      built.model.lrpPrintPng = null;
      built.model.lrpDatePng = null;
      built.model.qpSigPng = null;
      built.model.qpPrintPng = null;
      built.model.qpDatePng = null;
      built.model.agree = false;
      built.model.choiceOfProviders = false;
      built.model.lrpSelf = "";
      built.images = { agency: built.images.agency };
      return makePdf(built).then(function (bytes) {
        downloadBytes(bytes, "application/pdf", "PCP-Plan-Signatures-prefilled-" + todayISO() + ".pdf");
        setStatus("Pre-filled PDF downloaded. Empty header boxes were left blank.", "ok");
      });
    });
  });
  $("btn-image").addEventListener("click", function () {
    run("signed", function (built) {
      if (mode() === "upload") {
        setStatus("For an uploaded PDF, download the signed PDF. The picture download is for a new form.", "error");
        return;
      }
      return makePagePng(built).then(function (bytes) {
        downloadBytes(bytes, "image/png", fileName("png"));
        setStatus("Image downloaded. You can also download the signed PDF.", "ok");
      });
    });
  });
  $("btn-json").addEventListener("click", function () {
    run("signed", function (built) {
      var json = JSON.stringify(recordFrom(built), null, 2);
      downloadBytes(new TextEncoder().encode(json), "application/json", fileName("json"));
      setStatus("Office proof file downloaded. It stays on this device.", "ok");
    });
  });
  $("btn-share").addEventListener("click", function () {
    run("signed", function (built) {
      return makePdf(built).then(function (bytes) {
        var blob = new Blob([bytes], { type: "application/pdf" });
        var who = providerName();
        var text = who ? "Signed Plan Signatures page — " + who : "Signed Plan Signatures page";
        if (replyRef) text += " (ref " + replyRef + ")";
        var file = new File([blob], fileName("pdf"), { type: "application/pdf" });
        if (!navigator.share) {
          downloadBytes(bytes, "application/pdf", fileName("pdf"));
          setStatus("Sharing is not available in this browser. The signed PDF was downloaded.", "ok");
          return;
        }
        var payload = { title: "Person-Centered Plan (PCP) Signature", text: text, files: [file] };
        if (navigator.canShare && !navigator.canShare(payload)) {
          downloadBytes(bytes, "application/pdf", fileName("pdf"));
          setStatus("This browser could not share the file. The signed PDF was downloaded.", "ok");
          return;
        }
        return navigator.share(payload).then(function () {
          setStatus("Share sheet opened.", "ok");
        }).catch(function (err) {
          if (err && err.name === "AbortError") return;
          downloadBytes(bytes, "application/pdf", fileName("pdf"));
          setStatus("Could not open Share. The signed PDF was downloaded.", "ok");
        });
      });
    });
  });
  $("btn-copy-link").addEventListener("click", function () {
    refreshLink();
    var link = $("client-link").value;
    var done = function () { setStatus("Client link copied.", "ok"); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(done).catch(function () {
        $("client-link").focus();
        $("client-link").select();
        setStatus("Select the link and copy it.", "ok");
      });
    } else {
      $("client-link").focus();
      $("client-link").select();
      setStatus("Select the link and copy it.", "ok");
    }
  });

  refreshAgency();
  refreshLink();
  loadAssets().catch(function () {
    setStatus("The blank form could not be loaded. Refresh and try again.", "error");
  });
  PCP.whenFontsReady().then(refreshPreviews);

  window.PCPForm = {
    buildModel: buildModel,
    providerName: providerName,
    mode: mode,
    replyRef: replyRef,
    role: role
  };
})();
