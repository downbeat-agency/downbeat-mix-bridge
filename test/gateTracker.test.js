import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GateTracker, ordinaryGate } from '../src/gateTracker.js';

// Coms Log 0.2.2's gate, on 100 ms blocks: a line ends after 0.8 s under the gate, or at 20 s.
function run(levels, { follow = true, base = -45, readEvery = 150 } = {}) {
  const tracker = new GateTracker(base);
  let gate = base;
  let speaking = false;
  let quiet = 0;
  let start = 0;
  let nextRead = 0;
  const lines = [];
  levels.forEach((level, i) => {
    const now = i * 100;
    const loud = level > gate;
    if (!speaking && loud) [speaking, quiet, start] = [true, 0, now];
    else if (speaking) {
      quiet = loud ? 0 : quiet + 100;
      if (quiet >= 800 || now - start >= 20_000) {
        lines.push({ start: start / 1000, end: now / 1000 });
        speaking = false;
      }
    }
    if (now >= nextRead) {
      nextRead = now + readEvery;
      const next = tracker.observe(level, speaking, now);
      if (follow && next !== null) gate = next;
    }
  });
  return { lines, gate };
}

let seed = 1;
const jitter = (db) => { seed = (seed * 16807) % 2147483647; return ((seed / 2147483647) * 2 - 1) * db; };
const noise = (seconds, db) => Array.from({ length: seconds * 10 }, () => db + jitter(2));
// Words around -20 dB with short gaps that fall to whatever is behind them.
const speech = (seconds, behind) => Array.from({ length: seconds * 10 }, (_, i) => (i % 6 === 5 ? behind + jitter(2) : -20 + jitter(6)));

test('steady noise over the gate no longer holds a line for 20 seconds', () => {
  const show = [...noise(15, -40), ...speech(5, -40), ...noise(25, -40)];
  const talkEnds = 20;
  const before = run(show, { follow: false }).lines.find((l) => l.end > talkEnds);
  assert.ok(before.end - talkEnds > 10, `fixed gate: ${before.end - talkEnds} s`);
  const { lines } = run(show);
  const line = lines.find((l) => l.start >= 14.5 && l.end > 15);
  assert.ok(line, 'the call is written out');
  assert.ok(line.end - talkEnds < 1.5, `following gate: ${line.end - talkEnds} s`);
});

test('noise that starts in the middle of a call is dealt with in a few seconds', () => {
  const { lines } = run([...noise(5, -80), ...speech(3, -80), ...noise(30, -35)]);
  assert.ok(lines[0].end < 14, `ended at ${lines[0].end}`);
});

test('a quiet push-to-talk mic keeps its ordinary gate, and long clean talk is not cut up', () => {
  const show = [...noise(5, -90), ...speech(15, -60), ...noise(5, -90)];
  const plain = run(show, { follow: false });
  const followed = run(show);
  assert.equal(followed.gate, -45);
  assert.deepEqual(followed.lines, plain.lines);
});

test('the gate comes back down when the noise stops', () => {
  assert.ok(run(noise(20, -38)).gate > -36);
  assert.equal(run([...noise(20, -38), ...noise(10, -85)]).gate, -45);
});

test('it never climbs out of reach of a voice, and its own values are recognisable', () => {
  const { gate } = run(noise(40, -12));
  assert.ok(gate <= -18, `gate ${gate}`);
  for (const base of [-80, -52, -45, -10.6]) {
    const tracker = new GateTracker(base, base);
    let moved = null;
    for (let t = 0; t < 8000 && moved === null; t += 150) moved = tracker.observe(-19 + (base < -20 ? -5 : 5), false, t);
    if (moved !== null) assert.equal(ordinaryGate(JSON.parse(JSON.stringify(moved))), Math.round(base));
  }
  assert.equal(ordinaryGate(gate), -45);
  for (const db of [-45, -52, -40.5, -33.3, -33.75, -40.25]) assert.equal(ordinaryGate(db), null);
});
