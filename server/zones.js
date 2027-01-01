// Static zones config: maps zone names → speaker names. Edit zones.json to
// rename or re-cluster speakers; speakers not listed in any zone are hidden
// from the UI and never receive playback. The server is the source of truth
// for the zone shape (UI only sees what's resolved).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let cached = null;
let cachedAvrSpeakers = null;
function loadConfig() {
  if (cached) return cached;
  const file = path.join(__dirname, 'zones.json');
  // Bad JSON / missing file is rare but recoverable on a long-running Pi
  // (SD-card bit rot, an aborted hand-edit). Falling back to [] keeps the
  // HTTP server, /healthz, and OAuth flow alive so the user has a way back
  // in instead of a tight retry loop in journalctl. The log line includes
  // a one-shot recovery command so the fix doesn't require remembering
  // the path.
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed?.zones || !Array.isArray(parsed.zones)) {
      throw new Error('missing top-level "zones" array');
    }
    cached = parsed.zones.map((z) => ({
      name: String(z.name),
      speakers: (z.speakers || []).map(String),
    }));
    // Optional: speaker names that are Denon/Marantz AVRs. The play handler
    // fires ZMON at these hosts (IP auto-derived from state.players[i].ip)
    // after a successful play so the AVR routes HEOS audio to Main Zone
    // instead of defaulting to Zone 2. Case-insensitive + trimmed match
    // against the HEOS player name, same as the speakers[] resolver above.
    cachedAvrSpeakers = new Set(
      (Array.isArray(parsed.avrSpeakers) ? parsed.avrSpeakers : [])
        .map((s) => String(s).trim().toLowerCase())
        .filter(Boolean),
    );
  } catch (e) {
    console.warn(
      `[zones] zones.json unreadable (${e.message}) — booting with no zones; ` +
        'the UI will show an empty state. Restore from git: ' +
        'cd ~/heos-controller && git checkout server/zones.json',
    );
    cached = [];
    cachedAvrSpeakers = new Set();
  }
  return cached;
}

/**
 * @returns {Set<string>} lowercased/trimmed HEOS player names configured as
 * Denon AVRs. Empty set when none are configured — callers should short-circuit
 * (no AVR ping) rather than iterate.
 */
export function getAvrSpeakers() {
  if (cachedAvrSpeakers === null) loadConfig();
  return cachedAvrSpeakers;
}

/**
 * @returns {Set<string>} every zone name in zones.json, resolved or not. Lets
 * /api/play tell an offline zone (configured, no speakers in HEOS right now)
 * from a name that was never configured.
 */
export function getConfiguredZoneNames() {
  return new Set(loadConfig().map((z) => z.name));
}

// Resolve the zones config against the current HEOS player list. Speaker name
// match is case-insensitive + trimmed. Returns [{ name, pids, missing }, ...]
// in config order. `missing` lists configured-but-not-found speaker names so
// the UI can surface "Deck offline" instead of silently shrinking the zone
// when a speaker drops off the HEOS mesh. Zones whose speakers ALL fail to
// resolve are omitted entirely (no pids = no possible audio path).
const lastMissing = new Map(); // zone name → last logged missing-speaker list
export function resolveZones(players, log = console) {
  const cfg = loadConfig();
  const byName = new Map(
    players.map((p) => [(p.name || '').trim().toLowerCase(), p]),
  );
  const out = [];
  for (const z of cfg) {
    const pids = [];
    const missing = [];
    for (const sp of z.speakers) {
      const player = byName.get(sp.trim().toLowerCase());
      if (player) pids.push(String(player.pid));
      else missing.push(sp);
    }
    // Log only when a zone's missing set changes: resolveZones runs on every
    // players_changed and grace expiry, and an offline speaker would otherwise
    // write the same line to journald (on the Pi's SD card) indefinitely.
    const missingKey = missing.join(', ');
    if (missingKey !== (lastMissing.get(z.name) || '')) {
      if (missing.length) log.warn?.(`[zones] ${z.name}: speaker(s) not found in HEOS — ${missingKey}`);
      else if (lastMissing.has(z.name)) log.info?.(`[zones] ${z.name}: all speakers back`);
      lastMissing.set(z.name, missingKey);
    }
    if (pids.length) out.push({ name: z.name, pids, missing });
  }
  return out;
}

// Expand a list of zone names to a flat unique pid list. Preserves zone order
// then in-zone speaker order so the leader-pick in /api/play stays stable.
export function pidsForZones(zones, activeZoneNames) {
  const seen = new Set();
  const out = [];
  for (const name of activeZoneNames) {
    const z = zones.find((zone) => zone.name === name);
    if (!z) continue;
    for (const pid of z.pids) {
      if (!seen.has(pid)) { seen.add(pid); out.push(pid); }
    }
  }
  return out;
}

// For tests: clear the cached zones.json so a fresh require picks up edits.
export function _resetZonesCache() { cached = null; cachedAvrSpeakers = null; lastMissing.clear(); }
