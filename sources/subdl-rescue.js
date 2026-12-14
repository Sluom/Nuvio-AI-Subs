'use strict';

// The regular V1 search and download paths never call V2. Remember only
// provider metadata, in memory, so old stored links need no schema change.
const API = 'https://api.subdl.com';
const DOWNLOAD = 'https://dl.subdl.com';
const MAX_HINTS = 4096;
const MAX_ACTIVE = 32;
const hints = new Map(), active = new Map();
const idOf = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : '';
const imdbOf = id => typeof id === 'string' && /^tt\d{6,12}$/.test(id) ? id : '';
const integer = v => (typeof v === 'number' || (typeof v === 'string' && /^\d{1,10}$/.test(v))) &&
  Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null;
const utcReset = now => (Math.floor(now / 86400000) + 1) * 86400000;

function archiveUrl(value) {
  if (typeof value !== 'string' || value.length > 512) return '';
  try {
    const u = new URL(value, DOWNLOAD);
    return u.origin === DOWNLOAD && !u.username && !u.password && !u.hash && !u.search &&
      /^\/subtitle\/[A-Za-z0-9_-]{1,220}\.zip$/.test(u.pathname) ? u.href : '';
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
    language: typeof language === 'string' && /^[a-z]{2}$/i.test(language) ? language.toLowerCase() : previous?.language,
    pack: pack === true || previous?.pack === true
  });
  if (hints.size > MAX_HINTS) hints.delete(hints.keys().next().value);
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

async function resolveId(url, context, get) {
  const saved = hints.get(url);
  if (saved?.conflict) return '';
  if (saved?.id) return saved.id; // Same immutable URL and explicit n_id in one V1 result.
  const m = typeof context?.targetId === 'string' && /^(tt\d{6,12})(?::(\d{1,4}):(\d{1,4}))?$/.exec(context.targetId);
  const imdb = saved?.imdb || m?.[1];
  if (!imdb) return '';
  const season = saved?.season ?? integer(m?.[2]), episode = saved?.episode ?? integer(m?.[3]);
  const params = new URLSearchParams({ imdb_id: imdb, unpack: '0' });
  if (season > 0) params.set('season', String(season));
  if (episode > 0 && !saved?.pack) params.set('episode', String(episode));
  if (saved?.pack) params.set('full_season', '1');
  if (saved?.language) params.set('languages', saved.language);
  // Identity lookup is part of this failed download only; it never supplies
  // candidates to the app or substitutes a similar release.
  const data = json(await get('/api/v2/subtitles/search?' + params, 512 * 1024));
  if (!Array.isArray(data?.subtitles)) return '';
  const matches = data.subtitles.filter(row => archiveUrl(row?.url) === url);
  if (!matches.length || matches.some(row => !idOf(row.n_id))) return '';
  const ids = new Set(matches.map(row => row.n_id));
  return ids.size === 1 ? ids.values().next().value : '';
}

function quotaError(error) {
  try {
    const data = json(error?.response?.data);
    const code = data?.error?.code ?? data?.code ?? data?.error;
    return code === 'download_quota_exceeded' || code === 'quota_exceeded';
  } catch { return false; }
}

async function attempt(url, key, context, transport, validate, maxBytes) {
  const log = (result, reason) => {
    const left = remaining(Date.now());
    console.log('[SubDL V2 rescue] ' + result + ' reason=' + reason + (left === null ? '' : ' remaining_estimate=' + left));
  };
  const now = Date.now();
  if (remaining(now) === 0) { log('skipped', 'daily_quota'); return null; }
  if (cooldown > now) { log('skipped', 'v2_cooldown'); return null; }
  const signal = AbortSignal.timeout(10000);
  const get = (path, limit) => transport(API + path, { Authorization: 'Bearer ' + key }, 4000, limit, false, signal);
  let stage = 'resolve';
  try {
    const id = await resolveId(url, context, get);
    if (!id) { log('skipped', 'identity_unverified'); return null; }
    stage = 'allowance';
    const state = await allowance(get);
    if (!state) { cooldown = Date.now() + 30000; log('skipped', 'quota_unverified'); return null; }
    if (state.reset <= Date.now() || signal.aborted) { log('skipped', 'allowance_stale'); return null; }
    // Reserve synchronously, across different subtitles too. Never refund
    // a failed request blindly; the provider may already have counted it.
    if (state.remaining <= 0) { log('skipped', 'daily_quota'); return null; }
    state.remaining--;
    stage = 'download';
    const bytes = await get('/api/v2/subtitles/' + encodeURIComponent(id) + '/download?format=zip', maxBytes);
    stage = 'validate';
    if (!validate(bytes)) { log('failed', 'invalid_archive'); return null; }
    log('success', 'validated_zip');
    return bytes;
  } catch (error) {
    const status = error?.response?.status;
    if (stage === 'download' && (status === 429 || status === 403) && quotaError(error)) {
      quota = { remaining: 0, reset: quota?.reset > Date.now() ? quota.reset : utcReset(Date.now()) };
      log('failed', 'daily_quota'); return null;
    }
    if (status === 429) {
      const retry = error.response.headers?.['retry-after'];
      const delay = integer(retry);
      const when = delay === null && typeof retry === 'string' && retry.length <= 40 ? Date.parse(retry) :
        Date.now() + (delay ?? 30) * 1000;
      cooldown = Math.max(Date.now() + 1000, Number.isFinite(when) ? Math.min(when, utcReset(Date.now())) : Date.now() + 30000);
    } else if (stage === 'allowance') cooldown = Date.now() + 30000;
    log('failed', stage + (Number.isInteger(status) && status >= 400 && status <= 599 ? '_http_' + status : '_unavailable'));
    return null;
  }
}

async function rescue(value, key, context, transport, validate, maxBytes) {
  const url = archiveUrl(value);
  if (!url) return null;
  let task = active.get(url);
  if (!task) {
    if (active.size >= MAX_ACTIVE) return null;
    task = attempt(url, key, context, transport, validate, maxBytes).finally(() => { active.delete(url); });
    active.set(url, task);
  }
  const bytes = await task;
  return bytes?.length <= maxBytes ? bytes : null;
}

module.exports = { remember, rescue };
