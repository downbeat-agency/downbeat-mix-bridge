// Installs and runs the Comms speech engine (Coms Log) on a rig Mac, so a bridge update
// is all a rig needs: no app to download by hand, no Login Items.
//
// The engine comes from our own fork's release (ENGINE_RELEASE), never straight from the
// upstream project, and is only unpacked when its SHA-256 matches the one pinned here.
// A new engine version therefore ships as a bridge release that changes the pin.
//
// - If Coms Log already answers on this Mac (someone runs it by hand), it is left alone.
// - Otherwise the app is downloaded once (warehouse internet), unpacked under
//   ~/DownbeatMix/comslog/<version>/ and started headless; if it stops it is started again.
// - macOS still asks a person to allow the microphone once per Mac (that is how it hears
//   Dante Virtual Soundcard). Nothing here can click that for them.
// - The app is started through `open`, as if someone had double-clicked it. Started as a
//   plain child of the bridge, macOS holds the bridge's `node` responsible for the
//   microphone: Coms Log never asks, never appears in the Microphone list, and records
//   silence with no error.
import { createHash } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The engine build rigs run: built by our fork's own GitHub Actions from upstream Coms Log 0.2.2,
 * unchanged. `sha256` is the checksum GitHub reports for that file; null would mean nothing is installed.
 */
export const ENGINE_RELEASE = {
  version: '0.2.2-downbeat.1',
  url: 'https://github.com/downbeat-agency/coms-log/releases/download/v0.2.2-downbeat.1/ComsLog-0.2.2-macos-arm64.zip',
  sha256: '1b62ac3b410e9549024bedd83dd9b8d2458f16b23f72d75588bd8ea09e8395df',
};

const APP = 'Coms Log.app';
const EXECUTABLE = join(APP, 'Contents', 'MacOS', 'Coms Log');

export class CommsRunner {
  constructor(options = {}) {
    this.installDir = options.installDir;
    this.release = options.release ?? ENGINE_RELEASE;
    this.engineUrl = (options.engineUrl ?? 'http://127.0.0.1:8770').replace(/\/+$/, '');
    this.fetch = options.fetch ?? globalThis.fetch;
    this.spawn = options.spawn ?? nodeSpawn;
    this.unzip = options.unzip ?? unzipWithDitto;
    this.killEngine = options.killEngine ?? killEngineWithPkill;
    this.log = options.log ?? (() => {});
    this.supported = options.supported ?? (process.platform === 'darwin' && process.arch === 'arm64');
    this.retryInstallMs = options.retryInstallMs ?? 10 * 60 * 1000;
    this.restartMs = options.restartMs ?? 5000;
    this.checkMs = options.checkMs ?? 30 * 1000;
    // Time for an engine that was just ended to let go of its port.
    this.settleMs = options.settleMs ?? 1500;
    this.child = null;
    this.stopping = false;
    this.state = 'idle'; // idle | external | installing | running | waiting | off
    this.message = null;
    this.restarts = 0;
  }

  get dir() {
    return join(this.installDir, 'comslog', this.release.version);
  }

  get executable() {
    return join(this.dir, EXECUTABLE);
  }

  start() {
    if (!this.supported) return this.#set('off', 'The speech engine only runs on Apple silicon Macs');
    if (!this.release.sha256) return this.#set('off', 'No speech engine build is pinned in this bridge version');
    // An engine we installed that is still running belongs to an earlier bridge (it outlives
    // a bridge update). End it and start our own, so it always runs the way this version
    // starts it. An engine someone runs from elsewhere is not touched.
    this.busy = true;
    this.killEngine(this.#ours()).catch(() => {}).then(() => sleep(this.settleMs)).then(() => {
      this.busy = false;
      this.#ensure();
    });
    this.timer = setInterval(() => this.#ensure(), this.checkMs);
    this.timer.unref?.();
  }

  stop() {
    this.stopping = true;
    clearInterval(this.timer);
    clearTimeout(this.restartTimer);
    // The child is `open`, which only waits for the engine: end the engine itself too.
    this.child?.kill('SIGTERM');
    this.killEngine(this.#ours()).catch(() => {});
  }

  /** Matches the command line of any engine installed under this bridge's folder. */
  #ours() {
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return `${escape(join(this.installDir, 'comslog'))}/.*/${escape(EXECUTABLE)}`;
  }

  status() {
    return { state: this.state, message: this.message, version: this.release.version, pid: this.child?.pid ?? null, restarts: this.restarts };
  }

  /** What to tell devices while the engine is not answering yet. */
  absentMessage() {
    if (this.state === 'installing') return 'The rig is installing the speech engine';
    if (this.state === 'running') return 'The speech engine is starting on the rig';
    return this.message;
  }

  // One pass: leave a hand-run engine alone, install if needed, start if not running.
  async #ensure() {
    if (this.busy || this.stopping || this.child) return;
    if (Date.now() < (this.nextTryAt ?? 0)) return;
    this.busy = true;
    try {
      if (await this.#answers()) return this.#set('external', null);
      if (!(await exists(this.executable))) {
        this.#set('installing', null);
        await this.#install();
      }
      this.#run();
    } catch (err) {
      this.nextTryAt = Date.now() + this.retryInstallMs;
      this.#set('waiting', `The speech engine could not be installed yet (${err.message})`);
    } finally {
      this.busy = false;
    }
  }

  async #answers() {
    try {
      const res = await this.fetch(this.engineUrl + '/api/state', { signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async #install() {
    this.log(`comms: downloading speech engine ${this.release.version}`);
    const res = await this.fetch(this.release.url, { signal: AbortSignal.timeout(5 * 60 * 1000), redirect: 'follow' });
    if (!res.ok) throw new Error(`download answered ${res.status}`);
    const archive = Buffer.from(await res.arrayBuffer());
    const actual = createHash('sha256').update(archive).digest('hex');
    if (actual !== String(this.release.sha256).toLowerCase()) throw new Error('checksum mismatch, refusing to install');
    const root = join(this.installDir, 'comslog');
    await rm(this.dir, { recursive: true, force: true });
    await mkdir(this.dir, { recursive: true });
    const zip = join(root, 'engine.zip');
    await writeFile(zip, archive);
    try {
      await this.unzip(zip, this.dir);
      await stat(this.executable);
    } catch (err) {
      await rm(this.dir, { recursive: true, force: true });
      throw new Error(`unpacking failed (${err.message})`);
    } finally {
      await rm(zip, { force: true });
    }
    // Older engine versions are no longer needed.
    for (const name of await readdir(root)) {
      if (name !== this.release.version) await rm(join(root, name), { recursive: true, force: true });
    }
    this.log(`comms: speech engine ${this.release.version} installed`);
  }

  #run() {
    if (this.stopping) return;
    const started = Date.now();
    // -n: our own instance; -W: `open` stays until the engine exits, so its exit is the engine's.
    const child = this.spawn('open', ['-n', '-W', '-a', join(this.dir, APP), '--args', '--headless'], { stdio: 'ignore' });
    this.child = child;
    this.#set('running', null);
    this.log('comms: speech engine started');
    const ended = (why) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.stopping) return;
      this.restarts++;
      // An engine that dies straight away is retried slowly, so a broken build cannot spin.
      const quick = Date.now() - started < 30 * 1000;
      const wait = quick ? Math.min(this.restartMs * 2 ** Math.min(this.restarts, 6), 5 * 60 * 1000) : this.restartMs;
      this.#set('waiting', `The speech engine stopped (${why}); starting it again`);
      this.nextTryAt = Date.now() + wait;
      this.restartTimer = setTimeout(() => this.#ensure(), wait + 10);
      this.restartTimer.unref?.();
    };
    child.on('exit', (code, signal) => ended(signal ?? `exit ${code}`));
    child.on('error', (err) => ended(err.message));
  }

  #set(state, message) {
    if (this.state === state && this.message === message) return;
    this.state = state;
    this.message = message;
    if (message) this.log(`comms: ${message}`);
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ends every process whose command line matches (the engine and its helper process).
function killEngineWithPkill(pattern) {
  return new Promise((resolve) => {
    const p = nodeSpawn('pkill', ['-f', pattern], { stdio: 'ignore' });
    p.on('error', () => resolve());
    p.on('exit', () => resolve());
  });
}

// ditto keeps the app bundle's signature and permissions intact (plain unzip tools may not).
function unzipWithDitto(zip, dir) {
  return new Promise((resolve, reject) => {
    const p = nodeSpawn('ditto', ['-x', '-k', zip, dir], { stdio: 'ignore' });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ditto exit ${code}`))));
  });
}
