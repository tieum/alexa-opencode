// Maps Alexa sessionId -> OpenCode session id + pending answer state.
// In-memory; entries expire after `idleMs` of inactivity.

const store = new Map();

function touch(alexaSessionId) {
  const now = Date.now();
  let entry = store.get(alexaSessionId);
  if (!entry) {
    entry = { ocSessionId: null, lastSeen: now, pending: null };
    store.set(alexaSessionId, entry);
  }
  entry.lastSeen = now;
  sweep();
  return entry;
}

function get(alexaSessionId) {
  const entry = store.get(alexaSessionId);
  if (!entry) return null;
  return entry;
}

function remove(alexaSessionId) {
  store.delete(alexaSessionId);
}

let lastSweep = Date.now();
function sweep() {
  const now = Date.now();
  if (now - lastSweep < 30000) return; // sweep at most every 30s
  lastSweep = now;
  for (const [id, entry] of store) {
    if (now - entry.lastSeen > idleMs) store.delete(id);
  }
}

let idleMs = 300000;
function configure(opts) {
  if (opts.idleMs) idleMs = opts.idleMs;
}

module.exports = { touch, get, remove, configure };