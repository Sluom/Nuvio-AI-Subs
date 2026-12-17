'use strict';
// Temporary, read-only diagnostics. Remove this file and the OBS hooks together.
const { createHmac, randomBytes } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
let context, salt;
try { context = new AsyncLocalStorage(); salt = randomBytes(32); } catch { /* Diagnostics stay off if setup fails. */ }
const ids = new WeakMap();
const catalogRows = new WeakMap();
const errorIds = new WeakMap();
const rowLinks = new WeakMap();
let sequence = 0;
const proof = value => salt ? createHmac('sha256', salt).update(String(value)).digest('hex').slice(0, 24) : null;
const urlOf = x => { try { return typeof x === 'string' && x ? new URL(x, 'https://dl.subdl.com') : null; } catch { return null; } };
const hostOf = x => {
    const host = urlOf(x)?.hostname;
    if (!host) return null;
    return ['dl.subdl.com', 'subdl.com', 'api.subdl.com', 'subdl.strem.top', 'subdl-stremio.vercel.app'].includes(host)
        ? host : 'host#' + proof(host);
};
const codes = new Set(['download_token_required', 'download_limit_exceeded', 'invalid_api_key', 'rate_limit_exceeded', 'too_many_requests',
    'unauthorized', 'forbidden', 'not_found', 'account_suspended', 'invalid_request', 'link_expired',
    'timeout', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
    'ERR_BAD_REQUEST', 'ERR_BAD_RESPONSE', 'ERR_CANCELED', 'ERR_INVALID_URL', 'ERR_FR_TOO_MANY_REDIRECTS',
    'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
    'Z_DATA_ERROR', 'Z_BUF_ERROR', 'ERR_BUFFER_TOO_LARGE']);
const knownText = new Map([
    ['too many requests', 'too_many_requests'], ['daily download limit exceeded', 'download_limit_exceeded'],
    ['download limit exceeded', 'download_limit_exceeded'], ['invalid api key', 'invalid_api_key'],
    ['forbidden', 'forbidden'], ['unauthorized', 'unauthorized'], ['not found', 'not_found'],
    ['invalid subdl response', 'invalid_subdl_response'], ['empty subdl subtitle', 'empty_subdl_subtitle'],
    ['عدد ملفات zip أكبر من الحد', 'archive_entry_count_limit'], ['اسم ملف zip أطول من الحد', 'archive_name_length_limit'],
    ['تداخل مجلدات zip أكبر من الحد', 'archive_path_depth_limit'], ['بيانات zip غير سليمة', 'archive_size_or_crc_mismatch'],
    ['ملف الترجمة المضغوط غير مدعوم أو أكبر من الحد', 'archive_member_size_or_encryption_or_compression_limit'],
    ['عنوان ترجمة غير صالح', 'invalid_subtitle_url'], ['وجهة تنزيل الترجمة غير مسموحة', 'download_destination_not_allowed'],
    ['ترميز تنزيل غير مدعوم', 'download_content_encoding_not_supported'], ['عدد تحويلات التنزيل تجاوز الحد', 'redirect_limit'],
    ['تحويل تنزيل غير آمن', 'redirect_downgrade_rejected'], ['ملف التنزيل أكبر من الحد', 'download_size_limit'],
    ['ملف الـ zip لا يحتوي على أي ملف ترجمة صالح (srt/ass/ssa)', 'no_supported_subtitle_member'],
]);
function safe(v) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
    const value = String(v);
    // Only source-controlled labels may reach the stream. Unrecognized data is opaque.
    if (codes.has(value)) return value;
    const fixed = knownText.get(value.trim().toLowerCase());
    if (fixed) return fixed;
    if (/^الـ ZIP فيه \d+ ملف ولا يوجد ملف للحلقة \d+$/.test(value)) return 'archive_no_requested_episode';
    if (/^ملف الـ ZIP \([\s\S]{1,1024}\) ليس للحلقة \d+$/.test(value)) return 'single_archive_member_episode_mismatch';
    const ref = proof(value);
    return ref ? 'opaque#' + ref : null;
}
const target = v => typeof v === 'string' && /^tt\d{1,12}(?::\d{1,5}:\d{1,5})?$/.test(v) ? v : scalarRef(v);
const scalarRef = v => ['string', 'number'].includes(typeof v) && String(v) ? proof(v) : null;
const boundedNumber = (v, max = 10_000_000) => /^(?:\d{1,9})$/.test(String(v ?? '')) && +v <= max ? +v : null;
const formatOf = v => typeof v === 'string' && /^(?:srt|ass|ssa|vtt|zip|rar|gz|7z)$/i.test(v) ? v.toLowerCase() : null;
const langOf = v => typeof v === 'string' && /^(?:ar|ara|arabic|en|eng|english|he|heb|hebrew|hi|hin|hindi|ja|ja?p?n|japanese|tr|tur|fa|per|ru|rus|ko|kor|fr|fre|es|spa|pt|por|pob|zh|chi|de|ger|it|ita|id|ind|br_pt)$/i.test(v) ? v.toLowerCase() : null;
const siteOf = v => ['subdl', 'subdl-top', 'subsource', 'os_legacy', 'opensubtitles', 'os_mirror', 'oscom', 'wyzie', 'opensubtitles.org', 'opensubtitles.com'].includes(v) ? v : null;
const routeOf = v => ['official', 'official-range', 'aio', 'strem.top', 'mirror'].includes(v) ? v : null;

// The application never waits for output. Compact bounded batches run after the
// current turn; a saturated diagnostic queue reports the gap, never blocking work.
const MAX_QUEUE = 16384, MAX_EVENTS = 32, MAX_RECORDS_PER_TURN = 64, MAX_LINE = 4300;
let pending = [], head = 0, scheduled = false, dropped = 0;
function post() {
    if (scheduled) return;
    scheduled = true;
    try { setImmediate(flush).unref(); } catch { scheduled = false; pending = []; head = 0; }
}
function out(type, data) {
    if (!salt) return;
    if (pending.length - head >= MAX_QUEUE) { dropped++; return; }
    pending.push({ type, data });
    post();
}
function flush() {
    scheduled = false;
    try {
        if (dropped) { console.log('[SubDL observe] ' + JSON.stringify({ type: 'diagnostic_gap', queueOverflow: dropped })); dropped = 0; }
        let batch = [], bytes = 2;
        const send = () => {
            if (!batch.length) return;
            const line = '[SubDL observe] [' + batch.join(',') + ']';
            batch = []; bytes = 2;
            try { console.log(line); } catch { /* A failed write must not discard the next batch. */ }
        };
        for (let n = 0; head < pending.length && n < MAX_RECORDS_PER_TURN; n++) {
            const event = pending[head];
            pending[head++] = null;
            try {
                const payload = typeof event.data === 'function' ? event.data() : event.data;
                if (!payload) continue;
                const line = JSON.stringify({ type: event.type, ...payload });
                const size = Buffer.byteLength(line);
                if (size + 2 > MAX_LINE) { dropped++; continue; }
                if (batch.length === MAX_EVENTS || bytes + size + 1 > MAX_LINE) send();
                batch.push(line); bytes += size + 1;
            } catch { dropped++; }
        }
        send();
    } catch { /* A closed or broken log sink never escapes to the application. */ }
    finally {
        if (head === pending.length) { pending = []; head = 0; }
        else if (head >= 4096) { pending = pending.slice(head); head = 0; }
        if (pending.length || dropped) post();
    }
}
const link = value => {
    const ref = value?.url || value;
    if (typeof ref !== 'string' || !ref) return null;
    return proof(urlOf(ref)?.href ?? ref);
};
const numbered = value => /^\d+(?:-\d+)?$/.test(String(value ?? '')) ? String(value).slice(0, 48) : null;
const archive = url => scalarRef(urlOf(url)?.pathname.split('/').pop()?.replace(/\.zip$/i, ''));
const itemId = item => item && ids.get(item);
const isSub = item => !!itemId(item) || ['subdl', 'subdl-top'].includes(item?._site) || ['subdl', 'subdl-top'].includes(item?._source) ||
    (typeof (item?.url || item) === 'string' && /^(?:https?:\/\/)(?:[^/.]+\.)?subdl\.com\/|^https?:\/\/(?:subdl\.strem\.top|subdl-stremio\.vercel\.app)\//i.test(item?.url || item));
function open(imdb, season, episode, mode) {
    if (!salt) return null;
    return { id: 'sd-' + process.pid + '-' + (++sequence), imdb: target(imdb), season: numbered(season), episode: numbered(episode), mode,
        n: 0, lookup: 0, rows: [], searchAttempts: {}, expired: false };
}
function emit(scope, type, data = {}) {
    if (scope) out(type, typeof data === 'function' ? () => ({ scope: scope.id, ...data() }) : { scope: scope.id, ...data });
}
function start(scope, route, query) {
    if (!scope) return null;
    const lookup = ++scope.lookup;
    emit(scope, 'lookup', { route, lookup, ...query });
    return { scope, route, lookup };
}
function receive(run, data) {
    if (!run) return;
    const { scope, route, lookup } = run;
    const hasList = Array.isArray(data?.subtitles);
    const rows = hasList ? data.subtitles : [];
    const expired = scope.expired;
    const reported = data?.error?.message ?? data?.error ?? data?.message;
    const errorText = typeof reported === 'string' ? reported.slice(0, 2048) : null;
    const responseText = typeof data === 'string' ? data.slice(0, 2048) : null;
    const status = typeof data?.status === 'boolean' ? data.status : null;
    const announced = boundedNumber(data?.total_results ?? data?.total), pages = boundedNumber(data?.total_pages);
    emit(scope, 'response', () => ({ route, lookup, rows: rows.length, responseHasList: hasList,
        ...(responseText != null && { responseBody: responseBody({ data: responseText }) }),
        status, providerError: safe(errorText), expired, announced, pages }));
    for (const item of rows) {
        const row = { id: ++scope.n, scope, route, lookup, state: !item || typeof item !== 'object' ? 'unusable_provider_row' : 'received', verify: 'not_started' };
        if (item && typeof item === 'object') ids.set(item, row);
        scope.rows.push(row);
        emit(scope, 'row', () => {
        const url = item?.url;
        const name = item?.name ?? item?.SubFileName;
        const rel = item?.release_name ?? item?.release;
        return { id: row.id, lookup, route, fileRefName: scalarRef(name), videoRef: scalarRef(rel),
            subtitleIdRef: scalarRef(item?.sd_id ?? item?.id), archiveRef: url ? archive(url) : null,
            uploaderRef: scalarRef(item?.author ?? item?.uploader), language: langOf(item?.language ?? item?.lang),
            season: numbered(item?.season), episode: numbered(item?.episode),
            from: numbered(item?.episode_from), to: numbered(item?.episode_end), pack: typeof item?.full_season === 'boolean' ? item.full_season : null,
            hi: item?.hi === true || item?.hi === '1' || item?.hi === 1 ? true : item?.hi === false || item?.hi === 0 ? false : null,
            format: formatOf(item?.format ?? item?.subFormat ?? /\.(srt|ass|ssa)$/i.exec(String(name ?? ''))?.[1]),
            host: hostOf(url), fileRef: link(url) };
        });
    }
}
function rowEvent(item, stage, data = {}, other) {
    const row = itemId(item);
    if (!row) return;
    const match = itemId(other);
    if (stage === 'provider_mapping' && typeof item.url === 'string') rowLinks.set(row, item.url);
    const event = { stage, ...data, ...(match && { sameAs: { scope: match.scope.id, id: match.id } }) };
    const category = stage + ':' + (data.lane ?? '');
    row.last ||= Object.create(null);
    const previous = row.last[category];
    const keys = Object.keys(data);
    if (previous && keys.length === previous.n && previous.match === match && keys.every(k => data[k] === previous.data[k])) return;
    row.last[category] = { n: keys.length, data, match };
    if (stage === 'verify') row.verify = data.reason;
    if (data.lane) (row.lanes ||= {})[data.lane] = data.reason;
    if (['provider_filter', 'provider_dedup', 'search_returned', 'pre_filter', 'provider_mapping'].includes(stage)) row.state = data.reason || stage;
    if (stage === 'provider_mapping') emit(row.scope, 'decision', () => ({ id: row.id, ...event, fileRef: link(item) }));
    else emit(row.scope, 'decision', { id: row.id, ...event });
}
function carry(from, to) {
    const row = itemId(from);
    if (row && to && typeof to === 'object') ids.set(to, row);
}
function searchDone(scope, list) {
    if (!scope) return;
    for (const row of scope.rows) {
        if (row.state !== 'received' && row.state !== 'mapped') continue;
        row.state = scope.expired ? 'late_after_source_timeout' : 'response_not_forwarded';
        emit(scope, 'decision', { id: row.id, stage: 'search_finish', reason: row.state });
    }
    const byRoute = { official: { received: 0, states: {} }, 'strem.top': { received: 0, states: {} } };
    for (const row of scope.rows) {
        const counts = byRoute[row.route] ||= { received: 0, states: {} };
        counts.received++;
        counts.states[row.state] = (counts.states[row.state] || 0) + 1;
    }
    emit(scope, 'search_summary', { byRoute, searchAttempts: scope.searchAttempts, returned: list.length, sourceTimeout: scope.expired, telegramFetchedEligible: scope.expired ? 0 : list.length });
    scope.rows = [];
}
function standaloneDone(observation, items) {
    if (!observation) return;
    for (const item of items ?? []) rowEvent(item, 'search_returned', { reason: 'forwarded' });
    searchDone(observation, items ?? []);
}
function headersOf(response) {
    const h = {};
    for (const [k, value] of Object.entries(response?.headers || {})) {
        const key = k.toLowerCase();
        if (key === 'content-type' && typeof value === 'string') {
            const mime = value.split(';', 1)[0].trim().toLowerCase();
            h[key] = ['application/json', 'text/html', 'text/plain', 'application/zip', 'application/octet-stream', 'application/gzip', 'text/vtt', 'application/x-subrip'].includes(mime) ? mime : 'other';
        } else if (key === 'content-encoding') h[key] = ['identity', 'gzip', 'x-gzip', 'br', 'deflate'].includes(value) ? value : 'other';
        else if (key === 'retry-after') {
            const n = boundedNumber(value);
            h[key] = n === null ? 'present_non_numeric' : n === 0 ? 'zero_seconds' : n < 60 ? 'under_minute' : n < 3600 ? 'under_hour' : 'hour_or_more';
        } else if (/^(?:x-)?rate-?limit-(?:limit|remaining|reset|policy)$/.test(key)) {
            const n = boundedNumber(value);
            h[key] = n === 0 ? 'zero' : n > 0 ? 'positive' : 'present';
        } else if (['cf-ray', 'x-request-id', 'request-id'].includes(key)) h[key + '-ref'] = scalarRef(value);
        else if (key === 'server') h[key] = value === 'cloudflare' ? 'cloudflare' : 'present';
        else if (key === 'cf-cache-status') h[key] = ['HIT', 'MISS', 'BYPASS', 'EXPIRED', 'DYNAMIC'].includes(value) ? value : 'present';
        else if (key === 'cf-error-type') h[key] = 'present';
    }
    return h;
}
function responseBody(response) {
    let val = response?.data;
    if (Buffer.isBuffer(val)) val = val.subarray(0, 2048).toString('utf8');
    if (typeof val === 'string' && val.length <= 4096 && /^\s*[{[]/.test(val)) {
        try { val = JSON.parse(val); } catch {}
    }
    if (val && typeof val === 'object') {
        return { kind: 'json', fields: Object.fromEntries(['error', 'message', 'code', 'detail', 'title', 'reason', 'type', 'status', 'error_description']
            .map(k => [k, safe(val[k]?.message ?? val[k])]).filter(([, v]) => v !== null)) };
    }
    if (typeof val === 'string' && /<[^>]+>/.test(val.slice(0, 2048))) {
        const title = /<title[^>]*>([^<]{0,200})<\/title>/i.exec(val.slice(0, 2048))?.[1];
        return { kind: 'html', title: safe(title) };
    }
    return typeof val === 'string' ? { kind: 'text', detail: safe(val.slice(0, 2048)) } : null;
}
function compactFailure(e) {
    const response = e?.response;
    return { code: typeof e?.code === 'string' ? e.code.slice(0, 512) : null,
        message: typeof e?.message === 'string' ? e.message.slice(0, 2048) : null,
        response: response && { status: boundedNumber(response.status, 599), diagnosticHeaders: headersOf(response), data: bodySnapshot(response.data) } };
}
function bodySnapshot(raw) {
    if (Buffer.isBuffer(raw)) return raw.toString('utf8', 0, 2048);
    if (typeof raw === 'string') return raw.slice(0, 2048);
    if (!raw || typeof raw !== 'object') return null;
    const result = {};
    for (const k of ['error', 'message', 'code', 'detail', 'title', 'reason', 'type', 'status', 'error_description']) {
        const v = raw[k]?.message ?? raw[k];
        if (typeof v === 'string') result[k] = v.slice(0, 512);
        else if (typeof v === 'number' || typeof v === 'boolean') result[k] = v;
    }
    return result;
}
function failure(e) {
    const res = e?.response;
    return { status: boundedNumber(res?.status, 599), code: safe(e?.code), message: safe(e?.message),
        ...(res && { headers: res.diagnosticHeaders ?? headersOf(res), body: responseBody(res) }) };
}
function searchAttempt(run, attempt, r, e, ms) {
    if (!run) return;
    run.scope.searchAttempts[run.route] = (run.scope.searchAttempts[run.route] || 0) + 1;
    const observed = e && compactFailure(e);
    const status = boundedNumber(r?.status ?? e?.response?.status, 599);
    emit(run.scope, 'search_http', () => ({ route: run.route, lookup: run.lookup, attempt, ms, status, ...(observed && failure(observed)) }));
}
function io(value, stage, data = {}) {
    const current = context?.getStore();
    if (!current?.subdl && !isSub(value)) return;
    const row = itemId(value) || current?.row;
    out(stage, () => ({ scope: row?.scope.id ?? null, id: row?.id ?? null, route: row?.route ?? routeOf(value?._route),
        fileRef: link(value) ?? link(current?.originalUrl), requestFileRef: link(current?.originalUrl), operation: current?.operation ?? null,
        target: current?.target ?? undefined, track: current?.track ?? undefined, ...(typeof data === 'function' ? data() : data) }));
}
function run(item, fn, extra = {}) {
    let info;
    try {
        if (context && salt && isSub(item)) {
            const parent = context?.getStore();
            info = { ...parent, subdl: true, row: itemId(item) || parent?.row, operation: parent?.operation ?? 'io-' + process.pid + '-' + (++sequence),
                originalUrl: parent?.originalUrl ?? (item?.url || item), stats: parent?.stats ?? { http: 0, attempts: new Set() }, ...extra };
        }
    } catch { /* Selection of a diagnostic scope is optional. */ }
    if (!info) return fn();

    let started = false, result, originalError, originalThrew = false;
    const original = () => {
        if (started) { if (originalThrew) throw originalError; return result; }
        started = true;
        try { result = fn(); return result; }
        catch (e) { originalError = e; originalThrew = true; throw e; }
    };
    try { context.run(info, original); }
    catch { /* Fall through: original success/error takes precedence over tracing setup failure. */ }
    if (!started) return original();
    if (originalThrew) throw originalError;
    return result;
}
function http(value, r, e, data) {
    const current = context?.getStore();
    if (!current?.subdl && !isSub(value)) return;
    if (e && typeof e === 'object') errorIds.set(e, current?.operation || true);
    const stats = current?.stats;
    if (stats) { stats.http++; if (data.attempt != null) stats.attempts.add(data.attempt); }
    const resp = r || e?.response;
    const observed = e && compactFailure(e);
    const status = boundedNumber(resp?.status, 599);
    const bytes = resp?.data?.byteLength ?? null;
    const headers = e ? null : headersOf(resp);
    io(value, 'download_http', () => ({ ...data, host: hostOf(value), status, bytes,
        ...(observed ? failure(observed) : { headers }) }));
}
function transferDone(value, success) {
    const stats = context?.getStore()?.stats;
    if (stats) io(value, 'download_summary', { success, httpRequestsStarted: stats.http, agentAttempts: stats.attempts.size });
}
function rejectedBody(value, bytes) {
    const size = bytes.length, body = size ? bodySnapshot(bytes) : null;
    io(value, 'existing_response_rejection', () => ({ bytes: size, reason: size ? 'error_document_pattern' : 'zero_bytes',
        ...(size && { body: responseBody({ data: body }) }) }));
}
function ioError(value, e, stage) {
    if (!context?.getStore()?.subdl && !isSub(value)) return;
    if (errorIds.has(e)) return;
    const observed = compactFailure(e);
    io(value, stage, () => failure(observed));
}
function members(entries) {
    if (!context?.getStore()?.subdl) return;
    io(null, 'archive_inventory', { entries: entries.length, crc: 'checked_only_for_extracted_entry',
        memberFields: ['n', 'nameRef', 'extension', 'bytes', 'directory', 'eligible', 'encrypted', 'compressionMethod'] });
    for (let start = 0; start < entries.length; start += 24) {
        const snapshot = entries.slice(start, start + 24).map((e, i) => [
            start + i + 1, e.entryName, e.header?.size ?? null, e.isDirectory ? 1 : 0, e.header?.flags & 1 ? 1 : 0, e.header?.method ?? null
        ]);
        io(null, 'archive_members', () => ({ members: snapshot.map(([n, name, bytes, dir, encrypted, method]) => [
            n, scalarRef(name), formatOf(/\.([^.\/\\]+)$/.exec(name)?.[1]), bytes, dir, !dir && /\.(srt|ass|ssa)$/i.test(name) ? 1 : 0, encrypted, method
        ]) }));
    }
}
function kind(bytes) {
    if (!context?.getStore()?.subdl) return;
    const hex = bytes.subarray(0, 8).toString('hex');
    io(null, 'payload', { bytes: bytes.length, magic: hex.startsWith('504b') ? 'ZIP' : hex.startsWith('1f8b') ? 'GZIP' :
        hex.startsWith('526172211a07') ? 'RAR' : hex.startsWith('377abcaf271c') ? '7z' : bytes.length ? 'raw_unknown' : 'empty' });
}
function list(value, stage, meta = {}) {
    const total = {};
    for (const [lane, items] of [['ready_srt', value?.srt], ['shared_ass', value?.ass], ['corrector_srt', value?.correctorSrt]]) {
        if (!Array.isArray(items)) continue;
        total[lane] = items.length;
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            io(item, 'list_slot', { ...meta, stage, lane, slot: i + 1, verified: item?._verified === true, bad: item?._bad === true });
        }
    }
    return total;
}
function catalog(raw, value, meta) {
    const currentRows = raw.map(itemId).filter(Boolean);
    catalogRows.set(value, currentRows);
    const totals = {};
    const destinations = new Map();
    for (const [lane, items] of [['ready_srt', value.srt], ['shared_ass', value.ass], ['corrector_srt', value.correctorSrt]]) {
        (items || []).forEach((item, index) => {
            const id = itemId(item);
            if (!id) return;
            if (!destinations.has(id)) destinations.set(id, []);
            destinations.get(id).push({ lane, slot: index + 1, verified: item._verified === true, bad: item._bad === true });
        });
    }
    for (const item of raw) {
        const row = itemId(item);
        if (!row) continue;
        const slots = destinations.get(row) || [];
        const result = slots.length ? 'in_catalog' : row.state.startsWith('eligible_') ? 'not_in_catalog' : row.state;
        const r = totals[row.route] ||= { rows: 0, verify: {}, result: {}, lanes: {} };
        r.rows++;
        r.verify[row.verify] = (r.verify[row.verify] || 0) + 1;
        r.result[result] = (r.result[result] || 0) + 1;
        for (const slot of slots) r.lanes[slot.lane] = (r.lanes[slot.lane] || 0) + 1;
        emit(row.scope, 'catalog_row', { id: row.id, route: row.route, ...meta, result, verify: row.verify, reasons: row.lanes ? { ...row.lanes } : null, slots });
    }
    out('catalog_summary', { ...meta, perSearchOrigin: totals, telegramKept: [...value.ass, ...value.srt].filter(item => ['subdl', 'subdl-top'].includes(item?._site)).length, telegramKeptBySite: Object.fromEntries(['subdl', 'subdl-top'].map(site => [site, [...value.ass, ...value.srt].filter(item => item?._site === site).length])) });
    list(value, meta.stage, meta);
}
function chosen(item, lane, slot, configured, reason) {
    if (!isSub(item) && !['subdl', 'subdl-top'].includes(configured)) return;
    if (isSub(item)) io(item, 'slot_choice', { lane, slot, configured, picked: siteOf(item?._site ?? item?._source) ?? 'subdl', reason, verified: !!item?._verified });
    else out('slot_choice', { lane, slot, configured, picked: siteOf(item?._site), fileRef: link(item), reason });
}
function delivered(list, meta, catalogValue) {
    // Build the join off the response path. It describes evidence only, never writes a pin.
    out('response_diagnostics', () => { observeDelivered(list, meta, catalogRows.get(catalogValue) ?? []); return null; });
}
function observeDelivered(list, meta, rows) {
    const byOriginal = new Map();
    const currentRows = new Set(rows);
    for (const row of rows) {
        const original = urlOf(rowLinks.get(row))?.href;
        if (!original) continue;
        if (!byOriginal.has(original)) byOriginal.set(original, []);
        byOriginal.get(original).push(row);
    }
    const counts = {};
    const byRow = new Map();
    for (const track of list ?? []) {
        const path = urlOf(track?.url);
        const original = path?.searchParams.get('url');
        if (!original) continue;
        const site = track?.source ?? (/^trans-([a-z.-]+)-ara-/.exec(track?.id)?.[1]) ?? null;
        if (!itemId(track) && !isSub({ url: original, _site: site })) continue;
        const diagnosticItem = { url: original, _site: site === 'subdl-top' || urlOf(original)?.hostname === 'subdl.strem.top' ? 'subdl-top' : 'subdl' };
        carry(track, diagnosticItem);
        const direct = itemId(track);
        const directInCurrentCatalog = currentRows.has(direct);
        const matches = directInCurrentCatalog ? [] : byOriginal.get(urlOf(original)?.href) ?? [];
        const linked = directInCurrentCatalog ? direct : matches.length === 1 ? matches[0] : null;
        const basis = directInCurrentCatalog ? 'same_row_object' : linked ? 'same_exact_url_in_this_catalog' :
            matches.length > 1 ? 'ambiguous_exact_url' : direct ? 'earlier_row_object_only' : 'origin_not_established';
        if (!direct && linked) ids.set(diagnosticItem, linked);
        if (linked) {
            if (!byRow.has(linked)) byRow.set(linked, []);
            byRow.get(linked).push({ basis, slot: numbered(path.searchParams.get('track')), endpoint: /\/stream-(?:ara|raw|ai)\.(?:srt|ass)/.exec(path.pathname)?.[0] ?? null });
        }
        const route = direct?.route ?? 'unknown';
        counts[route] = (counts[route] ?? 0) + 1;
        io(diagnosticItem, 'response_track', { ...meta, track: numbered(path.searchParams.get('track')), trackRef: scalarRef(track.id), basis, originOfSavedRow: direct ? 'not_inferred_from_url' : 'unknown',
            route: direct?.route ?? null, linkedSearchOrigin: linked?.route ?? null, linkedScope: linked?.scope.id ?? null, linkedRowId: linked?.id ?? null,
            endpoint: /\/stream-(?:ara|raw|ai)\.(?:srt|ass)/.exec(path.pathname)?.[0] ?? null, shown: 'included_in_http_response' });
    }
    const perOrigin = {};
    for (const row of rows) {
        const tracks = byRow.get(row) ?? [];
        const sum = perOrigin[row.route] ||= { rows: 0, rowsShown: 0, rowsNotShown: 0 };
        sum.rows++;
        if (tracks.length) sum.rowsShown++; else sum.rowsNotShown++;
        emit(row.scope, 'response_row', { id: row.id, ...meta, route: row.route, tracks,
            fate: tracks.length ? tracks.some(t => t.basis === 'same_row_object') ? 'included_in_response' : 'same_exact_url_is_in_response' : 'no_response_track_link_proven' });
    }
    if (rows.length || Object.keys(counts).length) out('response_summary', { ...meta, tracksBySearchOrigin: counts, rowsBySearchOrigin: perOrigin });
}
function savedComparison(fresh, saved, final, format) {
    out('saved_slot_comparison', () => {
        const lane = format === 'srt' ? 'corrector_srt' : 'corrector_ass';
        for (const item of fresh) {
            if (!itemId(item) || !item?.url) continue;
            const at = final.findIndex(x => x?.url === item.url);
            const savedAt = saved.slice(0, 4).findIndex(x => x?.url === item.url);
            if (savedAt !== -1 && at !== -1) rowEvent(item, 'presentation', { lane, reason: 'exact_url_already_in_saved_slot', storedIndex: savedAt + 1, assigned: at + 1 });
            else if (at === -1) rowEvent(item, 'presentation', { lane, reason: final.length >= 4 ? 'saved_or_new_slots_filled_capacity' : 'not_added_reason_not_proven' });
        }
        return null;
    });
}
function rescueTail(original, list, tried, targetId, slot, format, reason) {
    if (!isSub(original) || tried >= list.length) return;
    out('rescue_tail_diagnostics', () => {
        for (let i = tried; i < list.length; i++) alt(original, list[i], 'replacement_candidate_not_attempted', { target: target(targetId), slot, format, reason });
        return null;
    });
}
function responseRowsSkipped(data, reason) {
    if (!Array.isArray(data?.subtitles)) return;
    for (const item of data.subtitles) rowEvent(item, 'provider_filter', { reason });
}
function alt(original, item, stage, meta) {
    if (!isSub(original) && !isSub(item)) return;
    io(isSub(original) ? original : item, stage, () => ({ ...meta, originalRef: link(original), candidateRef: item && link(item),
        candidateSite: siteOf(item?._site ?? item?._source), candidateRoute: itemId(item)?.route ?? routeOf(item?._route),
        candidateId: itemId(item)?.id ?? null, candidateScope: itemId(item)?.scope.id ?? null, releaseRef: scalarRef(item?.fileName ?? item?.name),
        archiveRef: item?.url ? archive(item.url) : null }));
}
module.exports = { run };
for (const [name, fn] of Object.entries({ open, emit, start, receive, rowEvent, carry, searchDone, searchAttempt, io, http, ioError, transferDone, rejectedBody,
    members, kind, list, catalog, chosen, delivered, alt, standaloneDone, savedComparison, rescueTail, responseRowsSkipped, safe, target, scalarRef, siteOf, link, itemId, hostOf, isSub, count: numbered, status: value => boundedNumber(value, 599), current: () => context?.getStore() })) {
    module.exports[name] = (...args) => { try { return fn(...args); } catch { return undefined; } };
}
