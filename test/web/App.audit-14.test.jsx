// Audit #14 — client cold-start + play-path fixes:
//   - first-load auto-select waits for the server's hydrate, retries quietly
//   - a client-side play timeout keeps the overlay and polls (no "failed")
//   - a tap on a different item during an in-flight play is queued, not lost
//   - a failed Next clears the optimistic queued title
//   - a failed zone toggle rolls back to the server-confirmed selection
//   - the Spotify banner doesn't flash before the first snapshot

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor, act, screen } from '@testing-library/react';
import { createApiMock, setupAppTest, captureComponent, renderApp } from './helpers/render-app.jsx';

vi.mock('../../web/src/api.js', () => createApiMock());
vi.mock('../../web/src/components/Backdrop.jsx', () => ({ default: () => null }));
vi.mock('../../web/src/components/QuickPicks.jsx', () => captureComponent('QuickPicks'));
vi.mock('../../web/src/components/NowPlaying.jsx', () => captureComponent('NowPlaying'));
vi.mock('../../web/src/components/ZoneGrid.jsx', () => captureComponent('ZoneGrid'));

import App from '../../web/src/App.jsx';
import { api } from '../../web/src/api.js';

const BASE = {
  players: [{ pid: '1', name: 'Bar' }, { pid: '2', name: 'Deck' }],
  zones: [{ name: 'Bar', pids: ['1'] }, { name: 'Deck', pids: ['2'] }],
  activeZones: ['Bar'],
  activePids: ['1'],
  volumes: { 1: 50, 2: 50 },
  recents: [{ uri: 'spotify:track:r', label: 'R', sublabel: '', art: '', badge: 'Track', ts: 1 }],
  hydrated: true,
};

function resetApi() {
  for (const k of Object.keys(api)) api[k].mockReset?.();
  api.setActive.mockResolvedValue({ ok: true });
  api.play.mockResolvedValue({ ok: true });
  api.control.mockResolvedValue({ ok: true });
  api.playbackPosition.mockResolvedValue({ playback: null });
  api.spotifyDisconnect.mockResolvedValue({ ok: true });
}

describe('first-load auto-select', () => {
  beforeEach(resetApi);

  it('waits for the server hydrate before picking zones', async () => {
    const ctx = setupAppTest({
      snapshot: {
        ...BASE,
        activeZones: [],
        activePids: [],
        hydrated: false,
        // Only Bar has answered so far; Deck (same song) hasn't hydrated.
        nowPlayingByPid: { 1: { song: 'S' } },
      },
    });
    renderApp(App);
    await waitFor(() => expect(ctx.getCapturedProps('ZoneGrid')?.wsReady).toBe(true));
    expect(api.setActive).not.toHaveBeenCalled();

    act(() => {
      ctx.triggerWsMessage({ type: 'change', change: { type: 'nowPlayingByPid', pid: '2', nowPlaying: { song: 'S' } } });
      ctx.triggerWsMessage({ type: 'change', change: { type: 'hydrated', hydrated: true } });
    });
    await waitFor(() => expect(api.setActive).toHaveBeenCalledWith(['Bar', 'Deck']));
  });

  it('retries quietly when the auto-select POST fails (e.g. 503 during a reconnect)', async () => {
    api.setActive.mockRejectedValueOnce(new Error('starting up'));
    setupAppTest({
      snapshot: { ...BASE, activeZones: [], activePids: [], nowPlayingByPid: { 1: { song: 'S' } } },
    });
    renderApp(App);
    await waitFor(() => expect(api.setActive).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Couldn't update zones")).toBeNull();
    await waitFor(() => expect(api.setActive).toHaveBeenCalledTimes(2), { timeout: 4500 });
    expect(api.setActive).toHaveBeenLastCalledWith(['Bar']);
  });
});

describe('play path', () => {
  let ctx;
  beforeEach(() => {
    resetApi();
    ctx = setupAppTest({ snapshot: BASE });
  });

  it('a client-side timeout keeps the overlay and re-polls instead of failing', async () => {
    api.play.mockRejectedValueOnce(new Error('Request timed out'));
    renderApp(App);
    await waitFor(() => expect(ctx.getCapturedProps('QuickPicks')).toBeDefined());
    const pollsBefore = api.playbackPosition.mock.calls.length;
    await act(async () => {
      ctx.getCapturedProps('QuickPicks').onPlay({ uri: 'spotify:track:r', label: 'Picked' });
    });
    await waitFor(() => expect(screen.getByText(/Still starting/)).toBeTruthy());
    expect(ctx.getCapturedProps('NowPlaying').nowPlaying.song).toBe('Picked');
    await waitFor(() => expect(api.playbackPosition.mock.calls.length).toBeGreaterThan(pollsBefore));
  });

  it('queues a tap on a different item and sends it after the first settles', async () => {
    let resolveFirst;
    api.play.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    renderApp(App);
    await waitFor(() => expect(ctx.getCapturedProps('QuickPicks')).toBeDefined());
    act(() => { ctx.getCapturedProps('QuickPicks').onPlay({ uri: 'spotify:track:a', label: 'A' }); });
    act(() => { ctx.getCapturedProps('QuickPicks').onPlay({ uri: 'spotify:track:b', label: 'B' }); });
    act(() => { ctx.getCapturedProps('QuickPicks').onPlay({ uri: 'spotify:track:c', label: 'C' }); });
    expect(api.play).toHaveBeenCalledTimes(1);
    await act(async () => { resolveFirst({ ok: true }); });
    await waitFor(() => expect(api.play).toHaveBeenCalledTimes(2));
    // Latest wins: B was superseded by C.
    expect(api.play).toHaveBeenLastCalledWith({ uri: 'spotify:track:c', label: 'C', zones: ['Bar'] });
  });

  it('a play that resolves after "Stop all" does not toast "Playing" or run the queued tap', async () => {
    let resolveFirst;
    api.play.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    api.stopAll.mockResolvedValue({ ok: true });
    renderApp(App);
    await waitFor(() => expect(ctx.getCapturedProps('QuickPicks')).toBeDefined());
    act(() => { ctx.getCapturedProps('QuickPicks').onPlay({ uri: 'spotify:track:a', label: 'A' }); });
    act(() => { ctx.getCapturedProps('QuickPicks').onPlay({ uri: 'spotify:track:b', label: 'B' }); });
    await act(async () => { screen.getByLabelText('Stop all zones').click(); });
    await waitFor(() => expect(screen.getByText('Stopped')).toBeTruthy());
    await act(async () => { resolveFirst({ ok: true }); });
    expect(screen.queryByText('Playing')).toBeNull();
    expect(api.play).toHaveBeenCalledTimes(1);
  });
});

describe('controls', () => {
  beforeEach(resetApi);

  it('a failed Next clears the optimistic queued title', async () => {
    api.playbackPosition.mockResolvedValue({
      playback: { is_playing: true, song: 'Old', artist: 'X', progress_ms: 1000, duration_ms: 200_000, track_id: 't1' },
      queue: [{ song: 'Queued', artist: 'Y', image_url: '', uri: 'spotify:track:q' }],
    });
    let rejectSkip;
    api.control.mockImplementationOnce(() => new Promise((_, rej) => { rejectSkip = rej; }));
    const ctx = setupAppTest({ snapshot: BASE });
    renderApp(App);
    await waitFor(() => expect(ctx.getCapturedProps('NowPlaying')?.nowPlaying?.song).toBe('Old'));
    let pending;
    act(() => { pending = ctx.getCapturedProps('NowPlaying').onControl('next'); });
    expect(ctx.getCapturedProps('NowPlaying').nowPlaying.song).toBe('Queued'); // optimistic
    let ok;
    await act(async () => { rejectSkip(new Error('Skipping too fast')); ok = await pending; });
    expect(ok).toBe(false);
    expect(ctx.getCapturedProps('NowPlaying').nowPlaying.song).toBe('Old');
  });
});

describe('zone rollback uses the server-confirmed selection', () => {
  beforeEach(resetApi);

  it('two failed toggles roll back to what the server confirmed, not the first optimistic tap', async () => {
    const ctx = setupAppTest({ snapshot: { ...BASE, activeZones: [], activePids: [] } });
    const rejects = [];
    api.setActive.mockImplementation(() => new Promise((_, rej) => rejects.push(rej)));
    renderApp(App);
    await waitFor(() => expect(ctx.getCapturedProps('ZoneGrid')?.wsReady).toBe(true));
    act(() => { ctx.getCapturedProps('ZoneGrid').onToggle('Bar'); });
    act(() => { ctx.getCapturedProps('ZoneGrid').onToggle('Deck'); });
    expect(ctx.getCapturedProps('ZoneGrid').activeZones).toEqual(['Bar', 'Deck']);
    await act(async () => { rejects[0](new Error('nope')); });
    await act(async () => { rejects[1](new Error('nope')); });
    expect(ctx.getCapturedProps('ZoneGrid').activeZones).toEqual([]);
  });
});

describe('Spotify banner', () => {
  beforeEach(resetApi);

  it('does not render before the first snapshot arrives', () => {
    setupAppTest({ snapshot: { ...BASE, spotifyConnected: false } });
    renderApp(App);
    // Synchronously after mount the snapshot (queued microtask) hasn't landed.
    expect(screen.queryByText(/Spotify isn't connected/)).toBeNull();
  });

  it('renders once a snapshot says Spotify is disconnected', async () => {
    setupAppTest({ snapshot: { ...BASE, spotifyConnected: false } });
    renderApp(App);
    await waitFor(() => expect(screen.getByText(/Spotify isn't connected/)).toBeTruthy());
  });
});

describe('seek override', () => {
  beforeEach(resetApi);

  it('clears after 6s even while playing polls keep arriving', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // Spotify keeps reporting a position far short of the seek target
      // (e.g. the track advanced), polled well inside every 6s window.
      api.playbackPosition.mockResolvedValue({
        playback: { is_playing: true, song: 'Old', progress_ms: 1000, duration_ms: 200_000, track_id: 't1' },
        queue: [],
      });
      const ctx = setupAppTest({ snapshot: BASE });
      renderApp(App);
      await waitFor(() => expect(ctx.getCapturedProps('NowPlaying')?.playback?.song).toBe('Old'));
      await act(async () => { ctx.getCapturedProps('NowPlaying').onSeek(190_000); });
      expect(ctx.getCapturedProps('NowPlaying').seekOverride).toBe(190_000);
      for (let i = 0; i < 4; i++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      }
      expect(api.playbackPosition.mock.calls.length).toBeGreaterThan(2);
      expect(ctx.getCapturedProps('NowPlaying').seekOverride).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
