import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Card, CardBody } from '@heroui/react';
import { AnimatePresence, motion } from 'framer-motion';
import { api, connectWS, setupWakeLock, SPOTIFY_REAUTH_EVENT } from './api.js';
import { applyChange } from './reducer.js';
import NowPlaying from './components/NowPlaying.jsx';
import ZoneGrid from './components/ZoneGrid.jsx';
import SearchResults from './components/SearchResults.jsx';
import Backdrop from './components/Backdrop.jsx';
import Banner from './components/Banner.jsx';
import QuickPicks from './components/QuickPicks.jsx';
import { loadPins, PINS_CHANGED_EVENT } from './pins.js';

const SOURCE_KEY = 'heos.source';
// Wrapped because localStorage throws in Safari Private Mode (pre-iOS17),
// embedded WebViews with storage disabled, and any test environment that
// runs this module before a jsdom shim is installed. An unguarded throw at
// module-eval time prevents the entire app from rendering — a much louder
// failure than the stale-key cleanup is worth.
try {
  if (localStorage.getItem(SOURCE_KEY)) localStorage.removeItem(SOURCE_KEY);
} catch { /* storage unavailable */ }

const sectionCardClasses = {
  base: 'bg-content1/70 backdrop-blur-xl border border-white/10',
  body: 'p-3.5',
};

export default function App() {
  const [snap, setSnap] = useState({
    zones: [],
    activeZones: [],
    activePids: [],
    nowPlaying: null,
    nowPlayingByPid: {},
    volumes: {},
    // Tri-state: null until the first snapshot says otherwise, so the
    // "Spotify isn't connected" banner doesn't flash on every page load.
    spotifyConnected: null,
    recents: [],
    frequent: [],
    // Server flips this once every speaker's volume/now-playing has been
    // fetched at boot; the first-load auto-select waits for it.
    hydrated: false,
  });
  // Latest render's snapshot, for async paths (a queued play) that run after
  // the render that created them.
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);
  const [banner, setBanner] = useState(null);
  // Flip true on the first WS snapshot. Stays true for the session, even
  // through transient reconnects, so we don't flicker "Connecting…" every
  // time the iPad's WiFi blips.
  const [wsReady, setWsReady] = useState(false);
  // Sticky flag set when the server replies code:'reauth' to ANY request.
  // The default banner copy says "isn't connected yet"; this flips it to
  // "needs to reconnect" — same Connect button, different framing.
  const [reauthNeeded, setReauthNeeded] = useState(false);

  function showToast(text, kind = 'info') {
    setToast({ text, kind, id: Date.now() });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3000);
  }

  function showBanner(text, title) {
    setBanner((cur) => {
      // Suppress an exact-duplicate banner so a flurry of identical errors
      // (e.g. several rapid setActive 500s) doesn't flash the banner over
      // and over and re-trigger animation. The fresh id would otherwise
      // remount the AnimatePresence child each time.
      if (cur && cur.text === text && cur.title === title) return cur;
      return { text, title, id: Date.now() };
    });
  }

  useEffect(() => {
    setupWakeLock();
    // The WS handshake's first frame is a full snapshot, so the initial REST
    // hydrate was redundant — and racing it created a flicker when the two
    // payloads disagreed during a fast reconnect.
    const conn = connectWS((msg) => {
      // Track the selection the SERVER has confirmed, so a failed zone toggle
      // rolls back to truth rather than to an earlier optimistic value.
      if (msg.type === 'snapshot' && Array.isArray(msg.state?.activeZones)) {
        confirmedZonesRef.current = msg.state.activeZones;
      } else if (msg.type === 'change' && msg.change?.type === 'activeZones') {
        confirmedZonesRef.current = msg.change.activeZones;
      }
      if (msg.type === 'snapshot') {
        // Server's state.snapshot() is the authoritative full picture. Top-level
        // spread overwrites every key (players, zones, nowPlayingByPid, volumes…),
        // so a reconnect snapshot — or a server-pushed resync after a play
        // rollback failed — fully replaces the optimistic in-flight state.
        setSnap((cur) => ({ ...cur, ...msg.state }));
        setWsReady(true);
      } else if (msg.type === 'change') {
        setSnap((cur) => applyChange(cur, msg.change));
      }
    });
    return () => conn.close();
  }, []);

  useEffect(() => {
    const onReauth = () => setReauthNeeded(true);
    window.addEventListener(SPOTIFY_REAUTH_EVENT, onReauth);
    return () => window.removeEventListener(SPOTIFY_REAUTH_EVENT, onReauth);
  }, []);

  // Request sequence for zone selection. A rollback must only fire for the
  // LATEST request: if tap A fails after tap B was sent (and possibly applied),
  // restoring A's "prior" would wipe B's selection.
  const zonesSeq = useRef(0);
  // Last selection the server confirmed (WS snapshot/change or a successful
  // POST). Rolling back to the render-time `snap.activeZones` could restore a
  // selection that itself never succeeded (tap A, tap B, both fail → [A]).
  const confirmedZonesRef = useRef([]);
  // Returns true on success. `quiet` suppresses the banner (auto-select).
  async function setActiveZones(zones, { quiet = false } = {}) {
    const seq = ++zonesSeq.current;
    setSnap((cur) => ({ ...cur, activeZones: zones }));
    try {
      const r = await api.setActive(zones);
      confirmedZonesRef.current = zones;
      // partial:true means the server kept the selection but HEOS wouldn't
      // pre-group (a speaker still waking, most often). Playback re-applies
      // the group with force anyway, so this is a heads-up, not a failure —
      // a toast, not a banner, and emphatically not a rollback. Rolling back
      // here used to make zones un-selectable on a cold start, which blocked
      // playing anything at all.
      if (r?.partial && !quiet) showToast('Speakers still waking — try playing anyway');
      return true;
    } catch (e) {
      if (seq === zonesSeq.current) {
        const confirmed = confirmedZonesRef.current;
        setSnap((cur) => ({ ...cur, activeZones: confirmed }));
      }
      if (quiet) return false;
      // Raw "HEOS X timed out" is technical and unactionable. Translate to
      // something the wife can do something with (try again).
      const msg = /timed out/i.test(e.message)
        ? 'Speakers are slow to respond — please try again.'
        : e.message;
      showBanner(msg, "Couldn't update zones");
      return false;
    }
  }

  // Single-flight guard. A double-tap on a Quick Pick would otherwise fire
  // two /api/play calls; their applyGroup + transferPlayback + play chains
  // interleave on Spotify and bounce zones around. A re-tap of the SAME item
  // is dropped silently (the "Waking…" toast already shows the first one
  // registered). A tap on a DIFFERENT item is kept — latest wins — and sent
  // once the in-flight play settles; dropping it meant picking song B while
  // song A was still waking silently did nothing.
  const playInflight = useRef(null); // uri of the in-flight play, or null
  const pendingPlay = useRef(null);
  // Bumped by stopEverywhere so a play response that lands after "Stop all"
  // doesn't toast "Playing" or re-arm overlays.
  const playGen = useRef(0);
  // Optimistic now-playing overlay so the bottom card flips to the picked
  // item the instant the tap registers, instead of waiting up to ~5s for the
  // next Spotify /me/player poll. Cleared by the effect below once Spotify
  // catches up (or 10s safety timeout).
  const [pickedOptimistic, setPickedOptimistic] = useState(null);
  // Token bumped after every successful /api/play so usePlaybackProgress
  // re-fetches immediately instead of finishing its current 5s sleep.
  const [playBumpToken, setPlayBumpToken] = useState(0);
  // Auto-recovery for the "Spotify session got stolen" case. After a
  // successful /api/play, capture the device id we transferred to and the
  // wall-time the play landed; the playback poll effect compares this to the
  // device Spotify reports as active. If a foreign device (Echo Dot, phone,
  // laptop) has hijacked the session within ~10s of our play, we pause the
  // session and toast — without forcing the wife to dig out the official
  // Spotify app to figure out what happened.
  const expectedDevice = useRef(null); // { id, name, deadline }
  async function play(itemBody) {
    if (playInflight.current) {
      if (itemBody?.uri && itemBody.uri !== playInflight.current) {
        pendingPlay.current = itemBody;
        showToast('Queued — starting after the current one');
      }
      return;
    }
    const zones = snapRef.current.activeZones;
    if (!zones.length) {
      showToast('Select at least one zone first', 'error'); return;
    }
    playInflight.current = itemBody?.uri || true;
    const gen = playGen.current;
    if (itemBody?.label) {
      setPickedOptimistic({
        song: itemBody.label,
        artist: itemBody.sublabel || '',
        image_url: itemBody.art || '',
        // Watermark: clear the overlay once Spotify reports a track different
        // from whatever was playing at pick time. Using the previous song name
        // (rather than a wallclock timer alone) means we hold the overlay
        // exactly as long as Spotify is still showing the stale track.
        prevSpotifySong: latestPlaybackSongRef.current,
      });
    }
    // Reset the time bar to 0 + flip the play button to Pause synchronously,
    // so the user gets immediate confirmation before Spotify's 500–1500ms
    // propagation. Without this the bar reads the OLD playback's progress_ms
    // (or stays at the previous track's position) for up to 5s. Mirrors the
    // 'skip' override used by next/previous; reconciled when polled.song
    // diverges from the song that was playing at tap time.
    setPlayStateOverride({
      kind: 'pick',
      is_playing: true,
      progress_ms: 0,
      sampledAt: Date.now(),
      prevSong: latestPlaybackSongRef.current,
    });
    // Auto-wake on the server can take 2-8s when speakers were idle. Show a
    // quiet "Waking…" hint after ~700ms so the wife isn't staring at silence
    // wondering if her tap registered. Cancelled the moment play resolves.
    const wakeHint = setTimeout(() => showToast('Waking speakers…'), 700);
    try {
      // Send the selection we're showing. A zone tap and this play tap are
      // separate requests and can reach the server out of order; carrying the
      // zones here means the play always targets what the user sees selected.
      const r = await api.play({ ...itemBody, zones });
      clearTimeout(wakeHint);
      if (gen !== playGen.current) return; // "Stop all" landed meanwhile
      showToast('Playing');
      if (r?.device_id) {
        expectedDevice.current = {
          id: r.device_id,
          name: r.device || '',
          deadline: Date.now() + 10_000,
        };
      }
      // Burst-poll to catch Spotify's "I started playing the new track"
      // report (typical ~500ms, worst-case ~2s with cold Connect daemon)
      // without waiting the full 5s natural cadence.
      burstPoll();
    } catch (e) {
      clearTimeout(wakeHint);
      if (gen !== playGen.current) return;
      if (e.message === 'Request timed out') {
        // The server may still be finishing a slow wake. Don't declare
        // failure (a re-tap would double-play) — keep the overlay and poll;
        // if nothing lands, the overlay's own safety timeout clears it.
        showToast('Still starting — hang on…');
        burstPoll();
        return;
      }
      setPickedOptimistic(null); // play failed — drop the overlay
      setPlayStateOverride(null);
      showToast(e.message, 'error');
    } finally {
      playInflight.current = null;
      const next = pendingPlay.current;
      pendingPlay.current = null;
      if (next && gen === playGen.current) play(next);
    }
  }

  // Optimistic playback override for the time bar. The Spotify poll is on a 5s
  // cadence, so without this the bar waits up to 5s after a play/pause tap
  // before it starts/stops ticking — visibly long after the audio reacts.
  // Pause case: freeze progress_ms at the currently-displayed effective time
  // (raw sample's progress + elapsed since sampledAt) so the bar stops where
  // it shows instead of snapping back to the last sample's position. Play
  // case: stamp sampledAt=now so the interpolator ticks forward from the
  // current displayed position. The override is reconciled (cleared) when
  // the next authoritative poll's is_playing matches, or after a 4s safety.
  const [playStateOverride, setPlayStateOverride] = useState(null);
  // Capture latest raw playback in a ref so control() can read it without
  // depending on closure freshness (taps can land between renders).
  const latestPlaybackRef = useRef(null);
  // Track burst-poll setTimeout ids so the cleanup effect can cancel them
  // if the component unmounts within 2.5s of a skip (HMR, page reload, etc).
  const burstTimers = useRef([]);
  // Re-poll now, at 1.2s and at 2.5s. HEOS → Connect daemon → Spotify takes
  // ~500-1500ms to reflect a play/skip, so an immediate poll alone often
  // catches the OLD track. A new burst replaces any pending one, so the
  // timer list never grows past two entries.
  function burstPoll() {
    for (const id of burstTimers.current) clearTimeout(id);
    setPlayBumpToken((x) => x + 1);
    burstTimers.current = [
      setTimeout(() => setPlayBumpToken((x) => x + 1), 1200),
      setTimeout(() => setPlayBumpToken((x) => x + 1), 2500),
    ];
  }
  // Throttle Next/Previous to 300ms minimum spacing. Spotify rate-limits
  // skip operations after several rapid skips (~30s cool-down, surfaced as
  // HEOS eid=17 → "Skipping too fast" toast). Mashing the button used to
  // both fire pointless API calls AND trip the rate-limit. First-tap-fires
  // semantics keep the response snappy; only the SECOND tap inside 300ms
  // is dropped, with the natural button press feedback as the visual cue.
  const lastSkipAt = useRef(0);

  async function control(action, value) {
    if (action === 'next' || action === 'previous') {
      const now = Date.now();
      if (now - lastSkipAt.current < 300) return;
      lastSkipAt.current = now;
    }
    const pb = latestPlaybackRef.current;
    if (action === 'play' || action === 'pause') {
      const next = action === 'play';
      const elapsed = pb?.is_playing ? Date.now() - (pb.sampledAt || Date.now()) : 0;
      const currentMs = Math.max(0, Math.min(pb?.duration_ms || 0, (pb?.progress_ms || 0) + elapsed));
      setPlayStateOverride({ kind: 'pp', is_playing: next, progress_ms: currentMs, sampledAt: Date.now() });
    } else if (action === 'next' || action === 'previous') {
      // Reset the visible bar to 0 so it reads as "new track playing from
      // start" instead of marching forward on the old track's position. Tag
      // with the song-at-tap-time so reconcile can tell when Spotify reports
      // the actual new track (vs. catching the OLD track on a fast immediate
      // poll, which would otherwise un-stick the override prematurely).
      setPlayStateOverride({
        kind: 'skip',
        is_playing: pb?.is_playing ?? true,
        progress_ms: 0,
        sampledAt: Date.now(),
        prevSong: latestPlaybackSongRef.current,
      });
      // For next: we already know what's coming up from the prefetched queue,
      // so flip the title/art instantly. The same pickedOptimistic mechanism
      // used by /api/play will clear once Spotify reports the new song
      // (or matches it). Previous doesn't have a prefetched analogue, so
      // it just rides the burst-poll path with the bar already at 0.
      if (action === 'next') {
        const first = upNextRef.current[0];
        if (first?.song) {
          setPickedOptimistic({
            song: first.song,
            artist: first.artist || '',
            image_url: first.image_url || '',
            prevSpotifySong: latestPlaybackSongRef.current,
          });
        }
      }
    }
    try {
      // value carries the target state for shuffle (bool) / repeat (mode).
      await api.control(action, value);
      if (action === 'next' || action === 'previous') {
        burstPoll();
      } else {
        // ~500ms (network + Spotify API) for the override to resolve.
        setPlayBumpToken((x) => x + 1);
      }
    } catch (e) {
      // On failure, drop any optimistic override so the next poll shows truth.
      setPlayStateOverride(null);
      // A rejected skip never changes the song, so the queued title shown by
      // the 'next' overlay would otherwise sit there for its full 10s.
      if (action === 'next') setPickedOptimistic(null);
      showToast(e.message, 'error');
      // Lets callers (NowPlaying's shuffle/repeat) roll back their own optimism.
      return false;
    }
    return true;
  }

  // Write `levelFor(pid)` into the local volume map for every speaker in a zone.
  function setZoneVolumesLocal(zone, levelFor) {
    setSnap((cur) => {
      const next = { ...cur.volumes };
      for (const pid of zone.pids) next[pid] = levelFor(pid);
      return { ...cur, volumes: next };
    });
  }

  // Per-zone request sequence + the levels from before the current burst of
  // changes started. Rollback only fires for the zone's LATEST request (an
  // earlier tick timing out after a later one succeeded must not undo it),
  // and restores the pre-drag levels rather than the previous tick's
  // optimistic value.
  const zoneVolSeq = useRef(new Map());   // name → latest request seq
  const zoneVolBase = useRef(new Map());  // name → { pid: level } before the burst
  async function setZoneVolume(zoneName, level) {
    const zone = snap.zones.find((z) => z.name === zoneName);
    if (!zone) return;
    if (!zoneVolBase.current.has(zoneName)) {
      const base = {};
      for (const pid of zone.pids) base[pid] = snap.volumes[pid];
      zoneVolBase.current.set(zoneName, base);
    }
    const seq = (zoneVolSeq.current.get(zoneName) || 0) + 1;
    zoneVolSeq.current.set(zoneName, seq);
    setZoneVolumesLocal(zone, () => level);
    try {
      const r = await api.setVolume(zoneName, level);
      if (zoneVolSeq.current.get(zoneName) === seq) zoneVolBase.current.delete(zoneName);
      if (r?.partial) showToast(`Some ${zoneName} speakers didn't take the volume change`, 'error');
    } catch (e) {
      if (zoneVolSeq.current.get(zoneName) !== seq) return;
      const base = zoneVolBase.current.get(zoneName) || {};
      zoneVolBase.current.delete(zoneName);
      setZoneVolumesLocal(zone, (pid) => base[pid]);
      showToast(e.message, 'error');
    }
  }

  // Per-zone slider debounce. ZoneGrid's onChange fires ~30/s and the server
  // fans each call out to every pid in the zone, so a 4-speaker zone drag was
  // 120 HEOS commands/s without this. The optimistic state still moves immediately on every tick (so the
  // slider thumb tracks the finger); only the network call coalesces.
  // onChangeEnd from HeroUI Slider flushes the trailing edge on finger-up.
  const zonePending = useRef(new Map());      // name → latest level
  const zoneFanoutTimers = useRef(new Map()); // name → timeout id
  const ZONE_DEBOUNCE_MS = 80;
  function flushZoneFanout(zoneName) {
    const t = zoneFanoutTimers.current.get(zoneName);
    if (t) {
      clearTimeout(t);
      zoneFanoutTimers.current.delete(zoneName);
    }
    if (!zonePending.current.has(zoneName)) return;
    const level = zonePending.current.get(zoneName);
    zonePending.current.delete(zoneName);
    setZoneVolume(zoneName, level);
  }
  function setZoneVolumeDebounced(zoneName, level) {
    // Move the slider immediately so the thumb tracks the finger; the
    // setZoneVolume call inside flushZoneFanout will re-apply the same
    // optimistic update + run the network request.
    const zone = snap.zones.find((z) => z.name === zoneName);
    if (zone) {
      if (!zoneVolBase.current.has(zoneName)) {
        const base = {};
        for (const pid of zone.pids) base[pid] = snap.volumes[pid];
        zoneVolBase.current.set(zoneName, base);
      }
      setZoneVolumesLocal(zone, () => level);
    }
    zonePending.current.set(zoneName, level);
    const existing = zoneFanoutTimers.current.get(zoneName);
    if (existing) clearTimeout(existing);
    zoneFanoutTimers.current.set(
      zoneName,
      setTimeout(() => flushZoneFanout(zoneName), ZONE_DEBOUNCE_MS),
    );
  }

  // Master volume = average across every active-zone speaker; slider drag
  // overrides locally so an incoming WS volume_changed event can't yank the
  // thumb out of the user's finger.
  const [masterOverride, setMasterOverride] = useState(null);
  // Debounce the fan-out: a slider drag fires onChange ~30×/s, and each tick
  // would otherwise dispatch N parallel HEOS set_volume calls (one per active
  // pid). With three zones × four speakers that's 120 commands/s — enough to
  // saturate HEOS's processing window and trigger eid=11/13 busy errors. The
  // override above keeps the UI snappy; the LATEST level coalesces into a
  // single fan-out per ~80ms.
  const masterPendingLevel = useRef(null);
  const masterFanoutTimer = useRef(null);
  const MASTER_DEBOUNCE_MS = 80;

  const derivedMaster = useMemo(() => {
    const vals = snap.activePids.map((p) => snap.volumes[p]).filter((v) => typeof v === 'number');
    if (!vals.length) return null;
    return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  }, [snap.activePids, snap.volumes]);
  const masterDisplay = masterOverride != null ? masterOverride : derivedMaster;

  function flushMasterFanout() {
    if (masterFanoutTimer.current) {
      clearTimeout(masterFanoutTimer.current);
      masterFanoutTimer.current = null;
    }
    const level = masterPendingLevel.current;
    masterPendingLevel.current = null;
    if (level == null) return;
    for (const name of snap.activeZones) setZoneVolume(name, level);
  }
  function setMasterVolume(level) {
    setMasterOverride(level);
    masterPendingLevel.current = level;
    if (masterFanoutTimer.current) clearTimeout(masterFanoutTimer.current);
    masterFanoutTimer.current = setTimeout(flushMasterFanout, MASTER_DEBOUNCE_MS);
  }
  function endMasterDrag() {
    // Always send the final value immediately — drop-the-finger should be
    // the moment the volume locks in, not 80ms later.
    flushMasterFanout();
    setMasterOverride(null);
  }
  useEffect(() => () => {
    if (masterFanoutTimer.current) clearTimeout(masterFanoutTimer.current);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    for (const t of zoneFanoutTimers.current.values()) clearTimeout(t);
    zoneFanoutTimers.current.clear();
    for (const id of burstTimers.current) clearTimeout(id);
    burstTimers.current.length = 0;
  }, []);

  const showSpotifyBanner = snap.spotifyConnected === false || reauthNeeded;
  const pinsCount = usePinsCount();

  // F3: source-of-truth playback position from Spotify. The hook polls every
  // 5s while playing and tightens to a quick re-poll near track end so an
  // auto-advance flips the bar back to 0 within a fraction of a second
  // instead of interpolating up-to-5s past the old track's end. The
  // playStateHint is here so the polling loop re-arms when HEOS reports the
  // leader transitioned pause→play — without it, the loop would stay dormant
  // until the tab is hidden+shown.
  const { sample: playback, queue: upNext } = usePlaybackProgress({
    enabled: !!snap.spotifyConnected,
    idle: !snap.activeZones.length,
    playStateHint: snap.nowPlaying?.state || '',
    bumpToken: playBumpToken,
    // A successful Spotify call proves the login works again (e.g. after a
    // reauth from the Pi), so drop the sticky "needs to reconnect" banner.
    onOk: () => setReauthNeeded(false),
  });

  // Mirror the latest Spotify-reported song into a ref so play() can capture
  // it synchronously as the "stale" watermark for the optimistic overlay.
  const latestPlaybackSongRef = useRef('');
  useEffect(() => { latestPlaybackSongRef.current = playback?.song || ''; }, [playback?.song]);
  // Mirror the full sample so control() can compute the optimistic freeze
  // position synchronously without re-rendering.
  useEffect(() => { latestPlaybackRef.current = playback || null; }, [playback]);
  // Mirror the queue so control('next') can swap to queue[0] synchronously.
  const upNextRef = useRef([]);
  useEffect(() => { upNextRef.current = upNext || []; }, [upNext]);

  // Reconcile the play-state override with the authoritative poll. Three modes:
  //   - 'pp' (play/pause): clear when polled is_playing matches.
  //   - 'skip' (next/previous) and 'pick' (Quick Pick / search tap): clear
  //     when polled.song != song-at-tap-time. Matching on is_playing here
  //     would mis-fire on a fast immediate poll that catches the OLD track
  //     (still playing, same is_playing value) — the bar would snap to the
  //     old position before the new track arrives.
  // 4s safety net for either mode so a stranded override (Spotify session
  // moved, refresh failed, skip-to-same-song) can't freeze the bar permanently.
  useEffect(() => {
    if (!playStateOverride) return;
    if (playStateOverride.kind === 'skip' || playStateOverride.kind === 'pick') {
      if (playback?.song && playback.song !== playStateOverride.prevSong) {
        setPlayStateOverride(null);
        return;
      }
    } else {
      if (playback?.is_playing === playStateOverride.is_playing) {
        setPlayStateOverride(null);
        return;
      }
    }
    const t = setTimeout(() => setPlayStateOverride(null), 4000);
    return () => clearTimeout(t);
  }, [playStateOverride, playback?.is_playing, playback?.song]);

  // Compose what NowPlaying renders: the polled sample with the optimistic
  // is_playing + progress_ms patched in while the override is active. Other
  // metadata (song, art, duration, device_id, shuffle/repeat) flows through
  // unchanged — they're not what the override is fixing. Effects that need the
  // raw sample (foreign-device detect, seek catch-up, latest-song-ref) still
  // read `playback` directly.
  const playbackForUI = useMemo(() => {
    if (!playStateOverride) return playback;
    if (!playback) return null;
    return {
      ...playback,
      is_playing: playStateOverride.is_playing,
      progress_ms: playStateOverride.progress_ms,
      sampledAt: playStateOverride.sampledAt,
    };
  }, [playback, playStateOverride]);

  // First-load convenience: if HEOS reports zones already have a track queued
  // (play or paused) but no zone is selected in the UI, auto-select them so
  // the play button on the NowPlaying card just works without an extra
  // zone tap. Group zones by song and pick the largest cluster — handles the
  // common "all three speakers grouped on the same content" case while
  // avoiding the edge case where two distinct groups have different content
  // and merging them would mis-target playback.
  const autoSelectedRef = useRef(false);
  const autoSelectAttempts = useRef(0);
  const [autoSelectRetry, setAutoSelectRetry] = useState(0);
  useEffect(() => {
    // Wait for the server's boot hydrate: per-speaker now-playing arrives one
    // speaker at a time, and acting on the first one locked the selection to
    // whichever zone happened to answer first.
    if (!wsReady || !snap.hydrated || autoSelectedRef.current) return;
    if (snap.activeZones.length > 0) {
      autoSelectedRef.current = true; // user/server already has a selection
      return;
    }
    if (!snap.zones.length) return;
    // Don't gate on play-state. HEOS get_play_state can come back null at
    // hydration (transient query failure on a sleeping speaker), leaving
    // np.state undefined even though the speaker has perfectly valid queued
    // metadata. ZoneGrid happily shows that song line — the auto-select
    // should match and pick the zone too.
    const songToZones = new Map();
    for (const z of snap.zones) {
      const leader = z.pids[0];
      if (!leader) continue;
      const np = snap.nowPlayingByPid[leader];
      if (!np) continue;
      const song = np.song || np.title;
      if (!song) continue;
      const cur = songToZones.get(song) || [];
      cur.push(z.name);
      songToZones.set(song, cur);
    }
    let best = [];
    for (const zones of songToZones.values()) {
      if (zones.length > best.length) best = zones;
    }
    if (best.length) {
      autoSelectedRef.current = true;
      // Quiet: a convenience, not a user action — no banner if it fails.
      // Retry a couple of times (HEOS may be mid-reconnect → 503) instead of
      // giving up for the session with nothing selected.
      setActiveZones(best, { quiet: true }).then((ok) => {
        if (ok || autoSelectAttempts.current >= 2) return;
        autoSelectAttempts.current += 1;
        setTimeout(() => {
          autoSelectedRef.current = false;
          setAutoSelectRetry((n) => n + 1);
        }, 3000);
      });
    }
  }, [wsReady, snap.hydrated, snap.zones, snap.nowPlayingByPid, snap.activeZones, autoSelectRetry]);

  // Foreign-device auto-recovery. Within 10s of a successful play, if Spotify
  // reports the active device is something other than what we transferred to,
  // pause the session and surface a clear toast. Outside that window we trust
  // the user (they may have intentionally moved playback in the Spotify app).
  useEffect(() => {
    const exp = expectedDevice.current;
    if (!exp) return;
    if (Date.now() > exp.deadline) { expectedDevice.current = null; return; }
    if (!playback?.device_id) return;
    if (playback.device_id === exp.id) {
      expectedDevice.current = null;
      return;
    }
    // Mismatch — Spotify session ended up on a non-HEOS device. Pause and
    // surface what happened. Single-shot: clear before firing so a second
    // poll in the same window doesn't toast twice.
    expectedDevice.current = null;
    api.spotifyDisconnect().catch(() => {});
    const where = playback.device_name ? ` (on ${playback.device_name})` : '';
    showToast(`Spotify session moved${where} — paused`, 'error');
  }, [playback?.device_id]);

  // Clear the optimistic overlay as soon as Spotify reports either:
  //  (a) a track different from the one that was playing at pick time
  //      (Spotify confirmed the new playback landed), or
  //  (b) a track matching the optimistic pick (covers the same-song replay
  //      case — without (b) the overlay would sit until the 10s safety
  //      timeout because prevSpotifySong === picked song).
  // 10s safety timeout in case Spotify never catches up (session migrated,
  // wrong device, etc).
  useEffect(() => {
    if (!pickedOptimistic) return;
    if (playback?.song) {
      if (playback.song !== pickedOptimistic.prevSpotifySong || playback.song === pickedOptimistic.song) {
        setPickedOptimistic(null);
        return;
      }
    }
    const t = setTimeout(() => setPickedOptimistic(null), 10000);
    return () => clearTimeout(t);
  }, [pickedOptimistic, playback?.song]);

  // Spotify Connect playback gives HEOS no song/title metadata —
  // get_now_playing_media returns just `{type:'station', station:'Spotify'}`.
  // Merge Spotify's track info (already polled for the progress bar) on top of
  // the HEOS payload so the Now Playing card shows the actual song instead of
  // "Nothing playing" beside a green Pause button. HEOS still owns play/pause
  // state (which is what triggers the per-zone re-fetch upstream).
  const displayedNowPlaying = useMemo(() => {
    const heos = snap.nowPlaying;
    // Optimistic overlay wins until Spotify catches up (see effect above).
    if (pickedOptimistic) {
      return {
        ...(heos || {}),
        song: pickedOptimistic.song,
        artist: pickedOptimistic.artist,
        album: '',
        image_url: pickedOptimistic.image_url,
      };
    }
    if (!playback?.song && !playback?.image_url) return heos;
    return {
      ...(heos || {}),
      song: playback.song || heos?.song || heos?.title || '',
      artist: playback.artist || heos?.artist || '',
      album: playback.album || heos?.album || '',
      image_url: playback.image_url || heos?.image_url || '',
    };
  }, [snap.nowPlaying, playback?.song, playback?.artist, playback?.album, playback?.image_url, pickedOptimistic]);

  const art = displayedNowPlaying?.image_url || null;

  // Optimistic seek: the next /me/player poll can be up to 5s away, so without
  // an override the slider snaps back to the pre-seek position for a beat
  // before the new sample arrives. Hold the seeked value as the source of truth
  // until either (a) Spotify reports a progress >= the seeked value, or (b) a
  // 6s safety timeout — whichever comes first. NowPlaying merges this in.
  const [seekOverride, setSeekOverride] = useState(null);
  // Safety timer keyed ONLY on the override. It used to share an effect with
  // the catch-up check below, whose deps change on every poll — so while
  // playing, each poll re-armed the 6s timer before it fired, and a seek
  // Spotify never reached (e.g. dragged to the very end, track advanced)
  // pinned the bar for the whole next track.
  useEffect(() => {
    if (seekOverride == null) return;
    const t = setTimeout(() => setSeekOverride(null), 6000);
    return () => clearTimeout(t);
  }, [seekOverride]);
  useEffect(() => {
    if (seekOverride == null || playback?.progress_ms == null) return;
    // Cleared once Spotify catches up to the optimistic position. Playing:
    // any sample at/after the target (1s slack). Paused: the position must
    // land near the target — a pre-seek paused sample sits far away.
    const elapsed = playback.is_playing ? Date.now() - playback.sampledAt : 0;
    const pos = playback.progress_ms + elapsed;
    const caughtUp = playback.is_playing
      ? pos >= seekOverride - 1000
      : Math.abs(pos - seekOverride) <= 1500;
    if (caughtUp) setSeekOverride(null);
  }, [seekOverride, playback?.progress_ms, playback?.sampledAt, playback?.is_playing]);

  async function seekTo(ms) {
    setSeekOverride(ms);
    try {
      await api.seek(ms);
      // Re-poll now so the override resolves in ~500ms instead of holding the
      // bar frozen at the seek point until the next 5s sample.
      setPlayBumpToken((x) => x + 1);
    } catch (e) {
      setSeekOverride(null);
      showToast(e.message, 'error');
    }
  }

  async function stopEverywhere() {
    playGen.current += 1;
    pendingPlay.current = null;
    try {
      const r = await api.stopAll();
      // Server clears active zones, so the next snapshot/change reconciles
      // the UI; in the meantime, clear locally so the button hides immediately.
      setSnap((cur) => ({ ...cur, activeZones: [] }));
      // If the user just tapped a song before stopping, the optimistic overlay
      // would otherwise sit for ~10s past the stop (Spotify never advances
      // past the stale picked song). Drop it now — the bottom card will fall
      // back to whatever Spotify last reported.
      setPickedOptimistic(null);
      // Same reasoning for the play-state override: 'pick' would otherwise
      // keep is_playing=true and the bar ticking from 0 for the 4s safety
      // window even though playback is now stopped.
      setPlayStateOverride(null);
      // Honest signal when HEOS pause failed silently — speakers may keep playing
      // even though we cleared the selection. Toast nudges the user to verify.
      if (r?.partial) showToast('Stop sent — check speakers', 'error');
      else showToast('Stopped');
    } catch (e) {
      showToast(e.message, 'error');
    }
  }

  return (
    <>
      <Backdrop artUrl={art} />
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, ease: 'easeOut' }}
        className="max-w-[900px] mx-auto px-4 flex flex-col gap-3 min-h-screen"
        style={{
          paddingTop: 'max(env(safe-area-inset-top), 16px)',
          paddingBottom: 'calc(env(safe-area-inset-bottom) + 40px)',
        }}
      >
        {showSpotifyBanner && (
          <Card radius="lg" classNames={{ base: 'bg-content2/70 border border-danger/60' }}>
            <CardBody className="flex flex-row items-center justify-between gap-3 p-3">
              {/* A never-connected account also answers 401 reauth, so only say
                  "reconnect" when the server thinks we were connected. */}
              <span>{reauthNeeded && snap.spotifyConnected !== false ? 'Spotify needs to reconnect.' : "Spotify isn't connected yet."}</span>
              {/* Spotify locks the OAuth callback to 127.0.0.1, so the auth
                  flow only completes when the browser is hitting localhost on
                  the Pi (i.e. via SSH tunnel). On any other host (heos.local,
                  LAN IP) the button would 302 to Spotify, the wife would log
                  in, then Spotify's redirect would land on HER device's
                  127.0.0.1 — empty page, no help. Show an explainer instead. */}
              {(typeof location !== 'undefined' &&
                (location.hostname === '127.0.0.1' || location.hostname === 'localhost')) ? (
                <Button as="a" href="/api/spotify/login" color="success" radius="lg" className="bg-[#1db954] text-white font-semibold">
                  {reauthNeeded && snap.spotifyConnected !== false ? 'Reconnect' : 'Connect'}
                </Button>
              ) : (
                <span className="text-tiny text-default-400 max-w-[260px] text-right">
                  Spotify reauth has to be run from the Pi — ask AJ.
                </span>
              )}
            </CardBody>
          </Card>
        )}

        <Banner banner={banner} onDismiss={() => setBanner(null)} />

        <Card radius="lg" classNames={sectionCardClasses}>
          <CardBody className={sectionCardClasses.body}>
            <SectionTitle>Search Spotify</SectionTitle>
            <SearchResults onPlay={play} onError={(m) => showToast(m, 'error')} />
          </CardBody>
        </Card>

        <Card radius="lg" classNames={sectionCardClasses}>
          <CardBody className={sectionCardClasses.body}>
            <div className="flex items-center justify-between mb-2.5 ml-1">
              <p className="text-tiny uppercase tracking-[0.1em] text-default-500 font-semibold">Zones</p>
              <AnimatePresence>
                {snap.activeZones.length > 0 && (
                  <motion.button
                    type="button"
                    key="stop-all"
                    aria-label="Stop all zones"
                    initial={{ opacity: 0, scale: 0.9 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.9 }}
                    transition={{ duration: 0.12 }}
                    onClick={stopEverywhere}
                    className="text-tiny font-semibold tracking-wide text-white/55 hover:text-white px-1.5 py-0.5 rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                  >
                    Stop all
                  </motion.button>
                )}
              </AnimatePresence>
            </div>
            <ZoneGrid
              zones={snap.zones}
              activeZones={snap.activeZones}
              volumes={snap.volumes}
              nowPlayingByPid={snap.nowPlayingByPid}
              wsReady={wsReady}
              onToggle={(name) => {
                const next = snap.activeZones.includes(name)
                  ? snap.activeZones.filter((z) => z !== name)
                  : [...snap.activeZones, name];
                setActiveZones(next);
              }}
              onVolume={setZoneVolumeDebounced}
              onVolumeEnd={flushZoneFanout}
            />
          </CardBody>
        </Card>

        {(snap.recents?.length > 0 || snap.frequent?.length > 0 || pinsCount > 0) && (
          <Card radius="lg" classNames={sectionCardClasses}>
            <CardBody className={sectionCardClasses.body}>
              <SectionTitle>Quick picks</SectionTitle>
              <QuickPicks
                recents={snap.recents || []}
                frequent={snap.frequent || []}
                onPlay={play}
              />
            </CardBody>
          </Card>
        )}

        <Card radius="lg" classNames={sectionCardClasses}>
          <CardBody className={sectionCardClasses.body}>
            <NowPlaying
              nowPlaying={displayedNowPlaying}
              onControl={control}
              masterVolume={masterDisplay}
              onMasterVolume={setMasterVolume}
              onMasterVolumeEnd={endMasterDrag}
              playback={playbackForUI}
              onSeek={seekTo}
              seekOverride={seekOverride}
            />
          </CardBody>
        </Card>
      </motion.div>

      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.id}
            initial={{ opacity: 0, y: 20, scale: 0.96, x: '-50%' }}
            animate={{ opacity: 1, y: 0, scale: 1, x: '-50%' }}
            exit={{ opacity: 0, y: 12, scale: 0.96, x: '-50%' }}
            transition={{ type: 'spring', stiffness: 380, damping: 28 }}
            className={[
              'fixed left-1/2 bottom-7 z-50 px-4 py-2.5 rounded-full backdrop-blur-xl border shadow-2xl text-sm',
              toast.kind === 'error'
                ? 'bg-content2/80 border-danger text-danger'
                : 'bg-content2/80 border-white/15 text-foreground',
            ].join(' ')}
          >
            {toast.text}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

function SectionTitle({ children }) {
  return (
    <p className="text-tiny uppercase tracking-[0.1em] text-default-500 font-semibold mb-2.5 ml-1">
      {children}
    </p>
  );
}

// Reactive pin count so the Quick Picks card can hide itself when there's
// nothing to show, but reappear the instant a long-press pins something.
function usePinsCount() {
  const [n, setN] = useState(() => readPinsCount());
  useEffect(() => {
    const refresh = () => setN(readPinsCount());
    window.addEventListener(PINS_CHANGED_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(PINS_CHANGED_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);
  return n;
}
function readPinsCount() {
  return loadPins().length;
}

// F3: poll Spotify's /me/player while a track is playing AND the tab is
// visible. Default cadence is 5s, but the next poll is tightened to land just
// after the predicted track end so an auto-advance is detected within a beat
// — without that, the bar would interpolate past the old track's duration for
// up to 5s before the next sample reset it. Returns the most-recent sample
// plus the wall time when it was taken; NowPlaying interpolates from there.
const POLL_MS = 5000;
const POLL_NEAR_END_MIN_MS = 800;
// Nothing selected and nothing playing: nobody is looking at a moving bar, so
// check far less often. An external start (phone) still shows up within 30s,
// and selecting a zone or tapping play bumps the loop immediately.
const POLL_IDLE_MS = 30_000;

// Same track/state as the previous sample? (Used to skip re-rendering the
// whole app on idle polls that carry no news.)
function samePausedSample(a, b) {
  return !!a && !!b && !a.is_playing && !b.is_playing
    && a.track_id === b.track_id && a.progress_ms === b.progress_ms
    && a.device_id === b.device_id && a.shuffle_state === b.shuffle_state
    && a.repeat_state === b.repeat_state && a.song === b.song;
}
function sameQueue(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.uri !== b[i]?.uri || a[i]?.song !== b[i]?.song) return false;
  }
  return true;
}

function usePlaybackProgress({ enabled, idle = false, playStateHint, bumpToken, onOk }) {
  const [sample, setSample] = useState(null); // { progress_ms, duration_ms, is_playing, song, ..., sampledAt }
  // Up-next queue from Spotify, polled alongside playback. Used by the
  // next-tap optimistic overlay so the title flips instantly to queue[0]
  // instead of waiting for Spotify to propagate the skip.
  const [queue, setQueue] = useState([]);
  const onOkRef = useRef(onOk);
  onOkRef.current = onOk;
  // Ref, not a dep: toggling zones shouldn't tear the loop down.
  const idleRef = useRef(idle);
  idleRef.current = idle;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer = null;
    // Generation counter: stop()/start() bump it, and a fetch that resolves
    // after its loop was stopped must not reschedule. Without this, hiding the
    // tab mid-fetch kept polling in the background, and hide+show inside one
    // fetch left two loops running (double the Spotify calls).
    let gen = 0;

    async function fetchOnce(myGen = gen) {
      try {
        const r = await api.playbackPosition();
        if (cancelled || myGen !== gen) return;
        onOkRef.current?.();
        const pb = r.playback;
        setSample((prev) => {
          if (!pb) return null;
          if (samePausedSample(prev, pb)) return prev;
          return { ...pb, sampledAt: Date.now() };
        });
        const q = Array.isArray(r.queue) ? r.queue : [];
        setQueue((prev) => (sameQueue(prev, q) ? prev : q));
        let next;
        if (pb?.is_playing) {
          // Schedule the next poll to land just after the predicted track end.
          // remaining + small buffer = wake right after auto-advance, capped
          // at POLL_MS for very long tracks and floored to avoid pathological
          // sub-second polling near the boundary.
          const remaining = Math.max(0, (pb.duration_ms || 0) - (pb.progress_ms || 0));
          next = Math.min(POLL_MS, Math.max(POLL_NEAR_END_MIN_MS, remaining + 400));
        } else {
          // Idle/paused/between-tracks: keep polling at a slower cadence so an
          // external resume or autoplay extension (Spotify briefly returns
          // is_playing=false at the album→radio boundary) is picked up. Without
          // this the loop would die forever and the bottom card would freeze.
          next = idleRef.current ? POLL_IDLE_MS : POLL_MS * 2;
        }
        timer = setTimeout(() => fetchOnce(myGen), next);
      } catch {
        // Errors are silent — the bar just stops advancing. Surfacing a toast
        // every 5s would be far worse UX than no bar.
        if (!cancelled && myGen === gen) timer = setTimeout(() => fetchOnce(myGen), POLL_MS * 2);
      }
    }

    function start() {
      stop();
      fetchOnce(gen);
    }
    function stop() {
      gen += 1;
      clearTimeout(timer);
      timer = null;
    }
    function onVis() {
      if (document.visibilityState === 'visible') start(); else stop();
    }

    if (document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      stop();
      document.removeEventListener('visibilitychange', onVis);
    };
    // bumpToken in deps: every increment tears down the loop (cancelling any
    // pending sleep) and restarts with an immediate fetch — that's how a play
    // tap forces a re-poll instead of waiting up to 5s.
  }, [enabled, playStateHint, bumpToken]);

  return { sample, queue };
}

