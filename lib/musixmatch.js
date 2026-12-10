const axios = require('axios');
const { jaroWinkler } = require('./text-utils');
const { logOnce } = require('./logger');

const MUSIXMATCH_BASE_URL = 'https://apic-desktop.musixmatch.com/ws/1.1/';
const MUSIXMATCH_APP_ID = 'web-desktop-app-v1.0';
const MUSIXMATCH_AUTHORITY = 'apic-desktop.musixmatch.com';
const MUSIXMATCH_DEFAULT_COOKIE_NAME = 'x-mxm-user-id';
const MUSIXMATCH_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function readNumber(value, fallback, min) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < min) return fallback;
    return parsed;
}

const TOKEN_TTL_MS = readNumber(process.env.MUSIXMATCH_TOKEN_TTL_MS, 5 * 60 * 1000, 30_000);
const REQUEST_TIMEOUT_MS = readNumber(process.env.MUSIXMATCH_REQUEST_TIMEOUT_MS, 8_000, 1_000);
const MAX_ATTEMPTS = Math.floor(readNumber(process.env.MUSIXMATCH_MAX_ATTEMPTS, 2, 1));
const RETRY_BASE_DELAY_MS = readNumber(process.env.MUSIXMATCH_RETRY_BASE_DELAY_MS, 400, 0);
const RESULT_CACHE_TTL_MS = readNumber(process.env.MUSIXMATCH_RESULT_CACHE_TTL_MS, 10 * 60 * 1000, 0);
const NEGATIVE_CACHE_TTL_MS = readNumber(process.env.MUSIXMATCH_NEGATIVE_CACHE_TTL_MS, 20_000, 0);
const RESULT_CACHE_MAX_ENTRIES = Math.floor(readNumber(process.env.MUSIXMATCH_CACHE_MAX_ENTRIES, 200, 1));
const CIRCUIT_FAILURE_THRESHOLD = Math.floor(readNumber(process.env.MUSIXMATCH_CIRCUIT_FAILURE_THRESHOLD, 4, 1));
const CIRCUIT_COOLDOWN_MS = readNumber(process.env.MUSIXMATCH_CIRCUIT_COOLDOWN_MS, 30_000, 0);
const DURATION_TOLERANCE_SECONDS = readNumber(process.env.MUSIXMATCH_DURATION_TOLERANCE_SECONDS, 25, 0);

const cookieJar = new Map();
const session = {
    token: '',
    expiresAt: 0,
    tokenPromise: null
};
const resultCache = new Map();
const inFlightRequests = new Map();
let consecutiveFailures = 0;
let circuitOpenUntil = 0;

function serializeCookieHeader() {
    if (cookieJar.size === 0) return `${MUSIXMATCH_DEFAULT_COOKIE_NAME}=`;
    return Array.from(cookieJar.entries())
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
}

function updateCookies(headers) {
    const raw = headers?.['set-cookie'];
    const lines = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
    for (const line of lines) {
        const parts = String(line).split(';');
        const pair = parts[0] || '';
        const separator = pair.indexOf('=');
        if (separator <= 0) continue;
        const name = pair.slice(0, separator).trim();
        const value = pair.slice(separator + 1).trim();
        if (!name) continue;

        const attributes = parts.slice(1).join(';').toLowerCase();
        const expired = value === ''
            || /max-age\s*=\s*0(?:\D|$)/.test(attributes)
            || /expires\s*=\s*thu, 01 jan 1970/.test(attributes);
        if (expired) {
            cookieJar.delete(name);
        } else {
            cookieJar.set(name, value);
        }
    }
}

function buildHeaders() {
    return {
        Accept: 'application/json',
        Authority: MUSIXMATCH_AUTHORITY,
        Cookie: serializeCookieHeader(),
        'User-Agent': MUSIXMATCH_USER_AGENT
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryAfterMs(headers) {
    const raw = headers?.['retry-after'];
    if (raw == null) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const dateMs = Date.parse(String(raw));
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
    return null;
}

function getBackoffMs(attempt, headers) {
    const retryAfter = getRetryAfterMs(headers);
    if (retryAfter != null) return Math.min(15_000, retryAfter);
    const exponential = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
    return Math.min(5_000, exponential) + Math.floor(Math.random() * 250);
}

function isRetryableError(error) {
    if (!error) return false;
    const code = String(error.code || '').toUpperCase();
    if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNABORTED'].includes(code)) {
        return true;
    }
    const status = Number(error.response?.status);
    return status === 429 || status >= 500;
}

async function requestWithRetry(config) {
    let lastError = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        try {
            const response = await axios.request({
                timeout: REQUEST_TIMEOUT_MS,
                validateStatus: () => true,
                ...config
            });
            const shouldRetry = response.status === 429 || response.status >= 500;
            if (!shouldRetry || attempt + 1 >= MAX_ATTEMPTS) {
                return response;
            }
            lastError = new Error(`HTTP ${response.status}`);
            await sleep(getBackoffMs(attempt, response.headers));
        } catch (error) {
            lastError = error;
            if (!isRetryableError(error) || attempt + 1 >= MAX_ATTEMPTS) {
                throw error;
            }
            await sleep(getBackoffMs(attempt));
        }
    }
    throw lastError || new Error('Musixmatch request failed');
}

function recordFailure(reason) {
    consecutiveFailures += 1;
    if (CIRCUIT_COOLDOWN_MS > 0 && consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
        circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
        logOnce(
            'MUSIXMATCH',
            `Temporarily backing off for ${Math.round(CIRCUIT_COOLDOWN_MS / 1000)}s after ${consecutiveFailures} failures (${reason || 'unknown'})`
        );
    }
}

function recordSuccess() {
    consecutiveFailures = 0;
    circuitOpenUntil = 0;
}

function isCircuitOpen() {
    return circuitOpenUntil > Date.now();
}

function normalizeText(value) {
    return (value || '')
        .toString()
        .toLowerCase()
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201c\u201d]/g, '"')
        .replace(/\s*\([^)]*\)/g, ' ')
        .replace(/\s*\[[^\]]*\]/g, ' ')
        // Only strip qualifiers that are actually qualifiers: "Song feat. X",
        // "Song - Live". A bare word like "Live" in "Live Forever" is kept.
        .replace(/\s+(?:feat|ft|featuring)\.?\s+.*$/i, ' ')
        .replace(/\s*[-\u2013\u2014]\s*(?:remaster(ed)?|version|live|edit|mix)\b.*$/i, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function sanitizePlainLyrics(lyrics) {
    if (typeof lyrics !== 'string') return '';
    const normalized = lyrics.replace(/\r\n?/g, '\n');
    const disclaimerIndex = normalized.indexOf('******* This Lyrics is NOT for Commercial use *******');
    const trimmed = disclaimerIndex >= 0 ? normalized.slice(0, disclaimerIndex) : normalized;
    return trimmed
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function isArtistMatch(requestArtist, candidateArtist) {
    const requestNormalized = normalizeText(requestArtist);
    const candidateNormalized = normalizeText(candidateArtist);
    if (!requestNormalized || !candidateNormalized) return false;
    if (requestNormalized === candidateNormalized) return true;
    if (candidateNormalized.includes(requestNormalized) || requestNormalized.includes(candidateNormalized)) {
        return true;
    }

    const requestTokens = requestNormalized.split(/\s+/g).filter(Boolean);
    const candidateTokens = candidateNormalized.split(/\s+/g).filter(Boolean);
    if (requestTokens.some((token) => candidateTokens.includes(token))) {
        return true;
    }

    return jaroWinkler(requestNormalized, candidateNormalized) >= 0.82;
}

function isTitleMatch(requestTitle, candidateTitle) {
    const requestNormalized = normalizeText(requestTitle);
    const candidateNormalized = normalizeText(candidateTitle);
    if (!requestNormalized || !candidateNormalized) return false;
    if (requestNormalized === candidateNormalized) return true;
    if (candidateNormalized.includes(requestNormalized) || requestNormalized.includes(candidateNormalized)) {
        return true;
    }
    return jaroWinkler(requestNormalized, candidateNormalized) >= 0.88;
}

function isDurationMatch(requestDuration, candidateDuration) {
    const requested = Number(requestDuration) || 0;
    const candidate = Number(candidateDuration) || 0;
    if (requested <= 0 || candidate <= 0) return true;
    return Math.abs(requested - candidate) <= DURATION_TOLERANCE_SECONDS;
}

function isUsableTrack(track, { artist, title, duration }) {
    if (!track || typeof track !== 'object') return false;
    if (Number(track.track_id) === 115264642) return false;
    if (Number(track.restricted) === 1 || track.restricted === true) return false;
    if (Number(track.instrumental) === 1 || track.instrumental === true) return false;
    if (!isArtistMatch(artist, track.artist_name || '')) return false;
    if (!isTitleMatch(title, track.track_name || '')) return false;
    return isDurationMatch(duration, track.track_length || track.commontrack_track_length || 0);
}

async function requestUserToken() {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        const response = await requestWithRetry({
            method: 'get',
            url: `${MUSIXMATCH_BASE_URL}token.get`,
            params: {
                app_id: MUSIXMATCH_APP_ID
            },
            headers: buildHeaders()
        });

        updateCookies(response.headers);

        const bodyStatus = Number(response?.data?.message?.header?.status_code);
        const token = response?.data?.message?.body?.user_token;
        const isValid = response.status >= 200
            && response.status < 300
            && (!Number.isFinite(bodyStatus) || bodyStatus === 200)
            && typeof token === 'string'
            && token.trim();

        if (isValid) {
            session.token = token.trim();
            session.expiresAt = Date.now() + TOKEN_TTL_MS;
            return session.token;
        }

        const isRetryableBody = bodyStatus === 401 || bodyStatus === 429 || bodyStatus >= 500;
        if (isRetryableBody && attempt + 1 < MAX_ATTEMPTS) {
            await sleep(getBackoffMs(attempt));
            continue;
        }

        logOnce(
            'MUSIXMATCH',
            `Token request failed (HTTP ${response.status}${Number.isFinite(bodyStatus) ? `, status ${bodyStatus}` : ''})`
        );
        return '';
    }

    return '';
}

async function getUserToken({ force = false } = {}) {
    if (!force && session.token && session.expiresAt > Date.now()) {
        return session.token;
    }
    if (session.tokenPromise) return session.tokenPromise;
    if (force) {
        session.token = '';
        session.expiresAt = 0;
    }

    session.tokenPromise = requestUserToken()
        .catch((error) => {
            logOnce('MUSIXMATCH', `Token request error: ${error?.message || error}`);
            return '';
        })
        .finally(() => {
            session.tokenPromise = null;
        });

    return session.tokenPromise;
}

async function fetchApi(endpoint, params = {}, { retryOnAuth = true } = {}) {
    if (isCircuitOpen()) return null;

    const token = await getUserToken();
    if (!token) {
        recordFailure('no token');
        return null;
    }

    let response;
    try {
        response = await requestWithRetry({
            method: 'get',
            url: `${MUSIXMATCH_BASE_URL}${endpoint}`,
            params: {
                app_id: MUSIXMATCH_APP_ID,
                format: 'json',
                usertoken: token,
                ...params
            },
            headers: buildHeaders()
        });
    } catch (error) {
        recordFailure(error?.message || 'network error');
        logOnce('MUSIXMATCH', `Request error (${endpoint}): ${error?.message || error}`);
        return null;
    }

    updateCookies(response.headers);

    const bodyStatus = Number(response?.data?.message?.header?.status_code);
    const authFailed = response.status === 401
        || response.status === 403
        || bodyStatus === 401
        || bodyStatus === 403;

    if (authFailed) {
        session.token = '';
        session.expiresAt = 0;
        if (retryOnAuth) {
            logOnce('MUSIXMATCH', 'Token rejected; refreshing and retrying once');
            return fetchApi(endpoint, params, { retryOnAuth: false });
        }
        recordFailure('auth rejected');
        return null;
    }

    if (response.status < 200 || response.status >= 300) {
        recordFailure(`HTTP ${response.status}`);
        return null;
    }

    // Musixmatch reports most API errors in the body while returning HTTP 200.
    if (Number.isFinite(bodyStatus) && bodyStatus !== 200) {
        if (bodyStatus === 404) {
            recordSuccess();
            return response.data;
        }
        recordFailure(`API status ${bodyStatus}`);
        logOnce('MUSIXMATCH', `API returned status ${bodyStatus} (${endpoint})`);
        return null;
    }

    recordSuccess();
    return response.data;
}

function fetchMacroSubtitles(params, options) {
    return fetchApi('macro.subtitles.get', {
        ...params,
        namespace: 'lyrics_richsynched',
        subtitle_format: 'lrc'
    }, options);
}

function buildQueryKey({ artist, title, album, duration }) {
    return [artist, title, album, Math.round(Number(duration) || 0)]
        .map((value) => String(value || '').trim().toLowerCase())
        .join('|');
}

function readResultCache(key) {
    const entry = resultCache.get(key);
    if (!entry) return undefined;
    if ((Date.now() - entry.timestamp) > entry.ttl) {
        resultCache.delete(key);
        return undefined;
    }
    return entry.value;
}

function writeResultCache(key, value) {
    const ttl = value ? RESULT_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
    if (ttl <= 0) return;
    if (resultCache.size >= RESULT_CACHE_MAX_ENTRIES) {
        const oldestKey = resultCache.keys().next().value;
        if (oldestKey !== undefined) resultCache.delete(oldestKey);
    }
    resultCache.set(key, {
        value,
        timestamp: Date.now(),
        ttl
    });
}

async function fetchMusixmatchLyricsUncached({ artist, title, album = '', duration = 0 }) {
    if (isCircuitOpen()) return null;

    const baseParams = {
        q_track: title,
        q_artist: artist
    };
    const attempts = [];
    if (album || duration > 0) {
        attempts.push({
            ...baseParams,
            ...(album ? { q_album: album } : {}),
            ...(duration > 0 ? { q_duration: Math.round(duration).toString() } : {})
        });
    }
    // Album/duration metadata is often wrong; retry with the loosest query.
    attempts.push(baseParams);

    for (const params of attempts) {
        const payload = await fetchMacroSubtitles(params);
        const macroCalls = payload?.message?.body?.macro_calls;
        if (!macroCalls || typeof macroCalls !== 'object') continue;

        const track = macroCalls?.['matcher.track.get']?.message?.body?.track;
        if (!isUsableTrack(track, { artist, title, duration })) continue;

        const subtitleBody =
            macroCalls?.['track.subtitles.get']?.message?.body?.subtitle_list?.[0]?.subtitle?.subtitle_body || '';
        const plainLyrics = sanitizePlainLyrics(
            macroCalls?.['track.lyrics.get']?.message?.body?.lyrics?.lyrics_body || ''
        );

        if (!subtitleBody && !plainLyrics) continue;

        return {
            provider: 'musixmatch',
            syncedLyrics: subtitleBody || '',
            plainLyrics,
            matchedCandidate: `${track.track_name || title} - ${track.artist_name || artist}`
        };
    }

    logOnce('MUSIXMATCH', `No usable match for "${title}" by "${artist}"`);
    return null;
}

/**
 * Fetch lyrics from Musixmatch with token refresh, retries, request
 * de-duplication and a short-lived result cache.
 */
async function fetchMusixmatchLyrics(query) {
    const key = buildQueryKey(query);
    const cached = readResultCache(key);
    if (cached !== undefined) return cached;

    const inFlight = inFlightRequests.get(key);
    if (inFlight) return inFlight;

    const promise = fetchMusixmatchLyricsUncached(query)
        .catch((error) => {
            logOnce('MUSIXMATCH', `Lookup failed: ${error?.message || error}`);
            return null;
        })
        .then((result) => {
            writeResultCache(key, result);
            return result;
        })
        .finally(() => {
            inFlightRequests.delete(key);
        });

    inFlightRequests.set(key, promise);
    return promise;
}

module.exports = {
    fetchMusixmatchLyrics
};
