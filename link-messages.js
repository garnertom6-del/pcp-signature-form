(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.LinkMessages = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  var PAGES_URL = "https://garnertom6-del.github.io/pcp-signature-form/";
  /* The Worker that keeps a signing session across Client, optional QP (Section II),
     and optional NP/LP (Section III) signing stages. */
  var API_BASE = "https://pcp-signature-sessions.garnertom6.workers.dev";
  var SESSION_TOKEN = /^[A-Za-z0-9_-]{24,64}$/;
  var CLIENT_INVITE_STEPS = "Please sign your signature page — it only takes a minute:\n1. Tap the link below to open your form\n2. Draw your signature or tap Adopt Signature\n3. Tap Submit when done";
  var QP_INVITE_TEXT = "A PCP signature page is ready for your Section II signature.";
  var NP_INVITE_TEXT = "A PCP signature page is ready for your Section III (Service Order) signature.";
  var COMPLETED_NOTIFY_TEXT = "A PCP signature page has been signed and submitted.";
  var MAX_AGENCY = 120;

  function normalizeReply(value) {
    var n = String(value || "").replace(/[^\d+]/g, "");
    var digits = n.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) return "";
    return "+" + digits;
  }

  function pageBase(href) {
    var url = new URL(href);
    var host = url.hostname.toLowerCase();
    if (host === "garnertom6-del.github.io") return PAGES_URL;
    return url.origin + url.pathname;
  }

  function cleanPrefillValue(value) {
    var v = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
    if (!v) return "";
    if (/none reported by client/i.test(v)) return "";
    return v.slice(0, 200);
  }

  function normalizeDob(value) {
    var v = cleanPrefillValue(value);
    if (!v) return "";
    var iso = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (iso) return iso[1] + "-" + String(iso[2]).padStart(2, "0") + "-" + String(iso[3]).padStart(2, "0");
    var us = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (us) return us[3] + "-" + String(us[1]).padStart(2, "0") + "-" + String(us[2]).padStart(2, "0");
    return "";
  }

  function hashParams(hrefOrHash) {
    var raw = String(hrefOrHash || "");
    if (raw.indexOf("://") !== -1) {
      try {
        raw = new URL(raw).hash || "";
      } catch (e) {
        raw = "";
      }
    }
    if (raw.charAt(0) === "#") raw = raw.slice(1);
    return new URLSearchParams(raw);
  }

  function parseHash(hash) {
    var q = hashParams(hash);
    return {
      name: cleanPrefillValue(q.get("name")),
      dob: normalizeDob(q.get("dob")),
      mid: cleanPrefillValue(q.get("mid")),
      rec: cleanPrefillValue(q.get("rec")),
      provider: cleanPrefillValue(q.get("provider"))
    };
  }

  function clientLink(pageHref, reply, prefill) {
    var url = new URL(pageBase(pageHref));
    url.hash = "";
    url.search = "";
    url.searchParams.set("for", "client");
    var clean = normalizeReply(reply);
    if (clean) url.searchParams.set("reply", clean);
    if (prefill) {
      var fields = parseHash("#name=" + encodeURIComponent(cleanPrefillValue(prefill.name))
        + "&dob=" + encodeURIComponent(prefill.dob || "")
        + "&mid=" + encodeURIComponent(cleanPrefillValue(prefill.mid))
        + "&rec=" + encodeURIComponent(cleanPrefillValue(prefill.rec))
        + "&provider=" + encodeURIComponent(cleanPrefillValue(prefill.provider)));
      var h = new URLSearchParams();
      if (fields.name) h.set("name", fields.name);
      if (fields.dob) h.set("dob", fields.dob);
      if (fields.mid) h.set("mid", fields.mid);
      if (fields.rec) h.set("rec", fields.rec);
      if (fields.provider) h.set("provider", fields.provider);
      var hs = h.toString();
      if (hs) url.hash = hs;
    }
    var out = url.toString();
    if (out.indexOf("https://") !== 0 && out.indexOf("http://") !== 0) {
      throw new Error("Client link must be an absolute http(s) URL");
    }
    return out;
  }

  function withLink(text, link) {
    var lead = String(text || "").replace(/[\r\n]+/g, " ").replace(/[\s:.]+$/, "");
    return lead + ": " + link;
  }

  function inviteBody(link) {
    return withLink("Please sign your plan signatures page. Open this link, sign, and send the file back.", link);
  }

  /* ---- Tokenized session links (tokens strictly in URL #fragment, never query string) ---- */

  function localApi(value) {
    if (typeof value !== "string" || !value) return "";
    try {
      var target = new URL(value);
      if (target.protocol !== "http:" && target.protocol !== "https:") return "";
      return (target.origin + target.pathname).replace(/\/+$/, "");
    } catch (e) {
      return "";
    }
  }
  function apiBase(href, configured) {
    var url;
    try { url = new URL(href); } catch (e) { return API_BASE; }
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return API_BASE;
    return localApi(url.searchParams.get("api")) || localApi(configured) || API_BASE;
  }

  function tokenLink(pageHref, key, token, label) {
    var t = String(token == null ? "" : token);
    if (!SESSION_TOKEN.test(t)) throw new Error(label + " link needs a valid session token");
    var base = pageBase(pageHref);
    if (base.indexOf("https://") !== 0 && base.indexOf("http://") !== 0) base = PAGES_URL;
    return base + "#" + key + "=" + t;
  }

  function hasHashKey(href, key) {
    try {
      var h = hashParams(href);
      return h.has(key);
    } catch (e) {
      return false;
    }
  }

  function hashToken(href, key) {
    try {
      var raw = hashParams(href).get(key) || "";
      return SESSION_TOKEN.test(raw) ? raw : "";
    } catch (e) {
      return "";
    }
  }

  /* Client one-tap tokenized link: #client=<token> (zero PHI in URL) */
  function hasClientToken(href) {
    return hasHashKey(href, "client");
  }
  function clientToken(href) {
    return hashToken(href, "client");
  }
  function clientTokenLink(pageHref, token) {
    return tokenLink(pageHref, "client", token, "Client");
  }
  function clientInviteBody(link, agencyName) {
    var agency = cleanPrefillValue(agencyName).slice(0, MAX_AGENCY).trim();
    var greet = agency ? "Hi, this is " + agency + ". " : "Hi! ";
    return greet + CLIENT_INVITE_STEPS + "\n" + String(link || "").trim();
  }

  /* QP Section II tokenized link: #qp=<token> (never ?qp= in generated links) */
  function hasQpParam(href) {
    if (hasHashKey(href, "qp")) return true;
    try { return new URL(href).searchParams.has("qp"); } catch (e) { return false; }
  }
  function qpToken(href) {
    var fromHash = hashToken(href, "qp");
    if (fromHash) return fromHash;
    var raw = "";
    try { raw = new URL(href).searchParams.get("qp") || ""; } catch (e) { raw = ""; }
    return SESSION_TOKEN.test(raw) ? raw : "";
  }
  function qpLink(pageHref, token) {
    return tokenLink(pageHref, "qp", token, "QP");
  }
  function qpInviteBody(link) {
    return withLink(QP_INVITE_TEXT, link);
  }

  /* NP / Licensed Professional Section III tokenized link: #np=<token> */
  function hasNpParam(href) {
    return hasHashKey(href, "np");
  }
  function npToken(href) {
    return hashToken(href, "np");
  }
  function npLink(pageHref, token) {
    return tokenLink(pageHref, "np", token, "NP");
  }
  function npInviteBody(link) {
    return withLink(NP_INVITE_TEXT, link);
  }

  function completedNotifyBody(link) {
    return withLink(COMPLETED_NOTIFY_TEXT, link);
  }

  function qpAgency(href) {
    var raw = "";
    try {
      raw = hashParams(href).get("agency") || new URL(href).searchParams.get("agency") || "";
    } catch (e) { raw = ""; }
    return cleanPrefillValue(raw).slice(0, MAX_AGENCY).trim();
  }

  /* US numbers become +1XXXXXXXXXX. Other countries need + and 10 to 15 digits. */
  function e164(value) {
    if (typeof value !== "string") return "";
    var text = value.trim();
    if (!/^\+?[\d\s().-]+$/.test(text)) return "";
    var digits = text.replace(/\D/g, "");
    if (text.charAt(0) === "+") {
      if (digits.charAt(0) === "1") return digits.length === 11 ? "+" + digits : "";
      return /^[2-9]\d{9,14}$/.test(digits) ? "+" + digits : "";
    }
    if (digits.length === 10) return "+1" + digits;
    if (digits.length === 11 && digits.charAt(0) === "1") return "+" + digits;
    return "";
  }

  /* One column order for spreadsheet imports and the editable staff table. */
  var BATCH_COLUMNS = [
    ["label", "Label/Ref"], ["name", "Client Name"], ["dob", "DOB"],
    ["medicaidId", "Medicaid ID"], ["recordNumber", "Record #"], ["pcpDate", "PCP Date"],
    ["agencyName", "Agency"], ["clientPhone", "Client Phone"], ["includeQp", "Include QP"],
    ["qpPhone", "QP Phone"], ["includeNp", "Include NP"], ["npPhone", "NP Phone"]
  ];

  function batchRows(text) {
    text = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    // A pasted spreadsheet can contain unquoted commas. Ignore tabs inside quotes.
    var first = text.replace(/"[^"]*"/g, "_").split("\n").find(function (line) { return line.trim(); });
    if (!first) return [];
    var delimiter = first.indexOf("\t") < 0 ? "," : "\t";
    var rows = [], cells = [], field = "", quoted = false, closed = false;
    for (var i = 0; i <= text.length; i++) {
      var c = i === text.length ? "\n" : text[i];
      if (quoted) {
        if (c !== '"') field += c;
        else if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else if (c === delimiter || c === "\n") {
        cells.push(field.trim());
        field = "";
        closed = false;
        if (c === "\n") {
          if (cells.some(Boolean)) rows.push(cells);
          cells = [];
        }
      } else if (c === '"' && !closed && !field.trim()) {
        field = "";
        quoted = true;
      } else if (c === '"' || (closed && c.trim())) {
        throw new Error("Check the quotation marks in row " + (rows.length + 1) + ".");
      } else {
        field += c;
      }
    }
    if (quoted) throw new Error("Missing closing quote in row " + (rows.length + 1) + ".");
    return rows;
  }

  function batchHeader(cell) {
    function key(s) { return s.toLowerCase().replace(/[\s_#\/-]/g, ""); }
    var value = key(cell);
    if (value === "ref") return "label";
    var column = BATCH_COLUMNS.find(function (pair) {
      return key(pair[0]) === value || key(pair[1]) === value;
    });
    return column && column[0];
  }

  function stageFlag(value, field) {
    var flag = String(value == null ? "" : value).trim().toLowerCase();
    if (/^(yes|y|true|1|x|on)$/.test(flag)) return true;
    if (!flag || /^(no|n|false|0|off)$/.test(flag)) return false;
    throw new Error("Use yes or no for " + field + ".");
  }

  // Check both imported and edited rows before a name can reach the staff index.
  function batchLabel(row, number) {
    var label = cleanPrefillValue(row.label);
    if (label && label.toLowerCase() === cleanPrefillValue(row.name).toLowerCase()) {
      throw new Error("Label/Ref" + (number ? " in row " + number : "") +
        " matches the client name. Use a non-PHI reference or leave it blank.");
    }
    return label;
  }

  function parseBatchCsv(text) {
    var rows = batchRows(text);
    if (!rows.length) return [];
    var headers = rows[0].map(batchHeader);
    var hasHeader = headers.filter(Boolean).length >= 2 || headers.every(Boolean);
    var keys = BATCH_COLUMNS.map(function (pair) { return pair[0]; });
    if (hasHeader) {
      if (!headers.every(Boolean) || new Set(headers).size !== headers.length) {
        throw new Error("Check the column headers for unrecognized or repeated columns.");
      }
      rows.shift();
      keys = headers;
    }
    return rows.map(function (cells, i) {
      var number = i + (hasHeader ? 2 : 1);
      if (cells.length > keys.length) throw new Error("Too many columns in row " + number + ".");
      var row = {};
      BATCH_COLUMNS.forEach(function (pair) { row[pair[0]] = ""; });
      keys.forEach(function (key, col) { row[key] = cells[col] || ""; });
      batchLabel(row, number);
      row.includeQp = stageFlag(row.includeQp, "Include QP in row " + number);
      row.includeNp = stageFlag(row.includeNp, "Include NP in row " + number);
      return row;
    });
  }

  /* Validate after staff can review/edit the imported cells. Never echo input in errors. */
  function batchInviteItem(row) {
    function phone(value, label) {
      if (!String(value || "").trim()) return "";
      var normalized = e164(value);
      if (!normalized) throw new Error("Enter a full " + label + " phone number or leave it blank.");
      return normalized;
    }
    function date(value, label) {
      if (!cleanPrefillValue(value)) return "";
      var iso = normalizeDob(value);
      var d = new Date(iso + "T00:00:00Z");
      if (!iso || isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) {
        throw new Error("Enter a valid " + label + " in MM/DD/YYYY or YYYY-MM-DD format.");
      }
      return iso;
    }
    var includeQp = stageFlag(row.includeQp, "Include QP");
    var includeNp = stageFlag(row.includeNp, "Include NP");
    var agency = cleanPrefillValue(row.agencyName).slice(0, MAX_AGENCY);
    return {
      label: batchLabel(row),
      agencyName: agency,
      clientPhone: phone(row.clientPhone, "client"),
      includeQp: includeQp,
      qpPhone: includeQp ? phone(row.qpPhone, "QP") : "",
      includeNp: includeNp,
      npPhone: includeNp ? phone(row.npPhone, "NP") : "",
      notifyPhone: phone(row.notifyPhone, "notification"),
      prefill: {
        name: cleanPrefillValue(row.name),
        dob: date(row.dob, "DOB"),
        medicaidId: cleanPrefillValue(row.medicaidId),
        recordNumber: cleanPrefillValue(row.recordNumber),
        pcpDate: date(row.pcpDate, "PCP date"),
        agencyName: agency
      }
    };
  }

  /* A staged form is pre-filled and waiting for staff to release it: nothing has been sent. */
  var STAGED_BADGE = "Staged — Not Sent Yet";

  function staffBadge(session) {
    var badge = String(session.badge || session.status || "").toLowerCase().replace(/[ _\-–—]/g, "");
    if (session.revokedAt || session.status === "revoked" || badge === "revoked") return "Revoked";
    if (session.status === "expired" || badge === "expired") return "Expired";
    if (session.completedAt || session.status === "completed" || badge === "completed") return "Completed";
    // Never "Sent": a staged link has not gone to anyone and does not work yet.
    if (session.status === "staged" || badge === "staged" || badge === "stagednotsentyet") return STAGED_BADGE;
    if (badge === "clientsigned") return "Client Signed";
    if (badge === "waitingonqp" || session.status === "awaiting_qp" || session.activeStage === "qp") return "Waiting on QP";
    if (badge === "waitingonnp" || session.status === "awaiting_np" || session.activeStage === "np") return "Waiting on NP";
    return session.clientSignedAt ? "Client Signed" : "Sent";
  }

  function staffFilter(session) {
    var badge = staffBadge(session);
    if (badge === "Completed") return "completed";
    if (badge === "Revoked" || badge === "Expired") return "expired";
    return "open";
  }

  function stageSmsHref(typed, body, platform) {
    var raw = String(typed == null ? "" : typed).trim();
    var to = raw ? e164(raw) : "";
    if (raw && !to) return "";
    return smsHref(to, body, platform);
  }

  function clientSmsHref(typed, link, platform, agencyName) {
    return stageSmsHref(typed, clientInviteBody(link, agencyName), platform);
  }
  function qpSmsHref(typed, link, platform) {
    return stageSmsHref(typed, qpInviteBody(link), platform);
  }
  function npSmsHref(typed, link, platform) {
    return stageSmsHref(typed, npInviteBody(link), platform);
  }

  var ATTACH_TEXT = "Signed PCP signatures page attached.";
  var SIGNED_PDF_NAME = "PCP-signatures-signed.pdf";

  function attachText() {
    return ATTACH_TEXT;
  }

  function smsHref(number, body, platform) {
    var n = String(number || "").replace(/[^\d+]/g, "");
    var encoded = encodeURIComponent(body);
    if (platform === "ios") return "sms:" + n + "&body=" + encoded;
    return "sms:" + n + "?body=" + encoded;
  }

  function mailtoHref(email, subject, body) {
    var addr = String(email || "").trim();
    return "mailto:" + encodeURIComponent(addr) + "?subject=" + encodeURIComponent(subject) + "&body=" + encodeURIComponent(body);
  }

  function gmailHref(email, subject, body) {
    var url = new URL("https://mail.google.com/mail/");
    url.searchParams.set("view", "cm");
    url.searchParams.set("fs", "1");
    url.searchParams.set("to", String(email || "").trim());
    url.searchParams.set("su", subject);
    url.searchParams.set("body", body);
    return url.toString();
  }

  function outlookHref(email, subject, body) {
    var url = new URL("https://outlook.office.com/mail/deeplink/compose");
    url.searchParams.set("to", String(email || "").trim());
    url.searchParams.set("subject", subject);
    url.searchParams.set("body", body);
    return url.toString();
  }

  function decodeSmsBody(href, platform) {
    var marker = platform === "ios" ? "&body=" : "?body=";
    var at = href.indexOf(marker);
    if (at < 0) return "";
    return decodeURIComponent(href.slice(at + marker.length));
  }

  function decodeQueryBody(href, key) {
    return new URL(href).searchParams.get(key) || "";
  }

  return {
    PAGES_URL: PAGES_URL,
    API_BASE: API_BASE,
    apiBase: apiBase,
    pageBase: pageBase,
    hasClientToken: hasClientToken,
    clientToken: clientToken,
    clientTokenLink: clientTokenLink,
    clientInviteBody: clientInviteBody,
    clientSmsHref: clientSmsHref,
    hasQpParam: hasQpParam,
    qpToken: qpToken,
    qpLink: qpLink,
    qpInviteBody: qpInviteBody,
    qpAgency: qpAgency,
    qpSmsHref: qpSmsHref,
    hasNpParam: hasNpParam,
    npToken: npToken,
    npLink: npLink,
    npInviteBody: npInviteBody,
    npSmsHref: npSmsHref,
    completedNotifyBody: completedNotifyBody,
    e164: e164,
    BATCH_COLUMNS: BATCH_COLUMNS,
    parseBatchCsv: parseBatchCsv,
    batchInviteItem: batchInviteItem,
    STAGED_BADGE: STAGED_BADGE,
    staffBadge: staffBadge,
    staffFilter: staffFilter,
    normalizeReply: normalizeReply,
    parseHash: parseHash,
    cleanPrefillValue: cleanPrefillValue,
    clientLink: clientLink,
    withLink: withLink,
    inviteBody: inviteBody,
    ATTACH_TEXT: ATTACH_TEXT,
    SIGNED_PDF_NAME: SIGNED_PDF_NAME,
    attachText: attachText,
    smsHref: smsHref,
    mailtoHref: mailtoHref,
    gmailHref: gmailHref,
    outlookHref: outlookHref,
    decodeSmsBody: decodeSmsBody,
    decodeQueryBody: decodeQueryBody
  };
});
