// Reads how this Mac's Dante Virtual Soundcard is subscribed: which transmit channel of the
// console's Dante card arrives on each of the Mac's receive channels. The console patch says
// "Ch 36 goes out on the card's transmit 36"; Dante Controller can then land that on the Mac's
// receive 61 (dLive Green does). Coms Log listens by the Mac's receive number, so Comms needs both.
//
// Read only. It uses Dante's ARC control protocol (UDP), the same reads Dante Controller and
// the open-source netaudio make: device list over Bonjour, receive channels (0x3000) from the
// Mac's soundcard, transmit channel names (0x2000, 0x2010) from the console's card. It never
// sends a write. If anything fails, routing() stays null and Comms falls back to the old guess
// (receive N carries transmit N).

import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { networkInterfaces } from 'node:os';

export const PROTOCOL_IDS = [0x27ff, 0x2729, 0x2809];
const OP_RX = 0x3000;
const OP_TX_INFO = 0x2000;
const OP_TX_NAMES = 0x2010;
const OK = 0x0001;
const MORE = 0x8112;
const SERVICE = '_netaudio-arc._udp';

/** One ARC request: protocol, length, message id, opcode, then the query body. */
export function arcRequest(opcode, start, messageId, end = 0) {
  const buf = Buffer.alloc(16);
  buf.writeUInt16BE(0x27ff, 0);
  buf.writeUInt16BE(16, 2);
  buf.writeUInt16BE(messageId & 0xffff, 4);
  buf.writeUInt16BE(opcode, 6);
  buf.writeUInt16BE(0x0001, 10);
  buf.writeUInt16BE(start, 12);
  buf.writeUInt16BE(end, 14);
  return buf;
}

function envelope(buf, opcode) {
  if (buf.length < 12 || buf.readUInt16BE(2) !== buf.length) return null;
  if (!PROTOCOL_IDS.includes(buf.readUInt16BE(0)) || buf.readUInt16BE(6) !== opcode) return null;
  const result = buf.readUInt16BE(8);
  if (result !== OK && result !== MORE) return null;
  return { messageId: buf.readUInt16BE(4), more: result === MORE };
}

function stringAt(buf, pointer) {
  if (!pointer || pointer >= buf.length) return null;
  const end = buf.indexOf(0, pointer);
  return buf.toString('utf8', pointer, end < 0 ? buf.length : end);
}

/** A page of receive channels: [{ rx, name, txChannel, txDevice }], or null when malformed. */
export function parseRxPage(buf) {
  const env = envelope(buf, OP_RX);
  if (!env) return null;
  const count = buf[11];
  if (count > 16 || buf.length < 12 + count * 20) return null;
  const out = [];
  for (let i = 0; i < count; i++) {
    const r = 12 + i * 20;
    const rx = buf.readUInt16BE(r);
    if (!rx) return null;
    const name = stringAt(buf, buf.readUInt16BE(r + 10));
    const txChannelPtr = buf.readUInt16BE(r + 6);
    const txDevicePtr = buf.readUInt16BE(r + 8);
    out.push({
      rx,
      name,
      txChannel: txChannelPtr ? stringAt(buf, txChannelPtr) : null,
      txDevice: txDevicePtr ? stringAt(buf, txDevicePtr) : null,
    });
  }
  return { channels: out, more: env.more };
}

/** A page of transmit channels with their names: [{ tx, name }]. */
export function parseTxInfoPage(buf) {
  const env = envelope(buf, OP_TX_INFO);
  if (!env) return null;
  const out = [];
  // Records are 8 bytes from offset 12: number, (2 bytes), metadata pointer, name pointer.
  const limit = buf[10] === 0 && buf[11] === 0 ? 32 : Math.min(buf[11], 32);
  for (let i = 0; i < limit; i++) {
    const r = 12 + i * 8;
    if (r + 8 > buf.length) break;
    const tx = buf.readUInt16BE(r);
    if (!tx) break;
    const name = stringAt(buf, buf.readUInt16BE(r + 6));
    if (name !== null) out.push({ tx, name });
  }
  return { channels: out, more: env.more };
}

/** A page of transmit friendly names (labels set in Dante Controller): [{ tx, name }]. */
export function parseTxNamesPage(buf) {
  const env = envelope(buf, OP_TX_NAMES);
  if (!env) return null;
  const out = [];
  // Header [0, 0]: the record count is implied by where the first name starts.
  const named =
    buf[10] === 0 && buf[11] === 0
      ? buf.length >= 18 ? Math.min(Math.floor((buf.readUInt16BE(16) - 12) / 6), 32) : 0
      : Math.min(buf[11], 32);
  for (let i = 0; i < named; i++) {
    const r = 12 + i * 6;
    if (r + 6 > buf.length) break;
    const tx = buf.readUInt16BE(r + 2);
    if (!tx) break;
    const name = stringAt(buf, buf.readUInt16BE(r + 4));
    if (name !== null) out.push({ tx, name });
  }
  return { channels: out, more: env.more };
}

/**
 * Console transmit channel -> the Mac's receive channel, from the Mac's receive list and the
 * console card's transmit names. Lowest receive wins when one transmit feeds several.
 */
export function mapTxToRx(rxChannels, consoleDevice, txChannels) {
  const byName = new Map();
  for (const { tx, name } of txChannels) if (name && !byName.has(name)) byName.set(name, tx);
  const map = new Map();
  for (const c of [...rxChannels].sort((a, b) => a.rx - b.rx)) {
    if (c.txDevice !== consoleDevice || !c.txChannel) continue;
    const tx = byName.get(c.txChannel);
    if (tx && !map.has(tx)) map.set(tx, c.rx);
  }
  return map;
}

/** The device most of the Mac's receive channels come from: the console's Dante card. */
export function consoleDeviceOf(rxChannels, selfName) {
  const counts = new Map();
  for (const c of rxChannels) {
    if (!c.txDevice || c.txDevice === selfName || c.txDevice === '.') continue;
    counts.set(c.txDevice, (counts.get(c.txDevice) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/**
 * Console input -> the Mac's receive channel. consolePatch is input -> card transmit channel
 * (null when the console does not report one: then input N goes out on transmit N).
 */
export function composePatch(consolePatch, txToRx) {
  if (!txToRx) return consolePatch;
  const out = new Map();
  if (consolePatch) {
    for (const [input, tx] of consolePatch) {
      const rx = txToRx.get(tx);
      if (rx) out.set(input, rx);
    }
  } else {
    for (const [tx, rx] of txToRx) out.set(tx, rx);
  }
  return out;
}

// --- Bonjour (macOS dns-sd), injectable for tests ----------------------------------------

function runDnsSd(args, ms) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('dns-sd', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve('');
    }
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve(out));
    setTimeout(() => {
      child.kill();
      resolve(out);
    }, ms).unref?.();
  });
}

export function parseBrowse(text) {
  const names = new Set();
  for (const line of text.split('\n')) {
    const m = line.match(/\sAdd\s+\d+\s+\d+\s+\S+\s+_netaudio-arc\._udp\.\s+(.+?)\s*$/);
    if (m) names.add(m[1]);
  }
  return [...names];
}

export function parseResolve(text) {
  const m = text.match(/can be reached at (\S+?)\.?:(\d+)/);
  return m ? { host: m[1], port: Number(m[2]) } : null;
}

export function parseAddresses(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = line.match(/\sAdd\s.*\s(\d{1,3}(?:\.\d{1,3}){3})\s/);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

const escapeInstance = (name) => name.replace(/\\032/g, ' ');

async function bonjourDevices(dnsSd, ms) {
  const names = parseBrowse(await dnsSd(['-B', SERVICE, 'local.'], ms)).map(escapeInstance);
  const devices = [];
  for (const name of names) {
    const where = parseResolve(await dnsSd(['-L', name, SERVICE, 'local.'], ms));
    if (!where) continue;
    const addresses = parseAddresses(await dnsSd(['-G', 'v4', where.host], ms));
    if (addresses.length) devices.push({ name, port: where.port, addresses });
  }
  return devices;
}

/** Local addresses to send from, those on the same /16 as the target first, then any. */
export function bindOrder(local, target) {
  const net = (a) => a.split('.').slice(0, 2).join('.');
  const same = local.filter((a) => net(a) === net(target));
  const rest = local.filter((a) => net(a) !== net(target));
  return [...same, ...rest, undefined];
}

function localAddresses() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}

// --- UDP ---------------------------------------------------------------------------------

function udpQuery({ address, port, bindAddress, packet, timeoutMs }) {
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on('error', () => finish(null));
    socket.on('message', (msg) => {
      if (msg.length >= 6 && msg.readUInt16BE(4) === packet.readUInt16BE(4)) finish(msg);
    });
    // Binding to the address on the Dante interface keeps macOS from sending a link-local
    // packet out of the wrong one when two interfaces are both 169.254.x.
    socket.bind({ address: bindAddress ?? '0.0.0.0', port: 0 }, () => {
      socket.send(packet, port, address, (err) => err && finish(null));
    });
  });
}

/**
 * Keeps the Mac's Dante receive routing current. Emits 'change' when it changes.
 * routing() -> { self, console, txToRx: Map } or null.
 */
export class DanteRouting extends EventEmitter {
  constructor(options = {}) {
    super();
    this.opts = {
      refreshMs: 5 * 60_000,
      retryMs: 30_000,
      timeoutMs: 1500,
      bonjourMs: 1500,
      dnsSd: (args, ms) => runDnsSd(args, ms),
      query: udpQuery,
      localAddresses,
      log: () => {},
      ...options,
    };
    this.current = null;
    this.problem = null;
    this.key = '';
    this.messageId = 1;
  }

  start() {
    this.stopped = false;
    this.retryMs = this.opts.retryMs;
    return this.#tick();
  }

  // Every refreshMs once read; after a failed read (a Dante card can be slow to answer right
  // after a restart) again in retryMs, doubling up to refreshMs.
  async #tick() {
    const r = await this.refresh().catch((err) => this.#fail(err.message));
    if (this.stopped) return r;
    let wait = this.opts.refreshMs;
    if (r) this.retryMs = this.opts.retryMs;
    else {
      wait = Math.min(this.retryMs, this.opts.refreshMs);
      this.retryMs = Math.min(this.retryMs * 2, this.opts.refreshMs);
    }
    this.timer = setTimeout(() => this.#tick(), wait);
    this.timer.unref?.();
    return r;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  routing() {
    return this.current;
  }

  /** Why the routing could not be read, for the status page; null when it was read. */
  status() {
    return this.current
      ? { state: 'read', self: this.current.self, console: this.current.console, mapped: this.current.txToRx.size }
      : { state: 'unavailable', message: this.problem };
  }

  async #pages(device, opcode, parse, step, max) {
    const all = [];
    for (let start = 1; start <= max; start += step) {
      const packet = arcRequest(opcode, start, this.messageId++, opcode === OP_TX_NAMES ? start + step - 1 : 0);
      const reply = await this.opts.query({ address: device.address, port: device.port, bindAddress: device.bindAddress, packet, timeoutMs: this.opts.timeoutMs });
      if (this.opts.debug) {
        const what = reply ? `${reply.length} bytes, result 0x${reply.length >= 10 ? reply.readUInt16BE(8).toString(16) : '?'}: ${reply.subarray(0, 48).toString('hex')}` : 'no reply';
        this.opts.log(`dante debug: 0x${opcode.toString(16)} from ${start} to ${device.address}:${device.port} via ${device.bindAddress ?? 'any'} -> ${what}`);
      }
      if (!reply) {
        if (start === 1) return null;
        break;
      }
      const page = parse(reply);
      if (!page) {
        if (start === 1) return null;
        break;
      }
      all.push(...page.channels);
      if (!page.channels.length || (!page.more && page.channels.length < step)) break;
    }
    return all;
  }

  async refresh() {
    const devices = await bonjourDevices(this.opts.dnsSd, this.opts.bonjourMs);
    const mine = new Set(this.opts.localAddresses());
    const self = devices.find((d) => d.addresses.some((a) => mine.has(a)));
    if (!self) return this.#fail(devices.length ? 'this Mac’s Dante Virtual Soundcard is not on the Dante network' : 'no Dante devices found');
    // The Mac can sit on the Dante network through more than one interface (dLive Green:
    // en0 and en6, both 169.254.x) and only one of them reaches the console. Try each.
    const local = [...mine];
    let rx = null;
    for (const address of self.addresses.filter((a) => mine.has(a))) {
      rx = await this.#pages({ address, port: self.port, bindAddress: address }, OP_RX, parseRxPage, 16, 512);
      if (rx) break;
    }
    if (!rx) return this.#fail('the Dante Virtual Soundcard did not answer');
    const consoleName = consoleDeviceOf(rx, self.name);
    const consoleDevice = devices.find((d) => d.name === consoleName);
    if (!consoleDevice) return this.#fail(consoleName ? `${consoleName} did not answer` : 'nothing is subscribed on the Mac');
    let info = [];
    let labels = [];
    search: for (const address of consoleDevice.addresses) {
      for (const bindAddress of bindOrder(local, address)) {
        const candidate = { address, port: consoleDevice.port, bindAddress };
        info = (await this.#pages(candidate, OP_TX_INFO, parseTxInfoPage, 32, 512)) ?? [];
        labels = (await this.#pages(candidate, OP_TX_NAMES, parseTxNamesPage, 32, 512)) ?? [];
        if (info.length || labels.length) break search;
      }
    }
    if (!info.length && !labels.length) return this.#fail(`${consoleName} did not list its channels`);
    // A label set in Dante Controller is what a subscription names first.
    const txToRx = mapTxToRx(rx, consoleName, [...labels, ...info]);
    // Most subscriptions not matching a transmit name means a misread, not a real patch:
    // better to keep guessing than to hide most of the console's channels.
    const fromConsole = new Set(rx.filter((c) => c.txDevice === consoleName).map((c) => c.txChannel)).size;
    if (txToRx.size * 2 < fromConsole) return this.#fail(`only ${txToRx.size} of ${fromConsole} ${consoleName} channels matched by name`);
    const next = { self: self.name, console: consoleName, txToRx };
    const key = JSON.stringify([next.self, next.console, [...txToRx]]);
    this.problem = null;
    this.current = next;
    if (key !== this.key) {
      this.key = key;
      const moved = [...txToRx].filter(([tx, r]) => tx !== r).sort((a, b) => a[0] - b[0]);
      this.opts.log(`dante: ${self.name} hears ${txToRx.size} channels of ${consoleName}${moved.length ? `; moved: ${moved.map(([tx, r]) => `${tx}→${r}`).join(', ')}` : ', all on the same number'}`);
      this.emit('change');
    }
    return next;
  }

  #fail(message) {
    const had = this.current !== null || this.problem !== message;
    this.problem = message;
    // A routing read once stays in use: a missed refresh must not flip Comms back to guessing.
    if (had) this.opts.log(`dante: could not read the Mac’s Dante routing (${message})${this.current ? '; keeping the last one' : ''}`);
    return null;
  }
}
