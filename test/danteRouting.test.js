import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DanteRouting,
  arcRequest,
  composePatch,
  consoleDeviceOf,
  mapTxToRx,
  parseAddresses,
  parseBrowse,
  parseResolve,
  parseRxPage,
  parseTxInfoPage,
  parseTxNamesPage,
} from '../src/danteRouting.js';

// Packets laid out the way netaudio's parser (netaudio-core parser.rs) reads them.
function stamp(buf, opcode, result, messageId = 0) {
  buf.writeUInt16BE(0x27ff, 0);
  buf.writeUInt16BE(buf.length, 2);
  buf.writeUInt16BE(messageId, 4);
  buf.writeUInt16BE(opcode, 6);
  buf.writeUInt16BE(result, 8);
  return buf;
}

/** rows: [{ rx, name, txChannel, txDevice }] */
function rxPage(rows, { more = false, messageId = 0 } = {}) {
  const head = 12 + rows.length * 20;
  const strings = [];
  let at = head;
  const ptr = (s) => {
    if (s == null) return 0;
    const p = at;
    strings.push(Buffer.from(s + '\0'));
    at += Buffer.byteLength(s) + 1;
    return p;
  };
  const records = rows.map((r) => ({ r, rxPtr: ptr(r.name), txcPtr: ptr(r.txChannel), txdPtr: ptr(r.txDevice) }));
  const buf = Buffer.concat([Buffer.alloc(head), ...strings]);
  buf[10] = rows.length;
  buf[11] = rows.length;
  records.forEach(({ r, rxPtr, txcPtr, txdPtr }, i) => {
    const o = 12 + i * 20;
    buf.writeUInt16BE(r.rx, o);
    buf.writeUInt16BE(txcPtr, o + 6);
    buf.writeUInt16BE(txdPtr, o + 8);
    buf.writeUInt16BE(rxPtr, o + 10);
  });
  return stamp(buf, 0x3000, more ? 0x8112 : 0x0001, messageId);
}

/** rows: [{ tx, name }] as a 0x2000 page with one shared metadata block. */
function txInfoPage(rows, { messageId = 0 } = {}) {
  const meta = 12 + rows.length * 8;
  let at = meta + 16;
  const names = rows.map((r) => {
    const p = at;
    at += Buffer.byteLength(r.name) + 1;
    return p;
  });
  const buf = Buffer.concat([Buffer.alloc(meta + 16), ...rows.map((r) => Buffer.from(r.name + '\0'))]);
  buf[10] = rows.length;
  buf[11] = rows.length;
  rows.forEach((r, i) => {
    const o = 12 + i * 8;
    buf.writeUInt16BE(r.tx, o);
    buf.writeUInt16BE(meta, o + 4);
    buf.writeUInt16BE(names[i], o + 6);
  });
  return stamp(buf, 0x2000, 0x0001, messageId);
}

function txNamesPage(rows, { messageId = 0 } = {}) {
  const head = 12 + rows.length * 6;
  let at = head;
  const names = rows.map((r) => {
    const p = at;
    at += Buffer.byteLength(r.name) + 1;
    return p;
  });
  const buf = Buffer.concat([Buffer.alloc(head), ...rows.map((r) => Buffer.from(r.name + '\0'))]);
  buf[10] = rows.length;
  buf[11] = rows.length;
  rows.forEach((r, i) => {
    const o = 12 + i * 6;
    buf.writeUInt16BE(r.tx, o + 2);
    buf.writeUInt16BE(names[i], o + 4);
  });
  return stamp(buf, 0x2010, 0x0001, messageId);
}

// dLive Green, as Dante Controller and netaudio showed it on 2026-12-09.
const DLIVE = 'green-dlive';
const greenRx = [
  { rx: 33, name: 'MD TB', txChannel: '33 MD TB', txDevice: DLIVE },
  { rx: 34, name: 'MC TB', txChannel: '34 MC TB', txDevice: DLIVE },
  { rx: 36, name: 'DJ R', txChannel: '40 DJ R', txDevice: DLIVE },
  { rx: 61, name: 'Prod TB', txChannel: '36 Prod TB', txDevice: DLIVE },
  { rx: 62, name: 'Sub', txChannel: '126 Sub', txDevice: DLIVE },
  { rx: 1, name: '01', txChannel: null, txDevice: null },
];
const greenTx = [
  { tx: 33, name: '33 MD TB' },
  { tx: 34, name: '34 MC TB' },
  { tx: 36, name: '36 Prod TB' },
  { tx: 40, name: '40 DJ R' },
  { tx: 126, name: '126 Sub' },
];

test('a receive request asks for one page from its first channel', () => {
  const p = arcRequest(0x3000, 17, 7);
  assert.equal(p.length, 16);
  assert.equal(p.readUInt16BE(0), 0x27ff);
  assert.equal(p.readUInt16BE(2), 16);
  assert.equal(p.readUInt16BE(4), 7);
  assert.equal(p.readUInt16BE(6), 0x3000);
  assert.equal(p.readUInt16BE(10), 1);
  assert.equal(p.readUInt16BE(12), 17);
});

test('reads receive channels with what feeds them', () => {
  const page = parseRxPage(rxPage(greenRx));
  assert.equal(page.more, false);
  assert.deepEqual(page.channels.find((c) => c.rx === 61), { rx: 61, name: 'Prod TB', txChannel: '36 Prod TB', txDevice: DLIVE });
  assert.deepEqual(page.channels.find((c) => c.rx === 1), { rx: 1, name: '01', txChannel: null, txDevice: null });
});

test('rejects a packet that is not a receive page', () => {
  const page = rxPage(greenRx);
  page.writeUInt16BE(0x1234, 0);
  assert.equal(parseRxPage(page), null);
  assert.equal(parseRxPage(txInfoPage(greenTx)), null);
  assert.equal(parseRxPage(Buffer.alloc(4)), null);
});

test('reads transmit channel names and labels', () => {
  assert.deepEqual(parseTxInfoPage(txInfoPage(greenTx)).channels, greenTx);
  assert.deepEqual(parseTxNamesPage(txNamesPage(greenTx)).channels, greenTx);
});

test('on Green, Prod TB (transmit 36) is heard on the Mac’s receive 61', () => {
  const console = consoleDeviceOf(greenRx, 'Green-macmini');
  assert.equal(console, DLIVE);
  const txToRx = mapTxToRx(greenRx, console, greenTx);
  assert.equal(txToRx.get(36), 61);
  assert.equal(txToRx.get(40), 36);
  assert.equal(txToRx.get(33), 33);
  // Console patch: Ch 36 -> transmit 36, Ch 40 -> 40, Ch 33 -> 33. Ch 37 is not received.
  const patch = composePatch(new Map([[33, 33], [36, 36], [37, 37], [40, 40]]), txToRx);
  assert.deepEqual([...patch], [[33, 33], [36, 61], [40, 36]]);
});

test('without a console patch, input N is the card’s transmit N', () => {
  const txToRx = new Map([[36, 61], [33, 33]]);
  assert.deepEqual([...composePatch(null, txToRx)], [[36, 61], [33, 33]]);
  // Without the Mac's routing the console patch is used as it is.
  const patch = new Map([[36, 36]]);
  assert.equal(composePatch(patch, null), patch);
  assert.equal(composePatch(null, null), null);
});

test('the lowest receive wins when one transmit feeds several', () => {
  const rows = [
    { rx: 61, txChannel: '36 Prod TB', txDevice: DLIVE },
    { rx: 12, txChannel: '36 Prod TB', txDevice: DLIVE },
  ];
  assert.equal(mapTxToRx(rows, DLIVE, greenTx).get(36), 12);
});

test('reads dns-sd browse, resolve and address output', () => {
  const browse = [
    'Browsing for _netaudio-arc._udp.local.',
    'DATE: ---Wed 09 Dec 2026---',
    '11:40:01.001  ...STARTING...',
    'Timestamp     A/R    Flags  if Domain               Service Type         Instance Name',
    '11:40:01.002  Add        3   4 local.               _netaudio-arc._udp.  green-dlive',
    '11:40:01.002  Add        2   4 local.               _netaudio-arc._udp.  Green-macmini',
    '11:40:01.003  Add        2  14 local.               _netaudio-arc._udp.  Green-macmini',
  ].join('\n');
  assert.deepEqual(parseBrowse(browse), ['green-dlive', 'Green-macmini']);
  assert.deepEqual(parseResolve('11:40:02.001  green-dlive._netaudio-arc._udp.local. can be reached at green-dlive.local.:4440 (interface 4)'), { host: 'green-dlive.local', port: 4440 });
  const addr = [
    'Timestamp     A/R  Flags         IF  Hostname                               Address                                      TTL',
    '11:40:03.001  Add  40000002       4  green-dlive.local.                     169.254.184.138                              120',
  ].join('\n');
  assert.deepEqual(parseAddresses(addr), ['169.254.184.138']);
});

function fakeNetwork({ rx = greenRx, tx = greenTx, dvsAnswers = true, consoleVia = null } = {}) {
  const sent = [];
  const dnsSd = async (args) => {
    if (args[0] === '-B') return '11:40:01.002  Add        3   4 local.               _netaudio-arc._udp.  green-dlive\n11:40:01.002  Add        2   4 local.               _netaudio-arc._udp.  Green-macmini\n';
    if (args[0] === '-L') return `x can be reached at ${args[1]}.local.:${args[1] === 'Green-macmini' ? 4441 : 4440} (interface 4)`;
    const ip = args[2].startsWith('Green-macmini') ? '169.254.198.2' : '169.254.184.138';
    return `11:40:03.001  Add  40000002       4  ${args[2]}.  ${ip}  120\n`;
  };
  const query = async ({ address, port, bindAddress, packet }) => {
    sent.push({ address, port, bindAddress, opcode: packet.readUInt16BE(6), start: packet.readUInt16BE(12) });
    const id = packet.readUInt16BE(4);
    const opcode = packet.readUInt16BE(6);
    const start = packet.readUInt16BE(12);
    if (address === '169.254.198.2' && opcode === 0x3000) return dvsAnswers && start === 1 ? rxPage(rx, { messageId: id }) : null;
    if (address === '169.254.184.138' && consoleVia && bindAddress !== consoleVia) return null;
    if (address === '169.254.184.138' && opcode === 0x2000) return start === 1 ? txInfoPage(tx, { messageId: id }) : null;
    if (address === '169.254.184.138' && opcode === 0x2010) return start === 1 ? txNamesPage(tx, { messageId: id }) : null;
    return null;
  };
  return { sent, dnsSd, query, localAddresses: () => ['192.168.1.20', '169.254.198.2'] };
}

test('finds the Mac’s soundcard and the console card over Bonjour, then reads the routing', async () => {
  const net = fakeNetwork();
  const logs = [];
  const routing = new DanteRouting({ ...net, log: (l) => logs.push(l) });
  let changes = 0;
  routing.on('change', () => changes++);
  const r = await routing.refresh();
  assert.equal(r.self, 'Green-macmini');
  assert.equal(r.console, DLIVE);
  assert.equal(r.txToRx.get(36), 61);
  assert.equal(changes, 1);
  assert.match(logs.join('\n'), /moved: 36→61, 40→36, 126→62/);
  // Only reads, sent from the Mac's Dante address, to the advertised ports.
  assert.ok(net.sent.every((s) => [0x3000, 0x2000, 0x2010].includes(s.opcode)));
  assert.ok(net.sent.every((s) => s.bindAddress === '169.254.198.2'));
  assert.ok(net.sent.some((s) => s.address === '169.254.198.2' && s.port === 4441));
  // The same routing again is not a change.
  await routing.refresh();
  assert.equal(changes, 1);
  assert.equal(routing.status().state, 'read');
});

test('when the soundcard does not answer, routing stays unknown and says why', async () => {
  const routing = new DanteRouting({ ...fakeNetwork({ dvsAnswers: false }) });
  assert.equal(await routing.refresh(), null);
  assert.equal(routing.routing(), null);
  assert.deepEqual(routing.status(), { state: 'unavailable', message: 'the Dante Virtual Soundcard did not answer' });
});

test('a routing read once is kept when a later refresh fails', async () => {
  const net = fakeNetwork();
  const routing = new DanteRouting({ ...net });
  await routing.refresh();
  routing.opts.query = async () => null;
  await routing.refresh();
  assert.equal(routing.routing().txToRx.get(36), 61);
});

test('names that mostly do not match are treated as a misread', async () => {
  const routing = new DanteRouting({ ...fakeNetwork({ tx: [{ tx: 1, name: 'something else' }] }) });
  assert.equal(await routing.refresh(), null);
  assert.match(routing.status().message, /matched by name/);
});

test('no soundcard on this Mac', async () => {
  const net = fakeNetwork();
  const routing = new DanteRouting({ ...net, localAddresses: () => ['10.0.0.5'] });
  assert.equal(await routing.refresh(), null);
  assert.match(routing.status().message, /not on the Dante network/);
});

test('reaches the console through whichever of the Mac’s interfaces gets there', async () => {
  // dLive Green: en6 (169.254.23.71) only sees the Mac itself; en0 (169.254.198.2) reaches the dLive.
  const net = fakeNetwork({ consoleVia: '169.254.198.2' });
  const routing = new DanteRouting({ ...net, localAddresses: () => ['169.254.23.71', '169.254.198.2'] });
  const r = await routing.refresh();
  assert.equal(r?.txToRx.get(36), 61);
  const consoleQueries = net.sent.filter((q) => q.address === '169.254.184.138');
  assert.equal(consoleQueries[0].bindAddress, '169.254.23.71');
  assert.equal(consoleQueries.at(-1).bindAddress, '169.254.198.2');
});

test('after a failed read it tries again soon, then settles to the long interval', async () => {
  const net = fakeNetwork({ dvsAnswers: false });
  const routing = new DanteRouting({ ...net, retryMs: 20, refreshMs: 60_000 });
  await routing.start();
  assert.equal(routing.routing(), null);
  // The card answers a moment later (as after a restart).
  routing.opts.query = fakeNetwork().query;
  await new Promise((res) => setTimeout(res, 120));
  routing.stop();
  assert.equal(routing.routing()?.txToRx.get(36), 61);
});
