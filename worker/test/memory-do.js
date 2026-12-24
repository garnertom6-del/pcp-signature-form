// In-memory stand-in for a Durable Object namespace. Tests and local runs only.
// It follows the parts of the contract the worker relies on:
//   - idFromName(name) + get(id).fetch(url, init): one shared instance per name
//   - ctx.storage: get / put / delete / deleteAll / setAlarm / getAlarm / deleteAlarm,
//     values copied on the way in and out like real storage
//   - ctx.blockConcurrencyWhile(): no request is delivered until it settles
//   - deleteAll() leaves the alarm alone, as it does for a compatibility date
//     before 2026-02-24 (worker/wrangler.toml)
//
// It does NOT queue requests behind one another or behind storage calls. Real
// Durable Objects hold other events back while a storage call is in flight.
// This one lets every await interleave, so it is the stricter test: code that
// is only safe because of those gates fails here.

function copy(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function createStorage() {
  const data = new Map();
  let alarm = null;
  return {
    async get(key) {
      if (Array.isArray(key)) {
        const found = new Map();
        for (const k of key) if (data.has(k)) found.set(k, copy(data.get(k)));
        return found;
      }
      return copy(data.get(key));
    },
    async put(key, value) {
      if (typeof key === "object" && key !== null) {
        for (const [k, v] of Object.entries(key)) data.set(k, copy(v));
        return;
      }
      data.set(key, copy(value));
    },
    async delete(key) {
      if (Array.isArray(key)) {
        let removed = 0;
        for (const k of key) if (data.delete(k)) removed++;
        return removed;
      }
      return data.delete(key);
    },
    async deleteAll() {
      data.clear();
    },
    async setAlarm(time) {
      alarm = time instanceof Date ? time.getTime() : Number(time);
    },
    async getAlarm() {
      return alarm;
    },
    async deleteAlarm() {
      alarm = null;
    },
    /** Test helpers (not part of the storage API). */
    peek(key) {
      return copy(data.get(key));
    },
    size() {
      return data.size;
    },
    alarmTime() {
      return alarm;
    },
    takeAlarm() {
      alarm = null;
    }
  };
}

/**
 * createMemoryDurableObjects(SessionState, () => env)
 *
 * `getEnv` is called when an instance is first built, so the env can hold
 * this namespace and the instance can still be handed the finished env.
 */
export function createMemoryDurableObjects(Class, getEnv, options = {}) {
  const now = options.now || (() => Date.now());
  const objects = new Map(); // name -> { storage, instance, ready }

  function wake(name) {
    let object = objects.get(name);
    if (!object) {
      object = { storage: createStorage(), instance: null, ready: null };
      objects.set(name, object);
    }
    if (!object.instance) {
      object.ready = Promise.resolve();
      const ctx = {
        id: { name, toString: () => "memory-do:" + name },
        storage: object.storage,
        waitUntil() {},
        blockConcurrencyWhile(callback) {
          const running = (async () => callback())();
          object.ready = running.then(() => {}, () => {});
          return running;
        }
      };
      object.instance = new Class(ctx, getEnv());
    }
    return object;
  }

  return {
    idFromName(name) {
      return { name: String(name), toString: () => "memory-do:" + name };
    },

    get(id) {
      return {
        async fetch(input, init) {
          const object = wake(id.name);
          await object.ready;
          const request = input instanceof Request ? input : new Request(input, init);
          return object.instance.fetch(request);
        }
      };
    },

    /** Test helpers (not part of the namespace API). */

    /** Names that hold stored data or a pending alarm. */
    names() {
      return [...objects.keys()].filter((name) => {
        const storage = objects.get(name).storage;
        return storage.size() > 0 || storage.alarmTime() !== null;
      }).sort();
    },
    /** The storage behind a name (created empty if the name was never used). */
    storage(name) {
      return wake(name).storage;
    },
    /** The live instance behind a name. */
    instance(name) {
      return wake(name).instance;
    },
    /** Forget the in-memory instance, as when a Durable Object is evicted. Storage and alarm stay. */
    evict(name) {
      const object = objects.get(name);
      if (object) object.instance = null;
    },
    /** Run alarm() on every instance whose alarm time has come. Returns the names that ran. */
    async runAlarms(at = now()) {
      const ran = [];
      for (const name of [...objects.keys()]) {
        const due = objects.get(name).storage.alarmTime();
        if (due === null || due > at) continue;
        objects.get(name).storage.takeAlarm();
        const object = wake(name);
        await object.ready;
        if (typeof object.instance.alarm === "function") await object.instance.alarm();
        ran.push(name);
      }
      return ran.sort();
    }
  };
}
