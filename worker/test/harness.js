// Test harness for the signing service: the real Worker code over an in-memory
// KV namespace and an in-memory Durable Object namespace. Used by
// worker/test/worker.test.js and by the browser tests in tests/browser.js.
// Everything here is synthetic.

import { SessionState } from "../src/index.js";
import { createMemoryKV } from "./memory-kv.js";
import { createMemoryDurableObjects } from "./memory-do.js";

export const APP_URL = "https://garnertom6-del.github.io/pcp-signature-form/";

const sessionName = (token) => "session:" + token;

/** An env for worker.fetch(request, env): SESSIONS, SESSION_STATE, the page address and a 7 day TTL. */
export function createTestEnv(overrides = {}) {
  const env = {
    SESSIONS: createMemoryKV(),
    PUBLIC_APP_URL: APP_URL,
    SESSION_TTL_SECONDS: "604800",
    ...overrides
  };
  if (!env.SESSION_STATE) env.SESSION_STATE = createMemoryDurableObjects(SessionState, () => env);
  return env;
}

async function ask(env, token, action, payload = {}) {
  const stub = env.SESSION_STATE.get(env.SESSION_STATE.idFromName(sessionName(token)));
  const response = await stub.fetch("https://session-state/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return response.json();
}

/**
 * What the session's Durable Object holds, or null when there is no live
 * session: { status, agencyName, createdAt, expiresAt, completedAt,
 * clientFilename, completedFilename, hasClientPdf, hasCompletedPdf, clientKey,
 * completedKey, ... }. clientKey and completedKey name the staged copies the
 * link elected, so the two helpers below always read the bytes the link serves.
 */
export async function readSession(env, token) {
  const { state } = await ask(env, token, "read");
  return state && state.kind === "session" ? state : null;
}

/** The stored client-signed PDF as bytes, or null. */
export async function clientPdfBytes(env, token) {
  const session = await readSession(env, token);
  return session && session.clientKey ? env.SESSIONS.bytesOf(session.clientKey) : null;
}

/** The one stored dual-signed PDF (the copy that won) as bytes, or null. */
export async function completedPdfBytes(env, token) {
  const session = await readSession(env, token);
  return session && session.completedKey ? env.SESSIONS.bytesOf(session.completedKey) : null;
}

/**
 * Puts an awaiting session under a token of the test's choosing, without
 * going through the upload checks. Returns its stored state.
 */
export async function seedSession(env, token, { pdf, agencyName = "", filename = "PCP-Plan-Signatures-client-signed.pdf", ttlSeconds = 3600 } = {}) {
  const now = Date.now();
  const session = {
    status: "awaiting_qp",
    agencyName,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
    completedAt: null,
    clientFilename: filename,
    completedFilename: null,
    hasClientPdf: true,
    hasCompletedPdf: false,
    // A key of its own, like every staged copy the Worker makes.
    clientKey: "pdf:client:" + token + ":" + crypto.randomUUID(),
    completedKey: null,
    completionOperation: null,
    completionDigest: null
  };
  await dropSession(env, token);
  await env.SESSIONS.put(session.clientKey, pdf, { expiration: Math.ceil((now + ttlSeconds * 1000) / 1000) });
  const made = await ask(env, token, "init", { session });
  return made.state;
}

/** Removes the session's state, so the link reads as not found or expired. Its PDFs are removed too. */
export async function dropSession(env, token) {
  const name = sessionName(token);
  const instance = env.SESSION_STATE.instance(name);
  await instance.ready;
  const state = instance.state;
  if (state) {
    for (const key of [state.clientKey, state.completedKey, ...(state.cancelled || []), ...(state.keys || [])]) {
      if (key) await env.SESSIONS.delete(key);
    }
  }
  instance.state = null;
  const storage = env.SESSION_STATE.storage(name);
  await storage.deleteAll();
  await storage.deleteAlarm();
}

/** A synthetic staff key for tests. Never a real secret. */
export const STAFF_KEY = "test-staff-key-not-a-secret-0001";

/** The summaries the staff list holds, as stored (an array of entries), or [] when there is no list. */
export async function readStaffIndex(env) {
  const stub = env.SESSION_STATE.get(env.SESSION_STATE.idFromName("staff:index"));
  const response = await stub.fetch("https://session-state/index-list", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  });
  return (await response.json()).entries;
}

/** Everything the staff list's Durable Object stores, as one JSON string (for "nothing private in here" checks). */
export function rawStaffIndex(env) {
  return JSON.stringify(env.SESSION_STATE.storage("staff:index").peek("state") ?? null);
}
