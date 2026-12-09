'use strict';

function createPinRetry({ waits, cooldown, budget, sleep, now = Date.now }) {
  const active = new Map(), recent = new Map();
  return function find(key, pins, fetch, matches, { start = now(), priority = false } = {}) {
    if (!pins.length) return Promise.resolve([]);
    if (active.has(key)) return active.get(key);
    if (recent.has(key) && now() - recent.get(key) < cooldown) return Promise.resolve([]);
    const result = (async () => {
      let remaining = pins.slice();
      const found = [];
      for (const ms of waits) {
        if (!priority && now() - start + ms > budget) break;
        await sleep(ms);
        // Like ARA, priority requests get both attempts even after the normal time budget.
        let sources;
        try { sources = await fetch(remaining, priority ? budget : Math.max(0, budget - (now() - start))); }
        catch { continue; }
        remaining = remaining.filter(pin => {
          const item = sources.find(entry => matches(pin, entry));
          if (!item) return true;
          if (!found.some(old => old.url === item.url && old.ext === item.ext)) found.push(item);
          return false;
        });
        if (!remaining.length) break;
      }
      if (remaining.length) {
        recent.set(key, now());
        if (recent.size > 300) recent.delete(recent.keys().next().value);
      }
      return found;
    })().finally(() => active.delete(key));
    active.set(key, result);
    return result;
  };
}

module.exports = { createPinRetry };
