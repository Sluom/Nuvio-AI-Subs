'use strict';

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

module.exports = { createKeyPool };
