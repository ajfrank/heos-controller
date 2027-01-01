// initHeosState hydrates per-player state from a fresh HEOS connection.
// M5: per-player calls should fan out in parallel.

import { describe, it, expect, vi } from 'vitest';
import { initHeosState, refreshDeviceCache, _resetDeviceCacheAbsence } from '../../server/app.js';
import { State } from '../../server/state.js';

function fakeHeos({ getVolumeDelay = 0, getNowPlayingDelay = 0 } = {}) {
  const calls = { getVolume: [], getNowPlaying: [] };
  return {
    calls,
    getPlayers: vi.fn().mockResolvedValue([
      { pid: '1', name: 'A' }, { pid: '2', name: 'B' }, { pid: '3', name: 'C' },
    ]),
    getVolume: vi.fn(async (pid) => {
      calls.getVolume.push({ pid, t: Date.now() });
      await new Promise((r) => setTimeout(r, getVolumeDelay));
      return 50;
    }),
    getNowPlaying: vi.fn(async (pid) => {
      calls.getNowPlaying.push({ pid, t: Date.now() });
      await new Promise((r) => setTimeout(r, getNowPlayingDelay));
      return { song: 'X' };
    }),
    getPlayState: vi.fn().mockResolvedValue('play'),
    on: vi.fn(),
    off: vi.fn(),
  };
}

describe('initHeosState', () => {
  it('seeds players, volumes, and per-pid nowPlaying from HEOS', async () => {
    const heos = fakeHeos();
    const state = new State();
    const { hydration } = await initHeosState({ heos, state, log: { warn: () => {} } });
    expect(state.players.map((p) => p.pid)).toEqual(['1', '2', '3']);
    await hydration;
    expect(state.volumes).toMatchObject({ 1: 50, 2: 50, 3: 50 });
    // F5: every hydrated player gets its own nowPlaying entry — no longer a
    // last-write-wins single field.
    expect(Object.keys(state.nowPlayingByPid).sort()).toEqual(['1', '2', '3']);
    expect(state.nowPlayingByPid['3']).toMatchObject({ song: 'X' });
  });

  // M5: serial hydration was the slowest part of bootstrap; per-player work
  // should run in parallel. With a 50ms artificial delay per getVolume call,
  // serial hydration would take >150ms; parallel < ~80ms.
  it('hydrates players in parallel (faster than serial sum)', async () => {
    const heos = fakeHeos({ getVolumeDelay: 40 });
    const state = new State();
    const start = Date.now();
    await (await initHeosState({ heos, state, log: { warn: () => {} } })).hydration;
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(120);
    expect(heos.getVolume).toHaveBeenCalledTimes(3);
  });

  it('logs and continues when one player fails to hydrate', async () => {
    const heos = fakeHeos();
    heos.getVolume.mockImplementationOnce(() => Promise.reject(new Error('boom')));
    const warn = vi.fn();
    const state = new State();
    await (await initHeosState({ heos, state, log: { warn } })).hydration;
    expect(warn).toHaveBeenCalled();
    // The other two players still hydrated.
    expect(Object.keys(state.volumes).length).toBeGreaterThanOrEqual(2);
  });

  // Grace-window cache: a transient HEOS dropout should NOT immediately drop
  // the player from state.players. Covers the Jun 26 17:32:02 Pi incident
  // where Deck briefly fell off player/get_players and Porch silently shrank
  // to a 1-speaker zone mid-song.
  it('keeps a vanished player in state.players for the grace window after a players_changed dropout', async () => {
    // Capture the event handler so we can fire players_changed manually.
    let eventHandler;
    const heos = fakeHeos();
    heos.on = vi.fn((evt, h) => { if (evt === 'event') eventHandler = h; });
    heos.removeAllListeners = vi.fn();
    const state = new State();
    await initHeosState({ heos, state, log: { warn: () => {} }, playerCacheGraceMs: 30_000 });
    expect(state.players.map((p) => p.pid).sort()).toEqual(['1', '2', '3']);

    // Simulate HEOS reporting only 2 of the 3 players (B vanished).
    heos.getPlayers.mockResolvedValueOnce([{ pid: '1', name: 'A' }, { pid: '3', name: 'C' }]);
    await eventHandler({ heos: { command: 'event/players_changed', message: '' } });

    // Within grace, B should STILL be in state.players (held by the cache).
    expect(state.players.map((p) => p.pid).sort()).toEqual(['1', '2', '3']);
  });

  // The other half of the grace-window contract: once the window expires, the
  // onExpire callback wired in initHeosState must (a) drop the player from
  // state.players AND (b) re-run resolveZones so any zone referring to that
  // player loses the pid. Without this, a long outage leaves a phantom
  // speaker in state forever and the UI keeps showing it as present.
  // Real timers + a tiny grace window — fake timers fight with the hydration
  // Promise.all's internal setTimeout awaits in fakeHeos.
  it('on grace expiry: drops the player from state.players and re-resolves zones', async () => {
    let eventHandler;
    const heos = fakeHeos();
    heos.on = vi.fn((evt, h) => { if (evt === 'event') eventHandler = h; });
    heos.removeAllListeners = vi.fn();
    const state = new State();
    await initHeosState({ heos, state, log: { warn: () => {} }, playerCacheGraceMs: 50 });

    // B vanishes via players_changed.
    heos.getPlayers.mockResolvedValueOnce([{ pid: '1', name: 'A' }, { pid: '3', name: 'C' }]);
    await eventHandler({ heos: { command: 'event/players_changed', message: '' } });
    // Still in grace.
    expect(state.players.map((p) => p.pid).sort()).toEqual(['1', '2', '3']);

    // Wait past grace; onExpire fires, state.setPlayers re-runs without B.
    await new Promise((r) => setTimeout(r, 100));
    expect(state.players.map((p) => p.pid).sort()).toEqual(['1', '3']);
  });
});

describe('refreshDeviceCache', () => {
  function inMemPersist(initial = {}) {
    const store = { ...initial };
    return {
      store,
      read: (name, fallback) => (name in store ? store[name] : fallback),
      write: (name, value) => { store[name] = value; },
    };
  }

  it('seeds pid → device_id from currently-visible Spotify devices', async () => {
    const state = new State();
    state.setPlayers([{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Living Room' }]);
    const persist = inMemPersist();
    const spotify = {
      getDevices: vi.fn().mockResolvedValue([
        { id: 'd-bar', name: 'Bar' },
        { id: 'd-lr', name: 'Living Room' },
        { id: 'd-other', name: 'Echo Dot' },
      ]),
    };
    await refreshDeviceCache({ spotify, state, persist });
    expect(persist.store['spotify-devices.json']).toEqual({ '1': 'd-bar', '2': 'd-lr' });
  });

  it('is silent when Spotify is unreachable (no throw, no write)', async () => {
    const state = new State();
    state.setPlayers([{ pid: '1', name: 'Bar' }]);
    const persist = inMemPersist();
    const spotify = { getDevices: vi.fn().mockRejectedValue(new Error('network down')) };
    await expect(refreshDeviceCache({ spotify, state, persist })).resolves.toBeUndefined();
    expect(persist.store).toEqual({});
  });

  it("does not rewrite the cache file when nothing changed (avoids I/O thrash)", async () => {
    const state = new State();
    state.setPlayers([{ pid: '1', name: 'Bar' }]);
    const persist = inMemPersist({ 'spotify-devices.json': { '1': 'd-bar' } });
    const writeSpy = vi.spyOn(persist, 'write');
    const spotify = { getDevices: vi.fn().mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]) };
    await refreshDeviceCache({ spotify, state, persist });
    expect(writeSpy).not.toHaveBeenCalled();
  });

  // Absence from state.players is a weak signal: a speaker that naps past
  // player-cache.js's 30s grace window drops out of the list, and pruning on
  // the next 60s poll would delete the cached device id for exactly the
  // speaker that most needs a wake path on the following cold start.
  it('retains a cached id for a pid that has only just gone missing', async () => {
    _resetDeviceCacheAbsence();
    const state = new State();
    state.setPlayers([{ pid: '1', name: 'Bar' }]); // pid 2 has dropped off
    const persist = inMemPersist({ 'spotify-devices.json': { '1': 'd-bar', '2': 'd-porch' } });
    const spotify = { getDevices: vi.fn().mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]) };
    await refreshDeviceCache({ spotify, state, persist });
    expect(persist.store['spotify-devices.json']).toEqual({ '1': 'd-bar', '2': 'd-porch' });
  });

  it('prunes a cached id once the pid has been absent past the grace period', async () => {
    _resetDeviceCacheAbsence();
    const state = new State();
    state.setPlayers([{ pid: '1', name: 'Bar' }]);
    const persist = inMemPersist({ 'spotify-devices.json': { '1': 'd-bar', '2': 'd-porch' } });
    const spotify = { getDevices: vi.fn().mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]) };

    // First poll starts the clock but keeps the entry.
    await refreshDeviceCache({ spotify, state, persist });
    expect(persist.store['spotify-devices.json']).toHaveProperty('2');

    // Jump past the 30-minute retention window; the next poll collects it.
    vi.setSystemTime(new Date(Date.now() + 31 * 60 * 1000));
    await refreshDeviceCache({ spotify, state, persist });
    expect(persist.store['spotify-devices.json']).toEqual({ '1': 'd-bar' });
    vi.useRealTimers();
  });

  it('resets the absence clock when a pid reappears', async () => {
    _resetDeviceCacheAbsence();
    const state = new State();
    const persist = inMemPersist({ 'spotify-devices.json': { '1': 'd-bar', '2': 'd-porch' } });
    const spotify = { getDevices: vi.fn().mockResolvedValue([{ id: 'd-bar', name: 'Bar' }]) };

    state.setPlayers([{ pid: '1', name: 'Bar' }]); // 2 missing — clock starts
    await refreshDeviceCache({ spotify, state, persist });

    state.setPlayers([{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Porch' }]); // back
    await refreshDeviceCache({ spotify, state, persist });

    // Missing again, but the clock restarted — well short of the window.
    state.setPlayers([{ pid: '1', name: 'Bar' }]);
    vi.setSystemTime(new Date(Date.now() + 31 * 60 * 1000));
    await refreshDeviceCache({ spotify, state, persist });
    expect(persist.store['spotify-devices.json']).toHaveProperty('2', 'd-porch');
    vi.useRealTimers();
  });
});
