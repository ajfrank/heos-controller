// Audit #13 — HeosClient latency work: skipping a redundant forced set_group,
// the fast reconnect ladder, and the remembered-host boot path.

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

vi.mock('node:dgram', async () => {
  const { EventEmitter } = await import('node:events');
  const sockets = [];
  class FakeUdp extends EventEmitter {
    bind(_p, cb) { setImmediate(cb); }
    send(_m, _o, _l, _port, _addr, cb) { cb?.(null); }
    close() { this.closed = true; }
  }
  return {
    default: { createSocket: () => { const s = new FakeUdp(); sockets.push(s); return s; } },
    __sockets: sockets,
  };
});

let HeosClient;
let dgramModule;
let getHeos;
let _resetHeosSingleton;
let netModule;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'] });
  ({ HeosClient, getHeos, _resetHeosSingleton } = await import('../../server/heos.js'));
  netModule = await import('node:net');
  netModule.__sockets.length = 0;
  dgramModule = await import('node:dgram');
  dgramModule.__sockets.length = 0;
  _resetHeosSingleton();
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.HEOS_HOST;
});

const connectedClient = () => openClient(HeosClient, netModule);
const setGroupWrites = (sock) => sock.written.filter((w) => w.includes('group/set_group'));
const GROUPS_CHANGED = '{"heos":{"command":"event/groups_changed","message":""}}\r\n';

describe('forced applyGroup skips a set_group we just applied', () => {
  it('skips the forced re-group right after a toggle applied the same ordered group', async () => {
    const { client, sock } = await connectedClient();
    let call = 0;
    sock.onWrite(() => (call++ === 0 ? FRAME.getGroups_empty : FRAME.setGroup_success));
    await client.applyGroup(['1111', '2222']); // zone toggle (diff path) → set_group
    expect(setGroupWrites(sock)).toHaveLength(1);

    sock.onWrite(() => FRAME.setGroup_success);
    await client.applyGroup(['1111', '2222'], { force: true }); // play
    expect(setGroupWrites(sock)).toHaveLength(1);
  });

  it('still forces when the leader order differs', async () => {
    const { client, sock } = await connectedClient();
    sock.onWrite(() => FRAME.setGroup_success);
    await client.applyGroup(['1111', '2222'], { force: true });
    await client.applyGroup(['2222', '1111'], { force: true });
    expect(setGroupWrites(sock)).toHaveLength(2);
  });

  it('stops trusting the record after 60s', async () => {
    const { client, sock } = await connectedClient();
    sock.onWrite(() => FRAME.setGroup_success);
    await client.applyGroup(['1111', '2222'], { force: true });
    await vi.advanceTimersByTimeAsync(61_000);
    await client.applyGroup(['1111', '2222'], { force: true });
    expect(setGroupWrites(sock)).toHaveLength(2);
  });

  it('ignores the groups_changed echo of our own set_group', async () => {
    const { client, sock } = await connectedClient();
    sock.onWrite(() => [FRAME.setGroup_success, GROUPS_CHANGED]);
    await client.applyGroup(['1111', '2222'], { force: true });
    sock.feed(GROUPS_CHANGED); // a second echo, still inside the window
    await client.applyGroup(['1111', '2222'], { force: true });
    expect(setGroupWrites(sock)).toHaveLength(1);
  });

  it('an external groups_changed (outside the echo window) forces the next apply', async () => {
    const { client, sock } = await connectedClient();
    sock.onWrite(() => FRAME.setGroup_success);
    await client.applyGroup(['1111', '2222'], { force: true });
    await vi.advanceTimersByTimeAsync(4000);
    sock.feed(GROUPS_CHANGED); // someone regrouped from the HEOS app
    await client.applyGroup(['1111', '2222'], { force: true });
    expect(setGroupWrites(sock)).toHaveLength(2);
  });

  it('an external players_changed also forces the next apply', async () => {
    const { client, sock } = await connectedClient();
    sock.onWrite(() => FRAME.setGroup_success);
    await client.applyGroup(['1111', '2222'], { force: true });
    await vi.advanceTimersByTimeAsync(4000);
    sock.feed(FRAME.event_playersChanged);
    await client.applyGroup(['1111', '2222'], { force: true });
    expect(setGroupWrites(sock)).toHaveLength(2);
  });

  it('a disconnect clears the record', async () => {
    const { client, sock } = await connectedClient();
    sock.onWrite(() => FRAME.setGroup_success);
    await client.applyGroup(['1111', '2222'], { force: true });
    expect(client._lastApplied).not.toBeNull();
    sock.destroy();
    await flush();
    expect(client._lastApplied).toBeNull();
  });

  it('a failed set_group does not record anything', async () => {
    const { client, sock } = await connectedClient();
    sock.onWrite(() => '{"heos":{"command":"group/set_group","result":"fail","message":"eid=2&text=bad"}}\r\n');
    await expect(client.applyGroup(['1111', '2222'], { force: true })).rejects.toThrow();
    expect(client._lastApplied).toBeNull();
  });
});

describe('reconnect backoff', () => {
  it('first reconnect attempt fires after 500ms, not 5s', async () => {
    const { client, sock } = await connectedClient();
    client.host = '10.0.0.1';
    sock.destroy();
    await flush();
    expect(netModule.__sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(netModule.__sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(netModule.__sockets).toHaveLength(2);
  });
});

describe('getHeos remembered host', () => {
  function memPersist(initial = {}) {
    const store = { ...initial };
    return {
      store,
      read: (name, fallback) => (name in store ? store[name] : fallback),
      write: vi.fn((name, value) => { store[name] = value; }),
    };
  }
  const quietLog = { log: () => {}, warn: () => {} };
  // Answer register_for_change_events on every socket the client opens.
  const deadHosts = new Set();
  function autoRegister() {
    deadHosts.clear();
    const orig = MockSocket.prototype.connect;
    return vi.spyOn(MockSocket.prototype, 'connect').mockImplementation(function (port, host, cb) {
      this.connectedHost = host;
      this.timeoutAtConnect = this.timeoutMs;
      if (deadHosts.has(host)) {
        setImmediate(() => this.emit('error', Object.assign(new Error('EHOSTUNREACH'), { code: 'EHOSTUNREACH' })));
        return undefined;
      }
      this.onWrite(() => FRAME.registerEvents);
      return orig.call(this, port, host, cb);
    });
  }

  it('connects to the last known host without running SSDP', async () => {
    const spy = autoRegister();
    const persist = memPersist({ 'heos-host.json': { host: '10.0.0.42' } });
    const p = getHeos({ persist, log: quietLog });
    await flush();
    const client = await p;
    expect(client.host).toBe('10.0.0.42');
    expect(netModule.__sockets[0].connectedHost).toBe('10.0.0.42');
    // Short connect timeout on the fast path.
    expect(netModule.__sockets[0].timeoutAtConnect).toBe(1500);
    spy.mockRestore();
  });

  it('falls back to SSDP when the remembered host is gone, and remembers the new one', async () => {
    const spy = autoRegister();
    deadHosts.add('10.0.0.42');
    const persist = memPersist({ 'heos-host.json': { host: '10.0.0.42' } });
    const p = getHeos({ persist, log: quietLog });
    await flush();
    await flush();
    const udp = dgramModule.__sockets[0];
    expect(udp).toBeDefined();
    udp.emit('message', Buffer.from('ST: urn:schemas-denon-com:device:ACT-Denon:1\r\n'), { address: '10.0.0.99' });
    await flush();
    const client = await p;
    expect(client.host).toBe('10.0.0.99');
    expect(persist.store['heos-host.json']).toEqual({ host: '10.0.0.99' });
    spy.mockRestore();
  });

  it('HEOS_HOST wins over the remembered host and is not persisted', async () => {
    const spy = autoRegister();
    process.env.HEOS_HOST = '10.0.0.7';
    const persist = memPersist({ 'heos-host.json': { host: '10.0.0.42' } });
    const p = getHeos({ persist, log: quietLog });
    await flush();
    const client = await p;
    expect(client.host).toBe('10.0.0.7');
    expect(persist.write).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
