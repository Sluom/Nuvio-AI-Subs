'use strict';

// Only a selected, rate-limited public ZIP may spend a download from the
// requesting configuration. No server key, account rotation or bulk rescue.
const { createHash } = require('node:crypto');
const API = 'https://api.subdl.com';
const DL = 'https://dl.subdl.com';
const pending = new Map(), pauses = new Map(), searches = new Map();
const archive = /^\/subtitle\/\d{1,10}-\d{1,10}\.zip$/;
const validId = /^[a-zA-Z0-9_-]{1,100}$/;

function sameArchive(row, path) {
  if (!row || typeof row.url !== 'string' || row.url.length > 1024) return false;
  try {
    const url = new URL(row.url, DL);
    return url.origin === DL && !url.username && !url.password && !url.hash && url.pathname === path &&
      [...url.searchParams.keys()].every(k => k === 'api_key' || k === 'download_token');
  } catch { return false; }
}

function pause(id, ms) {
  if (pauses.size >= 512) pauses.delete(pauses.keys().next().value);
  pauses.set(id, Date.now() + ms);
}
function retryMs(value) {
  const ms = /^\d{1,10}$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(86400000, Math.max(1000, ms)) : 30000;
}
function nextPage(data, page) {
  let next = false;
  for (const p of [data, data.data, data.pagination, data.meta?.pagination, data.data?.pagination]) {
    if (!p) continue;
    const current = p.currentPage ?? p.current_page ?? p.page;
    const last = p.totalPages ?? p.total_pages ?? p.last_page;
    const proposed = p.nextPage ?? p.next_page;
    if (current != null && Number(current) !== page) throw new Error('SubDL page mismatch');
    if (last != null && !/^\d{1,6}$/.test(last)) throw new Error('Invalid page count');
    if (proposed && Number(proposed) !== page + 1) throw new Error('Invalid page');
    if (proposed && last != null && Number(last) <= page) throw new Error('Inconsistent page');
    if (Number(last) > page || proposed) next = true;
    if (p.next_cursor || (!next && (p.has_more || p.has_next_page || p.next_page_url || p.links?.next))) {
      throw new Error('Unverified page');
    }
  }
  return next;
}

async function resolveId(path, imdb, season, episode, arabic, get, account) {
  const ids = new Set();
  const filters = episode ? [{ season, episode }, { season, full_season: '1' }] : [{}];
  let budget = 4;
  for (const filter of filters) {
    const params = new URLSearchParams({ imdb_id: imdb, unpack: '0', subs_per_page: '30', ...filter });
    if (arabic) params.set('languages', 'ar');
    for (let page = 1; ; page++) {
      if (--budget < 0) return;
      if (page > 1) params.set('page', String(page));
      const query = '/api/v2/subtitles/search?' + params;
      const lookup = account + query;
      if (!searches.has(lookup)) {
        searches.set(lookup, get(query, 512 * 1024)
          .then(b => JSON.parse(b.toString('utf8').replace(/^\uFEFF/, '')))
          .finally(() => searches.delete(lookup)));
      }
      const data = await searches.get(lookup);
      if (!data || data.status === false || data.success === false) return;
      for (const block of [data, data.data, data.result]) {
        if (!block || block.status === false || block.success === false) continue;
        const rows = Array.isArray(block.subtitles) ? [...block.subtitles] : [];
        for (const result of Array.isArray(block.results) ? block.results : []) {
          if (Array.isArray(result?.subtitles)) {
            if (result.imdb_id === imdb) rows.push(...result.subtitles);
          } else rows.push(result);
        }
        for (const row of rows) {
          if (!sameArchive(row, path)) continue;
          if ((row.imdb_id && row.imdb_id !== imdb) ||
              (Number(row.season) > 0 && season && Number(row.season) !== Number(season)) ||
              !(typeof row.n_id === 'string' || Number.isSafeInteger(row.n_id)) || !validId.test(row.n_id)) return;
          ids.add(String(row.n_id));
          if (ids.size > 1) return;
        }
      }
      if (!nextPage(data, page)) break;
    }
    if (ids.size === 1) return ids.values().next().value;
  }
}

const accountId = key => createHash('sha256').update(key).digest('hex');
function invalidZip(url, context) {
  const path = new URL(url).pathname;
  pause(accountId(context.subdlKey) + path, 30000);
  console.log('[SubDL account] failed archive=' + path.slice(10, -4) + ' reason=invalid_subtitle');
}

async function requestedZip(url, context, epInfo, transport, limit) {
  const key = context?.subdlKey;
  if (typeof context?.targetId !== 'string') return;
  const target = /^(tt\d{6,12})(?::(\d{1,5}):(\d{1,5}))?$/.exec(context?.targetId);
  if (!target || !['ready', 'original', 'translation'].includes(context.stage) ||
      typeof key !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(key) || key.includes(',')) return;
  const path = new URL(url).pathname;
  if (!archive.test(path) || url !== DL + path) return;
  const account = accountId(key);
  const job = account + path;
  if (pending.has(job)) return pending.get(job);
  if (pending.size >= 16 || pauses.get(job) > Date.now() || pauses.get(account) > Date.now()) return;
  const signal = AbortSignal.timeout(10000);
  const get = async (route, max) => {
    if (signal.aborted || pauses.get(account) > Date.now()) throw new Error('Paused');
    return transport(API + route, { Authorization: 'Bearer ' + key, Accept: '*/*' },
      4000, max, false, undefined, signal);
  };
  const task = (async () => {
    let reason = 'identity';
    try {
      const id = await resolveId(path, target[1], epInfo?.season ?? target[2], epInfo?.episode ?? target[3],
        context.stage !== 'translation', get, account);
      if (id) {
        reason = 'invalid_zip';
        const bytes = await get('/api/v2/subtitles/' + id + '/download?format=zip', limit);
        if (bytes.length >= 4 && bytes.length <= limit && bytes.readUInt32LE(0) === 0x04034b50) return bytes;
      }
    } catch (error) {
      const status = error.response?.status;
      if (status === 429) pause(account, retryMs(error.response.headers?.['retry-after']));
      if (status === 401 || status === 403) pause(account, 30000);
      reason = Number.isInteger(status) ? 'http_' + status : 'unavailable';
    }
    pause(job, 30000);
    console.log('[SubDL account] failed archive=' + path.slice(10, -4) + ' reason=' + reason);
  })().finally(() => pending.delete(job));
  pending.set(job, task);
  return task;
}

module.exports = { requestedZip, invalidZip };
