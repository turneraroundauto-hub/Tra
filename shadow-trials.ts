'use strict';
/**
 * shadow-trials.ts -- the frozen DAY-call trials for the twice-a-day shadow
 * runs (Nov 25, 2026, Mr. T: "run the trials in complete shadow"). Pure logic:
 * given one snapshot of a ticker at a DAY read (the AI's own read before the
 * market rules, the live DAY call, the bars, the day so far, the price check,
 * options and trend inputs), returns every trial's DAY call. Nothing here
 * touches a live call; the runner in server.js stores the result in
 * shadow_day_trials and grades it at the close.
 *
 * S-1 (Nov 25): the first seven trials. S-2 (Nov 30) added two trials built
 * on the BLIND read (snapshot.aiBlind: the AI asked the same question with no
 * framework rules and no gate colors, ah.BLIND_SYSTEM_PROMPT).
 * S-3 (Dec 12, Mr. T: "remove the shadow trials that have not shown
 * progress ... write this as a new trial"): drops no_market_rules, bars_alone,
 * rules_plus_bars and options_lean (44-50% on 95-236 UP/DOWN calls, Nov 30 -
 * Dec 11) and adds `switch`: one situation check picks which read leads,
 * instead of every gate holding a veto. The switch is two-sided (a strong
 * move up counts like a strong move down) and reads signed numbers stored in
 * snapshot.pattern. The kept trials are unchanged. Any
 * change to a trial = a new version, and the comparison restarts. From S-3
 * every trial is also graded on the LONG rule (server.js gradeShadowLong,
 * patch34), so one row shows each call's DAY and LONG grade.
 *
 * Same CommonJS rule as gate3-window.ts: no import/export statements.
 */

declare var module: { exports: any };
declare var require: any;
const g3wS = require('./gate3-window');

const TRIALS_VERSION = 'S-3';

type Call = { verdict: string; sizing: string };
type Snapshot = {
  liveDay: Call | null;               // the DAY call live D-2/D-3 made from this snapshot
  liveLong?: Call | null;             // S-3: the LONG call live shipped from this snapshot (A-1 algorithm)
  aiRaw: Call | null;                 // the AI's own read, before any server market rule
  aiBlind?: Call | null;              // S-2: the AI's read with no rules and no gate colors in its prompt
  g0Red?: boolean | null;             // S-3: Gate 0 RED (SPY and QQQ both down >1%)
  g1Breakdown?: boolean | null;       // S-3: Gate 1 structural breakdown (down >25% over 60 sessions, the forceDown branch)
  pattern?: Pattern | null;           // S-3: signed numbers the switch reads, so a move up shows as clearly as a move down
  ruleFired: boolean;                 // Gate 1 breakdown / Gate 0 RED / Gate 5 / Pre-Gate overwrote the AI's read
  barsDir: number | null;             // last 3 bars: 1 GREEN, -1 RED, 0 mixed, null not read
  v2Low: { UP?: boolean; DOWN?: boolean } | null;  // price check: stock/sector already moving against
  session: { bars: number; netPct: number; direction: number } | null; // day so far
  deltaLean: number | null;           // options delta lean
  pctAbove50: number | null;          // % above the 50-day average
  g5Status: string | null;            // Gate 5 sector proxy color
};

// S-3 pattern numbers (signed %, all already fetched for the analysis; null = not available).
type Pattern = {
  spy: number | null; qqq: number | null;          // today's market move
  c14: number | null; c60: number | null;          // the stock's 14- and 60-session trend (Gate 1's inputs)
  tickerDay: number | null; proxyDay: number | null; // today's stock and proxy move (Gate 5's inputs)
  proxy: string | null;                            // proxy symbol(s), e.g. "SOXX"
};

const FLAT: Call = { verdict: 'FLAT', sizing: 'NONE' };

// Two-sided cutoffs: each is the framework's own down-side cutoff, mirrored
// up, so the switch reacts to a strong move either way (Mr. T, Dec 13: "I
// don't want this to have direction bias").
const SWITCH_MARKET_PCT = 1;   // Gate 0 RED: SPY and QQQ both down more than 1%
const SWITCH_TREND_PCT = 25;   // Gate 1 breakdown: down more than 25% over 60 sessions

const isNum = (v: any): v is number => typeof v === 'number' && isFinite(v);

// +1 strong market up, -1 strong market down, 0 otherwise.
function marketMove(s: Snapshot): number {
  const p = s.pattern;
  if (p && isNum(p.spy) && isNum(p.qqq)) {
    if (p.spy <= -SWITCH_MARKET_PCT && p.qqq <= -SWITCH_MARKET_PCT) return -1;
    if (p.spy >= SWITCH_MARKET_PCT && p.qqq >= SWITCH_MARKET_PCT) return 1;
    return 0;
  }
  return s.g0Red ? -1 : 0;     // rows without pattern numbers (before this change)
}
// +1 strong 60-session run-up, -1 breakdown, 0 otherwise.
function stockTrend(s: Snapshot): number {
  const p = s.pattern;
  if (p && isNum(p.c60)) {
    if (p.c60 < -SWITCH_TREND_PCT) return -1;
    if (p.c60 > SWITCH_TREND_PCT) return 1;
    return 0;
  }
  return s.g1Breakdown ? -1 : 0;
}

// S-3 switch: one situation check picks which read leads the call; the
// other gates stay evidence and never veto. Two-sided: a strong move up
// triggers the same branch as a strong move down.
//   1. Strong market move (SPY and QQQ both beyond +/-1%) -> the framework
//      read, which weighs the market (down side, Nov 30 - Dec 11: 70% vs
//      59% blind).
//   2. Strong stock trend (60-session change beyond +/-25%) -> the blind
//      read, which judges the stock on its own facts instead of the
//      framework's trend rules (down side: 58% vs 47%).
//   3. Otherwise -> the framework read (57% vs 51%).
// The up sides have no evidence yet (this stretch mostly fell); the source
// label carries the direction so the readout scores each side on its own.
// null when the chosen read is missing; never a fallback guess.
type SwitchSource = 'market_up' | 'market_down' | 'stock_up' | 'stock_down' | 'framework';
function switchSource(s: Snapshot): SwitchSource {
  const m = marketMove(s);
  if (m !== 0) return m > 0 ? 'market_up' : 'market_down';
  const t = stockTrend(s);
  if (t !== 0) return t > 0 ? 'stock_up' : 'stock_down';
  return 'framework';
}
function switchCall(s: Snapshot): (Call & { source: string }) | null {
  const source = switchSource(s);
  const read = source === 'stock_up' || source === 'stock_down' ? s.aiBlind : s.aiRaw;
  return read ? { verdict: read.verdict, sizing: read.sizing, source: source } : null;
}

// Every trial's DAY call. null = the trial couldn't read (missing input).
function computeTrials(s: Snapshot): Record<string, (Call & { source?: string }) | null> {
  const seq = s.barsDir === null || s.barsDir === undefined ? null : { direction: s.barsDir };
  const out: Record<string, (Call & { source?: string }) | null> = {};
  // 1. Live D-2/D-3 exactly as shipped (the baseline).
  out.live = s.liveDay ? { verdict: s.liveDay.verdict, sizing: s.liveDay.sizing } : null;
  // 1b. Live LONG (A-1) as shipped, so DAY and LONG grades of every trial read side by side.
  out.live_long = s.liveLong ? { verdict: s.liveLong.verdict, sizing: s.liveLong.sizing } : null;
  // 2. The AI's read inside the framework, before the server's rules (reference: the switch's framework source).
  out.ai_alone = s.aiRaw ? { verdict: s.aiRaw.verdict, sizing: s.aiRaw.sizing } : null;
  // 3. 50-day + sector proxy + day so far, all three agreeing.
  if (s.pctAbove50 === null || s.pctAbove50 === undefined || !s.g5Status || !s.session) out.ma50_proxy_day = null;
  else {
    const a = Math.sign(s.pctAbove50);
    const p = s.g5Status === 'GREEN' ? 1 : s.g5Status === 'RED' ? -1 : 0;
    const d = Math.sign(s.session.netPct);
    out.ma50_proxy_day = a !== 0 && a === p && a === d ? (a > 0 ? { verdict: 'UP', sizing: 'QUARTER' } : { verdict: 'DOWN', sizing: 'NONE' }) : FLAT;
  }
  // 4. The blind read alone.
  out.blind_ai_alone = s.aiBlind ? { verdict: s.aiBlind.verdict, sizing: s.aiBlind.sizing } : null;
  // 5. Blind read + bars + price check + day so far, via the live g3w.dayCall.
  out.blind_core = s.aiBlind && seq
    ? (function () { const d = g3wS.dayCall(s.aiBlind, seq, { v2Low: s.v2Low || null, session: s.session || null }); return d ? { verdict: d.verdict, sizing: d.sizing } : null; })()
    : null;
  // 6. S-3: the switch.
  out.switch = switchCall(s);
  return out;
}

const TRIAL_NAMES = ['live', 'live_long', 'ai_alone', 'ma50_proxy_day', 'blind_ai_alone', 'blind_core', 'switch'];

module.exports = {
  TRIALS_VERSION: TRIALS_VERSION,
  TRIAL_NAMES: TRIAL_NAMES,
  computeTrials: computeTrials,
  switchSource: switchSource,
  switchCall: switchCall,
  marketMove: marketMove,
  stockTrend: stockTrend,
  SWITCH_MARKET_PCT: SWITCH_MARKET_PCT,
  SWITCH_TREND_PCT: SWITCH_TREND_PCT,
};
