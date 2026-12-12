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
 * instead of every gate holding a veto. The kept trials are unchanged. Any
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
  ruleFired: boolean;                 // Gate 1 breakdown / Gate 0 RED / Gate 5 / Pre-Gate overwrote the AI's read
  barsDir: number | null;             // last 3 bars: 1 GREEN, -1 RED, 0 mixed, null not read
  v2Low: { UP?: boolean; DOWN?: boolean } | null;  // price check: stock/sector already moving against
  session: { bars: number; netPct: number; direction: number } | null; // day so far
  deltaLean: number | null;           // options delta lean
  pctAbove50: number | null;          // % above the 50-day average
  g5Status: string | null;            // Gate 5 sector proxy color
};

const FLAT: Call = { verdict: 'FLAT', sizing: 'NONE' };

// S-3 switch: one situation check picks which read leads the call; the
// other gates stay evidence and never veto. From the Nov 30 - Dec 11 shadow
// runs (in-sample, 10 trading days): market down -> the framework read, which
// follows Gate 0 (70% vs 59% blind); stock in a Gate 1 breakdown -> the blind
// read, which may call a bounce (58% vs 47%); otherwise -> the framework read
// (57% vs 51%). null when the chosen read is missing; never a fallback guess.
function switchSource(s: Snapshot): 'market' | 'stock' | 'framework' {
  if (s.g0Red) return 'market';
  if (s.g1Breakdown) return 'stock';
  return 'framework';
}
function switchCall(s: Snapshot): (Call & { source: string }) | null {
  const source = switchSource(s);
  const read = source === 'stock' ? s.aiBlind : s.aiRaw;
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
};
