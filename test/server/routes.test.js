// REST route tests via supertest. heos + spotify are stubbed by buildTestApp;
// state is a fresh State instance per test.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { buildTestApp } from '../helpers/build-test-app.js';

// Seed convenience: most tests want a player + a zone wrapping that player so
// /api/zones/active and /api/play have something to grab. Default zone name
// is the player name capitalised; pass explicit zones if you need otherwise.
function seedPlayersAndZones(state, players, zones) {
  state.setPlayers(players);
  state.setZones(zones || players.map((p) => ({ name: p.name, pids: [p.pid] })));
}

describe('GET /api/state', () => {
  it('returns the state snapshot plus spotifyConnected', async () => {
    const { app, state } = buildTestApp();
    seedPlayersAndZones(state, [{ pid: '1', name: 'K' }]);
    state.setActiveZones(['K']);
    state.setVolume('1', 50);
    const res = await request(app).get('/api/state');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      players: [{ pid: '1', name: 'K' }],
      zones: [{ name: 'K', pids: ['1'] }],
      activeZones: ['K'],
      activePids: ['1'],
      volumes: { 1: 50 },
      spotifyConnected: true,
    });
  });
});

describe('POST /api/zones/active', () => {
  it('400s when zones is missing', async () => {
    const { app } = buildTestApp();
    const res = await request(app).post('/api/zones/active').send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/zones/);
  });

  it('updates state and calls heos.applyGroup with the resolved pids', async () => {
    const { app, heos, state } = buildTestApp();
    seedPlayersAndZones(state,
      [{ pid: '1', name: 'A' }, { pid: '2', name: 'B' }],
      [{ name: 'Upstairs', pids: ['1', '2'] }],
    );
    const res = await request(app).post('/api/zones/active').send({ zones: ['Upstairs'] });
    expect(res.status).toBe(200);
    expect(state.activeZones).toEqual(['Upstairs']);
    expect(state.activePids).toEqual(['1', '2']);
    // Toggle path keeps the diff optimization — no { force: true } here.
    // The play path forces; verifying that path is the test in /api/play below.
    expect(heos.applyGroup).toHaveBeenCalledWith(['1', '2']);
  });

  // Pre-grouping at selection time is an optimization, not a precondition:
  // /api/play re-applies the group with force:true right before playback. So a
  // failed applyGroup reports partial success and KEEPS the selection.
  //
  // This reverses the old rollback-and-500 behaviour, which was actively
  // harmful on a cold start: a speaker still waking makes set_group fail, the
  // zone toggle snaps back off, and the user can never select a zone at all —
  // so they can never reach the play tap that would have healed it.
  it('reports partial success with the heos error message when applyGroup throws', async () => {
    const { app, state } = buildTestApp({ heos: { applyGroup: vi.fn().mockRejectedValue(new Error('group fail')) } });
    seedPlayersAndZones(state, [{ pid: '1', name: 'A' }]);
    const res = await request(app).post('/api/zones/active').send({ zones: ['A'] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, partial: true, warning: 'group fail' });
  });

  it('keeps the new selection when applyGroup rejects (no rollback)', async () => {
    const { app, state } = buildTestApp({
      heos: { applyGroup: vi.fn().mockRejectedValue(new Error('syserrno=-9')) },
    });
    seedPlayersAndZones(state,
      [{ pid: '1', name: 'A' }, { pid: '2', name: 'B' }],
      [{ name: 'Upstairs', pids: ['1'] }, { name: 'Porch', pids: ['2'] }],
    );
    state.setActiveZones(['Upstairs']);
    const res = await request(app).post('/api/zones/active').send({ zones: ['Upstairs', 'Porch'] });
    expect(res.status).toBe(200);
    expect(res.body.partial).toBe(true);
    // The user's intent stands — /api/play will force the group itself.
    expect(state.activeZones).toEqual(['Upstairs', 'Porch']);
  });

  it('keeps a first-ever selection when applyGroup rejects', async () => {
    const { app, state } = buildTestApp({
      heos: { applyGroup: vi.fn().mockRejectedValue(new Error('boom')) },
    });
    seedPlayersAndZones(state, [{ pid: '1', name: 'A' }]);
    // No prior selection.
    const res = await request(app).post('/api/zones/active').send({ zones: ['A'] });
    expect(res.status).toBe(200);
    expect(res.body.partial).toBe(true);
    expect(state.activeZones).toEqual(['A']);
  });

  // M3: stale clients can submit zone names the server no longer knows about.
  it('400s with the unknown zone name when a zone is not in state.zones', async () => {
    const { app, state } = buildTestApp();
    seedPlayersAndZones(state, [{ pid: '1', name: 'A' }]);
    const res = await request(app).post('/api/zones/active').send({ zones: ['A', 'Ghost'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Ghost/);
  });

  // Route-level coalescer: rapid taps during EID13 retry storms used to stack
  // 5+ second waits per tap (each running a full applyGroup serially). Now
  // intermediate taps drop server-side; only the latest desired zones reach
  // applyGroup. All coalesced clients still receive a response with the
  // final outcome.
  it('coalesces rapid POSTs — only the latest desired zones reach applyGroup', async () => {
    // Signaling pattern: applyGroup pings `firstApplyPending` so the test
    // knows the handler reached the apply step (avoids timing-fragile
    // setImmediate waits).
    let signalFirstApply, resolveFirstApply;
    const firstApplyEntered = new Promise((r) => { signalFirstApply = r; });
    const applyGroup = vi.fn()
      .mockImplementationOnce(() => {
        signalFirstApply();
        return new Promise((r) => { resolveFirstApply = r; });
      })
      .mockResolvedValue(undefined);
    const { app, state } = buildTestApp({ heos: { applyGroup } });
    state.setPlayers([
      { pid: '1', name: 'A' }, { pid: '2', name: 'B' }, { pid: '3', name: 'C' },
    ]);
    state.setZones([
      { name: 'A', pids: ['1'] },
      { name: 'B', pids: ['2'] },
      { name: 'C', pids: ['3'] },
    ]);

    // First POST: enters the IIFE, calls applyGroup which we hold open.
    // .then(r => r) triggers supertest's underlying send (the request isn't
    // dispatched until `.then`/`.end`/await is called) and yields a regular
    // Promise we can race against firstApplyEntered without blocking.
    const p1 = request(app).post('/api/zones/active').send({ zones: ['A'] }).then((r) => r);
    await firstApplyEntered;
    expect(applyGroup).toHaveBeenCalledTimes(1);
    expect(applyGroup).toHaveBeenLastCalledWith(['1']);

    // Two more POSTs while the first is in-flight — they should coalesce
    // into a single pending batch with the LATEST desired zones. Wait long
    // enough for both to land on the server's coalescer branch.
    const p2 = request(app).post('/api/zones/active').send({ zones: ['A', 'B'] }).then((r) => r);
    const p3 = request(app).post('/api/zones/active').send({ zones: ['B', 'C'] }).then((r) => r);
    await new Promise((r) => setTimeout(r, 50));

    // Release the first apply.
    resolveFirstApply();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);

    // applyGroup ran twice: once for the first POST, once for the
    // coalesced batch (with the LATEST desired zones — p2 was dropped).
    expect(applyGroup).toHaveBeenCalledTimes(2);
    expect(applyGroup).toHaveBeenLastCalledWith(['2', '3']);
    expect(state.activeZones).toEqual(['B', 'C']);
  });

  // When the in-flight call FAILS, the pending batch still runs — the user's
  // latest intent shouldn't be silently dropped just because an earlier
  // attempt errored out.
  it('runs the coalesced batch even when the in-flight call fails', async () => {
    let signalFirstApply, rejectFirstApply;
    const firstApplyEntered = new Promise((r) => { signalFirstApply = r; });
    const applyGroup = vi.fn()
      .mockImplementationOnce(() => {
        signalFirstApply();
        return new Promise((_res, rej) => { rejectFirstApply = rej; });
      })
      .mockResolvedValue(undefined);
    const { app, state } = buildTestApp({ heos: { applyGroup } });
    state.setPlayers([{ pid: '1', name: 'A' }, { pid: '2', name: 'B' }]);
    state.setZones([{ name: 'A', pids: ['1'] }, { name: 'B', pids: ['2'] }]);

    const p1 = request(app).post('/api/zones/active').send({ zones: ['A'] }).then((r) => r);
    await firstApplyEntered;
    const p2 = request(app).post('/api/zones/active').send({ zones: ['B'] }).then((r) => r);
    await new Promise((r) => setTimeout(r, 50));

    rejectFirstApply(new Error('HEOS busy'));

    const [r1, r2] = await Promise.all([p1, p2]);
    // The failed in-flight call now reports partial success rather than 500 —
    // the selection is kept either way (see the applyGroup-rejects cases above).
    expect(r1.status).toBe(200);
    expect(r1.body.partial).toBe(true);
    expect(r2.status).toBe(200);
    expect(applyGroup).toHaveBeenCalledTimes(2);
    expect(state.activeZones).toEqual(['B']);
  });
});

describe('GET /api/search', () => {
  it('400s without q', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/api/search');
    expect(res.status).toBe(400);
  });

  it('passes track,playlist,album to spotify.search and returns the wrapped result', async () => {
    const { app, spotify } = buildTestApp();
    spotify.search.mockResolvedValue({ tracks: { items: [{ name: 'X' }] } });
    const res = await request(app).get('/api/search?q=hello');
    expect(spotify.search).toHaveBeenCalledWith('hello', ['track', 'playlist', 'album']);
    expect(res.body).toEqual({ ok: true, source: 'spotify', results: { tracks: { items: [{ name: 'X' }] } } });
  });

  // M2: cap query length so a giant ?q= can't fill memory or hit Spotify limits.
  it('accepts a 100-character q and rejects 101', async () => {
    const { app } = buildTestApp();
    const ok = await request(app).get(`/api/search?q=${'a'.repeat(100)}`);
    expect(ok.status).toBe(200);
    const tooLong = await request(app).get(`/api/search?q=${'a'.repeat(101)}`);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error).toMatch(/100 characters/);
  });
});

describe('POST /api/play', () => {
  function seed(state, players, activeZoneNames, zones) {
    state.setPlayers(players);
    state.setZones(zones || players.map((p) => ({ name: p.name, pids: [p.pid] })));
    if (activeZoneNames) state.setActiveZones(activeZoneNames);
  }

  it('400s when no zones are active', async () => {
    const { app } = buildTestApp();
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No active zones/);
  });

  it('400s when uri is missing', async () => {
    const { app, state } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    const res = await request(app).post('/api/play').send({});
    expect(res.status).toBe(400);
  });

  // T2.3: malformed URIs would otherwise surface as opaque Spotify 4xx text.
  // Validate at the entry point so the error is actionable.
  it('400s on a malformed uri instead of forwarding it to Spotify', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    const res = await request(app).post('/api/play').send({ uri: 'junk' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Spotify URI/i);
    expect(spotify.getDevices).not.toHaveBeenCalled();
  });

  it.each([
    'spotify:track:abc123',
    'spotify:album:xyz',
    'spotify:playlist:p1',
    'spotify:artist:a1',
    'spotify:episode:e1',
    'spotify:show:s1',
  ])('accepts valid Spotify URI %s', async (uri) => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd', name: 'Bar' }]);
    const res = await request(app).post('/api/play').send({ uri });
    expect(res.status).toBe(200);
  });

  it.each([
    'spotify:user:foo',
    'spotify:local:bar',
    'http://example.com/x',
    '',
    'spotify:track:',
    'spotify::abc',
  ])('rejects invalid uri %s', async (uri) => {
    const { app, state } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    const res = await request(app).post('/api/play').send({ uri });
    expect(res.status).toBe(400);
  });

  // Pass #7: cap label/sublabel/badge so a malformed/abusive client can't
  // persist a 99KB string into recents.json + play-log.json. express.json
  // would let it through (its 100KB total-body cap leaves room for one giant
  // field); the route-level cap is the trust boundary.
  it.each([
    ['label', { label: 'x'.repeat(201), sublabel: '', badge: '' }],
    ['sublabel', { label: 'ok', sublabel: 'x'.repeat(201), badge: '' }],
    ['badge', { label: 'ok', sublabel: '', badge: 'x'.repeat(201) }],
  ])('400s when %s exceeds 200 chars', async (_, fields) => {
    const { app, state } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc', ...fields });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/200 characters/);
  });

  // T1.4: when the Spotify call throws the SPOTIFY_REAUTH_REQUIRED sentinel,
  // routes translate it to 401 + code:'reauth' so the UI flips its banner.
  it('returns 401 + code:"reauth" when Spotify throws SPOTIFY_REAUTH_REQUIRED', async () => {
    // Cache a deviceId so the route still has a leader and reaches the
    // transferPlayback step where reauth is surfaced.
    const ctx2 = buildTestApp();
    seed(ctx2.state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    ctx2.store['spotify-devices.json'] = { '1': 'd-cached' };
    ctx2.spotify.transferPlayback.mockRejectedValue(new Error('SPOTIFY_REAUTH_REQUIRED'));
    const res = await request(ctx2.app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'reauth' });
  });

  it('GET /api/search also translates SPOTIFY_REAUTH_REQUIRED → 401 reauth', async () => {
    const { app, spotify } = buildTestApp();
    spotify.search.mockRejectedValue(new Error('SPOTIFY_REAUTH_REQUIRED'));
    const res = await request(app).get('/api/search?q=hi');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('reauth');
  });

  it('404s with a clear message when no zone is visible AND no cached deviceId exists', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-other', name: 'Echo Dot' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/Bar/);
    expect(res.body.error).toMatch(/Echo Dot/);
    expect(res.body.error).toMatch(/Open Spotify on your phone/);
  });

  // The play path must pass { force: true } so HEOS issues setGroup even when
  // its getGroups view already matches the desired pids. Two bugs this guards
  // against: (a) HEOS reports the group intact but a slave silently dropped;
  // (b) the existing group's leader differs from the Spotify-visible leader,
  // so transferPlayback routes audio to a slave's Connect endpoint with no
  // mirror — only one speaker plays. See server/heos.js _doApplyGroup.
  it('calls applyGroup with { force: true } on /api/play (skips diff optimization)', async () => {
    const { app, state, spotify, heos } = buildTestApp();
    seedPlayersAndZones(state,
      [{ pid: '1', name: 'A' }, { pid: '2', name: 'B' }],
      [{ name: 'Upstairs', pids: ['1', '2'] }],
    );
    state.setActiveZones(['Upstairs']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-a', name: 'A' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);
    // The play path's call — leader first (A=Spotify-visible), with { force: true }.
    expect(heos.applyGroup).toHaveBeenCalledWith(['1', '2'], { force: true });
  });

  it('uses a cached deviceId to wake a sleeping speaker via transferPlayback', async () => {
    const { app, state, spotify, heos, store } = buildTestApp();
    // Seed the cache as if we'd previously played to "Bar" successfully.
    store['spotify-devices.json'] = { '1': 'd-bar' };
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    // Spotify currently sees nothing relevant (speaker idle).
    spotify.getDevices.mockResolvedValue([{ id: 'd-other', name: 'Echo Dot' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, via: 'spotify-connect-wake' });
    expect(heos.applyGroup).toHaveBeenCalledWith(['1'], { force: true });
    // Wake path uses play=true to start playback in one round trip.
    expect(spotify.transferPlayback).toHaveBeenCalledWith('d-bar', false);
    // Track plays inside its album context with offset, so Spotify's account-
    // level Autoplay extends with similar songs after the album ends.
    expect(spotify.play).toHaveBeenCalledWith('d-bar', {
      contextUri: 'spotify:album:default',
      offsetUri: 'spotify:track:abc',
    });
  });

  it('caches the deviceId after a successful live play so future taps can wake it', async () => {
    const { app, state, spotify, store } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(store['spotify-devices.json']).toEqual({ '1': 'd-bar' });
  });

  // Regression guard for the Spotify-Connect-wake-volume-blast bug. HEOS
  // firmware resets the leader's volume to its default (~80) when it wakes
  // via Spotify Connect, so without an explicit pre-play setVolume the wife
  // gets blasted on every first play after idle. The fix snapshots state
  // volumes at handler entry and re-applies them BEFORE spotify.play, so
  // audio actually starts at the wife's level. If anyone moves the
  // setVolume after spotify.play (or removes it), this test fails.
  it('pre-emptively setVolumes each active pid to the snapshot value before spotify.play', async () => {
    const { app, state, spotify, heos } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Porch' }], ['Bar']);
    state.setVolume('1', 22); // wife's preferred level — must survive the wake
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);

    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);

    // Pre-emptive setVolume must have been called with the snapshot level
    // (not whatever HEOS would have reset it to).
    expect(heos.setVolume).toHaveBeenCalledWith('1', 22);

    // Order matters: the setVolume must precede the spotify.play call.
    // Use mock.invocationCallOrder (a global counter across all vi.fn mocks
    // in the same module) to assert the sequencing, not just the calls.
    const setVolOrder = heos.setVolume.mock.invocationCallOrder[0];
    const playOrder = spotify.play.mock.invocationCallOrder[0];
    expect(setVolOrder).toBeLessThan(playOrder);
  });

  it('clears a stale cache entry and surfaces the actionable 404 when wake hits Device not found', async () => {
    // Without the 500→404 conversion, the first tap looked like a server crash;
    // only the second tap (after the cache prune) showed the helpful toast.
    const { app, state, spotify, store } = buildTestApp({
      spotify: { transferPlayback: vi.fn().mockRejectedValue(new Error('Spotify API failed: 404 Device not found')) },
    });
    store['spotify-devices.json'] = { '1': 'd-stale' };
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/aren't visible to Spotify/);
    // Stale entry pruned so we don't keep retrying it on every play tap.
    expect(store['spotify-devices.json']).toEqual({});
  });

  // Cold-start repro. A Connect daemon that just woke needs a beat before
  // Spotify will accept it as the playback target, so PUT /me/player/play
  // answers NO_ACTIVE_DEVICE for a second or two even though the device_id is
  // perfectly good. Retry instead of failing the tap.
  it('retries the post-wake play when the daemon is still coming up', async () => {
    const { app, state, spotify, store } = buildTestApp({
      spotify: {
        play: vi.fn()
          .mockRejectedValueOnce(new Error('Spotify API /me/player/play failed: 404 NO_ACTIVE_DEVICE'))
          .mockResolvedValue(undefined),
      },
    });
    store['spotify-devices.json'] = { '1': 'd-bar' };
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([]);

    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, via: 'spotify-connect-wake' });
    expect(spotify.play).toHaveBeenCalledTimes(2);
    // Same device both times — this was never a stale-id problem.
    expect(spotify.play).toHaveBeenNthCalledWith(2, 'd-bar', expect.any(Object));
    expect(store['spotify-devices.json']).toEqual({ '1': 'd-bar' });
  });

  // The cache entry is the ONLY way to wake a sleeping speaker. Deleting it
  // because the daemon was slow (rather than because Spotify rejected the id)
  // left every later tap falling through to the no-leader 404 with no way back
  // short of picking the speaker in the Spotify app.
  it('keeps the cached deviceId when the wake play never lands, and 404s actionably', async () => {
    const { app, state, spotify, store } = buildTestApp({
      spotify: {
        play: vi.fn().mockRejectedValue(
          new Error('Spotify API /me/player/play failed: 404 NO_ACTIVE_DEVICE'),
        ),
      },
    });
    store['spotify-devices.json'] = { '1': 'd-bar' };
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([]);

    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(404);
    // Says "didn't wake up in time", not "we have no cached ID" — we have one.
    expect(res.body.error).toMatch(/didn't wake up in time/);
    expect(res.body.error).not.toMatch(/don't have a cached ID/);
    // Transfer succeeded, so the id is good — it must survive for the next tap.
    expect(store['spotify-devices.json']).toEqual({ '1': 'd-bar' });
    // Full ladder was walked before giving up (budget allowed every step).
    expect(spotify.play).toHaveBeenCalledTimes(6);
  });

  // The live path has no wake excuse — Spotify already listed the device, so
  // the same error means something genuinely wrong. Fail fast, no ladder.
  // The live path gets one targeted play plus ONE transfer→play fallback; it
  // never runs the 3-step wake ladder, and never re-targets the id that just
  // failed through the wake path.
  it('does not retry the play ladder on the live path', async () => {
    const { app, state, spotify } = buildTestApp({
      spotify: {
        play: vi.fn().mockRejectedValue(
          new Error('Spotify API /me/player/play failed: 404 NO_ACTIVE_DEVICE'),
        ),
      },
    });
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);

    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(500);
    expect(spotify.play).toHaveBeenCalledTimes(2);
    expect(spotify.transferPlayback).toHaveBeenCalledTimes(1);
    expect(spotify.transferPlayback).toHaveBeenCalledWith('d-bar', false);
  });

  it('recovers a stale-cache wake failure by re-resolving via a fresh getDevices and retrying', async () => {
    // The wake path uses a cached pid→device_id map. Speaker reboots + Spotify
    // re-registration change the id under us, so the cached one 404s. Without
    // recovery, every such tap forced a second attempt from the user. This
    // test guards the "prune stale entry, ask Spotify again, retry as live"
    // path — the fresh id should be persisted so future taps skip the dance.
    const { app, state, spotify, store } = buildTestApp({
      spotify: {
        transferPlayback: vi.fn()
          .mockRejectedValueOnce(new Error('Spotify API failed: 404 Device not found'))
          .mockResolvedValue(undefined),
        getDevices: vi.fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: 'd-fresh', name: 'Bar' }]),
      },
    });
    store['spotify-devices.json'] = { '1': 'd-stale' };
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, via: 'spotify-connect-live', device_id: 'd-fresh' });
    // First transfer used the stale id on the wake path; the retry found the
    // speaker live, so it's a single targeted play — no second transfer.
    expect(spotify.transferPlayback).toHaveBeenCalledTimes(1);
    expect(spotify.transferPlayback).toHaveBeenCalledWith('d-stale', false);
    // Cache overwritten with the fresh id so the next tap goes straight to live.
    expect(store['spotify-devices.json']).toEqual({ '1': 'd-fresh' });
    // Actual URI is honored via the follow-up play — this is the payoff of
    // the retry, not just the transfer.
    expect(spotify.play).toHaveBeenCalledWith('d-fresh', expect.any(Object));
  });

  it('fires ZMON to the Denon AVR after a successful play so audio routes to Main Zone', async () => {
    // Denon/Marantz HEOS receivers sometimes wake to Zone 2 when they get
    // Spotify Connect audio, leaving the physical (Main Zone) speakers silent.
    // HEOS CLI has no zone-select primitive; the classic Denon control
    // protocol on port 23 does (ZMON = Main Zone On). Fire best-effort after
    // spotify.play succeeds, using the IP HEOS discovery gave us.
    const { app, state, spotify, avr } = buildTestApp();
    state.setPlayers([{ pid: '1', name: 'Living Room', ip: '192.168.1.42' }]);
    state.setZones([{ name: 'Living Room', pids: ['1'] }]);
    state.setActiveZones(['Living Room']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-living', name: 'Living Room' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);
    // Uses the HEOS-discovered IP directly — no separate AVR config lookup.
    expect(avr.sendCommand).toHaveBeenCalledWith('192.168.1.42', 'ZMON');
  });

  it('does not fire ZMON when the AVR nudge itself throws (best-effort, mustn\'t break the tap)', async () => {
    // The AVR is powered off / off the network / port 23 blocked — the play
    // itself must still be considered successful. We swallow the error so the
    // client's 200 isn't turned into a 500 by an AVR-side hiccup.
    const origWarn = console.warn;
    console.warn = vi.fn();
    try {
      const { app, state, spotify, avr } = buildTestApp({
        avr: { sendCommand: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) },
      });
      state.setPlayers([{ pid: '1', name: 'Living Room', ip: '192.168.1.42' }]);
      state.setZones([{ name: 'Living Room', pids: ['1'] }]);
      state.setActiveZones(['Living Room']);
      spotify.getDevices.mockResolvedValue([{ id: 'd-living', name: 'Living Room' }]);
      const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
      expect(res.status).toBe(200);
      expect(avr.sendCommand).toHaveBeenCalledWith('192.168.1.42', 'ZMON');
    } finally {
      console.warn = origWarn;
    }
  });

  it('skips ZMON for speakers not listed as AVRs (avoids poking non-AVR HEOS speakers on port 23)', async () => {
    const { app, state, spotify, avr } = buildTestApp();
    // "Kitchen" is a standalone HEOS speaker, not an AVR. Not in avrSpeakers.
    state.setPlayers([{ pid: '1', name: 'Kitchen', ip: '192.168.1.50' }]);
    state.setZones([{ name: 'Kitchen', pids: ['1'] }]);
    state.setActiveZones(['Kitchen']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-kitchen', name: 'Kitchen' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);
    expect(avr.sendCommand).not.toHaveBeenCalled();
  });

  it('opportunistically caches every visible-zone device id during /api/play, not just the active leader', async () => {
    const { app, state, spotify, store } = buildTestApp();
    seed(state,
      [
        { pid: '1', name: 'Bar' },
        { pid: '2', name: 'Living Room' },
        { pid: '3', name: 'Kitchen' },
      ],
      ['Bar'],
    );
    // Active=Bar; Spotify also sees Living Room and Kitchen → those IDs should
    // get cached as a side effect so future taps can wake them too.
    spotify.getDevices.mockResolvedValue([
      { id: 'd-bar', name: 'Bar' },
      { id: 'd-lr', name: 'Living Room' },
      { id: 'd-kitchen', name: 'Kitchen' },
    ]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);
    expect(store['spotify-devices.json']).toEqual({
      '1': 'd-bar',
      '2': 'd-lr',
      '3': 'd-kitchen',
    });
  });

  it('still seeds the cache from visible non-active devices even on the 404 no-match path', async () => {
    const { app, state, spotify, store } = buildTestApp();
    seed(state,
      [
        { pid: '1', name: 'Bar' },
        { pid: '2', name: 'Living Room' },
      ],
      ['Bar'],
    );
    // Active=Bar (not visible). Living Room is visible — seed it so the next
    // tap that targets Living Room can wake without phone help.
    spotify.getDevices.mockResolvedValue([{ id: 'd-lr', name: 'Living Room' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(404);
    expect(store['spotify-devices.json']).toEqual({ '2': 'd-lr' });
  });

  it('promotes the matched zone to group leader and plays on it in one call', async () => {
    const { app, state, spotify, heos } = buildTestApp();
    // All three speakers in one zone so they're all in activePids.
    seed(state,
      [
        { pid: '1', name: 'Bar' },
        { pid: '2', name: 'Living Room' },
        { pid: '3', name: 'Kitchen' },
      ],
      ['All'],
      [{ name: 'All', pids: ['1', '2', '3'] }],
    );
    spotify.getDevices.mockResolvedValue([{ id: 'd-living', name: 'Living Room' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(200);
    expect(heos.applyGroup).toHaveBeenCalledWith(['2', '1', '3'], { force: true });
    // Live path: PUT /me/player/play?device_id= moves the session AND starts
    // the URI, so there's no separate transfer round-trip.
    expect(spotify.transferPlayback).not.toHaveBeenCalled();
    expect(spotify.play).toHaveBeenCalledWith('d-living', {
      contextUri: 'spotify:album:default',
      offsetUri: 'spotify:track:abc',
    });
  });

  it('uses contextUri for non-track URIs (playlists, albums)', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Living Room' }], ['Living Room']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-living', name: 'Living Room' }]);
    await request(app).post('/api/play').send({ uri: 'spotify:playlist:xyz' });
    expect(spotify.play).toHaveBeenCalledWith('d-living', { contextUri: 'spotify:playlist:xyz' });
  });

  // Autoplay extension: tracks play inside their album context with offset, so
  // Spotify's account-level Autoplay extends with similar songs after the album
  // ends. getTrack is called with the bare track id (no spotify:track: prefix).
  it('looks up the track album and plays it as context+offset', async () => {
    const { app, state, spotify } = buildTestApp({
      spotify: { getTrack: vi.fn().mockResolvedValue({ album: { uri: 'spotify:album:florence' } }) },
    });
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc123' });
    expect(res.status).toBe(200);
    expect(spotify.getTrack).toHaveBeenCalledWith('abc123');
    expect(spotify.play).toHaveBeenCalledWith('d-bar', {
      contextUri: 'spotify:album:florence',
      offsetUri: 'spotify:track:abc123',
    });
  });

  it('falls back to bare uris when the album lookup throws (deleted track / blip)', async () => {
    const origWarn = console.warn;
    console.warn = vi.fn();
    try {
      const { app, state, spotify } = buildTestApp({
        spotify: { getTrack: vi.fn().mockRejectedValue(new Error('track lookup boom')) },
      });
      seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
      spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
      const res = await request(app).post('/api/play').send({ uri: 'spotify:track:gone' });
      expect(res.status).toBe(200);
      // The play tap still succeeds; we just lose the autoplay extension.
      expect(spotify.play).toHaveBeenCalledWith('d-bar', { uris: ['spotify:track:gone'] });
    } finally {
      console.warn = origWarn;
    }
  });

  it('falls back to bare uris when the track has no album.uri', async () => {
    const { app, state, spotify } = buildTestApp({
      spotify: { getTrack: vi.fn().mockResolvedValue({ album: null }) },
    });
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    await request(app).post('/api/play').send({ uri: 'spotify:track:noalbum' });
    expect(spotify.play).toHaveBeenCalledWith('d-bar', { uris: ['spotify:track:noalbum'] });
  });

  it('matches device names case-insensitively and trims whitespace', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Living Room' }], ['Living Room']);
    spotify.getDevices.mockResolvedValue([{ id: 'd', name: '  living room  ' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:1' });
    expect(res.status).toBe(200);
    expect(spotify.play).toHaveBeenCalledWith('d', expect.any(Object));
  });

  // The old substring fallback let a sleeping "Kitchen" match a "Kitchen Echo
  // Dot" and hand the session to the Echo. Only exact names (or a live device
  // whose id we've cached for that speaker) count.
  it('never substring-matches a foreign device (Kitchen ≠ Kitchen Echo Dot)', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Kitchen' }], ['Kitchen']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-echo', name: 'Kitchen Echo Dot' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:1' });
    expect(res.status).toBe(404);
    expect(spotify.play).not.toHaveBeenCalled();
    expect(spotify.transferPlayback).not.toHaveBeenCalled();
  });

  it('matches a live device by cached id when its Connect name drifted', async () => {
    const { app, state, spotify, store } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    store['spotify-devices.json'] = { 1: 'd-bar' };
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Basement Bar (renamed)' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:1' });
    expect(res.status).toBe(200);
    expect(res.body.via).toBe('spotify-connect-live');
    expect(spotify.play).toHaveBeenCalledWith('d-bar', expect.any(Object));
  });
});

describe('POST /api/control', () => {
  it.each([
    ['pause', 'setPlayState'],
    ['play', 'setPlayState'],
    ['next', 'playNext'],
    ['previous', 'playPrevious'],
  ])('action=%s calls heos.%s', async (action, method) => {
    const { app, heos, state } = buildTestApp();
    seedPlayersAndZones(state, [{ pid: '1', name: 'Bar' }]);
    state.setActiveZones(['Bar']);
    const res = await request(app).post('/api/control').send({ action });
    expect(res.status).toBe(200);
    expect(heos[method]).toHaveBeenCalled();
  });

  it('400s on unknown action', async () => {
    const { app, state } = buildTestApp();
    seedPlayersAndZones(state, [{ pid: '1', name: 'Bar' }]);
    state.setActiveZones(['Bar']);
    const res = await request(app).post('/api/control').send({ action: 'eject' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/unknown action/);
  });

  it('400s when no zones are active', async () => {
    const { app } = buildTestApp();
    const res = await request(app).post('/api/control').send({ action: 'play' });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/volume', () => {
  it('400s when level is not a number', async () => {
    const { app, state } = buildTestApp();
    seedPlayersAndZones(state, [{ pid: '1', name: 'Bar' }]);
    const res = await request(app).post('/api/volume').send({ zone: 'Bar', level: 'loud' });
    expect(res.status).toBe(400);
  });

  // Pass #7: out-of-range and null previously slipped past the bare typeof
  // check (typeof null === 'object' caught it; -1/101 didn't) and surfaced
  // as opaque HEOS errors. Range + Number.isFinite at the entry point now.
  // (NaN/Infinity round-trip to null through JSON.stringify, so over the
  // wire the route only ever sees finite numbers or null — the isFinite
  // check defends against direct callers that bypass JSON.)
  it.each([-1, 101, null, 50.5])('rejects invalid level %p with 400 / accepts in-range numbers', async (level) => {
    const { app, state, heos } = buildTestApp();
    seedPlayersAndZones(state, [{ pid: '1', name: 'Bar' }]);
    const res = await request(app).post('/api/volume').send({ zone: 'Bar', level });
    if (level === 50.5) {
      expect(res.status).toBe(200);
      expect(heos.setVolume).toHaveBeenCalledWith('1', 50.5);
    } else {
      expect(res.status).toBe(400);
      expect(heos.setVolume).not.toHaveBeenCalled();
    }
  });

  it('400s when zone is missing', async () => {
    const { app } = buildTestApp();
    const res = await request(app).post('/api/volume').send({ level: 50 });
    expect(res.status).toBe(400);
  });

  it('400s when zone is not in state.zones', async () => {
    const { app } = buildTestApp();
    const res = await request(app).post('/api/volume').send({ zone: 'Ghost', level: 50 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Ghost/);
  });

  it('calls heos.setVolume for every pid in the zone and updates state on success', async () => {
    const { app, heos, state } = buildTestApp();
    seedPlayersAndZones(state,
      [{ pid: '1', name: 'A' }, { pid: '2', name: 'B' }],
      [{ name: 'Upstairs', pids: ['1', '2'] }],
    );
    const res = await request(app).post('/api/volume').send({ zone: 'Upstairs', level: 70 });
    expect(res.status).toBe(200);
    expect(heos.setVolume).toHaveBeenCalledWith('1', 70);
    expect(heos.setVolume).toHaveBeenCalledWith('2', 70);
    expect(state.volumes['1']).toBe(70);
    expect(state.volumes['2']).toBe(70);
  });
});

// H1: when /api/play's Spotify handoff fails after applyGroup succeeds, speakers
// stay grouped with no audio. The route now snapshots the prior group and
// restores it. (The live path's handoff is the targeted play itself.)
describe('POST /api/play rollback on Spotify handoff failure', () => {
  it('restores the prior group and surfaces the Spotify error as 500', async () => {
    const { app, state, spotify, heos } = buildTestApp({
      heos: {
        getGroups: vi.fn().mockResolvedValue([
          { gid: 'g1', players: [{ pid: '1' }, { pid: '2' }] },
        ]),
      },
      spotify: {
        play: vi.fn().mockRejectedValue(new Error('transfer boom')),
      },
    });
    state.setPlayers([
      { pid: '1', name: 'Bar' },
      { pid: '2', name: 'Living Room' },
    ]);
    state.setZones([{ name: 'Both', pids: ['1', '2'] }]);
    state.setActiveZones(['Both']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);

    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/transfer boom/);

    // applyGroup called twice: once to set the leader-first ordering with
    // force:true (the play path), then again WITHOUT force to restore the
    // original group [1, 2] (rollback wants idempotence, not churn).
    expect(heos.applyGroup).toHaveBeenCalledTimes(2);
    expect(heos.applyGroup).toHaveBeenNthCalledWith(1, ['1', '2'], { force: true });
    expect(heos.applyGroup).toHaveBeenNthCalledWith(2, ['1', '2']);
  });

  it('falls back to ungrouping the leader when no prior group existed', async () => {
    const { app, state, spotify, heos } = buildTestApp({
      heos: { getGroups: vi.fn().mockResolvedValue([]) },
      spotify: { play: vi.fn().mockRejectedValue(new Error('nope')) },
    });
    state.setPlayers([{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Living Room' }]);
    state.setZones([{ name: 'Both', pids: ['1', '2'] }]);
    state.setActiveZones(['Both']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);

    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:1' });
    expect(res.status).toBe(500);
    expect(heos.applyGroup).toHaveBeenCalledTimes(2);
    expect(heos.applyGroup).toHaveBeenNthCalledWith(2, ['1']);
  });
});

// L1: success responses use { ok: true, ... } and errors use { error: string }
// across the action routes. /api/state is exempt — it returns the snapshot shape
// directly (also used over the WS), not a command result.
describe('response shape conformance', () => {
  it('action successes include ok: true', async () => {
    const { app, state, spotify } = buildTestApp();
    seedPlayersAndZones(state, [{ pid: '1', name: 'Bar' }]);
    state.setActiveZones(['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd', name: 'Bar' }]);
    spotify.search.mockResolvedValue({ tracks: { items: [] } });

    const responses = await Promise.all([
      request(app).post('/api/zones/active').send({ zones: ['Bar'] }),
      request(app).get('/api/search?q=hi'),
      request(app).post('/api/play').send({ uri: 'spotify:track:1' }),
      request(app).post('/api/control').send({ action: 'play' }),
      request(app).post('/api/volume').send({ zone: 'Bar', level: 50 }),
    ]);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    }
  });

  it('errors use { error: string }', async () => {
    const { app } = buildTestApp();
    const responses = await Promise.all([
      request(app).post('/api/zones/active').send({}),
      request(app).get('/api/search'),
      request(app).post('/api/play').send({}),
      request(app).post('/api/control').send({ action: 'eject' }),
      request(app).post('/api/volume').send({}),
    ]);
    for (const res of responses) {
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(typeof res.body.error).toBe('string');
      expect(res.body.error.length).toBeGreaterThan(0);
    }
  });
});

// F1: successful /api/play with display metadata appends to the recents
// ring buffer (capped at 8, deduped by uri, most-recent first).
describe('POST /api/play recents log (F1)', () => {
  function setup() {
    const ctx = buildTestApp();
    seedPlayersAndZones(ctx.state, [{ pid: '1', name: 'Bar' }]);
    ctx.state.setActiveZones(['Bar']);
    ctx.spotify.getDevices.mockResolvedValue([{ id: 'd', name: 'Bar' }]);
    return ctx;
  }

  it('records the played item with full metadata at the head of recents', async () => {
    const { app, state, store } = setup();
    await request(app).post('/api/play').send({
      uri: 'spotify:track:abc',
      label: 'Shake It Out',
      sublabel: 'Florence',
      art: 'https://i/1.png',
      badge: 'Track',
    });
    expect(state.recents[0]).toMatchObject({
      uri: 'spotify:track:abc',
      label: 'Shake It Out',
      sublabel: 'Florence',
      art: 'https://i/1.png',
      badge: 'Track',
    });
    expect(typeof state.recents[0].ts).toBe('number');
    expect(store['recents.json']).toBeDefined();
  });

  it('does not log when label is missing (e.g., quick repeat from /api/control)', async () => {
    const { app, state } = setup();
    await request(app).post('/api/play').send({ uri: 'spotify:track:abc' });
    expect(state.recents.length).toBe(0);
  });

  it('dedupes by uri so replaying an item promotes it instead of duplicating', async () => {
    const { app, state } = setup();
    await request(app).post('/api/play').send({ uri: 'spotify:track:a', label: 'A' });
    await request(app).post('/api/play').send({ uri: 'spotify:track:b', label: 'B' });
    await request(app).post('/api/play').send({ uri: 'spotify:track:a', label: 'A' });
    expect(state.recents.map((r) => r.uri)).toEqual(['spotify:track:a', 'spotify:track:b']);
  });

  it('caps at 8 items, dropping the oldest', async () => {
    const { app, state } = setup();
    for (let i = 0; i < 10; i++) {
      await request(app).post('/api/play').send({ uri: `spotify:track:${i}`, label: `T${i}` });
    }
    expect(state.recents.length).toBe(8);
    // Most recent first; oldest two ('0' and '1') were dropped.
    expect(state.recents[0].uri).toBe('spotify:track:9');
    expect(state.recents.find((r) => r.uri === 'spotify:track:0')).toBeUndefined();
  });
});

// F1: createApp hydrates the persisted recents on boot so the very first WS
// snapshot includes the user's pinned/recent quick picks.
describe('recents persistence', () => {
  it('hydrates state.recents from persist on createApp', async () => {
    const seed = {
      'recents.json': [{ uri: 'spotify:track:r', label: 'Re', sublabel: '', art: '', badge: 'Track', ts: 1 }],
    };
    const { state } = buildTestApp({ store: seed });
    expect(state.recents).toHaveLength(1);
  });

  // Defense in depth: recents.json is read from disk and its `art` field is
  // piped into <img src> on the client. A hand-edited or corrupted file with
  // `javascript:` URLs or non-string fields must be filtered out at the trust
  // boundary so it can't reach the renderer.
  it('drops malformed entries on hydrate', async () => {
    const seed = {
      'recents.json': [
        { uri: 'spotify:track:good', label: 'OK', sublabel: '', art: 'https://i/x', badge: 'Track', ts: 1 },
        { uri: 'not-a-spotify-uri', label: 'bad-uri', sublabel: '', art: '', badge: '', ts: 2 },
        { uri: 'spotify:track:b', label: 42, sublabel: '', art: '', badge: '', ts: 3 },
        { uri: 'spotify:track:c', label: 'bad-art', sublabel: '', art: 'javascript:alert(1)', badge: '', ts: 4 },
        { uri: 'spotify:track:d', label: 'no-sublabel', art: '', badge: '', ts: 5 },
        null,
        'not-an-object',
      ],
    };
    const { state } = buildTestApp({ store: seed });
    expect(state.recents.map((r) => r.uri)).toEqual(['spotify:track:good']);
  });
});

// C5: middleware should 503 routes that need HEOS until bootstrap finishes.
describe('readiness gate', () => {
  it('503s /api/play before setHeosReady is called', async () => {
    const { app, state } = buildTestApp({ ready: false });
    seedPlayersAndZones(state, [{ pid: '1', name: 'Bar' }]);
    state.setActiveZones(['Bar']);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:1' });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/starting up/);
  });

  it('503s /api/zones/active and /api/control before ready', async () => {
    const { app } = buildTestApp({ ready: false });
    expect((await request(app).post('/api/zones/active').send({ zones: ['Bar'] })).status).toBe(503);
    expect((await request(app).post('/api/control').send({ action: 'play' })).status).toBe(503);
  });

  it('lets /api/state through even before ready (used for first paint)', async () => {
    const { app } = buildTestApp({ ready: false });
    const res = await request(app).get('/api/state');
    expect(res.status).toBe(200);
  });

  it('lets /api/spotify/login through before ready', async () => {
    const { app } = buildTestApp({ ready: false });
    const res = await request(app).get('/api/spotify/login');
    expect([302, 200]).toContain(res.status);
  });

  it('passes through after setHeosReady is called', async () => {
    const { app, state } = buildTestApp({ ready: false });
    seedPlayersAndZones(state, [{ pid: '1', name: 'A' }]);
    app.locals.setHeosReady();
    const res = await request(app).post('/api/zones/active').send({ zones: ['A'] });
    expect(res.status).toBe(200);
    expect(state.activeZones).toEqual(['A']);
    expect(state.activePids).toEqual(['1']);
  });
});

// C4: /api/spotify/debug exposes account state — must be gated behind an env.
describe('GET /api/spotify/debug', () => {
  it('does NOT serve the debug payload by default (route not registered)', async () => {
    const prev = process.env.ENABLE_DEBUG_ROUTES;
    delete process.env.ENABLE_DEBUG_ROUTES;
    try {
      const { app } = buildTestApp();
      const res = await request(app).get('/api/spotify/debug');
      // Without the env, the route isn't bound: requests fall through to the
      // SPA fallback (200 index.html when dist is built, 404 otherwise). The
      // critical assertion is that the JSON debug payload is never returned.
      expect(res.headers['content-type'] || '').not.toMatch(/application\/json/);
      expect(res.body.tokenStatus).toBeUndefined();
    } finally {
      if (prev !== undefined) process.env.ENABLE_DEBUG_ROUTES = prev;
    }
  });

  it('serves the debug payload when ENABLE_DEBUG_ROUTES=1', async () => {
    const prev = process.env.ENABLE_DEBUG_ROUTES;
    process.env.ENABLE_DEBUG_ROUTES = '1';
    try {
      const { app } = buildTestApp();
      // Stub global fetch so the route's per-endpoint probes don't hit the network.
      const origFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue({
        status: 200, text: async () => '{"ok":true}',
      });
      try {
        const res = await request(app).get('/api/spotify/debug');
        expect(res.status).toBe(200);
        expect(res.body.tokenStatus).toBe('present');
      } finally {
        global.fetch = origFetch;
      }
    } finally {
      if (prev === undefined) delete process.env.ENABLE_DEBUG_ROUTES;
      else process.env.ENABLE_DEBUG_ROUTES = prev;
    }
  });
});
