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
