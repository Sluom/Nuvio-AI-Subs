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

    async function list(key, candidates) {
        const pool = [];
        const seen = new Set();
        for (const item of candidates) {
            let url;
            try { url = new URL(item.url).href; } catch { continue; }
            if (seen.has(url)) continue;
            seen.add(url);
            pool.push({ url, lang: item.lang, _site: item._site, _source: item._source,
                _osFileId: item._osFileId, _sig: item._sig });
            if (pool.length >= maxCandidates + limit) break;
        }
        return withState(key, async state => {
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

    return { list, replace, resolve };
}

module.exports = { createAiSlots };
