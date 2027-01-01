// Audit #14 — cold-start play path: request budget, wake ladder, play=false
// wake transfer, late-joiner volume hydration, readiness vs hydration,
// offline zones, and friendly playback errors.

import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { buildTestApp } from '../helpers/build-test-app.js';
import { initHeosState, wireHeosEvents } from '../../server/app.js';
import { State } from '../../server/state.js';

const NOT_READY = new Error('Spotify API /me/player/play failed: 404 NO_ACTIVE_DEVICE');

function seed(state, players, activeZoneNames, zones) {
  state.setPlayers(players);
  state.setZones(zones || players.map((p) => ({ name: p.name, pids: [p.pid] })));
  if (activeZoneNames) state.setActiveZones(activeZoneNames);
}

function wakeApp(overrides = {}) {
  const built = buildTestApp(overrides);
  built.store['spotify-devices.json'] = { 1: 'd-bar' };
  seed(built.state, [{ pid: '1', name: 'Bar' }], ['Bar']);
  built.spotify.getDevices.mockResolvedValue([]);
  return built;
}

describe('wake path', () => {
  it('transfers with play=false so the previous song never resumes', async () => {
    const { app, spotify } = wakeApp();
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(200);
    expect(spotify.transferPlayback).toHaveBeenCalledWith('d-bar', false);
    expect(spotify.transferPlayback).not.toHaveBeenCalledWith('d-bar', true);
    expect(spotify.play).toHaveBeenCalledWith('d-bar', { contextUri: 'spotify:playlist:p' });
  });

  it('keeps retrying past the old 2.8s ladder for a slow-waking speaker', async () => {
    const play = vi.fn()
      .mockRejectedValueOnce(NOT_READY)
      .mockRejectedValueOnce(NOT_READY)
      .mockRejectedValueOnce(NOT_READY)
      .mockRejectedValueOnce(NOT_READY)
      .mockResolvedValue(undefined);
    const { app } = wakeApp({ spotify: { play } });
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(200);
    expect(res.body.via).toBe('spotify-connect-wake');
    expect(play).toHaveBeenCalledTimes(5);
  });

  it('stops the ladder when the request budget runs out and answers with the wake-timeout 404', async () => {
    const play = vi.fn().mockRejectedValue(NOT_READY);
    const { app, store } = wakeApp({
      spotify: { play },
      timing: { budgetMs: 400, wakeRetryDelaysMs: [0, 100, 100, 100, 100, 100], ladderReserveMs: 150 },
    });
    const started = Date.now();
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/didn't wake up in time/);
    expect(play.mock.calls.length).toBeGreaterThan(1);
    expect(play.mock.calls.length).toBeLessThan(6);
    expect(Date.now() - started).toBeLessThan(400);
    expect(store['spotify-devices.json']).toEqual({ 1: 'd-bar' });
  });

  it('skips stale-cache recovery when there is no budget left for a second attempt', async () => {
    const { app, spotify, store } = wakeApp({
      spotify: { transferPlayback: vi.fn().mockRejectedValue(new Error('Spotify API failed: 404 Device not found')) },
      timing: { recoveryMinMs: 1e9 },
    });
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/aren't visible to Spotify/);
    expect(spotify.getDevices).toHaveBeenCalledTimes(1); // no fresh re-resolve
    expect(store['spotify-devices.json']).toEqual({}); // still pruned
  });
});

describe('volume restore covers speakers with no volume on record', () => {
  it('probes an unknown volume before playing and restores it after the wake', async () => {
    const { app, state, heos } = wakeApp({ heos: { getVolume: vi.fn().mockResolvedValue(30) } });
    expect(state.volumes['1']).toBeUndefined();
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(200);
    expect(heos.getVolume).toHaveBeenCalledWith('1');
    expect(heos.setVolume).toHaveBeenCalledWith('1', 30);
    expect(state.volumes['1']).toBe(30);
  });

  it('does not let a hung volume probe hold up the play', async () => {
    const { app, heos } = wakeApp({ heos: { getVolume: vi.fn(() => new Promise(() => {})) } });
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(200);
    expect(heos.setVolume).not.toHaveBeenCalled();
  });

  it('does not re-probe a volume we already know', async () => {
    const { app, state, heos } = wakeApp();
    state.setVolume('1', 22);
    await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(heos.getVolume).not.toHaveBeenCalled();
  });
});

describe('speakers that join after boot get hydrated', () => {
  it('players_changed pulls volume and now-playing for the new pid', async () => {
    const listeners = {};
    const heos = {
      getPlayers: vi.fn().mockResolvedValue([{ pid: 1, name: 'A' }, { pid: 2, name: 'B' }]),
      getVolume: vi.fn().mockResolvedValue(18),
      getNowPlaying: vi.fn().mockResolvedValue({ song: 'S' }),
      getPlayState: vi.fn().mockResolvedValue('stop'),
      on: vi.fn((ev, fn) => { listeners[ev] = fn; }),
    };
    const state = new State();
    state.setPlayers([{ pid: '1', name: 'A' }]);
    wireHeosEvents({ heos, state, log: { warn: () => {} } });
    await listeners.event({ heos: { command: 'event/players_changed', message: '' } });
    await vi.waitFor(() => expect(state.volumes['2']).toBe(18));
    expect(heos.getVolume).toHaveBeenCalledWith('2');
    expect(heos.getVolume).not.toHaveBeenCalledWith('1');
    expect(state.nowPlayingByPid['2']).toMatchObject({ song: 'S', state: 'stop' });
  });
});

describe('readiness does not wait on per-speaker hydration', () => {
  it('initHeosState resolves with zones known while a speaker is still unanswered', async () => {
    let answer;
    const heos = {
      getPlayers: vi.fn().mockResolvedValue([{ pid: 1, name: 'A' }]),
      getVolume: vi.fn(() => new Promise((r) => { answer = r; })),
      getNowPlaying: vi.fn().mockResolvedValue(null),
      getPlayState: vi.fn().mockResolvedValue(null),
      on: vi.fn(),
    };
    const state = new State();
    const onChange = vi.fn();
    state.on('change', onChange);
    const { hydration } = await initHeosState({ heos, state, log: { warn: () => {} } });
    expect(state.players).toHaveLength(1);
    expect(state.hydrated).toBe(false);
    answer(44);
    await hydration;
    expect(state.volumes['1']).toBe(44);
    expect(state.hydrated).toBe(true);
    expect(onChange).toHaveBeenCalledWith({ type: 'hydrated', hydrated: true });
    expect(state.snapshot().hydrated).toBe(true);
  });
});

describe('offline zones', () => {
  // zones.json configures Upstairs (Kitchen, Living Room), Porch, Downstairs.
  const upstairsOnly = (state) => seed(state, [{ pid: '1', name: 'Kitchen' }], null,
    [{ name: 'Upstairs', pids: ['1'] }]);

  it('drops a configured-but-offline zone and plays the rest', async () => {
    const { app, state, spotify } = buildTestApp();
    upstairsOnly(state);
    spotify.getDevices.mockResolvedValue([{ id: 'd-k', name: 'Kitchen' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p', zones: ['Upstairs', 'Porch'] });
    expect(res.status).toBe(200);
    expect(state.activeZones).toEqual(['Upstairs']);
  });

  it('404s naming the zone when every requested zone is offline', async () => {
    const { app, state } = buildTestApp();
    upstairsOnly(state);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p', zones: ['Porch'] });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/Porch is offline/);
  });

  it('still 400s a zone name that was never configured', async () => {
    const { app, state } = buildTestApp();
    upstairsOnly(state);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p', zones: ['Nope'] });
    expect(res.status).toBe(400);
  });
});

describe('friendly playback errors', () => {
  it('maps PREMIUM_REQUIRED to readable text', async () => {
    const { app, state, spotify } = buildTestApp({
      spotify: {
        play: vi.fn().mockRejectedValue(new Error(
          'Spotify API /me/player/play?device_id=d-bar failed: 403 {"error":{"status":403,"reason":"PREMIUM_REQUIRED"}}',
        )),
      },
    });
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    warn.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Spotify Premium is required to play on your speakers.');
  });

  it('hides a raw Spotify API error body behind an actionable message', async () => {
    const { app, state, spotify } = buildTestApp({
      spotify: { play: vi.fn().mockRejectedValue(new Error('Spotify API /me/player/play?device_id=d-bar failed: 400 {"error":"x"}')) },
    });
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    warn.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Spotify couldn't start playback on Bar. Try again in a moment.");
  });

  it('still routes a revoked login to the 401 reauth banner', async () => {
    const { app, state, spotify } = buildTestApp({
      spotify: { play: vi.fn().mockRejectedValue(new Error('SPOTIFY_REAUTH_REQUIRED')) },
    });
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('reauth');
  });
});

describe('zone toggle tolerates offline zones', () => {
  it('drops a configured-but-offline zone from /api/zones/active instead of 400-ing', async () => {
    const { app, state } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Kitchen' }], null, [{ name: 'Upstairs', pids: ['1'] }]);
    const res = await request(app).post('/api/zones/active').send({ zones: ['Upstairs', 'Porch'] });
    expect(res.status).toBe(200);
    expect(state.activeZones).toEqual(['Upstairs']);
  });
});
