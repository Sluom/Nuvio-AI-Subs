'use strict';
const axios = require('axios');
const obs = require('./subdl-observe');
const API = 'https://api.subdl.com/api/v1/subtitles';

// AIOsubs-style IMDb search. No alternate account, proxy, challenge handling,
// download replay or token acquisition. Keep the same caller-owned API key.
async function requestAioSubDL({ key, imdbId, season, episode, isSeries, wanted, trace }) {
    const params = {
        imdb_id: imdbId,
        api_key: key,
        type: isSeries ? 'tv' : 'movie',
        ...(isSeries ? { season_number: season, episode_number: episode } : {}),
        languages: wanted.join(',')
    };
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
        const response = await axios.get(API, {
            params,
            timeout: 2000,
            signal: controller.signal,
            maxRedirects: 0,
            headers: { 'User-Agent': 'NuvioSubtitles v1.0.0', Accept: 'application/json' }
        });
        obs.searchAttempt(trace, 1, response, null, Date.now() - started);
        const data = response.data || {};
        const rows = Array.isArray(data.subtitles) ? data.subtitles : Array.isArray(data.results) ? data.results : [];
        obs.receive(trace, { ...data, subtitles: rows });
        if (!data.status && !rows.length) return [];
        // AIOsubs accepts a nonempty list without a status flag. Only actual
        // subtitle rows proceed to the common language/episode/pack filters.
        if (data.status === false) {
            obs.responseRowsSkipped({ subtitles: rows }, 'provider_unsuccessful_status');
            return [];
        }
        return rows;
    } catch (error) {
        obs.searchAttempt(trace, 1, null, error, Date.now() - started);
        throw error;
    } finally {
        clearTimeout(timer);
    }
}
module.exports = { requestAioSubDL };
