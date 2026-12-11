// Keep backup sources with the same episode, format and provider configuration.
function createAiSlots({ db, validate, limit, maxCandidates, searchMs, itemMs, raceMs }) {
    const cache = new Map();
    const locks = new Map();

    async function withState(key, work) {
        const previous = locks.get(key) || Promise.resolve();
        const task = previous.catch(() => {}).then(async () => {
            let state = cache.get(key);
            if (!state) {
                state = await db.loadList(key, 'ai-slots') || { pool: [], slots: [], rejected: [], repairs: [] };
            }
            cache.delete(key);
            cache.set(key, state);
            if (cache.size > 128) cache.delete(cache.keys().next().value);
            return work(state);
        });
        locks.set(key, task);
        try { return await task; }
        finally { if (locks.get(key) === task) locks.delete(key); }
    }

    const save = (key, state) => db.saveList(key, 'ai-slots', key, {
        pool: state.pool, slots: state.slots, rejected: state.rejected, repairs: state.repairs
    });

    function* eligible(candidates, unavailable, rejected) {
        const seen = new Set();
        for (const item of candidates) {
            if (!item || (rejected && item._bad)) continue;
            let url;
            try { url = new URL(item.url).href; } catch { continue; }
            if (seen.has(url) || unavailable.has(url) || rejected?.has(url)) continue;
            seen.add(url);
            yield { item, url };
        }
    }

    function availableCount(key, candidates, unavailable = new Set()) {
        if (!candidates.length) return Promise.resolve(0);
        return withState(key, state => {
            let count = 0;
            for (const _ of eligible(candidates, unavailable, new Set(state.rejected))) count++;
            return count;
        });
    }

    async function list(key, candidates, preferred = [], unavailable = new Set(), { ordered = false } = {}) {
        return withState(key, async state => {
            // Ordered search and its sufficiency check use the same filter.
            // Rejected candidates must not consume any part of the pool cap.
            const rejected = ordered ? new Set(state.rejected) : null;
            const pool = [];
            const seen = new Set();
            for (const { item, url } of eligible(candidates, unavailable, rejected)) {
                seen.add(url);
                pool.push({ url, lang: item.lang, _site: item._site, _source: item._source,
                    _osFileId: item._osFileId, _sig: item._sig, name: item.name || item.fileName || item.subtitleFileName || item.title || item.origName });
                if (pool.length >= maxCandidates + limit) break;
            }
            // Explicitly pinned hits may be past the normal backup-pool cap.
            for (const { item } of preferred) {
                if (unavailable.has(item.url) || seen.has(item.url) || rejected?.has(item.url) || (ordered && item._bad)) continue;
                pool.push({ url: item.url, lang: item.lang, _site: item._site, _source: item._source,
                    _osFileId: item._osFileId, _sig: item._sig, name: item.name });
                seen.add(item.url);
            }
            const before = JSON.stringify([state.pool, state.slots]);
            state.pool = pool;
            const selected = pool.slice(0, limit);
            const reserved = new Set();
            for (const [i, repair] of state.repairs.entries()) {
                if (!repair || (!seen.has(repair.original) && !seen.has(repair.url))) continue;
                const item = pool.find(s => s.url === repair.url);
                if (item && !state.rejected.includes(item.url)) {
                    selected[i] = item;
                    reserved.add(i);
                }
            }
            for (const { track, item } of preferred) {
                const i = track - 1;
                const hit = pool.find(s => s.url === item.url);
                if (i < 0 || i >= limit || !hit) continue;
                if (state.rejected.includes(hit.url)) continue;
                for (let j = 0; j < selected.length; j++) if (j !== i && selected[j]?.url === hit.url) {
                    selected[j] = null;
                    reserved.delete(j);
                }
                selected[i] = hit;
                reserved.add(i);
            }
            const used = new Set([...reserved].map(i => selected[i].url));
            for (let i = 0; i < selected.length; i++) {
                if (reserved.has(i)) continue;
                const item = selected[i];
                if (!item || used.has(item.url) || state.rejected.includes(item.url)) selected[i] = null;
                else used.add(item.url);
            }
            for (let i = 0; i < selected.length; i++) {
                if (selected[i]) continue;
                const next = pool.find(s => !used.has(s.url) && !state.rejected.includes(s.url));
                if (next) { selected[i] = next; used.add(next.url); }
            }
            state.slots = Array.from(selected, s => s?.url || null);
            if (before !== JSON.stringify([pool, state.slots])) await save(key, state);
            return selected;
        });
    }

    async function replace(key, slot, failedUrl, context) {
        return withState(key, async state => {
            if (state.slots[slot] !== failedUrl) return null;
            const banned = new Set(state.rejected);
            banned.add(failedUrl);
            const end = Date.now() + searchMs;
            const language = state.pool.find(s => s.url === failedUrl)?.lang;
            const candidates = state.pool.filter(s => !state.slots.includes(s.url) && !banned.has(s.url))
                .sort((a, b) => Number(b.lang === language) - Number(a.lang === language));
            for (const item of candidates.slice(0, maxCandidates)) {
                const ms = Math.min(itemMs, end - Date.now());
                if (ms <= 0) break;
                let text;
                try { text = await raceMs(validate(item, context), ms); }
                catch { continue; }
                if (typeof text !== 'string') continue;
                if (!text) { banned.add(item.url); continue; }
                state.repairs[slot] = { original: state.repairs[slot]?.original || failedUrl, url: item.url };
                state.slots[slot] = item.url;
                state.rejected = [...banned].slice(-100);
                await save(key, state);
                return { item, text };
            }
            state.slots[slot] = null;
            state.rejected = [...banned].slice(-100);
            await save(key, state);
            return null;
        });
    }
    function resolve(key, slot, url) {
        return withState(key, state => {
            const repair = state.repairs[slot];
            if (repair?.original !== url || state.slots[slot] !== repair.url) return null;
            return state.pool.find(item => item.url === repair.url);
        });
    }

  const describe = (key, url) => withState(key, state => state.pool.find(item => item.url === url) || null);
  async function findUsablePin(key, candidates, context, { unavailable, checked, deadline, retry }) {
    const rejected = await withState(key, state => new Set(state.rejected));
    const seen = new Set();
    for (const item of candidates) {
      let url;
      try { url = new URL(item.url).href; } catch { continue; }
      if (seen.has(url)) continue;
      seen.add(url);
      if (rejected.has(url) || item._bad) { unavailable.add(url); continue; }
      const ms = Math.min(itemMs, deadline - Date.now());
      if (ms <= 0) { unavailable.add(url); continue; }
      if (!checked.has(url)) checked.set(url, Promise.resolve()
        .then(() => raceMs(validate({ ...item, url }, { ...context, fresh: retry && unavailable.has(url) }), ms))
        .then(text => typeof text === 'string' && !!text, () => false));
      if (await checked.get(url)) {
        unavailable.delete(url);
        return { ...item, url };
      }
      unavailable.add(url);
    }
    return null;
  }

  return { list, availableCount, replace, resolve, describe, findUsablePin };
}

module.exports = { createAiSlots };
