// Comms: the rig's talkback channels written out live for phones and iPads
// (PROTOCOL.md → Comms). Devices connect on /v1/comms. The words come from a speech
// engine on this Mac (commsEngine.js); this file decides which console inputs it
// listens to, keeps the running log, and fans lines out to every device.
//
// - Anyone on the rig may choose the inputs (product decision); the choice is saved on
//   the rig and is the same for everyone.
// - Which Dante input on this Mac carries a console input comes from the console's own
//   output patch when the console reports it (options.dantePatch). Rigs differ: on Green,
//   production talkback is channel 36 on the desk and Dante 61. When the patch is not
//   known, console input N is taken to be Dante input N.
// - Inputs are always named and numbered as on the console; only inputs that reach this
//   Mac over Dante are offered.
// - Names and colors always come from the console, never from the engine.
// - The megaphone: one person at a time may push one input (their "Comms Mic") and their
//   typed notes to every device, whatever each device has chosen to show. Those lines carry
//   `push: true`. Anyone may turn it off; it ends when its holder disconnects.
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

export const COMMS_PROTOCOL_VERSION = 1;
const MAX_LINES = 500;
const BACKLOG = 200;

export class Comms {
  /**
   * @param engine  speech engine (ComsLogEngine or FakeCommsEngine)
   * @param options.consoleInputs  () => [{ number, name, color }] from the console, [] while it is offline
   */
  constructor(engine, options = {}) {
    this.engine = engine;
    this.opts = {
      rigName: options.rigName ?? 'Downbeat rig',
      version: options.version ?? null,
      sharedToken: options.sharedToken ?? null,
      consoleInputs: options.consoleInputs ?? (() => []),
      // () => Map(console input number -> Dante input number) or null when not known.
      dantePatch: options.dantePatch ?? (() => null),
      routingNote: options.routingNote ?? (() => null),
      // Dante Virtual Soundcard carries 64 channels at 48 kHz.
      maxInput: options.maxInput ?? 64,
      maxChannels: options.maxChannels ?? 8,
      storeFile: options.storeFile ?? null,
      heartbeatMs: options.heartbeatMs ?? 10_000,
      idleTimeoutMs: options.idleTimeoutMs ?? 35_000,
      log: options.log ?? (() => {}),
      // Rig status page: the engine build this rig runs, and a nudge when Comms changes.
      engineVersion: options.engineVersion ?? null,
      onChange: options.onChange ?? null,
    };
    this.sessions = new Map();
    this.selected = []; // console input numbers, ascending
    this.lines = [];
    this.nextLineId = 1;
    this.talking = [];
    this.lastDeviceAt = 0;
    this.megaphone = null; // { session, by, input } while someone is pushing to everyone
    this.waiters = new Set(); // watch requests held open until a newer line arrives

    engine.on('lines', (lines) => this.#onLines(lines));
    engine.on('talking', (ids) => this.#onTalking(ids));
    engine.on('state', () => {
      this.#broadcast({ type: 'engine', engine: this.#engineWire() });
      this.#changed();
    });
  }

  async start() {
    if (this.opts.storeFile) {
      try {
        const saved = JSON.parse(await readFile(this.opts.storeFile, 'utf8'));
        if (Array.isArray(saved.inputs)) this.selected = this.#clean(saved.inputs);
        // Before 0.8.1 the saved numbers were Dante inputs; see #adoptConsoleNumbers.
        this.savedAsDante = saved.by !== 'console';
      } catch {
        // First run: nothing chosen yet.
      }
    }
    this.#pushToEngine();
    this.engine.start();
    this.heartbeatTimer = setInterval(() => this.#heartbeat(), this.opts.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  stop() {
    clearInterval(this.heartbeatTimer);
    for (const w of [...this.waiters]) this.#answerWaiter(w);
    this.engine.stop();
    for (const s of this.sessions.values()) s.conn.close(1001, 'bridge stopping');
  }

  health() {
    return {
      engine: this.engine.status(),
      inputs: this.selected,
      devices: [...this.sessions.values()].filter((s) => s.personId).map((s) => ({ personId: s.personId, name: s.name })),
      megaphone: this.megaphone ? { by: this.megaphone.by, input: this.megaphone.input } : null,
      lines: this.lines.length,
    };
  }

  /** For the rig status page: is the engine up, and which console inputs it writes out. */
  summary() {
    const { state, message } = this.engine.status();
    return {
      state: ['ready', 'starting'].includes(state) ? state : 'failed',
      message: message ?? this.opts.routingNote() ?? null,
      engineVersion: this.opts.engineVersion?.() ?? null,
      channels: this.#channelState().channels.map((c) => ({ input: Number(c.id), name: c.name, error: c.error })),
      lines: this.lines.length,
    };
  }

  // Tells the rig status check-in when the engine or the chosen channels change
  // (not on every line, and not on a per-channel error coming and going).
  #changed() {
    const s = this.summary();
    const key = JSON.stringify([s.state, s.message, s.channels.map((c) => [c.input, c.name])]);
    if (key === this.summaryKey) return;
    this.summaryKey = key;
    try {
      this.opts.onChange?.();
    } catch { /* the status page must never disturb Comms */ }
  }

  /** True when no device is on Comms and none has been for `ms` (safe to update). */
  isIdle(ms, now = Date.now()) {
    return this.sessions.size === 0 && now - this.lastDeviceAt >= ms;
  }

  /** The console came back, dropped, or a channel was renamed: names and the offered list may have changed. */
  consoleChanged() {
    this.#adoptConsoleNumbers();
    this.#pushToEngine();
    this.#broadcast({ type: 'channels', ...this.#channelState() });
    this.#changed();
  }

  // A choice saved before 0.8.1 lists Dante inputs. Once the console's patch is known, turn
  // it into console inputs (the channel that feeds each of those Dante inputs), once.
  #adoptConsoleNumbers() {
    if (!this.savedAsDante) return;
    const patch = this.opts.dantePatch();
    if (!patch) return;
    this.savedAsDante = false;
    const byDante = new Map([...patch].map(([input, dante]) => [dante, input]));
    const next = this.#clean(this.selected.map((n) => byDante.get(n)).filter(Boolean));
    if (next.join() !== this.selected.join()) this.opts.log(`comms: saved inputs ${this.selected.join(', ')} are console inputs ${next.join(', ') || 'none'} on this rig's Dante patch`);
    this.selected = next;
    this.#save();
  }

  #save() {
    if (this.opts.storeFile) writeFile(this.opts.storeFile, JSON.stringify({ inputs: this.selected, by: 'console' }) + '\n').catch(() => {});
  }

  /** The Dante input that carries a console input, or null when it does not reach this Mac. */
  #danteFor(number, patch = this.opts.dantePatch()) {
    const dante = patch ? patch.get(number) : number;
    return Number.isInteger(dante) && dante >= 1 && dante <= this.opts.maxInput ? dante : null;
  }

  // --- devices -------------------------------------------------------------

  addConnection(conn) {
    const session = { id: randomUUID(), conn, personId: null, name: null };
    this.sessions.set(session.id, session);
    this.lastDeviceAt = Date.now();
    conn.on('message', (text) => this.#onMessage(session, text));
    conn.on('close', () => {
      this.sessions.delete(session.id);
      this.lastDeviceAt = Date.now();
      // The megaphone does not outlive the person holding it.
      if (this.megaphone?.session === session.id) this.#endMegaphone(`${session.name ?? 'its holder'} left`);
    });
  }

  #onMessage(session, text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return this.#error(session, 'bad_json', 'Message was not valid JSON');
    }
    if (!msg || typeof msg.type !== 'string') return this.#error(session, 'bad_message', 'Missing type');
    if (msg.type !== 'hello' && !session.personId) return this.#error(session, 'not_signed_in', 'Send hello first');
    switch (msg.type) {
      case 'hello':
        return this.#hello(session, msg);
      case 'channels.set':
        return this.#setChannels(session, msg);
      case 'note':
        return this.#note(session, msg);
      case 'megaphone.set':
        return this.#setMegaphone(session, msg);
      default:
        return this.#error(session, 'bad_message', `Unknown type ${msg.type}`);
    }
  }

  #hello(session, msg) {
    if (this.opts.sharedToken && msg.token !== this.opts.sharedToken) {
      this.#send(session, { type: 'error', code: 'unauthorized', message: 'Wrong rig token' });
      return session.conn.close(4001, 'unauthorized');
    }
    if (typeof msg.personId !== 'string' || !msg.personId) return this.#error(session, 'bad_message', 'personId is required');
    session.personId = msg.personId;
    session.name = typeof msg.name === 'string' ? msg.name.slice(0, 80) : null;
    this.#send(session, {
      type: 'welcome',
      protocol: COMMS_PROTOCOL_VERSION,
      bridgeVersion: this.opts.version,
      session: session.id,
      rig: this.opts.rigName,
      engine: this.#engineWire(),
      maxChannels: this.opts.maxChannels,
      features: ['megaphone', 'watch'],
      megaphone: this.megaphone,
      ...this.#channelState(),
      lines: this.lines.slice(-BACKLOG),
    });
    if (this.talking.length) this.#send(session, { type: 'talking', channels: this.talking });
    this.opts.log(`comms: ${session.name ?? session.personId} joined`);
  }

  #setChannels(session, msg) {
    if (!Array.isArray(msg.inputs)) return this.#error(session, 'bad_message', 'inputs must be a list of console input numbers');
    const offered = new Set(this.#offered().map((i) => i.number));
    if (offered.size === 0) return this.#error(session, 'console_offline', 'The console is not connected, so there are no channels to choose');
    const next = this.#clean(msg.inputs).filter((n) => offered.has(n));
    if (next.length > this.opts.maxChannels) return this.#error(session, 'too_many', `At most ${this.opts.maxChannels} channels can be on`);
    this.selected = next;
    this.opts.log(`comms: ${session.name ?? session.personId} set inputs to ${next.join(', ') || 'none'}`);
    // Switching the pushed input off ends the push.
    if (this.megaphone && !next.includes(Number(this.megaphone.input))) this.#endMegaphone('its input was switched off');
    this.#save();
    this.#pushToEngine();
    this.#broadcast({ type: 'channels', ...this.#channelState() });
    this.#changed();
  }

  #note(session, msg) {
    const text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 280) : '';
    if (!text) return this.#error(session, 'bad_message', 'A note needs text');
    const line = { id: this.nextLineId++, ch: 'note', ts: Date.now() / 1000, text, kind: 'note', author: session.name ?? 'Someone' };
    // The megaphone's holder types to everyone.
    if (this.megaphone?.session === session.id) line.push = true;
    this.#keep(line);
    this.#broadcast({ type: 'line', line, session: session.id });
  }

  // --- the watch (plain HTTP) -----------------------------------------------
  //
  // watchOS does not let an ordinary app hold a WebSocket open, so the Apple Watch reads
  // the log by asking for lines newer than the last one it has (held open up to `wait`
  // seconds until one arrives) and sends dictated notes with a POST.
  //   GET  /v1/comms/feed?after=<line id>&wait=<seconds>
  //   POST /v1/comms/note   { personId, name, text }
  // Both take the rig token in `x-rig-token` when the rig has one.

  /** Answers a request under /v1/comms/. Returns false for any other path. */
  handleHttp(req, res) {
    const url = new URL(req.url, 'http://bridge');
    if (!url.pathname.startsWith('/v1/comms/')) return false;
    const reply = (status, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (this.opts.sharedToken && req.headers['x-rig-token'] !== this.opts.sharedToken) {
      reply(401, { error: 'unauthorized', message: 'Wrong rig token' });
      return true;
    }
    if (url.pathname === '/v1/comms/feed' && req.method === 'GET') {
      const afterText = url.searchParams.get('after');
      const after = afterText === null || afterText === '' ? null : Number(afterText);
      const wait = Math.min(Math.max(Number(url.searchParams.get('wait')) || 0, 0), 25);
      const waiter = { after, reply, timer: null };
      if (after === null || wait === 0 || this.#linesAfter(after).length) {
        this.#answerWaiter(waiter);
      } else {
        waiter.timer = setTimeout(() => this.#answerWaiter(waiter), wait * 1000);
        waiter.timer.unref?.();
        this.waiters.add(waiter);
        res.on('close', () => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
        });
      }
      return true;
    }
    if (url.pathname === '/v1/comms/note' && req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 8192) req.destroy();
      });
      req.on('end', () => {
        let msg;
        try {
          msg = JSON.parse(body);
        } catch {
          return reply(400, { error: 'bad_json', message: 'Body was not valid JSON' });
        }
        if (typeof msg?.personId !== 'string' || !msg.personId) return reply(400, { error: 'bad_message', message: 'personId is required' });
        const text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 280) : '';
        if (!text) return reply(400, { error: 'bad_message', message: 'A note needs text' });
        const author = typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim().slice(0, 80) : 'Someone';
        const line = { id: this.nextLineId++, ch: 'note', ts: Date.now() / 1000, text, kind: 'note', author, from: 'watch' };
        this.#keep(line);
        this.#broadcast({ type: 'line', line });
        this.opts.log(`comms: ${author} sent a note from the watch`);
        reply(200, { ok: true, line });
      });
      return true;
    }
    reply(404, { error: 'not_found', message: 'Unknown Comms path' });
    return true;
  }

  #linesAfter(after) {
    return this.lines.filter((l) => l.id > after);
  }

  #answerWaiter(waiter) {
    clearTimeout(waiter.timer);
    this.waiters.delete(waiter);
    // A first request (no `after`) gets the recent log; later ones only what is new.
    const lines = waiter.after === null ? this.lines.slice(-30) : this.#linesAfter(waiter.after).slice(-50);
    waiter.reply(200, {
      rig: this.opts.rigName,
      engine: this.#engineWire(),
      channels: this.#channelState().channels.map(({ id, name, color }) => ({ id, name, color })),
      megaphone: this.megaphone ? { by: this.megaphone.by, input: this.megaphone.input } : null,
      lines,
      latest: this.lines.length ? this.lines[this.lines.length - 1].id : 0,
    });
  }

  #setMegaphone(session, msg) {
    if (msg.on !== true) {
      if (this.megaphone) this.#endMegaphone(`${session.name ?? session.personId} turned it off`);
      return;
    }
    // One at a time: someone else's has to be turned off first (anyone may do that).
    if (this.megaphone && this.megaphone.session !== session.id) {
      return this.#error(session, 'megaphone_taken', `${this.megaphone.by} has the megaphone`);
    }
    const input = msg.input;
    const offered = new Set(this.#offered().map((i) => i.number));
    if (offered.size === 0) return this.#error(session, 'console_offline', 'The console is not connected, so there is no mic to push');
    if (!Number.isInteger(input) || !offered.has(input)) return this.#error(session, 'bad_message', 'input must be a console input number');
    // The pushed input has to be written out; switch it on if it is not.
    if (!this.selected.includes(input)) {
      if (this.selected.length >= this.opts.maxChannels) return this.#error(session, 'too_many', `At most ${this.opts.maxChannels} channels can be on. Switch one off first.`);
      this.selected = this.#clean([...this.selected, input]);
      this.#save();
      this.#pushToEngine();
      this.#broadcast({ type: 'channels', ...this.#channelState() });
      this.#changed();
    }
    this.megaphone = { session: session.id, by: session.name ?? 'Someone', input: String(input) };
    this.opts.log(`comms: ${this.megaphone.by} turned the megaphone on for input ${input}`);
    this.#broadcast({ type: 'megaphone', megaphone: this.megaphone });
  }

  #endMegaphone(why) {
    this.megaphone = null;
    this.opts.log(`comms: megaphone off (${why})`);
    this.#broadcast({ type: 'megaphone', megaphone: null });
  }

  // --- engine --------------------------------------------------------------

  #onLines(lines) {
    const on = new Set(this.selected.map(String));
    for (const l of lines) {
      // A line from an input that has since been switched off is dropped.
      if (!on.has(String(l.ch))) continue;
      const line = { id: this.nextLineId++, ch: String(l.ch), ts: l.ts ?? Date.now() / 1000, dur: l.dur ?? null, text: l.text, kind: l.kind ?? 'voice' };
      if (this.megaphone?.input === line.ch) line.push = true;
      this.#keep(line);
      this.#broadcast({ type: 'line', line });
    }
  }

  #onTalking(ids) {
    const on = new Set(this.selected.map(String));
    this.talking = ids.map(String).filter((id) => on.has(id));
    this.#broadcast({ type: 'talking', channels: this.talking });
  }

  #keep(line) {
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.splice(0, this.lines.length - MAX_LINES);
    for (const w of [...this.waiters]) this.#answerWaiter(w);
  }

  #pushToEngine() {
    const names = new Map(this.#offered().map((i) => [i.number, i.name]));
    const patch = this.opts.dantePatch();
    // The engine keeps the console's number as the channel's id and listens on its Dante input.
    this.engine.setChannels(
      this.selected
        .map((number) => ({ number, name: names.get(number) ?? '', dante: this.#danteFor(number, patch) }))
        .filter((c) => c.dante !== null),
    );
  }

  // --- wire ----------------------------------------------------------------

  /** Console inputs a device may choose: named by the desk, within the Dante range. */
  #offered() {
    const patch = this.opts.dantePatch();
    return this.opts.consoleInputs().filter((i) => Number.isInteger(i.number) && i.number >= 1 && this.#danteFor(i.number, patch) !== null);
  }

  #channelState() {
    const offered = this.#offered();
    const byNumber = new Map(offered.map((i) => [i.number, i]));
    const byAny = new Map(this.opts.consoleInputs().map((i) => [i.number, i]));
    const errors = this.engine.status().channelErrors ?? {};
    return {
      inputs: offered.map((i) => ({ ch: i.number, name: i.name ?? '', color: i.color ?? null })),
      channels: this.selected.map((number) => {
        const input = byNumber.get(number);
        const unreachable = offered.length > 0 && !input ? 'This channel is not sent to the rig’s Mac over Dante' : null;
        return { id: String(number), name: input?.name || byAny.get(number)?.name || `Input ${number}`, color: input?.color ?? null, error: errors[String(number)] ?? unreachable };
      }),
      groups: [],
    };
  }

  #engineWire() {
    const { state, message } = this.engine.status();
    return { state, message: message ?? null };
  }

  #clean(list) {
    // Console input numbers (a dLive has 128); whether one reaches this Mac is #danteFor's job.
    return [...new Set(list.filter((n) => Number.isInteger(n) && n >= 1 && n <= 512))].sort((a, b) => a - b);
  }

  #send(session, msg) {
    session.conn.send(JSON.stringify(msg));
  }

  #broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const s of this.sessions.values()) if (s.personId) s.conn.send(text);
  }

  #error(session, code, message) {
    this.#send(session, { type: 'error', code, message });
  }

  #heartbeat() {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (now - s.conn.lastSeen > this.opts.idleTimeoutMs) s.conn.close(1001, 'idle');
      else s.conn.ping();
    }
  }
}
