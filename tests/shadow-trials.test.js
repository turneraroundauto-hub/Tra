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

test('switch: market down -> framework read; breakdown -> blind read; otherwise -> framework read', () => {
  const raw = { verdict: 'DOWN', sizing: 'NONE' }, blind = { verdict: 'UP', sizing: 'QUARTER' };
  // Gate 0 RED wins even when the stock is also in a breakdown
  assert.deepEqual(st.computeTrials(snap({ aiRaw: raw, aiBlind: blind, g0Red: true, g1Breakdown: true })).switch,
    { verdict: 'DOWN', sizing: 'NONE', source: 'market' });
  assert.deepEqual(st.computeTrials(snap({ aiRaw: raw, aiBlind: blind, g0Red: false, g1Breakdown: true })).switch,
    { verdict: 'UP', sizing: 'QUARTER', source: 'stock' });
  assert.deepEqual(st.computeTrials(snap({ aiRaw: raw, aiBlind: blind })).switch,
    { verdict: 'DOWN', sizing: 'NONE', source: 'framework' });
  // the chosen read missing -> null, never a fallback
  assert.equal(st.computeTrials(snap({ aiRaw: raw, aiBlind: null, g1Breakdown: true })).switch, null);
  assert.equal(st.computeTrials(snap({ aiRaw: null, aiBlind: blind })).switch, null);
});
