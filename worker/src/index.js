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
 *   QUO_API_KEY + QUO_FROM_NUMBER                                  (secrets, optional)
 *   TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_FROM_NUMBER    (secrets, optional)
 *   QUO_API_URL           optional https override of the Quo messages endpoint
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
      "Access-Control-Allow-Headers": "Content-Type",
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

function sameSubmission(session, { stage, operationId, digest }) {
  const receipt = session.submissions?.[stage];
  return Boolean(operationId) && receipt?.operationId === operationId && receipt.digest === digest;
}

/** Apply one accepted PDF to a session. A client-only finish shares the client key. */
function withSubmission(session, { stage, candidateKey, filename, agencyName, operationId, digest }) {
  const status = statusAfter(session, stage);
  const next = { ...session, status, agencyName: agencyName || session.agencyName };
  delete next.cancelled;
  if (operationId) {
    next.submissions = { ...session.submissions, [stage]: { operationId, digest } };
  }
  if (stage === "client") {
    next.clientKey = candidateKey;
    next.clientFilename = filename;
    next.hasClientPdf = true;
    if (session.qpAgency) next.agencyName = session.qpAgency;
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
  if (status !== "awaiting_qp") delete next.qpPhone;
  if (status === "completed") delete next.npPhone;
  return next;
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
    const next = withSubmission(state, { ...input, stage, filename: input.filename || input.completedFilename });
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
    const sms = state.sms;
    const earlier = input.operationId ? sms.operations[input.operationId] : undefined;
    if (earlier) {
      // A retry from a previous signer must never deliver the new signer's link.
      if (earlier.status && earlier.status !== state.status) return { outcome: "changed" };
      return { outcome: earlier.sent || earlier === "sent" ? "repeated" : "pending" };
    }
    if (sms.reserved >= input.max) return { outcome: "limit" };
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
  return {
    ...summary(session),
    completedAt: session.completedAt,
    clientFilename: session.clientFilename,
    qpFilename: session.qpFilename ?? null,
    completedFilename: session.completedFilename,
    hasClientPdf: session.hasClientPdf,
    hasQpPdf: Boolean(session.hasQpPdf),
    hasCompletedPdf: session.hasCompletedPdf,
    hasNotifyEmail: Boolean(session.hasNotifyEmail)
  };
}

async function readSession(env, token) {
  const { state } = await askState(env, sessionName(token), "read");
  return state && state.kind === "session" ? state : null;
}

async function loadSession(env, token) {
  if (!TOKEN_PATTERN.test(token)) throw new HttpError(404, NOT_FOUND);
  const session = await readSession(env, token);
  if (!session) throw new HttpError(404, NOT_FOUND);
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
  const operationId = operationIdOf(fields);
  if (pdf) await inspectOr422(pdf, { template: true, stage: "client" }, NOT_OUR_PAGE);
  const { options, email } = sessionOptions(fields, invite);
  const filename = pdf ? cleanFilename(fields.filename, DEFAULT_CLIENT_FILENAME) : null;
  const digest = operationId ? await submissionDigest(pdf, options, email, filename) : null;
  const { token, createdAt, expiresAt, earlier } = await claimCreation(env, operationId, digest);
  if (earlier) return createdAnswer(env, token, earlier);

  let session = {
    ...options,
    status: "awaiting_client",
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
  if (pdf) {
    session = withSubmission(session, { stage: "client", candidateKey: pdfKey("client", token), filename });
    await env.SESSIONS.put(session.clientKey, pdf, { expiration: kvExpiration(session) });
  }

  let made;
  try {
    made = await askState(env, sessionName(token), "init", { session });
  } catch (err) {
    // An invitation has no staged file to settle. A retry uses the same claim.
    if (invite) {
      const found = await readSession(env, token);
      if (found) return createdAnswer(env, token, found);
      throw err;
    }
    // Leave an ambiguous copy to its KV expiration if the authority cannot
    // decide whether a delayed init can still name it.
    const settled = await askState(env, sessionName(token), "cancel", {
      key: session.clientKey, expiresAt
    });
    if (settled.outcome === "elected") return createdAnswer(env, token, settled.state);
    if (settled.outcome === "busy") throw err;
    await discard(env, session.clientKey);
    if (settled.outcome === "lost") return createdAnswer(env, token, settled.state);
    throw err;
  }
  if (pdf && made.state?.clientKey !== session.clientKey) await discard(env, session.clientKey);
  if (!made.state) throw new HttpError(409, "This signing link was retired. Retry the same request.");
  return createdAnswer(env, token, made.state);
}

async function getSession(env, token) {
  const session = await loadSession(env, token);
  const meta = publicMeta(session);
  if (session.status === "awaiting_client") meta.prefill = session.prefill;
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

async function submissionAnswer(env, token, session, stage) {
  const link = sessionLink(env, token, session);
  const smsNotification = await notifyAfterSubmission(env, token, session, stage, link);
  return json(200, { ok: true, ...publicMeta(session), ...link, smsNotification });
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
    result = await askState(env, sessionName(token), "complete", { ...ballot, candidateKey });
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

/** Run only after a durable transition. An unavailable provider or quota
 * cannot undo a signature, and retries share the stage's one reservation. */
async function notifyAfterSubmission(env, token, session, stage, link) {
  const provider = smsProvider(env);
  if (provider?.name !== "quo") return { configured: false, sent: false };
  const { status } = session;
  const to = pendingPhone(session) || session.notifyPhone;
  const operationId = "auto:" + stage;
  const sent = Boolean(session.sms.operations[operationId]?.sent);
  const notification = { configured: true, sent, provider: provider.name };
  if (sent || !to || status !== statusAfter(session, stage)) return notification;
  try {
    const outcome = await deliverSms(env, token, {
      provider, to, status, link, operationId, automatic: true
    });
    notification.sent = outcome === "sent" || outcome === "repeated";
  } catch {
    // The caller can still copy the link from the successful submission.
  }
  return notification;
}

/** Manual and automatic texts share the session and daily allowances. */
async function deliverSms(env, token, { provider, to, status, link, operationId, automatic = false }) {
  const slot = await askState(env, sessionName(token), "sms-reserve", {
    status, automatic, operationId, max: MAX_SMS_PER_SESSION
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
    const smsText = status === "awaiting_client" ? SMS_LEAD[status] + "\n" + url : SMS_LEAD[status] + ": " + url;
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

/* ---------------------------------------------------------------- router */

async function route(request, env, origin, allowed) {
  const method = request.method === "HEAD" ? "GET" : request.method;
  if (origin && !allowed) throw new HttpError(403, "This origin is not allowed to use the signing service.");
  if (method === "OPTIONS") return preflight();
  // Anything that changes state must come from an allowed page.
  if (method !== "GET" && !allowed) throw new HttpError(403, "This request must come from the signing page.");

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");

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
  }
};
