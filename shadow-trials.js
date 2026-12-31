'use strict';
const g3wS = require('./gate3-window');
const TRIALS_VERSION = 'S-4';
const FLAT = { verdict: 'FLAT', sizing: 'NONE' };
// Two-sided cutoffs: each is the framework's own down-side cutoff, mirrored
// up, so the switch reacts to a strong move either way (Mr. T, Dec 13: "I
// don't want this to have direction bias").
const SWITCH_MARKET_PCT = 1; // Gate 0 RED: SPY and QQQ both down more than 1%
const SWITCH_TREND_PCT = 25; // Gate 1 breakdown: down more than 25% over 60 sessions
const isNum = (v) => typeof v === 'number' && isFinite(v);
// +1 strong market up, -1 strong market down, 0 otherwise.
function marketMove(s) {
    const p = s.pattern;
    if (p && isNum(p.spy) && isNum(p.qqq)) {
        if (p.spy <= -SWITCH_MARKET_PCT && p.qqq <= -SWITCH_MARKET_PCT)
            return -1;
        if (p.spy >= SWITCH_MARKET_PCT && p.qqq >= SWITCH_MARKET_PCT)
            return 1;
        return 0;
    }
    return s.g0Red ? -1 : 0; // rows without pattern numbers (before this change)
}
// +1 strong 60-session run-up, -1 breakdown, 0 otherwise.
function stockTrend(s) {
    const p = s.pattern;
    if (p && isNum(p.c60)) {
        if (p.c60 < -SWITCH_TREND_PCT)
            return -1;
        if (p.c60 > SWITCH_TREND_PCT)
            return 1;
        return 0;
    }
    return s.g1Breakdown ? -1 : 0;
}
function switchSource(s) {
    const m = marketMove(s);
    if (m !== 0)
        return m > 0 ? 'market_up' : 'market_down';
    const t = stockTrend(s);
    if (t !== 0)
        return t > 0 ? 'stock_up' : 'stock_down';
    return 'framework';
}
function switchCall(s) {
    const source = switchSource(s);
    const read = source === 'stock_up' || source === 'stock_down' ? s.aiBlind : s.aiRaw;
    return read ? { verdict: read.verdict, sizing: read.sizing, source: source } : null;
}
const DAY_BAR_MS = 15 * 60000;
// One symbol's move at asOf, from its finished 15-min bars. Clean or nothing:
// no 9:30 bar -> no since-open number; the last finished bar must end at asOf,
// or the symbol is stale and both numbers are null.
function moveAt(bars, prevClose, asOfMs, openMs) {
    const done = (bars || []).filter(b => Date.parse(b.t) >= openMs && Date.parse(b.t) + DAY_BAR_MS <= asOfMs);
    const last = done[done.length - 1];
    if (!last || Date.parse(last.t) + DAY_BAR_MS !== asOfMs)
        return { sinceOpen: null, sincePrev: null };
    const first = done[0];
    const pct = (from) => (isNum(from) && from > 0 ? (last.c - from) / from * 100 : null);
    return { sinceOpen: Date.parse(first.t) === openMs ? pct(first.o) : null, sincePrev: pct(prevClose) };
}
// Average of several proxies (e.g. USO + GLD). Any missing one -> null, so the
// sector number never silently changes meaning from one read to the next.
function averageMoves(moves) {
    const avg = (k) => (moves.length && moves.every(m => isNum(m[k]))
        ? moves.reduce((a, m) => a + m[k], 0) / moves.length : null);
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
function dayPct(v) {
    return isNum(v) ? (v > 0 ? '+' : '') + v.toFixed(2) + '%' : 'unavailable';
}
function dayPromptMessage(f) {
    const row = (label, m) => `${label}: ${dayPct(m.sinceOpen)} since open, ${dayPct(m.sincePrev)} since yesterday's close`;
    const minus = (a, b) => (isNum(a) && isNum(b) ? a - b : null);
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
function dayNewsLine(news, maxAgeHours) {
    if (!news || !news.headline || !(news.ageHours <= maxAgeHours))
        return null;
    const about = news.basis === 'related' ? `about ${news.via || 'a related company'}, a related company`
        : news.basis === 'sector' ? 'about the sector' : 'about this stock';
    return `"${String(news.headline).replace(/"/g, "'").slice(0, 300)}" (${news.ageLabel || 'age unknown'}; ${about})`;
}
// All three agree. Same yardsticks as the Dec 14-29 rows that suggested it
// (64% on 159 calls): the stock since the open, its sector and SPY on the day.
function dayAgree(f) {
    if (!f || !isNum(f.stock.sinceOpen) || !isNum(f.sector.sincePrev) || !isNum(f.spy.sincePrev))
        return null;
    const a = Math.sign(f.stock.sinceOpen), b = Math.sign(f.sector.sincePrev), c = Math.sign(f.spy.sincePrev);
    return a !== 0 && a === b && a === c ? (a > 0 ? { verdict: 'UP', sizing: 'QUARTER' } : { verdict: 'DOWN', sizing: 'NONE' }) : FLAT;
}
// Every trial's DAY call. null = the trial couldn't read (missing input).
function computeTrials(s) {
    const seq = s.barsDir === null || s.barsDir === undefined ? null : { direction: s.barsDir };
    const out = {};
    // 1. Live D-2/D-3 exactly as shipped (the baseline).
    out.live = s.liveDay ? { verdict: s.liveDay.verdict, sizing: s.liveDay.sizing } : null;
    // 1b. Live LONG (A-1) as shipped, so DAY and LONG grades of every trial read side by side.
    out.live_long = s.liveLong ? { verdict: s.liveLong.verdict, sizing: s.liveLong.sizing } : null;
    // 2. The AI's read inside the framework, before the server's rules (reference: the switch's framework source).
    out.ai_alone = s.aiRaw ? { verdict: s.aiRaw.verdict, sizing: s.aiRaw.sizing } : null;
    // 3. 50-day + sector proxy + day so far, all three agreeing.
    if (s.pctAbove50 === null || s.pctAbove50 === undefined || !s.g5Status || !s.session)
        out.ma50_proxy_day = null;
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
