'use strict';
const g3wS = require('./gate3-window');
const TRIALS_VERSION = 'S-2';
const FLAT = { verdict: 'FLAT', sizing: 'NONE' };
const DELTA_BAND = 0.15;
function barsCall(dir) {
    if (dir === null || dir === undefined)
        return null;
    return dir > 0 ? { verdict: 'UP', sizing: 'QUARTER' } : dir < 0 ? { verdict: 'DOWN', sizing: 'NONE' } : FLAT;
}
// Every trial's DAY call. null = the trial couldn't read (missing input).
function computeTrials(s) {
    const seq = s.barsDir === null || s.barsDir === undefined ? null : { direction: s.barsDir };
    const out = {};
    // 1. Live D-2/D-3 exactly as shipped.
    out.live = s.liveDay ? { verdict: s.liveDay.verdict, sizing: s.liveDay.sizing } : null;
    // 2. AI's own read + bars + price check + day so far, no market rules.
    out.no_market_rules = s.aiRaw && seq
        ? (function () { const d = g3wS.dayCall(s.aiRaw, seq, { v2Low: s.v2Low || null, session: s.session || null }); return d ? { verdict: d.verdict, sizing: d.sizing } : null; })()
        : null;
    // 3. AI's own read alone.
    out.ai_alone = s.aiRaw ? { verdict: s.aiRaw.verdict, sizing: s.aiRaw.sizing } : null;
    // 4. Bars alone: green UP, red DOWN, mixed FLAT.
    out.bars_alone = barsCall(s.barsDir);
    // 5. Market rules + bars, no AI: a fired rule starts from DOWN and the bars refine it; otherwise bars alone.
    out.rules_plus_bars = !seq ? null : s.ruleFired
        ? (function () { const d = g3wS.dayCall({ verdict: 'DOWN', sizing: 'NONE' }, seq, {}); return d ? { verdict: d.verdict, sizing: d.sizing } : null; })()
        : barsCall(s.barsDir);
    // 6. Options delta lean: beyond +/-0.15 calls the direction, else FLAT.
    out.options_lean = s.deltaLean === null || s.deltaLean === undefined ? null
        : s.deltaLean > DELTA_BAND ? { verdict: 'UP', sizing: 'QUARTER' } : s.deltaLean < -DELTA_BAND ? { verdict: 'DOWN', sizing: 'NONE' } : FLAT;
    // 7. 50-day + sector proxy + day so far, all three agreeing.
    if (s.pctAbove50 === null || s.pctAbove50 === undefined || !s.g5Status || !s.session)
        out.ma50_proxy_day = null;
    else {
        const a = Math.sign(s.pctAbove50);
        const p = s.g5Status === 'GREEN' ? 1 : s.g5Status === 'RED' ? -1 : 0;
        const d = Math.sign(s.session.netPct);
        out.ma50_proxy_day = a !== 0 && a === p && a === d ? (a > 0 ? { verdict: 'UP', sizing: 'QUARTER' } : { verdict: 'DOWN', sizing: 'NONE' }) : FLAT;
    }
    // S-2. 8. The blind read alone.
    out.blind_ai_alone = s.aiBlind ? { verdict: s.aiBlind.verdict, sizing: s.aiBlind.sizing } : null;
    // S-2. 9. The 64% stack on the blind read: blind AI + bars + price check +
    // day so far, through the same g3w.dayCall live uses. No market rules anywhere.
    out.blind_core = s.aiBlind && seq
        ? (function () { const d = g3wS.dayCall(s.aiBlind, seq, { v2Low: s.v2Low || null, session: s.session || null }); return d ? { verdict: d.verdict, sizing: d.sizing } : null; })()
        : null;
    return out;
}
const TRIAL_NAMES = ['live', 'no_market_rules', 'ai_alone', 'bars_alone', 'rules_plus_bars', 'options_lean', 'ma50_proxy_day', 'blind_ai_alone', 'blind_core'];
module.exports = {
    TRIALS_VERSION: TRIALS_VERSION,
    TRIAL_NAMES: TRIAL_NAMES,
    DELTA_BAND: DELTA_BAND,
    computeTrials: computeTrials,
};
