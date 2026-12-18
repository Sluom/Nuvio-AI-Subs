'use strict';

const { performance } = require('node:perf_hooks');
const { AsyncLocalStorage } = require('node:async_hooks');
const axios = require('axios');

// This identifies Nuvio itself, not another client. Provider acceptance of
// this identity and this legacy endpoint must be checked before release.
const CLIENT_IDENTITY = 'Nuvio-AI-Subs/1.0.0';
const SEARCH_ORIGIN = 'https://rest.opensubtitles.org';
const SEARCH_GAP_MS = 250;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function headers(accept) {
    return { 'User-Agent': CLIENT_IDENTITY, 'X-User-Agent': CLIENT_IDENTITY, Accept: accept };
}

function failure(code) {
    return Object.assign(new Error(code), { code });
}

function retryDelay(value, now) {
    if (typeof value !== 'string' && typeof value !== 'number') return 0;
    const s = String(value).trim();
    if (/^\d+$/.test(s)) {
        const delay = Number(s) * 1000;
        return Number.isSafeInteger(delay) ? delay : (delay > 0 ? Infinity : 0);
    }
    // Retry-After accepts an HTTP-date, not arbitrary strings parsed as dates.
    if (!/[A-Za-z]{3}/.test(s)) return 0;
    const date = Date.parse(s);
    return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

function createCoordinator({
    mono = () => performance.now(), wall = Date.now,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
    gap = SEARCH_GAP_MS
} = {}) {
    let tail = Promise.resolve(), next = 0, blockedUntil = 0, generation = 0;
    const active = new Map();

    function observe(response) {
        const status = response?.status;
        if (status === 401 || status === 403 || status === 429 || status === 503) {
            const value = response.headers?.get?.('retry-after') ?? response.headers?.['retry-after'];
            const after = retryDelay(value, wall());
            if (after) blockedUntil = Math.max(blockedUntil, mono() + after);
            if (status === 403 || status === 429 || after) generation++;
        }
    }

    function start(send, wanted = () => true) {
        const epoch = generation;
        if (mono() < blockedUntil) return Promise.reject(failure('ORG_RETRY_AFTER'));
        const permit = tail.then(async () => {
            while (mono() < next) {
                if (!wanted()) throw failure('ORG_DEADLINE');
                if (generation !== epoch) throw failure('ORG_PREVIOUS_DENIAL');
                await wait(Math.ceil(next - mono()));
            }
            if (!wanted()) throw failure('ORG_DEADLINE');
            if (mono() < blockedUntil) throw failure('ORG_RETRY_AFTER');
            if (generation !== epoch) throw failure('ORG_PREVIOUS_DENIAL');
            next = mono() + gap;
            // Release the queue as soon as transport starts, not on completion.
            return { response: send() };
        });
        tail = permit.then(() => {}, () => {});
        return permit.then(({ response }) => response).then(r => {
            observe(r);
            return r;
        }, err => {
            observe(err?.response);
            throw err;
        });
    }

    function shared(key, work, limitMs = 0) {
        let item = active.get(key);
        if (!item) {
            item = { listeners: 0, promise: null };
            const owned = item;
            owned.promise = Promise.resolve().then(() => work(() => owned.listeners > 0)).finally(() => {
                if (active.get(key) === owned) active.delete(key);
            });
            active.set(key, owned);
        }
        item.listeners++;
        let timer;
        const limit = limitMs > 0
            ? new Promise((_, reject) => { timer = setTimeout(() => reject(failure('ORG_DEADLINE')), limitMs); })
            : null;
        return (limit ? Promise.race([item.promise, limit]) : item.promise).finally(() => {
            clearTimeout(timer);
            item.listeners--;
        });
    }

    return { start, shared };
}

const coordinator = createCoordinator();
const requestScope = new AsyncLocalStorage();

function withRequest(run) {
    return requestScope.getStore() ? run() : requestScope.run(new Map(), run);
}

function searchUrl(input, base) {
    const url = new URL(input, base);
    if (url.origin !== SEARCH_ORIGIN || url.username || url.password || !url.pathname.startsWith('/search/')) {
        throw failure('ORG_SEARCH_DESTINATION');
    }
    url.hash = '';
    return url;
}

function search(input, { timeout = 0 } = {}) {
    const initial = searchUrl(input);
    const transportTimeout = initial.pathname.endsWith('/sublanguageid-ara') ? 5500 : 0;
    const key = 'search:' + initial.href;
    const completed = requestScope.getStore();
    if (completed?.has(key)) return Promise.resolve(completed.get(key));
    return coordinator.shared(key, async wanted => {
        let url = initial;
        const seen = new Set();
        for (let hop = 0; hop <= 20; hop++) {
            if (seen.has(url.href)) throw failure('ORG_REDIRECT_LOOP');
            seen.add(url.href);
            const res = await coordinator.start(() => axios.get(url.href, {
                headers: headers('application/json'),
                timeout: transportTimeout, maxRedirects: 0, validateStatus: () => true
            }), wanted);
            const loc = res.headers?.location;
            if (!REDIRECTS.has(res.status) || !loc) return res;
            url = searchUrl(loc, url);
        }
        throw failure('ORG_REDIRECT_LIMIT');
    }, timeout).then(result => {
        // Only for this invocation. No cross-request catalogue cache or TTL.
        completed?.set(key, result);
        return result;
    });
}

function isDownload(url) {
    return url.hostname === 'dl.opensubtitles.org';
}

module.exports = { headers, search, isDownload, withRequest, start: coordinator.start,
    shared: coordinator.shared, _t: { createCoordinator, retryDelay } };
