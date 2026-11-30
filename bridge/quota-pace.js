'use strict';

// Will I run out? A pace and a time-to-limit for each usage window.
//
// bridge/usage.js and bridge/codex/quota.js say how much of a window is gone and
// when it comes back. Neither says whether the rest will last, which is the
// question somebody looking at "62%" is actually asking. This answers it from the
// same official percentages and nothing else: no token counting, no guessing at
// what a turn costs. Two numbers come out of it.
//
//   **Pace.** Where an even burn would be by now. Five hours into a seven-day
//   window an even burn has spent 3%; at 10% you are seven points ahead of it.
//   That needs only the latest reading and the window's length.
//
//   **Time to limit.** At the current rate, when does it reach 100% — and is that
//   before the reset? The rate is a least-squares slope over the last few
//   readings, kept in a small ring here, so one jumpy reading does not swing the
//   forecast. With too few readings, or readings too close together to say
//   anything, it falls back to the window's own average (`used / elapsed`), and
//   says so in `basis`.
//
// **It is an estimate, and every result says so** (`estimate: true`). A burst of
// work an hour ago and nothing since looks like a steep rate to a slope over the
// last hour; the UI words it as "at this rate", never as a prediction.
//
// **In memory only.** A restart loses the ring and the forecast falls back to the
// window average until readings build up again. The percentages it is made from
// are persisted by usage.js already, so nothing true is lost, and a ring on disk
// would be one more file two bridges fight over for a smoothing nobody would miss.
//
// Times are unix **seconds**, as usage.js speaks them; Codex's `resetsAt` is also
// seconds. `ratePerHour` is percentage points per hour.

// How many readings to smooth over. A reading arrives at most every minute or so
// (the stream near a limit, the status line while a terminal is open, the beacon
// every twenty), so eight covers anything from ten minutes to a few hours.
const RING = 8;

// The slope is only trusted over readings at least this far apart. Two readings a
// minute apart that differ by one rounding step make a rate of 60%/h.
const MIN_SPAN_SECS = 10 * 60;

// The first stretch of a window has too little in it to extrapolate: 2% in the
// first ten minutes of five hours is 60% at the reset, or nothing, depending on
// whether that was one turn or the start of a session. Nothing is said until this
// share of the window has passed.
const MIN_ELAPSED_SHARE = 0.05;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Least-squares slope of pct against time, in percentage points per second, or
 * null when the readings do not span MIN_SPAN_SECS.
 */
function slope(readings) {
    if (readings.length < 2) return null;
    const first = readings[0].at;
    const last = readings[readings.length - 1].at;
    if (last - first < MIN_SPAN_SECS) return null;
    let sx = 0, sy = 0;
    for (const r of readings) { sx += r.at - first; sy += r.pct; }
    const mx = sx / readings.length;
    const my = sy / readings.length;
    let num = 0, den = 0;
    for (const r of readings) {
        const dx = (r.at - first) - mx;
        num += dx * (r.pct - my);
        den += dx * dx;
    }
    return den > 0 ? num / den : null;
}

/**
 * The pace of one window, or null when there is nothing honest to say.
 *
 * @param {{pct:number, at:number}[]} readings oldest first; the last is current
 * @param {{windowSecs:number|null, resetsAt:number|null, now:number, status?:string|null}} w
 * @returns {null | {estimate:true, expectedPercent:number, aheadBy:number,
 *   ratePerHour:number, hitsLimitAt:number|null, atResetPercent:number,
 *   basis:'recent'|'window', readings:number, since:number}}
 */
function paceOf(readings, { windowSecs, resetsAt, now, status = null } = {}) {
    if (!isNum(windowSecs) || windowSecs <= 0) return null;
    if (!isNum(resetsAt) || !isNum(now) || resetsAt <= now) return null;
    const rs = (readings || []).filter(r => r && isNum(r.pct) && isNum(r.at));
    if (!rs.length) return null;
    const cur = rs[rs.length - 1];
    // Already there: the question is when it comes back, which the reset says.
    if (cur.pct >= 100 || status === 'rejected') return null;

    const start = resetsAt - windowSecs;
    // A reading from before this window began is about the last one.
    if (cur.at < start) return null;
    const elapsed = now - start;
    if (elapsed < windowSecs * MIN_ELAPSED_SHARE) return null;

    // Only readings inside this window can describe its rate.
    const inside = rs.filter(r => r.at >= start);
    let rate = slope(inside);
    let basis = 'recent';
    // A falling slope is impossible inside one window (see PaceRing#observe);
    // readings that produce one are not worth extrapolating from.
    if (rate !== null && rate < 0) rate = null;
    if (rate === null) {
        // The window's own average: everything used, over everything elapsed up
        // to the reading. Never negative, since the window started at zero.
        const upTo = Math.max(1, cur.at - start);
        rate = cur.pct / upTo;
        basis = 'window';
    }

    const expected = Math.min(100, (elapsed / windowSecs) * 100);
    // Projected from the reading's own moment, not from now: a reading twenty
    // minutes old plus twenty minutes at the rate is where it probably is.
    let hitsLimitAt = null;
    if (rate > 0) {
        const at = cur.at + (100 - cur.pct) / rate;
        if (at < resetsAt) hitsLimitAt = Math.round(at);
    }
    const atReset = Math.max(cur.pct, Math.min(100, cur.pct + Math.max(0, rate) * (resetsAt - cur.at)));

    const round1 = (v) => Math.round(v * 10) / 10;
    return {
        estimate: true,
        expectedPercent: round1(expected),
        aheadBy: round1(cur.pct - expected),
        ratePerHour: round1(rate * 3600),
        hitsLimitAt,
        atResetPercent: round1(atReset),
        basis,
        readings: inside.length,
        since: inside[0].at,
    };
}

/**
 * The last few readings per window, so the slope has something to smooth.
 * Keyed by `runtime:type`; a window that resets starts its ring again.
 */
class PaceRing {
    constructor(size = RING) {
        this.size = size;
        this.rings = new Map();
    }

    /** Add a reading if it is new. Returns the ring, oldest first. */
    observe(key, { pct, at, resetsAt }) {
        let ring = this.rings.get(key);
        if (!isNum(pct) || !isNum(at)) return ring ? ring.list : [];
        // A different reset is a different window. Readings from the last one
        // would drag the slope back toward its end, which is the opposite of
        // useful when a window has just started.
        // The two sources round the same reset independently, so a second or two
        // of difference is the same window.
        if (!ring || (isNum(resetsAt) && (ring.resetsAt === null || Math.abs(ring.resetsAt - resetsAt) > 60))) {
            ring = { resetsAt: isNum(resetsAt) ? resetsAt : null, list: [] };
            this.rings.set(key, ring);
        }
        const last = ring.list[ring.list.length - 1];
        if (last && last.at === at && last.pct === pct) return ring.list;
        // Out of order (two sources, one older) goes where it belongs, and an
        // older reading at the same moment is replaced rather than doubled.
        const same = ring.list.findIndex(r => r.at === at);
        if (same !== -1) ring.list[same] = { pct, at };
        else {
            ring.list.push({ pct, at });
            ring.list.sort((a, b) => a.at - b.at);
        }
        // Within a window usage only rises, so an older reading above a newer
        // one is a contradiction — two sources disagreeing, or a stale number
        // arriving late. The newest is the one to believe; anything earlier
        // that it contradicts goes, or one bad reading turns the slope negative
        // and the forecast into "never".
        let floor = Infinity;
        for (let i = ring.list.length - 1; i >= 0; i--) {
            if (ring.list[i].pct > floor) ring.list.splice(i, 1);
            else floor = ring.list[i].pct;
        }
        if (ring.list.length > this.size) ring.list.splice(0, ring.list.length - this.size);
        return ring.list;
    }

    /**
     * Feed one window and return its pace. `w` is a window as the quota payload
     * carries it: `usedPercent`, `usedPercentAt`, `resetsAt`, `windowSecs`, `status`.
     */
    paceFor(key, w, now) {
        const list = this.observe(key, { pct: w.usedPercent, at: w.usedPercentAt, resetsAt: w.resetsAt });
        return paceOf(list, { windowSecs: w.windowSecs, resetsAt: w.resetsAt, now, status: w.status });
    }
}

module.exports = { paceOf, PaceRing, slope, RING, MIN_SPAN_SECS, MIN_ELAPSED_SHARE };
