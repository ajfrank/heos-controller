// SSDP discovery. The UDP socket is stubbed via a fake node:dgram; no real
// multicast. Discovery is a cold-start path — a dropped M-SEARCH used to mean
// the whole bootstrap backed off for 5s+, so the probe/retry behaviour is
// worth pinning down.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

class FakeUdpSocket extends EventEmitter {
  constructor() {
    super();
    this.sends = [];
    this.closed = false;
    this.sendErr = null;
  }
  bind(_port, cb) { setImmediate(cb); }
  send(_msg, _off, _len, port, addr, cb) {
    if (this.closed) throw new Error('send after close');
    this.sends.push({ port, addr, at: Date.now() });
    cb?.(this.sendErr);
  }
  close() { this.closed = true; }
}

vi.mock('node:dgram', () => {
  const sockets = [];
  return {
    default: {
      createSocket: () => {
        const s = new FakeUdpSocket();
        sockets.push(s);
        return s;
      },
    },
    __sockets: sockets,
  };
});

let discover;
let dgramModule;

beforeEach(async () => {
  vi.useFakeTimers();
  ({ discover } = await import('../../server/heos.js'));
  dgramModule = await import('node:dgram');
  dgramModule.__sockets.length = 0;
});

afterEach(() => { vi.useRealTimers(); });

// Pump microtasks so the bind callback (setImmediate) runs.
const flush = () => vi.advanceTimersByTimeAsync(0);

const SSDP_HIT =
  'HTTP/1.1 200 OK\r\nST: urn:schemas-denon-com:device:ACT-Denon:1\r\n\r\n';

describe('SSDP discover', () => {
  it('resolves with the responder IP on the first probe', async () => {
    const p = discover();
    await flush();
    const sock = dgramModule.__sockets[0];
    expect(sock.sends).toHaveLength(1);

    sock.emit('message', Buffer.from(SSDP_HIT), { address: '192.168.1.42' });
    await expect(p).resolves.toBe('192.168.1.42');
    expect(sock.closed).toBe(true);
  });

  // Multicast is lossy, and on a cold boot a speaker may not have finished
  // joining the network when the first datagram goes out. Re-probing inside
  // the same window turns most of those races into a first-try success.
  it('re-probes inside the timeout window when nobody answers', async () => {
    const p = discover();
    await flush();
    const sock = dgramModule.__sockets[0];
    expect(sock.sends).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(600);
    expect(sock.sends).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(700);
    expect(sock.sends).toHaveLength(3);

    // A late responder still wins, before the 3s timeout.
    sock.emit('message', Buffer.from(SSDP_HIT), { address: '10.0.0.7' });
    await expect(p).resolves.toBe('10.0.0.7');
  });

  it('stops probing once a speaker answers', async () => {
    const p = discover();
    await flush();
    const sock = dgramModule.__sockets[0];

    sock.emit('message', Buffer.from(SSDP_HIT), { address: '10.0.0.7' });
    await p;
    const sendsAtResolve = sock.sends.length;

    // Pending probe timers must be cancelled — firing send() on the closed
    // socket would throw out of a timer callback, which the bootstrap's
    // uncaughtException handler turns into a process exit.
    await vi.advanceTimersByTimeAsync(2000);
    expect(sock.sends).toHaveLength(sendsAtResolve);
  });

  it('rejects after the timeout when nothing responds', async () => {
    const p = discover();
    await flush();
    const assertion = expect(p).rejects.toThrow(/No HEOS speaker responded/);
    await vi.advanceTimersByTimeAsync(3100);
    await assertion;
    expect(dgramModule.__sockets[0].closed).toBe(true);
  });

  it('rejects immediately when the very first probe cannot be sent', async () => {
    const p = discover();
    // Fail the send before bind's callback fires.
    dgramModule.__sockets[0].sendErr = new Error('EPERM');
    const assertion = expect(p).rejects.toThrow('EPERM');
    await flush();
    await assertion;
  });
});
