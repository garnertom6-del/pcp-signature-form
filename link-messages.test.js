var assert = require("node:assert");
var test = require("node:test");
var messages = require("./link-messages.js");

var RAW = "https://rawcdn.githack.com/garnertom6-del/pcp-signature-form/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/index.html";
var PAGES = "https://garnertom6-del.github.io/pcp-signature-form/index.html?from=old";
var REPLY = "+15555550100";
var PHONE = "+15555550199";
var EMAIL = "office@example.com";

function assertBodyHasLink(decoded, link) {
  assert.strictEqual(decoded.indexOf("\n"), -1, "SMS and Quo text must be one line: " + decoded);
  assert.strictEqual(decoded.indexOf("\r"), -1, "SMS and Quo text must not contain a carriage return");
  assert.ok(decoded.indexOf(": " + link) !== -1, "decoded body is missing the full link: " + decoded);
  assert.ok(decoded.endsWith(link), "link should end the message");
}

test("rawcdn preview link is absolute and keeps for=client and reply", function () {
  var link = messages.clientLink(RAW, REPLY);
  assert.strictEqual(link.indexOf("https://rawcdn.githack.com/"), 0);
  assert.ok(link.indexOf("/index.html?") !== -1);
  assert.ok(link.indexOf("for=client") !== -1);
  assert.ok(link.indexOf("reply=%2B15555550100") !== -1 || link.indexOf("reply=+15555550100") !== -1);
  assert.strictEqual(link.indexOf("50199"), -1);
});

test("GitHub Pages link uses the Pages URL", function () {
  var link = messages.clientLink(PAGES, "");
  assert.strictEqual(link.indexOf(messages.PAGES_URL), 0);
  assert.ok(link.indexOf("for=client") !== -1);
  assert.strictEqual(link.indexOf("from=old"), -1);
});

test("a reply that is not a phone number is left off the link", function () {
  var link = messages.clientLink(RAW, "Jane Example");
  assert.strictEqual(link.indexOf("reply="), -1);
  assert.strictEqual(link.indexOf("Jane"), -1);
});

test("sms, mailto, and clipboard bodies contain the full link on Android and iOS", function () {
  var link = messages.clientLink(RAW, REPLY);
  var body = messages.inviteBody(link);
  assert.ok(body.indexOf("send the file back: " + link) !== -1, body);
  assert.strictEqual(body.indexOf("back.:"), -1);
  assertBodyHasLink(body, link);

  ["android", "ios"].forEach(function (platform) {
    var href = messages.smsHref(PHONE, body, platform);
    if (platform === "android") {
      assert.ok(href.indexOf("?body=") !== -1);
      assert.strictEqual(href.indexOf("?&body="), -1);
    } else {
      assert.ok(href.indexOf("&body=") !== -1);
      assert.strictEqual(href.indexOf("?body="), -1);
    }
    var rawBody = href.slice(href.indexOf("body=") + 5);
    assert.strictEqual(rawBody.indexOf("&"), -1);
    assert.strictEqual(rawBody.indexOf("?"), -1);
    assertBodyHasLink(messages.decodeSmsBody(href, platform), link);
  });

  var mail = messages.mailtoHref(EMAIL, "Please sign your plan signatures page", body);
  assertBodyHasLink(messages.decodeQueryBody(mail, "body"), link);
  var gmail = messages.gmailHref(EMAIL, "Please sign your plan signatures page", body);
  assert.strictEqual(gmail.indexOf("https://mail.google.com/mail/"), 0);
  assertBodyHasLink(messages.decodeQueryBody(gmail, "body"), link);
  var outlook = messages.outlookHref(EMAIL, "Please sign your plan signatures page", body);
  assert.strictEqual(outlook.indexOf("https://outlook.office.com/mail/deeplink/compose"), 0);
  assertBodyHasLink(messages.decodeQueryBody(outlook, "body"), link);
});

test("client send-back file share uses a one-line note with no link", function () {
  var text = messages.attachText();
  assert.strictEqual(text, "Signed PCP signatures page attached.");
  assert.strictEqual(text.indexOf("\n"), -1);
  assert.strictEqual(text.indexOf("http"), -1);
  assert.strictEqual(text.indexOf("for=client"), -1);
  ["android", "ios"].forEach(function (platform) {
    var decoded = messages.decodeSmsBody(messages.smsHref("+15555550100", text, platform), platform);
    assert.strictEqual(decoded, text);
  });
  assert.strictEqual(messages.decodeQueryBody(messages.mailtoHref("office@example.com", "Signed plan signatures page", text), "body"), text);
});

test("send-back text keeps the full link in sms and mail", function () {
  var link = messages.clientLink(messages.PAGES_URL, REPLY);
  var body = messages.withLink("I signed my plan signatures page. Attach the downloaded PDF if it is not already attached.", link);
  ["android", "ios"].forEach(function (platform) {
    assertBodyHasLink(messages.decodeSmsBody(messages.smsHref(REPLY, body, platform), platform), link);
  });
  assertBodyHasLink(messages.decodeQueryBody(messages.mailtoHref(EMAIL, "Signed plan signatures page", body), "body"), link);
  assertBodyHasLink(messages.decodeQueryBody(messages.gmailHref(EMAIL, "Signed plan signatures page", body), "body"), link);
  assertBodyHasLink(messages.decodeQueryBody(messages.outlookHref(EMAIL, "Signed plan signatures page", body), "body"), link);
});
