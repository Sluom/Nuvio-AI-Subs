'use strict';
const { createHash } = require('node:crypto');
const NS = 'ai-guard';
const MAX_LOCAL = 40;
const ROW_STATES = new Set(['checked','protected','local','pending','smart','smart-failed','smart-skipped']);
const states = new Map();
const digest = value => createHash('sha256').update(value).digest('hex');
const sourceFingerprint = cues => digest(JSON.stringify(cues.map(({start,end,actor,text}) => [start,end,actor,text])));
const put = (key, state) => {
  states.delete(key);
  states.set(key, state);
  if (states.size > MAX_LOCAL) states.delete(states.keys().next().value);
};

async function openGuardProgress(db, key, source) {
  let state = states.get(key);
  if (!state) {
    const doc = await Promise.resolve().then(() => db.loadDoc(NS, key)).catch(() => null);
    state = doc?.v === 1 ? doc : null;
    if (state) put(key, state);
  }
  const rebuild = state?.rebuild === true;
  const existed = !rebuild && state?.source === source && !!state.rows &&
    typeof state.rows === 'object' && !Array.isArray(state.rows);
  const rows = existed ? { ...state.rows } : {};
  let writes = Promise.resolve();
  const read = (id, before) => {
    const saved = rows[id];
    if (saved?.hash !== digest(before)) return null;
    const status = saved.status ?? (typeof saved.after === 'string' ? 'local' : 'checked');
    if (!ROW_STATES.has(status) || (saved.after !== undefined && typeof saved.after !== 'string')) return null;
    return { text: saved.after ?? before, status };
  };
  return {
    existed, rebuild, read,
    restore(id, before) { return read(id, before)?.text ?? null; },
    // Only the job owning this format/source key writes here. Snapshots are
    // queued because successful verification batches can finish in parallel.
    checkpoint(entries, base) {
      if (!entries.length) return writes;
      for (const [id, after, status = 'checked'] of entries) {
        const before = base[id];
        if (typeof before !== 'string' || typeof after !== 'string') continue;
        rows[id] = { hash: digest(before), status: status === 'checked' && before !== after ? 'local' : status, ...(before===after ? {} : {after}) };
      }
      const next = {v:1, source, rows:{...rows}};
      put(key, next);
      writes = writes.then(async () => {
        const ok = await db.saveDoc(NS, key, next);
        if (!ok) console.log('[AI Name Guard] progress kept in memory; durable save unavailable');
      }).catch(() => console.log('[AI Name Guard] progress kept in memory; durable save unavailable'));
      return writes;
    }
  };
}

async function resetGuardProgress(db, key) {
  // Keep an explicit rebuilding marker across deploys. Only the guard's
  // state is reset; the user's original line cache and gender hints remain.
  const next = {v:1, rebuild:true};
  put(key, next);
  try {
    if (await db.saveDoc(NS, key, next)) return;
  } catch {}
  console.log('[AI Name Guard] rebuild marker kept in memory; durable save unavailable');
}

module.exports = { openGuardProgress, resetGuardProgress, sourceFingerprint };
