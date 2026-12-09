// The speech engine behind Comms: Coms Log (https://github.com/connorduckett/coms-log)
// running on this Mac. It listens to audio inputs and writes down what is said; the
// bridge tells it which Dante inputs to listen to and reads its lines over its local
// web API (127.0.0.1 only). The bridge never touches audio itself.
//
// Coms Log API used here (0.2.x): GET / (the page carries a token for changes),
// GET /api/feed?since=<seq>, GET /api/state, GET /api/devices, POST /api/settings.
import { EventEmitter } from 'node:events';

const TOKEN_RE = /"token"\s*:\s*"([^"]+)"/;
const PROMPT = 'Talkback at a live music event. The music director calls cues, song names and solos to the band and the sound crew.';

/** Events: 'state' ({ state: 'ready'|'starting'|'failed', message }), 'lines' ([{ ch, ts, dur, text, kind }]), 'talking' ([channel ids]). */
// Coms Log reports -90 dB for an input with no signal at all.
const SILENCE_DB = -89.9;
export const NO_SIGNAL = 'No signal yet. If this stays after someone talks, allow the microphone for Coms Log on the rig’s Mac (System Settings, Privacy & Security, Microphone) and check the Dante patch';

export class ComsLogEngine extends EventEmitter {
  constructor(options = {}) {
    super();
    this.url = (options.url ?? 'http://127.0.0.1:8770').replace(/\/+$/, '');
    // Which audio device carries the console's channels (matched against the device name).
    this.deviceMatch = new RegExp(options.device ?? 'dante virtual soundcard|^dvs\\b', 'i');
    this.gateDb = options.gateDb ?? -45;
    this.model = options.model ?? null;
    this.pollMs = options.pollMs ?? 400;
    this.deadAfterMs = options.deadAfterMs ?? 30 * 1000;
    this.retryMs = options.retryMs ?? Math.max(this.pollMs, 5000);
    this.fetch = options.fetch ?? globalThis.fetch;
    this.log = options.log ?? (() => {});
    // Says why the engine is not there yet (installing, starting…), when something on this Mac knows.
    this.absentMessage = options.absentMessage ?? (() => null);
    this.token = null;
    this.seq = 0;
    this.wanted = []; // [{ number, name }]
    this.applied = null; // JSON of what the engine was last told
    this.state = { state: 'failed', message: 'Comms is starting' };
    this.talking = '';
    this.channelErrors = {};
    this.busy = false;
    this.lastVerify = 0;
  }

  start() {
    this.timer = setInterval(() => this.#tick(), this.pollMs);
    this.timer.unref?.();
    this.#tick();
  }

  stop() {
    clearInterval(this.timer);
  }

  /** The console inputs to transcribe: [{ number, name }]. Applied now, and again whenever the engine restarts. */
  setChannels(channels) {
    this.wanted = channels.map((c) => ({ number: c.number, name: c.name, dante: c.dante ?? c.number }));
    this.applied = null;
  }

  status() {
    return { ...this.state, url: this.url, channelErrors: { ...this.channelErrors } };
  }

  async #tick() {
    // While Coms Log is not there, look for it every few seconds, not several times a second.
    if (this.busy || Date.now() < (this.retryAt ?? 0)) return;
    this.busy = true;
    try {
      if (!this.token) await this.#signIn();
      if (this.applied === null || Date.now() - this.lastVerify > 15_000) await this.#apply();
      await this.#poll();
    } catch (err) {
      this.retryAt = Date.now() + this.retryMs;
      this.token = null;
      this.applied = null;
      this.#setTalking([]);
      const refused = err?.cause?.code === 'ECONNREFUSED' || /fetch failed|ECONNREFUSED/i.test(String(err?.message));
      this.#setState('failed', refused ? (this.absentMessage() ?? 'Coms Log is not running on the rig’s Mac') : `Coms Log: ${err.message}`);
    } finally {
      this.busy = false;
    }
  }

  async #get(path) {
    const res = await this.fetch(this.url + path, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`${path} answered ${res.status}`);
    return res;
  }

  async #signIn() {
    const html = await (await this.#get('/')).text();
    const token = TOKEN_RE.exec(html)?.[1];
    if (!token) throw new Error('no change token in the page (is something else on this port?)');
    this.token = token;
    this.seq = 0;
    // A new engine (or a restarted one) has heard nothing yet.
    this.heard = false;
    this.deadSince = null;
  }

  // Makes the engine listen to exactly the wanted inputs on the Dante device.
  async #apply() {
    this.lastVerify = Date.now();
    const state = await (await this.#get('/api/state')).json();
    const current = (state.channels ?? []).map((c) => `${c.id}:${c.channel}:${c.device}:${c.enabled !== false}`);
    let device = null;
    if (this.wanted.length) {
      const { devices = [] } = await (await this.#get('/api/devices')).json();
      const needed = Math.max(...this.wanted.map((c) => c.dante));
      device = devices.find((d) => this.deviceMatch.test(d.name) && d.inputs >= needed) ?? null;
      if (!device) {
        this.deviceProblem = devices.some((d) => this.deviceMatch.test(d.name))
          ? `Dante Virtual Soundcard on the rig has fewer than ${needed} inputs`
          : 'Dante Virtual Soundcard was not found on the rig’s Mac';
        this.applied = '';
        return;
      }
    }
    this.deviceProblem = null;
    const channels = this.wanted.map((c) => ({
      id: String(c.number), name: c.name || `Input ${c.number}`, device: device.key, channel: c.dante, gate_db: this.#gateFor(state, c.number), enabled: true,
    }));
    const want = channels.map((c) => `${c.id}:${c.channel}:${c.device}:true`);
    const body = {};
    if (want.join('|') !== current.join('|')) body.channels = channels;
    if (state.settings && state.settings.prompt !== PROMPT) body.prompt = PROMPT;
    if (this.model && state.settings && state.settings.model !== this.model) body.model = this.model;
    if (Object.keys(body).length) {
      const res = await this.fetch(this.url + '/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-comslog-token': this.token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`settings answered ${res.status}`);
      if (body.channels) this.log(`comms: engine now listens to inputs ${channels.map((c) => c.channel).join(', ') || 'none'}`);
    }
    this.applied = want.join('|');
  }

  // A gate someone tuned in Coms Log for this input is kept.
  #gateFor(state, number) {
    const existing = (state.channels ?? []).find((c) => c.id === String(number));
    return typeof existing?.gate_db === 'number' ? existing.gate_db : this.gateDb;
  }

  async #poll() {
    const feed = await (await this.#get(`/api/feed?since=${this.seq}`)).json();
    // A restarted engine counts from zero again.
    if (typeof feed.seq === 'number' && feed.seq < this.seq) {
      this.seq = 0;
      return;
    }
    const items = (feed.items ?? []).filter((i) => typeof i.seq === 'number' && i.seq > this.seq);
    if (items.length) {
      this.seq = Math.max(...items.map((i) => i.seq));
      const lines = items
        .filter((i) => typeof i.text === 'string' && i.text.trim() && /^\d+$/.test(String(i.ch)))
        .map((i) => ({ ch: String(i.ch), ts: i.ts, dur: i.dur ?? null, text: i.text.trim(), kind: i.kind === 'typed' ? 'note' : 'voice' }));
      if (lines.length) this.emit('lines', lines);
    } else if (typeof feed.seq === 'number') {
      this.seq = feed.seq;
    }

    const levels = feed.levels ?? {};
    this.channelErrors = Object.fromEntries(Object.entries(levels).filter(([, v]) => v?.error).map(([k, v]) => [k, v.error]));
    // Every input flat on the floor since the engine started may mean the Mac is giving it
    // no audio at all (microphone not allowed). Say so instead of failing silently.
    const read = Object.entries(levels).filter(([, v]) => typeof v?.level === 'number');
    // A mic that is switched off is also flat on the floor, so this only counts until the
    // engine has heard something once: after that, silence is just nobody talking.
    if (read.some(([, v]) => v.level > SILENCE_DB) || (typeof feed.seq === 'number' && feed.seq > 0)) this.heard = true;
    const dead = !this.heard && read.length > 0 && read.every(([, v]) => v.level <= SILENCE_DB);
    if (!dead) this.deadSince = null;
    else this.deadSince ??= Date.now();
    if (dead && Date.now() - this.deadSince >= this.deadAfterMs) {
      for (const [k] of read) this.channelErrors[k] ??= NO_SIGNAL;
    }
    this.#setTalking(Object.entries(levels).filter(([, v]) => v?.speaking).map(([k]) => k));

    const engine = feed.engine ?? {};
    if (this.deviceProblem) this.#setState('failed', this.deviceProblem);
    else if (engine.state === 'ready') this.#setState('ready', null);
    else if (engine.state === 'error') this.#setState('failed', engine.error ?? 'The speech engine could not start');
    else this.#setState('starting', typeof engine.state === 'string' ? engine.state : null);
  }

  #setState(state, message) {
    if (this.state.state === state && this.state.message === message) return;
    this.state = { state, message };
    this.log(`comms: engine ${state}${message ? ` (${message})` : ''}`);
    this.emit('state', this.state);
  }

  #setTalking(ids) {
    const key = ids.slice().sort().join(',');
    if (key === this.talking) return;
    this.talking = key;
    this.emit('talking', ids);
  }
}

/** A pretend engine for `--driver fake`, tests and trying the app without a rig: it "hears" a short show conversation on whichever inputs are switched on. */
export class FakeCommsEngine extends EventEmitter {
  constructor({ paceMs = 2500, script = FAKE_SCRIPT } = {}) {
    super();
    this.paceMs = paceMs;
    this.script = script;
    this.wanted = [];
    this.state = { state: 'ready', message: null };
    this.step = 0;
  }

  start() {
    if (!this.paceMs) return;
    this.timer = setInterval(() => this.#say(), this.paceMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  setChannels(channels) {
    this.wanted = channels.map((c) => c.number);
    this.wantedDante = channels.map((c) => c.dante ?? c.number);
  }

  status() {
    return { ...this.state, url: null, channelErrors: {} };
  }

  /** Says one line now on a console input (tests). */
  say(number, text) {
    this.emit('lines', [{ ch: String(number), ts: Date.now() / 1000, dur: 2, text, kind: 'voice' }]);
  }

  #say() {
    if (!this.wanted.length) return;
    const text = this.script[this.step % this.script.length];
    const number = this.wanted[this.step % this.wanted.length];
    this.step++;
    this.emit('talking', [String(number)]);
    setTimeout(() => {
      this.emit('talking', []);
      this.say(number, text);
    }, Math.min(1200, this.paceMs / 2)).unref?.();
  }
}

const FAKE_SCRIPT = [
  'Going straight into September, no talking. Same key.',
  'Planner wants first dance moved up after this one.',
  'Copy. Band, first dance is next, standby.',
  'Sax, take the solo after the bridge.',
  'Can I get the couple’s names again?',
  'Short ending. Standby for the hit. And go.',
];
