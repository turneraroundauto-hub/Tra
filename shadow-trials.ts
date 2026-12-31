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
 * S-4 (Dec 30, 2026, Mr. T: "focus on the accuracy of the day"; wording and
 * data list approved the same day): adds day_ai (a short prompt that asks only
 * about today's close, fed only same-day facts; no bar or price rule touches
 * its answer) and day_agree (stock since the open, its sector and SPY all
 * pointing the same way). The seven S-3 trials are unchanged. Both new trials
 * are DAY-only, so the LONG grader skips them. The day_ai wording is frozen
 * (DAY_PROMPT_VERSION): any edit is a new version and its count restarts.
 *
 * Same CommonJS rule as gate3-window.ts: no import/export statements.
 */

declare var module: { exports: any };
declare var require: any;
const g3wS = require('./gate3-window');

const TRIALS_VERSION = 'S-4';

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
  dayAi?: Call | null;                // S-4: the DAY-only prompt's answer
  dayFacts?: DayFacts | null;         // S-4: the same-day numbers it was given
};

// S-4: same-day facts. Every % is measured at one moment (the DAY read's asOf)
// from the same feed, so stock, sector and market compare like for like.
// null = not available, and is shown to the model as "unavailable".
type Move = { sinceOpen: number | null; sincePrev: number | null };
type DayFacts = {
  ticker: string; price: number; timeET: string; minutesLeft: number;
  flatRangePct: number | null;
  stock: Move; sector: Move; sectorLabel: string | null; spy: Move; qqq: Move;
  bars: number[];                     // % change of each finished 15-min bar today
  news: string | null;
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

const DAY_BAR_MS = 15 * 60000;
type DayBar = { t: string; o: number; c: number };
// One symbol's move at asOf, from its finished 15-min bars. Clean or nothing:
// no 9:30 bar -> no since-open number; the last finished bar must end at asOf,
// or the symbol is stale and both numbers are null.
function moveAt(bars: DayBar[] | null, prevClose: number | null, asOfMs: number, openMs: number): Move {
  const done = (bars || []).filter(b => Date.parse(b.t) >= openMs && Date.parse(b.t) + DAY_BAR_MS <= asOfMs);
  const last = done[done.length - 1];
  if (!last || Date.parse(last.t) + DAY_BAR_MS !== asOfMs) return { sinceOpen: null, sincePrev: null };
  const first = done[0];
  const pct = (from: any) => (isNum(from) && from > 0 ? (last.c - from) / from * 100 : null);
  return { sinceOpen: Date.parse(first.t) === openMs ? pct(first.o) : null, sincePrev: pct(prevClose) };
}
// Average of several proxies (e.g. USO + GLD). Any missing one -> null, so the
// sector number never silently changes meaning from one read to the next.
function averageMoves(moves: Move[]): Move {
  const avg = (k: 'sinceOpen' | 'sincePrev') => (moves.length && moves.every(m => isNum(m[k]))
    ? moves.reduce((a, m) => a + (m[k] as number), 0) / moves.length : null);
  return { sinceOpen: avg('sinceOpen'), sincePrev: avg('sincePrev') };
}

const DAY_PROMPT_VERSION = 'DP-1';
const DAY_SYSTEM_PROMPT = [
  "You are calling one stock's direction from now until today's market close. Ignore anything beyond today.",
  '',
  'Use only the facts given. Ask:',
  '1. Do the stock, its sector and the market point the same way?',
  '2. Is the stock moving more or less than its sector?',
  '3. Does the news explain the move, and is it fresh?',
  '',
  'UP = closes higher than the current price.',
  'DOWN = closes lower than the current price.',
  'FLAT = the facts conflict, or the stock should finish within the flat range given.',
  '',
  'UP and DOWN need equally strong evidence. If a fact says "unavailable", ignore it.',
  '',
  'Return only JSON:',
  '{"verdict":"UP|DOWN|FLAT","reason":"one plain sentence"}',
].join('\n');

function dayPct(v: number | null | undefined): string {
  return isNum(v) ? (v > 0 ? '+' : '') + v.toFixed(2) + '%' : 'unavailable';
}
function dayPromptMessage(f: DayFacts): string {
  const row = (label: string, m: Move) => `${label}: ${dayPct(m.sinceOpen)} since open, ${dayPct(m.sincePrev)} since yesterday's close`;
  const minus = (a: number | null, b: number | null) => (isNum(a) && isNum(b) ? a - b : null);
  return [
    `Stock: ${f.ticker}, $${f.price} at ${f.timeET} ET`,
    `Time left today: ${f.minutesLeft} min`,
    `Flat range: ${isNum(f.flatRangePct) ? 'within \u00b1' + f.flatRangePct.toFixed(2) + '%' : 'unavailable'}`,
    '',
    row('Stock', f.stock),
    row(`Sector (${f.sectorLabel || 'unavailable'})`, f.sector),
    row('SPY', f.spy),
    row('QQQ', f.qqq),
    row('Stock minus sector', { sinceOpen: minus(f.stock.sinceOpen, f.sector.sinceOpen), sincePrev: minus(f.stock.sincePrev, f.sector.sincePrev) }),
    '',
    `15-min bars today, oldest first: ${f.bars.length ? f.bars.map(dayPct).join(', ') : 'unavailable'}`,
    `News: ${f.news || 'none in the last 14 days'}`,
  ].join('\n');
}
// The headline with its age and who it is about (this stock, a related company, or the sector).
function dayNewsLine(news: any, maxAgeHours: number): string | null {
  if (!news || !news.headline || !(news.ageHours <= maxAgeHours)) return null;
  const about = news.basis === 'related' ? `about ${news.via || 'a related company'}, a related company`
    : news.basis === 'sector' ? 'about the sector' : 'about this stock';
  return `"${String(news.headline).replace(/"/g, "'").slice(0, 300)}" (${news.ageLabel || 'age unknown'}; ${about})`;
}
// All three agree. Same yardsticks as the Dec 14-29 rows that suggested it
// (64% on 159 calls): the stock since the open, its sector and SPY on the day.
function dayAgree(f: DayFacts | null | undefined): Call | null {
  if (!f || !isNum(f.stock.sinceOpen) || !isNum(f.sector.sincePrev) || !isNum(f.spy.sincePrev)) return null;
  const a = Math.sign(f.stock.sinceOpen), b = Math.sign(f.sector.sincePrev), c = Math.sign(f.spy.sincePrev);
  return a !== 0 && a === b && a === c ? (a > 0 ? { verdict: 'UP', sizing: 'QUARTER' } : { verdict: 'DOWN', sizing: 'NONE' }) : FLAT;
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
  // 7. S-4: the DAY-only prompt, exactly as answered.
  out.day_ai = s.dayAi ? { verdict: s.dayAi.verdict, sizing: s.dayAi.sizing } : null;
  // 8. S-4: stock, sector and SPY all agree.
  out.day_agree = dayAgree(s.dayFacts);
  return out;
}

const TRIAL_NAMES = ['live', 'live_long', 'ai_alone', 'ma50_proxy_day', 'blind_ai_alone', 'blind_core', 'switch', 'day_ai', 'day_agree'];
const DAY_ONLY_TRIALS = ['day_ai', 'day_agree']; // the LONG grader skips these

module.exports = {
  TRIALS_VERSION: TRIALS_VERSION,
  TRIAL_NAMES: TRIAL_NAMES,
  DAY_ONLY_TRIALS: DAY_ONLY_TRIALS,
  DAY_PROMPT_VERSION: DAY_PROMPT_VERSION,
  DAY_SYSTEM_PROMPT: DAY_SYSTEM_PROMPT,
  dayPromptMessage: dayPromptMessage,
  dayNewsLine: dayNewsLine,
  dayAgree: dayAgree,
  moveAt: moveAt,
  averageMoves: averageMoves,
  computeTrials: computeTrials,
  switchSource: switchSource,
  switchCall: switchCall,
  marketMove: marketMove,
  stockTrend: stockTrend,
  SWITCH_MARKET_PCT: SWITCH_MARKET_PCT,
  SWITCH_TREND_PCT: SWITCH_TREND_PCT,
};
