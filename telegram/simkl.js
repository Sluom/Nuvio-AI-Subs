'use strict';
const axios = require('axios');
const db = require('../core/db');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const validImdb = id => /^tt\d{5,10}$/.test(id || '');
const types = ['shows', 'anime', 'movies'];

function explicitHD(release) {
  const quality = [release.quality, release.resolution, release.note].filter(Boolean).join(' ');
  return /\b(?:hd|full[ -]?hd|uhd|4k|720p|1080[pi]|2160p|blu[ -]?ray)\b/i.test(quality)
    && !/\b(?:trailer|teaser|cam|upscale|hdcam|dvd rip|no hd)\b/i.test(quality);
}

function createSimkl({ chat, send, clientId = process.env.SIMKL_CLIENT_ID }) {
  clientId = clientId?.trim();
  let timer, working = false, wakeAt = 0;
  const api = axios.create({ baseURL: 'https://api.simkl.com', timeout: 10000, maxRedirects: 0,
    params: { client_id: clientId, 'app-name': 'Nuvio-AI-Subs', 'app-version': '1.0' },
    headers: { 'User-Agent': 'Nuvio-AI-Subs/1.0', 'simkl-api-key': clientId || '', Accept: 'application/json' } });
  const message = (text, rows) => send('sendMessage', { chat_id: chat, text,
    ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}) });
  const linkButton = [[{ text: '🔗 ربط حساب Simkl', callback_data: 'sk:link' }]];

  async function command(link = false) {
    if (!clientId) return message('سجّل تطبيقك في Simkl، وأضف Client ID باسم SIMKL_CLIENT_ID في إعدادات Render ثم افتح /simkl.',
      [[{ text: 'إعدادات المطوّر في Simkl', url: 'https://simkl.com/settings/developer/' }]]);
    try {
      const acquired = await db.withSimklState(chat, async (s, save) => {
        if (s.token) {
          if (!s.cursor) return message('✅ حساب Simkl مربوط، بانتظار المزامنة الأولى.');
          const items = Object.values(s.items);
          const films = items.filter(i => i.type === 'movies').length;
          return message('✅ حساب Simkl مربوط\n📺 مسلسلات وأنمي تحت المتابعة: ' + (items.length - films) +
            '\n🎬 أفلام أخطط لمشاهدتها: ' + films + '\nتنبيهات الحلقات بموعد Simkl، والأفلام عند تأكيد HD.');
        }
        if (!link) return message('اربط Simkl لمتابعة الحلقات وأفلام «أخطط للمشاهدة».', linkButton);
        if (!s.pin?.device || s.pin.until <= Date.now()) {
          const { data } = await api.post('/oauth2/device', { client_id: clientId, scope: 'media:read' });
          if (!data?.device_code || !data.user_code || !(data.expires_in > 0)) throw new Error('invalid pin');
          const interval = Math.max(5, Number(data.interval) || 5) * 1000;
          s.pin = { device: data.device_code, code: data.user_code, until: Date.now() + data.expires_in * 1000, interval, next: Date.now() + interval };
          await save();
        }
        wakeAt = 0;
        await message('افتح Simkl بحسابك وأدخل رمز الربط: ' + s.pin.code,
          [[{ text: 'افتح Simkl', url: 'https://simkl.com/pin/' }]]);
      });
      if (!acquired) await message('المزامنة جارية، جرّب /simkl بعد لحظات.');
    } catch (e) {
      if (e.response?.status) return message('تعذّر طلب رمز الربط من Simkl (HTTP ' + e.response.status + ').');
      await message('تعذّر فتح ربط Simkl. تحقق من اتصال Simkl وقاعدة البيانات ثم جرّب /simkl.');
    }
  }

  function storeTokens(s, data) {
    s.token = data.access_token;
    if (data.refresh_token) s.refreshToken = data.refresh_token;
    s.expiresAt = Date.now() + (Number(data.expires_in) || 604800) * 1000;
  }

  async function renew(s, save) {
    const { data } = await api.post('/oauth2/token', {
      client_id: clientId, grant_type: 'refresh_token', refresh_token: s.refreshToken
    });
    if (!data?.access_token) throw new Error('invalid token response');
    storeTokens(s, data);
    await save();
  }

  async function pollPin(s, save, now) {
    if (!s.pin.device || now >= s.pin.until) {
      delete s.pin;
      await save();
      return message('انتهى رمز Simkl. تگدر تطلب رمز جديد.', linkButton);
    }
    if (now < s.pin.next) return;
    const { data } = await api.post('/oauth2/token', {
      client_id: clientId, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: s.pin.device
    }, { validateStatus: status => status === 200 || status === 400 });
    if (data.access_token) {
      storeTokens(s, data);
      s.since = now;
      s.items = {};
      delete s.pin;
      await save();
      await message('✅ تم ربط Simkl. بدأت مزامنة قائمتك من هسه.');
    } else {
      if (data.error !== 'authorization_pending' && data.error !== 'slow_down') {
        delete s.pin;
        await save();
        return message('تعذّر إكمال التفويض. تگدر تطلب رمز جديد.', linkButton);
      }
      if (data.error === 'slow_down') s.pin.interval += 5000;
      s.pin.next = Date.now() + s.pin.interval;
      await save();
    }
  }

  async function sync(s, now) {
    const headers = { Authorization: 'Bearer ' + s.token };
    const { data: activities } = await api.get('/sync/activities', { headers });
    if (!Number.isFinite(Date.parse(activities?.all))) throw new Error('invalid activities');
    if (activities.all !== s.cursor) {
      const { data } = await api.get('/sync/all-items/', { headers, params: s.cursor ? { date_from: s.cursor } : {} });
      if (data != null && (typeof data !== 'object' || Array.isArray(data))) throw new Error('invalid library');
      for (const type of types) {
        const removed = activities[type === 'shows' ? 'tv_shows' : type]?.removed_from_list;
        if (s.cursor && Date.parse(removed) > Date.parse(s.cursor)) {
          const { data: ids } = await api.get('/sync/all-items/' + type + '/', { headers, params: { extended: 'simkl_ids_only' } });
          if (ids != null && !Array.isArray(ids[type])) throw new Error('invalid list ids');
          const remaining = new Set((ids?.[type] || []).map(row => String((row.movie || row.show)?.ids?.simkl)));
          for (const [k,v] of Object.entries(s.items)) if (v.type === type && !remaining.has(String(v.id))) delete s.items[k];
        }
        for (const row of data?.[type] || []) {
          const media = row.movie || row.show;
          const id = Number(media?.ids?.simkl);
          if (!Number.isSafeInteger(id) || id <= 0) continue;
          const k = type + id;
          if (row.status !== (type === 'movies' ? 'plantowatch' : 'watching')) { delete s.items[k]; continue; }
          const item = s.items[k] ||= { id, type, since: Math.max(s.since, Date.parse(row.added_to_watchlist_at) || 0), check: 0, events: [], sent: [] };
          item.title = media.title;
          item.imdb = media.ids.imdb || item.imdb;
          item.last = row.last_watched || '';
        }
      }
      s.cursor = activities.all;
    }
    s.nextSync = now + 15 * MIN;
  }

  let releasesIndex, releasesChecked = 0;
  async function releasedMovies(now) {
    if (!releasesChecked || now >= releasesChecked + 15 * MIN) {
      const { data } = await axios.get('https://data.simkl.in/discover/dvd/releases_500.json', {
        headers: { 'User-Agent': 'Nuvio-AI-Subs/1.0' }, timeout: 10000, maxRedirects: 0
      });
      const rows = Array.isArray(data) ? data : data?.movies;
      if (!Array.isArray(rows)) throw new Error('invalid Simkl releases');
      releasesIndex = new Map();
      for (const row of rows) {
        const film = row.movie || row;
        const id = Number(film.ids?.simkl ?? film.ids?.simkl_id);
        if (id > 0) releasesIndex.set(id, film);
      }
      releasesChecked = now;
    }
    return releasesIndex;
  }
  async function refreshMovie(item, movie, now) {
    const editions = (movie.release_dates || []).flatMap(group => group.results || [])
      .filter(r => [4, 5].includes(Number(r.type)) && explicitHD(r) && !r.estimated && !r.is_estimated &&
        !/expected|estimated|predicted|tentative|trailer|pre.order/i.test(String(r.note || '')));
    let confirmed = editions.some(r => (r.available === true || r.status === 'available') &&
      !(Date.parse(r.release_date) > now));
    if (!confirmed) {
      const released = (await releasedMovies(now)).get(item.id);
      if (released && !released.estimated) {
        confirmed = explicitHD(released) && !released.is_estimated;
      }
    }
    if (confirmed && item.hadHD === false) item.events = [{ key: 'hd', at: now }];
    if (!confirmed) item.events = [];
    item.hadHD = confirmed;
    item.check = now + 15 * MIN;
  }

  async function refresh(item, now) {
    const params = { client_id: clientId };
    if (item.type === 'movies') {
      const { data } = await api.get('/movies/' + item.id, { params: { ...params, extended: 'full' } });
      if (!data?.ids || Number(data.ids.simkl) !== item.id) throw new Error('invalid movie');
      item.imdb ||= data.ids.imdb;
      await refreshMovie(item, data, now);
      return;
    }
    const anime = item.type === 'anime';
    const path = anime ? '/anime' : '/tv';
    if (!validImdb(item.imdb)) {
      const { data } = await api.get(path + '/' + item.id, { params: { ...params, extended: 'full' } });
      item.imdb = data?.ids?.imdb || '';
    }
    if (anime) params.extended = 'full_anime_seasons';
    const { data } = await api.get(path + '/episodes/' + item.id, { params });
    if (!Array.isArray(data)) throw new Error('invalid episodes');
    item.events = [];
    for (const ep of data) {
      const at = Date.parse(ep.date);
      if (ep.type !== 'episode' || !Number.isFinite(at) || at < item.since || at > now + 35 * DAY) continue;
      const season = Number(ep.tvdb?.season ?? ep.season ?? (anime ? 1 : 0));
      const episode = Number(ep.tvdb?.episode ?? ep.episode);
      if (!Number.isInteger(season) || !Number.isInteger(episode) || season < 1 || episode < 1) continue;
      item.events.push({ key: season + ':' + episode, season, episode, absolute: ep.episode, at });
    }
    item.check = now + 6 * HOUR;
  }

  async function lookup(id, type) {
    if (!clientId || !/^\d+$/.test(id) || !['movies', 'tv', 'anime'].includes(type)) return null;
    const { data } = await api.get('/' + type + '/' + id, { params: { client_id: clientId, extended: 'full' } });
    return validImdb(data?.ids?.imdb) ? data.ids.imdb : null;
  }

  function seen(item, event) {
    const m = /^(?:S(\d+))?E(\d+)$/i.exec(item.last);
    if (!m || !event.episode) return false;
    return m[1] ? +m[1] > event.season || (+m[1] === event.season && +m[2] >= event.episode)
      : +m[2] >= event.absolute;
  }

  async function tick() {
    if (working || !clientId || Date.now() < wakeAt) return;
    working = true;
    try {
      await db.withSimklState(chat, async (s, save) => {
        const now = Date.now();
        if (s.pin) return pollPin(s, save, now);
        if (!s.token) { wakeAt = now + MIN; return; }
        if (!(s.nextSync > now)) {
          try {
            if (s.refreshToken && s.expiresAt <= now + MIN) await renew(s, save);
            try { await sync(s, now); }
            catch (e) {
              if (e.response?.status !== 401 || !s.refreshToken) throw e;
              await renew(s, save);
              await sync(s, now);
            }
          }
          catch (e) {
            if (e.response?.status === 401 || e.response?.data?.error === 'invalid_grant') {
              for (const k of Object.keys(s)) delete s[k];
              await save();
              return message('انتهى تفويض Simkl، اربط حسابك مجدداً.', linkButton);
            }
            throw e;
          }
          await save();
        }
        const items = Object.values(s.items);
        for (const item of items) {
          const due = e => e.at <= now && !item.sent.includes(e.key) && !seen(item, e);
          if (item.type !== 'movies' && item.events.some(due) && item.check <= now) {
            try { await refresh(item, now); }
            catch { item.events = []; item.check = now + 10 * MIN; }
            await save();
          }
          for (const event of item.events) {
            if (event.at > now || item.sent.includes(event.key) || seen(item, event)) continue;
            const target = item.imdb + (event.episode ? ':' + event.key : '');
            const section = { shows: 'tv', anime: 'anime', movies: 'movies' }[item.type];
            const callback = validImdb(item.imdb) ? 'sk:get:' + target :
              'sk:lookup:' + section + ':' + item.id + (event.episode ? ':' + event.key : '');
            const rows = [[{ text: '📥 اجلب الترجمات', callback_data: callback }]];
            rows.push([{ text: 'عرض في Simkl', url: 'https://simkl.com/' + section + '/' + item.id }]);
            const what = event.episode ? '📺 حان موعد الموسم ' + event.season + ' الحلقة ' + event.episode + ' حسب Simkl' : '🎬 توفّر الفيلم بدقة HD';
            await message(item.title + '\n' + what, rows);
            item.sent.push(event.key);
            await save();
            return;
          }
        }
        const next = items.filter(i => !(i.type === 'movies' && i.sent.includes('hd')) && i.check <= now).sort((a,b) => a.check - b.check)[0];
        if (next) {
          try { await refresh(next, now); }
          catch (e) {
            next.check = now + 10 * MIN;
            if (e.response?.status === 429) wakeAt = now + Math.max(60, Number(e.response.headers?.['retry-after']) || 60) * 1000;
          }
          await save();
        } else {
          let nextAt = s.nextSync;
          for (const item of items) {
            if (item.type === 'movies' && item.sent.includes('hd')) continue;
            nextAt = Math.min(nextAt, item.check);
            for (const event of item.events) {
              if (!item.sent.includes(event.key) && !seen(item, event)) nextAt = Math.min(nextAt, event.at);
            }
          }
          wakeAt = Math.min(now + MIN, nextAt);
        }
      });
    } catch { wakeAt = Date.now() + MIN; }
    finally { working = false; }
  }
  return { command, lookup, tick, start() {
    if (clientId && !timer) { void tick(); timer = setInterval(tick, 5000); timer.unref(); }
  }, stop() { clearInterval(timer); timer = null; } };
}

module.exports = { createSimkl };
