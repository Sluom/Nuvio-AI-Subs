'use strict';

const { randomUUID } = require('node:crypto');
const db = require('./core').database;

const labels = ['ARA-SRT', 'ARA-ASS'];
const validId = id => /^(?:tt\d+(?::\d+:\d+)?|kitsu:\d+:\d+)$/.test(id);
const matchJob = (id, key) => labels.some(label => key.startsWith(label + '_' + id + '_'));
const lineTarget = (id, key) => key.startsWith('ARB2_') && key.includes('|') && key.slice(5, key.indexOf('|')).endsWith('_' + id);
const mapKeys = (id, url, rev) => ({
  line: 'ARB2_' + rev + '_' + id + '|' + url,
  names: 'ARB2_names_' + id + '|' + url
});

// ARA only. Count queued jobs, running jobs and their outstanding writes.
const active = new Map(), clearing = new Set();
const epochs = new Map();
const blocked = id => clearing.has(id);
function begin(id) {
  if (blocked(id)) return false;
  active.set(id, (active.get(id) || 0) + 1);
  return true;
}
function end(id) {
  const left = (active.get(id) || 1) - 1;
  if (left) active.set(id, left);
  else active.delete(id);
}

function savedUrls(rows, id) {
  const urls = [];
  for (const row of rows) {
    for (const sub of Array.isArray(row.value?.subs) ? row.value.subs : []) {
      try {
        const u = new URL(sub.path, 'https://local.invalid');
        if (/\/stream-ara\.(?:srt|ass)$/.test(u.pathname) && u.searchParams.get('id') === id) {
          const url = u.searchParams.get('url');
          if (url) urls.push(url);
        }
      } catch {}
    }
  }
  return urls;
}

async function clear(ids, { rev, tag, jobsInMemory, dropMemory, normalizeUrl }) {
  ids = [...new Set(ids.map(String))];
  const result = { ids, corrected: 0, lines: 0, names: 0, memory: 0, failed: 0 };
  if (!ids.length || ids.some(id => !validId(id))) return { ...result, failed: 1 };
  if (ids.some(id => blocked(id) || active.has(id))) return { ...result, busy: true };
  for (const id of ids) {
    clearing.add(id);
    epochs.set(id, (epochs.get(id) || 0) + 1);
  }
  try {
    // The old documents have opaque IDs. This durable boundary prevents an
    // unidentifiable old source from being reused after a process restart.
    if (!await db.markAraCleared(ids, randomUUID())) return { ...result, failed: 1 };
    const foundLists = (await Promise.resolve().then(() => db.savedListsForEpisodes(ids)).catch(() => null)) || [];
    const keys = { jobs: new Set(), lines: new Set(), names: new Set() };
    for (const id of ids) {
      const pins = await Promise.resolve().then(() => db.loadDoc('job', 'corr_pins_' + id + tag)).catch(() => null);
      const data = dropMemory(id);
      result.memory += data.lines.length;
      const urls = new Set(savedUrls(foundLists, id));
      for (const line of data.lines) {
        keys.lines.add(line);
        urls.add(line.slice(line.indexOf('|') + 1));
      }
      for (const job of jobsInMemory(id)) keys.jobs.add(job);
      for (const kind of ['srt', 'ass']) {
        for (const source of Array.isArray(pins?.[kind]) ? pins[kind] : []) if (source?.url) urls.add(source.url);
        for (let n = 1; n <= 4; ++n)
          keys.jobs.add('ARA-' + kind.toUpperCase() + '_' + id + '_track' + n + '_' + rev + tag);
      }
      for (const raw of [...urls]) {
        try { urls.add(normalizeUrl(raw)); } catch {}
      }
      for (const url of urls) {
        const keysForUrl = mapKeys(id, url, rev);
        keys.lines.add(keysForUrl.line);
        keys.names.add(keysForUrl.names);
        for (const label of labels) for (const src of ['', '_hev2', '_hiv2'])
          keys.jobs.add(label + '_' + id + '_' + url + src + '_' + rev + tag);
      }
    }
    const counts = await db.deleteAraCorrections(ids, keys);
    for (const [kind, n] of Object.entries(counts)) {
      if (Number.isSafeInteger(n) && n >= 0) result[kind] = n;
      else result.failed++;
    }
    return result;
  } catch (e) {
    console.log('[ARA clear] failed: ' + (e?.code || e?.name || 'unknown'));
    return { ...result, failed: result.failed + 1 };
  } finally {
    ids.forEach(id => clearing.delete(id));
  }
}

module.exports = { clear, blocked, begin, end, version: id => epochs.get(id) || 0, validId, matchJob, lineTarget, mapKeys };
