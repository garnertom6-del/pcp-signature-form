(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.LinkMessages = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  var PAGES_URL = "https://garnertom6-del.github.io/pcp-signature-form/";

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

  function clientLink(pageHref, reply) {
    var url = new URL(pageBase(pageHref));
    url.hash = "";
    url.search = "";
    url.searchParams.set("for", "client");
    var clean = normalizeReply(reply);
    if (clean) url.searchParams.set("reply", clean);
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
    normalizeReply: normalizeReply,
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
