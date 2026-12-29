const pinContinuity = require('./sources/pin-continuity');
const { pinPack } = pinContinuity;
const { TSUBDL, TSUBDL_LABEL, sourceId, slotCacheKey, sourceTrackName, renameTopTrack } = require('./core/source-identity');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { handleTranslationSrtDetailed, handleTranslationAssDetailed, shared: { subtitleUrl, fetchAndExtractSub, extractCuesUniversal, hasSubtitleText, dropLineCaches } } = require('./ai/ai');
const { resetGuardProgress } = require('./ai/ai-name-guard').progress;
const { getSubDL, getTSubDL } = require('./sources/subdl');
const extended = require('./sources/subdl-extended');
const { getSubSource } = require('./sources/subsource');
const { filterOsv3 } = require('./sources/osv3-filter');
const { getHebHindiSubs, getHebHindiPinSources } = require('./sources/hebHindi');
const { getArabicSubsForCorrection, getRawArabicSubContent, verifyArabicSub } = require('./sources/araFetch');
const { setOsComCreds } = require('./sources/oscom');
const { setWyzieKey } = require('./sources/wyzie');
const { renderStoredAra, handleCorrectionSrt, handleCorrectionAss, CORRECTOR_REV, TRACKS_TAG, correctorRoundPlan, isMistralModel, geminiModelFor, MISTRAL_MODEL, mistralAvailable, CORRECTOR_MODEL_CHOICES, selectCorrectorModel } = require('./ai/corrector');
const {
    cancelNextEpisodePrefetch,
    alternateEpisodeListId,
    scheduleNextEpisodePrefetch,
    activatePendingNextEpTimer
} = require('./core/core').prefetch;
const db = require('./core/core').database;
const srcpins = require('./core/core').sourcePins;
const aiPins = require('./core/core').aiSourcePins;
const aiJobs = require('./core/core-support').aiJobs;
const { supported: aiModelSupported, selectAiModel } = require('./ai/translation-engine').race;
const { geminiRescueOrder } = require('./ai/translation-engine');
const aiGate = aiJobs.createJobGate();
const araClear = require('./core/core-support').araClear;
const aiLive = new Map();
const notify = require('./telegram/tgnotify').notify;
const crypto = require('crypto');
const { applySubtitleFixes } = require('./ai/subtitle-fixes');
const tgbot = require('./telegram/tgbot');
const { getEpisodeRating, warm: warmEpisodeRating } = require('./meta/metadata').episodeRating;
const { resolveCeeId } = require('./meta/metadata').ceeMap;

function urlKey(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  try { return new URL(s).pathname.toLowerCase(); } catch (e) { return s.split('?')[0].toLowerCase(); }
}

function nameOf(item) {
  const raw = item && (item.name || item.fileName || item.title || item.origName);
  return String(raw || '').trim().slice(0, 200);
}

function makePinEntry(item) {
  return {
    url: item.url,
    _source: sourceId(item._source || item._site || 'subdl'),
    _site: sourceId(item._site || item._source || 'subdl'),
    name: nameOf(item),
    playerSourceId: readyIdOf(item),
    uploader: sourceUploader(item) || undefined,
    ...(pinContinuity.ownerOf(item) ? { _pinOwnerKey: pinContinuity.ownerOf(item) } : {}),
    ...(item._pinRetry ? { _pinRetry: true } : {}),
    ...(item._packPin ? { _packPin: item._packPin } : {})
  };
}

const app = express();
app.use(cors());
app.use(express.json());

const SHORT_RE = /^x[A-Za-z0-9_-]{22}$/;
const shortCache = new Map();
function shortCachePut(id, raw) {
    if (shortCache.size >= 500 && !shortCache.has(id)) shortCache.delete(shortCache.keys().next().value);
    shortCache.set(id, raw);
}
app.use(async (req, res, next) => {
    try {
        const qi = req.url.indexOf('?');
        const pathPart = qi === -1 ? req.url : req.url.slice(0, qi);
        const query = qi === -1 ? '' : req.url.slice(qi);
        const seg = pathPart.split('/')[1] || '';
        if (!SHORT_RE.test(seg)) return next();
        let raw = shortCache.get(seg);
        if (!raw) {
            const r = await db.loadLink(seg);
            if (!r.ok) return res.status(503).json({ error: 'قاعدة البيانات غير متاحة حالياً، حاول بعد شوي.' });
            if (!r.value) return res.status(404).json({ error: 'رابط الإعداد غير موجود.' });
            raw = r.value;
            shortCachePut(seg, raw);
        }
        req.shortId = seg;
        let stored;
        try { stored = JSON.parse(raw); } catch {}
        if (stored && (Object.hasOwn(stored, 'subdlExtendedKey') || Object.hasOwn(stored, 'subdlExtendedEnabled'))) {
            const { subdlExtendedKey, subdlExtendedEnabled, subdlExtendedMaxTracks, ...legacy } = stored;
            const cfg = parseConfig(raw, undefined, true);
            req.extendedKeyPresent = Boolean(cfg.subdlExtendedKey);
            if (cfg.subdlExtendedEnabled) {
                req.extendedOptions = { subdlExtendedKey: cfg.subdlExtendedKey, subdlExtendedEnabled: true,
                    subdlExtendedMaxTracks: cfg.subdlExtendedMaxTracks };
                req.extendedShortId = seg;
            }
            raw = JSON.stringify(legacy);
        }
        req.url = '/' + encodeURIComponent(raw) + pathPart.slice(seg.length + 1) + query;
        next();
    } catch (e) {
        next(e);
    }
});

const shortRate = new Map();
function shortRateOk(ip) {
    const now = Date.now();
    const arr = (shortRate.get(ip) || []).filter(t => now - t < 3600000);
    if (arr.length >= 30) { shortRate.set(ip, arr); return false; }
    arr.push(now);
    shortRate.set(ip, arr);
    if (shortRate.size > 2000) shortRate.clear();
    return true;
}
const extendedMaxTracks = value => Number.isInteger(value) && value >= 1 && value <= 4 ? value : 1;
const extendedKey = value => typeof value === 'string' && value.trim().length < 500 && !/[\s,]/.test(value.trim()) ? value.trim() : '';
const SHORT_STR_FIELDS = ['model', 'translationModel', 'tmdbKey', 'subdlKey', 'subsourceKey', 'oscomKey', 'oscomUser', 'oscomPass', 'wyzieKey'];
app.post('/api/short-config', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
    if (!shortRateOk(ip)) return res.status(429).json({ error: 'طلبات كثيرة، حاول بعد شوي.' });
    const body = req.body || {};
    const c = body.config;
    if (!c || typeof c !== 'object' || !Array.isArray(c.keys) || !c.keys.length || !c.keys.every(k => typeof k === 'string' && k.length < 300) || c.keys.length > 200) {
        return res.status(400).json({ error: 'إعداد غير صالح.' });
    }
    const clean = { keys: [...new Set(c.keys.map(k => k.trim()).filter(k => k && !/^(gsk_|mstrl_)/i.test(k)))] };
    if (!clean.keys.length) return res.status(400).json({ error: 'Gemini API key required.' });
    for (const f of SHORT_STR_FIELDS) if (typeof c[f] === 'string' && c[f] && c[f].length < 500) clean[f] = c[f];
    let id = '', previous = {};
    if (typeof body.id === 'string' && SHORT_RE.test(body.id)) {
        const ex = await db.loadLink(body.id);
        if (ex.ok && ex.value) {
            id = body.id;
            try { previous = JSON.parse(ex.value) || {}; } catch {}
        }
    }
    const extensionFields = ['subdlExtendedKey', 'subdlExtendedEnabled', 'subdlExtendedMaxTracks'];
    if (extensionFields.some(f => Object.hasOwn(c, f) || Object.hasOwn(previous, f))) {
        const replacement = extendedKey(c.subdlExtendedKey);
        if (c.subdlExtendedKey != null && c.subdlExtendedKey !== '' && !replacement) {
            return res.status(400).json({ error: 'أدخل مفتاحًا واحدًا صالحًا لـ SubDL Extended.' });
        }
        const key = replacement || extendedKey(previous.subdlExtendedKey);
        const enabled = (Object.hasOwn(c, 'subdlExtendedEnabled') ? c : previous).subdlExtendedEnabled === true;
        if (key && String(clean.subdlKey || '').split(',').some(k => k.trim() === key)) {
            return res.status(400).json({ error: 'مفتاح SubDL Extended يجب أن يختلف عن مفتاح SubDL الأساسي.' });
        }
        if (enabled && !key) return res.status(400).json({ error: 'يتطلب تفعيل SubDL Extended مفتاحًا منفصلًا.' });
        if (key) clean.subdlExtendedKey = key;
        clean.subdlExtendedEnabled = enabled;
        clean.subdlExtendedMaxTracks = extendedMaxTracks((Object.hasOwn(c, 'subdlExtendedMaxTracks') ? c : previous).subdlExtendedMaxTracks);
    }
    const json = JSON.stringify(clean);
    if (json.length > 60000) return res.status(400).json({ error: 'الإعداد كبير جداً.' });
    if (!id) id = 'x' + crypto.randomBytes(16).toString('base64url');
    const ok = await db.saveLink(id, json);
    if (!ok) return res.status(503).json({ error: 'تعذر الحفظ بقاعدة البيانات.' });
    shortCachePut(id, json);
    const selected = selectCorrectorModel(clean.model, settings.get('corrector_model'), '');
    const mistralFallback = isMistralModel(selected) && !mistralAvailable(clean.keys);
    res.json({ id, mistralFallback });
});

const PORT = process.env.PORT || 7000;
const DEFAULT_MODEL = 'gemini-3.1-flash-lite';
const DAY_MS = 24 * 60 * 60 * 1000;

const translationCache = {};
tgbot.registerCompletionLive?.(key => {
    const data = translationCache[key];
    return data?.status === 'done' && data.complete === true;
});
const pinnedCorrectorMemCache = new Map();
tgbot.onDrop(k => { const c = translationCache[k]; if (c && c.status !== 'pending') delete translationCache[k]; pinnedCorrectorMemCache.delete(k); });

tgbot.registerAraClear(ids => araClear.clear(ids, {
    rev: CORRECTOR_REV, tag: TRACKS_TAG, normalizeUrl: url => subtitleUrl(url).href,
    jobsInMemory(id) {
        const keys = Object.keys(translationCache).filter(key => araClear.matchJob(id, key));
        for (const key of keys) delete translationCache[key];
        return keys;
    },
    dropMemory: id => ({ lines: dropLineCaches(key => araClear.lineTarget(id, key)) })
}));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class RequestQueue {
    constructor(concurrency = 2) {
        this.queue = [];
        this.activeCount = 0;
        this.concurrency = concurrency;
    }
    add(task) {
        return new Promise((resolve, reject) => {
            this.queue.push(async () => {
                try { resolve(await task()); } catch (e) { reject(e); }
            });
            this.processNext();
        });
    }
    processNext() {
        while (this.activeCount < this.concurrency && this.queue.length > 0) {
            const task = this.queue.shift();
            this.activeCount++;
            Promise.resolve()
                .then(() => task())
                .catch(e => console.error('[Queue Error]', e.message))
                .finally(() => {
                    this.activeCount--;
                    this.processNext();
                });
        }
    }
}

const globalTranslationQueue = new RequestQueue(1);
const MAX_BACKGROUND_ROUNDS = 3;
const ROUND_PAUSE_MS = 45000;
const CORRECTOR_ROUND_PAUSE_MS = 10000;


const ALT_SEARCH_MS = 15000;
const ALT_BATCH_SIZE = 3;
const ALT_MAX_CANDIDATES = 15;
const ALT_ITEM_TIMEOUT_MS = 5000;
const FAILED_KEEP_MS = 5 * 60 * 1000;
const ALT_TIMEOUT = Symbol('alt-timeout');
const HEAL_KINDS = { 'ARA-SRT': 'srt', 'ARA-ASS': 'ass' };

function raceMs(promise, ms) {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(ALT_TIMEOUT), Math.max(0, ms)); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function aiSlotKey(id, ext, config) {
    const hash = crypto.createHash('sha256').update(JSON.stringify([config.subdlKey || '', config.subsourceKey || '', config.oscomKey || '', config.wyzieKey || ''])).digest('hex').slice(0, 24);
    return 'ai-slots:' + id + ':' + ext + ':' + hash;
}

const aiSlots = require('./core/core-support').aiSlots.createAiSlots({
    db, limit: 4, maxCandidates: ALT_MAX_CANDIDATES, searchMs: ALT_SEARCH_MS, itemMs: ALT_ITEM_TIMEOUT_MS, raceMs,
    async validate(item, { subsourceKey, targetId, label, fresh, subdlKey, packLang, strictPinSeason }) {
        const ep = parseEpInfoFromTargetId(targetId);
        const text = await fetchAndExtractSub(item.url, subsourceKey, packLang ? { ...ep, pinPack: true, strictPinSeason } : ep, srcOf(item), fresh, subdlKey);
        if ((label === 'ASS') !== /^Dialogue:/im.test(text)) return '';
        const cues = extractCuesUniversal(text);
        return hasSubtitleText(cues) && (!packLang || pinPack.textLanguage(cues, packLang)) ? text : '';
    }
});

function canHealTrack(targetId, trackNum) {
    const slot = parseInt(trackNum, 10);
    return slot >= 1 && slot <= 4 && /^tt\d+$/.test(String(targetId || '').split(':')[0]);
}

async function loadPinsDoc(targetId) {
    const pinKey = 'corr_pins_' + targetId + TRACKS_TAG;
    let doc = pinnedCorrectorMemCache.get(pinKey);
    if (!doc) {
        try { doc = await db.loadDoc('job', pinKey); } catch { doc = null; }
        if (doc && (Array.isArray(doc.srt) || Array.isArray(doc.ass))) pinnedCorrectorMemCache.set(pinKey, doc);
    }
    return { pinKey, doc: doc || null };
}

async function araRequestedSource(targetId, kind, url) {
    const { doc } = await raceMs(loadPinsDoc(targetId), ALT_ITEM_TIMEOUT_MS);
    const matches = (Array.isArray(doc?.[kind]) ? doc[kind] : []).filter(item => {
        try { return subtitleUrl(item.url).href === url; } catch { return false; }
    });
    const entry = matches.length === 1 ? matches[0] : null;
    return { identity: araSourceIdentity(url, entry), continuation: !!entry?._packPin?.startsWith('season:') };
}

async function repinFailedSlot(targetId, kind, slot, item) {
    const { pinKey, doc } = await loadPinsDoc(targetId);
    const next = {
        srt: Array.isArray(doc && doc.srt) ? doc.srt.slice() : [],
        ass: Array.isArray(doc && doc.ass) ? doc.ass.slice() : []
    };
    if (next[kind].length < slot) return false;
    next[kind][slot - 1] = makePinEntry(item);
    pinnedCorrectorMemCache.set(pinKey, next);
    try { await db.saveDoc('job', pinKey, next); } catch { }
    return true;
}

async function findAlternativeSource({ kind, targetId, trackNum, failedUrl, extraKeys }) {
    const slot = parseInt(trackNum, 10);
    const parts = String(targetId || '').split(':');
    const startedAt = Date.now();
    const left = () => ALT_SEARCH_MS - (Date.now() - startedAt);
    const isSeries = parts.length >= 3;
    const epInfo = parseEpInfoFromTargetId(targetId);
    const subsourceKey = (extraKeys && extraKeys.subsourceKey) || '';
    const subdlKey = (extraKeys && extraKeys.subdlKey) || '';

    const pool = await raceMs(
        getArabicSubsForCorrection({
            imdbId: parts[0],
            season: isSeries ? parts[1] : null,
            episode: isSeries ? parts[2] : null,
            type: isSeries ? 'series' : 'movie',
            subdlKey,
            subsourceKey,
            isPrefetch: false
        }).catch(() => null),
        left()
    );
    if (!pool || pool === ALT_TIMEOUT) { return { item: null, tried: 0, ms: Date.now() - startedAt, reason: 'pool' }; }

    const { doc } = await loadPinsDoc(targetId);
    const pinned = (doc && Array.isArray(doc[kind])) ? doc[kind] : [];
    const skip = new Set([urlKey(failedUrl)]);
    pinned.forEach((p, i) => { if (i !== slot - 1 && p && p.url) skip.add(urlKey(p.url)); });
    const siteOfItem = it => sourceId(String((it && (it._site || it._source)) || '').toLowerCase());
    const failedPin = pinned[slot - 1];
    const failedSite = failedPin ? siteOfItem(failedPin) : '';

    const raw = kind === 'ass' ? (pool.ass || []) : [...(pool.correctorSrt || []), ...(pool.srt || [])];
    const seen = new Set();
    const cands = [];
    for (const it of raw) {
        if (!it || !it.url || it._bad) continue;
        const k = urlKey(it.url);
        if (skip.has(k) || seen.has(k)) continue;
        seen.add(k);
        cands.push(it);
    }
    const rank = it => (it._badSpelling ? 8 : 0) + ((it.hearingImpaired || it._isSdh) ? 4 : 0) + (it._verified ? 0 : 2) + ((failedSite && siteOfItem(it) === failedSite) ? 1 : 0);
    cands.sort((a, b) => rank(a) - rank(b));
    const list = cands.slice(0, ALT_MAX_CANDIDATES);

    let tried = 0;
    for (let i = 0; i < list.length && left() > 300; i += ALT_BATCH_SIZE) {
        const batch = list.slice(i, i + ALT_BATCH_SIZE);
        tried += batch.length;
        const results = await Promise.all(batch.map(async it => {
            try {
                const ms = Math.min(ALT_ITEM_TIMEOUT_MS, left());
                if (ms < 300) { return null; }
                const copy = { ...it };
                const v = await verifyArabicSub(copy, subsourceKey, epInfo, ms, subdlKey);
                if (!v || v.format !== kind) { return null; }
                const text = await raceMs(getRawArabicSubContent(it.url, subsourceKey, epInfo, subdlKey), Math.max(300, left()));
                if (text === ALT_TIMEOUT || !text || !String(text).trim()) { return null; }
                return { item: it, text: String(text) };
            } catch (e) {
                return null;
            }
        }));
        const hit = results.find(Boolean);
        if (hit) {
            const ms = Date.now() - startedAt;
            return { ...hit, tried, ms };
        }
    }
    const ms = Date.now() - startedAt;
    return { item: null, tried, ms, reason: 'none' };
}

async function healFailedTrack({ label, kind, targetId, trackNum, failedUrl, extraKeys, cacheKey }) {
    if (!canHealTrack(targetId, trackNum)) return null;
    const slot = parseInt(trackNum, 10);
    const tag = '[إصلاح تراك] ' + label + ' Track ' + trackNum;
    translationCache[cacheKey] = { ...translationCache[cacheKey], status: 'pending', phase: 'alt' };
    console.log(tag + ': الأصلي فشل ⟵ أبحث عن بديل (' + Math.round(ALT_SEARCH_MS / 1000) + ' ث)');
    let found = null;
    try {
        found = await findAlternativeSource({ kind, targetId, trackNum, failedUrl, extraKeys });
    } catch (e) {
        console.log(tag + ': خطأ أثناء البحث عن بديل: ' + e.message);
    }
    translationCache[cacheKey] = { ...translationCache[cacheKey], status: 'pending', phase: undefined };
    const secs = found ? (found.ms / 1000).toFixed(1) : '?';
    if (!found || !found.item) {
        console.log(tag + ': ما لقيت بديل (' + secs + ' ث، جرّبت ' + (found ? found.tried : 0) + (found && found.reason === 'pool' ? ' | القائمة تأخرت' : '') + ')');
        return null;
    }
    const pinned = await repinFailedSlot(targetId, kind, slot, found.item).catch(() => false);
    const rawKey = (kind === 'ass' ? 'ass_' : '') + targetId + '_track' + slot + TRACKS_TAG;
    const source = araSourceIdentity(found.item.url, found.item);
    try { await db.saveDoc('rawsrt', rawKey, { text: found.text, source }); } catch { }
    console.log(tag + ': لقيت بديل ✅ (' + secs + ' ث، جرّبت ' + found.tried + ') ⟵ ' + getSourceLabel(found.item._site || found.item._source) + ' | ' + nameOf(found.item) + (pinned ? ' | ثبّتُه' : ' | ما قدرت أثبّته'));
    return { url: found.item.url, text: found.text, source };
}

async function clearAiJobs(ids, onlyKey = null) {
    return aiGate.clear(ids, async () => {
        const found = await aiJobs.discover(db, ids);
        if (!found) return { deleted: 0, failed: 1 };
        const keys = new Set(found.map(d => d.key));
        for (const d of aiLive.values()) if (ids.includes(d.id)) keys.add(d.key);
        if (onlyKey) {
            keys.clear();
            keys.add(aiLive.get(onlyKey)?.key || found.find(d => d.requestedKey === onlyKey)?.key || onlyKey);
        }
        let deleted = 0, failed = 0;
        for (const key of keys) {
            const n = await db.deleteDoc('job', key);
            if (n < 0) { failed++; continue; }
            deleted += n;
            await resetGuardProgress(db, key);
            const cached = translationCache[key];
            for (const [alias, d] of aiLive) {
                if (d.key !== key && alias !== key && (!cached || translationCache[alias] !== cached)) continue;
                delete translationCache[alias];
                aiLive.delete(alias);
            }
            delete translationCache[key];
        }
        return { deleted, failed };
    });
}
tgbot.registerAiClear(clearAiJobs);

const aiPinLang = item => playerLabel(item, 'ai', 'srt', 1).sourceLang || 'eng';
const aiSourceSite = item => sourceId(item._site || item._source ||
    (/opensubtitles|stremio/i.test(String(item.url || '')) ? 'os_mirror' : ''));
const pinReceipt = (pins, pin, item) => pinPack.matchesRescue(pin, item, pins) ||
    pinContinuity.matchesReceipt(pin, item, pins);
const matchesPackPin = (pins, pin, item) => pins.matches(pin, item) || pinReceipt(pins, pin, item);
const aiPinItem = item => ({ ...item, _site: aiSourceSite(item), lang: aiPinLang(item), name: String(nameOf(item) || item.subtitleFileName || '').slice(0, 200) });
function findUsableAiPin(pin, pool, id, config, checks) {
    return aiSlots.findUsablePin(aiSlotKey(id, pin.kind, config),
        pool.map(aiPinItem).filter(item => pinContinuity.originalMatch(aiPins, pin, item, parseEpInfoFromTargetId(id))),
        { subsourceKey: config.subsourceKey, subdlKey: config.subdlKey, targetId: id, label: pin.kind.toUpperCase() }, checks);
}
const retryAiPin = require('./core/core-support').aiPinRetry.createPinRetry({
    waits: [10000, 20000], cooldown: 30 * 60000, budget: 60000, sleep, recoverFirstWait: pinPack.WAIT_MS
});
function aiTrackMeta(item) {
    const d = item ? aiPinItem(item) : {};
    return { site: d._site || d._source || '', name: d.name || '', pinLang: d.lang || '', ...(d._packPin?.startsWith('season:') ? { _packPin: d._packPin } : {}) };
}

function startTranslationJob({ cacheKey, handler, targetUrl, userKeys, userModel, userTmdbKey, extraKeys, trackNum, label, targetId, kitsuId, isPrefetch = false, batchEpisode = null }) {
    const requestedKey = cacheKey;
    const aiTask = extraKeys?.aiTask;
    if (aiTask && !aiGate.begin(aiTask)) return;
    const isAra = !!HEAL_KINDS[label] && araClear.validId(targetId);
    if (isAra && !araClear.begin(targetId)) return;
    const araWrites = isAra ? new Set() : null;
    const araState = isAra && extraKeys.araGeneration ? { araGeneration: extraKeys.araGeneration } : {};
    let aiDoc = aiTask && { ...aiTask, requestedKey };
    if (aiDoc) {
        aiLive.set(requestedKey, aiDoc);
        while (aiLive.size > 1000) aiLive.delete(aiLive.keys().next().value);
    }
    translationCache[cacheKey] = { status: 'pending', ...araState };
    const dropIfNotDone = () => {
        const cur = translationCache[cacheKey];
        if (!cur || cur.status !== 'done') delete translationCache[cacheKey];
    };
    const healKind = HEAL_KINDS[label] || null;
    const failNow = result => {
        const cur = translationCache[cacheKey];
        if (cur && cur.status === 'done') return;
        if ((healKind || extraKeys?.aiSlotKey) && !isPrefetch && result && result.content) {
            translationCache[cacheKey] = { status: 'failed', content: result.content, time: Date.now(), ...araState };
        } else {
            delete translationCache[cacheKey];
        }
    };
    const queued = globalTranslationQueue.add(async () => {
        const t0 = Date.now();
        let curUrl = targetUrl;
        const isAiLabel = label === 'SRT' || label === 'ASS';
        let curExtra = { ...(extraKeys || {}), ...(isAiLabel ? { aiKeyWork: {} } : {}), ...(araWrites ? { araWrites } : {}), ...(label === 'ARA-SRT' ? { readingWork: {} } : {}), ...(healKind ? { correctionKeyWork: { selectedModel: userModel } } : {}) };
        let lastR = null;
        const roundPlan = healKind ? correctorRoundPlan(userKeys, userModel) : Array.from({ length: MAX_BACKGROUND_ROUNDS }, (_, i) => ({ model: geminiModelFor(userModel), phase: 'primary', round: i + 1 }));
        let activeModel = roundPlan[0].model;
        if (healKind && isMistralModel(userModel) && !isMistralModel(activeModel)) {
            notify.modelEvent({ kind: 'mistral-unavailable', label, trackNum, targetId, model: userModel, other: activeModel });
        }
        let lastCompletedModel = null;
        let roundsRun = 0;
        const attemptedModels = new Set();
        const phaseAttempts = new Set();
        let healTried = false;
        let healed = false;
        const spellAcc = new Map();
        const aiFailInfo = r => (r && r.translatable > 0 && r.missing >= r.translatable) ? { all: true } : null;
        const note = (kind, r, extra) => {
            if (!healKind && !isAiLabel) return;
            try {
                notify.trackEvent({
                    kind, label, trackNum, targetId, url: curUrl, isPrefetch, cacheKey, aiJob: aiDoc, requestedKey, model: lastCompletedModel || (isAiLabel ? activeModel : null), actualModel: true,
                    ms: Date.now() - t0, total: r && r.total, missing: r && r.missing, namesComplete: r && r.namesComplete, rejected: r && r.rejected, failInfo: isAiLabel ? aiFailInfo(r) : (r && r.failInfo),
                    spell: spellAcc.size ? [...spellAcc.entries()].sort((a, b) => b[1] - a[1]) : null,
                    healTried, healed, rounds: roundsRun,
                    loadDoc: k => db.loadDoc('job', k),
                    ...(extra || {})
                });
            } catch { }
        };
        try {
            if (batchEpisode && !await batchEpisode.alive()) {
                dropIfNotDone();
                return;
            }
            const provenance = healKind ? araRequestedSource(targetId, healKind, curUrl)
                .catch(() => ({ identity: araSourceIdentity(targetUrl, null), continuation: false })) : null;
            const sourceWork = provenance ? {
                requested: provenance.then(row => row.identity), pinContinuation: provenance.then(row => row.continuation), actual: null
            } : null;
            for (let round = 1; round <= roundPlan.length; round++) {
                if (round > 1 && batchEpisode && !await batchEpisode.alive()) return;
                const step = roundPlan[round - 1];
                activeModel = step.model;
                if (step.round === 1) phaseAttempts.clear();
                if (step.phase === 'rescue' && step.round === 1) {
                    if (isMistralModel(activeModel) && !mistralAvailable(userKeys)) { activeModel = roundPlan[0].model; break; }
                    console.log(`[Provider rescue] ${roundPlan[0].model} -> ${activeModel} | missing=${lastR?.missing || 0}`);
                    if (healKind) notify.modelEvent({ kind: 'provider-rescue', label, trackNum, targetId, model: roundPlan[0].model, other: activeModel });
                }
                if (healKind) console.log(`[Corrector round] ${step.phase} ${step.round} | ${activeModel}`);
                if (sourceWork) sourceWork.actual = sourceWork.requested;
                const roundExtra = { ...curExtra, round, namesModel: step.namesModel, araSourceWork: sourceWork };
                let r = await handler(curUrl, userKeys, activeModel, userTmdbKey, targetId, kitsuId, roundExtra);
                if (r.failed && healKind && round === 1) {
                    healTried = true;
                    const alt = await healFailedTrack({ label, kind: healKind, targetId, trackNum, failedUrl: curUrl, extraKeys: curExtra, cacheKey });
                    if (alt) {
                        healed = true;
                        curUrl = alt.url;
                        curExtra = { ...curExtra, preloadedText: alt.text };
                        sourceWork.requested = sourceWork.actual = alt.source;
                        r = await handler(curUrl, userKeys, activeModel, userTmdbKey, targetId, kitsuId, { ...curExtra, round, namesModel: step.namesModel, araSourceWork: sourceWork });
                    }
                }
                if (r.failed && isAiLabel && round === 1 && extraKeys.aiSlotKey) {
                    healTried = true;
                    translationCache[requestedKey].phase = 'alt';
                    const slot = Number(trackNum) - (label === 'ASS' ? 7 : 1);
                    const alt = await aiSlots.replace(extraKeys.aiSlotKey, slot, curUrl, { ...extraKeys, targetId, label });
                    if (alt) {
                        healed = true;
                        curUrl = subtitleUrl(alt.item.url).href;
                        curExtra = { ...curExtra, srcLang: srcOf(alt.item), preloadedText: alt.text, resumeAi: false };
                        const replacementKey = streamCacheKeys(label, targetId, curUrl, trackNum, curExtra.srcLang).primaryCacheKey;
                        if (aiTask && !aiGate.alias(aiTask, replacementKey)) {
                            delete translationCache[requestedKey];
                            return;
                        }
                        cacheKey = replacementKey;
                        if (aiDoc) aiDoc = { ...aiDoc, key: cacheKey, url: curUrl, lang: curExtra.srcLang, ...aiTrackMeta(alt.item) };
                        const completeMemory = translationCache[cacheKey];
                        const completeDoc = completeMemory?.status === 'done' && completeMemory.complete !== false
                            ? completeMemory : await db.loadDoc('job', cacheKey);
                        if (completeDoc?.content) {
                            const entry = { status: 'done', content: completeDoc.content, complete: true };
                            translationCache[cacheKey] = translationCache[requestedKey] = entry;
                            if (aiDoc) aiLive.set(requestedKey, aiDoc);
                            activatePendingNextEpTimer(targetId, label, trackNum, extended.parseRef(curUrl)?.scope);
                            note('done', { total: extractCuesUniversal(completeDoc.content).length, missing: 0 }, { actualModel: false, model: null });
                            return;
                        }
                        translationCache[cacheKey] = translationCache[requestedKey];
                        r = await handler(curUrl, userKeys, activeModel, userTmdbKey, targetId, kitsuId, { ...curExtra, round });
                    }
                }
                lastR = r;
                roundsRun = round;
                if (r.lastModel) lastCompletedModel = r.lastModel;
                for (const m of r.attemptedModels || []) { attemptedModels.add(m); phaseAttempts.add(m); }
                if (r && Array.isArray(r.spellInfo)) for (const [k, n] of r.spellInfo) spellAcc.set(k, Math.max(spellAcc.get(k) || 0, n));
                if (r.failed) {
                    failNow(r);
                    if (requestedKey !== cacheKey) delete translationCache[requestedKey];
                    note('failed', r);
                    return;
                }
                const complete = r.missing === 0 && r.namesComplete !== false;
                const voiceBook = isAra && araClear.validId(targetId)
                    ? db.araVoiceBookRef(araClear.mapKeys(targetId, curUrl, CORRECTOR_REV).names) : null;
                const displayAra = voiceBook ? { id: targetId, generation: curExtra.araGeneration || null, voiceBook } : undefined;
                translationCache[cacheKey] = { status: 'done', content: r.content, complete, ...araState, ...(displayAra ? { displayAra } : {}) };
                if (requestedKey !== cacheKey) translationCache[requestedKey] = translationCache[cacheKey];
                activatePendingNextEpTimer(targetId, label, trackNum);
                if (complete) {
                    if (aiDoc) {
                        aiLive.set(requestedKey, aiDoc);
                        aiLive.set(cacheKey, aiDoc);
                        while (aiLive.size > 1000) aiLive.delete(aiLive.keys().next().value);
                    }
                    const saved = await db.saveDoc('job', cacheKey, { content: r.content, ...(label === 'ARA-SRT' && r.readingTiming ? { readingTiming: r.readingTiming } : {}), ...(aiDoc ? { ai: aiDoc } : isAra ? { ara: { id: targetId, generation: curExtra.araGeneration || null, source: await sourceWork.actual, ...(voiceBook ? { voiceBook } : {}) } } : {}) });
                    if (saved && isAra && extended.parseRef(curUrl)) await extended.recordCorrection(curUrl, cacheKey, trackNum).catch(() => {});
                    if (saved) console.log('💾 [MongoDB] ' + label + ' Track ' + trackNum + ': تم حفظ النتيجة دائماً في mongo');
                    if (round > 1) console.log('[' + label + '] Track ' + trackNum + ': اكتملت الترجمة/التصحيح بعد ' + round + ' جولات ✅');
                    note('done', r);
                    return;
                }
                console.log('[' + label + '] Track ' + trackNum + ': ناقص ' + r.missing + ' من ' + r.total + ' سطر (جولة ' + round + '/' + roundPlan.length + ')');
                const nextStep = roundPlan[round];
                if (healKind && isMistralModel(activeModel) && nextStep && nextStep.phase !== step.phase && phaseAttempts.size) {
                    notify.modelEvent({ kind: 'provider-failed', label, trackNum, targetId, models: [...phaseAttempts] });
                }
                if (nextStep && nextStep.phase === step.phase) await sleep(healKind || isAiLabel ? CORRECTOR_ROUND_PAUSE_MS : ROUND_PAUSE_MS);
            }
            if (lastR && (lastR.missing > 0 || lastR.namesComplete === false)) {
                if (lastR.missing > 0 && healKind && [...attemptedModels].some(isMistralModel)) notify.modelEvent({ kind: 'provider-failed', label, trackNum, targetId, models: [...attemptedModels] });
                if (lastR.namesComplete === false && translationCache[cacheKey]?.complete === false) {
                    translationCache[cacheKey].retryAfter = Date.now() + ROUND_PAUSE_MS;
                }
                if (isAiLabel && !lastR.failed && lastR.missing > 0) {
                    const models = geminiRescueOrder(roundPlan[0].model).filter(m => attemptedModels.has(m));
                    if (models.length >= 2) notify.modelEvent({ kind: 'both-failed', label, trackNum: aiDoc?.n || trackNum, targetId,
                        model: models[0], other: models[1], models });
                }
                note('partial', lastR);
            }
        } catch (e) {
            console.error('[Background Error - ' + label + '] Track ' + trackNum + ':', e.message);
            dropIfNotDone();
            if (requestedKey !== cacheKey && !translationCache[cacheKey]) delete translationCache[requestedKey];
            note('error', null, { error: e && e.message });
        } finally {
            if (aiTask) aiGate.end(aiTask);
            if (isAra) {
                await Promise.all(araWrites);
                araClear.end(targetId);
            }
        }
    });
    if (isAra) void queued.catch(e => {
        araClear.end(targetId);
        dropIfNotDone();
        console.error('[ARA queue] ' + (e?.name || 'Error'));
    });
    return queued;
}

function applyRescuedSlots(frozen, fresh) {
    if (!fresh.some(item => item?._packPin)) return frozen;
    const result = frozen.slice();
    fresh.forEach((item, slot) => {
        if (!item?._packPin) return;
        const elsewhere = result.findIndex((old, i) => i !== slot && old?.url === item.url);
        if (elsewhere !== -1) {
            if (result[slot]) result[elsewhere] = result[slot];
            else result.splice(elsewhere, 1);
        }
        result[slot] = makePinEntry(item);
    });
    return result;
}

async function resolvePinnedCorrectorTracks(targetId, freshSrtList, freshAssList, isPrefetch = false) {
    const freshSrt = (freshSrtList || []).slice(0, 4);
    const freshAss = (freshAssList || []).slice(0, 4);
    if (!targetId) return { pinnedSrt: freshSrt, pinnedAss: freshAss };
    const pinKey = 'corr_pins_' + targetId + TRACKS_TAG;
    let saved = pinnedCorrectorMemCache.get(pinKey);
    if (!saved) {
        try {
            saved = await db.loadDoc('job', pinKey);
            if (saved && (Array.isArray(saved.srt) || Array.isArray(saved.ass))) {
                pinnedCorrectorMemCache.set(pinKey, saved);
            }
        } catch {
            saved = null;
        }
    }

    let changed = false;
    const finalSrt = [];
    const finalAss = [];
    const savedSrt = (!isPrefetch && saved && Array.isArray(saved.srt)) ? saved.srt : [];
    const savedAss = (!isPrefetch && saved && Array.isArray(saved.ass)) ? saved.ass : [];

    const usedSrtUrls = new Set();
    for (let i = 0; i < 4; i++) {
        if (savedSrt[i] && savedSrt[i].url) {
            finalSrt.push(savedSrt[i]);
            usedSrtUrls.add(savedSrt[i].url);
        }
    }
    for (const item of freshSrt) {
        if (finalSrt.length >= 4) break;
        if (item && item.url && !usedSrtUrls.has(item.url)) {
            finalSrt.push(makePinEntry(item));
            usedSrtUrls.add(item.url);
            changed = true;
        }
    }

    const usedAssUrls = new Set();
    for (let i = 0; i < 4; i++) {
        if (savedAss[i] && savedAss[i].url) {
            finalAss.push(savedAss[i]);
            usedAssUrls.add(savedAss[i].url);
        }
    }
    for (const item of freshAss) {
        if (finalAss.length >= 4) break;
        if (item && item.url && !usedAssUrls.has(item.url)) {
            finalAss.push(makePinEntry(item));
            usedAssUrls.add(item.url);
            changed = true;
        }
    }

    async function writable(first, ext) {
        if (!saved || !first.some(item => item?._packPin?.startsWith('season:'))) return first;
        return Promise.all(first.map(async (item, i) => {
            const old = saved[ext]?.[i];
            if (!item?._packPin?.startsWith('season:') || !old?.url || old.url === item.url) return item;
            const label = 'ARA-' + ext.toUpperCase();
            const elsewhere = saved[ext].findIndex((entry, j) => j !== i && entry?.url === item.url);
            const checks = [[old.url, i]];
            if (elsewhere !== -1) checks.push([item.url, elsewhere]);
            try {
                for (const [url, slot] of checks) {
                    const keys = streamCacheKeys(label, targetId, url, slot + 1, '');
                    for (const key of new Set(Object.values(keys))) {
                        if (translationCache[key]?.status === 'done' || (await db.loadDoc('job', key))?.content) return old;
                    }
                }
                return item;
            } catch { return old; }
        }));
    }
    const pinnedSrt = applyRescuedSlots(finalSrt, await writable(freshSrt, 'srt'));
    const pinnedAss = applyRescuedSlots(finalAss, await writable(freshAss, 'ass'));
    const rescued = pinnedSrt !== finalSrt || pinnedAss !== finalAss;
    if ((!saved || changed || isPrefetch || rescued) && (pinnedSrt.length > 0 || pinnedAss.length > 0)) {
        const docToSave = { srt: pinnedSrt, ass: pinnedAss };
        pinnedCorrectorMemCache.set(pinKey, docToSave);
        db.saveDoc('job', pinKey, docToSave).catch(() => {});
    }
    return { pinnedSrt, pinnedAss };
}

const armCache = new Map();
async function mapKitsuViaArm(kitsuId, kitsuEp) {
    const cached = armCache.get(kitsuId);
    let data;
    if (cached && (Date.now() - cached.time) < DAY_MS) {
        data = cached.data;
    } else {
        const r = await axios.get('https://arm.haglund.dev/api/v2/ids?source=kitsu&id=' + encodeURIComponent(kitsuId), {
            timeout: 6000,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Accept': 'application/json' }
        });
        data = r.data;
        if (data && data.imdb) armCache.set(kitsuId, { time: Date.now(), data });
    }
    if (!data || !data.imdb) return null;
    const imdbId = Array.isArray(data.imdb) ? data.imdb[0] : data.imdb;
    if (!imdbId) return null;
    const season = data['thetvdb-season'] ?? data['themoviedb-season'] ?? 1;
    return [imdbId, season, kitsuEp].join(':');
}

async function mapKitsuViaKitsuAddon(targetId, kitsuId, kitsuEp) {
    const metaRes = await axios.get('https://anime-kitsu.strem.fun/meta/anime/kitsu:' + kitsuId + '.json', {
        timeout: 6000,
        headers: { 'User-Agent': 'Stremio/4.4.16 (Windows)' }
    });
    const videos = metaRes.data && metaRes.data.meta && metaRes.data.meta.videos;
    if (!videos) return null;
    const epData = videos.find(v => v.id === targetId) || videos.find(v => v.episode === kitsuEp);
    if (epData && epData.imdb_id) {
        const s = epData.imdbSeason || epData.season || 1;
        const e = epData.imdbEpisode || epData.episode || kitsuEp;
        return [epData.imdb_id, s, e].join(':');
    }
    return null;
}

async function mapKitsuToImdb(targetId) {
    const parts = targetId.split(':');
    if (parts.length !== 3) return null;
    const kitsuId = parts[1];
    const kitsuEp = parseInt(parts[2], 10);
    if (!kitsuId || isNaN(kitsuEp)) return null;
    console.log('[أنمي] أبحث عن ربط ' + targetId);
    const mappers = [
        ['ARM', () => mapKitsuViaArm(kitsuId, kitsuEp)],
        ['Kitsu addon', () => mapKitsuViaKitsuAddon(targetId, kitsuId, kitsuEp)]
    ];
    for (const [name, fn] of mappers) {
        try {
            const mapped = await fn();
            if (mapped) {
                notify.titleOf(mapped, 'series').then(t => console.log('[أنمي] ' + name + ': ' + targetId + ' ⟵ ' + mapped + (t ? ' (' + t + ')' : ''))).catch(() => {});
                return mapped;
            }
            console.log('[Anime Mapper] ' + name + ' returned no IMDb match for ' + targetId);
        } catch (err) {
            console.error('[Anime Mapper] ' + name + ' failed for ' + targetId + ' - ' + err.message);
        }
    }
    return null;
}

const absCache = new Map();
async function osCount(id) {
    try {
        const r = await axios.get('https://opensubtitles-v3.strem.io/subtitles/series/' + id + '.json', { timeout: 3800 });
        return (r.data && Array.isArray(r.data.subtitles)) ? r.data.subtitles.length : 0;
    } catch {
        return 0;
    }
}

async function resolveAbsoluteTtId(ttId) {
    const cached = absCache.get(ttId);
    if (cached && (Date.now() - cached.time) < DAY_MS) return cached.value;
    const [imdbId, s, e] = ttId.split(':');
    const season = parseInt(s, 10);
    const episode = parseInt(e, 10);
    if (!imdbId || isNaN(season) || isNaN(episode) || season <= 1) return null;
    let result = null;
    try {
        if ((await osCount(ttId)) > 0) {
            absCache.set(ttId, { time: Date.now(), value: null });
            return null;
        }
        const meta = await axios.get('https://v3-cinemeta.strem.io/meta/series/' + imdbId + '.json', {
            timeout: 4000,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });
        const videos = (meta.data && meta.data.meta && meta.data.meta.videos) || [];
        const before = videos.filter(v => v.season > 0 && v.season < season).length;
        if (before > 0) {
            const candidate = [imdbId, 1, before + episode].join(':');
            const n = await osCount(candidate);
            console.log('[TT Remap] ' + ttId + ': حلقات قبل الموسم=' + before + ' -> ' + candidate + ' (OpenSubtitles: ' + n + ' ترجمة)');
            if (n > 0) result = candidate;
        } else {
            console.log('[TT Remap] ' + ttId + ': Cinemeta ما رجّع مواسم سابقة، ما أقدر أحسب الرقم المطلق');
        }
    } catch (err) {
        console.error('[TT Remap] فشل لـ ' + ttId + ': ' + err.message);
        return null;
    }
    absCache.set(ttId, { time: Date.now(), value: result });
    return result;
}

const HI_REGEX = /\b(sdh|hi|cc|deaf)\b|hearing[\s_-]*impaired|closed[\s_-]*caption/;
function isHearingImpairedSub(sub) {
    if (!sub) return false;
    if (sub.hearingImpaired === true) return true;
    return [sub.title, sub.id, sub.url, sub.subtitleFileName, sub.fileName]
        .filter(Boolean)
        .some(f => HI_REGEX.test(String(f).toLowerCase()));
}
const isEng = s => /^en/i.test((s && s.lang) || '');
const byEng = (a, b) => isEng(b) - isEng(a);
const srcOf = s => {
    const l = String((s && s.lang) || '').toLowerCase();
    return /^he(b|$|[-_])/.test(l) ? 'he' : /^hi(n|$|[-_])/.test(l) ? 'hi' : '';
};
const isHeHi = s => srcOf(s) !== '';
const srcParam = s => isHeHi(s) ? '&src=' + srcOf(s) : '';
const isHiFlag = v => ['1', 1, true].includes(v);

function matchEpisode(fileName, targetEpisode) {
    if (!targetEpisode) return true;
    const name = (fileName || '').toLowerCase();
    if (name.includes('.zip') || name.includes('.rar')) return true;
    const ep = parseInt(targetEpisode, 10).toString();
    return [
        new RegExp('(?:s0*\\d+[._ -]*)?(?:e|ep|episode)[._ -]*0*' + ep + '(?:[^0-9]|$)', 'i'),
        new RegExp('[._ -]0*' + ep + '[._ -]', 'i'),
        new RegExp('\\[0*' + ep + '\\]', 'i'),
        new RegExp('\\(0*' + ep + '\\)', 'i'),
        new RegExp('\\b0*' + ep + '\\b', 'i')
    ].some(p => p.test(name));
}

function mkOsSub(url, name, isAss, isHi, site = 'opensubtitles') {
    const f = isAss ? 'ass' : 'srt';
    return {
        url,
        lang: 'eng',
        format: f,
        ext: f,
        subFormat: isAss ? 'ssa' : 'srt',
        fileName: name,
        origName: name,
        hearingImpaired: isHi,
        _source: site,
        _priority: isAss ? 0 : 2
    };
}

const LEGACY_AGENTS = ['TemporaryUserAgent', 'VLSub 0.10.3'];
const LEGACY_AGENT_GAP_MS = 1000;
const assLegacyFormatRe = /^(ass|ssa)$/i;
const assLegacyFileRe = /\.(ass|ssa)/i;

async function fetchLegacyData(url, formats) {
    const combinedData = [];
    for (let i = 0; i < LEGACY_AGENTS.length; i++) {
        if (i > 0) await sleep(LEGACY_AGENT_GAP_MS);
        const ua = LEGACY_AGENTS[i];
        try {
            const response = await fetch(url, {
                headers: { 'User-Agent': ua, 'X-User-Agent': ua, 'Accept': 'application/json' }
            });
            if (response && response.ok) {
                const data = await response.json();
                if (Array.isArray(data)) combinedData.push(...data);
            }
        } catch (e) {
            console.log('[Legacy] خطأ (' + ua + '):', e.message);
        }
    }
    if (combinedData.length === 0) return [];
    const results = [];
    const seenLinks = new Set();
    combinedData.forEach(entry => {
        if (!entry || !entry.SubDownloadLink) return;
        const format = (entry.SubFormat || '').toLowerCase();
        const rawName = entry.SubFileName || entry.MovieReleaseName || 'OpenSubtitles Legacy';
        const lower = rawName.toLowerCase();
        const isAss = assLegacyFormatRe.test(format) || assLegacyFileRe.test(lower);
        if (!formats.has(isAss ? 'ass' : 'srt') || (!isAss && format && format !== 'srt')) return;
        const linkKey = String(entry.IDSubtitleFile || entry.SubDownloadLink);
        if (seenLinks.has(linkKey)) return;
        seenLinks.add(linkKey);
        results.push(mkOsSub(entry.SubDownloadLink, rawName, isAss, isHiFlag(entry.SubHearingImpaired), 'os_legacy'));
    });
    return results;
}

async function fetchLegacyApiEnglish(imdbId, season, episode, formats = new Set(['ass'])) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    const numericId = imdbId.replace(/^tt/, '').replace(/^0+/, '');
    const hasSE = season != null && episode != null;
    const primaryUrl = hasSE
        ? 'https://rest.opensubtitles.org/search/episode-' + episode + '/imdbid-' + numericId + '/season-' + season + '/sublanguageid-eng'
        : 'https://rest.opensubtitles.org/search/imdbid-' + numericId + '/sublanguageid-eng';
    let results = await fetchLegacyData(primaryUrl, formats);
    const missing = new Set([...formats].filter(ext => !results.some(r => r.format === ext)));
    if (hasSE && missing.size) {
        const fallbackResults = await fetchLegacyData('https://rest.opensubtitles.org/search/imdbid-' + numericId + '/sublanguageid-eng', missing);
        const filteredFallback = fallbackResults.filter(r => matchEpisode(r.fileName, episode));
        results = [...results, ...filteredFallback];
    }
    return results;
}

async function fetchMirrorEnglish(imdbId, season, episode, type, sharedOsPromise = null) {
    if (!imdbId || !imdbId.startsWith('tt')) return [];
    try {
        let subs = null;
        if (sharedOsPromise) {
            subs = await sharedOsPromise;
        }
        if (!Array.isArray(subs)) {
            const isSeries = type === 'series' || type === 'anime' || !!season;
            const mediaType = isSeries ? 'series' : 'movie';
            const mTargetId = isSeries && season ? [imdbId, season, episode || 1].join(':') : imdbId;
            const response = await filterOsv3(axios.get('https://opensubtitles-v3.strem.io/subtitles/' + mediaType + '/' + mTargetId + '.json', {
                timeout: 3800
            }), mTargetId);
            subs = (response.data && response.data.subtitles) || [];
        }
        return subs
            .filter(s => (s.lang || '').toLowerCase().startsWith('en') && s.url)
            .map(s => {
                const rawUrl = (s.url || '').toLowerCase();
                const rawName = (s.SubFileName || s.title || s.name || '').toLowerCase();
                const subFormat = (s.SubFormat || s.format || s.subFormat || '').toLowerCase();
                const isAss = subFormat === 'ssa' || subFormat === 'ass' || /\.(ass|ssa)/.test(rawUrl) || /\.(ass|ssa)/.test(rawName);
                const isHi = isHiFlag(s.SubHearingImpaired)
                    || /\b(sdh|hi)\b|hearing[\s_-]*impaired/.test(rawName)
                    || /\b(sdh|hi)\b/.test(rawUrl);
                return mkOsSub(s.url, s.SubFileName || s.title || s.name || 'OpenSubtitles Mirror', isAss, isHi);
            });
    } catch {
        return [];
    }
}

async function getOpenSubtitlesEnglish({ imdbId, season, episode, type, sharedOsPromise }) {
    const settled = await Promise.allSettled([
        fetchLegacyApiEnglish(imdbId, season, episode),
        fetchMirrorEnglish(imdbId, season, episode, type, sharedOsPromise)
    ]);
    return settled
        .filter(r => r.status === 'fulfilled')
        .flatMap(r => r.value)
        .filter(s => s && s.url);
}

const MANIFEST = {
    id: 'org.nuvio.ai.subtitles',
    version: '1.9.7',
    logo: 'https://raw.githubusercontent.com/Sluom/Nuvio-AI-Subs/main/logo.png',
    name: 'Nuvio AI Subs (Pro Max)',
    description: 'Ready Arabic subtitles, Arabic Corrector, and Auto-translate to Arabic using Gemini.',
    resources: ['subtitles'],
    types: ['movie', 'series', 'anime', 'other'],
    idPrefixes: ['tt', 'kitsu', 'cee:'],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: true }
};

function getBaseUrl(req) {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const proto = req.headers['x-forwarded-proto'] || 'https';
    return proto + '://' + host;
}

function parseConfig(raw, onError, shortConfig = false) {
    const cfg = { keys: [], model: DEFAULT_MODEL, translationModel: DEFAULT_MODEL, batchCorrectorModel: '', tmdbKey: '', subdlKey: '', subsourceKey: '', oscomKey: '', oscomUser: '', oscomPass: '', wyzieKey: '', subdlExtendedKey: '', subdlExtendedEnabled: false, subdlExtendedMaxTracks: 1 };
    if (!raw) return cfg;
    try {
        let d;
        try { d = JSON.parse(raw); } catch { d = JSON.parse(decodeURIComponent(raw)); }
        if (Array.isArray(d.keys)) cfg.keys = [...new Set(d.keys.filter(k => typeof k === 'string').map(k => k.trim()).filter(k => k && !/^(gsk_|mstrl_)/i.test(k)))];
        if (d.model) cfg.model = isMistralModel(d.model) ? 'mistral' : d.model;
        cfg.translationModel = isMistralModel(cfg.model) ? geminiModelFor(d.translationModel) : geminiModelFor(cfg.model);
        if (CORRECTOR_MODEL_CHOICES.includes(d.batchCorrectorModel) || aiModelSupported(d.batchCorrectorModel)) cfg.batchCorrectorModel = d.batchCorrectorModel;
        if (d.tmdbKey) cfg.tmdbKey = d.tmdbKey;
        if (d.subdlKey) cfg.subdlKey = String(d.subdlKey).trim();
        if (shortConfig) {
            const key = extendedKey(d.subdlExtendedKey);
            if (key && !cfg.subdlKey.split(',').some(k => k.trim() === key)) cfg.subdlExtendedKey = key;
            cfg.subdlExtendedEnabled = Boolean(cfg.subdlExtendedKey) && d.subdlExtendedEnabled === true;
            cfg.subdlExtendedMaxTracks = extendedMaxTracks(d.subdlExtendedMaxTracks);
        }
        if (d.subsourceKey) cfg.subsourceKey = String(d.subsourceKey).trim();
        if (d.oscomKey) cfg.oscomKey = String(d.oscomKey).trim();
        if (d.oscomUser) cfg.oscomUser = String(d.oscomUser).trim();
        if (d.oscomPass) cfg.oscomPass = String(d.oscomPass);
        if (d.wyzieKey) cfg.wyzieKey = String(d.wyzieKey).trim();
    } catch (e) {
        if (onError) onError(e);
    }
    if (cfg.oscomKey && cfg.oscomUser && cfg.oscomPass) setOsComCreds({ apiKey: cfg.oscomKey, username: cfg.oscomUser, password: cfg.oscomPass });
    if (cfg.wyzieKey) setWyzieKey(cfg.wyzieKey);
    return cfg;
}

const MODELS = [
    ['mistral', 'Mistral - ' + MISTRAL_MODEL],
    ['gemini-3.1-flash-lite', 'Gemini 3.1 Flash Lite'],
    ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'],
    ['gemma-4-31b-it', 'Gemma 4 31B'],
    ['gemma-4-26b-a4b-it', 'Gemma 4 26B'],
    ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
    ['gemini-3.7-flash', 'Gemini 3.7 Flash'],
    ['gemini-3.6-flash', 'Gemini 3.6 Flash'],
    ['gemini-3.5-flash', 'Gemini 3.5 Flash'],
    ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
    ['gemini-helium', 'Gemini Helium']

];
const attr = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

app.get(['/', '/configure', '/:config/configure'], (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const {
        keys: existingKeys, model: existingModel, translationModel: existingTranslationModel, tmdbKey: existingTmdbKey,
        subdlKey: existingSubdlKey, subsourceKey: existingSubsourceKey,
        oscomKey: existingOsComKey, oscomUser: existingOsComUser, oscomPass: existingOsComPass,
        wyzieKey: existingWyzieKey
    } = parseConfig(req.params.config, e => console.error('[Configure] Failed to parse existing config:', e.message));
    const { subdlExtendedKey: existingExtendedKey, subdlExtendedEnabled: existingExtendedEnabled,
        subdlExtendedMaxTracks: existingExtendedMax = 1 } = req.extendedOptions || {};
    const extendedKeyPresent = Boolean(existingExtendedKey || req.extendedKeyPresent);
    const escapeText = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const keyRowsHtml = '<details><summary>مفاتيح Gemini (<span id="key-count">' + existingKeys.length + '</span>)</summary><textarea id="gemini-keys" rows="7" style="width:100%;box-sizing:border-box;padding:10px;border-radius:6px;background:#0f172a;color:#fff;border:1px solid #334155;direction:ltr" placeholder="API keys (one per line or comma-separated)">' + escapeText(existingKeys.join('\n')) + '</textarea></details>';
    const modelOptions = MODELS.map(([v, n]) => '<option value="' + v + '"' + (existingModel === v ? ' selected' : '') + '>' + n + '</option>').join('');
    const extendedOptions = [1, 2, 3, 4].map(n => '<option value="' + n + '"' + (existingExtendedMax === n ? ' selected' : '') + '>' + n + '</option>').join('');
    const bannerHtml = existingKeys.length > 0
        ? '<div class="status-banner">✅ تم تحميل ' + existingKeys.length + ' مفتاح موجود مسبقًا — عدّل حسب حاجتك</div>'
        : '';
    const btnText = existingKeys.length > 0 ? 'تحديث الإضافة في Nuvio 🔄' : 'تثبيت الإضافة في Nuvio 🚀';
    res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>إعدادات Nuvio AI Subs</title>
<style>
body{background:#0b1120;color:#fff;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;padding:20px}
h1{color:#38bdf8;text-align:center}
.container{background:#1e293b;padding:30px;border-radius:12px;width:100%;max-width:500px;box-shadow:0 4px 20px rgba(0,0,0,.5)}
.input-group{margin-bottom:15px}
label{display:block;margin-bottom:5px;color:#94a3b8;font-size:14px}
input[type="text"],input[type="password"]{width:100%;padding:10px;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#fff;box-sizing:border-box}
.btn{background:#0284c7;color:#fff;padding:12px;border:none;border-radius:8px;font-weight:bold;width:100%;cursor:pointer;margin-top:10px;transition:.3s}
.btn:hover{background:#0369a1}
.btn-secondary{background:#475569;margin-bottom:20px}
.btn-secondary:hover{background:#334155}
.key-row{display:flex;gap:10px;margin-bottom:10px}
.key-row input{flex:1}
.remove-btn{background:#ef4444;color:#fff;border:none;border-radius:6px;padding:0 15px;cursor:pointer;font-weight:bold}
.status-banner{background:#14532d;color:#86efac;padding:10px;border-radius:8px;text-align:center;margin-bottom:20px;font-size:14px}
</style>
</head>
<body>
<h1>إعدادات المترجم الذكي</h1>
<div class="container">
` + bannerHtml + `
<p style="text-align:center;font-size:14px;color:#cbd5e1;margin-bottom:25px">أضف مفاتيح Gemini API الخاصة بك هنا. النظام سيبدل بينها تلقائياً.</p>
<div id="keys-container">` + keyRowsHtml + `</div>
<div class="input-group" style="margin-top:20px">
<label>مفتاح TMDB API (اختياري - لمعرفة أسماء وجنس الشخصيات)</label>
<input type="text" id="tmdb-key" placeholder="المفتاح القصير v3 أو التوكن v4" value="` + attr(existingTmdbKey) + `">
</div>
<div class="input-group" style="margin-top:20px">
<label>مفتاح SubDL API (اختياري - مصدر ترجمات إضافي)</label>
<input type="text" id="subdl-key" placeholder="مفتاح SubDL" value="` + attr(existingSubdlKey) + `">
</div>
<div class="input-group">
<label for="subdl-extended-enabled"><input type="checkbox" id="subdl-extended-enabled"` + (existingExtendedEnabled ? ' checked' : '') + `> تفعيل SubDL Extended (اختياري)</label>
<label for="subdl-extended-key">مفتاح SubDL Extended المنفصل</label>
<input type="password" id="subdl-extended-key" dir="ltr" autocomplete="new-password" maxlength="499" placeholder="مفتاح مستقل عن SubDL الأساسي">
<small>` + (extendedKeyPresent ? 'يوجد مفتاح محفوظ. اترك الحقل فارغًا للاحتفاظ به أو أدخل مفتاحًا جديدًا لاستبداله.' : 'يتطلب مفتاحًا منفصلًا ويعمل بالرابط القصير فقط.') + `</small>
<label for="subdl-extended-max">الحد الأقصى لتراكات SubDL Extended</label>
<select id="subdl-extended-max">` + extendedOptions + `</select>
</div>
<div class="input-group">
<label>مفتاح Subsource API (اختياري - مصدر ترجمات عربية إضافي)</label>
<input type="text" id="subsource-key" placeholder="مفتاح Subsource" value="` + attr(existingSubsourceKey) + `">
</div>
<div class="input-group">
<label>OpenSubtitles.com - مفتاح API (اختياري - مصدر عربي احتياطي)</label>
<input type="text" id="oscom-key" placeholder="مفتاح OS.com API" value="` + attr(existingOsComKey) + `">
</div>
<div class="input-group">
<label>OpenSubtitles.com - اسم المستخدم</label>
<input type="text" id="oscom-user" placeholder="اسم المستخدم" value="` + attr(existingOsComUser) + `">
</div>
<div class="input-group">
<label>OpenSubtitles.com - كلمة المرور</label>
<input type="password" id="oscom-pass" placeholder="كلمة المرور" value="` + attr(existingOsComPass) + `">
</div>
<div class="input-group">
<label>مفتاح Wyzie API (اختياري - ترجمات عربية لكل الأعمال)</label>
<input type="text" id="wyzie-key" placeholder="wyzie-..." value="` + attr(existingWyzieKey) + `">
</div>
<div class="input-group" style="margin-top:20px">
<label>نموذج المصحح (Gemini / Mistral)</label>
<select id="model-select" style="width:100%;padding:10px;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#fff">` + modelOptions + `</select>
<small>Mistral يحتاج مفتاح سيرفر وصلاحية لهذا الإعداد. عند تعذّره يرجع المصحح إلى Gemini.</small>
</div>
<button class="btn" onclick="generateInstallLink()">` + btnText + `</button>
<div id="test-link-box" style="display:none;margin-top:20px;padding:12px;background:#0f172a;border-radius:8px;border:1px solid #334155">
<label style="margin-bottom:8px">رابط اختبار (JSON) - انسخه للفحص اليدوي بالمفاتيح:</label>
<input type="text" id="test-link-input" readonly style="width:100%;padding:8px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#38bdf8;font-size:12px;box-sizing:border-box" onclick="this.select()">
<button type="button" class="btn btn-secondary" style="margin-top:8px;margin-bottom:0" onclick="copyTestLink()">نسخ الرابط</button>
</div>
</div>
<script>
let CUR_ID=${JSON.stringify(req.shortId || '')};
let HAS_EXTENDED_KEY=${extendedKeyPresent};
let LAST_GEMINI_MODEL=${JSON.stringify(existingTranslationModel).replace(/</g, '\\u003c')};
const parseGeminiKeys=()=>[...new Set(document.getElementById('gemini-keys').value.split(/[\\s,]+/).map(s=>s.trim()).filter(Boolean))];
document.getElementById('gemini-keys').addEventListener('input',()=>{document.getElementById('key-count').textContent=parseGeminiKeys().length;});
document.getElementById('model-select').addEventListener('change',e=>{if(e.target.value!=='mistral')LAST_GEMINI_MODEL=e.target.value;});
function buildConfigObj(){
const keys=parseGeminiKeys();
if(keys.some(k=>/^(gsk_|mstrl_)/i.test(k))){alert('مفاتيح Mistral توضع في Render فقط.');return null;}
if(keys.length===0){alert('الرجاء إدخال مفتاح API واحد على الأقل!');return null;}
const tmdbKey=document.getElementById('tmdb-key').value.trim();
const subdlKey=document.getElementById('subdl-key').value.trim();
const subsourceKey=document.getElementById('subsource-key').value.trim();
const oscomKey=document.getElementById('oscom-key').value.trim();
const oscomUser=document.getElementById('oscom-user').value.trim();
const oscomPass=document.getElementById('oscom-pass').value;
const wyzieKey=document.getElementById('wyzie-key').value.trim();
const config={keys:keys,model:document.getElementById('model-select').value,translationModel:LAST_GEMINI_MODEL};
if(tmdbKey)config.tmdbKey=tmdbKey;
if(subdlKey)config.subdlKey=subdlKey;
if(subsourceKey)config.subsourceKey=subsourceKey;
if(oscomKey)config.oscomKey=oscomKey;
if(oscomUser)config.oscomUser=oscomUser;
if(oscomPass)config.oscomPass=oscomPass;
if(wyzieKey)config.wyzieKey=wyzieKey;
return config;
}
async function generateInstallLink(){
const config=buildConfigObj();
if(!config)return;
const extendedKey=document.getElementById('subdl-extended-key').value.trim();
const extendedEnabled=document.getElementById('subdl-extended-enabled').checked;
const extendedMax=Number(document.getElementById('subdl-extended-max').value);
if(extendedEnabled&&!extendedKey&&!HAS_EXTENDED_KEY){alert('أدخل مفتاح SubDL Extended المنفصل.');return;}
if(extendedKey&&(config.subdlKey||'').split(',').some(k=>k.trim()===extendedKey)){alert('استخدم مفتاحًا مختلفًا عن مفتاح SubDL الأساسي.');return;}
const requiresShort=Boolean(extendedKey||extendedEnabled||HAS_EXTENDED_KEY||extendedMax!==1);
const shortConfig=requiresShort?{...config,subdlExtendedKey:extendedKey,subdlExtendedEnabled:extendedEnabled,subdlExtendedMaxTracks:extendedMax}:config;
let c=encodeURIComponent(JSON.stringify(config));
let short=false;
try{
const r=await fetch('/api/short-config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({config:shortConfig,id:CUR_ID})});
if(r.ok){const j=await r.json();if(j&&j.id){c=j.id;short=true;if(requiresShort){CUR_ID=j.id;HAS_EXTENDED_KEY=Boolean(extendedKey||HAS_EXTENDED_KEY);document.getElementById('subdl-extended-key').value='';}if(j.mistralFallback)alert('Mistral غير متاح لهذا الإعداد. المصحح راح يستخدم Gemini.');}}else if(requiresShort){const j=await r.json().catch(()=>null);if(j&&j.error){alert(j.error);return;}}
}catch(e){}
if(!short&&requiresShort){alert('تعذر حفظ SubDL Extended. لم يُنشأ أي رابط.');return;}
if(!short)alert('تعذر إنشاء الرابط القصير (القاعدة غير متاحة)، تم استعمال الرابط الطويل.');
document.getElementById('test-link-input').value=window.location.origin+'/'+c+'/manifest.json';
document.getElementById('test-link-box').style.display='block';
window.location.href='stremio://'+window.location.host+'/'+c+'/manifest.json';
}
function copyTestLink(){
const i=document.getElementById('test-link-input');
if(!i.value)return;
i.select();
i.setSelectionRange(0,99999);
try{navigator.clipboard.writeText(i.value);}catch(e){document.execCommand('copy');}
}
</script>
</body>
</html>`);
});

app.get(['/manifest.json', '/:config/manifest.json'], (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Content-Type', 'application/json');
    const m = { ...MANIFEST };
    if (req.params.config) {
        m.description = '✅ مفعل! ترجمات عربية جاهزة + مصحح عربي + ترجمة تلقائية بالذكاء الاصطناعي.';
        m.name = 'Nuvio AI Subs (Active)';
    }
    res.json(m);
});

const WANTED_TRACKS = 4;
const settings = require('./core/core').settings;
const showAiAlways = () => !!settings.get('show_ai_always');
const READY_ASS_MAX = 3;
const LIST_READ_MS = 1500;
const TARGET_LANGS = ['en', 'eng', 'ja', 'jpn', 'jap', 'tr', 'tur', 'fa', 'per', 'fas', 'ru', 'rus', 'ko', 'kor', 'fr', 'fre', 'fra', 'es', 'spa', 'hi', 'hin', 'pt', 'por', 'pob', 'pb', 'pt-br', 'zh', 'zho', 'chi', 'cht', 'chs', 'de', 'ger', 'it', 'ita', 'id', 'ind'];
const SOURCE_LABELS = {
    subdl: 'subdl',
    [TSUBDL]: TSUBDL_LABEL,
    subsource: 'subsource',
    os_legacy: 'opensubtitles.org',
    os_mirror: 'opensubtitles',
    opensubtitles: 'opensubtitles',
    oscom: 'opensubtitles.com',
    wyzie: 'wyzie'
};
const getSourceLabel = src => SOURCE_LABELS[sourceId(src)] || src || 'source';

function readyIdOf(sub) {
    const clean = v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    const osId = String((sub && sub._osFileId) || '').trim();
    if (/^\d{3,}$/.test(osId)) return osId;
    const sig = /^wyzie:(.+)$/.exec(String((sub && sub._sig) || ''));
    if (sig && clean(sig[1])) return clean(sig[1]);
    return clean(srcpins.packOf(sub && sub.url));
}

const PLAYER_SITES = {
    subsource: 'subs', 'opensubtitles.com': 'com', 'opensubtitles.org': 'org', opensubtitles: 'os'
};

function sourceUploader(sub) {
    const by = sub?.uploader;
    return String(typeof by === 'string' ? by : by?.username || by?.userName || by?.nickname || by?.name || '').trim().slice(0, 100);
}

function araSourceIdentity(url, item) {
    let parsed;
    try { parsed = subtitleUrl(url); } catch { return null; }
    const { hostname, pathname } = parsed;
    const under = domain => hostname === domain || hostname.endsWith('.' + domain);
    const site = sourceId(String(item?._site || item?._source ||
        (extended.parseRef(url) ? extended.SITE : hostname === 'subdl.strem.top' ? TSUBDL :
         under('subdl.com') || hostname === 'subdl-stremio.vercel.app' ? 'subdl' :
         under('subsource.net') || hostname === 'subsource.strem.top' ? 'subsource' :
         under('opensubtitles.org') ? 'os_legacy' : under('opensubtitles.com') ? 'oscom' :
         under('wyzie.io') ? 'wyzie' : '')).trim().toLowerCase());
    if (!/^[a-z0-9_.-]{1,48}$/.test(site)) return null;
    const numericId = /(?:^|\/)([0-9]+(?:-[0-9]+)?)(?=(?:\.(?:zip|srt|ass|ssa|gz))?\/?(?:download)?$)/i.exec(pathname)?.[1];
    const supported = site === TSUBDL || /^(subdl|subsource|os_legacy|oscom|opensubtitles|os_mirror|wyzie)$/.test(site);
    const id = String(item?.playerSourceId || (item && readyIdOf(item)) || (supported ? numericId : '') || '');
    const uploader = sourceUploader(item);
    return { site, ...(/^[a-z0-9_.-]{1,64}$/i.test(id) ? { sourceId: id } : {}), ...(uploader ? { uploader } : {}) };
}

function playerLabel(sub, kind, fmt, number, site, sourceId) {
    const provider = getSourceLabel(site || sub._site || sub._source || 'opensubtitles');
    const key = sourceId || sub.playerSourceId || readyIdOf(sub) || /\/file\/(\d+)/i.exec(sub.url || '')?.[1];
    const lang = String(sub.lang || '').trim().toLowerCase().split(/[-_]/)[0];
    const languageCodes = { he: 'heb', iw: 'heb', hebrew: 'heb', en: 'eng', english: 'eng', hi: 'hin' };
    const sourceLang = kind === 'ai' ? languageCodes[lang] || (/^[a-z]{2,3}$/.test(lang) ? lang : '') : '';
    const id = [
        kind === 'raw' ? '' : 'trans', PLAYER_SITES[provider] || provider,
        kind === 'raw' ? '' : sourceLang || kind, key, fmt, number
    ].filter(Boolean).join('-');
    const by = sub.uploader;
    const uploader = typeof by === 'string' ? by : by?.username || by?.userName || by?.nickname || by?.name;
    const title = kind === 'raw' ? [id, uploader, nameOf(sub)].filter(Boolean).join(' · ') : id;
    return { id, title, site: PLAYER_SITES[provider] || provider, sourceId: key || '', sourceLang, number };
}

function savedPlayerLabel(track, counts) {
    const url = new URL(track.url);
    const stream = /\/stream-(ara|raw)\.(srt|ass)$/.exec(url.pathname);
    if (!stream) return track.player || {};
    const [, kind, fmt] = stream;
    const trackId = sourceTrackName(track.id, TSUBDL);
    const site = kind === 'raw' ? trackId.split('-')[0] : /^trans-(.+)-ara-/.exec(trackId)?.[1];
    if (!site) return {};
    const sub = { url: url.searchParams.get('url') };
    const rawKey = kind === 'raw' && trackId.slice(site.length + 1).replace(/-(srt|ass)(-\d+)?$/, '');
    const label = track.player || playerLabel(sub, kind === 'ara' ? 'ar' : 'raw', fmt, url.searchParams.get('track'), site, rawKey);
    if (kind !== 'raw') return label;
    const group = site + '-' + fmt;
    const number = (counts.get(group) || 0) + 1;
    counts.set(group, number);
    const id = label.id.replace(/-\d+$/, '-' + number);
    return { ...label, number, id, title: id + label.title.slice(label.id.length) };
}

function makeReadyNamer() {
    const used = new Set();
    return (sub, site, fmt, pos) => {
        const base = sourceId(site) + '-' + (readyIdOf(sub) || String(pos)) + '-' + fmt;
        let name = base;
        for (let n = 2; used.has(name); n++) name = base + '-' + n;
        used.add(name);
        return name;
    };
}
const assExtRe = /\.(ass|ssa)$/i;
const SITE_ORDER = ['subdl', TSUBDL_LABEL, 'subsource', 'opensubtitles', 'opensubtitles.org', 'opensubtitles.com', 'wyzie'];
const isAssSub = s => !!s && (
    [s.format, s.subFormat, s.SubFormat].some(f => assLegacyFormatRe.test(String(f || '').trim())) ||
    [s.subtitleFileName, s.SubFileName, s.fileName, s.title, s.name, s.url]
        .some(f => assExtRe.test(String(f || '').split('?')[0]))
);

function englishAiPools(...providers) {
    const pools = { srt: [], ass: [] };
    for (const list of providers) {
        const group = [];
        for (const sub of list) {
            if (!isEng(sub) || sub._bad) continue;
            const ext = isAssSub(sub) ? 'ass' : 'srt';
            const declared = String(sub.format || sub.subFormat || sub.SubFormat || '').trim().toLowerCase();
            if (ext === 'srt' && declared && !['srt', 'subrip'].includes(declared)) continue;
            let url;
            try { url = subtitleUrl(sub.url).href; } catch { continue; }
            group.push({ ...sub, url, ext });
        }
        group.sort((a, b) => Number(isHearingImpairedSub(a)) - Number(isHearingImpairedSub(b)));
        for (const sub of group) {
            if (!pools[sub.ext].some(existing => existing.url === sub.url)) pools[sub.ext].push(sub);
        }
    }
    return pools;
}

function logRequestLine(origId, finalId, finalType, isPrefetch, fromBot) {
    const bg = isPrefetch ? ' (خلفية)' : (fromBot ? ' (بوت - جودة الخلفية)' : '');
    const fmtEp = (id, short) => {
        const m = /^tt\d+:(\d+):(\d+)$/.exec(id);
        if (!m) return id;
        return (short && m[1] === '1') ? 'الحلقة ' + m[2] : 'الموسم ' + m[1] + ' الحلقة ' + m[2];
    };
    const build = title => {
        const t = (title || (/^tt\d+/.exec(finalId) || [''])[0]) + ' — ';
        if (origId.startsWith('kitsu')) {
            return /^tt/.test(finalId) ? '[أنمي] ' + t + origId + ' ⟵ ' + finalId + bg : '[أنمي] ' + origId + ' ⟵ بدون ربط' + bg;
        }
        if (origId.startsWith('cee:')) return '[طلب] ' + t + origId + ' ⟵ ' + finalId + bg;
        if (origId !== finalId) return '[طلب] ' + t + fmtEp(origId) + ' ⟵ محفوظة باسم ' + fmtEp(finalId, true) + bg;
        if (/^tt\d+$/.test(finalId)) return '[طلب] ' + (title || finalId) + ' (فيلم)' + bg;
        return '[طلب] ' + t + fmtEp(finalId) + bg;
    };
    if (!/^tt\d+/.test(finalId)) { console.log(build(null)); return; }
    notify.titleOf(finalId, finalType).then(t => console.log(build(t))).catch(() => console.log(build(null)));
}

function logSiteSummary({ arabicSubs, corrSrtList, corrAssList, osClean, osHi, assOnly, subdlSubs, subsourceSubs }) {
    const ready = {}, corr = {}, foreign = {};
    const add = (stats, site, isAss, n = 1) => {
        const k = getSourceLabel(site);
        const o = stats[k] || (stats[k] = { srt: 0, ass: 0 });
        o[isAss ? 'ass' : 'srt'] += n;
    };
    const siteOf = s => s._site || s._source;
    (arabicSubs.srt || []).forEach(s => add(ready, siteOf(s), false));
    (arabicSubs.ass || []).slice(0, READY_ASS_MAX).forEach(s => add(ready, siteOf(s), true));
    (corrSrtList || []).slice(0, 4).forEach(s => add(corr, siteOf(s), false));
    (corrAssList || arabicSubs.ass || []).slice(0, 4).forEach(s => add(corr, siteOf(s), true));
    add(foreign, 'opensubtitles', false, osClean.length + osHi.length);
    assOnly.forEach(s => add(foreign, s._source === 'os_legacy' ? 'os_legacy' : 'opensubtitles', true));
    subdlSubs.forEach(s => add(foreign, siteOf(s) || 'subdl', isAssSub(s)));
    subsourceSubs.forEach(s => add(foreign, 'subsource', isAssSub(s)));
    const part = (st, k) => {
        const o = st[k];
        if (!o || (!o.srt && !o.ass)) return '';
        const bits = [];
        if (o.srt) bits.push(o.srt + ' SRT');
        if (o.ass) bits.push(o.ass + ' ASS');
        return k + ' ' + bits.join(' + ');
    };
    const group = st => SITE_ORDER.map(k => part(st, k)).filter(Boolean).join('، ');
    const foreignTotal = SITE_ORDER.reduce((n, k) => n + (foreign[k] ? foreign[k].srt + foreign[k].ass : 0), 0);
    const groups = [];
    const corrTxt = group(corr);
    const readyTxt = group(ready);
    if (corrTxt) groups.push('مصحح: ' + corrTxt);
    if (readyTxt) groups.push('جاهز: ' + readyTxt);
    if (foreignTotal) groups.push('أجنبي: ' + foreignTotal);
    console.log('[جلب 📥] ' + (groups.length ? groups.join(' | ') : 'ما لقيت شي'));
}

const rawPersistRunning = new Set();
const RAW_PERSIST_DELAY_MS = 6000;
async function persistRawTracks(targetId, list, subsourceKey, kind = 'srt', subdlKey = '') {
    const isAss = kind === 'ass';
    const runKey = kind + '_' + targetId;
    if (!targetId || !list || !list.length || rawPersistRunning.has(runKey)) return;
    rawPersistRunning.add(runKey);
    const tag = isAss ? '[حفظ المصدر ASS]' : '[حفظ المصدر]';
    try {
        await sleep(RAW_PERSIST_DELAY_MS);
        const epInfo = parseEpInfoFromTargetId(targetId);
        for (let i = 0; i < Math.min(4, list.length); i++) {
            const n = i + 1;
            const item = list[i];
            if (!item || !item.url) continue;
            const rawKey = (isAss ? 'ass_' : '') + targetId + '_track' + n + TRACKS_TAG;
            const jobKey = (isAss ? 'ARA-ASS_' : 'ARA-SRT_') + targetId + '_track' + n + '_' + CORRECTOR_REV + TRACKS_TAG;
            try {
                const done = await db.loadDoc('job', jobKey);
                if (done && done.content) continue;
                const had = await db.loadDoc('rawsrt', rawKey);
                if (had && had.text) continue;
                const text = await getRawArabicSubContent(item.url, subsourceKey, epInfo, subdlKey);
                if (!text || !String(text).trim()) continue;
                if (isAss && !/Dialogue:/i.test(String(text))) {
                    console.log(tag + ' Track ' + n + ' ما انحفظ: الملف ما هو ASS (' + getSourceLabel(item._site || item._source) + ')');
                    continue;
                }
                const ok = await db.saveDoc('rawsrt', rawKey, { text: String(text), source: araSourceIdentity(item.url, item) });
            } catch (e) {
                console.log(tag + ' Track ' + n + ' ما انحفظ: ' + e.message);
            }
        }
    } finally {
        rawPersistRunning.delete(runKey);
    }
}

const externalSubs = require('./core/core').externalTracks;
app.get('/:config/external-sub/:track', async (req,res) => {
    res.set('Cache-Control','private, no-store');
    const match = /^([a-f0-9]{24})\.(srt|ass|ssa|vtt)$/.exec(req.params.track);
    try {
        if (!match || !await externalSubs.authorized(req.shortId)) return res.sendStatus(404);
        const track = await externalSubs.get(match[1]);
        if (!track?.target || track.value.ext !== match[2]) return res.sendStatus(404);
        res.set('Access-Control-Allow-Origin','*');
        const content = match[2] === 'ass' || match[2] === 'srt' ? await playbackAss(track.value.content, track.target, parseConfig(req.params.config, undefined, Boolean(req.shortId)).tmdbKey, match[2] === 'srt', req, { kind: 'external', targetId: track.target, channel: 'player' }) : track.value.content;
        return res.type(match[2] === 'vtt' ? 'text/vtt' : 'text/plain').send(content);
    } catch { return res.sendStatus(503); }
});

app.get(['/subtitles/:type/:reqId(*)', '/:config/subtitles/:type/:reqId(*)'], async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Content-Type', 'application/json');
    const configParam = req.shortId ? req.shortId : (req.params.config ? encodeURIComponent(req.params.config) : '');
    const addonCfg = requestConfig(req);
    const pinSearchStarted = Date.now();
    const isPrefetch = String(req.query.prefetch || '') === '1';
    const fromBot = !isPrefetch && String(req.query.bgq || '') === '1';
    const preview = fromBot && req.query.best === '1';
    if (!preview) tgbot.noteContext(req);
    const fromBatch = fromBot && !preview && req.query.batch === '1';
    const priorityPins = !preview && (isPrefetch || fromBatch || (fromBot && req.query.manual === '1'));
    const bgQuality = isPrefetch || fromBot;

    let targetId = req.params.reqId.split('/')[0];
    if (targetId.endsWith('.json')) targetId = targetId.slice(0, -5);
    targetId = targetId.replace(/[.\s]+$/, '');
    const baseUrl = getBaseUrl(req);
    let finalTargetId = targetId;
    let extendedId = /^tt\d+(?::\d+:\d+)?$/.test(targetId) ? targetId : '';
    const isArabic = lang => /^(?:ar|ara|arabic)(?:[-_]|$)/i.test(String(lang || '').trim());
    if (!fromBot) warmEpisodeRating(targetId, addonCfg.tmdbKey);
    async function respond(body, sourcesChecked = false, foundArabic = false) {
        let privateTracks = [];
        if (req.shortId && !bgQuality) {
            res.set('Cache-Control','private, no-store');
            try {
                if (await externalSubs.authorized(req.shortId)) {
                    const tracks = await externalSubs.list({ target: { $in: [targetId, finalTargetId] } });
                    privateTracks = tracks.map(t => ({
                        id: 'external-' + t._id, lang: t.value.lang, title: '📁 ' + t.name,
                        url: baseUrl + '/' + req.shortId + '/external-sub/' + t._id + '.' + t.value.ext
                    }));
                }
            } catch {}
        }
        const hasArabicTrack = track => isArabic(track?.lang) && !/\/stream-ai\.(srt|ass)(?:\?|$)/i.test(track.url || '');
        if (sourcesChecked && extendedId && req.extendedShortId && addonCfg.subdlExtendedEnabled &&
            !foundArabic && !body.subtitles.some(hasArabicTrack) && !privateTracks.some(t => isArabic(t.lang))) {
            const rows = await raceMs(extended.lookup(extendedId, req.extendedShortId, addonCfg).catch(() => []), bgQuality ? 14000 : 11000);
            if (Array.isArray(rows) && rows.length) {
                const counts = new Map();
                const prefix = baseUrl + '/' + req.extendedShortId;
                const pinnedRows = await raceMs(extended.preferred(rows).catch(() => rows), 350);
                for (const item of Array.isArray(pinnedRows) ? pinnedRows : rows) {
                    const ar = item.lang === 'ara';
                    const fmt = item.format;
                    const n = counts.get(fmt) || 0;
                    counts.set(fmt, n + 1);
                    const add = (route, track, kind, language) => {
                        const isPinned = item.pinned && route !== 'raw';
                        const site = extended.SITE;
                        const id = route === 'ai' ? 'nuvio-ai-' + fmt + '-' + track :
                            (route === 'ara' ? 'trans-' + site + '-ara-' : site + '-') + fmt + '-' + track;
                        const url = prefix + '/stream-' + route + '.' + fmt + '?' + new URLSearchParams({
                            url: item.url, id: extended.parseRef(item.url)?.id || targetId, track: String(track), ...(route === 'ai' && srcOf(item) ? { src: srcOf(item) } : {})
                        });
                        body.subtitles.push({ id, url, lang: language, title: id, source: site,
                            rel: item.name, uploader: item.uploader, sdhMeta: item.hearingImpaired,
                            player: playerLabel(item, kind, fmt, track, site, item.playerSourceId),
                            ...(isPinned ? { pinned: true, sourcePinned: true, ...(fromBatch ? { seasonPinned: true } : {}) } : {}) });
                    };
                    if (!fromBot || req.query.download === '1') add('raw', 21 + n, 'raw', item.lang);
                    if (ar) add('ara', 21 + n, 'ar', 'ara');
                    else if (!preview) add('ai', (fmt === 'ass' ? 27 : 21) + n, 'ai', 'ara');
                }
            }
        }
        const araGenerations = new Map();
        body.subtitles = await Promise.all(body.subtitles.map(async entry => {
            const { player, packPin, ...track } = renameTopTrack({ ...entry });
            if (fromBatch && req.query.complete === '1' && (track.pinned || track.sourcePinned) &&
                packPin?.startsWith('season:')) track.seasonPinned = true;
            if (!fromBot) {
                delete track.rel;
                delete track.source;
            }
            if (!bgQuality) {
                const { id, title } = player || track;
                return id ? { ...track, id, title } : track;
            }
            if (fromBot && (req.query.manual === '1' || fromBatch) && track.id.startsWith('nuvio-ai-') && player) {
                track.site = player.site;
                track.sourceLang = player.sourceLang || 'ai';
                track.displayNumber = player.number;
            }
            const download = fromBot && req.query.download === '1' && player;
            const manual = fromBot && (req.query.manual === '1' || fromBatch);
            if (download || manual) {
                const url = new URL(track.url);
                const route = /\/stream-(ara|ai|raw)\.(srt|ass)$/.exec(url.pathname);
                if (route) {
                    if (download) {
                        if (route[1] === 'raw') track.siteNumber = player.number;
                        track.site = player.site;
                        track.sourceId = player.sourceId;
                        if (player.sourceLang) track.sourceLang = player.sourceLang;
                    }
                    if (route[1] !== 'raw') {
                        const label = (route[1] === 'ara' ? 'ARA-' : '') + route[2].toUpperCase();
                        try {
                            const id = url.searchParams.get('id'), trackNum = url.searchParams.get('track');
                            let source = subtitleUrl(url.searchParams.get('url')).href, src = url.searchParams.get('src');
                            if (route[1] === 'ai' && !extended.parseRef(source)) {
                                const index = aiJobs.numberOf(route[2], trackNum) - 1;
                                const replacement = id && await aiSlots.resolve(aiSlotKey(id, route[2], addonCfg), index, source);
                                if (replacement) { source = subtitleUrl(replacement.url).href; src = srcOf(replacement); }
                            }
                            const keys = streamCacheKeys(label, id, source, trackNum, src);
                            let generation = null;
                            if (route[1] === 'ara' && araClear.validId(id)) {
                                if (araClear.blocked(id)) { track.ready = false; return track; }
                                if (!araGenerations.has(id)) araGenerations.set(id, db.araClearGeneration(id));
                                generation = await araGenerations.get(id);
                            }
                            const cached = translationCache[keys.primaryCacheKey] || (!generation && translationCache[keys.legacyUrlCacheKey]);
                            track.ready = cached ? cached.status === 'done' && (route[1] !== 'ai' || cached.complete !== false)
                                && (!generation || cached.araGeneration === generation) : false;
                            if (!cached) {
                                for (const key of new Set(generation ? [keys.primaryCacheKey] : Object.values(keys))) {
                                    const doc = await db.loadDoc('job', key);
                                    if (doc?.content && (!generation || doc.ara?.generation === generation)) {
                                        track.ready = true;
                                        break;
                                    }
                                }
                            }
                        } catch { track.ready = false; }
                    }
                }
            }
            return track;
        }));
        body.subtitles.unshift(...privateTracks);
        return res.json(body);
    }
    try {
        const canReuseList = !preview && req.query.download !== '1';
        const wantsFresh = fromBot && req.query.manual === '1' && req.query.refresh === '1';
        const aiAlways = showAiAlways();
        const legacyListHash = crypto.createHash('md5').update([addonCfg.subdlKey || '', addonCfg.subsourceKey || ''].join('|')).digest('hex').slice(0, 8);
        const listKeyHash = aiAlways ? legacyListHash + ':ai:' + crypto.createHash('sha256')
            .update(JSON.stringify([addonCfg.oscomKey, addonCfg.wyzieKey, slotCacheKey(settings.get('ass_slots')), slotCacheKey(settings.get('srt_slots'))]))
            .digest('hex').slice(0, 16) : legacyListHash;
        const urlPrefix = baseUrl + (configParam ? '/' + configParam : '');
        const lookedUp = new Set();
        const readSaved = async id => {
            if (!canReuseList || wantsFresh || !id || lookedUp.has(id)) return null;
            lookedUp.add(id);
            const saved = await Promise.race([db.loadList(id, listKeyHash), sleep(LIST_READ_MS).then(() => null)]).catch(() => null);
            return saved && saved.v === 1 && (!aiAlways || saved.aiAlways === true) &&
                Array.isArray(saved.subs) && saved.subs.length && saved.subs.every(s => s && typeof s.path === 'string' && s.path.startsWith('/stream-')) ? saved : null;
        };
        const readEpisodeList = async id => {
            const saved = await readSaved(id);
            if (saved || !canReuseList || wantsFresh) return saved;
            return readSaved(await alternateEpisodeListId(id));
        };
        const serveSaved = async saved => {
            finalTargetId = saved.finalTargetId || targetId;
            srcpins.noteRemap(finalTargetId, targetId);
            if (!extendedId && /^tt\d+(?::\d+:\d+)?$/.test(finalTargetId)) extendedId = finalTargetId;
            console.log('[قائمة محفوظة 📦] ' + targetId + ' ⟵ جاهزة من قاعدة التراكات بدون طلب للمواقع' + (isPrefetch ? ' (خلفية)' : ''));
            const pins = priorityPins ? await srcpins.forSeries(finalTargetId) : [];
            const cachedAiPins = aiAlways ? await aiPins.forSeries(finalTargetId) : [];
            const preferred = srcpins.firstSlots(pins).filter(pin => pin.track === 1);
            const matchedPreferred = new Set();
            const counts = new Map();
            const completionSlots = req.query.complete === '1' && fromBatch ? (await loadPinsDoc(finalTargetId)).doc : null;
            const subtitles = saved.subs.map(s => {
                let path = s.path;
                if (targetId !== finalTargetId && /^tt\d+:\d+:\d+$/.test(targetId) && path.includes('.ass?') && !path.includes('&ratingId=')) {
                    path += '&ratingId=' + encodeURIComponent(targetId);
                }
                const track = renameTopTrack({ id: s.id, url: urlPrefix + path, lang: s.lang, title: s.title, player: s.player });
                if (fromBot) {
                    if (s.rel) track.rel = s.rel;
                    if (s.source) track.source = sourceId(s.source);
                }
                const corrected = /\/stream-ara\.(srt|ass)\?/.exec(path);
                if (corrected && completionSlots) {
                    const params = new URL(track.url).searchParams;
                    const entry = completionSlots?.[corrected[1]]?.[Number(params.get('track')) - 1];
                    if (entry?.uploader && entry.url === params.get('url')) track.uploader = entry.uploader;
                }
                if (corrected && pins.length) {
                    const url = new URL(track.url);
                    const site = s.source || /^trans-(.+)-ara-/.exec(track.id)?.[1];
                    const item = { url: url.searchParams.get('url'), _site: site, name: s.rel, _packPin: s.packPin };
                    const matches = pin => pin.kind === corrected[1] && !!site && matchesPackPin(srcpins, { ...pin, strictPack: true }, item);
                    if (fromBot && s.packPin && preferred.some(matches)) track.pinned = true;
                    if (fromBot && pins.some(matches)) track.pinned = true;
                    if (preferred.some(matches)) {
                        matchedPreferred.add(corrected[1]);
                        if (isPrefetch) track.sourcePinned = true;
                        if (fromBatch && req.query.complete === '1' && s.packPin?.startsWith('season:')) track.seasonPinned = true;
                    }
                }
                if (aiAlways && /\/stream-ai\./.test(path)) {
                    const d = aiJobs.fromPath(path);
                    if (d && (s.packPin ? aiPins.firstSlots(cachedAiPins).concat(cachedAiPins) : cachedAiPins).some(p => p.kind === d.ext && matchesPackPin(aiPins, p,
                        { url: d.url, _site: s.source, name: s.rel, lang: s.player?.sourceLang || 'eng', _packPin: s.packPin }))) {
                        track.pinned = track.sourcePinned = true;
                    }
                }
                if (!bgQuality) track.player = savedPlayerLabel(track, counts);
                return track;
            });
            const missingPins = priorityPins && fromBot && saved.pinMeta
                ? preferred.filter(pin => !matchedPreferred.has(pin.kind)).map(pin => pin.kind)
                : [];
            return respond({ subtitles, ...(missingPins.length ? { missingPins } : {}) }, true);
        };
        const savedAtEntry = await readEpisodeList(targetId);
        const validSaved = async saved => {
            if (!saved || !aiAlways) return saved;
            const id = saved.finalTargetId || targetId;
            if (!saved.aiPinMeta || await aiPins.changedSince(id, saved.savedAt)) return false;
            const pins = aiPins.firstSlots(await aiPins.forSeries(id));
            if (!pins.length) return true;
            const tracks = { ass: [], srt: [] };
            for (const sub of saved.subs) {
                const d = aiJobs.fromPath(sub.path);
                if (d) tracks[d.ext].push({ url: d.url, _site: sub.source, name: sub.rel, lang: sub.player?.sourceLang || 'eng', _packPin: sub.packPin });
            }
            const checks = { unavailable: new Set(), checked: new Map(), deadline: Date.now() + ALT_SEARCH_MS };
            const hits = await Promise.all(pins.map(async pin => {
                const original = await findUsableAiPin(pin, tracks[pin.kind], id, addonCfg, checks);
                if (original) return original;
                const receipts = tracks[pin.kind].filter(item => item.lang === pin.lang && pinReceipt(aiPins, pin, item));
                return receipts.length ? aiSlots.findUsablePin(aiSlotKey(id, pin.kind, addonCfg), receipts,
                    { ...addonCfg, targetId: id, label: pin.kind.toUpperCase(), packLang: pin.lang }, checks) : null;
            }));
            return hits.every(Boolean) && !checks.unavailable.size;
        };
        if (await validSaved(savedAtEntry)) return serveSaved(savedAtEntry);
        const needsPinSearch = isPrefetch && (!targetId.startsWith('tt') || (await srcpins.forSeries(targetId)).length > 0);
        let subtitlesData = [];

        let finalType = req.params.type;
        let originalKitsuId = null;
        let originalKitsuEp = null;
        if (targetId.startsWith('cee:')) {
            const ceeInfo = await resolveCeeId(targetId);
            if (ceeInfo.ok && ceeInfo.imdbId) {
                finalTargetId = ceeInfo.type === 'series'
                    ? [ceeInfo.imdbId, ceeInfo.season, ceeInfo.episode].join(':')
                    : ceeInfo.imdbId;
                finalType = ceeInfo.type;
                console.log('[CEE] ' + targetId + ' -> ' + finalTargetId + (ceeInfo.title ? ' (' + ceeInfo.title + ')' : ''));
            } else {
                console.log('[CEE] ' + targetId + ' ما انحل (' + (ceeInfo.reason || 'no-imdb') + ')' + (ceeInfo.title ? ' | ' + ceeInfo.title + ' ' + (ceeInfo.year || '') : ''));
                return respond({ subtitles: [] });
            }
        }
        if (targetId.startsWith('kitsu')) {
            originalKitsuId = targetId.split(':')[1];
            originalKitsuEp = /^\d+$/.test(targetId.split(':')[2] || '') ? targetId.split(':')[2] : null;
            const mapped = await mapKitsuToImdb(targetId);
            if (mapped) {
                finalTargetId = mapped;
                finalType = 'series';
            }
        }
        if (finalTargetId !== targetId) {
            if (!extendedId && /^tt\d+(?::\d+:\d+)?$/.test(finalTargetId)) extendedId = finalTargetId;
            const mappedList = await readEpisodeList(finalTargetId);
            if (await validSaved(mappedList)) return serveSaved(mappedList);
        }
        const ratingId = finalTargetId;
        if (!originalKitsuId && /^tt\d+:\d+:\d+$/.test(finalTargetId)) {
            const alt = await resolveAbsoluteTtId(finalTargetId);
            if (alt) {
                srcpins.noteRemap(alt, finalTargetId);
                finalTargetId = alt;
                finalType = 'series';
                const mappedList = await readSaved(alt);
                if (await validSaved(mappedList)) return serveSaved(mappedList);
            }
        }
        if (/^tt\d+/.test(finalTargetId) && finalType !== 'movie' && finalType !== 'series') {
            finalType = finalTargetId.includes(':') ? 'series' : 'movie';
        }
        let assImdbId = null, assSeason = null, assEpisode = null;
        const idParts = finalTargetId.split(':');
        if (idParts[0] && idParts[0].startsWith('tt')) {
            assImdbId = idParts[0];
            if (idParts.length >= 3) {
                assSeason = idParts[1];
                assEpisode = idParts[2];
            }
        }
        const osUrl = 'https://opensubtitles-v3.strem.io/subtitles/' + finalType + '/' + finalTargetId + '.json';
        logRequestLine(targetId, finalTargetId, finalType, isPrefetch, fromBot);
        let foreignLookupFailed = false;
        const fetchOs = () => filterOsv3(axios.get(osUrl, { timeout: bgQuality ? 6500 : 3800 }), finalTargetId)
            .then(res => (res && res.data && Array.isArray(res.data.subtitles)) ? res.data.subtitles : [])
            .catch(e => {
                foreignLookupFailed = true;
                console.log('[Fetch] OpenSubtitles فشل لـ ' + finalTargetId + ': ' + e.message);
                return [];
            });
        const arabicPromise = getArabicSubsForCorrection({
            imdbId: assImdbId, season: assSeason, episode: assEpisode, type: finalType,
            subdlKey: addonCfg.subdlKey, subsourceKey: addonCfg.subsourceKey,
            isPrefetch: bgQuality, preview, priorityPins, noCache: wantsFresh
        }).catch(err => {
            console.error('[لوغ الفحص] خطأ أثناء جلب الترجمات العربية:', err.message);
            return { srt: [], ass: [], correctorSrt: [], partial: true };
        });
        const hasReady = ar => !!(ar.srt?.length || ar.ass?.length || ar.correctorSrt?.length);
        const osPromise = preview ? [] : aiAlways ? fetchOs() :
            arabicPromise.then(ar => hasReady(ar) ? [] : fetchOs());
        const [arabicSubs, osSubsList] = await Promise.all([arabicPromise, osPromise]);
        if (Array.isArray(osSubsList)) subtitlesData = osSubsList;
        const otherOsAss = subtitlesData.filter(s => {
            if (!s?.url || isEng(s) || isHeHi(s)) return false;
            const lang = String(s.lang || '').toLowerCase();
            return TARGET_LANGS.some(l => lang.startsWith(l)) && isAssSub(s);
        });
        let osClean = [], osHi = [];
        if (subtitlesData.length > 0) {
            const validSubs = subtitlesData.filter(s => {
                const lang = (s.lang || '').toLowerCase();
                return TARGET_LANGS.some(l => lang.startsWith(l));
            });
            const srtOnly = validSubs.filter(s => !isAssSub(s));
            osClean = srtOnly.filter(s => !isHearingImpairedSub(s)).sort(byEng);
            osHi = srtOnly.filter(s => isHearingImpairedSub(s)).sort(byEng);
        }
        const hasReadyArabic = hasReady(arabicSubs);
        const skipForeignExt = preview || (hasReadyArabic && !aiAlways);
        const priSubs = skipForeignExt ? [] : await getHebHindiSubs({
            type: finalType, targetId: finalTargetId,
            imdbId: assImdbId, season: assSeason, episode: assEpisode,
            osList: subtitlesData,
            subdlKey: addonCfg.subdlKey, subsourceKey: addonCfg.subsourceKey,
            want: WANTED_TRACKS
        }).catch(() => { foreignLookupFailed = true; return []; });
        const hebrewSubs = priSubs.filter(sub => srcOf(sub) === 'he');
        const osEnglish = subtitlesData.filter(isEng).map(sub => sub._source || sub._site ? sub : {
            ...sub, _source: isAssSub(sub) ? 'opensubtitles' : aiSourceSite(sub) || 'opensubtitles'
        });
        const osPools = englishAiPools(osEnglish);
        const managedPins = aiAlways && !preview ? aiPins.firstSlots(await aiPins.forSeries(finalTargetId)) : [];
        const pinnedEnglish = site => managedPins.some(pin => pin.site === site && pin.lang === 'eng');
        let subdlSubs = [], subsourceSubs = [];
        const extSubs = [];
        const needExternal = !skipForeignExt && hebrewSubs.length + osClean.filter(isEng).length < WANTED_TRACKS;
        if (needExternal || pinnedEnglish('subdl') || pinnedEnglish(TSUBDL) || pinnedEnglish('subsource')) {
            const safe = run => Promise.resolve().then(run).catch(() => { foreignLookupFailed = true; return []; });
            [subdlSubs, subsourceSubs] = await Promise.all([
                !needExternal && !pinnedEnglish('subdl') && !pinnedEnglish(TSUBDL) ? [] : safe(() => (!needExternal && !pinnedEnglish('subdl') ? getTSubDL : getSubDL)({ imdbId: assImdbId, season: assSeason, episode: assEpisode, apiKey: addonCfg.subdlKey })),
                !needExternal && !pinnedEnglish('subsource') ? [] : safe(() => getSubSource({ imdbId: assImdbId, season: assSeason, episode: assEpisode, apiKey: addonCfg.subsourceKey, language: 'english' }))
            ]);
        }
        if (needExternal) {
            for (let i = 0; i < Math.max(subdlSubs.length, subsourceSubs.length); i++) {
                for (const sub of [subdlSubs[i], subsourceSubs[i]]) {
                    if (sub && !isAssSub(sub) && !isHeHi(sub)) extSubs.push(sub);
                }
            }
        }
        const extClean = extSubs.filter(s => !s.hearingImpaired);
        const extHi = extSubs.filter(s => s.hearingImpaired);
        const english = {
            srt: [...osPools.srt.filter(s => !isHearingImpairedSub(s)), ...englishAiPools(extClean).srt,
                ...osPools.srt.filter(isHearingImpairedSub), ...englishAiPools(extHi).srt],
            ass: osPools.ass
        };
        const otherSrt = [...osClean, ...extClean, ...osHi, ...extHi].filter(s => !isEng(s) && !isHeHi(s));
        const hindiSubs = priSubs.filter(sub => srcOf(sub) === 'hi');
        const transSubs = [];
        const streamRawSrt = configParam ? '/' + configParam + '/stream-raw.srt' : '/stream-raw.srt';
        const streamRawAss = configParam ? '/' + configParam + '/stream-raw.ass' : '/stream-raw.ass';
        const streamAraSrt = configParam ? '/' + configParam + '/stream-ara.srt' : '/stream-ara.srt';
        const streamAraAss = configParam ? '/' + configParam + '/stream-ara.ass' : '/stream-ara.ass';
        const streamPathSrt = configParam ? '/' + configParam + '/stream-ai.srt' : '/stream-ai.srt';
        const streamPathAss = configParam ? '/' + configParam + '/stream-ai.ass' : '/stream-ai.ass';
        let extraParams = '&id=' + finalTargetId;
        if (ratingId !== finalTargetId) extraParams += '&ratingId=' + encodeURIComponent(ratingId);
        if (originalKitsuId) extraParams += '&kitsu=' + originalKitsuId + (originalKitsuEp ? '&kep=' + originalKitsuEp : '');
        const readyNamer = makeReadyNamer();
        const readyAssList = (arabicSubs.ass || []).slice(0, READY_ASS_MAX);
        if (readyAssList.length > 0) {
            const assSiteCounters = {};
            for (let i = 0; i < readyAssList.length; i++) {
                const sub = readyAssList[i];
                const srcLabel = getSourceLabel(sub._source);
                assSiteCounters[srcLabel] = (assSiteCounters[srcLabel] || 0) + 1;
                const siteIdx = assSiteCounters[srcLabel];
                const readyName = readyNamer(sub, srcLabel, 'ass', siteIdx);
                transSubs.push({
                    id: readyName,
                    player: playerLabel(sub, 'raw', 'ass', siteIdx, srcLabel),
                    url: baseUrl + streamRawAss + '?url=' + encodeURIComponent(sub.url) + '&track=' + (i + 1) + extraParams,
                    lang: 'ara',
                    title: sourceTrackName(readyName, TSUBDL_LABEL),
                    ...(fromBot ? { rel: nameOf(sub) } : {})
                });
            }
        }
        if (arabicSubs.srt && arabicSubs.srt.length > 0) {
            const srtSiteCounters = {};
            for (let i = 0; i < arabicSubs.srt.length; i++) {
                const sub = arabicSubs.srt[i];
                const srcLabel = getSourceLabel(sub._source);
                srtSiteCounters[srcLabel] = (srtSiteCounters[srcLabel] || 0) + 1;
                const siteIdx = srtSiteCounters[srcLabel];
                const readyName = readyNamer(sub, srcLabel, 'srt', siteIdx);
                transSubs.push({
                    id: readyName,
                    player: playerLabel(sub, 'raw', 'srt', siteIdx, srcLabel),
                    url: baseUrl + streamRawSrt + '?url=' + encodeURIComponent(sub.url) + '&track=' + (i + 1) + extraParams,
                    lang: 'ara',
                    title: sourceTrackName(readyName, TSUBDL_LABEL),
                    ...(fromBot ? { rel: nameOf(sub) } : {})
                });
            }
        }
        const initialCorrSrtList = (arabicSubs.correctorSrt && arabicSubs.correctorSrt.length > 0)
            ? arabicSubs.correctorSrt
            : (arabicSubs.srt || []);
        const { pinnedSrt: corrSrtList, pinnedAss: corrAssList } = preview
            ? { pinnedSrt: initialCorrSrtList, pinnedAss: arabicSubs.ass || [] }
            : await resolvePinnedCorrectorTracks(finalTargetId, initialCorrSrtList, arabicSubs.pinnedAss || arabicSubs.ass || [], isPrefetch && !needsPinSearch);
        if (!preview) {
            persistRawTracks(finalTargetId, corrSrtList, addonCfg.subsourceKey, 'srt', addonCfg.subdlKey).catch(() => {});
            persistRawTracks(finalTargetId, corrAssList, addonCfg.subsourceKey, 'ass', addonCfg.subdlKey).catch(() => {});
        }
        const botPins = priorityPins && fromBot ? await srcpins.forSeries(finalTargetId) : [];
        const isPinnedForBot = (kind, item) => !!(item._site || item._source) &&
            (botPins.some(pin => pin.kind === kind && srcpins.matches({ ...pin, strictPack: true }, item)) ||
             srcpins.firstSlots(botPins).some(pin => pin.kind === kind && pinReceipt(srcpins, pin, item)));
        if (corrSrtList.length > 0) {
            const maxAraSrt = Math.min(4, corrSrtList.length);
            for (let i = 0; i < maxAraSrt; i++) {
                const corrName = 'trans-' + getSourceLabel(corrSrtList[i]._site || corrSrtList[i]._source) + '-ara-srt-' + (i + 1);
                transSubs.push({
                    id: sourceTrackName(corrName, TSUBDL),
                    player: playerLabel(corrSrtList[i], 'ar', 'srt', i + 1),
                    url: baseUrl + streamAraSrt + '?url=' + encodeURIComponent(corrSrtList[i].url) + '&track=' + (i + 1) + extraParams,
                    lang: 'ara',
                    title: corrName,
                    ...(preview ? { sdhMeta: corrSrtList[i]._sdhMeta ?? corrSrtList[i].hearingImpaired === true, uploader: corrSrtList[i].uploader } : fromBatch && req.query.complete === '1' ? { uploader: sourceUploader(corrSrtList[i]) } : {}),
                    rel: nameOf(corrSrtList[i], preview ? 1000 : 200), source: sourceId(corrSrtList[i]._site || corrSrtList[i]._source),
                    ...(corrSrtList[i]._packPin ? { packPin: corrSrtList[i]._packPin } : {}),
                    ...(isPinnedForBot('srt', corrSrtList[i]) ? { pinned: true } : {}),
                    ...(isPrefetch && matchesPackPin(srcpins, arabicSubs.preferred?.srt, corrSrtList[i]) ? { sourcePinned: true } : {})
                });
            }
        }
        if (corrAssList.length > 0) {
            const maxAraAss = Math.min(4, corrAssList.length);
            for (let i = 0; i < maxAraAss; i++) {
                const corrName = 'trans-' + getSourceLabel(corrAssList[i]._site || corrAssList[i]._source) + '-ara-ass-' + (i + 1);
                transSubs.push({
                    id: sourceTrackName(corrName, TSUBDL),
                    player: playerLabel(corrAssList[i], 'ar', 'ass', i + 1),
                    url: baseUrl + streamAraAss + '?url=' + encodeURIComponent(corrAssList[i].url) + '&track=' + (i + 1) + extraParams,
                    lang: 'ara',
                    title: corrName,
                    ...(preview ? { sdhMeta: corrAssList[i]._sdhMeta ?? corrAssList[i].hearingImpaired === true, uploader: corrAssList[i].uploader } : fromBatch && req.query.complete === '1' ? { uploader: sourceUploader(corrAssList[i]) } : {}),
                    rel: nameOf(corrAssList[i], preview ? 1000 : 200), source: sourceId(corrAssList[i]._site || corrAssList[i]._source),
                    ...(corrAssList[i]._packPin ? { packPin: corrAssList[i]._packPin } : {}),
                    ...(isPinnedForBot('ass', corrAssList[i]) ? { pinned: true } : {}),
                    ...(isPrefetch && matchesPackPin(srcpins, arabicSubs.preferred?.ass, corrAssList[i]) ? { sourcePinned: true } : {})
                });
            }
        }
        const hasArabic = !aiAlways && ((arabicSubs.srt || []).length > 0 || (arabicSubs.ass || []).length > 0 || (arabicSubs.correctorSrt || []).length > 0 || corrSrtList.length > 0 || corrAssList.length > 0);
        const pools = { ass: [...english.ass, ...otherOsAss], srt: [...hebrewSubs, ...english.srt, ...otherSrt, ...hindiSubs] };
        const unavailable = { ass: new Set(), srt: new Set() };
        const makeChecks = (ext, deadline, retry) => ({ unavailable: unavailable[ext], checked: new Map(), deadline, retry });
        const epForPin = parseEpInfoFromTargetId(finalTargetId);
        const extraPinPacks = new Map(), pinOwners = new Map();
        function officialPinPacks(pin, scope, keepPack) {
            const lang = { eng: 'EN', heb: 'HE', hin: 'HI' }[pin.lang];
            if (!lang || !addonCfg.subdlKey) return Promise.resolve([]);
            return require('./sources/subdl').fetchOfficial({ imdbId: assImdbId, ...scope, isSeries: true,
                key: addonCfg.subdlKey, wanted: [lang], includePacks: true, keepPack });
        }
        const aiPinResolution = managedPins.length && epForPin ? pinContinuity.createResolution(aiPins, { ...epForPin, imdbId: assImdbId }, {
            async originRows(pin, origin) {
                const id = { imdbId: assImdbId, ...origin, type: finalType, isSeries: true };
                const langs = { eng: 'EN', heb: 'HE', hin: 'HI' };
                const lang = langs[pin.lang];
                if (pin.site === 'subdl' && lang) return officialPinPacks(pin, origin,
                    row => aiPins.packOf(row.url) === (pin.origin?.id || pin.pack || pin.rescuePack));
                if (pin.site === TSUBDL && lang && addonCfg.subdlKey) return getTSubDL({ ...id, apiKey: addonCfg.subdlKey, languages: [lang] });
                if (pin.site === 'subsource' && lang && addonCfg.subsourceKey) return getSubSource({
                    ...id, apiKey: addonCfg.subsourceKey, language: { EN: 'english', HE: 'hebrew', HI: 'hindi' }[lang]
                });
                if (pin.site === 'os_legacy' && pin.lang === 'eng') return fetchLegacyApiEnglish(id.imdbId, id.season, id.episode, new Set([pin.kind]));
                if (/^(?:os|opensubtitles)/.test(pin.site) && pin.lang === 'eng') return getOpenSubtitlesEnglish(id);
                return [];
            },
            async completeOwner(row) {
                const known = pinContinuity.ownerOf(row);
                if (known || aiSourceSite(row) !== 'subsource' || !addonCfg.subsourceKey) return known;
                const id = aiPins.packOf(row.url);
                if (pinOwners.size >= 4 && !pinOwners.has(id)) return '';
                if (!pinOwners.has(id)) pinOwners.set(id, require('./sources/subsource').coverageUploader(id, addonCfg.subsourceKey)
                    .then(uploader => pinContinuity.ownerOf({ uploader }), () => ''));
                return pinOwners.get(id);
            }
        }) : null;
        async function verifyPins(pins, deadline, candidatePools = pools, retry = false) {
            const checks = { ass: makeChecks('ass', deadline, retry), srt: makeChecks('srt', deadline, retry) };
            return (await Promise.all(pins.map(async pin => {
                let item = await findUsableAiPin(pin, candidatePools[pin.kind], finalTargetId, addonCfg, checks[pin.kind]);
                if (!item && aiPinResolution && pinContinuity.canContinue(pin, epForPin) && !hasArabic && Date.now() < deadline) {
                    let extra = [];
                    if (pin.site === 'subdl' && !candidatePools[pin.kind].some(row => aiSourceSite(row) === pin.site && row._pinScope?.from == null && row._pinScope)) {
                        if (!extraPinPacks.has(pin.lang)) extraPinPacks.set(pin.lang, officialPinPacks(pin, epForPin, () => true).catch(() => []));
                        const rows = await raceMs(extraPinPacks.get(pin.lang), deadline - Date.now());
                        if (Array.isArray(rows)) extra = rows;
                    }
                    const candidates = [...candidatePools[pin.kind], ...candidatePools[pin.kind === 'srt' ? 'ass' : 'srt'], ...extra]
                        .map(aiPinItem).filter(row => !managedPins.some(other => other !== pin && other.kind === pin.kind && aiPins.matches(other, row)));
                    const remaining = () => deadline - Date.now();
                    const waitForRow = skipExact => raceMs(aiPinResolution.resolve(pin, candidates, skipExact), remaining());
                    const verify = async row => {
                        if (!row?.url || remaining() <= 0) return null;
                        const verified = await aiSlots.findUsablePin(aiSlotKey(finalTargetId, pin.kind, addonCfg), [row],
                            { ...addonCfg, targetId: finalTargetId, label: pin.kind.toUpperCase(), packLang: pin.lang,
                                strictPinSeason: pinContinuity.requireExplicitSeason(aiPins, pin, row, epForPin) },
                            { unavailable: new Set(), checked: new Map(), deadline });
                        return verified ? { ...verified, _packPin: pinContinuity.receipt(pin, verified, aiPins) } : null;
                    };
                    const row = await waitForRow(false);
                    item = await verify(row);
                    if (!item && row?.url && pinContinuity.exactOrigin(aiPins, pin, row) && remaining() > 0) {
                        item = await verify(await waitForRow(true));
                    }
                }
                if (item?._packPin?.startsWith('season:')) {
                    if (!showAiAlways() ||
                        !aiPins.firstSlots(await aiPins.forSeries(finalTargetId)).some(active => aiPins.tokenOf(active) === aiPins.tokenOf(pin))) return null;
                    aiPinResolution?.confirm(pin, item);
                }
                return item ? { ...item, ext: pin.kind } : null;
            }))).filter(Boolean);
        }
        async function selectAiTracks(verified) {
            const selected = {};
            const missing = [];
            for (const ext of ['srt', 'ass']) {
                const pins = managedPins.filter(pin => pin.kind === ext);
                const items = verified.filter(item => item.ext === ext);
                const rest = pins.length ? pools[ext].map(aiPinItem).filter(item => !pins.some(pin => aiPins.matches(pin, item))) : [];
                const rescued = items.filter(item => item._packPin);
                const restWithoutRescued = rescued.length ? rest.filter(item => !rescued.some(r => r.url === item.url)) : rest;
                const { placed } = aiPins.applyPins([...items, ...restWithoutRescued], pins, ext,
                    (pin, item) => pinContinuity.originalMatch(aiPins, pin, item, epForPin) || pinReceipt(aiPins, pin, item));
                const tracks = !preview && !hasArabic && pools[ext].length
                    ? await aiSlots.list(aiSlotKey(finalTargetId, ext, addonCfg), pools[ext], placed, unavailable[ext], { ordered: true }) : [];
                const urls = new Set(tracks.filter(Boolean).map(item => item.url));
                const available = placed.filter(p => urls.has(p.item.url));
                const found = new Set(available.map(p => p.pin));
                missing.push(...pins.filter(pin => !found.has(pin)));
                selected[ext] = { tracks, pinned: new Set(available.map(p => p.item.url)),
                    receipts: new Map(available.filter(p => p.item._packPin).map(p => [p.item.url, p.item._packPin])) };
            }
            return { selected, missing };
        }
        const pinPools = { srt: pools.srt.slice(), ass: pools.ass.slice() };
        if (pinnedEnglish('subdl') || pinnedEnglish(TSUBDL) || pinnedEnglish('subsource')) {
            const extra = englishAiPools(subdlSubs, subsourceSubs);
            pinPools.ass.push(...extra.ass);
            if (!needExternal) pinPools.srt.push(...extra.srt);
        }
        const verified = await verifyPins(managedPins, Date.now() + ALT_SEARCH_MS, pinPools);
        appendRecovered(verified);
        if (!preview && !hasArabic) {
            const formats = new Set((await Promise.all(['srt', 'ass'].map(async ext => {
                const inputs = ext === 'srt' ? [...hebrewSubs, ...english.srt] : english.ass;
                const count = await aiSlots.availableCount(aiSlotKey(finalTargetId, ext, addonCfg), inputs, unavailable[ext]);
                const legacyPin = managedPins.some(pin => pin.kind === ext && pin.site === 'os_legacy' &&
                    !verified.some(item => item.ext === ext && aiPins.matches(pin, item)));
                return count < WANTED_TRACKS || legacyPin ? ext : null;
            }))).filter(Boolean));
            if (formats.size) {
                const rows = await fetchLegacyApiEnglish(assImdbId, assSeason, assEpisode, formats).catch(() => {
                    foreignLookupFailed = true;
                    return [];
                });
                const legacy = englishAiPools(rows);
                pools.srt.splice(hebrewSubs.length + english.srt.length, 0, ...legacy.srt);
                pools.ass.splice(english.ass.length, 0, ...legacy.ass);
                const legacyPins = managedPins.filter(pin => legacy[pin.kind].some(item => aiPins.matches(pin, aiPinItem(item))) &&
                    !verified.some(item => item.ext === pin.kind && aiPins.matches(pin, item)));
                if (legacyPins.length) verified.push(...await verifyPins(legacyPins, Date.now() + ALT_SEARCH_MS, legacy));
            }
        }
        let { selected, missing: aiMissing } = await selectAiTracks(verified);
        function appendRecovered(items) {
            for (const item of items) {
                unavailable[item.ext].delete(item.url);
                const pool = pools[item.ext];
                if (!pool.some(s => s.url === item.url)) pool.push(item);
            }
        }
        if (aiMissing.length && bgQuality && !preview) {
            const recovered = [];
            const jobKey = [finalTargetId, listKeyHash, ...aiMissing.map(aiPins.tokenOf)].join('|');
            const candidates = await retryAiPin(jobKey, aiMissing, async (wanted, ms) => {
                if (ms <= 0 || !showAiAlways()) return [];
                const deadline = Date.now() + ms;
                console.log('[AI تثبيت] إعادة جلب ' + finalTargetId + ' | ' + [...new Set(wanted.map(p => p.site))].join(', '));
                const id = { imdbId: assImdbId, season: assSeason, episode: assEpisode, type: finalType };
                const opts = { ...id, targetId: finalTargetId, subdlKey: addonCfg.subdlKey, subsourceKey: addonCfg.subsourceKey };
                let os;
                const readOs = () => os ||= filterOsv3(axios.get(osUrl, { timeout: 6500 }), finalTargetId).then(r => r.data?.subtitles || []).catch(() => []);
                const requests = [];
                for (const { site, lang } of new Map(wanted.map(p => [p.site + '|' + p.lang, p])).values()) {
                    if (lang === 'heb' || lang === 'hin') requests.push(getHebHindiPinSources(opts, site, lang, readOs));
                    else if (site === 'subdl') requests.push(getSubDL({ ...id, apiKey: addonCfg.subdlKey }));
                    else if (site === TSUBDL && !wanted.some(p => p.site === 'subdl' && p.lang === lang)) requests.push(getTSubDL({ ...id, apiKey: addonCfg.subdlKey }));
                    else if (site === 'subsource') requests.push(getSubSource({ ...id, apiKey: addonCfg.subsourceKey, language: 'english' }));
                    else if (site === 'os_legacy') {
                        const formats = new Set(wanted.filter(p => p.site === site && p.lang === lang).map(p => p.kind));
                        requests.push(fetchLegacyApiEnglish(id.imdbId, id.season, id.episode, formats));
                    } else if (/^(?:os|opensubtitles)/.test(site)) requests.push(readOs(),
                        getOpenSubtitlesEnglish({ ...id, sharedOsPromise: readOs() }));
                }
                const result = await raceMs(Promise.allSettled(requests), ms);
                if (result === ALT_TIMEOUT) return [];
                const fresh = { ass: [], srt: [] };
                for (const item of result.flatMap(r => r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : [])) {
                    if (!item?.url) continue;
                    const ext = item.format === 'ass' || item.format === 'ssa' ||
                        assExtRe.test(item.subtitleFileName || item.name || '') || assExtRe.test(item.url) ? 'ass' : 'srt';
                    fresh[ext].push(item);
                }
                const verifiedNow = await verifyPins(wanted, deadline, fresh, true);
                if (!verifiedNow.length) return [];
                appendRecovered(verifiedNow);
                const attempt = await selectAiTracks([...verified, ...recovered, ...verifiedNow]);
                const usable = verifiedNow.filter(item => attempt.selected[item.ext].pinned.has(item.url));
                recovered.push(...usable);
                return usable;
            }, (pin, item) => pin.kind === item.ext && (pinContinuity.originalMatch(aiPins, pin, item, epForPin) || pinReceipt(aiPins, pin, item)), {
                start: pinSearchStarted, priority: priorityPins,
                async recover(remaining, wait) {
                    const eligible = remaining.filter(pin => pinPack.opposite(pin));
                    if (!eligible.length || hasArabic || !addonCfg.subdlKey || assSeason == null || assEpisode == null || !showAiAlways()) return [];
                    await wait(pinPack.WAIT_MS);
                    if (!showAiAlways()) return [];
                    const activeTokens = new Set(aiPins.firstSlots(await aiPins.forSeries(finalTargetId)).map(aiPins.tokenOf));
                    const deadline = Date.now() + ALT_SEARCH_MS;
                    const hits = await pinPack.fetchOppositePacks(eligible.filter(p => activeTokens.has(aiPins.tokenOf(p))), {
                        imdbId: assImdbId, season: assSeason, episode: assEpisode, subdlKey: addonCfg.subdlKey,
                        pinStore: aiPins, within: raceMs, timeout: ALT_SEARCH_MS, packFor: aiPinResolution?.packFor,
                        async validate(row, pin, strictPinSeason) {
                            const item = aiPinItem(row);
                            if (item.lang !== pin.lang || managedPins.some(other => other !== pin &&
                                other.kind === pin.kind && aiPins.matches(other, item))) return null;
                            const check = { unavailable: new Set(), checked: new Map(),
                                deadline: Math.min(deadline, Date.now() + ALT_ITEM_TIMEOUT_MS) };
                            const hit = await aiSlots.findUsablePin(aiSlotKey(finalTargetId, pin.kind, addonCfg), [item],
                                { ...addonCfg, targetId: finalTargetId, label: pin.kind.toUpperCase(), packLang: pin.lang, strictPinSeason }, check);
                            return hit && { ...hit, ext: pin.kind };
                        }
                    });
                    let accepted = hits;
                    if (hits.some(hit => hit.item._packPin?.startsWith('season:'))) {
                        if (!showAiAlways()) return [];
                        const active = new Set(aiPins.firstSlots(await aiPins.forSeries(finalTargetId)).map(aiPins.tokenOf));
                        accepted = hits.filter(hit => active.has(aiPins.tokenOf(hit.pin)));
                    }
                    const items = accepted.map(hit => hit.item);
                    appendRecovered(items);
                    recovered.push(...items);
                    return accepted;
                }
            });
            appendRecovered(candidates);
            if (candidates.length) ({ selected, missing: aiMissing } = await selectAiTracks([...verified, ...candidates]));
            if (aiMissing.length && showAiAlways()) {
                const current = new Set(aiPins.firstSlots(await aiPins.forSeries(finalTargetId)).map(aiPins.tokenOf));
                for (const pin of aiMissing) if (current.has(aiPins.tokenOf(pin))) {
                    void notify.aiMissingPin({ id: finalTargetId, pin }).catch(() => {});
                }
            }
        }
        const markPinned = (sub, ext) => selected[ext].pinned.has(sub.url)
            ? { pinned: true, sourcePinned: true, ...(selected[ext].receipts.has(sub.url) ? { packPin: selected[ext].receipts.get(sub.url) } : {}) } : {};
        const srtSubs = selected.srt.tracks;
        if (srtSubs.length) {
            for (let i = 0; i < srtSubs.length; i++) {
                const sub = srtSubs[i];
                if (!sub) continue;
                transSubs.push({
                    id: 'nuvio-ai-srt-' + (i + 1),
                    player: playerLabel(sub, 'ai', 'srt', i + 1),
                    ...markPinned(sub, 'srt'), rel: aiPinItem(sub).name, source: aiSourceSite(sub),
                    url: baseUrl + streamPathSrt + '?url=' + encodeURIComponent(sub.url) + '&track=' + (i + 1) + extraParams + srcParam(sub),
                    lang: 'ara',
                    title: 'Nuvio AI SRT ' + (i + 1) + ' (Sync ' + String.fromCharCode(65 + i) + ')'
                });
            }
        }
        const slots = selected.ass.tracks;
        if (slots.length) {
            for (let i = 0; i < slots.length; i++) {
                const sub = slots[i];
                if (!sub) continue;
                transSubs.push({
                    id: 'nuvio-ai-ass-' + (i + 1),
                    player: playerLabel(sub, 'ai', 'ass', i + 1),
                    ...markPinned(sub, 'ass'), rel: aiPinItem(sub).name, source: aiSourceSite(sub),
                    url: baseUrl + streamPathAss + '?url=' + encodeURIComponent(sub.url) + '&track=' + (i + 7) + extraParams,
                    lang: 'ara',
                    title: 'Nuvio AI ASS ' + (i + 1) + ' (Sync ' + String.fromCharCode(65 + i) + ')'
                });
            }
        }
        logSiteSummary({ arabicSubs, corrSrtList, corrAssList, osClean, osHi,
            assOnly: pools.ass.filter(s => !['subdl', TSUBDL, 'subsource'].includes(aiSourceSite(s))), subdlSubs, subsourceSubs });
        const liveOpen = !isPrefetch && !fromBot;
        const pinGap = liveOpen && Array.isArray(arabicSubs.pinMissing) && arabicSubs.pinMissing.length > 0;
        const savesList = canReuseList && !pinGap && !(foreignLookupFailed && !hasArabic) && !aiMissing.length && (!aiAlways || transSubs.some(s => /^nuvio-ai-/.test(s.id)));
        if (savesList && !arabicSubs.partial && transSubs.length > 0) {
            const stored = [];
            for (const s of transSubs) {
                if (!s || typeof s.url !== 'string' || !s.url.startsWith(urlPrefix + '/stream-')) { stored.length = 0; break; }
                stored.push({ id: s.id, lang: s.lang, title: s.title, player: s.player, rel: s.rel, source: s.source, ...(s.packPin ? { packPin: s.packPin } : {}), path: s.url.slice(urlPrefix.length) });
            }
            if (stored.length) {
                db.saveList(targetId, listKeyHash, finalTargetId, { v: 1, aiAlways, pinMeta: true, aiPinMeta: true, subs: stored })
                    .then(ok => { if (ok) console.log('[قائمة محفوظة 💾] ' + targetId + ' ⟵ ' + stored.length + ' مسار (' + db.LISTS_TTL_DAYS + ' يوم)'); })
                    .catch(() => {});
            }
        }
        const missingPins = priorityPins && fromBot
            ? [...new Set((arabicSubs.pinMissing || []).filter(pin => pin.track === 1).map(pin => pin.kind))]
            : [];
        return respond({ subtitles: transSubs, ...(missingPins.length ? { missingPins } : {}) }, true,
            hasReadyArabic || subtitlesData.some(sub => sub?.url && isArabic(sub.lang)));
    } catch (err) {
        console.error('[Subtitles Error] ' + targetId + ' - ' + err.message);
        return respond({ subtitles: [] });
    }
});

const BADGE_DEFAULT = { len: 120, fractions: [.5] };
const BADGE_TV = { len: 240, fractions: [.5, .8] };
const TV_UA = /Windows NT 10\.0.*Chrome\/\d+/i;
function isTvPlayer(req) {
    const ua = String(req && req.headers && req.headers['user-agent'] || '');
    if (!ua || /^Nuvio\//i.test(ua)) return false;
    const raw = String(process.env.EPISODE_RATING_TV_UA || '').trim();
    if (/^(off|0)$/i.test(raw)) return false;
    if (!raw) return TV_UA.test(ua);
    try { return new RegExp(raw, 'i').test(ua); } catch { return false; }
}
function badgeStarts(duration, plan) {
    const fit = [60, ...plan.fractions.map(f => Math.floor(duration * f))].filter(t => t + plan.len <= duration);
    return fit.filter((t, i) => i === fit.length - 1 || t + plan.len <= fit[i + 1]);
}

function addEpisodeBadge(body, info, trace, plan = BADGE_DEFAULT) {
    if (!info || typeof body !== 'string' || body.includes(',NuvioIMDb,')) return body;
    const section = /^\[Events\][^\S\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/im.exec(body);
    if (!section) return body;
    const format = /^Format:[ \t]*(.+)/im.exec(section[1]);
    if (!format) return body;
    const fields = format[1].trim().toLowerCase().split(/\s*,\s*/);
    if (fields.at(-1) !== 'text' || !['start','end','layer','style','name'].every(k => fields.includes(k))) return body;
    const endIndex = fields.indexOf('end');
    let last = 0;
    for (const line of section[1].matchAll(/^Dialogue:[ \t]*(.+)/gim)) {
        const end = line[1].split(',', endIndex + 1)[endIndex]?.trim();
        const t = /^(\d+):(\d\d):(\d\d(?:\.\d+)?)$/.exec(end || '');
        if (t) last = Math.max(last, +t[1] * 3600 + +t[2] * 60 + +t[3]);
    }
    if (!last) return body;
    const starts = badgeStarts(last, plan);
    if (!starts.length) return body;
    const resX = Number(/^PlayResX:\s*(\d+)/im.exec(body)?.[1]);
    const resY = Number(/^PlayResY:\s*(\d+)/im.exec(body)?.[1]);
    const w = resX || (resY === 1024 ? 1280 : resY * 4 / 3) || 384;
    const h = resY || (resX === 1280 ? 1024 : resX * .75) || 288;
    const x = Math.round(w * .05), y = Math.round(h * .05), size = Math.max(1, Math.round(h * .04));
    const boxW = Math.round(size * 2.55);
    const pos = (dx, dy) => '\\an7\\pos(' + (x + Math.round(dx)) + ',' + (y + Math.round(dy)) + ')';
    const base = '\\r\\fnArial\\fscx100\\fscy100\\fsp0\\frz0\\i0\\u0\\s0\\alpha&H00&';
    const shade = '\\3c&H000000&\\4c&H000000&\\bord' + (size * .035).toFixed(2) + '\\shad' + (size * .055).toFixed(2);
    const votes = info.votes >= 1e6 ? Math.floor(info.votes / 1e6) + 'm' : info.votes >= 1000 ? Math.floor(info.votes / 1000) + 'k' : String(info.votes);
    const texts = process.env.EPISODE_RATING_BOX === '1' ? [
        '{' + base + pos(0,0) + '\\bord0\\shad0\\1c&H18C8F5&\\p1}m 0 0 l ' + boxW + ' 0 ' + boxW + ' ' + size + ' 0 ' + size,
        '{' + base + pos(size*.17,0) + '\\b1\\bord0\\shad0\\1c&H000000&\\fs' + size + '}IMDb',
        '{' + base + pos(boxW+size*.24,0) + shade + '\\1c&HFFFFFF&\\b1\\fs' + size + '}' + info.score.toFixed(1) +
        (info.votes ? '{\\fs' + Math.round(size*.8) + '}\\h\\h' + votes : '')
    ] : [
        '{' + base + pos(0,0) + shade + '\\q2\\b1\\fs' + size + '\\1c&H18C8F5&}IMDb {\\1c&HFFFFFF&}' + info.score.toFixed(1) +
        (info.votes ? '{\\fs' + Math.round(size*.8) + '} ' + votes : '')
    ];
    const time = n => Math.floor(n/3600) + ':' + String(Math.floor(n/60)%60).padStart(2,'0') + ':' + String(n%60).padStart(2,'0') + '.00';
    const rows = [];
    for (const t of starts) {
        texts.forEach((text,i) => {
            const event = { layer: i ? 101 : 100, start: time(t), end: time(t+plan.len), style: 'Default', name:'NuvioIMDb', text };
            rows.push('Dialogue: ' + fields.map(k => event[k] ?? (k.startsWith('margin') ? '0' : '')).join(','));
        });
    }
    trace.windows = starts.map(t => time(t) + '–' + time(t + plan.len));
    const at = section.index + section[0].length;
    const nl = body.includes('\r\n') ? '\r\n' : '\n';
    return body.slice(0,at) + nl + rows.join(nl) + nl + body.slice(at);
}

const SRT_BADGE_MARK = '<font color="#F5C818"><b>IMDb</b></font>';

function srtBadgeScale() {
    const raw = process.env.EPISODE_RATING_SRT_SCALE;
    const n = raw === undefined || raw === '' ? 67 : Number(raw);
    return Number.isFinite(n) && n >= 30 && n < 100 ? Math.round(n) : 0;
}

function addEpisodeBadgeSrt(body, info, trace, plan = BADGE_DEFAULT) {
    if (!info || typeof body !== 'string' || body.includes(SRT_BADGE_MARK)) return body;
    const bom = body.startsWith('\uFEFF') ? '\uFEFF' : '';
    const nl = body.includes('\r\n') ? '\r\n' : '\n';
    const timing = /^\s*(\d+):(\d\d):(\d\d)[,.](\d{1,3})\s*-->\s*(\d+):(\d\d):(\d\d)[,.](\d{1,3})/;
    const secs = (h, m, sec, ms) => +h * 3600 + +m * 60 + +sec + +('0.' + ms.padEnd(3, '0'));
    const cues = [];
    let last = 0;
    for (const raw of body.replace(/^\uFEFF/, '').split(/\r?\n[ \t]*\r?\n/)) {
        const lines = raw.replace(/^[\r\n]+|[\r\n]+$/g, '').split(/\r?\n/);
        const at = /^\s*\d+\s*$/.test(lines[0]) ? 1 : 0;
        const m = timing.exec(lines[at] || '');
        if (!m) { if (lines.join('').trim()) return body; continue; }
        const start = secs(m[1], m[2], m[3], m[4]), end = secs(m[5], m[6], m[7], m[8]);
        last = Math.max(last, end);
        cues.push({ start, lines: lines.slice(at) });
    }
    if (!cues.length || !last) return body;
    const starts = badgeStarts(last, plan);
    if (!starts.length) return body;
    const votes = info.votes >= 1e6 ? Math.floor(info.votes / 1e6) + 'm' : info.votes >= 1000 ? Math.floor(info.votes / 1000) + 'k' : String(info.votes);
    const scale = srtBadgeScale();
    if (scale) trace.scale = scale;
    const text = '{\\an7}' + (scale ? '{\\fscx' + scale + '\\fscy' + scale + '}' : '') + SRT_BADGE_MARK +
        ' <font color="#FFFFFF"><b>' + info.score.toFixed(1) + '</b></font>' +
        (info.votes ? ' <font color="#FFFFFF">' + votes + '</font>' : '');
    const stamp = n => String(Math.floor(n / 3600)).padStart(2, '0') + ':' + String(Math.floor(n / 60) % 60).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0') + ',000';
    for (const t of starts) {
        const at = cues.findIndex(c => c.start > t);
        cues.splice(at < 0 ? cues.length : at, 0, { start: t, lines: [stamp(t) + ' --> ' + stamp(t + plan.len), text] });
    }
    trace.windows = starts.map(t => stamp(t).slice(0, -4) + '–' + stamp(t + plan.len).slice(0, -4));
    return bom + cues.map((c, i) => (i + 1) + nl + c.lines.join(nl)).join(nl + nl) + nl + nl;
}

async function playbackAss(body, target, tmdbKey, srt, req, context) {
    body = applySubtitleFixes(body, { ...context, stage: 'before-badge', format: srt ? 'srt' : 'ass', mode: 'playback' });
    const trace = {};
    try {
        const plan = isTvPlayer(req) ? BADGE_TV : BADGE_DEFAULT;
        if (plan === BADGE_TV) trace.plan = 'tv';
        const info = await getEpisodeRating(target, tmdbKey, trace);
        const output = srt ? addEpisodeBadgeSrt(body, info, trace, plan) : addEpisodeBadge(body, info, trace, plan);
        if (!trace.target) trace.delivery = 'not_an_episode_id';
        else if (output !== body) trace.delivery = 'badge_added';
        else if (typeof body === 'string' && (body.includes(',NuvioIMDb,') || body.includes(SRT_BADGE_MARK))) trace.delivery = 'badge_already_present';
        else trace.delivery = info ? 'format_or_timing_unsuitable' : 'no_rating';
        if (srt) trace.format = 'srt';
        return output;
    } catch {
        trace.delivery = 'badge_processing_failed';
        return body;
    } finally {
        const ua = req && req.headers && req.headers['user-agent'];
        if (ua) trace.ua = String(ua).replace(/\s+/g, ' ').slice(0, 120);
        console.log('[IMDb] ' + JSON.stringify(trace));
    }
}

const sendSub = (res, mime, name, body, context = { mode: 'status' }) => {
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', 'inline; filename="' + name + '"');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(applySubtitleFixes(body, { ...context, stage: 'transport', format: mime.startsWith('text/x-ssa;') ? 'ass' : 'srt' }));
};

const BURST_GUARD_MS = 10000;
const burstLast = new Map();

function burstSrc(req) {
    const h = (req && req.headers) || {};
    const ip = String(h['x-forwarded-for'] || (req && req.ip) || '').split(',')[0].trim() || '?';
    const ua = String(h['user-agent'] || '-').replace(/\s+/g, ' ').slice(0, 90);
    const extra = [];
    for (const k of ['sec-purpose', 'purpose', 'sec-fetch-dest', 'sec-fetch-mode']) {
        if (h[k]) extra.push(k + '=' + String(h[k]).slice(0, 30));
    }
    return 'ip=' + ip + ' | ua=' + ua + (extra.length ? ' | ' + extra.join(' ') : '') + ' | ' + ((req && req.method) || '?');
}

function burstCheck(targetId, desc, exempt) {
    const now = Date.now();
    const last = burstLast.get(targetId);
    if (!exempt && last && now - last.at < BURST_GUARD_MS) {
        return { blocked: true, ms: now - last.at, last };
    }
    burstLast.set(targetId, { at: now, desc });
    if (burstLast.size > 300) {
        for (const [k, v] of burstLast) if (now - v.at > 60000) burstLast.delete(k);
    }
    return { blocked: false, last };
}

function parseEpInfoFromTargetId(targetId) {
    if (!targetId) return null;
    const parts = String(targetId).split(':');
    if (parts.length >= 3 && parts[0].startsWith('tt')) {
        return { season: parts[1], episode: parts[2] };
    }
    return null;
}

function requestConfig(req) {
    const cfg = parseConfig(req.params.config);
    if (req.extendedOptions) Object.assign(cfg, req.extendedOptions);
    if (req.extendedOptions && /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(req.socket?.remoteAddress || '')) {
        const selected = req.headers['x-nuvio-ext-batch-model'] || req.query.extBatchModel;
        if (typeof selected === 'string' && (CORRECTOR_MODEL_CHOICES.includes(selected) || aiModelSupported(selected))) cfg.batchCorrectorModel = selected;
    }
    return cfg;
}

const rawStreamRoute = (ext, mime) => async (req, res) => {
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    const aiEpoch = aiGate.version();
    let targetUrl;
    try { targetUrl = subtitleUrl(req.query.url).href; }
    catch { return res.status(400).send('Invalid subtitle source'); }
    const targetId = req.query.id || '';
    const trackNum = String(req.query.track || '1').replace(/[^0-9a-zA-Z_-]/g, '');
    if (targetId && !req.query.prefetch && !extended.parseRef(targetUrl)) {
        cancelNextEpisodePrefetch(targetId, 'التحويل إلى مسار جاهز بدون تصحيح');
    }
    try {
        const cfg = requestConfig(req);
        if (!extended.allowedRef(targetUrl, targetId, ext, req.extendedShortId, cfg)) return res.sendStatus(404);
        const epInfo = parseEpInfoFromTargetId(targetId);
        const content = extended.parseRef(targetUrl) ? await extended.readRef(targetUrl, epInfo) : await getRawArabicSubContent(targetUrl, cfg.subsourceKey, epInfo, cfg.subdlKey);
        const live = (ext === 'ass' || ext === 'srt') && !req.query.prefetch && !req.query.nopf;
        const context = { kind: 'raw', targetId, trackNum, mode: live ? 'playback' : 'internal', channel: live ? 'player' : 'internal' };
        const display = live ? await playbackAss(content, req.query.ratingId || targetId, cfg.tmdbKey, ext === 'srt', req, context) : content;
        return sendSub(res, mime, 'Ready-Track' + trackNum + '.' + ext, display, context);
    } catch (e) {
        console.error('[Raw Sub Error] Track ' + trackNum + ':', e.message);
        return res.status(502).send('Failed to load ready subtitle');
    }
};

function streamCacheKeys(label, targetId, targetUrl, trackNum, srcLang) {
    const isCorrector = label === 'ARA-SRT' || label === 'ARA-ASS';
    const isPinnedCorrector = isCorrector && targetId;
    if (!isCorrector) {
        const key = aiJobs.keyOf(label.toLowerCase(), targetId, targetUrl, srcLang);
        return { primaryCacheKey: key, legacyUrlCacheKey: key };
    }
    const srcCacheTag = /^(he|hi)$/.test(srcLang) ? '_' + srcLang + 'v2' : '';
    const revTag = isCorrector ? '_' + CORRECTOR_REV + TRACKS_TAG : '';
    const primaryCacheKey = (isPinnedCorrector && !extended.parseRef(targetUrl)
        ? [label, targetId, 'track' + trackNum].join('_')
        : [label, targetId, targetUrl].join('_') + srcCacheTag) + revTag;
    const legacyUrlCacheKey = [label, targetId, targetUrl].join('_') + srcCacheTag + revTag;
    return { primaryCacheKey, legacyUrlCacheKey };
}

const streamRoute = (ext, label, mime, handler, waitBody, altWaitBody) => async (req, res) => {
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    const aiEpoch = aiGate.version();
    let targetUrl;
    try { targetUrl = subtitleUrl(req.query.url).href; }
    catch { return res.status(400).send('Invalid subtitle source'); }
    const targetId = req.query.id || '';
    const kitsuId = req.query.kitsu || '';
    const kitsuEp = req.query.kep || '';
    const trackNum = String(req.query.track || '1').replace(/[^0-9a-zA-Z_-]/g, '');
    let srcLang = /^(he|hi)$/.test(String(req.query.src || '')) ? String(req.query.src) : '';
    const isPrefetch = String(req.query.prefetch || '') === '1';
    const isCorrector = label === 'ARA-SRT' || label === 'ARA-ASS';
    const isPinnedCorrector = isCorrector && targetId;
    const araVersion = isCorrector ? araClear.version(targetId) : null;
    const araBlocked = () => isCorrector && (araClear.blocked(targetId) || araVersion !== araClear.version(targetId));
    const wait = () => sendSub(res, mime, 'Trans-Wait-' + label + '.' + ext, waitBody);
    const dispatchOwner = req.query.nopf === '1' && /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(req.socket?.remoteAddress || '')
        ? req.headers['x-nuvio-batch-lease'] : null;
    const batchPaused = () => {
        res.setHeader('x-nuvio-batch-paused', '1');
        return res.status(409).send('Batch dispatch paused');
    };
    let araGeneration = null;
    if (isCorrector && araClear.validId(targetId)) {
        if (araBlocked()) return wait();
        try { araGeneration = await db.araClearGeneration(targetId); }
        catch { return res.status(503).send('ARA correction cache unavailable'); }
        if (araBlocked()) return wait();
    }
    const cfg = requestConfig(req);
    const extendedRef = extended.parseRef(targetUrl);
    if (!extended.allowedRef(targetUrl, targetId, ext, req.extendedShortId, cfg)) return res.sendStatus(404);
    const originalAiKey = !isCorrector ? aiJobs.keyOf(ext, targetId, targetUrl, srcLang) : '';
    const slotKey = !extendedRef && !isCorrector && targetId && aiSlotKey(targetId, ext, cfg);
    if (slotKey) {
        const slot = Number(trackNum) - (ext === 'ass' ? 7 : 1);
        const replacement = await aiSlots.resolve(slotKey, slot, targetUrl);
        if (replacement) {
            targetUrl = subtitleUrl(replacement.url).href;
            srcLang = srcOf(replacement);
        }
    }
    const { primaryCacheKey, legacyUrlCacheKey } = streamCacheKeys(label, targetId, targetUrl, trackNum, srcLang);
    let cached = translationCache[primaryCacheKey] || (!araGeneration && translationCache[legacyUrlCacheKey]);
    if (araGeneration && cached?.araGeneration !== araGeneration) {
        delete translationCache[primaryCacheKey];
        cached = undefined;
    }
    if (!isCorrector && (aiGate.blocked(targetId) || aiEpoch !== aiGate.version())) return sendSub(res, mime, 'Trans-Wait-' + label + '.' + ext, waitBody);
    const resumeAra = isCorrector && req.query.nopf === '1' && req.query.araresume === '1' &&
        /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(req.socket?.remoteAddress || '');
    if (resumeAra && cached?.complete === false) {
        if (dispatchOwner && !await tgbot.batchDispatch(dispatchOwner)) return batchPaused();
        if (araBlocked() || araClear.isActive(targetId)) return wait();
        cached = translationCache[primaryCacheKey];
        if (cached?.complete === false) {
            delete translationCache[primaryCacheKey];
            cached = undefined;
        }
    }
    const retryAi = !isCorrector && req.query.nopf === '1' && req.query.airetry === '1';
    const resumeFromPartial = retryAi && cached?.complete === false;
    if (retryAi && (cached?.status === 'failed' || (cached?.complete === false && !aiGate.active.has(primaryCacheKey)))) {
        delete translationCache[primaryCacheKey];
        cached = undefined;
    }
    if (cached?.retryAfter && Date.now() >= cached.retryAfter) {
        delete translationCache[primaryCacheKey];
        delete translationCache[legacyUrlCacheKey];
        cached = undefined;
    }
    if (cached && cached.status === 'failed') {
        delete translationCache[primaryCacheKey];
        delete translationCache[legacyUrlCacheKey];
        const failedContent = cached.content;
        const fresh = (Date.now() - cached.time) < FAILED_KEEP_MS;
        cached = undefined;
        if (fresh && !isPrefetch) {
            console.log('[' + label + '] Track ' + trackNum + ': عرض رسالة الفشل (الأصلي + البحث عن بديل فشلوا)، الضغطة التالية تعيد المحاولة.');
            return sendSub(res, mime, 'Trans-Failed-' + label + '.' + ext, failedContent);
        }
    }
    if (!cached) {
        let batchEpisode;
        try {
            if (dispatchOwner) {
                if (typeof dispatchOwner !== 'string' || !await tgbot.batchDispatch(dispatchOwner)) return batchPaused();
                batchEpisode = await tgbot.holdBatchEpisode([label, targetId, trackNum].join('|'));
                if (!batchEpisode) return wait();
            }
            let storedKey = primaryCacheKey;
            let stored = await db.loadDoc('job', primaryCacheKey);
            if (araGeneration && stored?.ara?.generation !== araGeneration) stored = null;
            if (!araBlocked() && araGeneration && primaryCacheKey !== legacyUrlCacheKey && !stored?.content) {
                const deleted = await db.deleteDoc('job', legacyUrlCacheKey);
                if (deleted < 0) console.log('[ARA clear] could not remove a legacy result | ' + targetId);
            }
            if ((!stored || !stored.content) && isPinnedCorrector && !araGeneration) {
                storedKey = legacyUrlCacheKey;
                stored = await db.loadDoc('job', legacyUrlCacheKey);
            }
            if (!isCorrector && (aiGate.blocked(targetId) || aiEpoch !== aiGate.version())) {
                return sendSub(res, mime, 'Trans-Wait-' + label + '.' + ext, waitBody);
            }
            if (araBlocked()) return wait();
            if (!translationCache[primaryCacheKey]) {
                if (stored && stored.content) {
                    translationCache[primaryCacheKey] = { status: 'done', content: stored.content, complete: true, ...(isCorrector ? { displayAra: stored.ara, storedKey } : {}), ...(araGeneration ? { araGeneration } : {}) };
                    console.log('[MongoDB] ' + label + ' Track ' + trackNum + ': جاهز من mongo');
                } else {
                    if (targetId) {
                        const exempt = isPrefetch || String(req.query.nopf || '') === '1';
                        const g = burstCheck(extendedRef ? targetId + ':' + extendedRef.scope : targetId, label + ' ' + trackNum, exempt);
                        if (g.blocked) {
                            console.log('[حاجز] تجاهلت ' + label + ' Track ' + trackNum + ' للحلقة ' + targetId + ': وصل بعد ' + (g.ms / 1000).toFixed(1) + ' ث من ' + g.last.desc + ' ⟵ ' + burstSrc(req));
                            res.setHeader('Cache-Control', 'no-store');
                            return sendSub(res, mime, 'Trans-Wait-' + label + '.' + ext, waitBody);
                        }
                        console.log('[بدء] ' + label + ' Track ' + trackNum + ' ' + targetId + (isPrefetch ? ' (خلفية)' : (exempt ? ' (بوت)' : '')) + ' ⟵ ' + burstSrc(req));
                    }
                    const aiEnabled = !isCorrector && (Boolean(extendedRef) || showAiAlways());
                    const resumeManaged = retryAi && aiModelSupported(cfg.batchCorrectorModel);
                    const managedAi = aiEnabled || resumeManaged;
                    const selection = selectAiModel(managedAi, cfg.translationModel,
                        aiEnabled ? settings.get('corrector_model') : '', managedAi ? cfg.batchCorrectorModel : '');
                    if (!isCorrector) console.log('[AI model] ' + selection.model + (selection.unsupported ? ' (إعداد AI غير مدعوم، استخدمت 3.1 Lite)' : ''));
                    const item = slotKey && await aiSlots.describe(slotKey, targetUrl);
                    if (!isCorrector && (aiGate.blocked(targetId) || aiEpoch !== aiGate.version())) {
                        return sendSub(res, mime, 'Trans-Wait-' + label + '.' + ext, waitBody);
                    }
                    const aiTask = !isCorrector ? { ext, id: targetId, track: Number(trackNum), n: aiJobs.numberOf(ext, trackNum),
                        url: targetUrl, lang: srcLang, key: primaryCacheKey, linkKey: originalAiKey, primary: selection.model, ...aiTrackMeta(item),
                        ...(extendedRef ? { site: extended.SITE, name: 'SubDL Extended', pinLang: srcLang || 'eng' } : {}) } : null;
                    const batchDispatch = dispatchOwner ? await tgbot.batchDispatch(dispatchOwner) : null;
                    if (dispatchOwner && !batchDispatch) return batchPaused();
                    if (dispatchOwner && (translationCache[primaryCacheKey] || araBlocked() ||
                        !isCorrector && (aiGate.blocked(targetId) || aiEpoch !== aiGate.version()))) return wait();
                    const queued = startTranslationJob({
                        cacheKey: primaryCacheKey, handler, targetUrl,
                        userKeys: cfg.keys, userModel: isCorrector ? batchDispatch?.model || selectCorrectorModel(cfg.model, settings.get('corrector_model'), cfg.batchCorrectorModel) : selection.model, userTmdbKey: cfg.tmdbKey,
                        extraKeys: { subdlKey: cfg.subdlKey, subsourceKey: cfg.subsourceKey, trackNum, srcLang, aiSlotKey: slotKey, managedAi, aiTask, resumeAi: resumeFromPartial, ...(araGeneration ? { araGeneration } : {}) },
                        trackNum, label, targetId, kitsuId, isPrefetch, batchEpisode
                    });
                    if (queued && batchEpisode) {
                        const ticket = batchEpisode;
                        batchEpisode = null;
                        void queued.finally(() => ticket.release()).catch(() => {});
                    }
                }
            }
            cached = translationCache[primaryCacheKey];
        } catch (e) {
            if (!dispatchOwner) throw e;
            console.log('[دفعة] تعذر حجز تشغيل حلقة الدفعة؛ لم يُبدأ طلب جديد.');
            return batchPaused();
        } finally {
            if (batchEpisode) await batchEpisode.release().catch(() => {});
        }
    }
    const isReady = !!(cached && cached.status === 'done');
    const adjDesc = (isPinnedCorrector && !isPrefetch && !extendedRef) ? { label, targetId, trackNum, ext, tracksTag: TRACKS_TAG } : null;
    if (adjDesc) tgbot.noteTrack(adjDesc);
    if (!isCorrector && targetId && !isPrefetch) tgbot.noteAiTrack({ label, targetId, ext, trackNum, key: primaryCacheKey });
    if (!isCorrector && req.query.nopf === '1' && cached?.complete === false) {
        return sendSub(res, mime, 'Trans-Partial-' + label + '.' + ext, cached.content);
    }
    if (targetId && !isPrefetch && String(req.query.nopf || '') !== '1') {
        const proto = req.headers['x-forwarded-proto'] || 'https';
        const host = req.headers['x-forwarded-host'] || req.headers.host;
        scheduleNextEpisodePrefetch({
            targetId,
            label,
            ext,
            trackNum,
            rawConfig: extendedRef ? req.extendedShortId : req.params.config || '',
            extendedTrack: Boolean(extendedRef),
            extendedScope: extendedRef?.scope,
            kitsuId,
            kitsuEp,
            proto,
            host,
            port: PORT,
            isReady
        });
    }
    if (isReady) {
        const live = (ext === 'ass' || ext === 'srt') && !isPrefetch && !req.query.nopf;
        const context = { kind: isCorrector ? 'ara' : 'ai', targetId, trackNum, mode: live ? 'playback' : 'internal', channel: live ? 'player' : 'internal' };
        const content = isCorrector ? await renderStoredAra(cached.content, ext, targetId, cached.displayAra, cached.storedKey || primaryCacheKey, context) : cached.content;
        if (araBlocked()) return wait();
        const display = live ? await playbackAss(content, req.query.ratingId || targetId, cfg.tmdbKey, ext === 'srt', req, context) : content;
        return sendSub(res, mime, 'Trans-Track' + trackNum + '-' + label + '.' + ext, display, context);
    }
    if (altWaitBody && cached && cached.status === 'pending' && cached.phase === 'alt') {
        return sendSub(res, mime, 'Trans-Wait-' + label + '.' + ext, altWaitBody);
    }
    sendSub(res, mime, 'Trans-Wait-' + label + '.' + ext, waitBody);
};

const SRT_WAIT = '1\n00:00:01,000 --> 01:00:00,000\nالترجمة قيد التنفيذ ⏳\nانقر لإعادة التحميل بمجرد جاهزيتها.\n\n';
const ASS_WAIT = '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,1:00:00.00,Default,,0,0,0,,الترجمة قيد التنفيذ ⏳ انقر لإعادة التحميل بمجرد جاهزيتها.';

const SRT_WAIT_ALT = '1\n00:00:01,000 --> 01:00:00,000\nالترجمة قيد التنفيذ ⏳ | جاري البحث عن بديل\nانقر لإعادة التحميل بمجرد جاهزيتها.\n\n';
const ASS_WAIT_ALT = ASS_WAIT.replace('⏳ انقر', '⏳ | جاري البحث عن بديل | انقر');

app.all(['/stream-raw.srt', '/:config/stream-raw.srt'],
    rawStreamRoute('srt', 'text/plain; charset=utf-8'));
app.all(['/stream-raw.ass', '/:config/stream-raw.ass'],
    rawStreamRoute('ass', 'text/x-ssa; charset=utf-8'));
app.all(['/stream-ai.srt', '/:config/stream-ai.srt'],
    streamRoute('srt', 'SRT', 'text/plain; charset=utf-8', handleTranslationSrtDetailed, SRT_WAIT, SRT_WAIT_ALT));
app.all(['/stream-ai.ass', '/:config/stream-ai.ass'],
    streamRoute('ass', 'ASS', 'text/x-ssa; charset=utf-8', handleTranslationAssDetailed, ASS_WAIT, ASS_WAIT_ALT));
app.all(['/stream-ara.srt', '/:config/stream-ara.srt'],
    streamRoute('srt', 'ARA-SRT', 'text/plain; charset=utf-8', handleCorrectionSrt, SRT_WAIT, SRT_WAIT_ALT));
app.all(['/stream-ara.ass', '/:config/stream-ara.ass'],
    streamRoute('ass', 'ARA-ASS', 'text/x-ssa; charset=utf-8', handleCorrectionAss, ASS_WAIT, ASS_WAIT_ALT));

app.listen(PORT, () => {
    console.log('✅ Nuvio AI Subs Server is LIVE on port ' + PORT);
    db.init();
    tgbot.start(settings.load());
});

module.exports = app;
app._aiTest = { clearAiJobs, aiGate };
