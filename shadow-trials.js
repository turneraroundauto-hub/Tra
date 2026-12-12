'use strict';
const g3wS = require('./gate3-window');
const TRIALS_VERSION = 'S-3';
const FLAT = { verdict: 'FLAT', sizing: 'NONE' };
// S-3 switch: one situation check picks which read leads the call; the
// other gates stay evidence and never veto. From the Nov 30 - Dec 11 shadow
// runs (in-sample, 10 trading days): market down -> the framework read, which
// follows Gate 0 (70% vs 59% blind); stock in a Gate 1 breakdown -> the blind
// read, which may call a bounce (58% vs 47%); otherwise -> the framework read
// (57% vs 51%). null when the chosen read is missing; never a fallback guess.
function switchSource(s) {
    if (s.g0Red)
        return 'market';
    if (s.g1Breakdown)
        return 'stock';
    return 'framework';
}
function switchCall(s) {
    const source = switchSource(s);
    const read = source === 'stock' ? s.aiBlind : s.aiRaw;
    return read ? { verdict: read.verdict, sizing: read.sizing, source: source } : null;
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
