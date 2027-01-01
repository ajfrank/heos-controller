// Audit #14 — HeosClient cold-start hardening: the application heartbeat that
// finds a dead socket before the user's first tap does, and the EID7 retry
// falling through to the busy ladder.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MockSocket } from '../helpers/mock-socket.js';
import { connectedClient as openClient, flush } from '../helpers/heos-test-client.js';
import { FRAME } from '../fixtures/heos-frames.js';

vi.mock('node:net', () => {
  const sockets = [];
  return {
    default: {
      Socket: class extends MockSocket {
        constructor() { super(); sockets.push(this); }
      },
    },
    __sockets: sockets,
  };
});

let HeosClient;
let netModule;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'] });
  ({ HeosClient } = await import('../../server/heos.js'));
  netModule = await import('node:net');
  netModule.__sockets.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

const connectedClient = () => openClient(HeosClient, netModule);
const heartbeats = (sock) => sock.written.filter((w) => w.includes('system/heart_beat'));
const HEARTBEAT_OK = '{"heos":{"command":"system/heart_beat","result":"success","message":""}}\r\n';

async function heartbeatClient() {
  const client = new HeosClient();
  client.heartbeatMs = 30_000;
  const p = client._open();
  await flush();
  await p;
  return { client, sock: netModule.__sockets[0] };
}

describe('HEOS heartbeat', () => {
  it('is off by default (no unsolicited writes)', async () => {
    const { sock } = await connectedClient();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(heartbeats(sock)).toHaveLength(0);
  });

  it('sends system/heart_beat on the interval while connected', async () => {
    const { sock } = await heartbeatClient();
    sock.onWrite((line) => (line.includes('heart_beat') ? HEARTBEAT_OK : null));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(heartbeats(sock)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(heartbeats(sock)).toHaveLength(2);
    expect(sock.destroyed).toBe(false);
  });

  it('skips the beat while a real command is in flight', async () => {
    const { client, sock } = await heartbeatClient();
    await vi.advanceTimersByTimeAsync(25_000);
    // Still unanswered when the beat comes due at 30s (timeout would be 33s).
    const pending = client.send('player/get_players').catch(() => {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(heartbeats(sock)).toHaveLength(0);
    sock.feed('{"heos":{"command":"player/get_players","result":"success","message":""},"payload":[]}\r\n');
    await pending;
  });

  it('a heartbeat with no answer resets the socket immediately', async () => {
    const { client, sock } = await heartbeatClient();
    const disconnected = vi.fn();
    client.on('disconnected', disconnected);
    await vi.advanceTimersByTimeAsync(30_000); // beat sent, no reply
    expect(heartbeats(sock)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_000); // heartbeat timeout
    await vi.advanceTimersByTimeAsync(10);
    expect(sock.destroyed).toBe(true);
    expect(disconnected).toHaveBeenCalled();
    expect(client.socket).toBeNull();
  });

  it('stops beating once the socket closes', async () => {
    const { client, sock } = await heartbeatClient();
    client._everConnected = false; // keep the reconnect loop out of this test
    sock.destroy();
    await flush();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(heartbeats(sock)).toHaveLength(0);
    expect(client._heartbeatTimer).toBeNull();
  });
});

describe('EID7 retry falls through to the busy ladder', () => {
  it('recovers when the post-EID7 retry comes back EID13', async () => {
    const { client, sock } = await connectedClient();
    let setGroups = 0;
    sock.onWrite((line) => {
      if (line.includes('group/set_group')) {
        setGroups += 1;
        if (setGroups === 1) return FRAME.setGroup_eid7;
        if (setGroups === 2) return FRAME.setGroup_eid13;
        return FRAME.setGroup_success;
      }
      if (line.includes('get_groups')) return FRAME.getGroups_empty;
      if (line.includes('get_play_state')) {
        return '{"heos":{"command":"player/get_play_state","result":"success","message":"pid=1111&state=stop"}}\r\n';
      }
      return null;
    });
    const p = client.applyGroup(['1111', '2222'], { force: true });
    const settled = p.then(() => 'ok', (e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await settled).toBe('ok');
    expect(setGroups).toBe(3);
  });
});
