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

test("privacy off keeps header details out of the client link", function () {
  var link = messages.clientLink(RAW, REPLY);
  assert.strictEqual(link.indexOf("#"), -1);
  assert.strictEqual(link.indexOf("Alex"), -1);
  assert.ok(link.indexOf("for=client") !== -1);
  assert.ok(link.indexOf("reply=") !== -1);
});

test("privacy on puts header details in the hash only", function () {
  var link = messages.clientLink(RAW, REPLY, {
    name: "Alex Sample",
    dob: "04/02/1990",
    mid: "M900000000",
    rec: "REC1001",
    provider: "Welliance Care"
  });
  var parts = link.split("#");
  assert.strictEqual(parts.length, 2);
  assert.strictEqual(parts[0].indexOf("Alex"), -1);
  assert.strictEqual(parts[0].indexOf("M900"), -1);
  assert.ok(parts[0].indexOf("for=client") !== -1);
  assert.ok(parts[0].indexOf("reply=") !== -1);
  var hash = messages.parseHash("#" + parts[1]);
  assert.strictEqual(hash.name, "Alex Sample");
  assert.strictEqual(hash.dob, "1990-04-02");
  assert.strictEqual(hash.mid, "M900000000");
  assert.strictEqual(hash.rec, "REC1001");
  assert.strictEqual(hash.provider, "Welliance Care");
});

test("a none-reported header value is left off the link and the page", function () {
  var parsed = messages.parseHash("#name=None%20reported%20by%20client&mid=M900000000");
  assert.strictEqual(parsed.name, "");
  assert.strictEqual(parsed.mid, "M900000000");
  var link = messages.clientLink(RAW, "", { name: "None reported by client", dob: "", mid: "", rec: "", provider: "" });
  assert.strictEqual(link.indexOf("#"), -1);
  assert.strictEqual(link.indexOf("None"), -1);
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

/* ---- QP (Section II) handoff: link, token, text body, and API address ---- */

var TOKEN = "Q9x-Zk3_aB7cD1eF5gH2jK8mN4pR6sTu";
var LOCAL = "http://127.0.0.1:8766/index.html";
var WORKER = "https://pcp-signature-sessions.garnertom6.workers.dev";
var SAMPLE_DETAILS = ["Alex", "Sample", "1990", "M900000000", "REC1001", "Welliance"];

test("QP link is the page address plus #qp=<token> and nothing else", function () {
  assert.strictEqual(messages.qpLink(RAW, TOKEN), RAW + "#qp=" + TOKEN);
  assert.strictEqual(messages.qpLink(PAGES, TOKEN), messages.PAGES_URL + "#qp=" + TOKEN);
  assert.strictEqual(messages.qpLink(messages.PAGES_URL + "?for=client&reply=%2B15555550100", TOKEN), messages.PAGES_URL + "#qp=" + TOKEN);
  assert.strictEqual(messages.qpLink(LOCAL, TOKEN), LOCAL + "#qp=" + TOKEN);
  assert.strictEqual(messages.pageBase(PAGES), messages.PAGES_URL);
  assert.strictEqual(messages.pageBase(LOCAL + "?api=http%3A%2F%2F127.0.0.1%3A8787"), LOCAL);

  var busy = LOCAL + "?api=http%3A%2F%2F127.0.0.1%3A8787&for=client&reply=%2B15555550100&qp=" + "A".repeat(32)
    + "#name=Alex%20Sample&dob=1990-04-02&mid=M900000000&rec=REC1001&provider=Welliance%20Care";
  var link = messages.qpLink(busy, TOKEN);
  assert.strictEqual(link, LOCAL + "#qp=" + TOKEN);
  assert.strictEqual(new URL(link).search, "");
  assert.strictEqual(link.indexOf("?"), -1, "a generated link never has a query string");
  SAMPLE_DETAILS.concat(["reply", "api=", "5555550100"]).forEach(function (bit) {
    assert.strictEqual(link.indexOf(bit), -1, "QP link must not carry " + bit);
  });
});

test("QP, client and NP links refuse anything that is not a session token", function () {
  ["", "short", "has space in the token value 00000", "bad!token-with-symbols-0000000000", "A".repeat(23), "A".repeat(65), null, undefined, TOKEN + "&for=client", TOKEN + "#x"].forEach(function (bad) {
    assert.throws(function () { messages.qpLink(LOCAL, bad); }, /token/i, String(bad));
    assert.throws(function () { messages.clientTokenLink(LOCAL, bad); }, /token/i, String(bad));
    assert.throws(function () { messages.npLink(LOCAL, bad); }, /token/i, String(bad));
  });
  assert.strictEqual(messages.qpLink(LOCAL, "A".repeat(24)), LOCAL + "#qp=" + "A".repeat(24));
  assert.strictEqual(messages.qpLink(LOCAL, "A".repeat(64)), LOCAL + "#qp=" + "A".repeat(64));
});

test("hash fragment tokens: #client=, #qp= and #np= are read, and nothing else is", function () {
  assert.strictEqual(messages.clientTokenLink(PAGES, TOKEN), messages.PAGES_URL + "#client=" + TOKEN);
  assert.strictEqual(messages.npLink(PAGES, TOKEN), messages.PAGES_URL + "#np=" + TOKEN);
  assert.strictEqual(messages.clientToken(LOCAL + "#client=" + TOKEN), TOKEN);
  assert.strictEqual(messages.qpToken(LOCAL + "#qp=" + TOKEN), TOKEN);
  assert.strictEqual(messages.npToken(LOCAL + "#np=" + TOKEN), TOKEN);
  assert.strictEqual(messages.hasClientToken(LOCAL + "#client=" + TOKEN), true);
  assert.strictEqual(messages.hasQpParam(LOCAL + "#qp=" + TOKEN), true);
  assert.strictEqual(messages.hasNpParam(LOCAL + "#np=" + TOKEN), true);
  // One kind of link is never taken for another.
  assert.strictEqual(messages.clientToken(LOCAL + "#qp=" + TOKEN), "");
  assert.strictEqual(messages.npToken(LOCAL + "#client=" + TOKEN), "");
  assert.strictEqual(messages.hasClientToken(LOCAL + "#np=" + TOKEN), false);
  assert.strictEqual(messages.hasNpParam(LOCAL + "?np=" + TOKEN), false, "a query string is never a Section III link");
  assert.strictEqual(messages.hasClientToken(LOCAL + "?client=" + TOKEN), false, "a query string is never a client link");
  ["", "short", "bad!token-with-symbols-0000000000", "A".repeat(65), "../../meta", "%3Cscript%3E"].forEach(function (bad) {
    assert.strictEqual(messages.clientToken(LOCAL + "#client=" + bad), "", bad);
    assert.strictEqual(messages.npToken(LOCAL + "#np=" + bad), "", bad);
    assert.strictEqual(messages.hasClientToken(LOCAL + "#client=" + bad), true, "a broken #client= is still a client link: " + bad);
    assert.strictEqual(messages.hasNpParam(LOCAL + "#np=" + bad), true, "a broken #np= is still an NP link: " + bad);
  });
  // The token is in the fragment, so a server log of the page request never has it.
  [messages.clientTokenLink(PAGES, TOKEN), messages.qpLink(PAGES, TOKEN), messages.npLink(PAGES, TOKEN)].forEach(function (link) {
    assert.strictEqual(new URL(link).search, "", link);
    assert.strictEqual(new URL(link).hash.indexOf(TOKEN) !== -1, true, link);
    SAMPLE_DETAILS.forEach(function (bit) { assert.strictEqual(link.indexOf(bit), -1, bit); });
  });
});

test("the page reads a well-formed QP token, and still opens an older ?qp= link", function () {
  assert.strictEqual(messages.qpToken(LOCAL + "?qp=" + TOKEN), TOKEN, "older links keep opening");
  assert.strictEqual(messages.qpToken(messages.PAGES_URL + "?qp=" + TOKEN + "&agency=Welliance%20Care"), TOKEN);
  assert.strictEqual(messages.qpToken(LOCAL), "");
  assert.strictEqual(messages.qpToken(LOCAL + "?for=client"), "");
  ["", "short", "bad!token-with-symbols-0000000000", "A".repeat(65), "../../meta", "%3Cscript%3E"].forEach(function (bad) {
    assert.strictEqual(messages.qpToken(LOCAL + "?qp=" + bad), "", bad);
    assert.strictEqual(messages.qpToken(LOCAL + "#qp=" + bad), "", bad);
    assert.strictEqual(messages.hasQpParam(LOCAL + "?qp=" + bad), true, "a broken ?qp= is still a QP link: " + bad);
    assert.strictEqual(messages.hasQpParam(LOCAL + "#qp=" + bad), true, "a broken #qp= is still a QP link: " + bad);
  });
  assert.strictEqual(messages.hasQpParam(LOCAL + "?qp=" + TOKEN), true);
  assert.strictEqual(messages.hasQpParam(LOCAL), false);
  assert.strictEqual(messages.hasQpParam(LOCAL + "?for=client"), false);
  assert.strictEqual(messages.qpToken("not a url"), "");
  assert.strictEqual(messages.hasQpParam("not a url"), false);
});

test("client, QP and NP invitations carry no PHI and end with the link", function () {
  var cases = [
    [messages.clientTokenLink(PAGES, TOKEN), messages.clientInviteBody, messages.clientSmsHref, true],
    [messages.qpLink(PAGES, TOKEN), messages.qpInviteBody, messages.qpSmsHref, false],
    [messages.npLink(PAGES, TOKEN), messages.npInviteBody, messages.npSmsHref, false]
  ];
  cases.forEach(function (c) {
    var body = c[1](c[0]);
    if (c[3]) { assert.ok(body.endsWith("\n" + c[0]), body); } else { assertBodyHasLink(body, c[0]); }
    SAMPLE_DETAILS.forEach(function (bit) { assert.strictEqual(body.indexOf(bit), -1, bit); });
    assert.strictEqual(c[2]("", c[0], "android"), "sms:?body=" + encodeURIComponent(body));
    assert.strictEqual(c[2]("(555) 555-0100", c[0], "ios"), "sms:+15555550100&body=" + encodeURIComponent(body));
    assert.strictEqual(c[2]("call me", c[0], "android"), "");
  });
});

test("a finished-page return message carries only the generic attach wording, never a link or details", function () {
  var text = messages.attachText();
  assert.strictEqual(text, messages.ATTACH_TEXT);
  assert.strictEqual(/https?:|#|\?/.test(text), false, text);
  SAMPLE_DETAILS.forEach(function (bit) { assert.strictEqual(text.indexOf(bit), -1, bit); });
  ["android", "ios"].forEach(function (platform) {
    assert.strictEqual(messages.decodeSmsBody(messages.smsHref(PHONE, text, platform), platform), text);
  });
  [messages.mailtoHref, messages.gmailHref, messages.outlookHref].forEach(function (make) {
    var href = make(EMAIL, "Finished plan signatures page", text);
    var body = href.indexOf("mailto:") === 0 ? new URLSearchParams(href.slice(href.indexOf("?") + 1)).get("body") : messages.decodeQueryBody(href, "body");
    assert.strictEqual(body, text);
  });
});

test("QP text invite is one generic line that ends with the link and holds no client details", function () {
  var link = messages.qpLink(messages.PAGES_URL, TOKEN);
  var body = messages.qpInviteBody(link);
  assert.strictEqual(body, "A PCP signature page is ready for your Section II signature: " + link);
  assertBodyHasLink(body, link);
  assert.ok(body.length <= 160, "fits one SMS segment, got " + body.length);
  SAMPLE_DETAILS.forEach(function (bit) {
    assert.strictEqual(body.indexOf(bit), -1, "QP text must not carry " + bit);
  });
  assert.strictEqual(body.replace(link, "").replace(/[A-Za-z .:]/g, ""), "", "only plain words around the link");

  ["android", "ios"].forEach(function (platform) {
    var href = messages.smsHref(PHONE, body, platform);
    assert.strictEqual(href.indexOf("sms:" + PHONE), 0);
    assertBodyHasLink(messages.decodeSmsBody(href, platform), link);
    assert.strictEqual(messages.decodeSmsBody(href, platform), body);
    var noNumber = messages.smsHref("", body, platform);
    assert.strictEqual(messages.decodeSmsBody(noNumber, platform), body);
  });
});

test("the signing service address can only be overridden on a local test page", function () {
  assert.strictEqual(messages.API_BASE, WORKER);
  assert.strictEqual(messages.apiBase(messages.PAGES_URL), WORKER);
  assert.strictEqual(messages.apiBase(LOCAL), WORKER);
  assert.strictEqual(messages.apiBase("file:///home/user/pcp/index.html?api=http://127.0.0.1:8787"), WORKER);
  assert.strictEqual(messages.apiBase("not a url"), WORKER);

  assert.strictEqual(messages.apiBase(LOCAL + "?api=" + encodeURIComponent("http://127.0.0.1:8787")), "http://127.0.0.1:8787");
  assert.strictEqual(messages.apiBase("http://localhost:8766/?api=" + encodeURIComponent("http://localhost:8787/")), "http://localhost:8787");
  assert.strictEqual(messages.apiBase(LOCAL + "?qp=" + TOKEN + "&api=" + encodeURIComponent("http://127.0.0.1:45123")), "http://127.0.0.1:45123");
  assert.strictEqual(messages.apiBase("http://localhost/index.html?api=" + encodeURIComponent("https://preview.example.workers.dev/")), "https://preview.example.workers.dev");

  [
    messages.PAGES_URL,
    "https://garnertom6-del.github.io/pcp-signature-form/index.html",
    RAW,
    "https://127.0.0.1.evil.example/index.html",
    "https://localhost.evil.example/index.html",
    "https://evil.example/127.0.0.1/index.html",
    "https://evil.example/index.html?host=localhost",
    "http://0.0.0.0:8766/index.html",
    "http://[::1]:8766/index.html",
    "http://192.168.1.20:8766/index.html"
  ].forEach(function (page) {
    var sep = page.indexOf("?") === -1 ? "?" : "&";
    assert.strictEqual(messages.apiBase(page + sep + "api=" + encodeURIComponent("https://evil.example")), WORKER, page);
    assert.strictEqual(messages.apiBase(page + sep + "qp=" + TOKEN + "&api=" + encodeURIComponent("http://127.0.0.1:8787")), WORKER, page);
  });

  ["javascript:alert(1)", "data:text/plain,hi", "ftp://127.0.0.1/", "//127.0.0.1:8787", "127.0.0.1:8787", "", "   "].forEach(function (bad) {
    assert.strictEqual(messages.apiBase(LOCAL + "?api=" + encodeURIComponent(bad)), WORKER, "override " + JSON.stringify(bad));
  });
});

test("the optional ?agency= hint on a QP link is cleaned and capped", function () {
  assert.strictEqual(messages.qpAgency(LOCAL + "?qp=" + TOKEN + "&agency=Welliance%20Care"), "Welliance Care");
  assert.strictEqual(messages.qpAgency(LOCAL + "?qp=" + TOKEN + "&agency=%20%20Welliance%0A%0D%20Care%20%20Inc.%20"), "Welliance Care Inc.");
  assert.strictEqual(messages.qpAgency(LOCAL + "?qp=" + TOKEN), "");
  assert.strictEqual(messages.qpAgency(LOCAL + "?qp=" + TOKEN + "&agency="), "");
  assert.strictEqual(messages.qpAgency(LOCAL + "?qp=" + TOKEN + "&agency=None%20reported%20by%20client"), "");
  assert.strictEqual(messages.qpAgency(LOCAL + "?qp=" + TOKEN + "&agency=" + "A".repeat(400)).length, 120);
  assert.strictEqual(messages.qpAgency("not a url"), "");
});

test("a phone number for the server text is normalized to E.164 or refused", function () {
  [
    ["+15555550100", "+15555550100"],
    ["(555) 555-0100", "+15555550100"],
    ["555.555.0100", "+15555550100"],
    ["1-555-555-0100", "+15555550100"],
    ["+1 (555) 555-0100", "+15555550100"],
    ["+44 7700 900123", "+447700900123"]
  ].forEach(function (pair) {
    assert.strictEqual(messages.e164(pair[0]), pair[1], pair[0]);
  });
  ["", "   ", "12345", "555-0100", "abc", "+1 555", "+0123456789", "+1555555010", "+155555501000", "447700900123",
    "+15555550100 ext 5", "++15555550100", null, undefined, 5555550100].forEach(function (bad) {
    assert.strictEqual(messages.e164(bad), "", String(bad));
  });
});

test("a local test server can name the signing service, so local links stay token-only", function () {
  var LOCAL_API = "http://127.0.0.1:45123";
  assert.strictEqual(messages.apiBase(LOCAL, LOCAL_API), LOCAL_API);
  assert.strictEqual(messages.apiBase(LOCAL + "#qp=" + TOKEN, LOCAL_API + "/"), LOCAL_API);
  assert.strictEqual(messages.apiBase("http://localhost:8766/index.html#qp=" + TOKEN, "http://localhost:8787"), "http://localhost:8787");
  // ?api= in the page's own address still wins on a local page.
  assert.strictEqual(messages.apiBase(LOCAL + "?api=" + encodeURIComponent("http://127.0.0.1:8787"), LOCAL_API), "http://127.0.0.1:8787");
  // The link made on that page carries the token and nothing about the service.
  assert.strictEqual(messages.qpLink(LOCAL + "?api=" + encodeURIComponent(LOCAL_API), TOKEN), LOCAL + "#qp=" + TOKEN);

  // The published page, and any page that is not local, never listens to it.
  [
    messages.PAGES_URL,
    messages.PAGES_URL + "#qp=" + TOKEN,
    RAW,
    "https://localhost.evil.example/index.html",
    "http://192.168.1.20:8766/index.html",
    "file:///home/user/pcp/index.html"
  ].forEach(function (page) {
    assert.strictEqual(messages.apiBase(page, LOCAL_API), WORKER, page);
    assert.strictEqual(messages.apiBase(page, "https://evil.example"), WORKER, page);
  });
  ["javascript:alert(1)", "data:text/plain,hi", "ftp://127.0.0.1/", "//127.0.0.1:8787", "127.0.0.1:8787", "", "   ", null, undefined].forEach(function (bad) {
    assert.strictEqual(messages.apiBase(LOCAL, bad), WORKER, "configured " + JSON.stringify(bad));
  });
});

test("Text Link to QP takes a blank number or a real one, never one cut down from what was typed", function () {
  var link = LOCAL + "#qp=" + TOKEN;
  var body = encodeURIComponent(messages.qpInviteBody(link));
  // Blank: the phone's own picker.
  assert.strictEqual(messages.qpSmsHref("", link, "android"), "sms:?body=" + body);
  assert.strictEqual(messages.qpSmsHref("   ", link, "android"), "sms:?body=" + body);
  assert.strictEqual(messages.qpSmsHref(null, link, "ios"), "sms:&body=" + body);
  // A real number goes out normalized, the same way the server text does.
  assert.strictEqual(messages.qpSmsHref("(555) 555-0100", link, "android"), "sms:+15555550100?body=" + body);
  assert.strictEqual(messages.qpSmsHref("+44 7700 900123", link, "ios"), "sms:+447700900123&body=" + body);
  // Anything else gets no link at all. "(555) 555-0100 ext. 2" used to become sms:55555501002.
  ["(555) 555-0100 ext. 2", "555-0100", "call me", "+1 555", "5555550100x2", "1555555010012345678", "+15555550100 ext 5"].forEach(function (bad) {
    assert.strictEqual(messages.qpSmsHref(bad, link, "android"), "", bad);
    assert.strictEqual(messages.qpSmsHref(bad, link, "ios"), "", bad);
  });
});

test("clientInviteBody uses warm 3-step format with optional agency greeting and zero PHI", function () {
  var link = messages.clientTokenLink(PAGES, TOKEN);
  var withAgency = messages.clientInviteBody(link, "Acme Care");
  assert.ok(withAgency.indexOf("Hi, this is Acme Care. Please sign your signature page") === 0, withAgency);
  assert.ok(withAgency.indexOf("1. Tap the link below to open your form") !== -1);
  assert.ok(withAgency.indexOf("2. Draw your signature or tap Adopt Signature") !== -1);
  assert.ok(withAgency.indexOf("3. Tap Submit when done") !== -1);
  assert.ok(withAgency.endsWith("\n" + link));
  SAMPLE_DETAILS.forEach(function (bit) { assert.strictEqual(withAgency.indexOf(bit), -1, bit); });
});

test("batch CSV honors quoted cells and preserves IDs for review before building the staff request", function () {
  var csv = "\uFEFFLabel/Ref,Client Name,DOB,Medicaid ID,Record #,PCP Date,Agency,Client Phone,Include QP,QP Phone,Include NP,NP Phone\r\n"
    + '"Test ""A""","Sample, Alex",2/29/2000,0001,0002,2026-1-5,"Example,\r\nCare",(555) 555-0100,YES,5555550199,no,+15555550100\r\n'
    + ",,,,,,,,,,,\r\n";
  var rows = messages.parseBatchCsv(csv);
  assert.deepStrictEqual(rows, [{
    label: 'Test "A"', name: "Sample, Alex", dob: "2/29/2000", medicaidId: "0001",
    recordNumber: "0002", pcpDate: "2026-1-5", agencyName: "Example,\nCare",
    clientPhone: "(555) 555-0100", includeQp: true, qpPhone: "5555550199",
    includeNp: false, npPhone: REPLY
  }]);
  assert.deepStrictEqual(messages.batchInviteItem(rows[0]), {
    label: 'Test "A"', agencyName: "Example, Care", clientPhone: REPLY,
    includeQp: true, qpPhone: PHONE, includeNp: false, npPhone: "", notifyPhone: "",
    prefill: {
      name: "Sample, Alex", dob: "2000-02-29", medicaidId: "0001", recordNumber: "0002",
      pcpDate: "2026-01-05", agencyName: "Example, Care"
    }
  });
});

test("pasted TSV accepts headerless rows and does not treat a comma in a name as a delimiter", function () {
  var rows = messages.parseBatchCsv("\nA\tSample, Alex\t\t\t\t\t\t\t0\t\t1\t+15555550199\nB\tAlex Sample");
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].name, "Sample, Alex");
  assert.strictEqual(rows[0].includeQp, false);
  assert.strictEqual(rows[0].includeNp, true);
  assert.strictEqual(messages.batchInviteItem(rows[0]).npPhone, PHONE);
  assert.strictEqual(rows[1].includeNp, false);
  assert.strictEqual(rows[1].includeQp, false);
  assert.strictEqual(rows[1].clientPhone, "");
  assert.deepStrictEqual(messages.parseBatchCsv(" \n\t\t\n"), []);
});

test("batch CSV maps reordered headers and omits unrequested data from the API payload", function () {
  var row = messages.parseBatchCsv("Name,Client Phone,Ref,Include NP,Include QP\nAlex Sample,+15555550100,Ref-01,true,false")[0];
  row.extra = "omitted";
  var item = messages.batchInviteItem(row);
  assert.strictEqual(item.label, "Ref-01");
  assert.strictEqual(item.prefill.name, "Alex Sample");
  assert.strictEqual(item.clientPhone, REPLY);
  assert.strictEqual(item.includeNp, true);
  assert.strictEqual(item.includeQp, false);
  assert.strictEqual("extra" in item, false);
  assert.strictEqual("extra" in item.prefill, false);
  assert.strictEqual("clientPhone" in item.prefill, false);
});

test("batch imports and staff edits reject the client name as a label without echoing it", function () {
  assert.throws(function () {
    messages.parseBatchCsv("Client Name,Label/Ref\nAlex Sample,   aLEX SAMPLE  ");
  }, { message: "Label/Ref in row 2 matches the client name. Use a non-PHI reference or leave it blank." });

  var row = messages.parseBatchCsv(",Alex Sample")[0];
  assert.strictEqual(messages.batchInviteItem(row).label, "");
  row.label = "  ALEX Sample  ";
  assert.throws(function () { messages.batchInviteItem(row); }, {
    message: "Label/Ref matches the client name. Use a non-PHI reference or leave it blank."
  });
});

test("invalid batch cells fail without echoing the input in the error", function () {
  [
    ['A,"Alex Sample', /closing quote/],
    ['A,"Alex Sample"suffix', /quotation/],
    ["Label,Name,Client Name\nA,Alex Sample,", /headers/],
    ["Label,Name,Other\nA,Alex Sample,", /headers/],
    ["Label,Name\nA,Alex Sample,extra", /Too many columns/],
    ["Label,Name,Include QP\nA,Alex Sample,unknown", /Include QP in row 2/]
  ].forEach(function (c) {
    assert.throws(function () { messages.parseBatchCsv(c[0]); }, function (err) {
      return c[1].test(err.message) && !/Alex|Sample|unknown/.test(err.message);
    });
  });
  assert.throws(function () { messages.batchInviteItem({ dob: "02/29/2001" }); }, /valid DOB/);
  assert.throws(function () { messages.batchInviteItem({ pcpDate: "2026-13-01" }); }, /valid PCP date/);
  assert.throws(function () { messages.batchInviteItem({ clientPhone: REPLY + "x" }); }, /client phone/);
  assert.throws(function () { messages.batchInviteItem({ includeQp: true, qpPhone: "555" }); }, /QP phone/);
});

test("staff badges and filters use server status, with expired and revoked sessions closed", function () {
  [
    [{ status: "awaiting_client" }, "Sent", "open"],
    [{ badge: "client_signed" }, "Client Signed", "open"],
    [{ status: "awaiting_qp", clientSignedAt: 1 }, "Waiting on QP", "open"],
    [{ activeStage: "np", clientSignedAt: 1 }, "Waiting on NP", "open"],
    [{ status: "completed", clientSignedAt: 1 }, "Completed", "completed"],
    [{ badge: "Expired", status: "awaiting_qp" }, "Expired", "expired"],
    [{ status: "expired", revokedAt: 1 }, "Revoked", "expired"]
  ].forEach(function (c) {
    assert.strictEqual(messages.staffBadge(c[0]), c[1]);
    assert.strictEqual(messages.staffFilter(c[0]), c[2]);
  });
});

test("a staged session reads Staged — Not Sent Yet, never Sent", function () {
  var STAGED = "Staged — Not Sent Yet";
  assert.strictEqual(messages.STAGED_BADGE, STAGED);
  [
    { status: "staged" },
    { status: "staged", badge: STAGED },
    { status: "staged", badge: "Sent" },
    { badge: STAGED },
    { badge: "staged_not_sent_yet" },
    { badge: "Staged - Not Sent Yet" },
    { status: "staged", activeStage: null, clientUrl: null, activeUrl: null }
  ].forEach(function (session) {
    assert.strictEqual(messages.staffBadge(session), STAGED);
    assert.notStrictEqual(messages.staffBadge(session), "Sent");
    assert.strictEqual(messages.staffFilter(session), "open");
  });
  // Once it is released, discarded or expired it stops reading as staged.
  assert.strictEqual(messages.staffBadge({ status: "awaiting_client", badge: "Sent" }), "Sent");
  assert.strictEqual(messages.staffBadge({ status: "revoked", badge: "Revoked" }), "Revoked");
  assert.strictEqual(messages.staffBadge({ status: "staged", revokedAt: 1 }), "Revoked");
  assert.strictEqual(messages.staffBadge({ status: "staged", badge: "Expired" }), "Expired");
});
