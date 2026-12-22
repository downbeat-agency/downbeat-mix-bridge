// Where a talkback mic's gate should sit, from the levels the speech engine reports.
//
// The engine writes a line once the channel has been under its gate for 0.8 s, or after
// 20 s. With a fixed gate, steady noise in an open mic (a loud stage, a fan) keeps the
// channel over it, so every line waits the full 20 s. The gate follows that noise instead:
// - nobody talking: it sits a little above the noise that is there;
// - "talking" without a single gap for a few seconds: that is noise, not speech, so it
//   goes up over the quietest part of it, which lets the line end.
// A quiet channel stays at (or goes back to) its ordinary gate.

const MARGIN_DB = 6;
/** Louder than this is not followed: speech would have to shout over it. */
const MAX_DB = -18;
const STEP_DB = 3; // smaller corrections are not worth a write
const STUCK_MS = 4000;
const QUIET_WINDOW_MS = 5000;
const QUIET_MIN_MS = 1000;
const HOLD_MS = 1000; // between changes
// Marks a gate as ours when it is read back after a restart, so it is never taken for one
// somebody set by hand in Coms Log.
const MARK = 0.25;

export const isTrackedGate = (db) => Math.abs(db - (Math.floor(db) + MARK)) < 0.001;

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

export class GateTracker {
  /** @param base the ordinary gate for this channel, @param gate where it is now */
  constructor(base, gate = base) {
    this.base = base;
    this.gate = gate;
    this.talk = [];
    this.quiet = [];
    this.changedAt = -Infinity;
  }

  /** One level reading. Returns the gate to set, or null to leave it. */
  observe(level, speaking, now) {
    if (typeof level !== 'number') return null;
    if (speaking) {
      this.talk.push({ level, now });
      while (this.talk[0].now < now - STUCK_MS) this.talk.shift();
    } else {
      this.talk = [];
      this.quiet.push({ level, now });
    }
    while (this.quiet.length && this.quiet[0].now < now - QUIET_WINDOW_MS) this.quiet.shift();
    if (now - this.changedAt < HOLD_MS) return null;

    if (speaking) {
      if (now - this.talk[0].now < STUCK_MS * 0.9) return null;
      const lowest = percentile(this.talk.map((s) => s.level), 0.1);
      // Real speech has gaps under the gate; this has none.
      return lowest > this.gate ? this.#move(lowest + MARGIN_DB, now, true) : null;
    }
    if (now - this.quiet[0].now < QUIET_MIN_MS) return null;
    return this.#move(percentile(this.quiet.map((s) => s.level), 0.9) + MARGIN_DB, now, false);
  }

  #move(target, now, onlyUp) {
    const next = target <= this.base ? this.base : Math.floor(Math.min(target, MAX_DB - 1)) + MARK;
    if (onlyUp && next <= this.gate) return null;
    if (next === this.gate || (Math.abs(next - this.gate) < STEP_DB && next !== this.base)) return null;
    this.gate = next;
    this.changedAt = now;
    this.talk = [];
    return next;
  }
}
