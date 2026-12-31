'use strict';
// Frozen DAY-call shadow trials (S-4, Dec 30, 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const st = require('../shadow-trials.js');

const snap = (o) => Object.assign({
  liveDay: { verdict: 'DOWN', sizing: 'NONE' }, aiRaw: { verdict: 'UP', sizing: 'HALF' }, ruleFired: true,
  barsDir: 1, v2Low: { UP: false, DOWN: false }, session: { bars: 7, netPct: 1.2, direction: 1 },
  deltaLean: 0.4, pctAbove50: 2.5, g5Status: 'GREEN',
}, o || {});

test('S-4 exports exactly the S-3 trials plus the two DAY-only ones', () => {
  assert.equal(st.TRIALS_VERSION, 'S-4');
  const t = st.computeTrials(snap());
  assert.deepEqual(Object.keys(t).sort(), [...st.TRIAL_NAMES].sort());
  for (const gone of ['no_market_rules', 'bars_alone', 'rules_plus_bars', 'options_lean']) assert.equal(gone in t, false);
});

test('live, live_long and ai_alone are copied as is', () => {
  const t = st.computeTrials(snap({ liveLong: { verdict: 'UP', sizing: 'QUARTER' } }));
  assert.deepEqual(t.live_long, { verdict: 'UP', sizing: 'QUARTER' });
  assert.equal(st.computeTrials(snap()).live_long, null);
  assert.deepEqual(t.live, { verdict: 'DOWN', sizing: 'NONE' });
  assert.deepEqual(t.ai_alone, { verdict: 'UP', sizing: 'HALF' });
});

test('ma50_proxy_day agreement', () => {
  assert.equal(st.computeTrials(snap()).ma50_proxy_day.verdict, 'UP');
  assert.equal(st.computeTrials(snap({ g5Status: 'YELLOW' })).ma50_proxy_day.verdict, 'FLAT');
  assert.equal(st.computeTrials(snap({ pctAbove50: -1, g5Status: 'RED', session: { bars: 5, netPct: -0.4, direction: -1 } })).ma50_proxy_day.verdict, 'DOWN');
  assert.equal(st.computeTrials(snap({ session: null })).ma50_proxy_day, null);
});

test('blind trials: blind read alone and blind core through dayCall', () => {
  const t = st.computeTrials(snap({ aiBlind: { verdict: 'UP', sizing: 'HALF' } }));
  assert.deepEqual(t.blind_ai_alone, { verdict: 'UP', sizing: 'HALF' });
  assert.deepEqual(t.blind_core, { verdict: 'UP', sizing: 'HALF' });
  assert.equal(st.computeTrials(snap({ aiBlind: { verdict: 'UP', sizing: 'HALF' }, v2Low: { UP: true } })).blind_core.verdict, 'FLAT');
  const none = st.computeTrials(snap());
  assert.equal(none.blind_ai_alone, null); assert.equal(none.blind_core, null);
});

test('switch without pattern numbers (old rows): Gate 0 RED -> framework; breakdown -> blind; otherwise -> framework', () => {
  const raw = { verdict: 'DOWN', sizing: 'NONE' }, blind = { verdict: 'UP', sizing: 'QUARTER' };
  assert.deepEqual(st.computeTrials(snap({ aiRaw: raw, aiBlind: blind, g0Red: true, g1Breakdown: true })).switch,
    { verdict: 'DOWN', sizing: 'NONE', source: 'market_down' });
  assert.deepEqual(st.computeTrials(snap({ aiRaw: raw, aiBlind: blind, g0Red: false, g1Breakdown: true })).switch,
    { verdict: 'UP', sizing: 'QUARTER', source: 'stock_down' });
  assert.deepEqual(st.computeTrials(snap({ aiRaw: raw, aiBlind: blind })).switch,
    { verdict: 'DOWN', sizing: 'NONE', source: 'framework' });
  // the chosen read missing -> null, never a fallback
  assert.equal(st.computeTrials(snap({ aiRaw: raw, aiBlind: null, g1Breakdown: true })).switch, null);
  assert.equal(st.computeTrials(snap({ aiRaw: null, aiBlind: blind })).switch, null);
});

test('switch is two-sided: a strong move up triggers the same branch as a strong move down', () => {
  const raw = { verdict: 'UP', sizing: 'HALF' }, blind = { verdict: 'DOWN', sizing: 'NONE' };
  const pat = (o) => Object.assign({ spy: 0.2, qqq: 0.1, c14: 2, c60: 5, tickerDay: 0.5, proxyDay: 0.3, proxy: 'SOXX' }, o);
  const sw = (o) => st.computeTrials(snap({ aiRaw: raw, aiBlind: blind, pattern: pat(o) })).switch;
  // market: both beyond the mirrored 1% cutoff, either way
  assert.equal(sw({ spy: 1.2, qqq: 1.5 }).source, 'market_up');
  assert.equal(sw({ spy: -1.2, qqq: -1.5 }).source, 'market_down');
  assert.equal(sw({ spy: 1.2, qqq: 0.8 }).source, 'framework');   // only one index -> not strong
  assert.equal(sw({ spy: 1, qqq: 1 }).source, 'market_up');        // boundary counts, like Gate 0's <= -1
  assert.equal(sw({ spy: 1.2, qqq: 1.5 }).verdict, 'UP');          // market -> framework read
  // stock: 60-session trend beyond the mirrored 25% cutoff, either way -> blind read
  assert.deepEqual(sw({ c60: 31 }), { verdict: 'DOWN', sizing: 'NONE', source: 'stock_up' });
  assert.deepEqual(sw({ c60: -31 }), { verdict: 'DOWN', sizing: 'NONE', source: 'stock_down' });
  assert.equal(sw({ c60: 25 }).source, 'framework');              // strictly beyond, like Gate 1's > 25
  assert.equal(sw({ c60: -25 }).source, 'framework');
  // market wins over stock
  assert.equal(sw({ spy: 1.5, qqq: 1.5, c60: -40 }).source, 'market_up');
  // pattern numbers present -> they decide, not the old flags
  assert.equal(st.computeTrials(snap({ aiRaw: raw, aiBlind: blind, g0Red: true, g1Breakdown: true, pattern: pat({}) })).switch.source, 'framework');
  // missing numbers in pattern fall back to the old flags
  assert.equal(st.computeTrials(snap({ aiRaw: raw, aiBlind: blind, g1Breakdown: true, pattern: pat({ c60: null }) })).switch.source, 'stock_down');
});

// ── S-4 ──
const OPEN = Date.parse('2027-01-04T14:30:00Z');
const bar = (i, o, c) => ({ t: new Date(OPEN + i * 900000).toISOString(), o, c });
const facts = (o) => Object.assign({
  ticker: 'MU', price: 99, timeET: '10:15', minutesLeft: 345, flatRangePct: 1.234,
  stock: { sinceOpen: -1, sincePrev: -2 }, sector: { sinceOpen: -0.5, sincePrev: -0.4 }, sectorLabel: 'TSM',
  spy: { sinceOpen: -0.2, sincePrev: -0.3 }, qqq: { sinceOpen: 0.1, sincePrev: null }, bars: [-0.5, 0.25], news: null,
}, o || {});

test('moveAt: whole-session move, not bar 1; ignores the unfinished bar', () => {
  const bars = [bar(0, 100, 99.5), bar(1, 99.5, 98), bar(2, 98, 97), bar(3, 97, 50)];
  const m = st.moveAt(bars, 102, OPEN + 3 * 900000, OPEN);
  assert.ok(Math.abs(m.sinceOpen + 3) < 1e-9);
  assert.ok(Math.abs(m.sincePrev - (97 - 102) / 102 * 100) < 1e-9);
});
test('moveAt: missing 9:30 bar, stale last bar, no data -> null, never a guess', () => {
  const late = st.moveAt([bar(1, 99, 98), bar(2, 98, 97)], 100, OPEN + 3 * 900000, OPEN);
  assert.equal(late.sinceOpen, null); assert.ok(Math.abs(late.sincePrev + 3) < 1e-9);
  assert.deepEqual(st.moveAt([bar(0, 100, 99)], 100, OPEN + 3 * 900000, OPEN), { sinceOpen: null, sincePrev: null });
  assert.deepEqual(st.moveAt(null, 100, OPEN + 900000, OPEN), { sinceOpen: null, sincePrev: null });
});
test('averageMoves: one missing proxy blanks the sector', () => {
  assert.deepEqual(st.averageMoves([{ sinceOpen: 1, sincePrev: 2 }, { sinceOpen: 3, sincePrev: null }]), { sinceOpen: 2, sincePrev: null });
  assert.deepEqual(st.averageMoves([]), { sinceOpen: null, sincePrev: null });
});
test('day_agree: all three, both directions; conflict -> FLAT; missing -> null', () => {
  const ag = (o) => st.computeTrials(snap({ dayFacts: facts(o) })).day_agree;
  assert.equal(ag().verdict, 'DOWN');
  assert.equal(ag({ stock: { sinceOpen: 1, sincePrev: -2 }, sector: { sinceOpen: 0, sincePrev: 0.4 }, spy: { sinceOpen: 0, sincePrev: 0.3 } }).verdict, 'UP');
  assert.equal(ag({ spy: { sinceOpen: -1, sincePrev: 0.3 } }).verdict, 'FLAT');
  assert.equal(ag({ sector: { sinceOpen: -1, sincePrev: null } }), null);
  assert.equal(st.computeTrials(snap()).day_agree, null);
});
test('day_ai is stored as answered: bars and price check never change it', () => {
  const t = st.computeTrials(snap({ dayAi: { verdict: 'UP', sizing: 'QUARTER' }, barsDir: -1, v2Low: { UP: true, DOWN: false } }));
  assert.deepEqual(t.day_ai, { verdict: 'UP', sizing: 'QUARTER' });
  assert.equal(st.computeTrials(snap()).day_ai, null);
});
test('DAY prompt is frozen, asks about today only, and carries no framework words', () => {
  assert.equal(st.DAY_PROMPT_VERSION, 'DP-1');
  assert.equal(require('crypto').createHash('sha256').update(st.DAY_SYSTEM_PROMPT).digest('hex').slice(0, 16), 'cece1c7a5c682e17');
  const msg = st.dayPromptMessage(facts());
  assert.doesNotMatch(st.DAY_SYSTEM_PROMPT + msg, /gate|phase|60-|52-week|filing|carryover|catalyst|undefined|NaN|null/i);
  assert.match(msg, /Stock: -1\.00% since open, -2\.00% since yesterday's close/);
  assert.match(msg, /Stock minus sector: -0\.50% since open, -1\.60% since/);
  assert.match(msg, /QQQ: \+0\.10% since open, unavailable since/);
  assert.match(msg, /oldest first: -0\.50%, \+0\.25%/);
});
test('news line says who the headline is about, and drops old news', () => {
  const n = { headline: 'A "big" deal', ageHours: 3, ageLabel: '3h ago' };
  assert.equal(st.dayNewsLine(n, 336), "\"A 'big' deal\" (3h ago; about this stock)");
  assert.match(st.dayNewsLine({ ...n, basis: 'related', via: 'MU' }, 336), /about MU, a related company/);
  assert.match(st.dayNewsLine({ ...n, basis: 'sector' }, 336), /about the sector/);
  assert.equal(st.dayNewsLine({ ...n, ageHours: 400 }, 336), null);
});
