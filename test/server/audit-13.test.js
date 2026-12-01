// Audit #13 — play-path latency and correctness fixes at the route level, the
// strict device matcher, and HEOS event coalescing.

import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { buildTestApp } from '../helpers/build-test-app.js';
import { findMatchingDevice } from '../../server/wake.js';
import { wireHeosEvents } from '../../server/app.js';
import { State } from '../../server/state.js';

function seed(state, players, activeZoneNames, zones) {
  state.setPlayers(players);
  state.setZones(zones || players.map((p) => ({ name: p.name, pids: [p.pid] })));
  if (activeZoneNames) state.setActiveZones(activeZoneNames);
}

describe('/api/play adopts the zones the client sent', () => {
  it('plays on the body zones even if /api/zones/active has not landed yet', async () => {
    const { app, state, spotify, heos } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Deck' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-deck', name: 'Deck' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p', zones: ['Deck'] });
    expect(res.status).toBe(200);
    expect(state.activeZones).toEqual(['Deck']);
    expect(heos.applyGroup).toHaveBeenCalledWith(['2'], { force: true });
    expect(spotify.play).toHaveBeenCalledWith('d-deck', { contextUri: 'spotify:playlist:p' });
  });

  it('no longer 400s "No active zones" when the zone POST is still in flight', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }]); // nothing selected server-side yet
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:t', zones: ['Bar'] });
    expect(res.status).toBe(200);
  });

  it.each([
    [['Nope'], /unknown zone/],
    ['Bar', /array/],
    [[1], /array/],
  ])('400s on bad zones %j', async (zones, re) => {
    const { app, state } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:t', zones });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(re);
  });

  it('rejects a malformed body without queueing behind an in-flight regroup', async () => {
    let releaseGroup;
    const { app, state } = buildTestApp({
      heos: { applyGroup: vi.fn(() => new Promise((r) => { releaseGroup = r; })) },
    });
    seed(state, [{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Deck' }],
      null, [{ name: 'Both', pids: ['1', '2'] }]);
    const zoneReq = request(app).post('/api/zones/active').send({ zones: ['Both'] }).then((r) => r);
    await vi.waitFor(() => expect(releaseGroup).toBeDefined());
    const res = await request(app).post('/api/play').send({ uri: 'junk' });
    expect(res.status).toBe(400);
    releaseGroup();
    await zoneReq;
  });
});

describe('/api/play live path latency', () => {
  it('accepts a recently fetched device list instead of always refetching', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    await request(app).post('/api/play').send({ uri: 'spotify:track:t' });
    expect(spotify.getDevices).toHaveBeenCalledWith({ maxAgeMs: expect.any(Number) });
  });

  it('falls back to transfer → play once when the targeted play says no active device', async () => {
    const { app, state, spotify } = buildTestApp({
      spotify: {
        play: vi.fn()
          .mockRejectedValueOnce(new Error('Spotify API /me/player/play failed: 404 NO_ACTIVE_DEVICE'))
          .mockResolvedValue(undefined),
      },
    });
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:t' });
    expect(res.status).toBe(200);
    expect(spotify.transferPlayback).toHaveBeenCalledWith('d-bar', false);
    expect(spotify.play).toHaveBeenCalledTimes(2);
  });

  it('does not wait for the pre-play volume restore before starting playback', async () => {
    let volumeCalls = 0;
    const order = [];
    const { app, state, spotify } = buildTestApp({
      heos: {
        // A slow speaker: set_volume never resolves within the test.
        setVolume: vi.fn(() => { volumeCalls += 1; order.push('volume'); return new Promise(() => {}); }),
      },
      spotify: { play: vi.fn(async () => { order.push('play'); }) },
    });
    seed(state, [{ pid: '1', name: 'Bar' }], ['Bar']);
    state.setVolume('1', 20);
    spotify.getDevices.mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:track:t' });
    expect(res.status).toBe(200);
    expect(volumeCalls).toBeGreaterThan(0);
    expect(order).toContain('play');
  });

  it('re-resolves when a live-listed device has dropped off by play time', async () => {
    const { app, state, spotify } = buildTestApp({
      spotify: {
        play: vi.fn(async (id) => {
          if (id === 'd-bar') throw new Error('Spotify API /me/player/play failed: 404 Device not found');
        }),
        transferPlayback: vi.fn(async (id) => {
          if (id === 'd-bar') throw new Error('Spotify API /me/player failed: 404 Device not found');
        }),
        getDevices: vi.fn()
          .mockResolvedValueOnce([{ id: 'd-bar', name: 'Bar' }])
          .mockResolvedValueOnce([{ id: 'd-deck', name: 'Deck' }]),
      },
    });
    seed(state, [{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Deck' }],
      ['Both'], [{ name: 'Both', pids: ['1', '2'] }]);
    const res = await request(app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ via: 'spotify-connect-live', device_id: 'd-deck' });
  });

  it('sends the AVR ZMON as soon as the group is in place, before playback resolves', async () => {
    let releasePlay;
    const { app, state, spotify, avr } = buildTestApp({
      spotify: { play: vi.fn(() => new Promise((r) => { releasePlay = r; })) },
    });
    // 'Living Room' is configured as an AVR in server/zones.json.
    seed(state, [{ pid: '1', name: 'Living Room', ip: '192.168.1.42' }], ['Living Room']);
    spotify.getDevices.mockResolvedValue([{ id: 'd-lr', name: 'Living Room' }]);
    const p = request(app).post('/api/play').send({ uri: 'spotify:playlist:p' }).then((r) => r);
    await vi.waitFor(() => expect(releasePlay).toBeDefined());
    await vi.waitFor(() => expect(avr.sendCommand).toHaveBeenCalledWith('192.168.1.42', 'ZMON'));
    releasePlay();
    expect((await p).status).toBe(200);
    expect(avr.sendCommand).toHaveBeenCalledTimes(1);
  });
});

describe('zone selection prepares the next play', () => {
  it('prefetches the Spotify device list', async () => {
    const { app, state, spotify } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }]);
    await request(app).post('/api/zones/active').send({ zones: ['Bar'] });
    expect(spotify.getDevices).toHaveBeenCalled();
  });

  it('pre-groups leader-first using the speaker play would pick', async () => {
    const { app, state, heos, store } = buildTestApp({
      spotify: { peekDevices: vi.fn().mockReturnValue([{ id: 'd-deck', name: 'Deck' }]) },
    });
    seed(state, [{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Deck' }],
      null, [{ name: 'Both', pids: ['1', '2'] }]);
    store['spotify-devices.json'] = {};
    await request(app).post('/api/zones/active').send({ zones: ['Both'] });
    expect(heos.applyGroup).toHaveBeenCalledWith(['2', '1']);
  });

  it('falls back to the first speaker with a cached device id', async () => {
    const { app, state, heos, store } = buildTestApp();
    seed(state, [{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Deck' }],
      null, [{ name: 'Both', pids: ['1', '2'] }]);
    store['spotify-devices.json'] = { 2: 'd-deck' };
    await request(app).post('/api/zones/active').send({ zones: ['Both'] });
    expect(heos.applyGroup).toHaveBeenCalledWith(['2', '1']);
  });
});

describe('transport controls target the real group leader', () => {
  async function playWithLeaderDeck() {
    const ctx = buildTestApp();
    seed(ctx.state, [{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Deck' }],
      ['Both'], [{ name: 'Both', pids: ['1', '2'] }]);
    ctx.spotify.getDevices.mockResolvedValue([{ id: 'd-deck', name: 'Deck' }]);
    const res = await request(ctx.app).post('/api/play').send({ uri: 'spotify:playlist:p' });
    expect(res.status).toBe(200);
    return ctx;
  }

  it('/api/control sends to the leader play promoted, not activePids[0]', async () => {
    const { app, heos } = await playWithLeaderDeck();
    await request(app).post('/api/control').send({ action: 'pause' });
    expect(heos.setPlayState).toHaveBeenCalledWith('2', 'pause');
    await request(app).post('/api/control').send({ action: 'next' });
    expect(heos.playNext).toHaveBeenCalledWith('2');
  });

  it('/api/stop-all pauses the promoted leader', async () => {
    const { app, heos } = await playWithLeaderDeck();
    await request(app).post('/api/stop-all');
    expect(heos.setPlayState).toHaveBeenCalledWith('2', 'pause');
  });

  it('falls back to activePids[0] once the leader is no longer selected', async () => {
    const { app, heos, state } = await playWithLeaderDeck();
    state.setZones([{ name: 'Both', pids: ['1', '2'] }, { name: 'Bar', pids: ['1'] }]);
    await request(app).post('/api/zones/active').send({ zones: ['Bar'] });
    await request(app).post('/api/control').send({ action: 'pause' });
    expect(heos.setPlayState).toHaveBeenLastCalledWith('1', 'pause');
  });
});

describe('findMatchingDevice', () => {
  const players = [{ pid: '1', name: 'Kitchen' }, { pid: '2', name: 'Bar' }];

  it('prefers an exact match on any active pid over pid order', () => {
    const m = findMatchingDevice([{ id: 'd-bar', name: 'Bar' }], ['1', '2'], players);
    expect(m).toEqual({ device: { id: 'd-bar', name: 'Bar' }, leaderPid: '2' });
  });

  it('never substring-matches (Kitchen vs Kitchen Echo Dot, Bar vs Barbara’s iPhone)', () => {
    const devices = [{ id: 'e', name: 'Kitchen Echo Dot' }, { id: 'p', name: "Barbara's iPhone" }];
    expect(findMatchingDevice(devices, ['1', '2'], players)).toBeNull();
  });

  it('matches by cached device id when the name drifted', () => {
    const m = findMatchingDevice([{ id: 'd-k', name: 'Kitchen (renamed)' }], ['1', '2'], players, { 1: 'd-k' });
    expect(m.leaderPid).toBe('1');
  });

  it('ignores devices without an id and unnamed devices', () => {
    expect(findMatchingDevice([{ id: null, name: 'Bar' }, { id: 'x', name: '' }], ['2'], players)).toBeNull();
  });
});

describe('wireHeosEvents coalescing', () => {
  function fakeHeos() {
    const handlers = [];
    let release;
    return {
      handlers,
      release: () => release?.(),
      getPlayers: vi.fn(() => new Promise((r) => { release = () => r([{ pid: 1, name: 'A' }, { pid: 2, name: 'B' }]); })),
      getNowPlaying: vi.fn().mockResolvedValue({ song: 'S' }),
      getPlayState: vi.fn().mockResolvedValue('play'),
      on: (ev, fn) => { if (ev === 'event') handlers.push(fn); },
    };
  }
  const frame = (command, message = '') => ({ heos: { command, message } });

  it('collapses a players_changed burst into one fetch plus one trailing re-run', async () => {
    const heos = fakeHeos();
    const state = new State();
    wireHeosEvents({ heos, state, log: { warn: () => {}, info: () => {} } });
    const fire = () => heos.handlers[0](frame('event/players_changed'));
    const runs = [fire(), fire(), fire(), fire()];
    expect(heos.getPlayers).toHaveBeenCalledTimes(1);
    heos.release();
    await vi.waitFor(() => expect(heos.getPlayers).toHaveBeenCalledTimes(2));
    heos.release();
    await Promise.all(runs);
    expect(heos.getPlayers).toHaveBeenCalledTimes(2);
    expect(state.players.map((p) => p.pid)).toEqual(['1', '2']);
  });

  it('reports newly joined pids so the device cache can refresh early', async () => {
    const heos = fakeHeos();
    const state = new State();
    state.setPlayers([{ pid: '1', name: 'A' }]);
    const onPlayersAdded = vi.fn();
    wireHeosEvents({ heos, state, log: { warn: () => {}, info: () => {} }, onPlayersAdded });
    const p = heos.handlers[0](frame('event/players_changed'));
    heos.release();
    await p;
    expect(onPlayersAdded).toHaveBeenCalledWith(['2']);
  });

  it('coalesces now_playing_changed per pid', async () => {
    const heos = fakeHeos();
    const pending = []; // { pid, resolve }
    heos.getNowPlaying = vi.fn((pid) => new Promise((r) => { pending.push({ pid, resolve: () => r({ song: `S${pid}` }) }); }));
    const state = new State();
    wireHeosEvents({ heos, state, log: { warn: () => {} } });
    const fire = (pid) => heos.handlers[0](frame('event/player_now_playing_changed', `pid=${pid}`));
    const runs = [fire('1'), fire('1'), fire('1'), fire('2')];
    // One fetch in flight per pid, not one per event.
    expect(heos.getNowPlaying.mock.calls.map((c) => c[0])).toEqual(['1', '2']);
    for (const p of pending.splice(0)) p.resolve();
    // The pid-1 burst earns exactly one trailing re-run.
    await vi.waitFor(() => expect(heos.getNowPlaying).toHaveBeenCalledTimes(3));
    expect(heos.getNowPlaying.mock.calls[2][0]).toBe('1');
    for (const p of pending.splice(0)) p.resolve();
    await Promise.all(runs);
    expect(heos.getNowPlaying).toHaveBeenCalledTimes(3);
    expect(state.nowPlayingByPid['1'].song).toBe('S1');
    expect(state.nowPlayingByPid['2'].song).toBe('S2');
  });
});
