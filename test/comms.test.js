import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachWebSockets } from '../src/wsServer.js';
import { Bridge } from '../src/bridge.js';
import { Comms } from '../src/comms.js';
import { ComsLogEngine, FakeCommsEngine } from '../src/commsEngine.js';
import { FakeDliveDriver } from '../src/drivers/fakeDlive.js';
import { connectClient, sleep } from './helpers.js';

async function startRig({ commsOptions = {} } = {}) {
  const driver = new FakeDliveDriver({ writeLatencyMs: 1 });
  const engine = new FakeCommsEngine({ paceMs: 0 });
  let comms = null;
  const bridge = new Bridge(driver, { onConsoleLayout: () => comms?.consoleChanged() });
  comms = new Comms(engine, { rigName: 'Test rig', version: '9.9.9', consoleInputs: () => bridge.consoleInputs(), ...commsOptions });
  const server = createServer((req, res) => {
    if (comms.handleHttp(req, res)) return;
    res.writeHead(404).end();
  });
  attachWebSockets(server, { '/v1/mix': (c) => bridge.addConnection(c), '/v1/comms': (c) => comms.addConnection(c) });
  bridge.start();
  await comms.start();
  await driver.connect();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `ws://127.0.0.1:${server.address().port}`;
  const clients = [];
  return {
    base,
    http: `http://127.0.0.1:${server.address().port}`,
    bridge,
    comms,
    driver,
    engine,
    async device(hello = { personId: 'p1', name: 'Pat' }) {
      const c = await connectClient(`${base}/v1/comms`);
      clients.push(c);
      c.send({ type: 'hello', ...hello });
      c.welcome = await c.next('welcome');
      return c;
    },
    async close() {
      for (const c of clients) c.close();
      bridge.stop();
      comms.stop();
      await driver.close();
      await new Promise((r) => server.close(r));
    },
  };
}

test('a device joins Comms and is offered the console inputs', async () => {
  const rig = await startRig();
  try {
    const d = await rig.device();
    assert.equal(d.welcome.protocol, 1);
    assert.equal(d.welcome.rig, 'Test rig');
    assert.equal(d.welcome.bridgeVersion, '9.9.9');
    assert.deepEqual(d.welcome.engine, { state: 'ready', message: null });
    assert.equal(d.welcome.maxChannels, 8);
    assert.equal(d.welcome.inputs.length, 64);
    assert.deepEqual(d.welcome.inputs[14], { ch: 15, name: 'MC', color: 'blue' });
    assert.deepEqual(d.welcome.channels, []);
    assert.deepEqual(d.welcome.lines, []);
  } finally {
    await rig.close();
  }
});

test('anyone can choose the inputs; everyone sees the change and its lines', async () => {
  const rig = await startRig();
  try {
    const a = await rig.device({ personId: 'a', name: 'Ana' });
    const b = await rig.device({ personId: 'b', name: 'Ben' });
    a.send({ type: 'channels.set', inputs: [15, 12, 15] });
    for (const d of [a, b]) {
      const m = await d.next('channels');
      assert.deepEqual(m.channels.map((c) => [c.id, c.name, c.color]), [['12', 'Sax', 'white'], ['15', 'MC', 'blue']]);
    }
    assert.deepEqual(rig.engine.wanted, [12, 15]);

    rig.engine.emit('talking', ['15', '3']);
    assert.deepEqual((await b.next('talking')).channels, ['15'], 'only inputs that are on');

    rig.engine.say(15, 'Sax, take the solo');
    rig.engine.say(3, 'not switched on');
    const line = (await b.next('line')).line;
    assert.equal(line.ch, '15');
    assert.equal(line.text, 'Sax, take the solo');
    assert.equal(line.kind, 'voice');
    await sleep(50);
    assert.equal(rig.comms.lines.length, 1, 'a line from an input that is off is dropped');

    // A device that joins later gets the log so far.
    const late = await rig.device({ personId: 'c' });
    assert.equal(late.welcome.lines.length, 1);
    assert.deepEqual(late.welcome.channels.map((c) => c.id), ['12', '15']);
  } finally {
    await rig.close();
  }
});

test('a typed note reaches everyone with its author and sender session', async () => {
  const rig = await startRig();
  try {
    const a = await rig.device({ personId: 'a', name: 'Ana' });
    const b = await rig.device({ personId: 'b', name: 'Ben' });
    a.send({ type: 'note', text: '  More click please  ' });
    const m = await b.next('line');
    assert.equal(m.line.kind, 'note');
    assert.equal(m.line.text, 'More click please');
    assert.equal(m.line.author, 'Ana');
    assert.equal(m.session, a.welcome.session);
  } finally {
    await rig.close();
  }
});

test('the rig code, the channel limit and unknown inputs are enforced', async () => {
  const rig = await startRig({ commsOptions: { sharedToken: 'green', maxChannels: 2 } });
  try {
    const stranger = await connectClient(`${rig.base}/v1/comms`);
    stranger.send({ type: 'hello', personId: 'x' });
    assert.equal((await stranger.next('error')).code, 'unauthorized');

    const d = await rig.device({ personId: 'a', token: 'green' });
    d.send({ type: 'channels.set', inputs: [1, 2, 3] });
    assert.equal((await d.next('error')).code, 'too_many');
    d.send({ type: 'channels.set', inputs: [2, 999, 0, 'x'] });
    assert.deepEqual((await d.next('channels')).channels.map((c) => c.id), ['2']);
  } finally {
    await rig.close();
  }
});

test('a rename on the desk reaches Comms, and the choice survives a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comms-'));
  const storeFile = join(dir, 'comms.json');
  try {
    let rig = await startRig({ commsOptions: { storeFile } });
    const d = await rig.device();
    d.send({ type: 'channels.set', inputs: [15] });
    await d.next('channels');
    rig.driver.emit('layout', { channels: [{ ch: 14, name: 'MD TB' }] });
    assert.equal((await d.next('channels')).channels[0].name, 'MD TB');
    await sleep(50);
    assert.deepEqual(JSON.parse(await readFile(storeFile, 'utf8')), { inputs: [15], by: 'console' });
    await rig.close();

    rig = await startRig({ commsOptions: { storeFile } });
    const again = await rig.device();
    assert.deepEqual(again.welcome.channels.map((c) => c.id), ['15']);
    assert.deepEqual(rig.engine.wanted, [15]);
    await rig.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the mix endpoint still works next to Comms, and other paths are refused', async () => {
  const rig = await startRig();
  try {
    const phone = await connectClient(`${rig.base}/v1/mix`);
    phone.send({ type: 'hello', personId: 'p', bus: 0 });
    assert.equal((await phone.next('welcome')).rig, 'Downbeat rig');
    phone.close();
    await assert.rejects(connectClient(`${rig.base}/v1/nope`));
  } finally {
    await rig.close();
  }
});

// --- the Coms Log client ------------------------------------------------------

/** A pretend Coms Log web API (the parts the bridge uses). */
async function startComsLog({ devices = [{ key: 'Dante Virtual Soundcard|Core Audio', name: 'Dante Virtual Soundcard', hostapi: 'Core Audio', inputs: 64 }] } = {}) {
  const fake = { token: 'tok-1', seq: 0, items: [], channels: [], settings: { prompt: 'old', model: 'base.en' }, engine: { state: 'ready', error: null }, levels: {}, posts: [], gates: [], devices };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (body, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<script>window.BOOT=${JSON.stringify({ token: fake.token, version: '0.2.2', local: true })};</script>`);
    }
    if (url.pathname === '/api/state') return json({ channels: fake.channels, settings: fake.settings });
    if (url.pathname === '/api/devices') return json({ devices: fake.devices, error: null });
    if (url.pathname === '/api/feed') {
      const since = Number(url.searchParams.get('since') ?? 0);
      return json({ items: fake.items.filter((i) => i.seq > since), seq: fake.seq, levels: fake.levels, engine: fake.engine });
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      if (req.headers['x-comslog-token'] !== fake.token) return json({ error: 'no' }, 403);
      let body = '';
      req.on('data', (c) => (body += c));
      return req.on('end', () => {
        const b = JSON.parse(body);
        fake.posts.push(b);
        if (b.channels) fake.channels = b.channels;
        Object.assign(fake.settings, Object.fromEntries(Object.entries(b).filter(([k]) => k !== 'channels')));
        json({ ok: true });
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/gate') {
      let body = '';
      req.on('data', (c) => (body += c));
      return req.on('end', () => {
        const b = JSON.parse(body);
        fake.gates.push(b);
        fake.channels.find((c) => c.id === b.ch).gate_db = b.gate_db;
        json({ ok: true });
      });
    }
    json({ error: 'not found' }, 404);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.say = (ch, text, kind = 'voice') => fake.items.push({ seq: ++fake.seq, ch: String(ch), ts: 1_800_000_000 + fake.seq, dur: 1.5, text, kind });
  fake.close = () => new Promise((r) => server.close(r));
  return fake;
}

async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(15);
  }
  assert.fail('timed out waiting');
}

test('the engine client points Coms Log at the Dante inputs and relays its lines', async () => {
  const cl = await startComsLog();
  const engine = new ComsLogEngine({ url: cl.url, pollMs: 20, retryMs: 20 });
  const lines = [];
  const talking = [];
  engine.on('lines', (l) => lines.push(...l));
  engine.on('talking', (t) => talking.push(t));
  try {
    cl.say(33, 'said before the bridge started');
    engine.setChannels([{ number: 33, name: 'MD TB' }, { number: 36, name: 'Prod.TB' }]);
    engine.start();
    await until(() => cl.channels.length === 2);
    assert.deepEqual(
      cl.channels.map((c) => [c.id, c.name, c.device, c.channel, c.enabled]),
      [['33', 'MD TB', 'Dante Virtual Soundcard|Core Audio', 33, true], ['36', 'Prod.TB', 'Dante Virtual Soundcard|Core Audio', 36, true]],
    );
    assert.match(cl.settings.prompt, /music director/);
    await until(() => engine.status().state === 'ready');
    await until(() => lines.length === 1);

    cl.levels = { 33: { level: -20, speaking: true, error: null }, 36: { level: -70, speaking: false, error: 'no audio yet' } };
    await until(() => talking.at(-1)?.join() === '33');
    assert.deepEqual(engine.status().channelErrors, { 36: 'no audio yet' });

    cl.say(33, ' Sax, take the solo ');
    cl.say('ch-abc', 'a channel someone made by hand in Coms Log');
    await until(() => lines.length === 2);
    assert.deepEqual(lines[1], { ch: '33', ts: 1_800_000_002, dur: 1.5, text: 'Sax, take the solo', kind: 'voice' });

    // Nothing is posted again while Coms Log already matches.
    const posts = cl.posts.length;
    await sleep(120);
    assert.equal(cl.posts.length, posts);

    // Coms Log restarted: new token, count starts over. The bridge signs in again and keeps relaying.
    cl.token = 'tok-2';
    cl.seq = 0;
    cl.items = [];
    cl.channels = [];
    engine.setChannels([{ number: 33, name: 'MD TB' }]);
    await until(() => cl.channels.length === 1);
    cl.say(33, 'after the restart');
    await until(() => lines.at(-1)?.text === 'after the restart');
  } finally {
    engine.stop();
    await cl.close();
  }
});

test('the engine client says plainly when Dante or Coms Log is missing', async () => {
  const cl = await startComsLog({ devices: [{ key: 'MacBook Mic|Core Audio', name: 'MacBook Pro Microphone', hostapi: 'Core Audio', inputs: 1 }] });
  const engine = new ComsLogEngine({ url: cl.url, pollMs: 20, retryMs: 20 });
  try {
    engine.setChannels([{ number: 33, name: 'MD TB' }]);
    engine.start();
    await until(() => /Dante Virtual Soundcard was not found/.test(engine.status().message ?? ''));
    assert.equal(engine.status().state, 'failed');
    assert.equal(cl.channels.length, 0, 'never points Coms Log at some other microphone');
  } finally {
    engine.stop();
    await cl.close();
  }
  const gone = new ComsLogEngine({ url: cl.url, pollMs: 20, retryMs: 20 });
  try {
    gone.start();
    await until(() => /not running/.test(gone.status().message ?? ''));
  } finally {
    gone.stop();
  }
});

test('the rig status summary follows the engine and the chosen inputs, and says when they change', async () => {
  let changes = 0;
  const rig = await startRig({ commsOptions: { engineVersion: () => '0.2.2-downbeat.1', onChange: () => changes++ } });
  try {
    const a = await rig.device({ personId: 'a', name: 'Ana' });
    const before = changes;
    a.send({ type: 'channels.set', inputs: [12, 15] });
    await a.next('channels');
    assert.equal(changes, before + 1);
    const s = rig.comms.summary();
    assert.equal(s.state, rig.engine.status().state);
    assert.equal(s.engineVersion, '0.2.2-downbeat.1');
    assert.deepEqual(s.channels, [{ input: 12, name: 'Sax', error: null }, { input: 15, name: 'MC', error: null }]);

    // A line landing is not a change worth a check-in.
    rig.engine.say(15, 'Sax, take the solo');
    await a.next('line');
    assert.equal(changes, before + 1);
    assert.equal(rig.comms.summary().lines, 1);
  } finally {
    await rig.close();
  }
});

test('inputs flat on the floor since the engine started are called out, until something is heard', async () => {
  const cl = await startComsLog();
  const engine = new ComsLogEngine({ url: cl.url, pollMs: 20, retryMs: 20, deadAfterMs: 80 });
  try {
    engine.setChannels([{ number: 33, name: 'MD TB' }]);
    engine.start();
    cl.levels = { 33: { level: -90, speaking: false, error: null } };
    await until(() => engine.status().state === 'ready');
    assert.deepEqual(engine.status().channelErrors, {}, 'not straight away');
    await until(() => /allow the microphone/.test(engine.status().channelErrors[33] ?? ''));

    // Real audio, however quiet, clears it.
    cl.levels = { 33: { level: -62.5, speaking: false, error: null } };
    await until(() => engine.status().channelErrors[33] === undefined);

    // Once something has been heard, a silent input is just a mic that is off: no warning.
    cl.levels = { 33: { level: -90, speaking: false, error: null } };
    await sleep(250);
    assert.equal(engine.status().channelErrors[33], undefined);
  } finally {
    engine.stop();
    await cl.close();
  }
});

test('the megaphone pushes one input and its holder\'s notes to everyone, one holder at a time', async () => {
  const rig = await startRig();
  try {
    const a = await rig.device({ personId: 'a', name: 'Ana' });
    const b = await rig.device({ personId: 'b', name: 'Ben' });
    assert.deepEqual(a.welcome.features, ['megaphone', 'watch', 'users']);
    assert.equal(a.welcome.megaphone, null);
    a.send({ type: 'channels.set', inputs: [12] });
    await a.next('channels');
    await b.next('channels');

    // Turning it on for an input that is off switches that input on.
    a.send({ type: 'megaphone.set', on: true, input: 15 });
    assert.deepEqual((await b.next('channels')).channels.map((c) => c.id), ['12', '15']);
    const on = (await b.next('megaphone')).megaphone;
    assert.equal(on.by, 'Ana');
    assert.equal(on.input, '15');
    assert.equal(on.session, a.welcome.session);
    assert.equal((await a.next('megaphone')).megaphone.by, 'Ana');

    rig.engine.say(15, 'Five minutes to doors');
    assert.equal((await b.next('line')).line.push, true);
    rig.engine.say(12, 'not the pushed input');
    assert.equal((await b.next('line')).line.push, undefined);

    a.send({ type: 'note', text: 'Doors are open' });
    assert.equal((await b.next('line')).line.push, true, "the holder's note goes to everyone");
    await sleep(30);
    a.drain('line');
    b.send({ type: 'note', text: 'copy' });
    assert.equal((await a.next('line')).line.push, undefined, "someone else's note is an ordinary one");

    // One at a time; a late joiner sees who has it.
    b.send({ type: 'megaphone.set', on: true, input: 12 });
    assert.equal((await b.next('error')).code, 'megaphone_taken');
    const late = await rig.device({ personId: 'c', name: 'Cy' });
    assert.equal(late.welcome.megaphone.by, 'Ana');

    // Anyone can turn it off, and then take it.
    b.send({ type: 'megaphone.set', on: false });
    assert.equal((await a.next('megaphone')).megaphone, null);
    b.send({ type: 'megaphone.set', on: true, input: 12 });
    assert.equal((await a.next('megaphone')).megaphone.by, 'Ben');

    // It ends when its holder leaves.
    b.close();
    assert.equal((await a.next('megaphone')).megaphone, null);
    a.drain('line');
    rig.engine.say(12, 'after the megaphone');
    assert.equal((await a.next('line')).line.push, undefined);
  } finally {
    await rig.close();
  }
});

test('switching the pushed input off ends the megaphone', async () => {
  const rig = await startRig();
  try {
    const a = await rig.device({ personId: 'a', name: 'Ana' });
    a.send({ type: 'megaphone.set', on: true, input: 15 });
    assert.equal((await a.next('megaphone')).megaphone.input, '15');
    a.send({ type: 'channels.set', inputs: [12] });
    assert.equal((await a.next('megaphone')).megaphone, null);
    a.send({ type: 'megaphone.set', on: true, input: 99 });
    assert.equal((await a.next('error')).code, 'bad_message');
  } finally {
    await rig.close();
  }
});

test('inputs are listed by console number and heard on the Dante channel the console sends them to', async () => {
  // Like Green: channel 15 leaves on Dante 61, channel 12 on Dante 12, channel 3 is not sent at all.
  let patch = new Map([[12, 12], [15, 61], [9, 70]]);
  const rig = await startRig({ commsOptions: { dantePatch: () => patch } });
  try {
    const a = await rig.device({ personId: 'a', name: 'Ana' });
    assert.deepEqual(a.welcome.inputs.map((i) => i.ch), [12, 15], 'only inputs that reach this Mac (Dante 1 to 64)');

    a.send({ type: 'channels.set', inputs: [3, 12, 15] });
    assert.deepEqual((await a.next('channels')).channels.map((c) => [c.id, c.name]), [['12', 'Sax'], ['15', 'MC']]);
    assert.deepEqual(rig.engine.wanted, [12, 15], 'the engine keeps the console numbers as ids');
    assert.deepEqual(rig.engine.wantedDante, [12, 61], 'and listens on the Dante channels');

    rig.engine.say(15, 'Speeches in four minutes');
    const line = (await a.next('line')).line;
    assert.equal(line.ch, '15');

    // Repatched on the desk: the engine follows.
    patch = new Map([[12, 12], [15, 20]]);
    rig.comms.consoleChanged();
    assert.deepEqual(rig.engine.wantedDante, [12, 20]);
  } finally {
    await rig.close();
  }
});

test('a choice saved as Dante numbers becomes console numbers once the patch is known', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comms-'));
  const storeFile = join(dir, 'comms.json');
  await writeFile(storeFile, JSON.stringify({ inputs: [12, 61] }));
  // Dante 61 is fed by console channel 15.
  const rig = await startRig({ commsOptions: { storeFile, dantePatch: () => new Map([[12, 12], [15, 61]]) } });
  try {
    rig.comms.consoleChanged();
    const a = await rig.device({ personId: 'a', name: 'Ana' });
    assert.deepEqual(a.welcome.channels.map((c) => [c.id, c.name]), [['12', 'Sax'], ['15', 'MC']]);
    assert.deepEqual(rig.engine.wantedDante, [12, 61], 'still the same audio');
    await sleep(50);
    assert.deepEqual(JSON.parse(await readFile(storeFile, 'utf8')), { inputs: [12, 15], by: 'console' });
  } finally {
    await rig.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the watch reads the log over plain HTTP, waiting for the next line', async () => {
  const rig = await startRig();
  try {
    const a = await rig.device();
    a.send({ type: 'channels.set', inputs: [15] });
    await a.next('channels');
    rig.engine.say(15, 'Five minutes to doors');
    await a.next('line');

    const first = await (await fetch(`${rig.http}/v1/comms/feed`)).json();
    assert.equal(first.rig, 'Test rig');
    assert.deepEqual(first.lines.map((l) => l.text), ['Five minutes to doors']);
    assert.deepEqual(first.channels.map((c) => c.id), ['15']);

    // Nothing newer yet: the request is held until the next line arrives.
    const started = Date.now();
    const waiting = fetch(`${rig.http}/v1/comms/feed?after=${first.latest}&wait=10`).then((r) => r.json());
    await sleep(100);
    rig.engine.say(15, 'Standby for walk-in');
    const next = await waiting;
    assert.ok(Date.now() - started < 5000);
    assert.deepEqual(next.lines.map((l) => l.text), ['Standby for walk-in']);
    assert.equal(next.latest, next.lines[0].id);

    // With nothing new, a short wait comes back empty.
    const empty = await (await fetch(`${rig.http}/v1/comms/feed?after=${next.latest}&wait=0.2`)).json();
    assert.deepEqual(empty.lines, []);
  } finally {
    await rig.close();
  }
});

test('a note sent from the watch reaches every device', async () => {
  const rig = await startRig();
  try {
    const a = await rig.device();
    const res = await fetch(`${rig.http}/v1/comms/note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personId: 'd1', name: 'Diego', text: "  Bride's five minutes late, hold the intro  " }),
    });
    assert.equal(res.status, 200);
    const sent = await res.json();
    assert.equal(sent.line.text, "Bride's five minutes late, hold the intro");
    const seen = await a.next('line');
    assert.equal(seen.line.author, 'Diego');
    assert.equal(seen.line.kind, 'note');
    assert.equal(seen.line.from, 'watch');

    const empty = await fetch(`${rig.http}/v1/comms/note`, { method: 'POST', body: JSON.stringify({ personId: 'd1', text: '   ' }) });
    assert.equal(empty.status, 400);
    const unknown = await fetch(`${rig.http}/v1/comms/nope`);
    assert.equal(unknown.status, 404);
  } finally {
    await rig.close();
  }
});

test('the watch needs the rig token when the rig has one', async () => {
  const rig = await startRig({ commsOptions: { sharedToken: 'green' } });
  try {
    assert.equal((await fetch(`${rig.http}/v1/comms/feed`)).status, 401);
    const ok = await fetch(`${rig.http}/v1/comms/feed`, { headers: { 'x-rig-token': 'green' } });
    assert.equal(ok.status, 200);
  } finally {
    await rig.close();
  }
});

const EVENT = 'event-1';
const musician = (personId, name, extra = {}) => ({ personId, name, event: EVENT, banner: false, ...extra });

test('production turns musicians on and off, and each device is told with the mics to show', async () => {
  const rig = await startRig();
  try {
    const prod = await rig.device({ personId: 'prod', name: 'Prod', event: EVENT, banner: false });
    prod.send({ type: 'users.watch', event: EVENT });
    await prod.next('users');
    const sax = await rig.device(musician('sax', 'Casey'));
    const list = await prod.next('users');
    assert.deepEqual(list.users.find((u) => u.ids.includes('sax')), { ids: ['sax'], name: 'Casey', connected: true, canSwitch: true, on: false });

    prod.send({ type: 'users.set', event: EVENT, people: ['sax', 'bass'], on: true, mics: ['33'] });
    const told = await sax.next('banner');
    assert.equal(told.on, true);
    assert.deepEqual(told.mics, ['33']);
    const after = await prod.next('users');
    assert.deepEqual(after.mics, ['33']);
    const bass = after.users.find((u) => u.ids.includes('bass'));
    assert.equal(bass.connected, false);
    assert.equal(bass.on, true);

    // Someone set before they arrived gets it as they join.
    const late = await rig.device(musician('bass', 'Morgan'));
    assert.equal((await late.next('banner')).on, true);

    // Changing the mics reaches everyone already set, without changing who is on.
    prod.send({ type: 'users.set', event: EVENT, people: ['bass'], on: false });
    assert.equal((await late.next('banner')).on, false);
    prod.send({ type: 'users.set', event: EVENT, mics: ['33', '36'] });
    const a = await sax.next('banner');
    assert.deepEqual([a.on, a.mics], [true, ['33', '36']]);
    assert.equal((await late.next('banner')).on, false);
  } finally {
    await rig.close();
  }
});

test("a musician's own switch wins, on the rig or while away", async () => {
  const rig = await startRig();
  try {
    const prod = await rig.device({ personId: 'prod', name: 'Prod', event: EVENT, banner: false });
    const sax = await rig.device(musician('sax', 'Casey'));
    prod.send({ type: 'users.watch', event: EVENT });
    prod.send({ type: 'users.set', event: EVENT, people: ['sax'], on: true });
    await sax.next('banner');
    sax.send({ type: 'banner.set', on: false });
    const back = await sax.next('banner');
    assert.equal(back.on, false);
    await sleep(30);
    assert.equal(prod.drain('users').at(-1).users.find((u) => u.ids.includes('sax')).on, false);

    // Turned on again while off the rig: it knew the last setting, so its own choice is newer.
    sax.close();
    const again = await rig.device(musician('sax', 'Casey', { banner: true, bannerRev: back.rev }));
    assert.equal((await again.next('banner')).on, true);

    // Production changed it while they were away: production's choice is newer.
    again.close();
    prod.send({ type: 'users.set', event: EVENT, people: ['sax'], on: false });
    await sleep(30);
    const third = await rig.device(musician('sax', 'Casey', { banner: true, bannerRev: back.rev }));
    assert.equal((await third.next('banner')).on, false);
  } finally {
    await rig.close();
  }
});

test('a setting belongs to its event, and a device too old to be switched is left alone', async () => {
  const rig = await startRig();
  try {
    const prod = await rig.device({ personId: 'prod', name: 'Prod', event: EVENT, banner: false });
    const other = await rig.device(musician('sax', 'Casey', { event: 'event-2' }));
    const old = await rig.device({ personId: 'drums', name: 'Sam' });
    prod.send({ type: 'users.set', event: EVENT, people: ['sax', 'drums'], on: true });
    prod.send({ type: 'users.watch', event: EVENT });
    const { users } = await prod.next('users');
    const by = (id) => users.find((u) => u.ids.includes(id));
    assert.equal(by('sax').connected, false);
    assert.deepEqual([by('drums').connected, by('drums').canSwitch], [true, false]);
    await sleep(30);
    assert.equal(other.drain('banner').length, 0);
    assert.equal(old.drain('banner').length, 0);
  } finally {
    await rig.close();
  }
});

test('user settings survive a bridge restart, next to the chosen inputs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'comms-users-'));
  const storeFile = join(dir, 'comms.json');
  try {
    const first = await startRig({ commsOptions: { storeFile } });
    const prod = await first.device({ personId: 'prod', name: 'Prod', event: EVENT, banner: false });
    prod.send({ type: 'channels.set', inputs: [12] });
    await prod.next('channels');
    prod.send({ type: 'users.set', event: EVENT, people: ['sax'], on: true, mics: ['12'] });
    await sleep(60);
    await first.close();
    const second = await startRig({ commsOptions: { storeFile } });
    try {
      const sax = await second.device(musician('sax', 'Casey'));
      assert.deepEqual(sax.welcome.channels.map((c) => c.id), ['12']);
      const told = await sax.next('banner');
      assert.deepEqual([told.on, told.mics], [true, ['12']]);
    } finally {
      await second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bad user messages are refused', async () => {
  const rig = await startRig();
  try {
    const d = await rig.device();
    d.send({ type: 'users.set', people: ['x'], on: true });
    assert.equal((await d.next('error')).code, 'bad_message');
    d.send({ type: 'users.set', event: EVENT, people: ['x'] });
    assert.equal((await d.next('error')).code, 'bad_message');
    d.send({ type: 'banner.set', on: 'yes' });
    assert.equal((await d.next('error')).code, 'bad_message');
  } finally {
    await rig.close();
  }
});

test('a person known by two ids is one person, however the ids are written', async () => {
  const rig = await startRig();
  try {
    const prod = await rig.device({ personId: 'prod', name: 'Prod', event: EVENT, banner: false });
    prod.send({ type: 'users.set', event: EVENT, people: ['AB-12', 'cd34'], on: true });
    const sax = await rig.device(musician('zz-9', 'Casey', { ids: ['ab12'] }));
    assert.equal((await sax.next('banner')).on, true);
    prod.send({ type: 'users.watch', event: EVENT });
    const { users } = await prod.next('users');
    const casey = users.filter((u) => u.ids.includes('ab12'));
    assert.equal(casey.length, 1);
    assert.deepEqual([casey[0].ids, casey[0].on], [['zz9', 'ab12'], true]);
    sax.send({ type: 'banner.set', on: false });
    assert.equal((await sax.next('banner')).on, false);
  } finally {
    await rig.close();
  }
});

test('every device of one person follows, whichever id was switched or changed its mind offline', async () => {
  const rig = await startRig();
  try {
    const prod = await rig.device({ personId: 'prod', name: 'Prod', event: EVENT, banner: false });
    const phone = await rig.device(musician('a', 'Casey', { ids: ['alias'] }));
    const ipad = await rig.device(musician('a', 'Casey'));
    prod.send({ type: 'users.set', event: EVENT, people: ['alias'], on: true });
    const { rev } = await phone.next('banner');
    assert.equal((await ipad.next('banner')).on, true);

    phone.close();
    await sleep(30);
    await rig.device(musician('a', 'Casey', { ids: ['alias'], banner: false, bannerRev: rev }));
    assert.equal((await ipad.next('banner')).on, false);
  } finally {
    await rig.close();
  }
});

test('the engine client lifts the gate over steady noise and puts it back, keeping hand-set gates', async () => {
  const cl = await startComsLog();
  // Input 36's gate was set by hand in Coms Log.
  cl.channels = [{ id: '36', name: 'Prod.TB', device: 'x', channel: 36, gate_db: -52, enabled: true }];
  const engine = new ComsLogEngine({ url: cl.url, pollMs: 20, retryMs: 20 });
  const level = (id) => cl.channels.find((c) => c.id === id)?.gate_db;
  try {
    engine.setChannels([{ number: 33, name: 'MD TB' }, { number: 36, name: 'Prod.TB' }]);
    engine.start();
    await until(() => cl.channels.length === 2);
    assert.deepEqual([level('33'), level('36')], [-45, -52]);
    // Noise just under the gate: the gate moves up out of its way.
    cl.levels = { 33: { level: -47, speaking: false, error: null }, 36: { level: -90, speaking: false, error: null } };
    await until(() => level('33') > -45, 3000);
    assert.ok(level('33') > -43 && level('33') < -38, `moved to ${level('33')}`);
    assert.equal(level('36'), -52);

    // The bridge restarts: a gate it moved is not taken for one set by hand.
    engine.stop();
    const next = new ComsLogEngine({ url: cl.url, pollMs: 20, retryMs: 20 });
    try {
      next.setChannels([{ number: 33, name: 'MD TB' }, { number: 36, name: 'Prod.TB' }]);
      cl.levels[33].level = -90;
      next.start();
      await until(() => level('33') === -45, 9000);
      assert.equal(level('36'), -52);
    } finally {
      next.stop();
    }
  } finally {
    engine.stop();
    await cl.close();
  }
});

test('a hand-set gate survives being moved, a new input and a restart; turning the noise part off puts it back', async () => {
  const cl = await startComsLog();
  cl.channels = [{ id: '33', name: 'MD TB', device: 'x', channel: 33, gate_db: -52, enabled: true }];
  const gate = () => cl.channels.find((c) => c.id === '33')?.gate_db;
  const start = (options = {}) => {
    const engine = new ComsLogEngine({ url: cl.url, pollMs: 20, retryMs: 20, ...options });
    engine.setChannels([{ number: 33, name: 'MD TB' }]);
    engine.start();
    return engine;
  };
  let engine = start();
  try {
    await until(() => cl.channels[0].device !== 'x');
    cl.levels = { 33: { level: -47, speaking: false, error: null } };
    await until(() => gate() > -45, 4000);
    cl.levels = {};
    engine.setChannels([{ number: 33, name: 'MD TB' }, { number: 36, name: 'Prod.TB' }]);
    await until(() => cl.channels.length === 2);
    assert.equal(gate(), -52);

    cl.levels = { 33: { level: -47, speaking: false, error: null } };
    await until(() => gate() > -45, 4000);
    engine.stop();
    cl.levels = {};
    const off = start({ followNoise: false });
    engine = off;
    off.setChannels([{ number: 33, name: 'MD TB' }, { number: 36, name: 'Prod.TB' }]);
    await until(() => gate() === -52);
    cl.levels = { 33: { level: -47, speaking: false, error: null } };
    await sleep(1300);
    assert.equal(gate(), -52);
  } finally {
    engine.stop();
    await cl.close();
  }
});
