// Regression tests for audit pass #12 fixes in server/app.js.

import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { buildTestApp } from '../helpers/build-test-app.js';
import { initHeosState } from '../../server/app.js';
import { State } from '../../server/state.js';

function seed(state, players, activeZoneNames) {
  state.setPlayers(players);
  state.setZones(players.map((p) => ({ name: p.name, pids: [p.pid] })));
  if (activeZoneNames) state.setActiveZones(activeZoneNames);
}

describe('/api/play audit-12 fixes', () => {
  it('surfaces a revoked Spotify login as 401 reauth instead of "zones aren\'t visible"', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockRejectedValue(new Error('SPOTIFY_REAUTH_REQUIRED'));
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:abc' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('reauth');
  });

  it('rejects non-string label/sublabel/badge/art', async () => {
    const { app, state } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    for (const body of [{ label: { a: 1 } }, { sublabel: 5 }, { badge: [] }, { art: {} }]) {
      const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:abc', ...body });
      expect(res.status).toBe(400);
    }
  });

  it('wakes through the next cached speaker when the first cached id is stale', async () => {
    const transfer = vi.fn(async (id) => {
      if (id === 'd-stale') throw new Error('Spotify API failed: 404 Device not found');
    });
    const { app, state, spotify, store } = buildTestApp({ spotify: { transferPlayback: transfer } });
    state.setPlayers([{ pid: '1', name: 'A' }, { pid: '2', name: 'B' }]);
    state.setZones([{ name: 'Porch', pids: ['1', '2'] }]);
    state.setActiveZones(['Porch']);
    store['spotify-devices.json'] = { 1: 'd-stale', 2: 'd-good' };
    spotify.getDevices.mockResolvedValue([]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:abc' });
    expect(res.status).toBe(200);
    expect(res.body.device_id).toBe('d-good');
    expect(store['spotify-devices.json']).toEqual({ 2: 'd-good' });
  });

  it('rolls back around the leader of the last attempt, not the first choice', async () => {
    const { app, state, spotify, heos, store } = buildTestApp({
      spotify: {
        transferPlayback: vi.fn().mockRejectedValue(new Error('Spotify API failed: 404 Device not found')),
        // The live retry on B is a targeted play; make it fail too.
        play: vi.fn().mockRejectedValue(new Error('Spotify is having a hiccup — try again in a sec.')),
      },
    });
    state.setPlayers([{ pid: '1', name: 'A' }, { pid: '2', name: 'B' }]);
    state.setZones([{ name: 'Porch', pids: ['1', '2'] }]);
    state.setActiveZones(['Porch']);
    store['spotify-devices.json'] = { 1: 'd-stale' };
    // First getDevices (pre-play) sees nothing; the post-prune lookup sees B.
    spotify.getDevices
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'd-b', name: 'B' }]);
    heos.getGroups.mockResolvedValue([]);
    await request(app).post('/api/play').send({ uri: 'spotify:playlist:abc' });
    expect(heos.applyGroup).toHaveBeenLastCalledWith(['2']);
  });

  it('does not clobber device-cache entries written by the background poll mid-play', async () => {
    let storeRef;
    const { app, state, spotify, store } = buildTestApp({
      spotify: {
        play: vi.fn(async () => {
          // Background poll lands while /api/play is awaiting Spotify.
          storeRef['spotify-devices.json'] = { ...storeRef['spotify-devices.json'], 9: 'd-new' };
        }),
      },
    });
    storeRef = store;
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:abc' });
    expect(res.status).toBe(200);
    expect(store['spotify-devices.json']).toEqual({ 1: 'd-bar', 9: 'd-new' });
  });
});

describe('/api/playback/position', () => {
  it('collapses concurrent polls into one Spotify round-trip', async () => {
    const { app, spotify } = buildTestApp();
    let resolve;
    spotify.getPlayback.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const a = request(app).get('/api/playback/position').then((r) => r);
    const b = request(app).get('/api/playback/position').then((r) => r);
    await vi.waitFor(() => expect(spotify.getPlayback).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    resolve({ track_id: 't1', is_playing: true });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.body.playback.track_id).toBe('t1');
    expect(rb.body.playback.track_id).toBe('t1');
    expect(spotify.getPlayback).toHaveBeenCalledTimes(1);
  });
});

describe('OAuth callback audit-12 fixes', () => {
  async function mint(app) {
    const login = await request(app).get('/api/spotify/login');
    return new URL(login.headers.location).searchParams.get('s');
  }

  it('rejects an expired state even if no /login has swept it', async () => {
    const { app } = buildTestApp({ spotify: { getAuthUrl: vi.fn((s) => `https://x/?s=${s}`) } });
    const minted = await mint(app);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60 * 1000);
    try {
      const res = await request(app).get(`/api/spotify/callback?code=c&state=${minted}`);
      expect(res.status).toBe(400);
    } finally {
      spy.mockRestore();
    }
  });

  it('pushes a snapshot so other tablets learn Spotify is connected', async () => {
    const { app, state } = buildTestApp({ spotify: { getAuthUrl: vi.fn((s) => `https://x/?s=${s}`) } });
    const onSnap = vi.fn();
    state.on('snapshot', onSnap);
    const minted = await mint(app);
    await request(app).get(`/api/spotify/callback?code=c&state=${minted}`);
    expect(onSnap).toHaveBeenCalled();
  });
});

describe('initHeosState audit-12 fixes', () => {
  function fakeHeos() {
    const listeners = {};
    return {
      listeners,
      getPlayers: vi.fn().mockResolvedValue([{ pid: 1, name: 'A' }]),
      getVolume: vi.fn().mockResolvedValue(40),
      getNowPlaying: vi.fn().mockResolvedValue({ song: 'S' }),
      getPlayState: vi.fn().mockResolvedValue('play'),
      on: vi.fn((ev, fn) => { listeners[ev] = fn; }),
    };
  }

  it('returns a resync that re-pulls players and per-player state', async () => {
    const heos = fakeHeos();
    const state = new State();
    const { resync } = await initHeosState({ heos, state, log: { warn: () => {} } });
    heos.getVolume.mockResolvedValue(25);
    await resync();
    expect(heos.getPlayers).toHaveBeenCalledTimes(2);
    expect(state.volumes['1']).toBe(25);
  });

  it('player_state_changed patches known media without a HEOS round-trip', async () => {
    const heos = fakeHeos();
    const state = new State();
    await (await initHeosState({ heos, state, log: { warn: () => {} } })).hydration;
    heos.getNowPlaying.mockClear();
    await heos.listeners.event({ heos: { command: 'event/player_state_changed', message: 'pid=1&state=pause' } });
    expect(heos.getNowPlaying).not.toHaveBeenCalled();
    expect(state.nowPlayingByPid['1']).toMatchObject({ song: 'S', state: 'pause' });
  });
});
