import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommsRunner } from '../src/commsRunner.js';
import { sleep } from './helpers.js';

const ZIP = Buffer.from('pretend engine zip');
const SHA = createHash('sha256').update(ZIP).digest('hex');

function setup({ sha256 = SHA, engineUp = false, downloadOk = true } = {}) {
  const calls = { downloads: 0, spawned: [], killed: [] };
  const killEngine = async (pattern) => { calls.killed.push(pattern); };
  const fetch = async (url) => {
    if (String(url).endsWith('/api/state')) {
      if (!engineUp) throw new Error('fetch failed');
      return { ok: true };
    }
    calls.downloads++;
    if (!downloadOk) throw new Error('fetch failed');
    return { ok: true, arrayBuffer: async () => ZIP };
  };
  const unzip = async (_zip, dir) => {
    await mkdir(join(dir, 'Coms Log.app', 'Contents', 'MacOS'), { recursive: true });
    await writeFile(join(dir, 'Coms Log.app', 'Contents', 'MacOS', 'Coms Log'), 'bin');
  };
  const spawn = (exe, args) => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.kill = () => child.emit('exit', null, 'SIGTERM');
    calls.spawned.push({ exe, args, child });
    return child;
  };
  return { calls, options: { fetch, unzip, spawn, killEngine, settleMs: 0, supported: true, release: { version: '1.0.0', url: 'https://example.invalid/e.zip', sha256 }, restartMs: 20, checkMs: 10_000, retryInstallMs: 10_000 } };
}

async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail('timed out waiting');
}

test('installs the pinned engine once, starts it headless and restarts it if it stops', async () => {
  const installDir = await mkdtemp(join(tmpdir(), 'runner-'));
  const { calls, options } = setup();
  await mkdir(join(installDir, 'comslog', '0.9.0'), { recursive: true });
  const runner = new CommsRunner({ installDir, ...options });
  try {
    runner.start();
    await until(() => calls.spawned.length === 1);
    assert.equal(calls.downloads, 1);
    // Through `open`, so macOS asks for the microphone as Coms Log, not as the bridge.
    assert.equal(calls.spawned[0].exe, 'open');
    const args = calls.spawned[0].args;
    assert.deepEqual(args.slice(0, 3), ['-n', '-W', '-a']);
    assert.ok(args[3].endsWith('comslog/1.0.0/Coms Log.app'));
    assert.deepEqual(args.slice(4), ['--args', '--headless']);
    // An engine left by an earlier bridge is ended first; only ones under our own folder match.
    assert.equal(calls.killed.length, 1);
    assert.ok(new RegExp(calls.killed[0]).test(join(installDir, 'comslog', '0.9.0', 'Coms Log.app', 'Contents', 'MacOS', 'Coms Log') + ' --headless'));
    assert.ok(!new RegExp(calls.killed[0]).test('/Applications/Coms Log.app/Contents/MacOS/Coms Log'));
    assert.deepEqual(await readdir(join(installDir, 'comslog')), ['1.0.0'], 'the old version and the zip are gone');
    assert.equal(runner.status().state, 'running');

    calls.spawned[0].child.emit('exit', 1, null);
    assert.match(runner.status().message, /stopped/);
    await until(() => calls.spawned.length === 2);
    assert.equal(calls.downloads, 1, 'already installed: not downloaded again');
  } finally {
    runner.stop();
    await rm(installDir, { recursive: true, force: true });
  }
});

test('a download that does not match the pinned checksum is never unpacked or run', async () => {
  const installDir = await mkdtemp(join(tmpdir(), 'runner-'));
  const { calls, options } = setup({ sha256: 'a'.repeat(64) });
  const runner = new CommsRunner({ installDir, ...options });
  try {
    runner.start();
    await until(() => runner.status().state === 'waiting');
    assert.match(runner.status().message, /checksum mismatch/);
    assert.equal(calls.spawned.length, 0);
    await assert.rejects(stat(join(installDir, 'comslog', '1.0.0')));
  } finally {
    runner.stop();
    await rm(installDir, { recursive: true, force: true });
  }
});

test('no internet waits quietly; an engine someone runs by hand is left alone; no pin means nothing is installed', async () => {
  const installDir = await mkdtemp(join(tmpdir(), 'runner-'));
  try {
    const offline = setup({ downloadOk: false });
    const a = new CommsRunner({ installDir, ...offline.options });
    a.start();
    await until(() => a.status().state === 'waiting');
    assert.equal(offline.calls.spawned.length, 0);
    a.stop();

    const byHand = setup({ engineUp: true });
    const b = new CommsRunner({ installDir, ...byHand.options });
    b.start();
    await until(() => b.status().state === 'external');
    assert.equal(byHand.calls.downloads, 0);
    assert.equal(byHand.calls.spawned.length, 0);
    b.stop();

    const unpinned = setup({ sha256: null });
    const c = new CommsRunner({ installDir, ...unpinned.options });
    c.start();
    assert.equal(c.status().state, 'off');
    assert.equal(unpinned.calls.downloads, 0);
    c.stop();
  } finally {
    await rm(installDir, { recursive: true, force: true });
  }
});
