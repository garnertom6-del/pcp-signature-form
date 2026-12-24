// In-memory stand-in for a Workers KV namespace. Tests and local runs only.
// It follows the parts of the KV contract the worker relies on: typed reads,
// byte-exact writes, expiry on read, and both ways to set an expiry:
// expirationTtl (seconds from now) and expiration (seconds since the epoch).
// Like KV, it refuses an expiry less than 60 seconds away.

async function toBytes(value) {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (value && typeof value.getReader === "function") {
    return new Uint8Array(await new Response(value).arrayBuffer());
  }
  throw new TypeError("KV put() takes a string, ArrayBuffer, ArrayBufferView, or ReadableStream");
}

export function createMemoryKV(options = {}) {
  const now = options.now || (() => Date.now());
  const store = new Map();
  const puts = [];

  function live(key) {
    const entry = store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= now()) {
      store.delete(key);
      return null;
    }
    return entry;
  }

  return {
    /** Every put() the worker made, in order: { key, expirationTtl, expiration, size }. */
    puts,

    async get(key, typeOrOptions) {
      const entry = live(key);
      if (!entry) return null;
      const type = (typeof typeOrOptions === "string" ? typeOrOptions : typeOrOptions && typeOrOptions.type) || "text";
      const bytes = entry.bytes;
      if (type === "text") return new TextDecoder().decode(bytes);
      if (type === "json") return JSON.parse(new TextDecoder().decode(bytes));
      if (type === "arrayBuffer") return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      if (type === "stream") return new Response(bytes.slice()).body;
      throw new TypeError("Unknown KV read type: " + type);
    },

    async put(key, value, putOptions = {}) {
      let expiresAt = null;
      if (putOptions.expirationTtl !== undefined) {
        const ttl = putOptions.expirationTtl;
        if (!Number.isInteger(ttl) || ttl < 60) {
          throw new Error("KV PUT failed: 400 Invalid expiration_ttl of " + ttl + ". Expiration TTL must be at least 60.");
        }
        expiresAt = now() + ttl * 1000;
      }
      if (putOptions.expiration !== undefined) {
        const at = putOptions.expiration;
        if (!Number.isInteger(at) || at * 1000 - now() < 60000) {
          throw new Error("KV PUT failed: 400 Invalid expiration of " + at + ". Expiration times must be at least 60 seconds in the future.");
        }
        expiresAt = at * 1000;
      }
      const bytes = await toBytes(value);
      store.set(key, { bytes, expiresAt });
      puts.push({ key, expirationTtl: putOptions.expirationTtl, expiration: putOptions.expiration, size: bytes.byteLength });
    },

    async delete(key) {
      store.delete(key);
    },

    // The worker must never enumerate sessions. Any use fails loudly.
    async list() {
      throw new Error("KV list() must never be used: sessions are not enumerable");
    },

    /** Test helpers (not part of the KV API). */
    keys() {
      return [...store.keys()].filter((key) => live(key) !== null).sort();
    },
    bytesOf(key) {
      const entry = live(key);
      return entry ? entry.bytes.slice() : null;
    },
    ttlOf(key) {
      for (let i = puts.length - 1; i >= 0; i--) if (puts[i].key === key) return puts[i].expirationTtl;
      return undefined;
    },
    /** The absolute expiration (seconds since the epoch) of the last put() to this key. */
    expirationOf(key) {
      for (let i = puts.length - 1; i >= 0; i--) if (puts[i].key === key) return puts[i].expiration;
      return undefined;
    }
  };
}
