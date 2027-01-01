// HEOS CLI client.
// Protocol: TCP port 1255, line-delimited (\r\n).
// Commands: heos://group/command?key=val&key=val
// Responses: JSON {heos:{command, result, message}, payload?}
// Unsolicited events arrive on the same connection when registered.

import net from 'node:net';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { readJson, writeJson } from './persist.js';

const HEOS_PORT = 1255;
const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const SSDP_TARGET = 'urn:schemas-denon-com:device:ACT-Denon:1';
const SSDP_TIMEOUT_MS = 3000;
// Multicast is unreliable by design — a single M-SEARCH datagram that gets
// dropped (or that lands before a speaker has finished joining the network
// after a power blip) means discovery fails and the whole bootstrap backs off
// for 5s+. Re-probing inside the same window costs three tiny UDP packets and
// turns most cold-boot races into a first-try success.
const SSDP_PROBE_DELAYS_MS = [0, 500, 1200];
const COMMAND_TIMEOUT_MS = 8000;
// net.Socket has no connect timeout of its own; a speaker that's powered off
// but still in the ARP cache black-holes SYNs for ~2 min on Linux.
const CONNECT_TIMEOUT_MS = 5000;
// Reconnect backoff, indexed by consecutive failures (last entry repeats). The
// first retry is fast: most drops are a transient reset (including our own
// timeout watchdog) where the speaker is answering again within a second, and
// every millisecond here is a window where /api/play answers 503.
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000];
// After this many failed reconnects (~30s) re-run SSDP so a speaker that left
// for good (unplugged, new DHCP lease) doesn't strand us on a dead IP while the
// rest of the mesh could serve the CLI. Skipped when HEOS_HOST is pinned.
const REDISCOVER_AFTER_FAILURES = 8;
// Boot fast-path: the last host we successfully connected to is tried first,
// with a short connect timeout, before falling back to SSDP. A live speaker
// answers a LAN SYN in milliseconds; 1.5s only matters when it's gone.
const REMEMBERED_HOST_FILE = 'heos-host.json';
const REMEMBERED_CONNECT_TIMEOUT_MS = 1500;
// /api/play forces a set_group before every playback, because HEOS's
// get_groups has been seen lying about group state. But when WE applied this
// exact ordered group moments ago (typically the zone-select pre-group) and
// HEOS hasn't reported any group/player change since, re-issuing it is pure
// latency (150-300ms, or a multi-second EID13 ladder). Our own successful
// set_group is stronger evidence than get_groups, so it's trusted this long.
const APPLIED_GROUP_TRUST_MS = 60_000;
// HEOS echoes our own set_group back as event/groups_changed. Change events
// that land while our set_group is in flight, or within this long after it
// settled, are treated as that echo rather than an external change.
const OWN_GROUP_ECHO_MS = 3000;
// Consecutive command timeouts with no response at all in between means the
// connection is wedged (speaker alive enough to ACK keepalives, CLI not
// answering). Tear the socket down so the reconnect path resets everything.
const MAX_CONSECUTIVE_TIMEOUTS = 3;
// HEOS can ack long-running commands with an interim
// `result=success&message=command under process` frame, then send the real
// response later. The interim frame must not resolve the waiter.
const UNDER_PROCESS_RE = /^command under process/i;
// Application-level heartbeat. TCP keepalive alone can take many minutes to
// notice a half-open socket (speaker rebooted overnight, DHCP moved it), and
// until then the first play tap of the morning is the thing that discovers
// it — by burning an 8s command timeout and failing. A cheap
// system/heart_beat every 30s finds a dead socket while nobody is waiting,
// and the existing close → reconnect path replaces it before the next tap.
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 4000;
// Busy-retry ladder for EID11/EID13 on set_group (see _retryBusy).
const BUSY_RETRY_DELAYS_MS = [800, 1600, 2800];
// Monotonic clock for trust windows. The Pi has no RTC: if the wall clock is
// stepped backwards, `Date.now() - at` goes negative and a window like
// APPLIED_GROUP_TRUST_MS would trust a stale group indefinitely.
const mono = () => performance.now();

// Friendly messages for HEOS failure eids. `code` lets callers (the
// _setGroupWithRetries ladder, the /api routes) branch without string matching.
const EID_ERRORS = {
  '13': ['EID13', 'HEOS is busy processing another command — give it a second and try again.'],
  '11': ['EID11', 'HEOS is busy — give it a second and try again.'],
  '12': ['EID12', 'HEOS reported an internal error — a speaker may have lost its connection. Try again in a moment.'],
  '17': ['EID17', 'Skipping too fast — Spotify needs a moment before the next skip.'],
};

const idStr = (x) => String(x);

// Discover a HEOS speaker IP via SSDP M-SEARCH. Resolves to the first responder's IP.
function discover() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const msg = Buffer.from(
      'M-SEARCH * HTTP/1.1\r\n' +
        `HOST: ${SSDP_ADDR}:${SSDP_PORT}\r\n` +
        'MAN: "ssdp:discover"\r\n' +
        // MX is the max random delay (s) a responder waits before answering.
        // 1 is the UPnP minimum and halves expected discovery time vs 2.
        'MX: 1\r\n' +
        `ST: ${SSDP_TARGET}\r\n\r\n`
    );

    let resolved = false;
    const probeTimers = [];
    const clearProbes = () => {
      for (const t of probeTimers) clearTimeout(t);
      probeTimers.length = 0;
    };
    const timer = setTimeout(() => {
      if (!resolved) {
        clearProbes();
        sock.close();
        reject(new Error(`No HEOS speaker responded to SSDP within ${SSDP_TIMEOUT_MS}ms`));
      }
    }, SSDP_TIMEOUT_MS);

    sock.on('message', (buf, rinfo) => {
      if (resolved) return;
      const text = buf.toString('utf8');
      if (text.includes('ACT-Denon')) {
        resolved = true;
        clearTimeout(timer);
        clearProbes();
        sock.close();
        resolve(rinfo.address);
      }
    });

    sock.on('error', (err) => {
      clearTimeout(timer);
      clearProbes();
      try { sock.close(); } catch {}
      reject(err);
    });

    sock.bind(0, () => {
      // Only the FIRST probe's send error is fatal — it means the socket or
      // the route is broken. A later probe failing (or racing the close after
      // a successful resolve) is noise; the timeout is the real backstop.
      for (const delay of SSDP_PROBE_DELAYS_MS) {
        const fire = () => {
          if (resolved) return;
          sock.send(msg, 0, msg.length, SSDP_PORT, SSDP_ADDR, (err) => {
            if (err && delay === 0 && !resolved) {
              clearTimeout(timer);
              clearProbes();
              sock.close();
              reject(err);
            }
          });
        };
        if (delay === 0) fire();
        else probeTimers.push(setTimeout(fire, delay));
      }
    });
  });
}

class HeosClient extends EventEmitter {
  constructor() {
    super();
    this.host = null;
    this.socket = null;
    this.buffer = '';
    // StringDecoder buffers partial multi-byte UTF-8 sequences across TCP
    // chunks. Without it, chunk.toString('utf8') replaces the split bytes
    // with U+FFFD, corrupting non-ASCII track titles (Björk, Sigur Rós,
    // any CJK / Cyrillic / RTL music) into unparseable JSON.
    this.decoder = new StringDecoder('utf8');
    // Pending non-event responses are matched in FIFO by command name.
    // HEOS guarantees in-order response on a single connection.
    this.pending = [];
    this.reconnectTimer = null;
    // Reconnect is only armed once a socket has actually come up. A client
    // whose very first connect fails is never returned by getHeos(), so
    // nobody holds a reference to it — letting it self-reconnect would leave
    // an orphan looping forever while the bootstrap builds a fresh client on
    // its own retry. That stacks N speaker-connected clients after N boot
    // retries, each re-running register_for_change_events. See
    // _scheduleReconnect.
    this._everConnected = false;
    // The socket this client currently owns (connecting or connected). Close
    // handlers from any other socket are stale and ignored.
    this._liveSock = null;
    this._reconnectFailures = 0;
    this._consecutiveTimeouts = 0;
    // Set by getHeos() when the host came from SSDP; null keeps reconnect
    // pinned to this.host (HEOS_HOST, tests).
    this.rediscover = null;
    // Per-client connect timeout override (the remembered-host fast path uses
    // a shorter one). null → CONNECT_TIMEOUT_MS.
    this.connectTimeoutMs = null;
    // Last group we applied successfully: { key: orderedPids.join(','), at }.
    // See APPLIED_GROUP_TRUST_MS. Cleared on disconnect and on any external
    // group/player change event.
    this._lastApplied = null;
    this._groupSetsInflight = 0;
    this._ownGroupSettledAt = -Infinity;
    // Heartbeat interval (ms) while connected; null disables it. getHeos()
    // turns it on for the production client. Off by default so unit tests
    // driving a MockSocket never see unsolicited heart_beat writes.
    this.heartbeatMs = null;
    this._heartbeatTimer = null;
  }

  /**
   * @param {string} host - HEOS speaker IP. Opens the TCP connection and subscribes to change events.
   * @param {{connectTimeoutMs?: number}} [opts]
   */
  async connect(host, { connectTimeoutMs } = {}) {
    this.host = host;
    if (connectTimeoutMs) this.connectTimeoutMs = connectTimeoutMs;
    try {
      await this._open();
    } finally {
      // The short timeout is only for the first attempt; reconnects use the default.
      this.connectTimeoutMs = null;
    }
    // Register for change events so the UI can stay in sync.
    try {
      await this.send('system/register_for_change_events', { enable: 'on' });
    } catch (e) {
      // The caller (getHeos) discards this client on failure. Disarm reconnect
      // and close the socket, or the orphan would keep a live connection and
      // reconnect forever alongside the bootstrap's fresh client.
      this._everConnected = false;
      this._liveSock?.destroy();
      throw e;
    }
  }

  _open() {
    return new Promise((resolve, reject) => {
      const sock = new net.Socket();
      sock.setKeepAlive(true, 30_000);
      const prev = this._liveSock;
      this._liveSock = sock;
      if (prev && !prev.destroyed) prev.destroy();

      sock.setTimeout(this.connectTimeoutMs || CONNECT_TIMEOUT_MS);
      const onConnectTimeout = () => sock.destroy(new Error(`connect to ${this.host} timed out`));
      sock.once('timeout', onConnectTimeout);

      const onConnect = () => {
        sock.removeListener('error', onError);
        sock.removeListener('timeout', onConnectTimeout);
        sock.setTimeout(0); // idle detection is keepalive's job from here on
        // Persistent error handler. Without this, an idle ETIMEDOUT (seen
        // overnight on the wall tablet) bubbles as an uncaught 'error' event
        // and kills the process before 'close' can trigger reconnect. Fail
        // in-flight commands now with the real cause; 'close' follows and
        // schedules reconnect.
        sock.on('error', (err) => {
          console.warn('[heos] socket error:', err.code || err.message);
          this._drainPending(`HEOS socket error: ${err.code || err.message}`);
          try { sock.destroy(); } catch {}
        });
        this.socket = sock;
        this._consecutiveTimeouts = 0;
        this._everConnected = true;
        this._startHeartbeat();
        this.emit('connected', this.host);
        resolve();
      };
      // Initial-connect failure: tear the socket down so it can't linger, and
      // leave _everConnected false so the 'close' that follows doesn't arm a
      // reconnect loop on a client the caller is about to discard.
      const onError = (err) => {
        try { sock.destroy(); } catch {}
        reject(err);
      };

      sock.once('connect', onConnect);
      sock.once('error', onError);

      sock.on('data', (chunk) => {
        if (sock === this._liveSock) this._onData(chunk);
      });
      sock.on('close', () => {
        // A replaced socket (see prev.destroy() above) must not null out or
        // drain state that now belongs to its successor.
        if (sock !== this._liveSock) return;
        this.socket = null;
        this._stopHeartbeat();
        // Group state may change while we can't hear events; stop trusting it.
        this._lastApplied = null;
        // Drain any in-flight commands so callers fail fast instead of hanging
        // until their per-command 8s timeout. Critical for the overnight
        // ETIMEDOUT → reconnect path: stale entries left in `pending` would
        // claim FIFO responses on the new socket and mis-route them.
        this._drainPending('HEOS connection lost');
        // Reset the line buffer + decoder so any partial bytes from the dead
        // socket don't bleed into the reconnect's first frame as garbage.
        this.buffer = '';
        this.decoder = new StringDecoder('utf8');
        this.emit('disconnected');
        this._scheduleReconnect();
      });

      sock.connect(HEOS_PORT, this.host);
    });
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    if (!this.heartbeatMs) return;
    this._heartbeatTimer = setInterval(() => {
      // Skip while real commands are in flight — they are the probe, and the
      // consecutive-timeout watchdog covers them. Cancelled entries (timed
      // out, awaiting a late reply that may never come) don't count, or a
      // wedged connection would suppress the heartbeat forever.
      if (!this.socket || this.pending.some((e) => !e.cancelled)) return;
      this.send('system/heart_beat', {}, { timeoutMs: HEARTBEAT_TIMEOUT_MS, resetOnTimeout: true })
        .catch(() => { /* timeout → socket reset handled in send() */ });
    }, this.heartbeatMs);
    this._heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;
  }

  _drainPending(reason) {
    const stale = this.pending;
    this.pending = [];
    for (const entry of stale) {
      clearTimeout(entry.timer);
      if (entry.cancelled) continue;
      entry.cancelled = true;
      try { entry.reject(new Error(reason)); } catch {}
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || !this.host) return;
    // Never armed before the first successful connect — see the constructor.
    // The bootstrap's own retry ladder (server/index.js) owns recovery until
    // then, and it's the only thing holding a usable reference to us.
    if (!this._everConnected) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(this._reconnectFailures, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.rediscover && this._reconnectFailures >= REDISCOVER_AFTER_FAILURES) {
        try {
          const host = await this.rediscover();
          if (host !== this.host) console.log(`[heos] rediscovered speaker at ${host} (was ${this.host})`);
          this.host = host;
          this._reconnectFailures = 0;
        } catch (e) {
          console.warn('[heos] rediscovery failed:', e.message);
        }
      }
      try {
        await this._open();
        await this.send('system/register_for_change_events', { enable: 'on' });
        this._reconnectFailures = 0;
      } catch {
        this._reconnectFailures += 1;
        // If _open succeeded but registration failed, the socket is still up:
        // close it so the retry doesn't stack a second live connection.
        if (this._liveSock && !this._liveSock.destroyed) this._liveSock.destroy();
        this._scheduleReconnect();
      }
    }, delay);
  }

  _onData(chunk) {
    this.buffer += this.decoder.write(chunk);
    let nl;
    while ((nl = this.buffer.indexOf('\r\n')) !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 2);
      if (line) this._onLine(line);
    }
    // M7: a malformed remote could feed us bytes without a newline forever.
    // 64KB is far above any legitimate HEOS frame; drop and resync if exceeded.
    // Checked on the leftover partial line only, so a large read holding
    // several complete frames is never discarded.
    if (this.buffer.length > 65536) {
      console.warn(`[heos] line buffer exceeded 64KB, dropping ${this.buffer.length} bytes`);
      this.buffer = '';
    }
  }

  _onLine(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    const cmd = frame?.heos?.command || '';
    // Events use the "event/..." prefix and never resolve a pending command.
    if (cmd.startsWith('event/')) {
      if (cmd === 'event/groups_changed' || cmd === 'event/players_changed') this._onExternalGroupChange();
      this.emit('event', frame);
      return;
    }
    const result = frame?.heos?.result;
    const msg = frame?.heos?.message || '';
    if (result === 'success' && UNDER_PROCESS_RE.test(msg)) return;

    // HEOS answers in order on one connection, so matching is FIFO — but
    // checked against the echoed command name. A timed-out (cancelled) entry
    // normally consumes its own late reply; if that reply never comes, the
    // name check lets the next real reply skip past the dead entry instead
    // of being swallowed by it (which would slip every later response by one).
    let target;
    while (this.pending.length) {
      const head = this.pending[0];
      if (head.command === cmd) { target = this.pending.shift(); break; }
      if (!head.cancelled) break; // live waiter for a different command: frame is orphaned
      this.pending.shift(); // cancelled and its reply never arrived: drop it
    }
    if (!target) return;
    this._consecutiveTimeouts = 0;
    if (target.cancelled) return;
    clearTimeout(target.timer);

    if (result !== 'fail') {
      target.resolve(frame);
      return;
    }
    // Parse once via URLSearchParams so each branch is an exact-string
    // compare (a regex /eid=17/ would also match eid=170).
    const failParams = new URLSearchParams(msg);
    const eid = failParams.get('eid');
    const syserrno = failParams.get('syserrno');
    const fail = (code, text) => {
      const err = new Error(text);
      if (code) err.code = code;
      target.reject(err);
    };
    if (cmd === 'group/set_group' && syserrno === '-9') {
      fail(null, "These zones can't be grouped together — they likely share a multi-zone amp, or one is offline. Try a different combination.");
    } else if (cmd === 'group/set_group' && eid === '7') {
      // "Command Couldn't Be Executed" — usually a transient speaker state
      // (just woke via Spotify Connect, mid-handoff). _setGroupWithRetries
      // catches this code and retries once before surfacing.
      fail('EID7', "HEOS couldn't complete the grouping — a speaker may be asleep or busy. Try again in a moment.");
    } else if (eid === '10') {
      // "Unrecognized command" — a code bug or unsupported firmware param,
      // not something the user can fix; name the command for debugging.
      fail('EID10', `HEOS rejected ${cmd} as unrecognized — the speaker firmware may not support this command.`);
    } else if (EID_ERRORS[eid]) {
      // 13 "processing previous command" / 11 "system busy": transient, the
      // group ladder retries them. 12 "system error": speaker rebooted or lost
      // its mesh link. 17 "skip limit": Spotify skip rate-limit (~30s).
      fail(...EID_ERRORS[eid]);
    } else {
      fail(null, `HEOS ${cmd} failed: ${msg || 'unknown'}`);
    }
  }

  /**
   * @param {string} command - HEOS command path (e.g., 'player/get_players').
   * @param {object} params - URL-style params.
   * @param {{timeoutMs?: number, resetOnTimeout?: boolean}} [opts] - per-command
   *   timeout override; resetOnTimeout tears the socket down on the first
   *   timeout instead of waiting for MAX_CONSECUTIVE_TIMEOUTS (heartbeat).
   * @returns {Promise<object>} resolved frame.
   */
  send(command, params = {}, { timeoutMs = COMMAND_TIMEOUT_MS, resetOnTimeout = false } = {}) {
    if (!this.socket) return Promise.reject(new Error('HEOS not connected'));
    // HEOS expects URL-style encoding but with commas left raw — encoded `%2C` between pids
    // is rejected by some firmware as a system error. Restore raw commas after encoding.
    const qs = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v).replace(/%2C/g, ',')}`)
      .join('&');
    const line = `heos://${command}${qs ? '?' + qs : ''}\r\n`;
    return new Promise((resolve, reject) => {
      const entry = { command, resolve, reject, cancelled: false, timer: null };
      this.pending.push(entry);
      this.socket.write(line, 'utf8', (err) => {
        if (err) {
          // Remove our pending entry on write failure.
          const idx = this.pending.indexOf(entry);
          if (idx >= 0) this.pending.splice(idx, 1);
          clearTimeout(entry.timer);
          reject(err);
        }
      });
      // Per-command timeout so a flaky speaker doesn't wedge the queue. We
      // mark-and-keep instead of splice: the late reply still arrives in FIFO
      // order and must be consumed by this entry, not the next waiter.
      entry.timer = setTimeout(() => {
        if (entry.cancelled || !this.pending.includes(entry)) return;
        entry.cancelled = true;
        reject(new Error(`HEOS ${command} timed out`));
        this._consecutiveTimeouts += 1;
        if (resetOnTimeout && this.socket) {
          console.warn(`[heos] ${command} got no answer in ${timeoutMs}ms — resetting connection`);
          this._consecutiveTimeouts = 0;
          this.socket.destroy();
        } else if (this._consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS && this.socket) {
          console.warn(`[heos] ${this._consecutiveTimeouts} commands timed out in a row — resetting connection`);
          this._consecutiveTimeouts = 0;
          this.socket.destroy();
        }
      }, timeoutMs);
    });
  }

  // ---- High-level helpers ----

  /** @returns {Promise<Array<{pid:string,name:string,model?:string,ip?:string}>>} discovered players. */
  async getPlayers() {
    const r = await this.send('player/get_players');
    return r.payload || [];
  }

  /** @returns {Promise<Array<{gid:string,players:Array<{pid:string}>}>>} current HEOS groups. */
  async getGroups() {
    const r = await this.send('group/get_groups');
    return r.payload || [];
  }

  /** @param {string} pid @returns {Promise<object|null>} now-playing payload or null. */
  async getNowPlaying(pid) {
    const r = await this.send('player/get_now_playing_media', { pid });
    return r.payload || null;
  }

  /** @param {string} pid @returns {Promise<string|null>} 'play'|'pause'|'stop'|null. */
  async getPlayState(pid) {
    const r = await this.send('player/get_play_state', { pid });
    return r?.heos?.message?.match(/state=(\w+)/)?.[1] || null;
  }

  /** @param {string} pid @param {'play'|'pause'|'stop'} state */
  async setPlayState(pid, state) {
    return this.send('player/set_play_state', { pid, state });
  }

  /** @param {string} pid */
  async playNext(pid) { return this.send('player/play_next', { pid }); }
  /** @param {string} pid */
  async playPrevious(pid) { return this.send('player/play_previous', { pid }); }

  /** @param {string} pid @returns {Promise<number|null>} 0-100 volume level. */
  async getVolume(pid) {
    const r = await this.send('player/get_volume', { pid });
    const m = r?.heos?.message?.match(/level=(\d+)/);
    return m ? Number(m[1]) : null;
  }

  /** @param {string} pid @param {number} level - clamped to 0-100, rounded. */
  async setVolume(pid, level) {
    return this.send('player/set_volume', { pid, level: Math.max(0, Math.min(100, Math.round(level))) });
  }

  /** @param {string[]} pids - first is leader; single-element array ungroups. */
  async setGroup(pids) {
    // Any set_group (including the EID7 ladder's ungroup) invalidates the
    // record; _setGroupWithRetries re-marks it once the desired group lands.
    this._lastApplied = null;
    this._groupSetsInflight += 1;
    try {
      return await this.send('group/set_group', { pid: pids.join(',') });
    } finally {
      this._groupSetsInflight -= 1;
      this._ownGroupSettledAt = mono();
    }
  }

  _onExternalGroupChange() {
    if (!this._lastApplied) return;
    const echo = this._groupSetsInflight > 0 || mono() - this._ownGroupSettledAt < OWN_GROUP_ECHO_MS;
    if (!echo) this._lastApplied = null;
  }

  /** @param {string[]} pids @returns {boolean} true if we applied exactly this ordered group recently and nothing has changed since. */
  _isFreshlyApplied(pids) {
    const a = this._lastApplied;
    return !!a && a.key === pids.map(idStr).join(',') && mono() - a.at < APPLIED_GROUP_TRUST_MS;
  }

  /**
   * Coalesces rapid toggles. HEOS rejects overlapping group/set_group with
   * eid=13 ("Processing previous command"), so when the user taps several
   * zones in quick succession we serialize: at most one apply in flight, and
   * any further calls collapse to a single queued apply with the LATEST
   * desired pids (intermediate states are skipped because the user only
   * cares about the final selection). Returns a promise that resolves once
   * the latest desired state has been applied (or rejects if it failed).
   * @param {string[]} pids
   * @param {{force?: boolean}} [opts] - force:true bypasses the diff
   *   optimization in _doApplyGroup. Used by /api/play, where a redundant
   *   setGroup is much cheaper than a silent half-broken playback (e.g. when
   *   the existing group has the right pids but wrong leader and HEOS won't
   *   mirror Spotify Connect audio from a slave). Sticky across coalescing
   *   — if any queued call sets force:true the final apply is forced.
   */
  applyGroup(pids, { force = false } = {}) {
    if (this._groupInflight) {
      if (this._groupPending) {
        // Overwrite pending desired pids — the user has toggled again, so
        // the previously queued state is already stale. Force is sticky:
        // a play-tap behind a toggle-tap must still bypass the diff check.
        this._groupPending.pids = pids;
        if (force) this._groupPending.force = true;
        return this._groupPending.promise;
      }
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      this._groupPending = { pids, force, promise, resolve, reject };
      return promise;
    }
    this._groupInflight = (async () => {
      try {
        await this._doApplyGroup(pids, { force });
      } finally {
        const next = this._groupPending;
        this._groupPending = null;
        this._groupInflight = null;
        if (next) {
          // Run the latest queued desired state and forward the result.
          this.applyGroup(next.pids, { force: next.force }).then(next.resolve, next.reject);
        }
      }
    })();
    return this._groupInflight;
  }

  /** Idempotent group apply — no-op when current state already matches.
   * @param {string[]} pids
   * @param {{force?: boolean}} [opts] - force:true skips the pid-set/leader
   *   diff and always issues setGroup. See applyGroup() for why.
   */
  async _doApplyGroup(pids, { force = false } = {}) {
    if (!pids.length) return;
    // The diff check is an optimization, not a correctness requirement. If
    // getGroups times out (HEOS just woken from idle, transient mesh hiccup),
    // we'd rather proceed and let setGroup do its thing than fail the user's
    // tap with "HEOS group/get_groups timed out". For multi-pid sets HEOS
    // accepts the command blind; for single-pid (solo) sets we have to no-op
    // because HEOS rejects setGroup with a pid that isn't currently grouped
    // (syserrno=-9 — see HEOS quirk #2). The user's worst case here is that
    // a "go solo" tap during HEOS slowness silently does nothing; the next
    // tap (after HEOS recovers) will succeed.
    //
    // If the connection is truly wedged, _onLine's command-name match keeps a
    // dead getGroups entry from swallowing the setGroup reply, and the
    // consecutive-timeout watchdog in send() resets the socket.
    const desired = new Set(pids.map(idStr));

    // force:true callers (currently /api/play) skip the diff entirely. The
    // diff trusts getGroups, which can lie in two ways we've seen on the Pi:
    // (a) a slave silently dropped (mesh hiccup, sleep) while HEOS still
    // reports the group intact; (b) the existing group has the right pids
    // but wrong leader, so transferPlayback routes Spotify Connect audio to
    // a slave's endpoint and HEOS doesn't mirror. Forcing setGroup heals both.
    // Still routes through the retry ladder — EID7/EID11/EID13 during a wake
    // must not fail the user's tap regardless of which path we took.
    //
    // Multi-pid ONLY. A single-pid set_group is rejected by HEOS with
    // syserrno=-9 when that pid isn't currently grouped (quirk #2, see the
    // note above), which surfaces to the user as "These zones can't be
    // grouped together" and fails the play tap outright. That's the common
    // cold-start shape: a two-speaker zone whose second speaker hasn't
    // rejoined the mesh resolves to one pid. Solo sets fall through to the
    // diff path below, whose single-pid branch already does the right thing
    // (ungroup only if currently a slave, otherwise no-op).
    //
    // The one exception: we applied this exact ordered group ourselves within
    // APPLIED_GROUP_TRUST_MS and HEOS hasn't reported a change since (see
    // _onExternalGroupChange). That's the zone-select → play flow, and
    // skipping the duplicate set_group there is the single biggest latency
    // win on a play tap.
    if (force && pids.length > 1) {
      if (this._isFreshlyApplied(pids)) return;
      return this._setGroupWithRetries(pids, null);
    }

    let groups;
    try {
      groups = await this.getGroups();
    } catch (e) {
      console.warn(`[heos] _doApplyGroup: getGroups failed (${e.message}), proceeding without diff check`);
      if (pids.length === 1) return;
      return this._setGroupWithRetries(pids, null);
    }

    const containing = groups.find((g) =>
      (g.players || []).some((p) => desired.has(idStr(p.pid)))
    );

    if (pids.length === 1) {
      // Want a solo player. If it isn't in any multi-player group, no-op.
      if (!containing || (containing.players || []).length <= 1) return;
      return this._setGroupWithRetries(pids, groups);
    }

    // Want a group. Compare desired pids AND leader position against the
    // currently-existing group. Leader position matters because HEOS routes
    // Spotify Connect audio through the leader — if the existing group has
    // the right pids but a different leader than what /api/play resolved
    // (whoever Spotify currently sees), skipping setGroup leaves audio
    // hitting a slave's Connect endpoint with no mirror.
    const currentPlayers = (containing?.players || []).map((p) => idStr(p.pid));
    const current = new Set(currentPlayers);
    const sameSet = current.size === desired.size && [...desired].every((p) => current.has(p));
    const sameLeader = currentPlayers[0] === idStr(pids[0]);
    if (sameSet && sameLeader) return;
    return this._setGroupWithRetries(pids, groups);
  }

  /**
   * Issue setGroup and recover from HEOS's known transient failure codes.
   * Shared by the diff and force paths of _doApplyGroup so a wake-time EID7
   * or EID11/13 gets the same retry treatment regardless of which caller
   * asked. Handled: EID7 (leader-as-slave — ungroup then retry), EID11/EID13
   * (busy — pause leader, retry with growing delays, resume). All other
   * errors and exhausted retries surface to the caller unchanged.
   * @param {string[]} pids
   * @param {Array|null} knownGroups - groups snapshot from a prior getGroups()
   *   if the caller already fetched it. Pass null (force path) to fetch
   *   lazily only when needed — the EID7 branch is the only consumer, so on
   *   the happy path we save the round-trip entirely.
   */
  async _setGroupWithRetries(pids, knownGroups) {
    const result = await this._setGroupWithRetriesInner(pids, knownGroups);
    if (pids.length > 1) this._lastApplied = { key: pids.map(idStr).join(','), at: mono() };
    return result;
  }

  async _setGroupWithRetriesInner(pids, knownGroups) {
    try {
      return await this.setGroup(pids);
    } catch (e) {
      // eid=7 = "Command Couldn't Be Executed". Two known causes here:
      //   (a) transient — a speaker just transitioned (Spotify Connect wake);
      //   (b) the desired leader is currently a slave in another group, and
      //       HEOS refuses to promote a slave straight to leader of a new
      //       group. Ungroup the leader first to clear (b), then retry. A
      //       short delay also covers (a). One EID7 retry only — but if that
      //       retry comes back busy (EID11/13, common right after a wake) it
      //       goes through the busy ladder instead of surfacing raw.
      if (e.code === 'EID7') {
        let groups = knownGroups;
        if (!groups) {
          try { groups = await this.getGroups(); }
          catch { groups = []; }
        }
        const leader = pids[0];
        const leaderGroup = groups.find((g) =>
          (g.players || []).some((p) => idStr(p.pid) === idStr(leader)),
        );
        if (leaderGroup && (leaderGroup.players || []).length > 1) {
          try { await this.setGroup([leader]); } catch { /* best-effort */ }
        }
        await new Promise((r) => setTimeout(r, 1500));
        try {
          return await this.setGroup(pids);
        } catch (e2) {
          if (e2.code === 'EID13' || e2.code === 'EID11') return this._retryBusy(pids, e2);
          throw e2;
        }
      }
      if (e.code === 'EID13' || e.code === 'EID11') return this._retryBusy(pids, e);
      throw e;
    }
  }

  /**
   * eid=13 = "Processing previous command", eid=11 = "System busy" — both
   * are transient busy signals. The dominant real-world cause is HEOS's
   * internal Spotify Connect daemon busy with a track auto-advance or
   * active stream — pure delay-and-retry doesn't help because the daemon
   * stays busy. The official HEOS app sidesteps this by pausing the
   * leader before regrouping, then resuming. We do the same: snapshot play
   * state, pause if playing, retry with growing delays, resume. Pause/resume
   * are best-effort; failures don't block the regroup.
   * @param {string[]} pids
   * @param {Error} firstErr - the busy error that got us here
   */
  async _retryBusy(pids, firstErr) {
    const leader = pids[0];
    let wasPlaying = false;
    try {
      const ps = await this.getPlayState(leader);
      wasPlaying = ps === 'play';
      if (wasPlaying) {
        try { await this.setPlayState(leader, 'pause'); }
        catch (pe) { console.warn('[heos] _doApplyGroup: pre-regroup pause failed:', pe.message); }
      }
    } catch (pse) {
      console.warn('[heos] _doApplyGroup: getPlayState failed:', pse.message);
    }
    const resume = async (tag) => {
      if (!wasPlaying) return;
      try { await this.setPlayState(leader, 'play'); }
      catch (re) { if (tag) console.warn(`[heos] _doApplyGroup: ${tag} resume failed:`, re.message); }
    };
    let lastErr = firstErr;
    for (const delay of BUSY_RETRY_DELAYS_MS) {
      await new Promise((r) => setTimeout(r, delay));
      try {
        const result = await this.setGroup(pids);
        await resume('post-regroup');
        return result;
      } catch (e2) {
        if (e2.code !== 'EID13' && e2.code !== 'EID11') {
          await resume(null);
          throw e2;
        }
        lastErr = e2;
      }
    }
    // All retries exhausted. If we paused, try to resume so we don't
    // leave the user staring at a paused speaker on top of the error.
    await resume(null);
    throw lastErr;
  }

}

let singleton = null;

/**
 * Connect (once) to a HEOS speaker. Host preference: HEOS_HOST if pinned, else
 * the last host we connected to (short timeout), else SSDP discovery.
 * @param {{persist?: {read: Function, write: Function}, log?: Console}} [opts]
 */
export async function getHeos({ persist = { read: readJson, write: writeJson }, log = console } = {}) {
  if (singleton) return singleton;
  const pinned = process.env.HEOS_HOST;
  let client = null;
  if (!pinned) {
    const remembered = persist.read(REMEMBERED_HOST_FILE, null)?.host;
    if (typeof remembered === 'string' && remembered) {
      log.log(`[heos] connecting to ${remembered} (last known)`);
      const c = new HeosClient();
      try {
        await c.connect(remembered, { connectTimeoutMs: REMEMBERED_CONNECT_TIMEOUT_MS });
        client = c;
      } catch (e) {
        log.warn(`[heos] last known host ${remembered} unreachable (${e.message}), discovering`);
      }
    }
  }
  if (!client) {
    const host = pinned || (await discover());
    log.log(`[heos] connecting to ${host}`);
    client = new HeosClient();
    await client.connect(host);
  }
  log.log('[heos] connected');
  client.heartbeatMs = HEARTBEAT_INTERVAL_MS;
  client._startHeartbeat();
  if (!pinned) {
    client.rediscover = discover;
    let saved = null;
    const remember = (host) => {
      if (!host || host === saved) return;
      try { persist.write(REMEMBERED_HOST_FILE, { host }); saved = host; }
      catch (e) { log.warn('[heos] could not persist host:', e.message); }
    };
    remember(client.host);
    // Rediscovery after a speaker leaves can land on a new host.
    client.on('connected', remember);
  }
  singleton = client;
  return client;
}

// Test seam: getHeos() memoizes its client for the process lifetime.
export function _resetHeosSingleton() { singleton = null; }

export { HeosClient, discover };
