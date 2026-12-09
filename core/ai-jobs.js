'use strict';
const crypto = require('node:crypto');
const kinds = { srt: 'SRT', ass: 'ASS' };
const labelOf = ext => kinds[ext];
const numberOf = (ext, n) => Number(n) - (ext === 'ass' ? 6 : 0);
// Presentation only. Existing AI pin slots or older messages can already use 1–4.
const displayTrackNumber = (ext, track, ai) => ai && /^ass$/i.test(ext) && /^(?:[789]|10)$/.test(String(track))
  ? numberOf('ass', track) : track;
const validId = id => /^(?:tt\d+(?::\d+:\d+)?|kitsu:\d+:\d+)$/.test(String(id));
function keyOf(ext, id, url, lang) {
  return [labelOf(ext), id, url].join('_') + (/^(he|hi)$/.test(lang) ? '_' + lang + 'v2' : '');
}
function fromPath(raw) {
  try {
    const path = new URL(raw, 'http://localhost');
    const ext = /\/stream-ai\.(srt|ass)$/.exec(path.pathname)?.[1];
    const id = path.searchParams.get('id');
    const url = new URL(path.searchParams.get('url') || '').href;
    const track = Number(path.searchParams.get('track'));
    const lang = path.searchParams.get('src') || '';
    const n = numberOf(ext, track);
    if (!ext || !validId(id) || !/^https?:/.test(url) || !Number.isInteger(n) || n < 1 || n > 4) return null;
    return { ext, id, track, n, url, lang, key: keyOf(ext, id, url, lang) };
  } catch { return null; }
}
const digest = (...values) => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24);
const releaseName = value => String(value || '').trim().toLowerCase()
  .replace(/\bs\d{1,3}[ ._-]*e\d{1,4}(?:v\d+)?\b|\b\d{1,3}x\d{1,4}(?:v\d+)?\b|\bep(?:isode)?[ ._-]*\d{1,4}(?:v\d+)?\b/gi, ' ')
  .replace(/\.(?:srt|ass|ssa|zip)$/i, '').replace(/[._\s-]+/g, ' ').trim();
function chooseTrack(items, wanted, pinned = x => x.pinned, num = x => x.track) {
  const eligible = (items || []).filter(it => Number.isInteger(Number(num(it))) && Number(num(it)) > 0);
  return eligible.find(pinned) || eligible.slice().sort((a, b) =>
    Math.abs(Number(num(a)) - wanted) - Math.abs(Number(num(b)) - wanted) || Number(num(a)) - Number(num(b)))[0] || null;
}
async function discover(db, ids) {
  const [rows, lists] = await Promise.all([db.aiJobsByEpisode(ids), db.savedListsForEpisodes(ids)]);
  if (!rows || !lists) return null;
  const target = new Set(ids);
  const items = new Map();
  for (const list of lists) {
    for (const track of list.value?.subs || []) {
      const d = fromPath(track.path);
      if (d && target.has(d.id)) items.set(d.key, { ...d, site: track.source, name: track.rel, pinLang: track.player?.sourceLang });
    }
    const slot = /^ai-slots:(.+):(srt|ass):[0-9a-f]{24}$/.exec(String(list.ep || ''));
    if (!slot || !target.has(slot[1])) continue;
    const [, id, ext] = slot;
    const value = list.value || {};
    const aliases = value.repairs || [];
    for (let i = 0; i < 4; i++) {
      for (const old of [value.slots?.[i], aliases[i]?.original, aliases[i]?.url]) {
        if (!old || typeof old !== 'string') continue;
        const saved = value.pool?.find(it => it.url === old);
        const tag = String(saved?.lang || '');
        const langs = !saved ? ['', 'he', 'hi'] : [/^he(b|$|[-_])/i.test(tag) ? 'he' : /^hi(n|$|[-_])/i.test(tag) ? 'hi' : ''];
        for (const lang of langs) {
          const track = i + (ext === 'ass' ? 7 : 1);
          const key = keyOf(ext, id, old, lang);
          if (!items.has(key)) items.set(key, { id, ext, track, n: i + 1, url: old, lang, key, site: saved?._site || saved?._source || '', name: saved?.name || '' });
        }
      }
    }
  }
  for (const d of rows) {
    if (d?.key && target.has(d.id) && labelOf(d.ext) && d.key === keyOf(d.ext, d.id, d.url, d.lang)) items.set(d.key, d);
  }
  return [...items.values()];
}
function createJobGate() {
  const active = new Map();
  let revision = 0;
  const clearing = new Set();
  const blocked = id => clearing.has(id);
  function begin(d) {
    if (blocked(d.id) || active.has(d.key)) return false;
    active.set(d.key, d);
    return true;
  }
  function alias(d, key) {
    if (active.has(key) && active.get(key) !== d) return false;
    active.set(key, d);
    return true;
  }
  function end(d) { for (const [key, job] of active) if (job === d) active.delete(key); }
  async function clear(ids, operation) {
    if (ids.some(id => blocked(id)) || [...active.values()].some(d => ids.includes(d.id))) return { busy: true };
    revision++;
    for (const id of ids) clearing.add(id);
    try { return await operation(); }
    finally { for (const id of ids) clearing.delete(id); }
  }
  return { begin, alias, end, clear, blocked, active, version: () => revision };
}
module.exports = { labelOf, numberOf, displayTrackNumber, validId, keyOf, fromPath, digest, releaseName, chooseTrack, discover, createJobGate };
