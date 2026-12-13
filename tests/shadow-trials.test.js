'use strict';
// Frozen DAY-call shadow trials (S-3, Dec 12, 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const st = require('../shadow-trials.js');

const snap = (o) => Object.assign({
  liveDay: { verdict: 'DOWN', sizing: 'NONE' }, aiRaw: { verdict: 'UP', sizing: 'HALF' }, ruleFired: true,
  barsDir: 1, v2Low: { UP: false, DOWN: false }, session: { bars: 7, netPct: 1.2, direction: 1 },
  deltaLean: 0.4, pctAbove50: 2.5, g5Status: 'GREEN',
}, o || {});

test('S-3 exports exactly the kept trials plus the switch', () => {
  assert.equal(st.TRIALS_VERSION, 'S-3');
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
