'use strict';

const PROBE_MS = 60000;
const configuredProbeKeys = () => [...new Set(String(process.env.GEMINI_PROBE_KEYS || '')
  .split(',').map(key => key.trim()).filter(Boolean))];

function createKeyPool(keys, { acquireKey, deadKeys, keyCooldowns }) {
  const leased = new Set(), waiters = new Set();
  return async function lease(signal, maxWaitMs = Infinity) {
    const deadline = Date.now() + maxWaitMs;
    while (!signal?.aborted) {
      let next = deadline, live = false;
      const ready = [], now = Date.now();
      for (const key of keys) {
        if (deadKeys.has(key)) continue;
        live = true;
        if (leased.has(key)) continue;
        const until = keyCooldowns.get(key) || 0;
        if (until <= now) ready.push(key);
        else next = Math.min(next, until);
      }
      if (!live || now > deadline) return null;
      if (ready.length) {
        const key = await acquireKey(ready, 0);
        if (signal?.aborted || Date.now() > deadline) return null;
        if (!key || leased.has(key) || deadKeys.has(key) || (keyCooldowns.get(key) || 0) > Date.now()) continue;
        leased.add(key);
        let held = true;
        return { key, release() {
          if (!held) return;
          held = false;
          leased.delete(key);
          for (const wake of waiters) wake();
        }};
      }
      if (now >= deadline) return null;
      await new Promise(resolve => {
        let timer;
        const wake = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', wake);
          waiters.delete(wake);
          resolve();
        };
        waiters.add(wake);
        signal?.addEventListener('abort', wake, { once: true });
        if (Number.isFinite(next)) timer = setTimeout(wake, Math.max(1, next - now));
      });
    }
    return null;
  };
}

function retryAfterMs(headers) {
  const raw = typeof headers?.get === 'function' ? headers.get('retry-after') : headers?.['retry-after'];
  const value = String(raw ?? '').trim();
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

function createModelProbe({ request, alternate, isGeminiAuthFailure, cooldownForStatus }) {
  const busy = new Set(), dead = new Set(), cooling = new Map();
  const open = new Map(), pending = new Map();

  async function attempt(model, key, ordinal) {
    let result = 'inconclusive';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_MS);
    try {
      const reply = await request(model, key, PROBE_MS, controller.signal);
      if (reply.data?.candidates?.length) result = 'ready';
    } catch (e) {
      const status = e?.response?.status;
      if (status === 503 && e.response?.data?.error?.status === 'UNAVAILABLE') result = 'unavailable';
      else if (isGeminiAuthFailure(e)) { dead.add(key); result = 'auth'; }
      else if (status === 429) {
        cooling.set(key, Date.now() + Math.max(cooldownForStatus(429), retryAfterMs(e.response?.headers)));
        result = 'rate-limited';
      } else if (controller.signal.aborted || e?.code === 'ECONNABORTED' || e?.code === 'ETIMEDOUT') result = 'timeout';
      else result = status ? 'http-error' : 'network';
    } finally {
      clearTimeout(timer);
      console.log(`[AI probe] ${model} key=#${ordinal} result=${result}`);
    }
    return result;
  }

  return async function select(model, keys) {
    if (keys.length !== 2 || !/^gemini(?:-[a-z0-9._-]+)?$/i.test(model)) return model;
    const alternative = alternate(model);
    const route = () => {
      if (!alternative) return model;
      if ((open.get(alternative) || 0) <= Date.now()) return alternative;
      console.log(`[AI probe] both models open; keep ${model} and use normal recovery`);
      return model;
    };
    const now = Date.now(), until = open.get(model) || 0;
    if (until > now) {
      const chosen = route();
      console.log(`[AI probe] ${model} remaining=${until - now}ms selected=${chosen}`);
      return chosen;
    }
    if (pending.has(model)) return pending.get(model);
    if (keys.some(key => busy.has(key) || dead.has(key) || (cooling.get(key) || 0) > now)) return model;

    keys.forEach(key => busy.add(key));
    let decide;
    const decision = new Promise(resolve => { decide = resolve; });
    pending.set(model, decision);
    console.log(`[AI probe] ${until ? 'recheck' : 'start'} ${model}`);
    let ready = false, left = keys.length, unavailable = 0;
    keys.forEach((key, index) => {
      void attempt(model, key, index + 1).then(result => {
        busy.delete(key);
        if (result === 'ready' && !ready) {
          ready = true;
          open.delete(model);
          console.log(`[AI probe] ${until ? 'restored' : 'ready'} ${model}`);
          decide(model);
        }
        if (result === 'unavailable') unavailable++;
        if (--left !== 0) return;
        pending.delete(model);
        if (ready) return;
        if (unavailable !== keys.length) {
          console.log(`[AI probe] inconclusive ${model}; normal translation`);
          decide(model);
          return;
        }
        const reopen = Date.now() + PROBE_MS;
        open.set(model, reopen);
        keys.forEach(key => cooling.set(key, reopen));
        const chosen = route();
        console.log(`[AI probe] unavailable ${model} selected=${chosen} open=${PROBE_MS}ms`);
        decide(chosen);
      });
    });
    return decision;
  };
}

module.exports = { configuredProbeKeys, createKeyPool, createModelProbe };
