// Match a Spotify Connect device to one of our active HEOS pids.
//
// Matching is deliberately strict. An earlier version fell back to a substring
// match per pid, which let a sleeping "Kitchen" speaker match a "Kitchen Echo
// Dot" (or "Bar" match any device with "bar" in its name) — playback was then
// transferred to the Echo, and because that was the device we *asked* for, the
// client's foreign-device watcher never flagged it. HEOS speakers advertise
// their Connect name identical to the HEOS player name, so exact matching
// loses nothing real.
//
// Order of preference:
//   1. exact (trimmed, case-insensitive) name match, in active-pid order;
//   2. a live device whose id equals the cached device id for an active pid
//      (covers a Connect name that drifted from the HEOS name after a rename,
//      as long as we've played to that speaker before).
// Returns { device, leaderPid } or null (caller falls back to the cached-id
// wake path).
const norm = (s) => (s || '').trim().toLowerCase();

export function findMatchingDevice(devices, pids, players, deviceCache = {}) {
  // Skip devices missing an `id` — Spotify's Web API can briefly return
  // Connect entries with `id: null` during handshake or for restricted
  // clients. Matching on those would flow `null` through to transferPlayback.
  // Null/empty names (browser Web Player, transient SDK clients) never match.
  const usable = (devices || []).filter((d) => d && d.id);
  if (!usable.length) return null;
  const byName = new Map();
  for (const d of usable) {
    const key = norm(d.name);
    if (key && !byName.has(key)) byName.set(key, d);
  }
  const playerByPid = new Map(players.map((p) => [String(p.pid), p]));
  for (const pid of pids) {
    const key = norm(playerByPid.get(String(pid))?.name);
    if (!key) continue;
    const exact = byName.get(key);
    if (exact) return { device: exact, leaderPid: pid };
  }
  if (deviceCache) {
    const byId = new Map(usable.map((d) => [d.id, d]));
    for (const pid of pids) {
      const cachedId = deviceCache[pid];
      const d = cachedId && byId.get(cachedId);
      if (d) return { device: d, leaderPid: pid };
    }
  }
  return null;
}
