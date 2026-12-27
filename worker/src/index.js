/**
 * PCP signature sessions: Cloudflare Worker + KV (binding: SESSIONS) +
 * one Durable Object class (binding: SESSION_STATE, class: SessionState).
 *
 * A client can start from an invitation or upload a signed Section I.
 * Sections II (QP) and III A (NP / licensed professional) are optional.
 *
 *   GET  /api/health                     -> { ok, service }
 *   POST /api/invites                    -> create an invitation with server-side prefill
 *   POST /api/sessions                   -> store Section I (up to 9 MiB)
 *   GET  /api/sessions/:token            -> session metadata
 *   GET  /api/sessions/:token/pdf        -> latest PDF or ?stage=client | qp | completed
 *   POST /api/sessions/:token/client-submit -> submit Section I on an invitation
 *   POST /api/sessions/:token/complete   -> submit Section II (up to 10 MiB)
 *   POST /api/sessions/:token/complete-np -> submit Section III A (up to 10 MiB)
 *   GET  /api/staff/sessions             -> staff dashboard list (STAFF_API_KEY)
 *   POST /api/staff/sessions/:token/remind|reminders|revoke, POST /api/staff/batch-invites
 *   POST /api/staff/staged-sessions      -> stage a pre-filled session (status "staged": nothing is sent)
 *   GET  /api/staff/staged-sessions      -> the Ready-to-Send queue
 *   POST /api/staff/staged-sessions/:id/send    -> release a staged session to the client (texts only if asked)
 *   POST|DELETE /api/staff/staged-sessions/:id/discard -> revoke a session that is still staged
 *   scheduled()                          -> hourly cron: 24-hour auto-reminders (max 2 per signer, never 9 PM-8 AM ET)
 *   POST /api/sessions/:token/sms        -> text the current link (optional provider, off by default). A 502
 *                                           says which it was: outcome "not_sent" (the provider refused)
 *                                           or "uncertain" (the text may have gone out)
 *
 * The token is the only credential: 24 random bytes, base64url (192 bits).
 * Sessions cannot be listed. Nothing here logs request bodies, tokens, or numbers.
 *
 * Who decides what:
 *   - The Durable Object is the only authority for a link's status. KV cannot
 *     compare-and-swap, so "is this link completed, and by which copy" lives in
 *     one SessionState instance per link, where the check and the change
 *     happen in one step. Two finishes at once get one winner and one 409.
 *   - KV only holds PDF bytes, and never changes a value once written. No
 *     two requests ever write the same key. Each upload stages a PDF under
 *     `pdf:<client|qp|completed>:<token>:<uuid>`, and the Durable Object
 *     records which copy is the link's. A copy is deleted only once it has
 *     definitely lost: the link names another copy, or the Durable Object has
 *     refused it for good. A copy whose fate could not be confirmed is left
 *     to its KV expiration.
 *   - Expiry is absolute. expiresAt is set when the link is made and never
 *     moves. Every read checks it, every PDF carries a KV expiration at that
 *     time, and an alarm deletes the session state and its PDFs then. The
 *     state and its alarm are written together.
 *
 * An optional "operationId" in a POST body names one logical submission.
 * Retries keep the original link, staged file and notification reservation.
 * The signer whose copy won gets 200 again instead of 409.
 * The same ID with a different submission is refused (409, code
 * "operation_conflict" when making a link). A creation operationId can fetch
 * the link it made, so the page keeps it as private as the link.
 *
 * Environment:
 *   PUBLIC_APP_URL        signing page for #client=, #qp= and #np= links
 *   SESSION_TTL_SECONDS   session lifetime, default 604800 (7 days), clamped 60..604800
 *   SMS_ENABLED           "true" turns server texting on. Anything else: POST .../sms answers 501.
 *   SMS_DAILY_LIMIT       provider calls allowed per UTC day across all links, default 50, clamped 1..500
 *   QUO_API_KEY (secret) + QUO_FROM_NUMBER (plain var)             (optional)
 *   NOTIFY_PHONE          default number told when the client signs and when the page is fully signed.
 *                         A link's own notifyPhone wins. Read when needed, never stored in a session.
 *   TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_FROM_NUMBER    (secrets, optional)
 *   QUO_API_URL           optional https override of the Quo messages endpoint
 *   STAFF_API_KEY         secret. Unset: every /api/staff/* answers 501. Sent as Authorization: Bearer or X-Staff-Key.
 *   REMINDER_INTERVAL_HOURS   hours between reminders, default 24
 *   REMINDER_MAX_PER_SIGNER   reminders per signer stage, default 2
 *
 * The "staff:index" Durable Object keeps ONLY operational metadata per link
 * (status, times, counters, booleans). It never holds prefill, names or phone numbers.
 *
 * A staged session (see worker/STAGED-SESSIONS.md) is a pre-filled invitation that
 * waits for staff. While its status is "staged" every public route answers 404 for
 * its token and nothing is ever texted or emailed for it. Only the staff "send"
 * action turns it into an ordinary "awaiting_client" invitation.
 */

import { inspectPlanPage, sameClientPage } from "./pdf-check.js";

const SERVICE = "pcp-signature-sessions";
const DEFAULT_APP_URL = "https://garnertom6-del.github.io/pcp-signature-form/";

// CORS: the published page and local development only. Never "*".
const PAGES_ORIGIN = "https://garnertom6-del.github.io";
const LOCAL_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;

const TOKEN_BYTES = 24;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{24,64}$/;
const OPERATION_ID = /^[A-Za-z0-9_-]{16,64}$/;

// A finished page may be 10 MiB. A client page may be 9 MiB, which leaves the
// largest client page 1 MiB of room for Section II (pages from this form are
// about 0.5 MiB and Section II adds a few kilobytes).
const MAX_COMPLETED_PDF_BYTES = 10 * 1024 * 1024;
const MAX_CLIENT_PDF_BYTES = 9 * 1024 * 1024;
const MAX_SMALL_BODY_BYTES = 4 * 1024;

/** The size limits of one upload stage: the PDF, its base64, and the JSON body around it. */
function uploadLimit(maxPdfBytes, megabytes) {
  const maxBase64Chars = Math.ceil(maxPdfBytes / 3) * 4;
  return {
    maxPdfBytes,
    maxBase64Chars,
    maxBodyBytes: maxBase64Chars + 16 * 1024,
    tooLarge: "The PDF is too large. The limit is " + megabytes + " MB."
  };
}
const CLIENT_UPLOAD = uploadLimit(MAX_CLIENT_PDF_BYTES, 9);
const COMPLETED_UPLOAD = uploadLimit(MAX_COMPLETED_PDF_BYTES, 10);
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

const DEFAULT_TTL_SECONDS = 604800;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 604800;
// KV cannot keep a value for less than a minute, and the link is never extended.
const MIN_SAVE_SECONDS = 60;
// How many given-up staged copies one link remembers as refused.
const MAX_CANCELLED_KEYS = 16;
// How often one cleanup alarm looks again when the state changes under it.
const ALARM_PASSES = 4;

const MAX_AGENCY_CHARS = 120;
const MAX_FILENAME_CHARS = 80;
const DEFAULT_CLIENT_FILENAME = "PCP-Plan-Signatures-client-signed";
const DEFAULT_COMPLETED_FILENAME = "PCP-Plan-Signatures-dual-signed";
const DEFAULT_NP_FILENAME = "PCP-Plan-Signatures-completed";

const STAFF_INDEX = "staff:index";
const MAX_INDEX_ENTRIES = 200;
const INDEX_GRACE_MS = 24 * 60 * 60 * 1000;
const MAX_LABEL_CHARS = 40;
const MAX_BATCH_ITEMS = 50;
const MAX_BATCH_BODY_BYTES = 256 * 1024;
const DEFAULT_REMINDER_HOURS = 24;
const DEFAULT_REMINDER_MAX = 2;
const STAGES = ["client", "qp", "np"];
const REMINDER_LEAD = {
  client: "Friendly reminder: please sign your signature page — it only takes a minute.\n1. Tap the link below to open your form\n2. Draw your signature or tap Adopt Signature\n3. Tap Submit when done\n",
  qp: "Friendly reminder: a PCP signature page is ready for your Section II signature.\n",
  np: "Friendly reminder: a PCP signature page is ready for your Section III (Service Order) signature.\n"
};
const MAX_SMS_PER_SESSION = 5;
const DEFAULT_SMS_DAILY_LIMIT = 50;
const MAX_SMS_DAILY_LIMIT = 500;
const QUO_MESSAGES_URL = "https://api.quo.com/v1/messages";
// Match the generic messages in link-messages.js. Never interpolate form fields.
const SMS_LEAD = {
  awaiting_client: "Hi! Please sign your signature page — it only takes a minute:\n1. Tap the link below to open your form\n2. Draw your signature or tap Adopt Signature\n3. Tap Submit when done",
  awaiting_qp: "A PCP signature page is ready for your Section II signature",
  awaiting_np: "A PCP signature page is ready for your Section III (Service Order) signature",
  completed: "A PCP signature page has been signed and submitted"
};
const SMS_NOT_CONFIGURED = "SMS provider is not configured on this server.";
const SMS_FAILED = "The SMS provider could not send the text.";
const SMS_UNCONFIRMED = "The SMS provider could not be reached, so the text may not have been sent.";
const SMS_SESSION_LIMIT = "Too many texts were sent for this link.";
const SMS_DAILY_LIMIT = "The daily limit for server texts was reached.";
const SMS_ALREADY_SUBMITTED = "This text was already submitted and may have been sent, so it was not sent again.";

function smsAdvice(status) {
  return status === "awaiting_qp"
    ? "Use Copy QP Link or the native Text Link to QP button"
    : "Copy the signing link or use your device’s text app";
}

const NOT_FOUND = "This signing link was not found or has expired.";
const NOT_OUR_PAGE = "This PDF is not a Plan Signatures page from this form.";
const NOT_THIS_CLIENT = "This dual-signed PDF does not contain the client-signed page behind this link, so it was not saved.";
const NOT_THIS_PLAN = "Section III must be added to the signed page behind this link.";
const EXPIRING = "This signing link expires in less than a minute, so the signed page was not saved to it. Keep the copy on this device.";
const PDF_UNAVAILABLE = "The PDF is not available right now. Try again in a moment.";
const BAD_OPERATION_ID = "operationId must be 16 to 64 letters, digits, hyphens or underscores.";
const REVOKED = "This signing link was revoked.";
const STAGED_BADGE = "Staged — Not Sent Yet";
const DEFAULT_STAGED_SOURCE = "sf-eligibility";
const MAX_SOURCE_CHARS = 40;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The one text a released session gets through the send endpoint. Its reservation lives with the
// link, so a retry or a second caller, however much later, can never send it twice.
const RELEASE_TEXT = "staged:release";
const NOTICE_IS_CLIENT = "notification phone must not be the client's phone";
const OPERATION_CONFLICT = "This request was already used for a different submission. Create the signing link again.";

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || null;
  }
}

function json(status, body, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });
}

function allowedOrigin(origin) {
  if (!origin) return "";
  return origin === PAGES_ORIGIN || LOCAL_ORIGIN.test(origin) ? origin : "";
}

/** Security and CORS headers that go on every response, errors included. */
function finish(response, allowed) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Vary", "Origin");
  if (allowed) headers.set("Access-Control-Allow-Origin", allowed);
  return new Response(response.body, { status: response.status, headers });
}

function preflight() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Staff-Key",
      "Access-Control-Max-Age": "86400"
    }
  });
}

function methodNotAllowed(allow) {
  return json(405, { ok: false, error: "Method not allowed." }, { Allow: allow });
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/* ------------------------------------------------------------ validation */

/**
 * The request body as text. Each chunk is decoded as it arrives, so the body
 * is never held as bytes and as text at the same time.
 */
async function readText(request, maxBytes, tooLargeMessage) {
  if (Number(request.headers.get("Content-Length")) > maxBytes) throw new HttpError(413, tooLargeMessage);
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, tooLargeMessage);
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join("");
}

function parseJsonObject(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HttpError(400, "The request body must be JSON.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpError(400, "The request body must be a JSON object.");
  }
  return data;
}

async function readJsonObject(request, maxBytes, tooLargeMessage) {
  return parseJsonObject(await readText(request, maxBytes, tooLargeMessage));
}

// Base64 letter -> value. Every UTF-16 unit has an entry, so no input can read past the table.
const BASE64_VALUE = new Uint8Array(65536).fill(255);
for (let i = 0; i < 64; i++) {
  BASE64_VALUE["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charCodeAt(i)] = i;
}
const BASE64_SPACE = /[\t\n\f\r ]/;

/** Standard base64 with optional padding and nothing else, straight into bytes. Null for anything else. */
function decodeBase64Strict(text, from, to) {
  let length = to - from;
  if (length % 4 === 0 && length > 0 && text.charCodeAt(to - 1) === 61) {
    length -= text.charCodeAt(to - 2) === 61 ? 2 : 1;
  }
  const rest = length % 4;
  if (rest === 1) return null;
  const out = new Uint8Array((length >> 2) * 3 + (rest === 0 ? 0 : rest - 1));
  const whole = from + length - rest;
  let o = 0;
  let i = from;
  for (; i < whole; i += 4) {
    const a = BASE64_VALUE[text.charCodeAt(i)];
    const b = BASE64_VALUE[text.charCodeAt(i + 1)];
    const c = BASE64_VALUE[text.charCodeAt(i + 2)];
    const d = BASE64_VALUE[text.charCodeAt(i + 3)];
    if ((a | b | c | d) > 63) return null;
    out[o++] = (a << 2) | (b >> 4);
    out[o++] = ((b & 15) << 4) | (c >> 2);
    out[o++] = ((c & 3) << 6) | d;
  }
  if (rest > 0) {
    const a = BASE64_VALUE[text.charCodeAt(i)];
    const b = BASE64_VALUE[text.charCodeAt(i + 1)];
    const c = rest === 3 ? BASE64_VALUE[text.charCodeAt(i + 2)] : 0;
    if ((a | b | c) > 63) return null;
    out[o++] = (a << 2) | (b >> 4);
    if (rest === 3) out[o++] = ((b & 15) << 4) | (c >> 2);
  }
  return out;
}

/**
 * The base64 in text[from..to) as bytes, with no string in between, or null
 * when it is not base64. Like atob: standard alphabet, padding optional,
 * ASCII whitespace ignored.
 *
 * The Workers runtime decodes natively (Uint8Array.fromBase64), which is many
 * times faster on a 10 MB upload. Where that is missing, the table decoder
 * above gives the same answers.
 */
function decodeBase64(text, from, to) {
  if (typeof Uint8Array.fromBase64 === "function") {
    try {
      return Uint8Array.fromBase64(text.slice(from, to));
    } catch {
      return null;
    }
  }
  const direct = decodeBase64Strict(text, from, to);
  if (direct) return direct;
  const piece = text.slice(from, to);
  if (!BASE64_SPACE.test(piece)) return null;
  const packed = piece.replace(/[\t\n\f\r ]+/g, "");
  return decodeBase64Strict(packed, 0, packed.length);
}

/** Decode the base64 in text[from..to), enforce the stage's size limit, and check the %PDF- header. */
function decodePdf(text, from, to, limit) {
  if (to - from === 0) throw new HttpError(400, "pdfBase64 is required.");
  if (to - from > limit.maxBase64Chars) throw new HttpError(413, limit.tooLarge);
  const bytes = decodeBase64(text, from, to);
  if (!bytes) throw new HttpError(400, "pdfBase64 is not valid base64.");
  if (bytes.length > limit.maxPdfBytes) throw new HttpError(413, limit.tooLarge);
  for (let i = 0; i < PDF_MAGIC.length; i++) {
    if (bytes[i] !== PDF_MAGIC[i]) throw new HttpError(400, "The file is not a PDF.");
  }
  return bytes;
}

const isJsonSpace = (code) => code === 32 || code === 10 || code === 13 || code === 9;

/** Where the characters of a plain "pdfBase64":"..." value sit in the body text, or null. */
function locatePdfField(text) {
  const key = text.indexOf('"pdfBase64"');
  if (key < 0) return null;
  let i = key + 11;
  while (isJsonSpace(text.charCodeAt(i))) i++;
  if (text.charCodeAt(i) !== 58) return null;
  i++;
  while (isJsonSpace(text.charCodeAt(i))) i++;
  if (text.charCodeAt(i) !== 34) return null;
  const from = i + 1;
  const to = text.indexOf('"', from);
  if (to < 0) return null;
  const escape = text.indexOf("\\", from);
  return escape !== -1 && escape < to ? null : { from, to };
}

/**
 * An upload body: { pdfBase64, agencyName, filename, operationId }. Returns
 * the small fields and the decoded PDF.
 *
 * The PDF is most of the body, so it is decoded where it sits and JSON.parse
 * only sees the body with that value cut out. The shortcut is used only when
 * the parsed result proves the cut was the top-level pdfBase64 value. Any
 * other body shape goes through plain JSON.parse and gives the same answer.
 * `limit` is the stage's: CLIENT_UPLOAD or COMPLETED_UPLOAD.
 */
async function readUpload(request, limit) {
  const text = await readText(request, limit.maxBodyBytes, limit.tooLarge);
  const cut = locatePdfField(text);
  if (cut) {
    let fields = null;
    try {
      fields = JSON.parse(text.slice(0, cut.from) + text.slice(cut.to));
    } catch {
      fields = null;
    }
    if (fields && typeof fields === "object" && !Array.isArray(fields) && fields.pdfBase64 === "") {
      return { fields, pdf: decodePdf(text, cut.from, cut.to, limit) };
    }
  }
  const fields = parseJsonObject(text);
  const value = fields.pdfBase64;
  if (typeof value !== "string" || value.length === 0) throw new HttpError(400, "pdfBase64 is required.");
  return { fields, pdf: decodePdf(value, 0, value.length, limit) };
}

/** undefined when absent. A value that is present must have the right shape. */
function operationIdOf(input) {
  const value = input.operationId;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !OPERATION_ID.test(value)) throw new HttpError(400, BAD_OPERATION_ID);
  return value;
}

function hex(buffer) {
  let out = "";
  for (const byte of new Uint8Array(buffer)) out += byte.toString(16).padStart(2, "0");
  return out;
}

/**
 * Bind an operation ID to the PDF (if present) and all normalized details.
 */
async function submissionDigest(pdf, ...metadata) {
  const pdfHash = pdf ? hex(await crypto.subtle.digest("SHA-256", pdf)) : null;
  const details = new TextEncoder().encode(JSON.stringify([pdfHash, ...metadata]));
  return hex(await crypto.subtle.digest("SHA-256", details));
}

/** inspectPlanPage, with every failure turned into one fixed answer. Reasons are never sent out. */
async function inspectOr422(bytes, options, message) {
  try {
    return await inspectPlanPage(bytes, options);
  } catch {
    throw new HttpError(422, message);
  }
}

function cleanLine(value, limit = MAX_AGENCY_CHARS) {
  if (typeof value !== "string") return "";
  const line = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /none reported by client/i.test(line) ? "" : line.slice(0, limit).trim();
}

/** A filename that is safe inside Content-Disposition: [A-Za-z0-9._-] and ".pdf". */
function cleanFilename(value, fallback) {
  let name = typeof value === "string" ? value : "";
  name = name.split(/[\\/]/).pop().replace(/\.pdf$/i, "");
  name = name
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, MAX_FILENAME_CHARS)
    .replace(/[.-]+$/, "");
  return (name || fallback) + ".pdf";
}

/** US numbers become +1XXXXXXXXXX. Other countries need + and 10 to 15 digits. */
function normalizePhone(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!/^\+?[\d\s().-]+$/.test(text)) return "";
  const digits = text.replace(/\D/g, "");
  if (text.startsWith("+")) {
    if (digits.startsWith("1")) return digits.length === 11 ? "+" + digits : "";
    return /^[2-9]\d{9,14}$/.test(digits) ? "+" + digits : "";
  }
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return "";
}

/** Only the form fields used for an invitation may reach the signer. */
function cleanPrefill(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "prefill must be an object.");
  }
  const prefill = {};
  for (const key of ["name", "dob", "medicaidId", "recordNumber", "pcpDate", "agencyName"]) {
    const line = cleanLine(value[key]);
    if (line) prefill[key] = line;
  }
  for (const key of ["agreeWithPcp", "choiceOfProviders", "legallyResponsibleSelf"]) {
    if (typeof value[key] === "boolean") prefill[key] = value[key];
  }
  return prefill;
}

/* A signature date as YYYY-MM-DD, or "" when it is not a real calendar date. */
function isoDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof value === "string" ? value.trim() : "");
  if (!m) return "";
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? m[0] : "";
}

function sessionOptions(fields, invite) {
  const { includeQp = !invite, includeNp = false } = fields;
  if (typeof includeQp !== "boolean" || typeof includeNp !== "boolean") {
    throw new HttpError(400, "includeQp and includeNp must be booleans.");
  }
  const options = { includeQp, includeNp };
  if (invite) {
    options.prefill = cleanPrefill(fields.prefill);
    const qpAgency = cleanLine(fields.qpAgency);
    if (qpAgency) options.qpAgency = qpAgency;
  }
  options.agencyName = options.qpAgency || cleanLine(fields.agencyName) || options.prefill?.agencyName || "";
  for (const key of ["notifyPhone", "qpPhone", "npPhone"]) {
    const value = fields[key];
    if (value == null || (typeof value === "string" && !value.trim())) continue;
    const phone = normalizePhone(value);
    if (!phone) throw new HttpError(400, key + " must be a valid phone number.");
    options[key] = phone;
  }
  if (invite && !(fields.clientPhone == null || (typeof fields.clientPhone === "string" && !fields.clientPhone.trim()))) {
    const phone = normalizePhone(fields.clientPhone);
    if (!phone) throw new HttpError(400, "clientPhone must be a valid phone number.");
    options.recipients = { client: phone };
  }
  if (fields.label != null && fields.label !== "") {
    if (typeof fields.label !== "string") throw new HttpError(400, "label must be text.");
    const label = cleanLine(fields.label, MAX_LABEL_CHARS);
    if (label) options.label = label;
  }
  // CEO-433 TEST chain: file each submitted PDF for the client's Drive folder, text the QP after
  // Section I, and notify CEO. Only stored when the invite asks for it.
  if (invite && fields.driveChain != null) {
    const dc = fields.driveChain;
    if (typeof dc !== "object" || Array.isArray(dc)) throw new HttpError(400, "driveChain must be an object.");
    const provider = cleanLine(dc.provider);
    const client = cleanLine(dc.client);
    if (!provider || !client) throw new HttpError(400, "driveChain needs provider and client.");
    const chain = { provider, client };
    if (!(dc.noticePhone == null || (typeof dc.noticePhone === "string" && !dc.noticePhone.trim()))) {
      const phone = normalizePhone(dc.noticePhone);
      if (!phone) throw new HttpError(400, "driveChain.noticePhone must be a valid phone number.");
      chain.noticePhone = phone;
    }
    options.driveChain = chain;
  }
  const email = fields.notifyEmail ?? "";
  if (typeof email !== "string" || email.length > 254 || (email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))) {
    throw new HttpError(400, "notifyEmail must be a valid email address.");
  }
  // The email participates in idempotency, but only its presence is stored.
  options.hasNotifyEmail = Boolean(email.trim());
  return { options, email: email.trim() };
}

/* ------------------------------------------------------ session authority */

function statusAfter(session, stage) {
  if (stage === "client" && session.includeQp) return "awaiting_qp";
  if (stage !== "np" && session.includeNp) return "awaiting_np";
  return "completed";
}

/**
 * A session that began staged, with every notification number that is the
 * client's own phone taken out. Notices after a Submit go out on their own, and
 * nothing may reach the client that way. Staging refuses such numbers already;
 * this holds whatever a stored state says. Other links come back untouched.
 */
function withoutClientNotices(session) {
  const client = session.recipients?.client;
  if (!session.staged || !client) return session;
  const next = { ...session };
  for (const key of ["qpPhone", "npPhone", "notifyPhone"]) if (next[key] === client) delete next[key];
  if (next.driveChain?.noticePhone === client) {
    const { noticePhone, ...chain } = next.driveChain;
    next.driveChain = chain;
  }
  return next;
}

/** True when an automatic notice for a staged-origin session would go to the client's own phone. */
function noticeWouldReachClient(session, to) {
  return Boolean(session.staged && to && to === session.recipients?.client);
}

/** NOTIFY_PHONE as a phone number, or "" when it is unset or not a valid one. */
function defaultNotifyPhone(env) {
  return normalizePhone(env.NOTIFY_PHONE);
}

/** A one-way mark of the default notify number that was checked. Never made from a client's phone. */
async function defaultNoticeMark(phone) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("default-notify:" + phone)));
}

/**
 * For a staged-origin session at the client's Submit: the mark that says the
 * default notify number in force right now is not this client's phone, or ""
 * when that cannot be said (no default, or the default is the client's phone).
 *
 * The client's phone is dropped at that Submit, so this is the last moment the
 * two can be compared. A staged session with no client phone on file has no
 * number the service could reach the client on, so the default cannot be the
 * client through staging and it is marked safe.
 */
async function checkedDefaultNotice(env, session) {
  const fallback = defaultNotifyPhone(env);
  if (!session.staged || !fallback || fallback === session.recipients?.client) return "";
  return defaultNoticeMark(fallback);
}

/**
 * Who is told that a page was signed: the link's own text-back number, else the
 * service default (NOTIFY_PHONE). The default is read each time and never stored.
 *
 * A staged-origin session uses the default only when that exact number was
 * checked against the client's phone at the client's Submit (defaultNoticeCheck).
 * No mark, or a mark made for another default (NOTIFY_PHONE changed since, or
 * the client signed before this check existed): no default notice.
 */
async function notifyPhoneFor(env, session) {
  if (session.notifyPhone) return session.notifyPhone;
  const fallback = defaultNotifyPhone(env);
  if (!fallback || noticeWouldReachClient(session, fallback)) return "";
  if (session.staged && session.defaultNoticeCheck !== await defaultNoticeMark(fallback)) return "";
  return fallback;
}

function sameSubmission(session, { stage, operationId, digest }) {
  const receipt = session.submissions?.[stage];
  return Boolean(operationId) && receipt?.operationId === operationId && receipt.digest === digest;
}

/** Apply one accepted PDF to a session. A client-only finish shares the client key. */
function withSubmission(session, { stage, candidateKey, filename, agencyName, operationId, digest, reminderIntervalMs, planSignatureDate, defaultNoticeCheck }) {
  const status = statusAfter(session, stage);
  // The client's phone is dropped below at the client's Submit, so compare against it while it is still known.
  const next = { ...withoutClientNotices(session), status, agencyName: agencyName || session.agencyName };
  // Staged-origin only: which default notify number was checked against the client's phone, as a mark. See notifyPhoneFor.
  if (stage === "client" && session.staged && defaultNoticeCheck) next.defaultNoticeCheck = defaultNoticeCheck;
  delete next.cancelled;
  if (operationId) {
    next.submissions = { ...session.submissions, [stage]: { operationId, digest } };
  }
  if (stage === "client") {
    next.clientKey = candidateKey;
    next.clientFilename = filename;
    next.hasClientPdf = true;
    if (session.qpAgency) next.agencyName = session.qpAgency;
    // Keep only the date the client signed beside their signature, so the QP
    // and NP date lines can match it (the PCP initial completion date).
    const signedDay = isoDay(planSignatureDate) || isoDay(session.prefill?.pcpDate);
    // Only a chain with a later signer needs it; a client-only link answers as before.
    if (signedDay && status !== "completed") next.planSignatureDate = signedDay;
    delete next.prefill;
    delete next.qpAgency;
  } else if (stage === "qp" && status === "awaiting_np") {
    next.qpKey = candidateKey;
    next.qpFilename = filename;
    next.hasQpPdf = true;
  }
  if (status === "completed") {
    next.completedAt = new Date().toISOString();
    next.completedKey = candidateKey;
    next.completedFilename = filename;
    next.hasCompletedPdf = true;
  }
  if (stage === "client") {
    delete next.recipients;
    delete next.clientEmail;
  }
  if (session.staffToken) {
    const now = Date.now();
    next[stage + "SignedAt"] = new Date(now).toISOString();
    next.stageEnteredAt = new Date(now).toISOString();
    // A session that began staged never gets automatic reminders, at any stage.
    next.nextReminderAt = status === "completed" || session.staged ? null : new Date(now + (reminderIntervalMs || DEFAULT_REMINDER_HOURS * 3600000)).toISOString();
  }
  if (status !== "awaiting_qp") delete next.qpPhone;
  if (status === "completed") delete next.npPhone;
  return next;
}

/* ------------------------------------------------- staff index and reminders */

const iso = (ms) => new Date(ms).toISOString();

function activeStageOf(status) {
  return { awaiting_client: "client", awaiting_qp: "qp", awaiting_np: "np" }[status] || null;
}

function recipientFor(session, stage) {
  if (stage === "client") return session.recipients?.client;
  if (stage === "qp") return session.qpPhone;
  if (stage === "np") return session.npPhone;
}

function countsOf(sent) {
  return { client: Number(sent?.client) || 0, qp: Number(sent?.qp) || 0, np: Number(sent?.np) || 0 };
}

/** The non-PHI summary a staff list may hold. A whitelist: no prefill, names or phone numbers. */
function indexEntry(session) {
  const stage = activeStageOf(session.status);
  return {
    token: session.staffToken,
    revision: Number(session.revision) || 0,
    status: session.status,
    agencyName: session.agencyName || "",
    label: session.label || "",
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    clientSignedAt: session.clientSignedAt || null,
    qpSignedAt: session.qpSignedAt || null,
    npSignedAt: session.npSignedAt || null,
    completedAt: session.completedAt || null,
    revokedAt: session.revokedAt || null,
    includeQp: session.includeQp ?? true,
    includeNp: session.includeNp ?? false,
    hasClientPdf: Boolean(session.hasClientPdf),
    hasQpPdf: Boolean(session.hasQpPdf),
    hasCompletedPdf: Boolean(session.hasCompletedPdf),
    reminderPaused: Boolean(session.reminderPaused),
    remindersSent: countsOf(session.remindersSent),
    lastReminderAt: session.lastReminderAt || null,
    nextReminderAt: session.nextReminderAt || null,
    hasRecipientForCurrentStage: Boolean(stage && recipientFor(session, stage)),
    // Only a session that was staged carries these: flags and times, never the header itself.
    ...(session.staged ? { staged: true, stagedAt: session.stagedAt || null, releasedAt: session.releasedAt || null } : {})
  };
}

/** Re-apply the whitelist to an entry on its way into the list. */
function cleanEntry(entry) {
  const pick = (key, fallback = null) => (typeof entry[key] === "string" ? entry[key] : fallback);
  return {
    token: pick("token", ""),
    revision: Number.isFinite(entry.revision) && entry.revision > 0 ? entry.revision : 0,
    status: pick("status", ""),
    agencyName: pick("agencyName", "").slice(0, MAX_AGENCY_CHARS),
    label: pick("label", "").slice(0, MAX_LABEL_CHARS),
    createdAt: pick("createdAt", ""),
    expiresAt: pick("expiresAt", ""),
    clientSignedAt: pick("clientSignedAt"),
    qpSignedAt: pick("qpSignedAt"),
    npSignedAt: pick("npSignedAt"),
    completedAt: pick("completedAt"),
    revokedAt: pick("revokedAt"),
    includeQp: entry.includeQp !== false,
    includeNp: entry.includeNp === true,
    hasClientPdf: entry.hasClientPdf === true,
    hasQpPdf: entry.hasQpPdf === true,
    hasCompletedPdf: entry.hasCompletedPdf === true,
    reminderPaused: entry.reminderPaused === true,
    remindersSent: countsOf(entry.remindersSent),
    lastReminderAt: pick("lastReminderAt"),
    nextReminderAt: pick("nextReminderAt"),
    hasRecipientForCurrentStage: entry.hasRecipientForCurrentStage === true,
    ...(entry.staged === true ? { staged: true, stagedAt: pick("stagedAt"), releasedAt: pick("releasedAt") } : {})
  };
}

function inactiveEntry(entry, now) {
  return entry.status === "revoked" || entry.status === "expired" || Date.parse(entry.expiresAt) <= now;
}

/**
 * An open link is waiting on a signer and has not expired: cron reminders depend on it staying listed.
 * A staged session waits on staff, and the Ready-to-Send queue depends on it staying listed too.
 */
function openEntry(entry, now) {
  return (Boolean(activeStageOf(entry.status)) || entry.status === "staged") && Date.parse(entry.expiresAt) > now;
}

/** An expired link's PDFs are gone and nothing more is sent for it. */
function clearExpiredMeta(entry) {
  return {
    ...entry,
    hasClientPdf: false, hasQpPdf: false, hasCompletedPdf: false,
    hasRecipientForCurrentStage: false, nextReminderAt: null
  };
}

/** Every KV key a stored state names, whatever kind of state it is. */
function stagedKeysOf(state) {
  if (state.kind === "session") {
    return new Set([state.clientKey, state.qpKey, state.completedKey, ...(state.cancelled || [])].filter(Boolean));
  }
  if (state.kind === "void") return state.keys || [];
  return [];
}

/**
 * Durable Object. Each instance is named for the one thing it guards:
 *
 *   session:<token>         a signing link: its metadata, which staged PDF is its
 *                           client page and which is its one completed page, and
 *                           how many texts were reserved for it. Before the link
 *                           exists it can hold a "void" record instead: the staged
 *                           copies of tries that gave up, which must never become
 *                           the link's page
 *   create:<operationId>    which token a "create link" try claimed, for which
 *                           submission and with which times, so a retry of the
 *                           same try gets the same link
 *   sms-day:<yyyy-mm-dd>    how many texts went to the provider that UTC day
 *
 * The whole state is one small object under the storage key "state", loaded
 * once before any request is delivered. Every change is "look at this.state,
 * decide, replace this.state" with no await in between, so two requests can
 * never both see the old state: JavaScript runs that step to the end before
 * anything else. The write to storage follows, together with the cleanup
 * alarm for the state's expiresAt. If it fails, the old state is put back and
 * the caller gets an error.
 *
 * A plain class (no base class import) so the same file loads in Node tests.
 */
export class SessionState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get("state")) || null;
    });
  }

  /** The state, unless its time is up. An expired link reads as gone even before the alarm clears it. */
  live() {
    const state = this.state;
    return state && Date.parse(state.expiresAt) > Date.now() ? state : null;
  }

  /**
   * Replace the state now, in memory, then make it durable with its cleanup
   * alarm. The two storage calls are issued with nothing awaited in between,
   * which the runtime writes as one step: a state is never stored without an
   * alarm. If either fails the change did not happen. Memory goes back, and
   * storage is put back as far as it can be.
   */
  async commit(next) {
    const previous = this.state;
    // Every change to a link bumps its revision, so the staff list can tell a newer summary from a late older one.
    if (next && next.kind === "session") next.revision = (previous && previous.kind === "session" ? Number(previous.revision) || 0 : 0) + 1;
    this.state = next;
    const storage = this.ctx.storage;
    try {
      await Promise.all([storage.put("state", next), storage.setAlarm(Date.parse(next.expiresAt))]);
    } catch (err) {
      if (this.state === next) {
        this.state = previous;
        try {
          if (previous) await Promise.all([storage.put("state", previous), storage.setAlarm(Date.parse(previous.expiresAt))]);
          else await Promise.all([storage.delete("state"), storage.deleteAlarm()]);
        } catch {
          // Whatever storage kept is looked at again on the next load, and repairAlarm() gives it an alarm.
        }
      }
      throw err;
    }
  }

  /** A stored state always has a cleanup alarm. If one went missing, any request that touches the state sets it again. */
  async repairAlarm() {
    const state = this.state;
    if (!state) return;
    try {
      const storage = this.ctx.storage;
      if ((await storage.getAlarm()) === null && this.state === state) await storage.setAlarm(Date.parse(state.expiresAt));
    } catch {
      // The request can still be answered. The next one tries again.
    }
  }

  async fetch(request) {
    await this.ready;
    await this.repairAlarm();
    const action = new URL(request.url).pathname.slice(1);
    // The body is read first. From here to the storage write nothing waits.
    const input = await request.json();
    let result;
    if (action === "read") result = { state: this.live() };
    else if (action === "init") result = await this.init(input);
    else if (action === "complete") result = await this.complete(input);
    else if (action === "cancel") result = await this.cancel(input);
    else if (action === "sms-reserve") result = await this.reserveSms(input);
    else if (action === "sms-settle") result = await this.settleSms(input);
    else if (action === "claim" || action === "retire") result = await this.decideClaim(action, input);
    else if (action === "count") result = await this.count(input);
    else if (action === "index-upsert") result = await this.indexUpsert(input);
    else if (action === "index-list") result = this.indexList();
    else if (action === "remind-record") result = await this.remindRecord(input);
    else if (action === "set-paused") result = await this.setPaused(input);
    else if (action === "revoke") result = await this.revoke(input);
    else if (action === "release") result = await this.release(input);
    else return new Response("unknown action", { status: 404 });
    return new Response(JSON.stringify(result), { headers: { "Content-Type": "application/json" } });
  }

  /**
   * A new link. The session names the staged copy of the client page that
   * came with this try, so the link and its PDF are chosen in one step. If a
   * link is already live under this name it is returned untouched and the
   * caller's own copy has lost. A try that gave up earlier is refused for good.
   */
  async init(input) {
    const existing = this.live();
    if (existing && existing.kind === "session") return { created: false, state: existing };
    if (Date.parse(input.session.expiresAt) <= Date.now() || existing?.retired ||
        existing?.keys?.includes(input.session.clientKey)) {
      return { created: false, outcome: "cancelled", state: null };
    }
    const next = { ...input.session, kind: "session", sms: { reserved: 0, operations: {} } };
    await this.commit(next);
    return { created: true, state: next };
  }

  /** Concurrent retries may only use a durable claim or retirement. A second
   * caller cannot act on the in-memory decision if the write later fails. */
  async decideClaim(action, input) {
    while (this.pendingDecision) await this.pendingDecision;
    this.pendingDecision = action === "claim" ? this.claim(input) : this.retire(input);
    try {
      return await this.pendingDecision;
    } finally {
      this.pendingDecision = null;
    }
  }

  /** Race init in the old token's authority. Either the link exists, or no
   * delayed init can ever succeed, including after the expiry alarm runs. */
  async retire({ expiresAt }) {
    const state = this.live();
    if (state?.kind === "session") return { retired: false, state };
    if (!state?.retired && Date.parse(expiresAt) > Date.now()) {
      await this.commit({ kind: "void", keys: state?.keys || [], retired: true, expiresAt });
    }
    return { retired: true };
  }

  /** The expected signing stage and the winning copy are checked and advanced together. */
  async complete(input) {
    const state = this.live();
    if (!state || state.kind !== "session") return { outcome: "gone" };
    const stage = input.stage || "qp";
    if (state.status !== "awaiting_" + stage) {
      if (input.candidateKey && [state.clientKey, state.qpKey, state.completedKey].includes(input.candidateKey)) {
        return { outcome: "won", state };
      }
      return { outcome: sameSubmission(state, { ...input, stage }) ? "same" : "lost", state };
    }
    if ((state.cancelled || []).includes(input.candidateKey)) return { outcome: "cancelled" };
    const filename = input.filename || input.completedFilename;
    // Never taken from the caller: worked out here, from the state that is about to change.
    const defaultNoticeCheck = stage === "client" ? await checkedDefaultNotice(this.env, state) : "";
    // Awaiting the mark let other requests in, so the stage is read again before it is advanced.
    if (this.live() !== state) return this.complete(input);
    const next = withSubmission(state, { ...input, stage, filename, defaultNoticeCheck });
    await this.commit(next);
    return { outcome: "won", state: next };
  }

  /**
   * A try gives up on the staged copy `key` and asks what became of it:
   *
   *   "elected"    it is this link's PDF after all: keep it
   *   "lost"       the link is settled with another copy: this one can go
   *   "cancelled"  it had not been chosen and now never will be: it can go
   *   "gone"       there is no live link for it to belong to: it can go
   *   "busy"       too many are remembered already: keep it, it expires with the link
   *
   * A copy is only reported as safe to delete once no late call can choose it.
   */
  async cancel(input) {
    const state = this.live();
    const key = input.key;
    // Older QP uploads in flight can still send the previous cancel payload.
    const expectedStatus = input.expectedStatus ?? (input.stage === "completed" ? "awaiting_qp" : undefined);
    if (state && state.kind === "session") {
      if ([state.clientKey, state.qpKey, state.completedKey].includes(key)) return { outcome: "elected", state };
      if (state.status !== expectedStatus) return { outcome: "lost", state };
      const cancelled = state.cancelled || [];
      if (cancelled.includes(key)) return { outcome: "cancelled" };
      if (cancelled.length >= MAX_CANCELLED_KEYS) return { outcome: "busy" };
      await this.commit({ ...state, cancelled: [...cancelled, key] });
      return { outcome: "cancelled" };
    }
    if (expectedStatus) return { outcome: "gone" };
    if (state?.retired || Date.parse(input.expiresAt) <= Date.now()) return { outcome: "cancelled" };
    // No link under this name yet. Remember the copy, so a late "make the link" call for it is refused.
    const voided = state && state.kind === "void" ? state : null;
    const keys = voided ? voided.keys : [];
    if (keys.includes(key)) return { outcome: "cancelled" };
    if (keys.length >= MAX_CANCELLED_KEYS) return { outcome: "busy" };
    await this.commit({ kind: "void", keys: [...keys, key], expiresAt: voided ? voided.expiresAt : input.expiresAt });
    return { outcome: "cancelled" };
  }

  /** Take one of the link's text slots before anything is sent. */
  async reserveSms(input) {
    const state = this.live();
    if (!state || state.kind !== "session") return { outcome: "gone" };
    if (state.status === "completed" && !input.automatic) return { outcome: "completed" };
    if (input.status && input.status !== state.status) return { outcome: "changed" };
    const reminder = input.reminder;
    if (reminder) {
      // Eligibility and the reservation are one step: nothing can change between them.
      const stage = activeStageOf(state.status);
      if (!stage || stage !== reminder.stage) return { outcome: "changed" };
      if (state.reminderPaused) return { outcome: "paused" };
      const sentCount = countsOf(state.remindersSent)[stage];
      if (sentCount >= reminder.maxPerSigner) return { outcome: "reminder_limit" };
      if (reminder.number !== sentCount + 1) return { outcome: "stale_reminder" };
      // Nothing is sent automatically for a session that began staged, whatever the caller believes.
      if (reminder.automatic && state.staged) return { outcome: "not_due" };
      if (reminder.automatic &&
          !(state.nextReminderAt && Date.now() >= Date.parse(state.nextReminderAt))) return { outcome: "not_due" };
    }
    const sms = state.sms;
    const earlier = input.operationId ? sms.operations[input.operationId] : undefined;
    if (earlier) {
      // A retry from a previous signer must never deliver the new signer's link.
      if (earlier.status && earlier.status !== state.status) return { outcome: "changed" };
      return { outcome: earlier.sent || earlier === "sent" ? "repeated" : "pending" };
    }
    if (sms.reserved >= input.max) {
      // The link's lifetime text allowance is spent: no reminder can ever go out, so stop scheduling them.
      if (state.nextReminderAt) await this.commit({ ...state, nextReminderAt: null });
      return { outcome: "limit" };
    }
    const operations = { ...sms.operations };
    if (input.operationId) operations[input.operationId] = { status: state.status, sent: false };
    await this.commit({ ...state, sms: { reserved: sms.reserved + 1, operations } });
    return { outcome: "reserved" };
  }

  /** "sent" keeps the slot. "rejected" (the provider said no) gives it back. A link that is over is left alone. */
  async settleSms(input) {
    const state = this.live();
    if (!state || state.kind !== "session") return {};
    const operations = { ...state.sms.operations };
    let reserved = state.sms.reserved;
    if (input.result === "rejected") {
      reserved = Math.max(0, reserved - 1);
      if (input.operationId) delete operations[input.operationId];
    } else if (input.result === "uncertain" && operations[input.operationId] && !operations[input.operationId].sent) {
      // The provider gave no clear answer: the slot stays taken, and a later look can tell this from "sent".
      operations[input.operationId] = { ...operations[input.operationId], uncertain: true };
    } else if (input.result === "sent" && operations[input.operationId]) {
      operations[input.operationId] = { ...operations[input.operationId], sent: true };
    } else {
      return {};
    }
    const next = { ...state, sms: { reserved, operations } };
    // After delivery a retry needs only the receipt, never the return number.
    if (operations[input.operationId]?.sent && operations[input.operationId].status === "completed") {
      delete next.notifyPhone;
    }
    await this.commit(next);
    return {};
  }

  /**
   * The first token offered for this operation ID is the one every retry
   * gets, with the times that first try was given, so a link finished by a
   * retry ends when its claim does. The claim is for one submission: the same
   * ID with a different digest is refused.
   *
   * A claim with under a minute left is "spent": KV keeps nothing that
   * briefly, so no link can be made under it any more. It is still handed
   * back, because the link it made may exist. Renew only the specific token
   * that was definitively retired, even if two renewals are racing.
   */
  async claim(input) {
    const state = this.live();
    if (state && state.kind === "create") {
      if (state.digest && input.digest && state.digest !== input.digest) return { conflict: true };
      const spent = Date.parse(state.expiresAt) - Date.now() < MIN_SAVE_SECONDS * 1000;
      if (!spent || input.retiredToken !== state.token) {
        return { token: state.token, createdAt: state.createdAt, expiresAt: state.expiresAt, spent };
      }
    }
    const next = {
      kind: "create",
      token: input.token,
      digest: input.digest || null,
      createdAt: input.createdAt,
      expiresAt: input.expiresAt
    };
    await this.commit(next);
    return { token: next.token, createdAt: next.createdAt, expiresAt: next.expiresAt, spent: false };
  }

  /**
   * One more provider call today, unless the day's limit is used up. The
   * counter decides which day it is by its own clock: a request for a day that
   * is not today is told so and counts nothing, so a request that was sent
   * before midnight can never be granted against a day that is over.
   */
  async count(input) {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    if (input.day !== today) return { granted: false, expired: true };
    const state = this.live();
    const used = state && state.kind === "counter" && state.day === today ? state.count : 0;
    if (used >= input.limit) return { granted: false };
    const dayEnds = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    await this.commit({ kind: "counter", day: today, count: used + 1, expiresAt: new Date(dayEnds).toISOString() });
    return { granted: true };
  }

  /** Keep one link's summary in the staff list: capped, pruned, and gone once every link in it is. */
  async indexUpsert({ entry }) {
    const now = Date.now();
    const state = this.live();
    const current = state && state.kind === "staff-index" ? state.entries : {};
    const clean = cleanEntry(entry);
    // A late, older summary never overwrites a newer one.
    if (current[clean.token] && clean.revision < (current[clean.token].revision || 0)) return { ok: true, stale: true };
    const entries = { ...current, [clean.token]: clean };
    for (const [token, other] of Object.entries(entries)) {
      if (Date.parse(other.expiresAt) + INDEX_GRACE_MS <= now) delete entries[token];
    }
    const byAge = (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt);
    // Only expired, revoked or completed entries are ever pruned for room; open links stay so cron reminders are never dropped.
    const rank = (other) => (other.status === "completed" && !inactiveEntry(other, now) ? 1 : 0);
    while (Object.keys(entries).length > MAX_INDEX_ENTRIES) {
      const all = Object.values(entries)
        .filter((other) => other.token !== clean.token && !openEntry(other, now))
        .sort((a, b) => rank(a) - rank(b) || byAge(a, b));
      if (!all.length) break;
      delete entries[all[0].token];
    }
    const latest = Math.max(now, ...Object.values(entries).map((other) => Date.parse(other.expiresAt)));
    await this.commit({ kind: "staff-index", entries, expiresAt: iso(latest + INDEX_GRACE_MS) });
    return { ok: true };
  }

  indexList() {
    const state = this.live();
    return { entries: state && state.kind === "staff-index" ? Object.values(state.entries) : [] };
  }

  /**
   * A reminder's text went out (or may have). Idempotent per reminder number
   * n, so a retry or a second caller cannot count it twice. A refused text
   * counts nothing and only moves the next try a full interval out.
   */
  async remindRecord({ stage, n, result, intervalMs, maxPerSigner }) {
    const state = this.live();
    if (!state || state.kind !== "session") return { outcome: "gone" };
    if (state.status !== "awaiting_" + stage) return { outcome: "moved", state };
    const now = Date.now();
    const sent = countsOf(state.remindersSent);
    let next;
    if (result === "failed") {
      // A late failure for a reminder that is already counted (or not the next one) must not reschedule anything.
      if (n !== sent[stage] + 1) return { outcome: "stale", state };
      next = { ...state, remindersSent: sent, nextReminderAt: state.staged ? null : iso(now + intervalMs) };
    } else if (sent[stage] < n) {
      if (n !== sent[stage] + 1) return { outcome: "stale", state };
      sent[stage] = n;
      next = {
        ...state,
        remindersSent: sent,
        lastReminderAt: iso(now),
        // A manual reminder never starts an automatic one for a session that began staged.
        nextReminderAt: n < maxPerSigner && !state.staged ? iso(now + intervalMs) : null
      };
    } else {
      return { outcome: "recorded", state };
    }
    await this.commit(next);
    return { outcome: "recorded", state: next };
  }

  async setPaused({ paused, intervalMs, maxPerSigner }) {
    const state = this.live();
    if (!state || state.kind !== "session") return { outcome: "gone" };
    if (!activeStageOf(state.status)) return { outcome: "closed", state };
    const now = Date.now();
    const next = { ...state, reminderPaused: Boolean(paused) };
    const stage = activeStageOf(state.status);
    if (state.reminderPaused === true && !paused && countsOf(state.remindersSent)[stage] < maxPerSigner) {
      const due = state.nextReminderAt ? Date.parse(state.nextReminderAt) : 0;
      if (due <= now && !state.staged) next.nextReminderAt = iso(now + intervalMs);
    }
    await this.commit(next);
    return { outcome: "ok", state: next };
  }

  /**
   * The explicit "send when ready": a staged session becomes an ordinary
   * invitation. The check and the change are one step, so two sends at once
   * release it once: the other is told "already". No automatic reminder is
   * ever scheduled for it: after release, too, the client is only texted when
   * staff ask. A link with under a minute left can no longer take a signed
   * page, so it is not released.
   */
  async release() {
    const state = this.live();
    if (!state || state.kind !== "session") return { outcome: "gone" };
    if (state.status === "revoked") return { outcome: "revoked", state };
    if (state.status !== "staged") return { outcome: state.staged ? "already" : "not_staged", state };
    const now = Date.now();
    if (Date.parse(state.expiresAt) - now < MIN_SAVE_SECONDS * 1000) return { outcome: "expiring" };
    const next = {
      ...withoutClientNotices(state),
      status: "awaiting_client",
      releasedAt: iso(now),
      stageEnteredAt: iso(now),
      nextReminderAt: null
    };
    await this.commit(next);
    return { outcome: "released", state: next };
  }

  /**
   * End the link now. The staged PDFs are named back so the caller can delete them.
   * With `onlyStatus` the link is revoked only while it has that status (checked here,
   * in the same step), so discarding a staged session can never end a live link.
   */
  async revoke({ onlyStatus } = {}) {
    const state = this.live();
    if (!state || state.kind !== "session") return { outcome: "gone" };
    if (onlyStatus && state.status !== onlyStatus) {
      // Discarding twice is fine: it was revoked while still staged.
      const sameResult = onlyStatus === "staged" && state.status === "revoked" && state.staged && !state.releasedAt;
      if (!sameResult) return { outcome: "wrong_status", state };
    }
    if (state.status === "revoked") return { outcome: "revoked", state, keys: [] };
    const keys = [...stagedKeysOf(state)];
    const next = {
      ...state,
      status: "revoked",
      revokedAt: iso(Date.now()),
      nextReminderAt: null,
      clientKey: null, qpKey: null, completedKey: null,
      hasClientPdf: false, hasQpPdf: false, hasCompletedPdf: false,
      // The alarm deletes anything the caller could not.
      cancelled: keys
    };
    for (const key of ["prefill", "recipients", "qpPhone", "npPhone", "notifyPhone", "qpAgency", "clientEmail", "driveChain"]) delete next[key];
    await this.commit(next);
    return { outcome: "revoked", state: next, keys };
  }

  /**
   * Set for expiresAt: delete the PDFs this state names and everything stored
   * here. Safe to run again, and it never returns leaving a stored state
   * without an alarm.
   */
  async alarm() {
    await this.ready;
    const storage = this.ctx.storage;
    for (let pass = 0; pass < ALARM_PASSES; pass++) {
      const state = this.state;
      if (state && Date.parse(state.expiresAt) > Date.now()) {
        await storage.setAlarm(Date.parse(state.expiresAt));
        return;
      }
      if (state) {
        if (state.kind === "session" && state.staffToken) {
          let entry = indexEntry(state);
          if (entry.status !== "completed" && entry.status !== "revoked") entry = clearExpiredMeta({ ...entry, status: "expired" });
          try {
            await askState(this.env, STAFF_INDEX, "index-upsert", { entry });
          } catch {
            // The list is a convenience. Its own entries expire too.
          }
        }
        for (const key of stagedKeysOf(state)) {
          try {
            await this.env.SESSIONS.delete(key);
          } catch {
            // The key carries its own KV expiration at the same time.
          }
        }
        // Those deletes took a moment. If the state changed meanwhile, look at what is there now.
        if (this.state !== state) continue;
      }
      this.state = null;
      await storage.deleteAll();
      // deleteAll leaves the alarm alone. Nothing is stored now, so nothing needs one.
      if (this.state === null) await storage.deleteAlarm();
      return;
    }
    // Still changing after several looks: come back shortly.
    await storage.setAlarm(Date.now() + 60 * 1000);
  }
}

/** One call to a named SessionState instance. Throws if it could not answer. */
async function askState(env, name, action, payload) {
  const stub = env.SESSION_STATE.get(env.SESSION_STATE.idFromName(name));
  const response = await stub.fetch("https://session-state/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {})
  });
  if (!response.ok) throw new Error("session state did not answer");
  return response.json();
}

const sessionName = (token) => "session:" + token;

/* -------------------------------------------------------------- sessions */

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sessionTtl(env) {
  const configured = Number.parseInt(env.SESSION_TTL_SECONDS, 10);
  return clamp(Number.isFinite(configured) ? configured : DEFAULT_TTL_SECONDS, MIN_TTL_SECONDS, MAX_TTL_SECONDS);
}

function secondsLeft(session) {
  return (Date.parse(session.expiresAt) - Date.now()) / 1000;
}

/**
 * When KV drops a session's PDF: the first whole second at or after expiresAt.
 * KV counts in seconds and refuses anything under a minute away, so a write
 * made with exactly a minute left asks for that minute, which can end up to a
 * second or two after expiresAt. That is storage only. Reads stop at
 * expiresAt itself, because every route asks the session state first, and the
 * cleanup alarm deletes the PDFs then.
 */
function kvExpiration(session) {
  return Math.max(Math.ceil(Date.parse(session.expiresAt) / 1000), Math.ceil(Date.now() / 1000) + MIN_SAVE_SECONDS);
}

function appUrl(env) {
  try {
    const url = new URL(String(env.PUBLIC_APP_URL || ""));
    if (url.protocol === "https:" || url.protocol === "http:") {
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.toString();
    }
  } catch {
    // fall through to the published page
  }
  return DEFAULT_APP_URL;
}

/** The only content of a link is its role and opaque token. */
function clientUrlFor(env, token) {
  return appUrl(env) + "#client=" + token;
}

function qpUrlFor(env, token) {
  return appUrl(env) + "#qp=" + token;
}

function npUrlFor(env, token) {
  return appUrl(env) + "#np=" + token;
}

function sessionLink(env, token, session) {
  switch (session.status) {
    case "awaiting_client": return { clientUrl: clientUrlFor(env, token) };
    case "awaiting_qp": return { qpUrl: qpUrlFor(env, token) };
    case "awaiting_np": return { npUrl: npUrlFor(env, token) };
    case "completed": {
      // Reopen the last signer's route in its completed state.
      const urlFor = session.includeNp ? npUrlFor : session.includeQp === false ? clientUrlFor : qpUrlFor;
      return { completedUrl: urlFor(env, token) };
    }
  }
}

const pdfKey = (stage, token) => "pdf:" + stage + ":" + token + ":" + crypto.randomUUID();

function summary(session) {
  return {
    status: session.status,
    agencyName: session.agencyName,
    includeQp: session.includeQp ?? true,
    includeNp: session.includeNp ?? false,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt
  };
}

/** Storage keys, recipients and operation IDs stay inside the authority. */
function publicMeta(session) {
  const meta = {
    ...summary(session),
    completedAt: session.completedAt,
    clientFilename: session.clientFilename,
    qpFilename: session.qpFilename ?? null,
    completedFilename: session.completedFilename,
    hasClientPdf: session.hasClientPdf,
    hasQpPdf: Boolean(session.hasQpPdf),
    hasCompletedPdf: session.hasCompletedPdf,
    hasNotifyEmail: Boolean(session.hasNotifyEmail),
  };
  // The date written beside the client's signature, for the QP and NP date lines.
  // Left out entirely when unknown, so older links answer exactly as before.
  const planDay = session.planSignatureDate || "";
  if (planDay) meta.planSignatureDate = planDay;
  return meta;
}

async function readSession(env, token) {
  const { state } = await askState(env, sessionName(token), "read");
  return state && state.kind === "session" ? state : null;
}

async function loadSession(env, token) {
  if (!TOKEN_PATTERN.test(token)) throw new HttpError(404, NOT_FOUND);
  const session = await readSession(env, token);
  if (!session) throw new HttpError(404, NOT_FOUND);
  // Not released yet: to everyone but staff the link does not exist, so a leaked token shows nothing.
  if (session.status === "staged") throw new HttpError(404, NOT_FOUND);
  if (session.status === "revoked") throw new HttpError(410, REVOKED, { status: "revoked" });
  return session;
}

/** A conflict includes the current stage so a stale page can stop editing. */
function stageConflict(session) {
  const error = session.status === "completed"
    ? "This signing link was already completed. Download the completed copy instead."
    : "This signing link is waiting for a different section.";
  return new HttpError(409, error, publicMeta(session));
}

function createdAnswer(env, token, session) {
  return json(201, { ok: true, token, ...sessionLink(env, token, session), ...summary(session) });
}

async function claimCreation(env, operationId, digest) {
  const now = Date.now();
  const offer = {
    token: newToken(),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + sessionTtl(env) * 1000).toISOString()
  };
  if (!operationId) return offer;

  const claim = async (retiredToken) => {
    const result = await askState(env, "create:" + operationId, "claim", { ...offer, digest, retiredToken });
    if (result.conflict) throw new HttpError(409, OPERATION_CONFLICT, { code: "operation_conflict" });
    return result;
  };
  const current = await claim();
  if (current.token === offer.token) return current;
  const earlier = await readSession(env, current.token);
  if (earlier || !current.spent) return { ...current, earlier };

  // An init can still be in flight after the read. The old authority must
  // definitively close that window before the claim can change hands.
  const result = await askState(env, sessionName(current.token), "retire", { expiresAt: current.expiresAt });
  if (result.state) return { ...current, earlier: result.state };
  if (!result.retired) throw new Error("could not retire creation claim");
  return claim(current.token);
}

async function createSession(request, env, invite = false) {
  const { fields, pdf } = invite
    ? { fields: await readJsonObject(request, MAX_SMALL_BODY_BYTES, "The request is too large.") }
    : await readUpload(request, CLIENT_UPLOAD);
  const { token, session } = await createFrom(env, fields, pdf, invite);
  await syncStaffIndex(env, session);
  return createdAnswer(env, token, session);
}

/**
 * Make (or find again) one link from already-read fields. Returns { token, session }.
 * `staging` ({ source, clientEmail }) makes an invitation that starts out "staged"
 * instead of "awaiting_client": same claim, same init, nothing sent.
 */
async function createFrom(env, fields, pdf, invite, staging = null) {
  const operationId = operationIdOf(fields);
  if (pdf) await inspectOr422(pdf, { template: true, stage: "client" }, NOT_OUR_PAGE);
  const { options, email } = sessionOptions(fields, invite);
  if (staging) {
    // Part of the options, so the same operationId cannot name both a staged session and a plain invitation.
    Object.assign(options, { staged: true, headerLocked: true, source: staging.source });
    if (staging.clientEmail) options.clientEmail = staging.clientEmail;
  }
  const filename = pdf ? cleanFilename(fields.filename, DEFAULT_CLIENT_FILENAME) : null;
  const digest = operationId ? await submissionDigest(pdf, options, email, filename) : null;
  const { token, createdAt, expiresAt, earlier } = await claimCreation(env, operationId, digest);
  if (earlier) return { token, session: earlier };

  // Staff tracking is on when a staff key is set or a recipient number was given.
  // A staged session is always tracked: the Ready-to-Send queue is read from the staff list.
  const tracked = Boolean(staging || env.STAFF_API_KEY || options.notifyPhone || options.qpPhone || options.npPhone || options.recipients);
  let session = {
    ...options,
    status: staging ? "staged" : "awaiting_client",
    createdAt,
    expiresAt,
    completedAt: null,
    clientFilename: null,
    qpFilename: null,
    completedFilename: null,
    hasClientPdf: false,
    hasQpPdf: false,
    hasCompletedPdf: false,
    clientKey: null,
    qpKey: null,
    completedKey: null
  };
  const reminderIntervalMs = reminderInterval(env);
  if (tracked) {
    Object.assign(session, {
      staffToken: token,
      reminderPaused: false,
      remindersSent: { client: 0, qp: 0, np: 0 },
      lastReminderAt: null,
      clientSignedAt: null, qpSignedAt: null, npSignedAt: null,
      stageEnteredAt: createdAt,
      // No automatic reminder is ever scheduled for a staged session, before or after its release.
      nextReminderAt: staging ? null : iso(Date.parse(createdAt) + reminderIntervalMs)
    });
  }
  if (staging) session.stagedAt = createdAt;
  if (pdf) {
    session = withSubmission(session, {
      stage: "client", candidateKey: pdfKey("client", token), filename, reminderIntervalMs,
      planSignatureDate: isoDay(fields.signatureDate)
    });
    await env.SESSIONS.put(session.clientKey, pdf, { expiration: kvExpiration(session) });
  }

  let made;
  try {
    made = await askState(env, sessionName(token), "init", { session });
  } catch (err) {
    // An invitation has no staged file to settle. A retry uses the same claim.
    if (invite) {
      const found = await readSession(env, token);
      if (found) return { token, session: found };
      throw err;
    }
    // Leave an ambiguous copy to its KV expiration if the authority cannot
    // decide whether a delayed init can still name it.
    const settled = await askState(env, sessionName(token), "cancel", {
      key: session.clientKey, expiresAt
    });
    if (settled.outcome === "elected") return { token, session: settled.state };
    if (settled.outcome === "busy") throw err;
    await discard(env, session.clientKey);
    if (settled.outcome === "lost") return { token, session: settled.state };
    throw err;
  }
  if (pdf && made.state?.clientKey !== session.clientKey) await discard(env, session.clientKey);
  if (!made.state) throw new HttpError(409, "This signing link was retired. Retry the same request.");
  return { token, session: made.state };
}

async function getSession(env, token) {
  const session = await loadSession(env, token);
  const meta = publicMeta(session);
  if (session.status === "awaiting_client") meta.prefill = session.prefill;
  // Only sessions made with the flag carry it, so every other link answers exactly as before.
  if (session.headerLocked === true) meta.headerLocked = true;
  return json(200, { ok: true, ...meta });
}

async function getPdf(env, token, url) {
  const session = await loadSession(env, token);
  const latest = session.status === "completed" ? "completed" : session.hasQpPdf ? "qp" : "client";
  const stage = url.searchParams.get("stage") || latest;
  if (!["client", "qp", "completed"].includes(stage)) {
    throw new HttpError(400, 'stage must be "client", "qp" or "completed".');
  }
  const key = session[stage + "Key"];
  if (!key) throw new HttpError(404, "That signed PDF is not available yet.");
  const body = await env.SESSIONS.get(key, "stream");
  // KV in another region can lag the authority for a moment.
  if (!body) throw new HttpError(503, PDF_UNAVAILABLE);
  const fallback = stage === "client" ? DEFAULT_CLIENT_FILENAME : DEFAULT_COMPLETED_FILENAME;
  const filename = cleanFilename(session[stage + "Filename"], fallback);
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="' + filename + '"'
    }
  });
}

async function discard(env, key) {
  try {
    await env.SESSIONS.delete(key);
  } catch {
    // It still carries the session's KV expiration.
  }
}

async function validateSubmission(env, session, stage, pdf) {
  if (stage === "client") {
    await inspectOr422(pdf, { template: true, stage }, NOT_OUR_PAGE);
    return;
  }
  const message = stage === "qp" ? NOT_THIS_CLIENT : NOT_THIS_PLAN;
  const upload = await inspectOr422(pdf, {}, message);
  const previousKey = stage === "qp" ? session.clientKey : session.qpKey || session.clientKey;
  const stored = await env.SESSIONS.get(previousKey, "arrayBuffer");
  if (!stored) throw new HttpError(503, PDF_UNAVAILABLE);
  try {
    sameClientPage(await inspectPlanPage(new Uint8Array(stored)), upload, { stage });
  } catch {
    throw new HttpError(422, message);
  }
}

/* ------------------------------------------------ CEO-433 TEST chain */
// After each accepted Submit on a link created with driveChain:
//  (a) queue the dated signed PDF in the filing outbox (KV "filing:<token>:<stage>"), which is
//      copied into the client's Drive folder "SF Client Files (TEST)/<provider>/<client>/";
//  (b) after Section I, text the QP their Section II link from the 743 line (via the router relay);
//  (c) text a short notice to the CEO notice phone.
// Texts go only through the relay, which refuses every number except Tom's own phone (TEST).
// Nothing here can undo a signature: every failure is recorded and the submission still succeeds.

function chainDayET(ms = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

async function relayText(env, to, content) {
  if (!env.SMS_RELAY || !env.RELAY_SECRET) return { sent: false, reason: "relay_not_configured" };
  try {
    const res = await env.SMS_RELAY.fetch("https://sms-relay/internal/sms", {
      method: "POST",
      headers: { Authorization: "Bearer " + env.RELAY_SECRET, "Content-Type": "application/json" },
      body: JSON.stringify({ to, content })
    });
    return { sent: res.ok, status: res.status };
  } catch {
    return { sent: false, reason: "relay_unreachable" };
  }
}

async function runDriveChain(env, token, session, stage) {
  const chain = session.driveChain;
  if (!chain || (stage !== "client" && stage !== "qp")) return null;
  const out = { filed: false };
  const expiration = kvExpiration(session);
  const filingKey = "filing:" + token + ":" + stage;
  try {
    const existing = await env.SESSIONS.get(filingKey, "json");
    if (existing) {
      out.filed = true;
      out.repeated = true;
    } else {
      const pdfStage = stage === "client" ? "client" : session.status === "completed" ? "completed" : "qp";
      const pdfKey = session[pdfStage + "Key"];
      if (!pdfKey) throw new Error("no pdf key");
      const signedDate = session.planSignatureDate || chainDayET();
      const who = (chain.client || "client").replace(/[^A-Za-z0-9]+/g, "_");
      const filename = "PCP_Signature_" + (stage === "client" ? "SectionI_client_signed_" : "FINAL_client_and_QP_signed_") + who + "_" + signedDate + ".pdf";
      await addFilingIndex(env, filingKey, expiration);
      await env.SESSIONS.put(filingKey, JSON.stringify({
        token, stage, pdfStage, pdfKey, provider: chain.provider, client: chain.client,
        signedDate, filename, submittedAt: new Date().toISOString(), filed: false
      }), { expiration });
      out.filed = true;
    }
  } catch {
    out.filed = false;
    console.error(SERVICE + ": chain filing record could not be written");
  }

  const sentKey = "chainsent:" + token + ":" + stage;
  let already = null;
  try { already = await env.SESSIONS.get(sentKey, "json"); } catch {}
  if (already) return { ...out, ...already, repeated: true };
  const sent = {};
  const folder = "SF Client Files (TEST)/" + chain.provider + "/" + chain.client + "/";
  if (stage === "client" && session.status === "awaiting_qp" && session.qpPhone && !noticeWouldReachClient(session, session.qpPhone)) {
    const r = await relayText(env, session.qpPhone,
      "TEST: Test Client signed Section I of the PCP signature page. QP: sign Section II here: " + qpUrlFor(env, token));
    sent.qpLinkSent = r.sent;
  }
  if (chain.noticePhone && !noticeWouldReachClient(session, chain.noticePhone)) {
    const what = stage === "client"
      ? "Section I (client) signed and submitted" + (session.status === "awaiting_qp" ? "; QP Section II link " + (sent.qpLinkSent ? "texted" : "NOT texted") : "")
      : "Section II (QP) signed; page fully signed";
    const r = await relayText(env, chain.noticePhone,
      "TEST notice for CEO: " + what + " for Test Client (Welliance Care (TEST)). PDF " + (out.filed ? "queued for Drive folder " : "NOT queued for ") + folder);
    sent.noticeSent = r.sent;
  }
  try { await env.SESSIONS.put(sentKey, JSON.stringify(sent), { expiration }); } catch {}
  return { ...out, ...sent };
}

async function submissionAnswer(env, token, session, stage) {
  await syncStaffIndex(env, session);
  const link = sessionLink(env, token, session);
  const smsNotification = await notifyAfterSubmission(env, token, session, stage, link);
  let chainResult = null;
  try { chainResult = await runDriveChain(env, token, session, stage); } catch { console.error(SERVICE + ": chain step failed"); }
  return json(200, { ok: true, ...publicMeta(session), ...link, smsNotification, ...(chainResult ? { chain: chainResult } : {}) });
}

async function completeSession(request, env, token, stage) {
  const before = await loadSession(env, token);
  const expectedStatus = "awaiting_" + stage;
  if (before.status !== expectedStatus && !before.submissions?.[stage]) throw stageConflict(before);

  const { fields, pdf } = await readUpload(request, stage === "client" ? CLIENT_UPLOAD : COMPLETED_UPLOAD);
  const operationId = operationIdOf(fields);
  const fallback = { client: DEFAULT_CLIENT_FILENAME, qp: DEFAULT_COMPLETED_FILENAME, np: DEFAULT_NP_FILENAME };
  const filename = cleanFilename(fields.filename, fallback[stage]);
  const agencyName = stage === "np" ? "" : cleanLine(fields.agencyName);
  // Bind the optional signer fields to the submission without retaining them.
  const details = stage === "np" ? [cleanLine(fields.npName), cleanLine(fields.npLicense)] : [agencyName];
  const digest = operationId ? await submissionDigest(pdf, ...details, filename) : null;
  const ballot = { stage, agencyName, filename, operationId, digest };
  if (stage === "client") ballot.planSignatureDate = isoDay(fields.signatureDate);
  if (before.status !== expectedStatus) {
    if (sameSubmission(before, ballot)) return submissionAnswer(env, token, before, stage);
    throw stageConflict(before);
  }

  await validateSubmission(env, before, stage, pdf);
  if (secondsLeft(before) < MIN_SAVE_SECONDS) throw new HttpError(410, EXPIRING, { status: "expiring" });

  const copy = stage === "client" ? "client" : stage === "qp" && before.includeNp ? "qp" : "completed";
  const candidateKey = pdfKey(copy, token);
  await env.SESSIONS.put(candidateKey, pdf, { expiration: kvExpiration(before) });
  let result;
  try {
    result = await askState(env, sessionName(token), "complete", {
      ...ballot, candidateKey, reminderIntervalMs: reminderInterval(env)
    });
  } catch (err) {
    // Do not discard a candidate until the authority rules out a late win.
    // An ambiguous copy still has the link's absolute KV expiration.
    result = await askState(env, sessionName(token), "cancel", { expectedStatus, key: candidateKey });
    if (result.outcome === "busy") throw err;
    if (result.outcome === "cancelled") {
      await discard(env, candidateKey);
      throw err;
    }
  }
  const { outcome, state } = result;
  if (outcome === "won" || outcome === "elected") return submissionAnswer(env, token, state, stage);
  await discard(env, candidateKey);
  if (outcome === "gone") throw new HttpError(404, NOT_FOUND);
  if (outcome === "cancelled") throw new Error("this submission was cancelled");
  if (sameSubmission(state, ballot)) return submissionAnswer(env, token, state, stage);
  throw stageConflict(state);
}

/* ------------------------------------------------------------------- sms */

async function sendViaQuo(env, to, text) {
  const endpoint = typeof env.QUO_API_URL === "string" && env.QUO_API_URL.startsWith("https://")
    ? env.QUO_API_URL
    : QUO_MESSAGES_URL;
  return fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: env.QUO_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ content: text, from: env.QUO_FROM_NUMBER, to: [to] })
  });
}

async function sendViaTwilio(env, to, text) {
  const sid = env.TWILIO_ACCOUNT_SID;
  return fetch("https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(sid) + "/Messages.json", {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(sid + ":" + env.TWILIO_AUTH_TOKEN),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({ To: to, From: env.TWILIO_FROM_NUMBER, Body: text }).toString()
  });
}

/** Credentials alone send nothing: server texting also has to be switched on. */
function smsProvider(env) {
  if (env.SMS_ENABLED !== "true") return null;
  if (env.QUO_API_KEY && env.QUO_FROM_NUMBER) return { name: "quo", send: sendViaQuo };
  if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER) return { name: "twilio", send: sendViaTwilio };
  return null;
}

function smsDailyLimit(env) {
  const configured = Number.parseInt(env.SMS_DAILY_LIMIT, 10);
  return clamp(Number.isFinite(configured) ? configured : DEFAULT_SMS_DAILY_LIMIT, 1, MAX_SMS_DAILY_LIMIT);
}

/** Bookkeeping after the provider has answered. It must never turn a sent text into an error. */
async function settleSms(env, token, operationId, result) {
  try {
    await askState(env, sessionName(token), "sms-settle", { operationId, result });
  } catch {
    console.error(SERVICE + ": a text count could not be updated");
  }
}

function smsCompleted() {
  return new HttpError(409, "This signing link was already completed, so no text was sent.", { status: "completed" });
}

function pendingPhone(session) {
  if (session.status === "awaiting_qp") return session.qpPhone;
  if (session.status === "awaiting_np") return session.npPhone;
}

async function sendSmsLink(request, env, token) {
  if (!TOKEN_PATTERN.test(token)) throw new HttpError(404, NOT_FOUND);
  const input = await readJsonObject(request, MAX_SMALL_BODY_BYTES, "The request is too large.");
  const operationId = operationIdOf(input);
  const session = await loadSession(env, token);
  if (session.status === "completed") throw smsCompleted();
  const to = input.to === undefined ? pendingPhone(session) : normalizePhone(input.to);
  if (!to) throw new HttpError(400, "Enter a valid mobile number, such as +1 555 555 0100.");

  const provider = smsProvider(env);
  const advice = " " + smsAdvice(session.status);
  if (!provider) return json(501, { ok: false, configured: false, error: SMS_NOT_CONFIGURED + advice + "." });

  const link = sessionLink(env, token, session);
  const outcome = await deliverSms(env, token, { provider, to, status: session.status, operationId, link });
  const sent = { ok: true, configured: true, provider: provider.name, ...link };
  if (outcome === "sent") return json(200, sent);
  if (outcome === "repeated") return json(200, { ...sent, repeated: true });
  if (outcome === "pending") {
    const error = SMS_ALREADY_SUBMITTED + advice + " if it does not arrive.";
    return json(409, { ok: false, configured: true, error, status: "submitted", outcome: "uncertain" });
  }
  const error = (outcome === "not_sent" ? SMS_FAILED : SMS_UNCONFIRMED) + advice + ".";
  return json(502, { ok: false, configured: true, error, outcome });
}

const CLIENT_SIGNED_NOTICE = "PCP signature page: the client signed Section I.";

/** Run only after a durable transition. An unavailable provider or quota
 * cannot undo a signature, and retries share the stage's one reservation.
 *
 * One text goes to the next signer's phone when there is one, else to the
 * notify number. When the client's Submit sent the QP their link, the notify
 * number is also told the client signed (its own reservation, so a retry sends
 * neither twice), unless it is the number that just got the link. Only the QP
 * stage has this second text, and only once the QP's link is known to be sent:
 * the notice never goes first and never takes a slot the QP's link still needs. */
async function notifyAfterSubmission(env, token, session, stage, link) {
  const provider = smsProvider(env);
  if (provider?.name !== "quo") return { configured: false, sent: false };
  const { status } = session;
  const signer = pendingPhone(session);
  const notify = await notifyPhoneFor(env, session);
  const to = signer || notify;
  const operationId = "auto:" + stage;
  const sent = Boolean(session.sms.operations[operationId]?.sent);
  const notification = { configured: true, sent, provider: provider.name };
  if (status !== statusAfter(session, stage)) return notification;
  if (!sent && to && !noticeWouldReachClient(session, to)) {
    try {
      const outcome = await deliverSms(env, token, {
        provider, to, status, link, operationId, automatic: true
      });
      notification.sent = outcome === "sent" || outcome === "repeated";
    } catch {
      // The caller can still copy the link from the successful submission.
    }
  }
  if (status === "awaiting_qp" && notification.sent && signer && notify && notify !== signer && !noticeWouldReachClient(session, notify)) {
    const noticeId = operationId + ":notify";
    notification.notifySent = Boolean(session.sms.operations[noticeId]?.sent);
    if (!notification.notifySent) {
      const [url] = Object.values(link);
      const text = CLIENT_SIGNED_NOTICE + " QP Section II link: " + url;
      try {
        const outcome = await deliverSms(env, token, {
          provider, to: notify, status, link, operationId: noticeId, automatic: true, text
        });
        notification.notifySent = outcome === "sent" || outcome === "repeated";
      } catch {
        // A notice that could not go out never undoes the signature or the signer's link.
      }
    }
  }
  return notification;
}

/** Manual and automatic texts share the session and daily allowances. */
async function deliverSms(env, token, { provider, to, status, link, operationId, automatic = false, text, reminder }) {
  const slot = await askState(env, sessionName(token), "sms-reserve", {
    status, automatic, operationId, max: MAX_SMS_PER_SESSION, reminder
  });
  if (slot.outcome === "gone") throw new HttpError(404, NOT_FOUND);
  if (slot.outcome === "completed") throw smsCompleted();
  if (slot.outcome === "changed") throw new HttpError(409, "The signing stage changed, so no text was sent.");
  if (slot.outcome === "limit") {
    const advice = status === "awaiting_qp" ? "Use Copy QP Link instead." : "Copy the signing link instead.";
    throw new HttpError(429, SMS_SESSION_LIMIT + " " + advice);
  }
  if (slot.outcome !== "reserved") return slot.outcome;

  // One allowance for the whole service per UTC day, counted per provider
  // call and never given back, so making more links does not buy more texts.
  // The counter decides which day it is. A request that left before midnight
  // and arrives after it is told so, and asks the new day's counter instead.
  let allowance;
  try {
    for (let asked = 0; asked < 3; asked++) {
      const day = new Date().toISOString().slice(0, 10);
      allowance = await askState(env, "sms-day:" + day, "count", { limit: smsDailyLimit(env), day });
      if (!allowance.expired) break;
    }
    if (allowance.expired) throw new Error("the day's text counter did not agree on the day");
  } catch (err) {
    await settleSms(env, token, operationId, "rejected");
    throw err;
  }
  if (!allowance.granted) {
    await settleSms(env, token, operationId, "rejected");
    throw new HttpError(429, SMS_DAILY_LIMIT + " " + smsAdvice(status) + ".");
  }

  // "sent": the provider took the text. "not_sent": it said no (a 4xx).
  // Anything else is "uncertain": no answer, a timeout or a 5xx can all come
  // after the provider has accepted the text.
  let outcome = "uncertain";
  try {
    const [url] = Object.values(link);
    const smsText = text ?? (status === "awaiting_client" ? SMS_LEAD[status] + "\n" + url : SMS_LEAD[status] + ": " + url);
    const response = await provider.send(env, to, smsText);
    if (response.ok) {
      outcome = "sent";
    } else {
      if (response.status >= 400 && response.status < 500) outcome = "not_sent";
      console.error(SERVICE + ": " + provider.name + " answered " + response.status);
    }
  } catch {
    console.error(SERVICE + ": " + provider.name + " could not be reached");
  }
  if (outcome === "sent") await settleSms(env, token, operationId, "sent");
  // A plain "no" gives the slot back and frees the operation ID to be sent
  // again. An uncertain outcome keeps both: the same try is answered 409 from
  // here on and is never sent twice. `outcome` tells the page which it was.
  if (outcome === "not_sent") await settleSms(env, token, operationId, "rejected");
  return outcome;
}

/* ----------------------------------------------------------------- staff */

/** 9:00 PM to 8:00 AM America/New_York (EST and EDT) is quiet: no automatic texts. */
export function isQuietHoursET(dateMs = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false })
    .formatToParts(new Date(dateMs));
  const hour = Number.parseInt(parts.find((part) => part.type === "hour").value, 10) % 24;
  return hour >= 21 || hour < 8;
}

function reminderInterval(env) {
  const hours = Number.parseFloat(env.REMINDER_INTERVAL_HOURS);
  return clamp(Number.isFinite(hours) ? hours : DEFAULT_REMINDER_HOURS, 0.05, 24 * 14) * 3600000;
}

function reminderMax(env) {
  const max = Number.parseInt(env.REMINDER_MAX_PER_SIGNER, 10);
  return clamp(Number.isFinite(max) ? max : DEFAULT_REMINDER_MAX, 1, 10);
}

/** Copy a link's summary into the staff list. Best effort: the signing flow never waits on it. */
async function syncStaffIndex(env, session) {
  if (!session || !session.staffToken) return false;
  try {
    await askState(env, STAFF_INDEX, "index-upsert", { entry: indexEntry(session) });
    return true;
  } catch {
    console.error(SERVICE + ": the staff list could not be updated");
    return false;
  }
}

/** Constant-time check of the staff key. Both sides are hashed first so lengths never show. */
async function staffKeyMatches(given, expected) {
  const digest = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function requireStaff(request, env) {
  if (!env.STAFF_API_KEY) {
    throw new HttpError(501, "Staff dashboard is not configured.", { code: "staff_not_configured" });
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") || "");
  const given = bearer ? bearer[1].trim() : request.headers.get("X-Staff-Key") || "";
  if (!given || !(await staffKeyMatches(given, String(env.STAFF_API_KEY)))) {
    throw new HttpError(401, "Unauthorized.", { code: "unauthorized" });
  }
}

async function readOptionalJson(request) {
  const text = await readText(request, MAX_SMALL_BODY_BYTES, "The request is too large.");
  return text.trim() ? parseJsonObject(text) : {};
}

function staffBadge(entry, now) {
  if (entry.status === "revoked") return "Revoked";
  if (entry.status === "completed") return "Completed";
  if (entry.status === "expired" || Date.parse(entry.expiresAt) <= now) return "Expired";
  if (entry.status === "staged") return STAGED_BADGE;
  if (entry.status === "awaiting_np") return "Waiting on NP";
  if (entry.status === "awaiting_qp") return "Waiting on QP";
  return "Sent";
}

function staffRow(env, rawEntry, now) {
  const badge = staffBadge(rawEntry, now);
  const entry = badge === "Expired" ? clearExpiredMeta(rawEntry) : rawEntry;
  const open = Boolean(activeStageOf(entry.status)) && badge !== "Expired";
  const clientUrl = open ? clientUrlFor(env, entry.token) : null;
  const qpUrl = open && entry.includeQp ? qpUrlFor(env, entry.token) : null;
  const npUrl = open && entry.includeNp ? npUrlFor(env, entry.token) : null;
  const activeStage = open ? activeStageOf(entry.status) : null;
  return {
    ...entry,
    badge,
    activeStage,
    activeUrl: { client: clientUrl, qp: qpUrl, np: npUrl }[activeStage] || null,
    clientUrl, qpUrl, npUrl
  };
}

async function staffList(env) {
  const now = Date.now();
  const { entries } = await askState(env, STAFF_INDEX, "index-list");
  const sessions = entries
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((entry) => staffRow(env, entry, now));
  return json(200, {
    ok: true,
    smsEnabled: env.SMS_ENABLED === "true",
    smsConfigured: Boolean(smsProvider(env)),
    quietHoursNow: isQuietHoursET(now),
    reminderIntervalHours: reminderInterval(env) / 3600000,
    reminderMaxPerSigner: reminderMax(env),
    sessions
  });
}

/** Staff actions need a token that is a link and, unless `settled`, a live one. */
function staffToken(token) {
  if (!TOKEN_PATTERN.test(token)) throw new HttpError(404, NOT_FOUND);
  return token;
}

/**
 * One reminder for the stage a link is waiting on. Automatic and manual
 * sends share every rule; `automatic` adds "is it due". Returns
 * { ok: true, state, stage, outcome } or { ok: false, status, code, error }.
 * The text goes through deliverSms, so the per-link and daily allowances hold,
 * and the reminder's own operation ID makes two racing callers send it once.
 */
async function sendReminder(env, token, { automatic = false, to, overrideQuietHours = false } = {}) {
  const refuse = (status, code, error) => ({ ok: false, status, code, error });
  const session = await readSession(env, token);
  if (!session) {
    const { entries } = await askState(env, STAFF_INDEX, "index-list");
    if (!entries.some((entry) => entry.token === token)) return refuse(404, "not_found", NOT_FOUND);
  }
  // A staged session has not been sent, so there is nothing to remind anyone of. Never text for it.
  if (session && session.status === "staged") {
    return refuse(409, "staged", "This session is staged and has not been sent yet. Send it first.");
  }
  const provider = smsProvider(env);
  if (!provider) {
    const disabled = env.SMS_ENABLED !== "true";
    return refuse(501, disabled ? "sms_disabled" : "sms_not_configured", SMS_NOT_CONFIGURED);
  }
  if (!session) return refuse(409, "expired", "This signing link has expired.");
  if (session.status === "completed") return refuse(409, "completed", "This signing link was already completed.");
  if (session.status === "revoked") return refuse(409, "revoked", REVOKED);
  const stage = activeStageOf(session.status);
  const max = reminderMax(env);
  const sent = countsOf(session.remindersSent)[stage];
  if (session.reminderPaused) return refuse(409, "reminders_paused", "Reminders are paused for this link.");
  if (sent >= max) return refuse(409, "reminder_limit", "The reminder limit for this signer was reached.");
  const now = Date.now();
  if (automatic && (session.staged || !(session.nextReminderAt && now >= Date.parse(session.nextReminderAt)))) {
    return refuse(409, "not_due", "No reminder is due yet.");
  }
  if (isQuietHoursET(now) && !(overrideQuietHours === true && !automatic)) {
    return refuse(409, "quiet_hours", "Quiet hours: no texts from 9 PM to 8 AM Eastern.");
  }
  const phone = to === undefined ? recipientFor(session, stage) : normalizePhone(to);
  if (to !== undefined && !phone) return refuse(400, "invalid_phone", "Enter a valid mobile number, such as +1 555 555 0100.");
  if (!phone) return refuse(409, "no_recipient", "No phone number is stored for this signer.");

  const link = sessionLink(env, token, session);
  const [url] = Object.values(link);
  const number = sent + 1;
  let outcome;
  try {
    outcome = await deliverSms(env, token, {
      provider, to: phone, status: session.status, link, operationId: "remind:" + stage + ":" + number,
      text: REMINDER_LEAD[stage] + url,
      reminder: { stage, number, automatic, maxPerSigner: max }
    });
  } catch (err) {
    // A spent per-link allowance clears the link's next reminder: show that in the staff list too.
    if (err instanceof HttpError && err.status === 429) {
      const latest = await readSession(env, token);
      if (latest) await syncStaffIndex(env, latest);
    }
    throw err;
  }
  const refusals = {
    paused: [409, "reminders_paused", "Reminders are paused for this link."],
    reminder_limit: [409, "reminder_limit", "The reminder limit for this signer was reached."],
    stale_reminder: [409, "reminder_stale", "That reminder was already handled."],
    not_due: [409, "not_due", "No reminder is due yet."]
  };
  if (refusals[outcome]) return refuse(...refusals[outcome]);
  if (outcome === "pending") return refuse(409, "reminder_pending", SMS_ALREADY_SUBMITTED);
  const recorded = await askState(env, sessionName(token), "remind-record", {
    stage, n: number, result: outcome === "not_sent" ? "failed" : "sent",
    intervalMs: reminderInterval(env), maxPerSigner: max
  });
  const state = recorded.state || session;
  await syncStaffIndex(env, state);
  if (outcome === "not_sent") return refuse(502, "sms_failed", SMS_FAILED);
  if (outcome === "uncertain") return refuse(502, "sms_uncertain", SMS_UNCONFIRMED);
  return { ok: true, state, stage, provider: provider.name };
}

function reminderAnswer(result) {
  const { state } = result;
  return json(200, {
    ok: true,
    sent: true,
    stage: result.stage,
    provider: result.provider,
    remindersSent: countsOf(state.remindersSent),
    lastReminderAt: state.lastReminderAt || null,
    nextReminderAt: state.nextReminderAt || null
  });
}

async function staffRemind(request, env, token) {
  const input = await readOptionalJson(request);
  const result = await sendReminder(env, staffToken(token), { to: input.to, overrideQuietHours: input.overrideQuietHours });
  if (!result.ok) throw new HttpError(result.status, result.error, { code: result.code });
  return reminderAnswer(result);
}

async function staffPause(request, env, token) {
  const input = await readJsonObject(request, MAX_SMALL_BODY_BYTES, "The request is too large.");
  if (typeof input.paused !== "boolean") throw new HttpError(400, "paused must be true or false.");
  const result = await askState(env, sessionName(staffToken(token)), "set-paused", {
    paused: input.paused, intervalMs: reminderInterval(env), maxPerSigner: reminderMax(env)
  });
  if (result.outcome === "gone") throw new HttpError(404, NOT_FOUND);
  if (result.outcome === "closed") throw new HttpError(409, "This signing link is no longer open.", { code: "closed" });
  await syncStaffIndex(env, result.state);
  return json(200, { ok: true, reminderPaused: result.state.reminderPaused, nextReminderAt: result.state.nextReminderAt || null });
}

async function staffRevoke(env, token, onlyStatus) {
  const result = await askState(env, sessionName(staffToken(token)), "revoke", onlyStatus ? { onlyStatus } : {});
  if (result.outcome === "gone") throw new HttpError(404, NOT_FOUND);
  if (result.outcome === "wrong_status") {
    throw new HttpError(409, "This session was already sent, so it cannot be discarded. Revoke the link instead.",
      { code: "not_staged", status: result.state.status });
  }
  for (const key of result.keys) await discard(env, key);
  await syncStaffIndex(env, result.state);
  return json(200, { ok: true, status: "revoked", revokedAt: result.state.revokedAt });
}

async function staffBatch(request, env) {
  const input = await readJsonObject(request, MAX_BATCH_BODY_BYTES, "The request is too large.");
  if (!Array.isArray(input.items) || input.items.length === 0) throw new HttpError(400, "items must be a non-empty list.");
  if (input.items.length > MAX_BATCH_ITEMS) throw new HttpError(400, "A batch holds at most " + MAX_BATCH_ITEMS + " items.");
  if (input.sendSms !== undefined && typeof input.sendSms !== "boolean") throw new HttpError(400, "sendSms must be true or false.");

  const provider = smsProvider(env);
  let smsNotification;
  if (!provider) {
    smsNotification = { configured: false, sent: false, reason: env.SMS_ENABLED === "true" ? "sms_not_configured" : "sms_disabled" };
  } else if (input.sendSms !== true) {
    smsNotification = { configured: true, sent: false, provider: provider.name, reason: "not_requested" };
  } else if (isQuietHoursET()) {
    smsNotification = { configured: true, sent: false, provider: provider.name, reason: "quiet_hours", smsReason: "quiet_hours" };
  } else {
    smsNotification = { configured: true, sent: false, provider: provider.name, count: 0 };
  }
  const texting = smsNotification.count === 0;

  const results = [];
  let dailyLimitHit = false;
  let quietHit = false;
  for (let index = 0; index < input.items.length; index++) {
    const item = input.items[index];
    try {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new HttpError(400, "Each item must be an object.");
      const { token, session } = await createFrom(env, item, null, true);
      await syncStaffIndex(env, session);
      const row = { index, ok: true, token, status: session.status, label: session.label || "", clientUrl: clientUrlFor(env, token) };
      const to = session.recipients?.client;
      if (texting && to && !dailyLimitHit && session.status === "awaiting_client" && isQuietHoursET(Date.now())) {
        // Quiet hours began while the batch was running: create the link, send nothing.
        quietHit = true;
        row.smsSent = false;
        row.smsReason = "quiet_hours";
      } else if (texting && to && !dailyLimitHit && session.status === "awaiting_client") {
        try {
          const outcome = await deliverSms(env, token, {
            provider, to, status: session.status, link: { clientUrl: row.clientUrl }, operationId: "batch:client"
          });
          row.smsSent = outcome === "sent" || outcome === "repeated";
          if (row.smsSent) smsNotification.count++;
          else row.smsReason = outcome;
        } catch (err) {
          if (!(err instanceof HttpError)) throw err;
          row.smsSent = false;
          row.smsReason = err.status === 429 ? "limit" : "failed";
          if (err.status === 429 && err.message.startsWith(SMS_DAILY_LIMIT)) dailyLimitHit = true;
        }
      }
      results.push(row);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      results.push({ index, ok: false, status: err.status, error: err.message });
    }
  }
  if (texting) {
    smsNotification.sent = smsNotification.count > 0;
    if (dailyLimitHit) smsNotification.reason = "daily_limit";
    else if (quietHit) { smsNotification.reason = "quiet_hours"; smsNotification.smsReason = "quiet_hours"; }
  }
  return json(200, {
    ok: true,
    created: results.filter((row) => row.ok).length,
    failed: results.filter((row) => !row.ok).length,
    smsNotification,
    results
  });
}

/* -------------------------------------------------------- staged sessions */
// SF Eligibility pre-fills a signature form and STAGES it. Staging sends nothing,
// to anyone, whatever phone numbers or email it was given. A staged session waits
// in the Ready-to-Send queue until staff release it with the "send" action.

const blankValue = (value) => value == null || (typeof value === "string" && !value.trim());

/** A header date as YYYY-MM-DD, from YYYY-MM-DD or MM/DD/YYYY. "" when it is not a real calendar date. */
function headerDay(value) {
  const text = typeof value === "string" ? value.trim() : "";
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  return isoDay(us ? us[3] + "-" + us[1].padStart(2, "0") + "-" + us[2].padStart(2, "0") : text);
}

/** The staging body as invitation fields plus the staged-only details. Top-level header fields win over "prefill". */
function stagedFields(input) {
  const nested = input.prefill == null ? {} : input.prefill;
  if (typeof nested !== "object" || Array.isArray(nested)) throw new HttpError(400, "prefill must be an object.");
  // The first key given, looking at the top level before "prefill". Only IDs may arrive as numbers.
  const header = (keys, numberAllowed = false) => {
    let value;
    for (const source of [input, nested]) {
      for (const key of keys) if (value == null) value = source[key];
    }
    if (value == null) return "";
    if (numberAllowed && typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value !== "string") throw new HttpError(400, keys[0] + " must be text.");
    return cleanLine(value);
  };
  const name = header(["name"]);
  if (!name) throw new HttpError(400, "name is required.");
  const prefill = { name };
  for (const key of ["dob", "pcpDate"]) {
    const given = header([key]);
    if (!given) continue;
    const day = headerDay(given);
    if (!day) throw new HttpError(400, key + " must be a real date (YYYY-MM-DD or MM/DD/YYYY).");
    prefill[key] = day;
  }
  // The record number may not be known yet, and the IDs may be blank.
  for (const key of ["medicaidId", "recordNumber"]) {
    const line = header([key], true);
    if (line) prefill[key] = line;
  }
  const provider = header(["provider", "agencyName"]);
  if (provider) prefill.agencyName = provider;

  let clientEmail = "";
  if (!blankValue(input.clientEmail)) {
    clientEmail = typeof input.clientEmail === "string" ? input.clientEmail.trim() : "";
    if (!clientEmail || clientEmail.length > 254 || !EMAIL_PATTERN.test(clientEmail)) {
      throw new HttpError(400, "clientEmail must be a valid email address.");
    }
  }
  if (!blankValue(input.source) && typeof input.source !== "string") throw new HttpError(400, "source must be text.");
  const source = cleanLine(input.source, MAX_SOURCE_CHARS) || DEFAULT_STAGED_SOURCE;

  // Only the fields an invitation understands go on; sessionOptions validates the phones and the rest.
  // A staged session defaults to a QP signer (a plain invitation does not). Left out means the default:
  // anything else, null included, must be a boolean.
  const fields = {
    prefill,
    includeQp: input.includeQp === undefined ? true : input.includeQp,
    includeNp: input.includeNp === undefined ? false : input.includeNp
  };
  // "label" is deliberately not taken: a label is copied into the staff list, which must hold no names.
  for (const key of ["clientPhone", "qpPhone", "npPhone", "qpAgency", "driveChain", "operationId"]) {
    if (input[key] != null) fields[key] = input[key];
  }
  // Notices to these numbers go out on their own after a Submit (the Drive-chain one even with
  // server texting off), so none of them may be the client's phone. Bad numbers are refused later.
  const client = normalizePhone(input.clientPhone);
  if (client) {
    const chain = input.driveChain && typeof input.driveChain === "object" ? input.driveChain : {};
    for (const other of [input.qpPhone, input.npPhone, chain.noticePhone]) {
      if (normalizePhone(other) === client) throw new HttpError(400, NOTICE_IS_CLIENT + ".", { code: "notice_phone_is_client" });
    }
  }
  return { fields, staging: { source, clientEmail } };
}

/** What staff may see of a staged session: the header it was staged with. Never a signing link. */
function stagedRow(token, session) {
  const prefill = session.prefill || {};
  return {
    id: token,
    status: session.status,
    badge: staffBadge(session, Date.now()),
    name: prefill.name || "",
    dob: prefill.dob || "",
    medicaidId: prefill.medicaidId || "",
    recordNumber: prefill.recordNumber || "",
    provider: prefill.agencyName || "",
    clientPhone: session.recipients?.client || "",
    clientEmail: session.clientEmail || "",
    headerLocked: session.headerLocked === true,
    source: session.source || "",
    stagedAt: session.stagedAt || session.createdAt,
    releasedAt: session.releasedAt || null,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    includeQp: session.includeQp ?? true,
    includeNp: session.includeNp ?? false
  };
}

/** POST /api/staff/staged-sessions: make the session, list it, send nothing. */
async function stageSession(request, env) {
  const input = await readJsonObject(request, MAX_SMALL_BODY_BYTES, "The request is too large.");
  const { fields, staging } = stagedFields(input);
  const { token, session } = await createFrom(env, fields, null, true, staging);
  // The queue is read from the staff list, so try three times before giving up on it. This runs
  // on every call, so a retry with the same operationId lists a session an earlier call could not.
  let listed = false;
  for (let attempt = 0; attempt < 3 && !listed; attempt++) listed = await syncStaffIndex(env, session);
  // A retry of a session that is over: this operationId can never stage again, so say so plainly.
  if (session.status === "revoked") {
    const discarded = !session.releasedAt;
    throw new HttpError(409,
      discarded
        ? "This staged session was discarded. Stage it again with a new operationId."
        : "This session was sent and its link was then revoked. Stage it again with a new operationId.",
      { code: discarded ? "discarded" : "revoked", id: token, status: "revoked", sent: Boolean(session.releasedAt), queued: false });
  }
  // No signing URL here: the link does not work until the session is released.
  return json(201, {
    ok: true,
    id: token,
    status: session.status,
    badge: staffBadge(session, Date.now()),
    headerLocked: session.headerLocked === true,
    // Whether staff have released it. A fresh session never has been.
    sent: Boolean(session.releasedAt),
    // Whether it is waiting in the Ready-to-Send queue right now.
    queued: session.status === "staged" && listed,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    hasClientPhone: Boolean(session.recipients?.client),
    hasClientEmail: Boolean(session.clientEmail)
  });
}

/**
 * GET /api/staff/staged-sessions: the Ready-to-Send queue, newest first. The staff
 * list says which links were staged; each link's own authority gives its status
 * and header, so the list itself still holds no names or numbers.
 */
async function stagedList(env, url) {
  const now = Date.now();
  const all = ["1", "true"].includes(url.searchParams.get("all") || "");
  const { entries } = await askState(env, STAFF_INDEX, "index-list");
  const candidates = entries.filter((entry) =>
    entry.staged === true && Date.parse(entry.expiresAt) > now && (all || entry.status === "staged"));
  const rows = await Promise.all(candidates.map(async (entry) => {
    const session = await readSession(env, entry.token);
    if (!session || !session.staged) return null;
    return all || session.status === "staged" ? stagedRow(entry.token, session) : null;
  }));
  const sessions = rows.filter(Boolean).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return json(200, {
    ok: true,
    count: sessions.length,
    smsEnabled: env.SMS_ENABLED === "true",
    smsConfigured: Boolean(smsProvider(env)),
    sessions
  });
}

/**
 * The one optional text of a release: the client link to the stored client
 * phone, through deliverSms, so the per-link and daily allowances hold.
 *
 * Every sendSms: true asks for the same reservation (RELEASE_TEXT), which the
 * link keeps for its whole life: two callers at once, or a retry days later,
 * send one text between them. This endpoint has no "send again": a released
 * session is texted through it at most once.
 * Returns { requested, sent, reason? } and never throws for a text that did not go.
 */
async function releaseText(env, token, session, requested) {
  if (!requested) return { requested: false, sent: false, reason: "not_requested" };
  const refused = (reason) => ({ requested: true, sent: false, reason });
  const provider = smsProvider(env);
  if (!provider) return refused(env.SMS_ENABLED === "true" ? "sms_not_configured" : "sms_disabled");
  if (session.status !== "awaiting_client") return refused("already_signed");
  const to = session.recipients?.client;
  if (!to) return refused("no_client_phone");
  // Under a minute left: a signed page could not be saved to this link any more, so do not text it.
  if (secondsLeft(session) < MIN_SAVE_SECONDS) return refused("expiring");
  if (isQuietHoursET()) return refused("quiet_hours");
  try {
    const outcome = await deliverSms(env, token, {
      provider, to, status: "awaiting_client", link: { clientUrl: clientUrlFor(env, token) }, operationId: RELEASE_TEXT
    });
    if (outcome === "sent") return { requested: true, sent: true, provider: provider.name };
    if (outcome === "repeated") return refused("already_sent");
    if (outcome === "uncertain") {
      // Remember that this text may or may not have gone, so a later look does not call it sent.
      await settleSms(env, token, RELEASE_TEXT, "uncertain");
      return refused("uncertain");
    }
    if (outcome === "pending") {
      // Reserved earlier and never confirmed: either another call is sending it now, or its answer never came.
      const latest = await readSession(env, token);
      return refused(latest?.sms?.operations?.[RELEASE_TEXT]?.uncertain ? "uncertain" : "already_requested");
    }
    return refused(outcome);
  } catch (err) {
    if (!(err instanceof HttpError)) {
      console.error(SERVICE + ": a release text could not be sent");
      return refused("failed");
    }
    return refused(err.status === 429 ? "limit" : err.status === 409 ? "already_signed" : "failed");
  }
}

/** POST /api/staff/staged-sessions/:id/send: the explicit Send-When-Ready action. */
async function stagedSend(request, env, rawToken) {
  const token = staffToken(rawToken);
  const input = await readOptionalJson(request);
  if (input.sendSms !== undefined && typeof input.sendSms !== "boolean") throw new HttpError(400, "sendSms must be true or false.");
  const result = await askState(env, sessionName(token), "release");
  if (result.outcome === "gone") throw new HttpError(404, NOT_FOUND);
  if (result.outcome === "revoked") throw new HttpError(410, REVOKED, { status: "revoked" });
  if (result.outcome === "not_staged") throw new HttpError(409, "This link was not staged.", { code: "not_staged" });
  if (result.outcome === "expiring") {
    throw new HttpError(410, "This staged session expires in less than a minute, so it was not sent. Stage it again.", { status: "expiring" });
  }
  const released = result.outcome === "released";
  const session = result.state;
  await syncStaffIndex(env, session);
  const sms = await releaseText(env, token, session, input.sendSms === true);
  return json(200, {
    ok: true,
    id: token,
    status: session.status,
    released: true,
    ...(released ? {} : { alreadyReleased: true }),
    releasedAt: session.releasedAt,
    clientUrl: clientUrlFor(env, token),
    headerLocked: session.headerLocked === true,
    sms
  });
}

async function routeStaff(request, env, method, path, url) {
  await requireStaff(request, env);
  if (path === "/api/staff/sessions") return method === "GET" ? staffList(env) : methodNotAllowed("GET");
  if (path === "/api/staff/batch-invites") return method === "POST" ? staffBatch(request, env) : methodNotAllowed("POST");
  if (path === "/api/staff/staged-sessions") {
    if (method === "GET") return stagedList(env, url);
    return method === "POST" ? stageSession(request, env) : methodNotAllowed("GET, POST");
  }
  const staged = /^\/api\/staff\/staged-sessions\/([^/]+)\/(send|discard)$/.exec(path);
  if (staged) {
    if (staged[2] === "send") return method === "POST" ? stagedSend(request, env, staged[1]) : methodNotAllowed("POST");
    // Discard is a revoke that only works while the session is still staged.
    return method === "POST" || method === "DELETE" ? staffRevoke(env, staged[1], "staged") : methodNotAllowed("POST, DELETE");
  }
  const match = /^\/api\/staff\/sessions\/([^/]+)\/(remind|reminders|revoke)$/.exec(path);
  if (!match) throw new HttpError(404, "Not found.");
  if (method !== "POST") return methodNotAllowed("POST");
  if (match[2] === "remind") return staffRemind(request, env, match[1]);
  if (match[2] === "reminders") return staffPause(request, env, match[1]);
  return staffRevoke(env, match[1]);
}

/** The hourly cron: send the reminders that are due. Never throws. */
async function runReminders(env) {
  if (!smsProvider(env)) return { ok: true, skipped: "sms_disabled", sent: 0 };
  const now = Date.now();
  if (isQuietHoursET(now)) return { ok: true, skipped: "quiet_hours", sent: 0 };
  let sent = 0;
  let entries;
  try {
    ({ entries } = await askState(env, STAFF_INDEX, "index-list"));
  } catch {
    console.error(SERVICE + ": the staff list could not be read");
    return { ok: false, skipped: "index_unavailable", sent: 0 };
  }
  const max = reminderMax(env);
  const due = entries
    .filter((entry) => {
      const stage = activeStageOf(entry.status);
      // A session that began staged is only ever texted when staff ask.
      return stage && !entry.staged && !entry.reminderPaused && Date.parse(entry.expiresAt) > now && entry.hasRecipientForCurrentStage &&
        entry.nextReminderAt && now >= Date.parse(entry.nextReminderAt) && entry.remindersSent[stage] < max;
    })
    .sort((a, b) => Date.parse(a.nextReminderAt) - Date.parse(b.nextReminderAt));
  for (const entry of due) {
    try {
      const result = await sendReminder(env, entry.token, { automatic: true });
      if (result.ok) sent++;
    } catch (err) {
      // The daily allowance is shared by every link: stop rather than ask again for each one.
      if (err instanceof HttpError && err.status === 429 && err.message.startsWith(SMS_DAILY_LIMIT)) break;
      console.error(SERVICE + ": a reminder could not be sent");
    }
  }
  return { ok: true, sent };
}

const FILING_INDEX = "filing-index";
async function addFilingIndex(env, key, expiration) {
  const ids = (await env.SESSIONS.get(FILING_INDEX, "json")) || [];
  if (!ids.includes(key)) ids.push(key);
  await env.SESSIONS.put(FILING_INDEX, JSON.stringify(ids.slice(-500)), { expiration });
}

async function routeFilings(request, env, method, path, url) {
  const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.FILING_KEY) throw new HttpError(501, "Filing outbox is not configured.");
  if (!given || !(await staffKeyMatches(given, env.FILING_KEY))) throw new HttpError(401, "Not authorized.");
  if (path === "/api/filings") {
    if (method !== "GET") return methodNotAllowed("GET");
    const ids = (await env.SESSIONS.get(FILING_INDEX, "json")) || [];
    const items = [];
    for (const name of ids) {
      const v = await env.SESSIONS.get(name, "json");
      if (v) items.push({ id: name, ...v, token: undefined, pdfKey: undefined });
    }
    return json(200, { ok: true, items });
  }
  const m = /^\/api\/filings\/([^/]+)\/(client|qp)\/(pdf|filed)$/.exec(path);
  if (!m) throw new HttpError(404, "Not found.");
  const key = "filing:" + m[1] + ":" + m[2];
  const rec = await env.SESSIONS.get(key, "json");
  if (!rec) throw new HttpError(404, "Not found.");
  if (m[3] === "pdf") {
    if (method !== "GET") return methodNotAllowed("GET");
    const body = await env.SESSIONS.get(rec.pdfKey, "stream");
    if (!body) throw new HttpError(503, PDF_UNAVAILABLE);
    return new Response(body, { status: 200, headers: { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="' + rec.filename + '"' } });
  }
  if (method !== "POST") return methodNotAllowed("POST");
  const note = await readJsonObject(request, MAX_SMALL_BODY_BYTES, "The request is too large.").catch(() => ({}));
  const next = { ...rec, filed: true, filedAt: new Date().toISOString(), driveFileId: cleanLine(note?.driveFileId, 80) || null };
  await env.SESSIONS.put(key, JSON.stringify(next), { expiration: Math.ceil(Date.now() / 1000) + 7 * 86400 });
  return json(200, { ok: true });
}

/* ---------------------------------------------------------------- router */

async function route(request, env, origin, allowed) {
  const method = request.method === "HEAD" ? "GET" : request.method;
  if (origin && !allowed) throw new HttpError(403, "This origin is not allowed to use the signing service.");
  if (method === "OPTIONS") return preflight();
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  // CEO-433 filing outbox: own key, so a tool without an Origin may use it.
  if (path === "/api/filings" || path.startsWith("/api/filings/")) return routeFilings(request, env, method, path, url);
  // Staff calls carry their own key (checked in routeStaff), so a tool without an Origin may use them.
  if (path === "/api/staff" || path.startsWith("/api/staff/")) return routeStaff(request, env, method, path, url);
  // Anything that changes state must come from an allowed page.
  if (method !== "GET" && !allowed) throw new HttpError(403, "This request must come from the signing page.");

  if (path === "/api/health") {
    return method === "GET" ? json(200, { ok: true, service: SERVICE }) : methodNotAllowed("GET");
  }
  // There is deliberately no GET here: sessions cannot be listed.
  if (path === "/api/sessions" || path === "/api/invites") {
    return method === "POST" ? createSession(request, env, path === "/api/invites") : methodNotAllowed("POST");
  }
  const match = /^\/api\/sessions\/([^/]+)(?:\/(pdf|client-submit|complete|complete-np|sms))?$/.exec(path);
  if (!match) throw new HttpError(404, "Not found.");
  const token = match[1];
  const action = match[2];
  if (!action) return method === "GET" ? getSession(env, token) : methodNotAllowed("GET");
  if (action === "pdf") return method === "GET" ? getPdf(env, token, url) : methodNotAllowed("GET");
  if (method !== "POST") return methodNotAllowed("POST");
  if (action === "sms") return sendSmsLink(request, env, token);
  const stage = { "client-submit": "client", complete: "qp", "complete-np": "np" }[action];
  return completeSession(request, env, token, stage);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const allowed = allowedOrigin(origin);
    let response;
    try {
      response = await route(request, env, origin, allowed);
    } catch (err) {
      if (err instanceof HttpError) {
        response = json(err.status, { ok: false, error: err.message, ...err.extra });
      } else {
        console.error(SERVICE + ": unexpected error: " + (err && err.name ? err.name : "Error"));
        response = json(500, { ok: false, error: "The signing service had a problem. Try again." });
      }
    }
    return finish(response, allowed);
  },

  /** Cron Trigger: 24-hour reminders. */
  async scheduled(event, env, ctx) {
    return runReminders(env);
  }
};
