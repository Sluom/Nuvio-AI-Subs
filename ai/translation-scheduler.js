'use strict';

const { alternate, raceTranslation } = require('./translation-race');

const CHUNK = 120;
const MAX_WORKERS = 16;
const GROUP = 8;
const LAUNCH_DELAY_MS = 3000;
const LONG_THRESHOLD = 1600;
const LONG_CHUNK = 400;
const LONG_LAUNCH_DELAY_MS = 5000;
const MISSING_CHUNK = 100;
const MISSING_WAIT_MS = 5000;
const HEDGE_AFTER_FAILURES = 2;
const REQUEST_ATTEMPTS = 4;
const RESCUE_WAIT_MS = 10000;

async function scheduleTranslation(items, keys, model, deps) {
  if (!items.length) return;
  const long = items.length > LONG_THRESHOLD;
  const size = long ? LONG_CHUNK : CHUNK;
  const backup = alternate(model);
  const { accepted, event, delay } = deps;
  if (long) console.log(`[AI long] enabled | pending=${items.length} | base chunk=${size}`);
  await phase(items, model, backup);
  const missing = items.filter(it => !accepted(it.id));
  if (!backup || !missing.length || keys.every(k => deps.deadKeys.has(k))) return;
  console.log(`[AI rescue] ${backup} | ${missing.length} lines | ${RESCUE_WAIT_MS / 1000}s`);
  event({ kind: 'rescue', model, other: backup });
  await delay(RESCUE_WAIT_MS);
  await phase(missing, backup, null);

  async function phase(work, active, alternateModel) {
    const { deadKeys, keyCooldowns, acquireKey, context, accept, request, recover, maxMissingRetries } = deps;
    const primary = [];
    for (let i = 0; i < work.length; i += size) primary.push(work.slice(i, i + size));
    const live = [...new Set(keys)].filter(k => !deadKeys.has(k));
    if (!live.length) return;
    const now = Date.now();
    const ready = live.filter(k => (keyCooldowns.get(k) || 0) <= now);
    const cooling = live.filter(k => !ready.includes(k)).sort((a, b) => keyCooldowns.get(a) - keyCooldowns.get(b));
    const anchor = ready.length ? await acquireKey(ready, 0) : null;
    const offset = Math.max(0, ready.indexOf(anchor));
    const ordered = [...ready.slice(offset), ...ready.slice(0, offset), ...cooling];
    const keyLimit = Math.min(MAX_WORKERS, ordered.length);
    const workers = long ? keyLimit : Math.min(keyLimit, primary.length);
    const first = Math.min(GROUP, workers);
    const second = workers - first;
    const pools = second ? [ordered.slice(0, first), ordered.slice(first, workers)] : [ordered, []];
    if (second) ordered.slice(workers).forEach((key, i) => pools[i % 2].push(key));

    const limits = [first, second], running = [0, 0], started = [false, false];
    const leases = new Set(), waiters = new Set();
    let secondOpen = !second;
    const wakeKeys = () => { for (const wake of waiters) wake(); };
    async function takeKey(pool, signal) {
      while (!signal?.aborted) {
        const candidates = (secondOpen ? ordered : pool).filter(k => !deadKeys.has(k));
        if (!candidates.length) return null;
        const free = candidates.filter(k => !leases.has(k));
        const now = Date.now();
        const ready = free.filter(k => (keyCooldowns.get(k) || 0) <= now);
        if (leases.size < (secondOpen ? keyLimit : GROUP) && ready.length) {
          const local = ready.filter(k => pool.includes(k));
          const key = await acquireKey(local.length ? local : ready, 0);
          if (signal?.aborted) return null;
          if (!key || leases.size >= (secondOpen ? keyLimit : GROUP) || leases.has(key) || deadKeys.has(key) ||
              (keyCooldowns.get(key) || 0) > Date.now()) continue;
          leases.add(key);
          return { key, release() { leases.delete(key); wakeKeys(); } };
        }
        const wait = Math.min(...free.filter(k => (keyCooldowns.get(k) || 0) > now)
          .map(k => keyCooldowns.get(k) - now));
        await new Promise(resolve => {
          let timer;
          const wake = () => {
            clearTimeout(timer);
            waiters.delete(wake);
            signal?.removeEventListener('abort', wake);
            resolve();
          };
          waiters.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
          if (Number.isFinite(wait)) timer = setTimeout(wake, wait);
        });
      }
      return null;
    }

    const choke = (batch, other) => {
      console.log(`[AI ${long ? 'long] sequential fallback' : 'hedge]'} ${active} -> ${other} | ${batch.length} lines`);
      event({ kind: 'choke', model: active, other, fails: HEDGE_AFTER_FAILURES });
    };
    const won = (batch, other) => {
      console.log(`[AI fallback-won] ${other} | ${batch.length} lines`);
      event({ kind: 'fallback-won', model: other, other: active });
    };
    async function runShort(batch, pool) {
      const ctx = context(batch);
      const run = (part, model, hooks) => recover(part, model, ctx, {
        ...hooks, onTransportFailure: hooks.onFailure, onFailure: undefined,
        takeKey: signal => takeKey(pool, signal), splitMin: 1
      });
      if (alternateModel) {
        const map = await raceTranslation(batch, active, run, (a, b) => choke(batch, b), accept);
        if (map.size === batch.length && map.lastModel === alternateModel) won(batch, alternateModel);
      } else {
        await run(batch, active, { onProgress: delta => accept(delta, active) });
      }
    }
    async function sendLong(batch, pool) {
      let current = active, failures = 0;
      const ctx = context(batch);
      for (let attempt = 0; attempt < REQUEST_ATTEMPTS; attempt++) {
        let key;
        const reply = await request(batch, current, ctx, {
          attemptLimit: 1,
          takeKey: async () => {
            const lease = await takeKey(pool);
            key = lease?.key;
            return lease;
          },
          onTransportFailure: () => { failures++; }
        });
        if (reply.status !== 'api_exhausted') return { ...reply, model: current };
        if (alternateModel && current === active && failures === HEDGE_AFTER_FAILURES) {
          current = alternateModel;
          choke(batch, current);
        }
        if (attempt + 1 < REQUEST_ATTEMPTS && !deadKeys.has(key)) await delay(2000 + Math.random() * 2000);
      }
      return { status: 'api_exhausted' };
    }

    const waiting = new Map(), queued = [], retries = new Map();
    let primaryLeft = primary.length, idleTimer, waveTimer;
    await new Promise(resolve => {
      function enqueue(reason) {
        const batch = [...waiting.values()].slice(0, MISSING_CHUNK);
        for (const it of batch) waiting.delete(it.id);
        queued.push({ batch: batch.sort((a, b) => a.id - b.id), reason });
      }
      function flush(reason) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
        while (waiting.size) enqueue(reason);
      }
      function defer(batch) {
        for (const it of batch) {
          const count = retries.get(it.id) || 0;
          if (count < maxMissingRetries) {
            retries.set(it.id, count + 1);
            waiting.set(it.id, it);
          }
        }
        if (!waiting.size) return;
        console.log(`[AI long] missing buffered: ${waiting.size} lines`);
        while (waiting.size >= MISSING_CHUNK) enqueue('threshold');
        clearTimeout(idleTimer);
        idleTimer = undefined;
        if (!primaryLeft) flush('primary-finished');
        else if (waiting.size) idleTimer = setTimeout(() => { flush('idle-timeout'); pump(); }, MISSING_WAIT_MS);
        pump();
      }
      async function runLong(batch, pool) {
        const reply = await sendLong(batch, pool);
        if (reply.status === 'no_keys' || reply.status === 'api_exhausted') {
          console.log(`[AI long] defer to rescue: ${reply.status} | ${batch.length} lines`);
          return;
        }
        if ((reply.status === 'bad_ids' || reply.status === 'bad_format') && batch.length > 1) {
          const mid = Math.ceil(batch.length / 2);
          console.log(`[AI long] split malformed reply | ${batch.length} lines`);
          await runLong(batch.slice(0, mid), pool);
          await runLong(batch.slice(mid), pool);
          return;
        }
        const delta = reply.map || new Map();
        accept(delta, reply.model);
        const missing = batch.filter(it => !delta.has(it.id));
        if (!missing.length && reply.model !== active) won(batch, reply.model);
        if (missing.length) defer(missing);
      }
      function pump() {
        if (ordered.every(k => deadKeys.has(k))) {
          primaryLeft -= primary.length;
          primary.length = queued.length = 0;
          waiting.clear();
        }
        for (let wave = 0; wave < (secondOpen ? 2 : 1); wave++) {
          if ((secondOpen ? ordered : pools[wave]).every(k => deadKeys.has(k))) continue;
          while (running[wave] < limits[wave] && (queued.length || primary.length)) {
            const isPrimary = !queued.length;
            const job = isPrimary ? { batch: primary.shift() } : queued.shift();
            if (!isPrimary) console.log(`[AI long] missing launch: ${job.reason} | ${job.batch.length} lines`);
            if (!started[wave]) {
              started[wave] = true;
              console.log(`[AI${long ? ' long' : ''} wave ${wave + 1}/${second ? 2 : 1}] ${active} | up to ${Math.min(limits[wave], 1 + primary.length + queued.length)} workers | ${size} lines per base batch`);
            }
            running[wave]++;
            void (long ? runLong : runShort)(job.batch, pools[wave]).catch(e => {
              console.log(`[AI scheduler] batch failed | ${active} | ${e?.name || 'Error'}`);
            }).finally(() => {
              running[wave]--;
              if (isPrimary && !--primaryLeft) flush('primary-finished');
              pump();
            });
          }
        }
        if (running[0] || running[1] || primary.length || queued.length || waiting.size) return;
        clearTimeout(waveTimer);
        clearTimeout(idleTimer);
        resolve();
      }
      if (second) waveTimer = setTimeout(() => {
        secondOpen = true;
        wakeKeys();
        pump();
      }, long ? LONG_LAUNCH_DELAY_MS : LAUNCH_DELAY_MS);
      pump();
    });
  }
}

module.exports = { scheduleTranslation };
