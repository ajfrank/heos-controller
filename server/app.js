import express from 'express';
import compression from 'compression';
import { WebSocketServer } from 'ws';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { readJson, writeJson } from './persist.js';
import { findMatchingDevice } from './wake.js';
import { REAUTH_SENTINEL } from './spotify.js';
import { resolveZones, getAvrSpeakers, getConfiguredZoneNames } from './zones.js';
import { createPlayerCache } from './player-cache.js';
import * as denonAvr from './denon-avr.js';

// Centralized error → response translation for routes that touch Spotify.
// REAUTH_SENTINEL → 401 + code:'reauth' so the UI can flip the banner without
// scraping error text. Everything else → opaque 500.
function sendErr(res, e) {
  if (e?.message === REAUTH_SENTINEL) {
    return res.status(401).json({ error: 'Reconnect Spotify', code: 'reauth' });
  }
  res.status(500).json({ error: e.message });
}

// Allow-list of browser origins permitted to drive the API and the WS. Same
// env var, used in two places (CSRF middleware in createApp, verifyClient in
// attachWebSocket) so adding the Pi's hostname turns BOTH on at once. Default
// covers the served-from-server origins (:8080) plus Vite's dev server (:5173).
function parseAllowedOrigins() {
  return new Set(
    (process.env.WS_ALLOWED_ORIGINS ||
      'http://localhost:8080,http://127.0.0.1:8080,http://localhost:5173,http://127.0.0.1:5173')
      .split(',')
      .map((s) => normalizeOrigin(s.trim()))
      .filter(Boolean),
  );
}

// Strip trailing dots from the host portion of an Origin URL. iOS Safari (and
// some other mDNS resolvers) navigate to `http://heos.local./` with a trailing
// period, and the browser then sends `Origin: http://heos.local.:8080` on the
// WS handshake — which won't match `http://heos.local:8080` in the allow-list.
// Normalizing both sides of the comparison (parse + lookup) means the env var
// only needs the canonical form. Returns the input unchanged on parse failure
// so we don't accidentally widen the allow-list.
function normalizeOrigin(origin) {
  if (!origin) return origin;
  try {
    const u = new URL(origin);
    if (u.hostname.endsWith('.')) {
      u.hostname = u.hostname.replace(/\.+$/, '');
    }
    return u.origin;
  } catch {
    return origin;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RECENTS_FILE = 'recents.json';
const RECENTS_CAP = 8;
// Append-only log of every successful play; used to derive the "Often" row in
// Quick Picks. Capped at 200 so a year of heavy use stays under ~80KB on disk.
// Window of 7 days + min-plays threshold keeps stale items from squatting in
// the row long after the user has moved on.
const PLAY_LOG_FILE = 'play-log.json';
const PLAY_LOG_CAP = 200;
const FREQUENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const FREQUENT_CAP = 4;
const FREQUENT_MIN_PLAYS = 2;
// Persisted pid → Spotify device_id map. Spotify's /me/player/devices only
// lists currently-advertising Connect devices, but PUT /me/player accepts a
// device_id from any device Spotify has seen recently and will trigger a
// wake handshake. Caching IDs from successful plays gives us a wake path
// for sleeping speakers without making the wife touch her phone.
const DEVICE_CACHE_FILE = 'spotify-devices.json';
// Spotify URI shape: spotify:<type>:<base62-id>. Only the playable types are
// allowed (no spotify:user:..., no spotify:local:..., no playlists with
// embedded user paths). Keeps /api/play from forwarding garbage upstream.
const SPOTIFY_URI_RE = /^spotify:(track|album|playlist|artist|episode|show):[A-Za-z0-9]+$/;
// Spotify's way of saying "I don't know this device_id." Only meaningful on a
// transferPlayback failure — that's Spotify rejecting the id itself, which is
// the one signal that a cached entry is genuinely dead and worth pruning.
const DEVICE_UNKNOWN_RE = /not found|NO_ACTIVE_DEVICE|Device not found/i;
// The same surface errors from PUT /me/player/play mean something different:
// the transfer was accepted, the daemon just hasn't finished coming up. Those
// are retriable, NOT a reason to throw away the cached id.
const DEVICE_WAKING_RE = /not found|NO_ACTIVE_DEVICE|Device not found|Restriction violated/i;
// Timing for /api/play. Overridable via createApp({ timing }) so tests can run
// the ladders without sitting out real seconds.
const DEFAULT_PLAY_TIMING = {
  // Total server-side budget for one /api/play, measured from arrival (so
  // time queued behind a zone regroup counts). Must stay under the client's
  // 20s timeout (web/src/api.js): answering late means the UI already showed
  // an error while music starts anyway, and the re-tap double-plays.
  budgetMs: 17_000,
  // Backoff ladder for the post-wake play. First entry is 0 (immediate
  // attempt). A speaker in deep standby can take 5-10s for its Connect daemon
  // to come up; the old 2.8s ladder failed those and made the user tap again.
  // Each step only runs if the budget still has room (see ladderReserveMs).
  wakeRetryDelaysMs: [0, 700, 1200, 2000, 3000, 4000],
  // Pause before the second transfer poke on the wake path.
  transferRetryDelayMs: 1000,
  // Don't start another retry unless this much budget would remain after its
  // delay — enough for one Spotify round-trip plus the rollback.
  ladderReserveMs: 1500,
  // Minimum budget left to attempt a whole second play (stale-cache / live-
  // gone recovery): regroup + transfer + play.
  recoveryMinMs: 4000,
};
// How long /api/play waits for a volume it doesn't know yet (speaker was
// unreachable when we hydrated). Best-effort: without it the post-wake
// restore has nothing to restore to.
const PLAY_VOLUME_PROBE_MS = 750;
// How stale a Spotify device list /api/play will accept. Zone selection
// prefetches the list and the background poll refreshes it, so a play tap
// shortly after picking zones skips a ~300ms Spotify round-trip. A Connect
// device doesn't fall asleep within seconds of being listed; if one somehow
// did, the live-path recovery below re-resolves against a fresh list.
const PLAY_DEVICES_MAX_AGE_MS = 10_000;
// How long a pid must stay absent from state.players before refreshDeviceCache
// drops its cached Spotify device id. 30 min is far past any nap or mesh
// hiccup (player-cache.js smooths up to 30s) but still collects entries for
// speakers that were genuinely renamed or retired. See refreshDeviceCache.
const DEVICE_CACHE_PRUNE_AFTER_MS = 30 * 60 * 1000;
// pid → first poll at which it went missing. Module scope: refreshDeviceCache
// is called on a timer from the bootstrap, so there's one logical poller per
// process. Cleared as soon as the pid reappears.
const deviceCacheAbsentSince = new Map();

// Test seam: drop the absence bookkeeping so one test's partial player list
// can't leak a pending prune into the next.
export function _resetDeviceCacheAbsence() { deviceCacheAbsentSince.clear(); }

// Only https (or empty) art may reach <img src> — a hand-edited or corrupted
// recents/play-log entry with `javascript:` must never render.
const isSafeArt = (a) => typeof a === 'string' && (a === '' || /^https:\/\//.test(a));
const WS_HEARTBEAT_MS = 30_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Resolve to the promise's value, or null if it takes longer than `ms`. The
// underlying promise's rejection is swallowed — a late rejection would
// otherwise be unhandled, and index.js exits the process on those.
function within(promise, ms) {
  let t;
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((r) => { t = setTimeout(() => r(null), ms); }),
  ]).finally(() => clearTimeout(t));
}

// Spotify's raw playback errors ("Spotify API /me/player/play?device_id=…
// failed: 403 {json}") are useless in a toast. Keep the raw text in the log,
// show something actionable.
function playErrorMessage(e, speakerName) {
  const m = e?.message || '';
  if (/PREMIUM_REQUIRED/i.test(m)) return 'Spotify Premium is required to play on your speakers.';
  if (/^Spotify API \//.test(m)) {
    console.warn('[spotify] playback failed:', m);
    return `Spotify couldn't start playback${speakerName ? ` on ${speakerName}` : ''}. Try again in a moment.`;
  }
  return m;
}

// Volume, now-playing and play state for one player. Shared by the boot
// hydrate, the reconnect resync, and players that join after boot — the last
// one matters most: a speaker asleep at boot had no volume on record, so the
// post-wake restore in /api/play skipped it and it played at HEOS's ~80
// wake-up default. Never throws.
async function hydratePlayer(heos, state, pid, log = console) {
  try {
    // get_now_playing_media doesn't include playback state — fetch it
    // separately so the UI's play/pause button reflects reality on first paint.
    const [v, np, ps] = await Promise.all([
      heos.getVolume(pid),
      heos.getNowPlaying(pid),
      heos.getPlayState(pid).catch(() => null),
    ]);
    if (v != null) state.setVolume(pid, v);
    if (np) state.setNowPlaying(pid, ps ? { ...np, state: ps } : np);
  } catch (e) {
    log.warn?.(`[heos] hydrate ${pid} failed:`, e.message);
  }
}

// Record pid → device_id for every Spotify device whose name matches a HEOS
// player. Mutates `cache`; returns true if anything changed.
function seedDeviceCache(cache, devices, players) {
  let changed = false;
  for (const d of devices) {
    const name = (d.name || '').trim().toLowerCase();
    if (!name || !d.id) continue;
    const player = players.find((p) => (p.name || '').trim().toLowerCase() === name);
    if (player && cache[player.pid] !== d.id) {
      cache[player.pid] = d.id;
      changed = true;
    }
  }
  return changed;
}

// Read-modify-write against the CURRENT file, never a snapshot taken before an
// await: /api/play holds its snapshot for seconds, and writing it back would
// clobber whatever the background device poll stored in the meantime.
function updateDeviceCache(persist, mutate) {
  try {
    const cache = persist.read(DEVICE_CACHE_FILE, {}) || {};
    mutate(cache);
    persist.write(DEVICE_CACHE_FILE, cache);
  } catch (e) {
    console.warn('[heos] device cache persist failed:', e.message);
  }
}

export function createApp({ heos, spotify, state, avr = denonAvr, persist = { read: readJson, write: writeJson }, timing = {} }) {
  const T = { ...DEFAULT_PLAY_TIMING, ...timing };
  // Allow `heos` to be passed as either an instance or a getter, so the bootstrap
  // can swap in the real client after async discovery without holding up listen().
  const getH = typeof heos === 'function' ? heos : () => heos;

  // Serialize mutations that read state.activePids and then act (zone toggles
  // and play). Without this, two interleaved requests can each snapshot prior,
  // mutate, then roll back — clobbering each other. heos.applyGroup has its
  // own coalescer, but that's per-HEOS-call, not per-route; race windows still
  // exist around the snapshot/apply pair. Single chained promise; cheap.
  let groupChain = Promise.resolve();
  function serializeGroupOp(fn) {
    const next = groupChain.then(fn, fn);
    // Don't poison the chain on rejection — rejections should reach the caller
    // via `next`, but the chain itself should keep accepting work.
    groupChain = next.catch(() => {});
    return next;
  }

  // The pid HEOS is actually using as group leader, as far as we last told
  // it. /api/play may promote a non-first pid (whichever one Spotify can see),
  // and transport controls / stop-all must target that leader, not a slave.
  let lastLeaderPid = null;
  const leaderPid = () => {
    const pids = state.activePids;
    return lastLeaderPid && pids.includes(lastLeaderPid) ? lastLeaderPid : pids[0];
  };
  const readDeviceCache = () => persist.read(DEVICE_CACHE_FILE, {}) || {};
  // Order active pids leader-first using the same preference /api/play uses
  // (a speaker Spotify can currently see, else one with a cached device id),
  // based on what we already know — no network. When the zone-select
  // pre-group picks the same leader play will, play's forced re-group is a
  // no-op (see HeosClient._isFreshlyApplied).
  const orderLeaderFirst = (pids) => {
    if (pids.length < 2) return pids;
    const cache = readDeviceCache();
    const live = findMatchingDevice(spotify.peekDevices?.() || [], pids, state.players, cache);
    const lead = live?.leaderPid ?? pids.find((p) => cache[p]) ?? pids[0];
    return [lead, ...pids.filter((p) => p !== lead)];
  };

  const app = express();
  // Gzip the bundle (~603KB → ~180KB) and JSON responses. Place before
  // express.static so the static middleware's response stream gets compressed.
  app.use(compression());
  app.use(express.json());

  // CSRF defense for /api/* mutations. A malicious page on attacker.com could
  // simple-form-post to http://heos.local:8080/api/spotify/disconnect (or any
  // other state-changing route) without us ever loading. Browsers always set
  // Origin on cross-origin requests, so reject any request whose Origin is set
  // but NOT in the allow-list. Header-less requests (curl, server-to-server,
  // some same-origin native fetches) pass through — they aren't a browser CSRF
  // vector. GETs are exempt (the only mutation-via-GET path we have is the
  // OAuth callback, which is bound to a single-use state token already).
  const allowedOrigins = parseAllowedOrigins();
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.get('Origin');
    if (!origin || allowedOrigins.has(normalizeOrigin(origin))) return next();
    res.status(403).json({ error: 'forbidden origin' });
  });

  // Readiness: routes that need a HEOS client return 503 until the bootstrap calls
  // app.locals.setHeosReady(). /api/state and OAuth don't touch heos so they pass through.
  // setHeosNotReady flips back on socket disconnect so /api/play can't fire into
  // a dead socket during the 5s reconnect window and surface a raw
  // "HEOS not connected" — the bootstrap re-sets ready when the client reconnects.
  let heosReady = false;
  app.locals.setHeosReady = () => { heosReady = true; };
  app.locals.setHeosNotReady = () => { heosReady = false; };
  // Routes that never call getH(). Spotify-only surfaces stay usable while
  // HEOS is still connecting — which, if the speakers are powered off, is
  // forever. Without this the search box and the now-playing bar both answer
  // 503 "starting up" indefinitely and the app reads as dead.
  const READY_EXEMPT = new Set([
    '/api/state',
    '/api/spotify/login',
    '/api/spotify/callback',
    '/api/spotify/debug',
    '/api/search',
    '/api/playback/position',
    '/api/spotify/disconnect',
  ]);
  app.use('/api', (req, res, next) => {
    // Inside an app.use('/api', ...) middleware, req.path is mount-relative
    // ('/state'), so reconstruct the full path for the exempt check.
    const fullPath = req.baseUrl + req.path;
    if (heosReady || READY_EXEMPT.has(fullPath)) return next();
    res.status(503).json({ error: 'starting up' });
  });

  // Hydrate recents from disk on first createApp() call so the very first WS
  // snapshot is complete. Routes mutate state + write disk together. Filter
  // shape-invalid entries — if recents.json is hand-edited or corrupted, an
  // entry with `art: 'javascript:...'` would otherwise reach <img src> in the
  // QuickPicks render. Cheap defensive check at the trust boundary.
  state.setRecents(
    (persist.read(RECENTS_FILE, []) || []).filter(
      (r) =>
        r &&
        typeof r.uri === 'string' && SPOTIFY_URI_RE.test(r.uri) &&
        typeof r.label === 'string' &&
        typeof r.sublabel === 'string' &&
        isSafeArt(r.art),
    ),
  );

  // Hydrate the play log + recompute "frequent" so the very first WS snapshot
  // includes the Often row (otherwise a user reload would empty the row until
  // their next play tap). Kept in memory and written through, so entries the
  // filter rejected can't come back by re-reading the raw file later.
  let playLog = (persist.read(PLAY_LOG_FILE, []) || []).filter(
    (e) =>
      e &&
      typeof e.uri === 'string' && SPOTIFY_URI_RE.test(e.uri) &&
      typeof e.ts === 'number' &&
      typeof e.label === 'string' &&
      isSafeArt(e.art),
  );
  state.setFrequent(computeFrequent(playLog, state.recents));

  app.get('/api/state', (_req, res) => {
    res.json({ ...state.snapshot(), spotifyConnected: spotify.isConnected() });
  });

  // External health check for systemd / uptime monitors. 200 means HEOS is
  // bootstrapped and we're answering normally; 503 means we're alive but
  // can't talk to speakers yet (still in the discovery → connect window, or
  // HEOS reconnect is in progress). Spotify is reported but doesn't gate
  // health — the controller is still useful as a HEOS-only client.
  app.get('/healthz', (_req, res) => {
    const body = { ok: heosReady, heos: heosReady, spotify: spotify.isConnected() };
    res.status(heosReady ? 200 : 503).json(body);
  });

  // Route-level coalescer for zone toggles. Without this, rapid taps each
  // serialize through groupChain and pay the full applyGroup cost (up to ~5s
  // with EID13 retries) for intermediate selections the user already abandoned.
  // While a setActive is in flight, additional POSTs collapse to a single
  // pending batch — the latest desired zones win, and ALL coalesced responses
  // receive the same final result. Mirrors heos.js applyGroup's pattern but
  // at the route level so the chain isn't blocked by stale work.
  let zonesInflight = null;
  let zonesPending = null; // { zones, responses: [res, ...] }
  app.post('/api/zones/active', async (req, res) => {
    let { zones } = req.body || {};
    if (!Array.isArray(zones)) {
      return res.status(400).json({ error: 'zones must be an array of zone names' });
    }
    const known = new Set(state.zones.map((z) => z.name));
    const configured = getConfiguredZoneNames();
    const unknown = zones.map(String).filter((z) => !known.has(z) && !configured.has(z));
    if (unknown.length) {
      return res.status(400).json({ error: `unknown zone(s): ${unknown.join(', ')}` });
    }
    // A configured zone whose speakers are all offline can still be in a
    // tablet's selection (it vanished from the grid a moment ago). Drop it
    // rather than 400 the whole toggle; the WS broadcast corrects the UI.
    zones = zones.map(String).filter((z) => known.has(z));
    // Warm the Spotify device list (and with it the access token and the TLS
    // connection) while HEOS regroups. Picking zones is the strongest signal
    // that a play tap is coming; this takes a Spotify round-trip off it.
    if (spotify.isConnected()) Promise.resolve(spotify.getDevices?.()).catch(() => {});
    if (zonesInflight) {
      // Drop into the pending batch — replace zones with the latest desired
      // (intermediate taps are stale by definition), attach this response.
      if (zonesPending) {
        zonesPending.zones = zones;
        zonesPending.responses.push(res);
      } else {
        zonesPending = { zones, responses: [res] };
      }
      return;
    }
    zonesInflight = (async () => {
      let cur = { zones, responses: [res] };
      while (cur) {
        // Run inside serializeGroupOp so this iteration is mutually exclusive
        // with any in-flight /api/play or /api/stop-all on the same chain.
        await serializeGroupOp(async () => {
          state.setActiveZones(cur.zones);
          try {
            const pids = orderLeaderFirst(state.activePids);
            if (pids.length) {
              await getH().applyGroup(pids);
              lastLeaderPid = pids[0];
            }
            for (const r of cur.responses) r.json({ ok: true });
          } catch (e) {
            // KEEP the selection. Pre-grouping here is an optimization, not a
            // precondition: /api/play re-applies the group with force:true
            // immediately before playback, so a selection whose regroup failed
            // is still perfectly playable.
            //
            // Rolling back (the old behaviour) was actively harmful on a cold
            // start — a speaker that's still waking makes set_group fail, the
            // zone toggle snaps back off, and the user can never select a zone
            // at all, let alone reach the play tap. Report partial success so
            // the UI can toast without blocking.
            console.warn('[zones] applyGroup failed, keeping selection:', e.message);
            for (const r of cur.responses) {
              r.json({ ok: true, partial: true, warning: e.message });
            }
          }
        });
        cur = zonesPending;
        zonesPending = null;
      }
      zonesInflight = null;
    })();
    await zonesInflight;
  });

  app.get('/api/search', async (req, res) => {
    const { q } = req.query;
    if (!q) return res.status(400).json({ error: 'q is required' });
    // Cap query length: Spotify itself rejects > 100 chars and a 1MB query
    // string trivially fills our memory before we get there.
    if (String(q).length > 100) {
      return res.status(400).json({ error: 'q must be 100 characters or fewer' });
    }
    try {
      const results = await spotify.search(String(q), ['track', 'playlist', 'album']);
      res.json({ ok: true, source: 'spotify', results });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // Validate the body before taking the group lock, so a malformed request
  // answers immediately instead of queueing behind an in-flight regroup.
  // Returns an error string, or null when the body is acceptable.
  function validatePlayBody(body) {
    const { uri, label, sublabel, art, badge, zones } = body || {};
    if (zones != null) {
      if (!Array.isArray(zones) || zones.some((z) => typeof z !== 'string')) return 'zones must be an array of zone names';
      // A zone that's in zones.json but has no speakers in HEOS right now
      // (all asleep / off the mesh) is offline, not unknown — playHandler
      // drops it and plays the rest instead of 400-ing the whole tap.
      const known = new Set(state.zones.map((z) => z.name));
      const configured = getConfiguredZoneNames();
      const unknown = zones.filter((z) => !known.has(z) && !configured.has(z));
      if (unknown.length) return `unknown zone(s): ${unknown.join(', ')}`;
    }
    if (!uri) return 'uri required';
    // Validate the URI shape before we hand it to Spotify. A malformed body
    // would otherwise surface as an opaque Spotify 4xx.
    if (!SPOTIFY_URI_RE.test(String(uri))) return 'uri must be a Spotify URI like spotify:track:<id>';
    // Cap label/sublabel/badge so a malformed client can't persist a 99KB
    // string into recents.json + play-log.json (express.json's 100KB total-body
    // cap leaves room for one giant field). Non-strings (e.g. label: {}) would
    // be persisted and broadcast to every tablet, where rendering an object as
    // a React child crashes Quick Picks.
    const badField = (v) => v != null && (typeof v !== 'string' || v.length > 200);
    if (badField(label) || badField(sublabel) || badField(badge) || (art != null && typeof art !== 'string')) {
      return 'label/sublabel/badge must be strings of 200 characters or fewer';
    }
    return null;
  }

  app.post('/api/play', async (req, res) => {
    const invalid = validatePlayBody(req.body);
    if (invalid) return res.status(400).json({ error: invalid });
    // Deadline starts at arrival, before the group lock: time spent queued
    // behind a zone regroup is time the client is already waiting.
    const deadline = Date.now() + T.budgetMs;
    await serializeGroupOp(() => playHandler(req, res, deadline));
  });
  async function playHandler(req, res, deadline) {
    const remaining = () => deadline - Date.now();
    try {
      // The client sends the zone selection it is looking at. A zone tap and
      // the play tap are separate HTTP requests on separate connections, so
      // the play can arrive BEFORE the /api/zones/active it follows — it then
      // used to play on the previous selection, or 400 "No active zones".
      // Adopting the client's selection here (inside the group lock) makes
      // the order irrelevant; the zone POST that lands later is a no-op.
      const bodyZones = req.body?.zones;
      if (Array.isArray(bodyZones)) {
        // Re-check against the zones resolved NOW (we may have queued behind
        // a players_changed): drop configured zones that are offline.
        const known = new Set(state.zones.map((z) => z.name));
        const live = bodyZones.filter((z) => known.has(z));
        const offline = bodyZones.filter((z) => !known.has(z));
        if (bodyZones.length && !live.length) {
          return res.status(404).json({
            error: `${offline.join(', ')} ${offline.length === 1 ? 'is' : 'are'} offline — HEOS can't see ${offline.length === 1 ? 'its' : 'their'} speakers right now. Check they're powered on and try again.`,
          });
        }
        state.setActiveZones(live);
      }
      const pids = state.activePids;
      if (!pids.length) return res.status(400).json({ error: 'No active zones selected' });
      // Snapshot the wife-set volumes BEFORE we do anything that could wake
      // the speakers. HEOS firmware resets the leader's volume to its default
      // (~80) when it wakes via Spotify Connect — without restoring, every
      // first play after idle blasts at 80 regardless of what the slider said.
      // Captured here so a slow HEOS volume_changed event can't overwrite the
      // pre-tap value before we get to use it.
      const priorVolumes = {};
      for (const pid of pids) {
        if (typeof state.volumes[pid] === 'number') priorVolumes[pid] = state.volumes[pid];
      }
      const { uri, label, sublabel, art, badge } = req.body;
      const playerByPid = new Map(state.players.map((p) => [String(p.pid), p]));

      // Spotify only needs ONE speaker in the HEOS group to be a Connect device —
      // HEOS group sync mirrors audio to the rest. Pick the first active zone that
      // Spotify currently sees, then promote it to HEOS group leader for playback.
      //
      // getDevices (Spotify), getGroups (HEOS) and the track's album lookup are
      // independent reads — running them in parallel saves a round-trip or two
      // off every play tap. A revoked Spotify login must still surface as the
      // 401 reauth banner, not be swallowed into "zones aren't visible".
      const h = getH();
      const isTrack = uri.includes(':track:');
      // Active speakers with no volume on record (unreachable at hydrate,
      // e.g. asleep at boot) — ask for it now, briefly, so the post-wake
      // restore has a level to restore to.
      const missingVolPids = pids.filter((p) => typeof state.volumes[p] !== 'number');
      const [seen, groups, track] = await Promise.all([
        spotify.getDevices({ maxAgeMs: PLAY_DEVICES_MAX_AGE_MS }).catch((e) => {
          if (e.message === REAUTH_SENTINEL) throw e;
          return [];
        }),
        h.getGroups().catch(() => null),
        isTrack
          ? spotify.getTrack(uri.split(':').pop()).catch((e) => {
            console.warn('[spotify] album lookup failed, falling back to single-track play:', e.message);
            return null;
          })
          : null,
        ...missingVolPids.map((pid) => within(h.getVolume(pid), PLAY_VOLUME_PROBE_MS).then((v) => {
          if (typeof v === 'number' && Number.isFinite(v)) {
            priorVolumes[pid] = v;
            state.setVolume(pid, v);
          }
        })),
      ]);

      // Try the live device list first (speakers currently advertising). If
      // none of our pids match, fall back to cached device IDs from prior
      // sessions — Spotify's transferPlayback can wake an idle Connect
      // daemon by ID even when /me/player/devices doesn't list it.
      const deviceCache = readDeviceCache();
      const liveMatch = findMatchingDevice(seen, pids, state.players, deviceCache);
      let resolvedDeviceId = liveMatch?.device?.id ?? null;
      let resolvedDeviceName = liveMatch?.device?.name ?? null;
      let leaderPid = liveMatch?.leaderPid ?? null;
      let via = liveMatch ? 'spotify-connect-live' : null;

      // Opportunistically seed the cache for every speaker Spotify can see right
      // now (not just the leader). Future plays can wake any of them without
      // having to be the active zone first.
      const cacheDirty = seedDeviceCache(deviceCache, seen, state.players);
      const playerName = (pid) => playerByPid.get(String(pid))?.name || pid;
      if (!leaderPid) {
        // Try cached IDs in active-pid order — first match wins. This is the
        // wake path: even if Spotify doesn't currently see the speaker, it
        // will accept a transferPlayback to a known device and try to bring
        // its Connect daemon back online.
        const pid = pids.find((p) => deviceCache[p]);
        if (pid) {
          resolvedDeviceId = deviceCache[pid];
          resolvedDeviceName = playerName(pid);
          leaderPid = pid;
          via = 'spotify-connect-wake';
        }
      }

      const wantedNames = () => pids
        .map((p) => playerByPid.get(String(p))?.name?.trim())
        .filter(Boolean)
        .join(', ');
      const seenSuffix = () => (seen.length
        ? ` Spotify currently sees: ${seen.map((d) => (d.name || '').trim()).join(', ')}.`
        : ' Spotify sees no devices right now.');

      const noLeaderMessage = () =>
        `Your zones (${wantedNames()}) aren't visible to Spotify yet, and we don't have a cached ID to wake them. ` +
        `Open Spotify on your phone, pick one of these speakers once, then try again.${seenSuffix()}`;

      // Distinct from noLeaderMessage: here we DID have an ID and Spotify
      // accepted the handoff — the speaker's Connect daemon just never came up
      // in time. Same remedy, but saying "we have no cached ID" would be a lie
      // and sends the user looking in the wrong place.
      const wakeTimedOutMessage = () =>
        `${wantedNames()} didn't wake up in time. Give it a few seconds and tap play again — ` +
        `if it keeps happening, open Spotify on your phone and pick the speaker once.${seenSuffix()}`;

      if (!leaderPid) {
        // Persist any opportunistic matches we found above so the next tap
        // benefits even if this one fails for the user.
        if (cacheDirty) updateDeviceCache(persist, (c) => seedDeviceCache(c, seen, state.players));
        return res.status(404).json({ error: noLeaderMessage() });
      }

      // Snapshot the group an active pid currently belongs to BEFORE we
      // re-group, so we can roll back if playback fails. Without this, a
      // failed handoff leaves the speakers grouped on a leader that's playing
      // nothing. `groups === null` = getGroups failed above; we just can't
      // roll back precisely in that case.
      let priorGroupPids = null;
      if (groups) {
        const containing = groups.find((g) =>
          (g.players || []).some((p) => pids.includes(String(p.pid))),
        );
        if (containing) {
          priorGroupPids = (containing.players || []).map((p) => String(p.pid));
        }
      }
      // For tracks: play inside the album context with offset, so Spotify's
      // account-level Autoplay extends with similar songs after the album
      // ends. Bare `uris: [track]` plays the one track and stops. If the
      // album lookup fails (deleted track, network blip), fall back to the
      // bare URI so the tap still plays something. Resolved once up front so
      // the stale-cache recovery path below reuses the same args on retry.
      let playArgs;
      if (isTrack) {
        const albumUri = track?.album?.uri || null;
        playArgs = albumUri ? { contextUri: albumUri, offsetUri: uri } : { uris: [uri] };
      } else {
        playArgs = { contextUri: uri };
      }

      // Restore the pre-tap volume snapshot. `onlyIfAbove` skips speakers
      // that are at most that far above their snapshot, so the background
      // restores below don't undo a manual down-adjust made during the window.
      // Parallel + allSettled so one offline speaker can't stall the others.
      const restoreVolumes = (tag, onlyIfAbove = null) => Promise.allSettled(
        Object.entries(priorVolumes).map(async ([pid, level]) => {
          const current = state.volumes[pid];
          if (onlyIfAbove != null && !(typeof current === 'number' && current > level + onlyIfAbove)) return;
          try {
            await getH().setVolume(pid, level);
            state.setVolume(pid, level);
          } catch (e) {
            console.warn(`[heos] ${tag} volume restore failed for`, pid, ':', e.message);
          }
        }),
      );

      // Denon AVR nudge. HEOS-enabled Denon/Marantz receivers sometimes wake
      // to Zone 2 when they receive Spotify Connect audio, leaving the Main
      // Zone speaker terminals silent. The HEOS CLI has no zone-select
      // primitive; the classic Denon control protocol on port 23 does (ZMON
      // = Main Zone On). Fired best-effort in the background, once per
      // request, as soon as the group is in place — so the AVR is switching
      // zones while Spotify is still starting the stream rather than after.
      // Errors logged, never surfaced.
      let avrNudged = false;
      const nudgeAvrs = () => {
        if (avrNudged) return;
        avrNudged = true;
        const avrNames = getAvrSpeakers();
        if (!avrNames.size) return;
        for (const pid of pids) {
          const player = playerByPid.get(String(pid));
          if (!player?.ip) continue;
          if (!avrNames.has((player.name || '').trim().toLowerCase())) continue;
          Promise.resolve()
            .then(() => avr.sendCommand(player.ip, 'ZMON'))
            .catch((e) => console.warn(`[avr] ZMON to ${player.name} (${player.ip}) failed:`, e.message));
        }
      };

      // One end-to-end play attempt: group with this leader in front, point
      // Spotify Connect at it, restore pre-tap volumes, start the URI.
      // Factored out so the recovery paths below can retry with a freshly-
      // resolved leader/device_id without duplicating the sequence.
      // force:true on applyGroup — a redundant setGroup is much cheaper
      // (~150-300ms) than a silent half-broken playback when HEOS's group
      // state matches our pid-set but has a different leader (Spotify
      // Connect audio then routes to a slave's endpoint, no mirror). The
      // client skips it when it applied this exact group moments ago.
      // Leader of the most recent attempt — the rollback must ungroup whatever
      // the last attempt actually grouped around, not the first-choice leader.
      let lastAttemptLeader = leaderPid;
      const transfer = async (deviceId, play) => {
        try {
          await spotify.transferPlayback(deviceId, play);
        } catch (e) {
          e.stage = 'transfer';
          throw e;
        }
      };
      const attemptPlay = async (attemptLeaderPid, attemptDeviceId, isWake) => {
        lastAttemptLeader = attemptLeaderPid;
        const attemptOrdered = [attemptLeaderPid, ...pids.filter((p) => p !== attemptLeaderPid)];
        await h.applyGroup(attemptOrdered, { force: true });
        nudgeAvrs();

        if (!isWake) {
          // Live path: Spotify already lists the device, so a single
          // PUT /me/player/play?device_id=… both moves the session there and
          // starts the URI — one round-trip instead of transfer + play.
          // The volume restore runs alongside (HEOS LAN set_volume lands well
          // before Spotify has buffered audio) instead of in front of it.
          restoreVolumes('pre-play');
          try {
            await spotify.play(attemptDeviceId, playArgs);
            return;
          } catch (e) {
            // Some Connect daemons only accept a targeted play once they're
            // the active device. On a device-not-ready error, fall back to the
            // explicit transfer → play sequence once; anything else surfaces.
            if (e.message === REAUTH_SENTINEL || !DEVICE_WAKING_RE.test(e.message)) {
              e.stage = 'play';
              throw e;
            }
          }
          await transfer(attemptDeviceId, false);
          try {
            await spotify.play(attemptDeviceId, playArgs);
          } catch (e) {
            e.stage = 'play';
            throw e;
          }
          return;
        }

        // Wake path: transferPlayback wakes the Connect daemon; the play()
        // ladder below then starts the requested URI. play=false on purpose:
        // play=true resumed whatever the account last played, so the user
        // heard a blip of the OLD song — at HEOS's ~80 wake-up volume —
        // before our play() replaced it.
        try {
          await transfer(attemptDeviceId, false);
        } catch (transferErr) {
          // Idle Connect daemons sometimes need a second poke. The first
          // transfer kicks the daemon awake; the second succeeds. Skip the
          // retry on "Device not found" — that's the cache-prune signal that
          // the device id is genuinely stale, not a transient wake-up race.
          if (DEVICE_UNKNOWN_RE.test(transferErr.message) || transferErr.message === REAUTH_SENTINEL) {
            throw transferErr;
          }
          if (remaining() < T.transferRetryDelayMs + T.ladderReserveMs) throw transferErr;
          await sleep(T.transferRetryDelayMs);
          await transfer(attemptDeviceId, false);
        }
        // HEOS resets the leader's volume when it wakes via Connect, which
        // the transfer above just triggered. Restore now — alongside the play
        // ladder, not ahead of it — so audio starts at the user's level. The
        // post-play restores (after res.json) cover slow wakes that reset
        // later than this.
        restoreVolumes('pre-play');
        // A Connect daemon that just woke from cold needs a beat before
        // Spotify will accept it as the playback target — PUT /me/player/play
        // answers 404 NO_ACTIVE_DEVICE (or 403 Restriction violated) in that
        // window even though the device_id is perfectly good. Retry through a
        // short ladder rather than failing the tap.
        //
        // Bounded by the request deadline: a step only runs if the budget
        // has room for it, so we always answer before the client gives up.
        let lastPlayErr = null;
        for (const delay of T.wakeRetryDelaysMs) {
          if (delay) {
            if (remaining() < delay + T.ladderReserveMs) break;
            await sleep(delay);
          }
          try {
            await spotify.play(attemptDeviceId, playArgs);
            return;
          } catch (e) {
            if (!DEVICE_WAKING_RE.test(e.message)) {
              e.stage = 'play';
              throw e;
            }
            lastPlayErr = e;
          }
        }
        lastPlayErr.stage = 'play';
        throw lastPlayErr;
      };

      try {
        await attemptPlay(leaderPid, resolvedDeviceId, via === 'spotify-connect-wake');
      } catch (playErr) {
        // Stale cache path: the cached device_id is dead (speaker rebooted,
        // Spotify account re-linked, hardware swap). Prune it, then try a
        // fresh getDevices() — the target speaker may now be reachable under
        // a new id, OR another speaker in the group may be visible and can
        // serve as leader. If we find a live match, retry the whole attempt
        // as the live path so the user's tap succeeds without a second try.
        // Only a TRANSFER-stage rejection proves the id is dead. A play-stage
        // failure means Spotify accepted the transfer to this device and the
        // daemon still wasn't ready after the full retry ladder above — the id
        // is fine, the speaker is just slow. Pruning on that (the old
        // behaviour) deleted the only wake path we had, so every later tap
        // fell through to the "your zones aren't visible to Spotify" 404 with
        // no way back short of picking the speaker in the Spotify app.
        const stale = via === 'spotify-connect-wake' &&
          playErr.stage === 'transfer' &&
          DEVICE_UNKNOWN_RE.test(playErr.message);
        // The other wake failure: transfer landed, but the daemon never came
        // up within the retry ladder. Nothing to prune — the id is good, the
        // speaker just didn't make it. Same user-actionable message as the
        // no-leader case, because the remedy is the same (poke it from the
        // Spotify app), but the cache survives so the next tap can retry.
        const wakeNeverCameUp = via === 'spotify-connect-wake' &&
          playErr.stage === 'play' &&
          DEVICE_WAKING_RE.test(playErr.message);
        // Live-path equivalent: the device was in the (possibly seconds-old)
        // list, but Spotify says it's gone — it went to sleep or re-registered.
        // Nothing to prune; re-resolve against a fresh list, or wake it.
        const liveGone = via === 'spotify-connect-live' && DEVICE_UNKNOWN_RE.test(playErr.message);
        let recovered = false;
        const failedPid = leaderPid;
        const failedId = resolvedDeviceId;
        // Prune regardless of budget — a rejected id is dead either way.
        if (stale) {
          console.warn(`[heos] pruning stale Spotify device id for ${playerName(failedPid)}:`, playErr.message);
          updateDeviceCache(persist, (c) => { delete c[failedPid]; });
          // Sync the local cache view so the next-candidate lookup and the
          // success-path write don't resurrect the stale entry.
          delete deviceCache[failedPid];
        }
        // A whole second attempt needs real budget; without it, fail now
        // with the actionable message rather than answer after the client
        // has already timed out.
        const canRecover = (stale || liveGone) && remaining() >= T.recoveryMinMs;
        if ((stale || liveGone) && !canRecover) {
          console.warn('[heos] skipping play recovery — request budget spent');
        }
        if (canRecover) {
          if (liveGone) {
            console.warn(`[heos] ${playerName(failedPid)} dropped off Spotify mid-play, re-resolving:`, playErr.message);
          }

          let freshDevices = [];
          try { freshDevices = await spotify.getDevices(); }
          catch { /* empty list falls through to the next cached candidate */ }
          const freshMatch = findMatchingDevice(
            freshDevices.filter((d) => d?.id !== failedId), pids, state.players, deviceCache,
          );
          // Prefer a speaker Spotify sees right now; otherwise wake an active
          // speaker that has a cached id (a zone whose first speaker was
          // swapped can still wake through its second).
          // Never re-target the id that just failed (for a stale entry it's
          // already pruned; for a live failure it was already tried).
          const nextCached = pids.find((p) => deviceCache[p] && deviceCache[p] !== failedId);
          const retry = freshMatch?.device?.id
            ? { pid: freshMatch.leaderPid, id: freshMatch.device.id, name: freshMatch.device.name, wake: false }
            : nextCached
              ? { pid: nextCached, id: deviceCache[nextCached], name: playerName(nextCached), wake: true }
              : null;
          if (retry) {
            try {
              await attemptPlay(retry.pid, retry.id, retry.wake);
              // Recovery succeeded — commit the new identity so the success
              // block writes the cache with the correct mapping and the WS
              // response reports the right path.
              resolvedDeviceId = retry.id;
              resolvedDeviceName = retry.name;
              leaderPid = retry.pid;
              via = retry.wake ? 'spotify-connect-wake' : 'spotify-connect-live';
              recovered = true;
            } catch (retryErr) {
              console.warn('[heos] stale-cache recovery failed:', retryErr.message);
            }
          }
        }

        if (!recovered) {
          // Restore the prior group; if there wasn't one, ungroup the leader so
          // the user can pick zones cleanly without stale speakers attached.
          let rollbackOk = true;
          try {
            if (priorGroupPids?.length) await h.applyGroup(priorGroupPids);
            else await h.applyGroup([lastAttemptLeader]);
          } catch (rollbackErr) {
            rollbackOk = false;
            // The HEOS group state is now ambiguous — original mutation succeeded,
            // playback failed, AND we couldn't restore the prior group. Force a
            // fresh snapshot to all WS clients so the UI doesn't strand showing
            // a group that doesn't exist on the speakers.
            console.warn('[heos] rollback applyGroup failed:', rollbackErr.message);
            state.emit('snapshot');
          }
          // A wake that didn't land is the user's "speaker is asleep" path —
          // surface the same actionable 404 the no-leader branch returns
          // instead of an opaque 500.
          if (stale) return res.status(404).json({ error: noLeaderMessage() });
          if (wakeNeverCameUp) {
            return res.status(404).json({ error: wakeTimedOutMessage() });
          }
          if (playErr.message === REAUTH_SENTINEL) throw playErr;
          const friendly = playErrorMessage(playErr, resolvedDeviceName);
          if (!rollbackOk) {
            // Distinct code so the client can decide to refetch / show a louder
            // toast, instead of treating it like an ordinary play failure.
            return res.status(500).json({ error: friendly, code: 'state_dirty' });
          }
          return res.status(500).json({ error: friendly });
        }
      }

      lastLeaderPid = leaderPid;
      // Recents + Often update in memory (and broadcast) before we answer;
      // the disk writes happen after the response so a slow SD card never
      // sits on the play tap.
      let nextRecents = null;
      let recentEntry = null;
      if (label) {
        // Dedup by uri so replays don't cascade a row of identical tiles.
        // Defense-in-depth: only persist `art` if it's an https URL (or empty).
        // The hydration filter already enforces this on read, but mirroring the
        // check here means a malformed in-session value can't reach <img src>
        // via the WS broadcast before the next restart.
        const safeArt = isSafeArt(art) ? art : '';
        recentEntry = { uri, label, sublabel: sublabel || '', art: safeArt, badge: badge || '', ts: Date.now() };
        nextRecents = [recentEntry, ...state.recents.filter((r) => r.uri !== uri)].slice(0, RECENTS_CAP);
        state.setRecents(nextRecents);
        // Append-only log: every play counts, even replays. Used to derive the
        // Often row.
        playLog = [...playLog, recentEntry].slice(-PLAY_LOG_CAP);
        state.setFrequent(computeFrequent(playLog, nextRecents));
      }
      res.json({ ok: true, via, device: resolvedDeviceName, device_id: resolvedDeviceId });

      // Cache the deviceId for this pid so future "speaker is asleep" cases
      // can wake it without the wife touching her phone. Always update on
      // success so the most recent ID wins (handles speaker hardware swaps).
      const successPid = leaderPid;
      const successId = resolvedDeviceId;
      updateDeviceCache(persist, (c) => {
        seedDeviceCache(c, seen, state.players);
        c[successPid] = successId;
      });
      if (nextRecents) {
        try { persist.write(RECENTS_FILE, nextRecents); }
        catch (e) { console.warn('[heos] recents persist failed:', e.message); }
        try { persist.write(PLAY_LOG_FILE, playLog); }
        catch (e) { console.warn('[heos] play log persist failed:', e.message); }
      }

      // Background volume restore. HEOS resets the leader's volume on Spotify
      // Connect wake (~80 default) — re-apply the pre-tap snapshot so the wife
      // doesn't get blasted on first play after idle. Two attempts cover both
      // fast wakes (reset already happened) and slow wakes (reset arrives
      // after the first attempt). The +5 threshold means we DON'T undo a
      // user's manual down-adjust during the window.
      setTimeout(() => restoreVolumes('post-play', 5), 500);
      setTimeout(() => restoreVolumes('post-play', 5), 2000);
    } catch (e) {
      sendErr(res, e);
    }
  }

  // Remove a single recent (the wife taps × on a tile in Edit mode). Pinned
  // items live in localStorage so they're managed client-side; recents are
  // server state that must be persisted so the deletion survives reboots.
  // Also drops the URI from the play log so a removed item doesn't keep
  // resurfacing in the Often row.
  app.post('/api/recents/remove', async (req, res) => {
    const { uri } = req.body || {};
    if (!uri || typeof uri !== 'string') return res.status(400).json({ error: 'uri required' });
    const next = state.recents.filter((r) => r.uri !== uri);
    state.setRecents(next);
    try { persist.write(RECENTS_FILE, next); }
    catch (e) { console.warn('[heos] recents persist failed:', e.message); }
    playLog = playLog.filter((e) => e.uri !== uri);
    state.setFrequent(computeFrequent(playLog, next));
    try { persist.write(PLAY_LOG_FILE, playLog); }
    catch (e) { console.warn('[heos] play log persist failed:', e.message); }
    res.json({ ok: true });
  });

  // F3: progress proxy. Client polls every ~5s while a track is playing and
  // tab is visible; we just shuttle Spotify's /me/player. Returning 200 +
  // null when nothing is playing keeps the client's polling loop simple.
  //
  // Queue is fetched alongside playback so the client can optimistically flip
  // the Now Playing title/art the instant the user taps Next — without
  // waiting the 500-1500ms Spotify propagation. Server-side cache (30s TTL,
  // invalidated immediately when the playing track_id changes) keeps the
  // queue fresh across N tablets without N× hitting /me/player/queue every
  // 5s. Track-change invalidation means a skip / auto-advance always
  // refreshes before the user could notice a stale queue[0]. Queue failures
  // are swallowed so a non-Premium account or a transient hiccup doesn't
  // break the much more important playback poll.
  //
  // Concurrent polls (several tablets on the same 5s cadence) share one
  // in-flight Spotify round-trip instead of each making their own.
  //
  // Only the very first poll waits on the queue (there's nothing cached to
  // show). After that, a refresh runs in the background: the poll right after
  // a play or skip — the one that flips the UI to the new track — used to sit
  // behind a second sequential Spotify call. Until the refresh lands, the
  // stale queue is advanced past the now-playing track, so queue[0] is still
  // the right "next" (or empty if the stale queue doesn't contain it).
  let cachedQueue = [];
  let cachedQueueAt = 0;
  let lastTrackId = null;
  let playbackInflight = null;
  let queueInflight = null;
  const QUEUE_CACHE_MS = 30_000;
  const refreshQueue = () => {
    queueInflight ??= (async () => {
      try { cachedQueue = (await spotify.getQueue()) || []; }
      catch { /* keep prior cache; transient errors must not break the poll */ }
      finally {
        cachedQueueAt = Date.now();
        queueInflight = null;
      }
    })();
    return queueInflight;
  };
  const fetchPlayback = async () => {
    const pb = await spotify.getPlayback();
    const trackChanged = !!pb?.track_id && pb.track_id !== lastTrackId;
    const stale = Date.now() - cachedQueueAt > QUEUE_CACHE_MS;
    if (pb?.track_id) lastTrackId = pb.track_id;
    if (spotify.getQueue && (trackChanged || stale)) {
      if (!cachedQueueAt) {
        await refreshQueue();
      } else {
        refreshQueue();
        if (trackChanged) {
          const idx = cachedQueue.findIndex((q) => q?.uri === `spotify:track:${pb.track_id}`);
          cachedQueue = idx >= 0 ? cachedQueue.slice(idx + 1) : [];
        }
      }
    }
    return { ok: true, playback: pb, queue: cachedQueue };
  };
  app.get('/api/playback/position', async (_req, res) => {
    try {
      playbackInflight ??= fetchPlayback().finally(() => { playbackInflight = null; });
      res.json(await playbackInflight);
    } catch (e) {
      sendErr(res, e);
    }
  });

  // F3: tap the progress bar → seek. Spotify accepts a global seek (no
  // device_id) — it targets whichever device is currently active, which is
  // exactly what we want post-transferPlayback.
  app.post('/api/playback/seek', async (req, res) => {
    const { ms } = req.body || {};
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      return res.status(400).json({ error: 'ms must be a non-negative number' });
    }
    try {
      await spotify.seek(ms);
      res.json({ ok: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // One-tap "stop everywhere": pause via the HEOS leader (group sync stops
  // the rest), then nudge Spotify in case the session is stranded on a
  // device HEOS no longer leads, then clear active zones so the speakers
  // are free for someone else to use without the wife having to deselect
  // each room manually.
  app.post('/api/stop-all', async (_req, res) => {
    await serializeGroupOp(async () => {
      try {
        const pids = state.activePids.slice();
        // Track whether HEOS actually paused. We still clear activeZones either
        // way (the user wants out), but the response should be honest about
        // partial success so the UI can warn instead of toasting "Stopped".
        let heosPauseFailed = false;
        if (pids.length) {
          try { await getH().setPlayState(leaderPid(), 'pause'); }
          catch (e) {
            heosPauseFailed = true;
            console.warn('[stop-all] HEOS pause failed:', e.message);
          }
        }
        // Spotify pause is fire-and-forget — "no active device" is fine.
        try { await spotify.pauseActive(); } catch {}
        state.setActiveZones([]);
        lastLeaderPid = null;
        if (heosPauseFailed) {
          res.json({ ok: true, partial: true, warning: 'HEOS pause failed — speakers may still be playing' });
        } else {
          res.json({ ok: true });
        }
      } catch (e) {
        sendErr(res, e);
      }
    });
  });

  // Kill-switch for a stuck Spotify session. If playback gets stranded on
  // the wrong speaker (e.g. wife's Echo Dot grabbed the session and HEOS
  // can't get it back), this hits Spotify's pause endpoint and forces the
  // active device to release. Cheap, idempotent — safe to tap twice.
  app.post('/api/spotify/disconnect', async (_req, res) => {
    try {
      await spotify.pauseActive();
      res.json({ ok: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/control', async (req, res) => {
    const { action, value } = req.body || {};
    try {
      // Shuffle/repeat go straight to Spotify — playback state lives there
      // when we're driving via Spotify Connect, and HEOS's set_play_mode
      // doesn't propagate to the Spotify session.
      if (action === 'shuffle') {
        await spotify.setShuffle(!!value);
        return res.json({ ok: true });
      }
      if (action === 'repeat') {
        await spotify.setRepeat(value);
        return res.json({ ok: true });
      }
      const pid = leaderPid();
      if (!pid) return res.status(400).json({ error: 'No active zones' });
      const h = getH();
      if (action === 'pause') await h.setPlayState(pid, 'pause');
      else if (action === 'play') await h.setPlayState(pid, 'play');
      else if (action === 'next') await h.playNext(pid);
      else if (action === 'previous') await h.playPrevious(pid);
      else return res.status(400).json({ error: 'unknown action' });
      res.json({ ok: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/volume', async (req, res) => {
    const { zone, level } = req.body || {};
    // Reject NaN/Infinity/out-of-range — Math.round(NaN) stays NaN and lands
    // on HEOS's wire as `level=NaN`, which surfaces as an opaque protocol error.
    if (typeof level !== 'number' || !Number.isFinite(level) || level < 0 || level > 100) {
      return res.status(400).json({ error: 'level must be a number between 0 and 100' });
    }
    if (!zone) return res.status(400).json({ error: 'zone required' });
    const z = state.zones.find((x) => x.name === zone);
    if (!z) return res.status(400).json({ error: `unknown zone: ${zone}` });
    // Master volume = set every speaker in the zone to the same level.
    // HEOS group sync mirrors audio but NOT volume; each speaker's level
    // is independent. allSettled (not all) so one offline speaker doesn't
    // strand the rest at the old level — partial success is the more useful
    // outcome here than all-or-nothing.
    const h = getH();
    const results = await Promise.allSettled(
      z.pids.map((pid) => h.setVolume(pid, level)),
    );
    const failed = [];
    for (let i = 0; i < z.pids.length; i++) {
      const pid = z.pids[i];
      if (results[i].status === 'fulfilled') state.setVolume(pid, level);
      else failed.push({ pid, reason: results[i].reason?.message || 'unknown' });
    }
    if (failed.length === z.pids.length) {
      // Every speaker rejected — surface the first error so the caller has
      // something actionable to display.
      return res.status(500).json({ error: failed[0].reason });
    }
    if (failed.length) {
      // Partial success: applied state for the speakers that took it; report
      // 207-style success-with-warnings so the caller can decide whether to
      // toast (we don't actually use 207 to keep the response shape simple).
      console.warn('[heos] volume partial failure for zone', zone, failed);
      return res.json({ ok: true, partial: true, failedPids: failed.map((f) => f.pid) });
    }
    res.json({ ok: true });
  });

  // Debug route exposes account state — only register when explicitly enabled.
  if (process.env.ENABLE_DEBUG_ROUTES === '1') {
    app.get('/api/spotify/debug', async (_req, res) => {
      const out = { tokenStatus: spotify.isConnected() ? 'present' : 'missing' };
      let token;
      try { token = await spotify._accessTokenForDebug(); }
      catch (e) { return res.json({ ...out, tokenError: e.message }); }
      for (const p of ['/me', '/me/player', '/me/player/devices', '/me/devices']) {
        try {
          // Mirror the 10s timeout that production fetches in spotify.js use,
          // so a hung Spotify endpoint doesn't pin the debug request forever.
          const r = await fetch(`https://api.spotify.com/v1${p}`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(10_000),
          });
          const text = await r.text();
          out[p] = { status: r.status, body: safeJson(text) };
        } catch (e) {
          out[p] = { error: e.message };
        }
      }
      res.json(out);
    });
  }

  // ---- Spotify OAuth ----
  // Bounded with a soft cap of 100 in-flight states. An attacker spamming
  // /login could otherwise exhaust memory; expired entries get swept on each
  // insert, and the cap returns 429 if real users somehow build up.
  const OAUTH_STATE_CAP = 100;
  const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
  const oauthStates = new Map();
  app.get('/api/spotify/login', (_req, res) => {
    try {
      const now = Date.now();
      for (const [k, exp] of oauthStates) {
        if (exp <= now) oauthStates.delete(k);
      }
      if (oauthStates.size >= OAUTH_STATE_CAP) {
        return res.status(429).send('Too many in-flight Spotify logins, please retry shortly.');
      }
      const oauthState = crypto.randomBytes(16).toString('hex');
      oauthStates.set(oauthState, now + OAUTH_STATE_TTL_MS);
      // Expiry sweep happens on each /login insert (see loop above), so a
      // per-entry timer would just queue work the next /login already covers.
      res.redirect(spotify.getAuthUrl(oauthState));
    } catch (e) {
      // Don't reflect the raw exception (often "SPOTIFY_CLIENT_ID not set",
      // sometimes more telling). Log server-side; show user actionable copy.
      console.warn('[spotify] /login failed:', e.message);
      res.status(500).type('text/plain').send('Spotify login failed — please try again.');
    }
  });

  app.get('/api/spotify/callback', async (req, res) => {
    const { code, state: oauthState, error } = req.query;
    // Force text/plain so the (rare) error path can't reflect query-string
    // HTML/JS into the page. Same-origin XSS here would be same-origin to the
    // whole REST surface, which the Origin-based CSRF guard can't stop.
    if (error) return res.status(400).type('text/plain').send(`Spotify error: ${String(error)}`);
    const exp = oauthStates.get(String(oauthState));
    if (!code || !oauthState || !exp) {
      return res.status(400).send('Invalid OAuth state');
    }
    oauthStates.delete(String(oauthState));
    // Expired entries are only swept on /login, so check the TTL here too.
    if (exp <= Date.now()) return res.status(400).send('OAuth state expired — start the login again');
    try {
      await spotify.exchangeCode(String(code));
      // Every other open tablet only learns spotifyConnected from snapshots;
      // push one so their "Spotify isn't connected" banner clears now.
      state.emit('snapshot');
      // Land back on the controller instead of stranding the user on a static
      // success page. The redirect resolves to the same origin (loopback during
      // the SSH-tunnel OAuth dance), so the controller UI loads with the new
      // tokens already on disk and the banner gone on the next /api/state.
      res.redirect('/');
    } catch (e) {
      console.warn('[spotify] /callback exchange failed:', e.message);
      res.status(500).type('text/plain').send('Spotify connection failed — please try again.');
    }
  });

  // ---- Static frontend ----
  const distDir = path.join(__dirname, '..', 'web', 'dist');
  // Vite content-hashes everything under /assets, so those files can be cached
  // forever; index.html must revalidate so a deploy is picked up on reload.
  app.use(express.static(distDir, {
    setHeaders: (res, filePath) => {
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'), (err) => {
      if (err) res.status(404).send('Frontend not built. Run `npm run build:web` or use `npm run dev`.');
    });
  });

  return app;
}

export function attachWebSocket(server, { state, spotify }) {
  // Browsers attach an Origin header to the WS handshake; CLI clients (curl)
  // generally don't. Reject cross-origin browser attempts so a malicious page
  // can't drive the controller from a stranger tab; allow header-less clients
  // for local debugging. Allow-list shared with the REST CSRF middleware.
  const allowed = parseAllowedOrigins();
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: (info, cb) => {
      const origin = info.origin;
      if (!origin || allowed.has(normalizeOrigin(origin))) return cb(true);
      cb(false, 403, 'Forbidden origin');
    },
  });

  // ws emits 'error' on socket-level failures (RST, half-open detected on
  // write, encoder rejection). With no listener Node escalates to an uncaught
  // exception and the whole controller exits — saw this in practice when an
  // iPad with the PWA backgrounded racing a snapshot send. One listener per
  // client; payload is per-client noise so warn, don't error.
  function safeSend(ws, msg) {
    try { ws.send(msg); }
    catch (e) { console.warn('[ws] send failed:', e.code || e.message); }
  }

  // Heartbeat: an iPad that sleeps without closing its socket stays "OPEN"
  // and buffers every broadcast until the kernel gives up (~15 min). Ping
  // every 30s; a client that hasn't ponged since the previous ping is dead.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* terminate on the next tick */ }
    }
  }, WS_HEARTBEAT_MS);
  heartbeat.unref?.();

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', (e) => console.warn('[ws] client error:', e.code || e.message));
    safeSend(ws, JSON.stringify({
      type: 'snapshot',
      state: { ...state.snapshot(), spotifyConnected: spotify.isConnected() },
    }));
  });

  const onChange = (change) => {
    const msg = JSON.stringify({ type: 'change', change });
    for (const ws of wss.clients) {
      if (ws.readyState === ws.OPEN) safeSend(ws, msg);
    }
  };
  // Force-resync signal: server has discovered the local view of HEOS group
  // state may diverge from reality (e.g. play rollback failed). Push a fresh
  // snapshot to every client so the UI stops trusting its incremental view.
  const onSnapshot = () => {
    const msg = JSON.stringify({
      type: 'snapshot',
      state: { ...state.snapshot(), spotifyConnected: spotify.isConnected() },
    });
    for (const ws of wss.clients) {
      if (ws.readyState === ws.OPEN) safeSend(ws, msg);
    }
  };
  state.on('change', onChange);
  state.on('snapshot', onSnapshot);

  return {
    wss,
    close: () => {
      clearInterval(heartbeat);
      state.off('change', onChange);
      state.off('snapshot', onSnapshot);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

// Opportunistically seed the pid → device_id cache from whatever Spotify currently
// sees. Called at boot and on a slow poll so the cache fills passively — without
// requiring the user to first press Play while every zone happens to be awake.
// Silent on error: this runs in the background and shouldn't surface noise.
export async function refreshDeviceCache({
  spotify,
  state,
  persist = { read: readJson, write: writeJson },
}) {
  let devices;
  try { devices = await spotify.getDevices(); }
  catch { return; }
  if (!devices?.length) return;
  const cache = persist.read(DEVICE_CACHE_FILE, {}) || {};
  let changed = seedDeviceCache(cache, devices, state.players);
  // Drop entries for pids the controller no longer knows about — the speaker
  // was renamed in HEOS or removed from the network. Without this the cache
  // accumulates dead IDs that we'd otherwise try to wake on cold start.
  //
  // But absence from state.players is a WEAK signal: a speaker that naps or
  // drops off the mesh for longer than player-cache.js's 30s grace window is
  // removed from state.players, and pruning on the next 60s poll would delete
  // the cached device id for exactly the speaker that most needs a wake path.
  // So require *sustained* absence — a pid must be missing continuously for
  // DEVICE_CACHE_PRUNE_AFTER_MS before we give up on it. Reappearing at any
  // point clears the clock.
  //
  // Skip entirely when state.players is empty (HEOS hadn't hydrated yet) so we
  // don't blow away a perfectly good cache on startup races.
  if (state.players.length) {
    const known = new Set(state.players.map((p) => String(p.pid)));
    const now = Date.now();
    for (const pid of Object.keys(cache)) {
      const key = String(pid);
      if (known.has(key)) {
        deviceCacheAbsentSince.delete(key);
        continue;
      }
      const since = deviceCacheAbsentSince.get(key);
      if (since == null) {
        deviceCacheAbsentSince.set(key, now);
        continue;
      }
      if (now - since >= DEVICE_CACHE_PRUNE_AFTER_MS) {
        delete cache[pid];
        deviceCacheAbsentSince.delete(key);
        changed = true;
      }
    }
    // Forget bookkeeping for pids that are no longer in the cache at all, so
    // the map can't grow without bound across a long-running process.
    for (const key of [...deviceCacheAbsentSince.keys()]) {
      if (!(key in cache)) deviceCacheAbsentSince.delete(key);
    }
  }
  if (!changed) return;
  try { persist.write(DEVICE_CACHE_FILE, cache); }
  catch (e) { console.warn('[heos] device cache persist failed:', e.message); }
}

// Hydrate state from a freshly-connected HEOS client and subscribe to its events.
// Used by the bootstrap; pulled out so tests can drive it with a fake heos.
export async function initHeosState({ heos, state, log = console, playerCacheGraceMs = 30_000, onPlayersAdded }) {
  // Grace-window cache: HEOS occasionally reports a speaker missing for a few
  // seconds and then it's back. Without smoothing, those blips silently shrink
  // the user's zone (e.g. Porch suddenly becomes a 1-speaker zone mid-song).
  // The cache also fires onExpire(pid) for survivors that don't return within
  // the grace window — that's where we drop them from state and re-resolve.
  const playerCache = createPlayerCache({
    graceMs: playerCacheGraceMs,
    onExpire: (pid) => {
      const next = state.players.filter((p) => String(p.pid) !== pid);
      state.setPlayers(next);
      state.setZones(resolveZones(next, log));
    },
  });
  // Full player list + per-player volume / now-playing. Run at boot and again
  // after every HEOS reconnect: change events that fired while the socket
  // was down (track changes, volume from the HEOS app, a speaker leaving the
  // mesh) are never replayed, so without a resync the UI stays stale.
  const syncPlayerList = async () => {
    const players = await heos.getPlayers();
    // Normalize pid to string at the boundary. HEOS JSON delivers pids as
    // numbers; activePids/event-handler pids are strings (URLSearchParams /
    // setActive's stringify). Mixing types breaks `===` comparisons
    // (e.g. ZoneGrid's activePids.includes(p.pid)) and the leader-broadcast
    // guard in setNowPlaying. Normalize once here so downstream can assume strings.
    const normalized = players.map((p) => ({ pid: String(p.pid), name: p.name, model: p.model, ip: p.ip }));
    const effective = playerCache.apply(normalized);
    state.setPlayers(effective);
    state.setZones(resolveZones(effective, log));
    return normalized;
  };
  // Hydrate per-player metadata in parallel; HEOS happily handles concurrent
  // requests on a single connection, and serial round-trips were the slowest
  // part of bootstrap on a 4-zone setup.
  const hydrateAll = (players) => Promise.all(players.map((p) => hydratePlayer(heos, state, p.pid, log)));
  const players = await syncPlayerList();
  wireHeosEvents({ heos, state, log, playerCache, onPlayersAdded });
  // Readiness must not wait on hydration: zones are known, so /api/* can
  // serve now. One unresponsive speaker used to hold the whole controller
  // at 503 for a full 8s command timeout on a cold boot. `hydrated` tells
  // clients when per-speaker state is complete (the UI's auto-select waits
  // for it rather than locking onto whichever speaker answered first).
  const hydration = hydrateAll(players).finally(() => state.setHydrated(true));
  // Reconnect resync runs in the background, so it awaits everything.
  const resync = async () => { await hydrateAll(await syncPlayerList()); };
  return { resync, hydration };
}

// Run `fn` single-flight with one trailing re-run: calls that arrive while it's
// in flight collapse into a single follow-up run that starts after it settles
// (so the last event of a burst is always reflected). Every caller's promise
// settles when the run that covers it does.
function coalesce(fn) {
  let inflight = null;
  let dirty = false;
  return function run() {
    if (inflight) { dirty = true; return inflight; }
    inflight = (async () => {
      try {
        do { dirty = false; await fn(); } while (dirty);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
}

export function wireHeosEvents({ heos, state, log = console, playerCache, onPlayersAdded }) {
  // Idempotent: drop any prior 'event' listener so a re-subscribe (e.g. an
  // initHeosState retry after a partial-success failure) can't stack handlers
  // that all fire on every HEOS event. Today only one wireHeosEvents call
  // happens per process, but this guard keeps that invariant cheap.
  // Optional-chain because some test mocks pass a plain object without the
  // EventEmitter surface (only `on` matters for them).
  heos.removeAllListeners?.('event');

  // HEOS fires these in bursts: players_changed several times while the mesh
  // re-forms, and player_now_playing_changed once per group member on every
  // track change. Each used to trigger its own round-trips, piling commands
  // into HEOS's queue right when a regroup is most likely (more EID13 risk).
  // Coalesced: one in-flight fetch plus at most one trailing re-run.
  const syncPlayers = coalesce(async () => {
    const players = await heos.getPlayers();
    const normalized = players.map((p) => ({ pid: String(p.pid), name: p.name, model: p.model, ip: p.ip }));
    const before = new Set(state.players.map((p) => String(p.pid)));
    // Route through the grace-window cache so a brief dropout doesn't
    // silently shrink the user's zone. Falls back to plain normalize if
    // the cache wasn't wired (older callers / tests).
    const effective = playerCache ? playerCache.apply(normalized) : normalized;
    state.setPlayers(effective);
    state.setZones(resolveZones(effective, log));
    // A speaker that just (re)joined is the moment its Spotify Connect id is
    // most worth capturing — let the bootstrap schedule a device-cache refresh.
    const added = normalized.filter((p) => !before.has(p.pid)).map((p) => p.pid);
    // Pull volume / now-playing for speakers that just joined (asleep at
    // boot, power-cycled). Background: a slow speaker must not hold up the
    // coalesced player sync.
    for (const pid of added) hydratePlayer(heos, state, pid, log);
    if (added.length && onPlayersAdded) {
      try { onPlayersAdded(added); } catch (e) { log.warn?.('[heos] onPlayersAdded failed:', e.message); }
    }
  });
  const nowPlayingSyncs = new Map(); // pid → coalesced fetcher
  const syncNowPlaying = (pid) => {
    let run = nowPlayingSyncs.get(pid);
    if (!run) {
      // Fetch play state alongside the new media so the play/pause button
      // doesn't flash to "Play" between this event and the next state event.
      run = coalesce(async () => {
        const [np, ps] = await Promise.all([
          heos.getNowPlaying(pid),
          heos.getPlayState(pid).catch(() => null),
        ]);
        if (np) state.setNowPlaying(pid, ps ? { ...np, state: ps } : np);
      });
      nowPlayingSyncs.set(pid, run);
    }
    return run();
  };

  const handler = async (frame) => {
    const cmd = frame.heos.command;
    const msg = frame.heos.message || '';
    const params = Object.fromEntries(new URLSearchParams(msg));
    try {
      if (cmd === 'event/players_changed') {
        await syncPlayers();
      } else if (cmd === 'event/player_now_playing_changed' && params.pid) {
        await syncNowPlaying(params.pid);
      } else if (cmd === 'event/player_state_changed' && params.pid) {
        // The event carries the new state; only fetch media if we have none.
        const known = state.nowPlayingByPid[params.pid];
        const np = known || await heos.getNowPlaying(params.pid);
        if (np) state.setNowPlaying(params.pid, { ...np, state: params.state });
      } else if (cmd === 'event/player_volume_changed' && params.pid) {
        if (params.level) state.setVolume(params.pid, Number(params.level));
      }
    } catch (e) {
      log.warn?.('[heos] event handler error:', e.message);
    }
  };
  heos.on('event', handler);
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return s; }
}

// Derive the "Often" Quick Picks row from the play log. Counts plays in the
// last 7 days, drops items in the recents top 4 (so the same tile doesn't
// appear in two adjacent rows), keeps only items with ≥2 plays, and emits the
// top 4 by count (ties broken by most-recent ts). Pinned dedup happens
// client-side because pinned is per-tablet localStorage, not server state.
export function computeFrequent(log, recents = []) {
  if (!Array.isArray(log) || !log.length) return [];
  const cutoff = Date.now() - FREQUENT_WINDOW_MS;
  const recentTopUris = new Set((recents || []).slice(0, 4).map((r) => r.uri));
  const tally = new Map(); // uri → { count, lastTs, latest entry }
  for (const e of log) {
    if (!e || typeof e.ts !== 'number' || e.ts < cutoff) continue;
    if (recentTopUris.has(e.uri)) continue;
    const cur = tally.get(e.uri);
    if (cur) {
      cur.count += 1;
      if (e.ts > cur.lastTs) {
        cur.lastTs = e.ts;
        cur.entry = e;
      }
    } else {
      tally.set(e.uri, { count: 1, lastTs: e.ts, entry: e });
    }
  }
  return [...tally.values()]
    .filter((v) => v.count >= FREQUENT_MIN_PLAYS)
    .sort((a, b) => b.count - a.count || b.lastTs - a.lastTs)
    .slice(0, FREQUENT_CAP)
    .map((v) => ({
      uri: v.entry.uri,
      label: v.entry.label,
      sublabel: v.entry.sublabel || '',
      art: v.entry.art || '',
      badge: v.entry.badge || '',
      count: v.count,
    }));
}
