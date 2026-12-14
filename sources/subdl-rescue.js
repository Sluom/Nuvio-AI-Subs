'use strict';

// The regular V1 search and download paths never call V2. Remember only
// provider metadata, in memory, so old stored links need no schema change.
const { AsyncLocalStorage } = require('node:async_hooks');
const fetchLogs = new AsyncLocalStorage();

function flushFetch(scope) {
  if (!scope.closed || scope.pending || scope.flushed) return;
  scope.flushed = true;
  let recovered = 0;
  for (const reason of scope.archives.values()) {
    if (reason) console.log('[SubDL V2 rescue] failed reason=' + reason);
    else recovered++;
  }
  if (recovered) console.log('[SubDL V2 rescue] success recovered=' + recovered);
  scope.archives.clear();
}

// Observe only; never wait on late downloads just to print a summary.
function withFetchLog(run) {
  const parent = fetchLogs.getStore();
  if (parent && !parent.flushed) return run();
  const scope = { archives: new Map(), pending: 0, closed: false, flushed: false };
  return fetchLogs.run(scope, () => {
    const close = () => { scope.closed = true; flushFetch(scope); };
    try {
      const task = run();
      void task.then(close, close);
      return task;
    } catch (error) {
      close();
      throw error;
    }
  });
}

function trackFetch(run) {
  return withFetchLog(() => {
    const scope = fetchLogs.getStore();
    scope.pending++;
    const settle = () => { scope.pending--; flushFetch(scope); };
    try {
      const task = run();
      void task.then(settle, settle);
      return task;
    } catch (error) {
      settle();
      throw error;
    }
  });
}

function recordRescue(url, reason) {
  const scope = fetchLogs.getStore();
  if (!scope || scope.flushed) {
    console.log('[SubDL V2 rescue] ' + (reason ? 'failed reason=' + reason : 'success recovered=1'));
    return;
  }
  const archive = archiveUrl(url) || url;
  // A confirmed recovery supersedes any failed repeat of the same archive.
  if (scope.archives.get(archive) !== null) scope.archives.set(archive, reason);
}

const API = 'https://api.subdl.com';
const DOWNLOAD = 'https://dl.subdl.com';
const MAX_HINTS = 4096;
const MAX_ACTIVE = 32;
const MAX_LOOKUP_PAGES = 4;
const hints = new Map(), active = new Map(), lookups = new Map();
const idOf = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id :
  Number.isSafeInteger(id) && id > 0 ? String(id) : '';
const languageOf = value => typeof value === 'string' && /^[a-z]{2}$/i.test(value) ? value.toLowerCase() : '';
const targetOf = value => typeof value === 'string' && /^(tt\d{6,12})(?::(\d{1,4}):(\d{1,4}))?$/.exec(value);
const imdbOf = id => typeof id === 'string' && /^tt\d{6,12}$/.test(id) ? id : '';
const integer = v => (typeof v === 'number' || (typeof v === 'string' && /^\d{1,10}$/.test(v))) &&
  Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null;
const utcReset = now => (Math.floor(now / 86400000) + 1) * 86400000;

function archiveUrl(value, providerMetadata = false) {
  if (typeof value !== 'string' || value.length > 512) return '';
  try {
    const u = new URL(value, DOWNLOAD);
    if (u.origin !== DOWNLOAD || u.username || u.password || u.hash ||
        !/^\/subtitle\/[A-Za-z0-9_-]{1,220}\.zip$/.test(u.pathname)) return '';
    // Only provider metadata may contain these authentication decorations.
    // Never match another path, a format selector, or forward the decoration.
    if (u.search && (!providerMetadata || [...u.searchParams.keys()].some(k=>k!=='api_key' && k!=='download_token'))) return '';
    return DOWNLOAD+u.pathname;
  } catch { return ''; }
}

function remember(value, { nId, imdbId, season, episode, language, pack } = {}) {
  const url = archiveUrl(value), id = idOf(nId), imdb = imdbOf(imdbId);
  if (!url || (!id && !imdb)) return;
  const previous = hints.get(url);
  const conflict = Boolean(previous?.conflict || (id && previous?.id && id !== previous.id));
  hints.delete(url);
  hints.set(url, {
    id: id || previous?.id || '', conflict,
    imdb: imdb || previous?.imdb || '', season: integer(season) ?? previous?.season ?? null,
    episode: integer(episode) ?? previous?.episode ?? null,
    language: languageOf(language) || previous?.language,
    pack: pack === true || previous?.pack === true
  });
  if (hints.size > MAX_HINTS) hints.delete(hints.keys().next().value);
}

// The stream already knows which title a stored link belongs to, even after
// a restart. This is only a search hint, never evidence of the subtitle ID.
function rememberTarget(value, targetId, language) {
  const url = archiveUrl(value), target = targetOf(targetId);
  if (!url || !target) return;
  const previous = hints.get(url);
  if (previous?.imdb) return; // Save provider-origin episode/pack context.
  remember(url, { imdbId:target[1], season:target[2], episode:target[3], language });
}

function json(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 512 * 1024) throw new Error('invalid V2 JSON');
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
}

let quota = null, reading = null, cooldown = 0;
const remaining = now => quota?.reset > now ? quota.remaining : null;
function quotaSnapshot(data, now) {
  const row = data?.usage?.downloads;
  const left = integer(row?.remaining);
  if (left === null) return null; // No reliable allowance; do not spend a download.
  const resetValue = row.reset_at ?? row.resets_at ?? row.reset;
  const numeric = integer(resetValue);
  const time = numeric !== null ? (numeric < 1e11 ? numeric * 1000 : numeric) :
    typeof resetValue === 'string' && resetValue.length <= 40 ? Date.parse(resetValue) : NaN;
  return { remaining: left, reset: time > now && time <= now + 26 * 3600000 ? time : utcReset(now) };
}
async function allowance(get) {
  const now = Date.now();
  if (quota?.reset > now) return quota;
  if (!reading) {
    reading = (async () => {
      quota = quotaSnapshot(json(await get('/api/v2/me', 128 * 1024)), Date.now());
      return quota;
    })().finally(() => { reading = null; });
  }
  return reading;
}

function subtitleRows(data, imdb) {
  const rows = [];
  let shape = false;
  if (data?.status===false || data?.success===false) return { rows, shape };
  for (const block of [data, data?.data, data?.result]) {
    if (!block || typeof block!=='object' || block.status===false || block.success===false) continue;
    if (Array.isArray(block.subtitles)) { shape = true; rows.push(...block.subtitles); }
    if (!Array.isArray(block.results)) continue;
    for (const entry of block.results) {
      if (Array.isArray(entry?.subtitles)) {
        if (entry.imdb_id === imdb) { shape = true; rows.push(...entry.subtitles); }
      } else if (archiveUrl(entry?.url,true)) { shape = true; rows.push(entry); }
    }
  }
  return { rows, shape };
}
function nextFromLink(href,page,params) {
  if (typeof href!=='string' || href.length>1024) return -1;
  try {
    const u=new URL(href,API+'/api/v2/subtitles/search');
    if (u.origin!==API || u.pathname!=='/api/v2/subtitles/search' || u.username || u.password || u.hash) return -1;
    for (const [k,v] of u.searchParams) if (k!=='page' && params.get(k)!==v) return -1;
    return u.searchParams.getAll('page').length===1 && integer(u.searchParams.get('page'))===page+1 ? page+1 : -1;
  } catch { return -1; }
}
function nextPage(data, page, params) {
  const sources=[data?.pagination,data?.meta?.pagination,data?.data?.pagination,data?.data,data];
  let next = 0, more = false;
  for (const p of sources) {
    if (!p || typeof p!=='object') continue;
    const current=integer(p.currentPage ?? p.current_page ?? p.page);
    const total=integer(p.totalPages ?? p.total_pages ?? p.last_page);
    if (current > 0 && current!==page) return -1; // ignored page or inconsistent response
    const proposed=integer(p.nextPage ?? p.next_page);
    if (proposed > 0) {
      if (proposed!==page+1 || total!==null && proposed>total) return -1;
      next=proposed;
    }
    if (total > page) next=page+1;
    const link=p.next_page_url ?? p.links?.next;
    if (link) {
      const fromLink=nextFromLink(link,page,params);
      if (fromLink<0 || total!==null && fromLink>total) return -1;
      next=fromLink;
    }
    if (p.has_more===true || p.has_next_page===true || p.next_cursor) more=true;
  }
  return more && !next ? -1 : next;
}

async function lookupPage(params,get) {
  const query = params.toString();
  let task=lookups.get(query);
  if (!task) {
    task=get('/api/v2/subtitles/search?'+query,512*1024).then(json).finally(()=>lookups.delete(query));
    lookups.set(query,task);
  }
  return task;
}

async function resolveId(url, context, get) {
  const saved = hints.get(url);
  if (saved?.conflict) return { detail:'conflicting_v1_ids' };
  if (saved?.id) return { id:saved.id }; // Same exact URL and explicit n_id in the same V1 result.
  const target = targetOf(context?.targetId);
  const imdb = saved?.imdb || target?.[1];
  if (!imdb) return { detail:'missing_imdb' };
  const season = saved?.season ?? integer(target?.[2]), episode = saved?.episode ?? integer(target?.[3]);
  // Live V2 accepts subs_per_page (not limit) and reports currentPage/totalPages.
  const params = new URLSearchParams({ imdb_id:imdb, unpack:'0', subs_per_page:'30' });
  if (season > 0) params.set('season',String(season));
  if (episode > 0 && !saved?.pack) params.set('episode',String(episode));
  if (saved?.pack) params.set('full_season','1');
  const lang = saved?.language || languageOf(context?.language);
  let requests=0;
  const allIds = new Set();
  // The language hint can be wrong for old links. If the scoped results
  // cannot prove identity, repeat against the same title without language.
  for (const language of lang ? [lang,''] : ['']) {
    if (language) params.set('languages',language);
    else params.delete('languages');
    const ids = new Set();
    let incomplete = false, page = 1;
    do {
      if (++requests > MAX_LOOKUP_PAGES) return { detail:'page_budget' };
      if (page===1) params.delete('page');
      else params.set('page',String(page));
      const data = await lookupPage(params,get);
      const list = subtitleRows(data,imdb);
      if (!list.shape) return { detail:'unexpected_search_shape' };
      for (const row of list.rows) {
        if (archiveUrl(row?.url,true)!==url || (row.imdb_id && row.imdb_id!==imdb)) continue;
        const id=idOf(row.n_id);
        if (!id) incomplete=true;
        else { ids.add(id); allIds.add(id); }
      }
      if (allIds.size>1) return { detail:'conflicting_v2_ids' };
      page=nextPage(data,page,params);
      if (page<0) return { detail:'unverified_pagination' };
    } while (page);
    if (ids.size===1 && !incomplete) return { id:ids.values().next().value };
    if (!language) return { detail:incomplete ? 'missing_n_id' : 'exact_url_not_found' };
  }
  return { detail:'exact_url_not_found' };
}

function quotaError(error) {
  try {
    const data = json(error?.response?.data);
    const code = data?.error?.code ?? data?.code ?? data?.error;
    return code === 'download_quota_exceeded' || code === 'quota_exceeded';
  } catch { return false; }
}

async function attempt(url, key, context, transport, validate, maxBytes) {
  const now = Date.now();
  if (remaining(now) === 0) { return { reason: 'daily_quota' }; }
  if (cooldown > now) { return { reason: 'v2_cooldown' }; }
  const signal = AbortSignal.timeout(10000);
  const get = (path, limit) => transport(API + path, { Authorization: 'Bearer ' + key }, 4000, limit, false, signal);
  let stage = 'resolve';
  try {
    const { id } = await resolveId(url, context, get);
    if (!id) { return { reason: 'identity_unverified' }; }
    stage = 'allowance';
    const state = await allowance(get);
    if (!state) { cooldown = Date.now() + 30000; return { reason: 'quota_unverified' }; }
    if (state.reset <= Date.now() || signal.aborted) { return { reason: 'allowance_stale' }; }
    // Reserve synchronously, across different subtitles too. Never refund
    // a failed request blindly; the provider may already have counted it.
    if (state.remaining <= 0) { return { reason: 'daily_quota' }; }
    state.remaining--;
    stage = 'download';
    const bytes = await get('/api/v2/subtitles/' + encodeURIComponent(id) + '/download?format=zip', maxBytes);
    stage = 'validate';
    if (!validate(bytes)) { return { reason: 'invalid_archive' }; }
    return { bytes };
  } catch (error) {
    const status = error?.response?.status;
    if (stage === 'download' && (status === 429 || status === 403) && quotaError(error)) {
      quota = { remaining: 0, reset: quota?.reset > Date.now() ? quota.reset : utcReset(Date.now()) };
      return { reason: 'daily_quota' };
    }
    if (status === 429) {
      const retry = error.response.headers?.['retry-after'];
      const delay = integer(retry);
      const when = delay === null && typeof retry === 'string' && retry.length <= 40 ? Date.parse(retry) :
        Date.now() + (delay ?? 30) * 1000;
      cooldown = Math.max(Date.now() + 1000, Number.isFinite(when) ? Math.min(when, utcReset(Date.now())) : Date.now() + 30000);
    } else if (stage === 'allowance') cooldown = Date.now() + 30000;
    return { reason: stage + (Number.isInteger(status) && status >= 400 && status <= 599 ? '_http_' + status : '_unavailable') };
  }
}

async function rescue(value, key, context, transport, validate, maxBytes) {
  const url = archiveUrl(value);
  if (!url) { recordRescue(value, 'identity_unverified'); return null; }
  let task = active.get(url);
  if (!task) {
    if (active.size >= MAX_ACTIVE) { recordRescue(url, 'active_limit'); return null; }
    task = attempt(url, key, context, transport, validate, maxBytes).finally(() => { active.delete(url); });
    active.set(url, task);
  }
  const { bytes, reason } = await task;
  const recovered = bytes?.length <= maxBytes;
  recordRescue(url, recovered ? null : reason || 'archive_too_large');
  return recovered ? bytes : null;
}

module.exports = { remember, rememberTarget, rescue, withFetchLog, trackFetch, recordRescue };
