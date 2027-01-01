// Spotify Web API client.
// Auth: Authorization Code flow (server-side; client secret stays on the server, never the browser).
// Tokens persisted to ~/.heos-controller/spotify-tokens.json.
// Playback: Spotify Connect — HEOS speakers register themselves as Connect devices,
// so we just transfer playback to one and HEOS handles the audio.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TOKEN_DIR = path.join(os.homedir(), '.heos-controller');
const TOKEN_FILE = path.join(TOKEN_DIR, 'spotify-tokens.json');

const SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'playlist-read-private',
  'user-library-read',
].join(' ');

// Every Spotify request (API and token endpoint) is capped at 10s. Node's fetch
// otherwise waits up to 300s for headers, and a hung token refresh would stall
// every caller sharing it.
const SPOTIFY_TIMEOUT_MS = 10_000;
// Playback commands (transfer, play) answer in a few hundred ms when they
// work. A 10s hang, retried once, would burn more than the client's whole
// 20s /api/play budget on a single call — so these get a tighter per-attempt
// cap and the play handler's own deadline decides whether to try again.
const SPOTIFY_PLAYBACK_TIMEOUT_MS = 6000;
// Monotonic clock for cache ages (see heos.js: the Pi has no RTC).
const mono = () => performance.now();

let cached = null; // { access_token, refresh_token, expires_at }

function loadTokens() {
  if (cached) return cached;
  try {
    cached = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    return cached;
  } catch {
    return null;
  }
}

function saveTokens(tokens) {
  // Memory first: Spotify may have just rotated the refresh token, and losing
  // it to a failed disk write (full SD card) would force a re-auth on the next
  // refresh. The in-memory copy keeps the process working until restart.
  cached = tokens;
  fs.mkdirSync(TOKEN_DIR, { recursive: true });
  // Write-then-rename so a power cut mid-write can't leave a truncated file
  // (which loadTokens would read as "not connected" → OAuth via SSH tunnel).
  // Refresh tokens are bearer credentials; create the file owner-only.
  const tmp = `${TOKEN_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(tokens), { mode: 0o600 });
  // writeFileSync's mode only applies on create; tighten a leftover tmp too.
  try { fs.chmodSync(tmp, 0o600); }
  catch (e) { console.warn('[spotify] token chmod failed:', e.message); }
  fs.renameSync(tmp, TOKEN_FILE);
}

/** @returns {boolean} true when persisted Spotify tokens exist. */
export function isConnected() {
  return !!loadTokens();
}

/** @returns {string} OAuth redirect URI (loopback IP — Spotify's 2025 policy disallows http://localhost). */
export function getRedirectUri() {
  const port = process.env.PORT || 8080;
  // Spotify's 2025 policy: HTTPS required for all redirect URIs EXCEPT loopback IPs
  // (http://127.0.0.1 and http://[::1] are allowed; plain http://localhost is not).
  return `http://127.0.0.1:${port}/api/spotify/callback`;
}

/** @param {string} state - opaque CSRF token forwarded back via callback. @returns {string} authorize URL. */
export function getAuthUrl(state) {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  if (!clientId) throw new Error('SPOTIFY_CLIENT_ID not set');
  const url = new URL('https://accounts.spotify.com/authorize');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', getRedirectUri());
  url.searchParams.set('scope', SCOPES);
  url.searchParams.set('state', state);
  return url.toString();
}

/** @param {string} code - authorization code from Spotify callback. Persists tokens to disk. */
export async function exchangeCode(code) {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: getRedirectUri(),
  });
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
    signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Spotify token exchange failed: ${res.status} ${await res.text()}`);
  const t = await res.json();
  saveTokens({
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: Date.now() + (t.expires_in - 60) * 1000,
  });
  // Fresh OAuth — clear any prior refresh-failure backoff so the next
  // accessToken() call doesn't bounce off a stale 30s window.
  refreshFailedUntil = 0;
}

// Single-flight: concurrent callers share one refresh round-trip. Spotify rotates
// the refresh_token on each call, so two parallel refreshes would invalidate one
// another and lock the user out.
let inflightRefresh = null;
// After a refresh fails (revoked refresh_token, NTP skew, etc.), short-circuit
// further refresh attempts for 30s. Without this, every accessToken() caller
// re-tries the refresh — the 5s playback poll alone fires 12 wasted refresh
// requests per minute against a known-broken token, plus log noise. Cleared
// on success and on a fresh exchangeCode().
const REFRESH_BACKOFF_MS = 30_000;
let refreshFailedUntil = 0;

// Refresh-error taxonomy: unrecoverable failures (refresh_token revoked, no
// tokens at all) set the 30s backoff and translate to REAUTH_SENTINEL up the
// stack — those need user action. Transient failures (network blip, 5xx, 429
// on the token endpoint) propagate as plain errors so the next caller can
// retry on its own; without this split, one bad DNS lookup locks the user
// into a 30s "reconnect Spotify" banner for a wholly-recoverable problem.
function refreshError(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// Codes treated as unrecoverable — set backoff AND surface as REAUTH.
const UNRECOVERABLE_REFRESH_CODES = new Set([
  'INVALID_GRANT',  // refresh_token revoked / no longer valid
  'NOT_CONNECTED',  // no tokens.json on disk
  'UNKNOWN',        // 4xx that isn't invalid_grant — likely client_id/secret mismatch
  'REFRESH_BACKOFF', // already in the 30s window after a prior unrecoverable
]);

async function refresh() {
  if (refreshFailedUntil > Date.now()) {
    throw refreshError('Spotify refresh in backoff window', 'REFRESH_BACKOFF');
  }
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = (async () => {
    const tokens = loadTokens();
    if (!tokens?.refresh_token) throw refreshError('Spotify not connected', 'NOT_CONNECTED');
    const clientId = process.env.SPOTIFY_CLIENT_ID;
    const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
    const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
    });
    let res;
    try {
      res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
      });
    } catch (netErr) {
      // DNS / ECONNRESET / TCP timeout — pure network-layer failure. Caller
      // retries on next request; no backoff, no banner.
      throw refreshError(`Spotify refresh network error: ${netErr.message}`, 'NETWORK');
    }
    if (!res.ok) {
      const text = await res.text();
      // Spotify follows RFC 6749 §5.2 — error responses are JSON with an
      // `error` field. `invalid_grant` specifically means the refresh_token
      // is dead and only user reauth can recover. Other 4xx are usually
      // wrong client credentials (treat as unrecoverable so we don't loop).
      let oauthError = null;
      try { oauthError = JSON.parse(text)?.error || null; } catch { /* not JSON */ }
      let code;
      if (oauthError === 'invalid_grant') code = 'INVALID_GRANT';
      else if (res.status === 429 || (res.status >= 500 && res.status < 600)) code = 'TRANSIENT';
      else code = 'UNKNOWN';
      throw refreshError(`Spotify refresh failed: ${res.status} ${text}`, code);
    }
    const t = await res.json();
    saveTokens({
      access_token: t.access_token,
      refresh_token: t.refresh_token || tokens.refresh_token,
      expires_at: Date.now() + (t.expires_in - 60) * 1000,
    });
  })();
  try {
    await inflightRefresh;
    refreshFailedUntil = 0;
  } catch (e) {
    if (UNRECOVERABLE_REFRESH_CODES.has(e.code)) {
      refreshFailedUntil = Date.now() + REFRESH_BACKOFF_MS;
    }
    throw e;
  } finally {
    inflightRefresh = null;
  }
}

// Test seam: reset the refresh backoff so a test that simulates a failed
// refresh doesn't poison subsequent test cases that share module state.
export function _resetRefreshBackoff() {
  refreshFailedUntil = 0;
}

// Sentinel thrown when Spotify auth is unrecoverable (refresh token revoked,
// access token rejected). Routes translate this to HTTP 401 + code:'reauth'
// so the UI can surface the reconnect banner without parsing error text.
export const REAUTH_SENTINEL = 'SPOTIFY_REAUTH_REQUIRED';

async function accessToken({ force = false } = {}) {
  let tokens = loadTokens();
  // No tokens at all is the same user-facing state as a revoked login: the
  // UI needs its "connect Spotify" banner, not a misleading downstream error
  // (e.g. /api/play swallowing it into "your zones aren't visible").
  if (!tokens) throw new Error(REAUTH_SENTINEL);
  if (force || Date.now() >= tokens.expires_at) {
    try { await refresh(); }
    catch (e) {
      // Unrecoverable refresh failures need user reauth — surface the sentinel
      // so the UI flips its banner. Transient failures (network, 5xx, 429)
      // propagate as-is so the user sees "Couldn't reach Spotify, try again"
      // instead of an out-of-place "reconnect Spotify" prompt for a DNS blip.
      if (UNRECOVERABLE_REFRESH_CODES.has(e.code)) throw new Error(REAUTH_SENTINEL);
      throw e;
    }
    tokens = loadTokens();
  }
  return tokens.access_token;
}

export const _accessTokenForDebug = () => accessToken();

// Proactive refresh. accessToken() only refreshes once the token has already
// expired, so the first Spotify call after expiry — very often a play tap —
// paid a full token round-trip (~300ms on the Pi) before it could start. The
// bootstrap calls this from its 60s background tick, so the token is renewed
// a few minutes early and a user-facing request never waits on a refresh.
// Silent on failure: the lazy path in accessToken() still owns error surfacing.
const PROACTIVE_REFRESH_WINDOW_MS = 5 * 60 * 1000;
export async function refreshIfExpiringSoon(windowMs = PROACTIVE_REFRESH_WINDOW_MS) {
  const tokens = loadTokens();
  if (!tokens?.refresh_token) return false;
  if (Date.now() < tokens.expires_at - windowMs) return false;
  try {
    await refresh();
    return true;
  } catch {
    return false;
  }
}

const SPOTIFY_RETRY_DELAY_MS = 500;
// Cap concurrent fetches to Spotify so a burst of taps (e.g. rapid zone
// toggles + plays) can't fan out enough requests to trip the per-user rate
// limit. 4 is well below Spotify's bucket and leaves headroom for the UI's
// background polls (devices, playback) to slip through alongside a play.
const SPOTIFY_MAX_CONCURRENT = 4;
let spotifyInflight = 0;
const spotifyWaiters = [];
async function acquireSlot() {
  if (spotifyInflight < SPOTIFY_MAX_CONCURRENT) {
    spotifyInflight++;
    return;
  }
  await new Promise((resolve) => spotifyWaiters.push(resolve));
  spotifyInflight++;
}
function releaseSlot() {
  spotifyInflight--;
  const next = spotifyWaiters.shift();
  if (next) next();
}

// One retry on transient failures (5xx, 429, network/timeout). Mutating ops
// (PUT play, PUT transfer) are idempotent for our usage — playing the same
// URI twice or transferring to the same device twice is a no-op — so we don't
// need to discriminate by method. Cap at 1 retry: more would risk piling on
// during a real Spotify outage.
async function api(pathAndQuery, init = {}, { timeoutMs = SPOTIFY_TIMEOUT_MS } = {}) {
  // Resolve (and if needed refresh) the token BEFORE taking a slot, so callers
  // waiting on a slow refresh don't hold all the slots and starve everyone.
  await accessToken();
  await acquireSlot();
  try {
    return await apiInner(pathAndQuery, init, timeoutMs);
  } finally {
    releaseSlot();
  }
}

async function apiInner(pathAndQuery, init = {}, timeoutMs = SPOTIFY_TIMEOUT_MS) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, SPOTIFY_RETRY_DELAY_MS));
    }
    const token = await accessToken();
    let res;
    try {
      res = await fetch(`https://api.spotify.com/v1${pathAndQuery}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          ...(init.headers || {}),
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      });
    } catch (e) {
      // Network-level failure (DNS, ECONNRESET, AbortSignal.timeout). Retry
      // once; on second failure translate to a user-friendly message rather
      // than leaking node's internal error name.
      if (attempt === 0) continue;
      throw new Error("Couldn't reach Spotify (network blip). Try again.");
    }

    if (res.status === 204) return null;
    // 401 = access token rejected. Refresh only happens when the LOCAL clock
    // says the token expired, and a Pi has no RTC — after a power cut it can
    // boot hours behind until NTP syncs, so an expired token looks valid.
    // Force one refresh and retry before telling the user to reconnect. Skip
    // the refresh if a concurrent caller already replaced the token.
    if (res.status === 401) {
      if (attempt > 0) throw new Error(REAUTH_SENTINEL);
      if (loadTokens()?.access_token === token) await accessToken({ force: true });
      continue;
    }
    if (res.ok) {
      const ct = res.headers.get('content-type') || '';
      return ct.includes('application/json') ? res.json() : null;
    }

    const transient = res.status === 429 || (res.status >= 500 && res.status < 600);
    if (transient && attempt === 0) continue;

    const body = await res.text();
    if (res.status === 429) {
      throw new Error('Spotify is throttling us, give it a moment.');
    }
    if (res.status >= 500 && res.status < 600) {
      throw new Error('Spotify is having a hiccup — try again in a sec.');
    }
    // /me/devices returns 404 "Service not found" when no Spotify Connect devices
    // are registered to the account. Wake the speakers up by opening Spotify on your
    // phone and selecting them from the device picker, or sign into Spotify inside the HEOS app.
    if (res.status === 404 && pathAndQuery.startsWith('/me/') && /Service not found/i.test(body)) {
      throw new Error(
        'No Spotify Connect devices registered to your account. Open Spotify on your phone, tap the device picker, and select your HEOS speaker once to register it. Or sign into Spotify in the HEOS app (Music → Spotify).'
      );
    }
    throw new Error(`Spotify API ${pathAndQuery} failed: ${res.status} ${body}`);
  }
  // Loop always throws or returns above; this is just a typescript-friendly fallback.
  throw new Error("Couldn't reach Spotify (network blip). Try again.");
}

// Spotify rejects unknown values in the type= query. Whitelist against the
// official enum so a typo or attacker-controlled value can't make the upstream
// 4xx and bubble back as our error.
const VALID_SEARCH_TYPES = new Set(['track', 'playlist', 'album', 'artist', 'show', 'episode']);
// Results per type. The UI shows ~8 rows before scrolling, and Spotify's raw
// default (20/type, every field) made a 3-type search ~200KB of JSON relayed
// to a tablet over Wi-Fi. 10/type plus the field trim below keeps it a few KB.
const SEARCH_LIMIT = 10;
// Short-lived cache for repeat queries (backspacing, re-typing the same
// search, two tablets searching the same thing). Keyed on the exact query +
// types; Map insertion order doubles as LRU order.
const SEARCH_CACHE_TTL_MS = 30_000;
const SEARCH_CACHE_CAP = 50;
const searchCache = new Map(); // key → { at, value }

const pickImages = (images) => (Array.isArray(images) ? images.filter(Boolean).map((i) => ({ url: i.url })) : []);
const pickArtists = (artists) => (Array.isArray(artists) ? artists.filter(Boolean).map((a) => ({ name: a.name })) : []);
// Trim a raw Spotify search payload to the fields the UI renders, keeping the
// same shape so the client normalizer doesn't care. null items (region-locked,
// deleted) are preserved as null — the client already filters them.
function slimSearch(r) {
  if (!r || typeof r !== 'object') return r;
  const out = {};
  if (r.tracks) {
    out.tracks = { items: (r.tracks.items || []).map((t) => t && ({
      name: t.name, uri: t.uri, artists: pickArtists(t.artists),
      album: t.album ? { uri: t.album.uri, name: t.album.name, images: pickImages(t.album.images) } : null,
    })) };
  }
  if (r.playlists) {
    out.playlists = { items: (r.playlists.items || []).map((p) => p && ({
      name: p.name, uri: p.uri, images: pickImages(p.images),
      owner: p.owner ? { display_name: p.owner.display_name } : null,
    })) };
  }
  if (r.albums) {
    out.albums = { items: (r.albums.items || []).map((a) => a && ({
      name: a.name, uri: a.uri, images: pickImages(a.images), artists: pickArtists(a.artists),
    })) };
  }
  for (const k of ['artists', 'shows', 'episodes']) if (r[k]) out[k] = r[k];
  return out;
}

/** @param {string} query @param {string[]} types - filtered against Spotify's enum. @returns {Promise<object>} search payload, trimmed to the fields the UI renders. */
export async function search(query, types = ['track']) {
  const filtered = types.filter((t) => VALID_SEARCH_TYPES.has(t));
  if (!filtered.length) throw new Error('search requires at least one valid type');
  const key = `${filtered.join(',')}|${query}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    searchCache.set(key, hit);
    return hit.value;
  }
  const q = new URLSearchParams({ q: query, type: filtered.join(','), limit: String(SEARCH_LIMIT) });
  const value = slimSearch(await api(`/search?${q}`));
  searchCache.delete(key);
  searchCache.set(key, { at: Date.now(), value });
  while (searchCache.size > SEARCH_CACHE_CAP) searchCache.delete(searchCache.keys().next().value);
  return value;
}

// Device-list cache. /api/play needs the live Connect device list on every
// tap, and that round-trip (~200-400ms) sat directly on the critical path.
// Zone selection prefetches it and the 60s background poll refreshes it, so a
// play that follows within maxAgeMs reuses a list that's seconds old instead
// of waiting on Spotify. Concurrent callers share one in-flight request.
let devicesCache = null; // { at, devices }
let devicesInflight = null;

/**
 * @param {{maxAgeMs?: number}} [opts] - accept a cached list at most this old.
 *   0 (default) always fetches (joining an in-flight fetch if one is running).
 * @returns {Promise<Array<{id:string,name:string,type:string,is_active:boolean}>>} Spotify Connect devices visible to this user.
 */
export async function getDevices({ maxAgeMs = 0 } = {}) {
  if (maxAgeMs > 0 && devicesCache && mono() - devicesCache.at <= maxAgeMs) {
    return devicesCache.devices;
  }
  if (devicesInflight) return devicesInflight;
  devicesInflight = (async () => {
    try {
      const r = await api('/me/player/devices');
      const devices = r?.devices || [];
      devicesCache = { at: mono(), devices };
      return devices;
    } finally {
      devicesInflight = null;
    }
  })();
  return devicesInflight;
}

/** @returns {Array|null} the most recently fetched device list (no network), or null. */
export function peekDevices() {
  return devicesCache?.devices || null;
}

/** @param {string} deviceId @param {boolean} play - resume after transfer. */
export async function transferPlayback(deviceId, play = true) {
  return api('/me/player', {
    method: 'PUT',
    body: JSON.stringify({ device_ids: [deviceId], play }),
  }, { timeoutMs: SPOTIFY_PLAYBACK_TIMEOUT_MS });
}

/** @param {string} deviceId @param {{contextUri?:string,uris?:string[],offsetUri?:string}} args */
export async function play(deviceId, { contextUri, uris, offsetUri } = {}) {
  const body = {};
  if (contextUri) body.context_uri = contextUri;
  if (uris) body.uris = uris;
  if (offsetUri) body.offset = { uri: offsetUri };
  return api(`/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  }, { timeoutMs: SPOTIFY_PLAYBACK_TIMEOUT_MS });
}

// Pause the currently-active Spotify session, whichever device owns it. Used
// by the "kill session" button when playback is stuck on the wrong speaker
// (e.g. wife's Echo Dot grabbed the session). Idempotent — when nothing is
// playing, Spotify 404s with NO_ACTIVE_DEVICE; we swallow it so the button
// behaves like "make sure nothing is playing" rather than erroring.
export async function pauseActive() {
  try {
    return await api('/me/player/pause', { method: 'PUT' });
  } catch (e) {
    if (/NO_ACTIVE_DEVICE|Player command failed/i.test(e.message)) return null;
    throw e;
  }
}

/** @param {number} positionMs - clamped at the call site; Spotify rejects negatives. */
export async function seek(positionMs) {
  const ms = Math.max(0, Math.floor(positionMs));
  return api(`/me/player/seek?position_ms=${ms}`, { method: 'PUT' });
}

/** @param {boolean} on */
export async function setShuffle(on) {
  return api(`/me/player/shuffle?state=${on ? 'true' : 'false'}`, { method: 'PUT' });
}

/** @param {'off'|'context'|'track'} mode */
export async function setRepeat(mode) {
  if (!['off', 'context', 'track'].includes(mode)) throw new Error('invalid repeat mode');
  return api(`/me/player/repeat?state=${mode}`, { method: 'PUT' });
}

/**
 * F3: track progress polling. Spotify is the source of truth for position
 * within a track (HEOS doesn't expose it). Also returns track metadata —
 * when playback is via Spotify Connect, HEOS's get_now_playing_media returns
 * no song/title, so the UI uses these fields for the Now Playing card.
 */
export async function getPlayback() {
  const r = await api('/me/player');
  if (!r || !r.item) return null;
  const item = r.item;
  const artist = (item.artists || []).map((a) => a.name).filter(Boolean).join(', ');
  return {
    progress_ms: r.progress_ms ?? 0,
    duration_ms: item.duration_ms ?? 0,
    is_playing: !!r.is_playing,
    track_id: item.id || null,
    song: item.name || '',
    artist,
    album: item.album?.name || '',
    image_url: item.album?.images?.[0]?.url || '',
    shuffle_state: !!r.shuffle_state,
    repeat_state: r.repeat_state || 'off',
    // Active Connect device — surfaced so the client can detect when a
    // foreign device (Echo Dot, phone, laptop) steals the session away from
    // the HEOS speaker we just transferred to.
    device_id: r.device?.id || null,
    device_name: r.device?.name || '',
  };
}

/**
 * Up-next queue. The frontend uses queue[0] to optimistically swap the Now
 * Playing title/art the instant the user taps Next, instead of waiting the
 * 500-1500ms it takes Spotify to propagate a Connect-relayed skip.
 * Trimmed to {song, artist, image_url, uri} per item and capped at 5 — we
 * only need queue[0] today, but a small lookahead is cheap and lets a
 * double-tap still hit a known title.
 * @returns {Promise<Array<{song:string,artist:string,image_url:string,uri:string}>>}
 */
export async function getQueue() {
  const r = await api('/me/player/queue');
  const items = r?.queue || [];
  return items.slice(0, 5).map((it) => ({
    song: it?.name || '',
    artist: (it?.artists || []).map((a) => a?.name).filter(Boolean).join(', '),
    image_url: it?.album?.images?.[0]?.url || '',
    uri: it?.uri || '',
  }));
}

// trackId → slim track. Track → album is immutable, and replays from Quick
// Picks are the common case, so a hit skips a Spotify round-trip entirely.
const TRACK_CACHE_CAP = 200;
const trackCache = new Map();

/**
 * Look up a single track. Used by /api/play to resolve a track's parent album,
 * so we can play the track inside its album context (offset = track URI). That
 * lets Spotify's account-level Autoplay extend with similar songs after the
 * album finishes — bare `uris: [track]` plays the one track and stops.
 * @param {string} trackId
 * @returns {Promise<{id:string,uri:string,album:{uri:string,name:string}|null}>} slim track (cached).
 */
export async function getTrack(trackId) {
  const hit = trackCache.get(trackId);
  if (hit) {
    trackCache.delete(trackId);
    trackCache.set(trackId, hit);
    return hit;
  }
  const t = await api(`/tracks/${encodeURIComponent(trackId)}`);
  // Only what the play handler reads; the full object is ~5KB each.
  const slim = t ? { id: t.id, uri: t.uri, album: t.album ? { uri: t.album.uri, name: t.album.name } : null } : t;
  if (slim?.album?.uri) {
    trackCache.set(trackId, slim);
    while (trackCache.size > TRACK_CACHE_CAP) trackCache.delete(trackCache.keys().next().value);
  }
  return slim;
}
