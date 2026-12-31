'use strict';
/**
 * analyze-helpers.js — pure, side-effect-free pieces of the /analyze
 * pipeline, extracted out of server.js's monolithic body (Aug 16, 2026,
 * Phase 4 of the TypeScript adoption plan — mirrored from trade-verdict's
 * CLAUDE.md, "Engineering: TypeScript adoption path" — this is the real
 * backend, Tra, the actual deploy target for this change).
 *
 * Why this file exists: server.js has no module.exports at all (it's the
 * Express app entrypoint, and calls app.listen() at the bottom — requiring
 * it as a module would start a real server as a side effect), so none of
 * its internal functions were ever unit-testable directly. These four
 * are exactly the ones that have shipped real, hard-to-spot production
 * bugs before (the Aug 13, 2026 Gate 5 forceDown-unreachable bug lived in
 * evaluateProxyStatus/normalizeMarketReading; the Aug 16, 2026 LOW-confidence
 * gap and the price-confirmed-confidence redefinition both lived in
 * priceConfirmedConfidence) — see trade-verdict's CLAUDE.md for the full
 * incident writeups. Moving them here is a pure code-motion refactor: same
 * names, same bodies, same behavior, just requirable in isolation so
 * trade-verdict's Phase 4 test suite (tests/analyze-helpers.test.js,
 * mirrored here too) can exercise them directly instead of only via a
 * throwaway simulation script.
 *
 * Required via plain CommonJS `require("./analyze-helpers")` in
 * server.js, exactly like gates-extended.js — same CommonJS/ESM
 * constraint applies (see gates-extended.ts's own header comment for the
 * full story: a real `import`/`export` statement here, even type-only,
 * makes tsc emit a trailing `export {}` that flips Node's module-type
 * auto-detection to ESM and silently discards `module.exports` at
 * runtime). Zero `import`/`export` statements in this file for that
 * reason. Compiled via tsconfig.build.json, same as gates-extended.ts's
 * own conversion — tsc emits analyze-helpers.js in place.
 */
declare var module: { exports: any };

interface MarketReading {
  pct: number;
  change: string | undefined;
}

interface ProxyStatusResult {
  status: 'GREEN' | 'YELLOW' | 'RED';
  note: string;
}

// Parses a formatted "+1.23%"/"-4.5%" string (the shape sectorContext's
// per-symbol fields actually arrive in from every tier's client) into a
// number.
function parsePctString(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const n = parseFloat(s.replace('%', ''));
  return Number.isFinite(n) ? n : null;
}

// Same tolerance gates-extended.ts's proxyCoherenceCheck() already uses
// (COHERENCE_FLAT_BAND_PCT) to decide a move is real, not noise -- kept as
// its own local constant rather than importing that one, since exporting a
// value tuned for one specific check to double as a generic threshold here
// would couple the two for no real reason.
const CONFIDENCE_NEGLIGIBLE_MOVE_PCT = 1.0;

// Below this rolling correlation (Sep 13, 2026), Gate 5's own proxy isn't a
// reliable enough relationship for two-signal agreement to justify HIGH --
// a different question from regimeValidation()'s own BROKEN ceiling (0.0)
// and DEGRADING delta (-0.30), which measure whether the fit has CHANGED,
// not whether it was ever STRONG. A ticker can sit "INTACT" (unchanged from
// its own historical baseline) while that baseline itself was never tight
// enough to trust -- confirmed against real verdict_log data: ALAB's Gate 5
// proxy (TSM) reads rolling_r 0.49 against a 0.66 baseline, state INTACT,
// yet 0 of ALAB's 8 real UP verdicts graded TRUE. Consumed by server.js's
// single post-parse confidence-ceiling clamp (applied once, after every
// branch that can set confidence, including the model's own self-assigned
// value on a "clean" verdict with no override at all -- ALAB's actual
// failure shape, since none of its misses ever tripped another gate) --
// not threaded into priceConfirmedConfidence() itself, since that function
// only fires on specific override branches and a "clean" verdict never
// reaches it.
const PROXY_FIT_FLOOR = 0.5;

// CONFIDENCE, redefined (Aug 16, 2026) as price-confirmed corroboration,
// not "did a rule fire": HIGH requires the ticker's own price move AND its
// proxy/sector's move to both independently agree with the asserted
// direction; MEDIUM is a real, clean trigger with no independent price
// data to confirm or deny it; LOW is a signal that IS available moving
// opposite the asserted direction -- the math and the chart disagreeing.
// A move inside +/-CONFIDENCE_NEGLIGIBLE_MOVE_PCT counts as unavailable,
// not agreeing or disagreeing -- confidence should never hinge on noise,
// same reasoning proxyCoherenceCheck's own flat band already applies.
// direction is "UP" or "DOWN"; tickerPct/proxyPct are the already-computed
// session % moves (see the /analyze handler's own comment on why those two
// specific fields are what's actually populated on the request).
function priceConfirmedConfidence(direction: 'UP' | 'DOWN', tickerPct: number | null, proxyPct: number | null): 'HIGH' | 'MEDIUM' | 'LOW' {
  const sign = direction === 'DOWN' ? -1 : 1;
  const isReal = (v: number | null): v is number => v != null && Math.abs(v) > CONFIDENCE_NEGLIGIBLE_MOVE_PCT;
  const agrees = (v: number | null): boolean => isReal(v) && Math.sign(v) === sign;
  const disagrees = (v: number | null): boolean => isReal(v) && Math.sign(v) === -sign;
  if (disagrees(tickerPct) || disagrees(proxyPct)) return 'LOW';
  if (agrees(tickerPct) && agrees(proxyPct)) return 'HIGH';
  return 'MEDIUM'; // nothing to confirm or deny it with, or only one side does
}

// Applied once in /analyze, after every branch that can set confidence
// (including the model's own self-assigned value on a "clean" verdict with
// no override at all) -- not threaded into priceConfirmedConfidence()
// itself, since that function only ever fires on specific override
// branches and can't reach a clean verdict's confidence at all. See
// PROXY_FIT_FLOOR's own comment for why this exists and what real data
// motivated it. Extracted as its own small, named, testable function
// rather than an inline conditional in server.js -- same "this function
// class has shipped real bugs before, give it real coverage" reasoning
// this whole file already exists for.
function applyProxyFitCeiling(confidence: 'HIGH' | 'MEDIUM' | 'LOW', proxyFit: number | null | undefined): 'HIGH' | 'MEDIUM' | 'LOW' {
  if (confidence === 'HIGH' && typeof proxyFit === 'number' && proxyFit < PROXY_FIT_FLOOR) return 'MEDIUM';
  return confidence;
}

// Historical-accuracy confidence ceiling (Sep 14, 2026). The proxy-fit
// ceiling above catches a structurally weak proxy relationship; this
// catches a different, real failure shape found the same way ALAB's own
// was: a ticker whose pooled, cross-user grading history in THIS SAME
// DIRECTION has been wrong most of the time, independent of how sound
// today's trigger or proxy look on paper. Direction-specific on purpose
// -- a ticker's overall accuracy can look fine while one direction is
// consistently bad (exactly ALAB's shape: 0/8 real UP verdicts graded
// TRUE), so this must be compared against the SAME direction as the
// verdict being shipped, not a pooled average across both.
// Confirmed via AskUserQuestion (Sep 14, 2026): confidence-cap only, same
// one-step HIGH->MEDIUM shape as applyProxyFitCeiling -- deliberately
// never touches sizing or the verdict direction itself. A stronger
// intervention (capping sizing, or suppressing the verdict to FLAT) was
// explicitly considered and rejected: forcing a ticker to FLAT whenever
// its own history looks bad would create a "stopped clock" problem --
// that ticker could never ship a real verdict in that direction again to
// actually prove it's improved, since nothing would ever get graded
// going forward. 40% is a reasonable-but-arbitrary floor (meaningfully
// worse than a coin flip, not just "any miss"), same calibration posture
// as PROXY_FIT_FLOOR and every other threshold in this file seeded from
// judgment rather than a data fit -- revisit once enough real
// same-direction grades accumulate per ticker to check whether 40 is
// picking up real signal or just noise at small sample sizes.
const HISTORICAL_ACCURACY_FLOOR_PCT = 40;
function applyHistoricalAccuracyCeiling(confidence: 'HIGH' | 'MEDIUM' | 'LOW', sameDirectionPct: number | null | undefined): 'HIGH' | 'MEDIUM' | 'LOW' {
  if (confidence === 'HIGH' && typeof sameDirectionPct === 'number' && sameDirectionPct < HISTORICAL_ACCURACY_FLOOR_PCT) return 'MEDIUM';
  return confidence;
}

// Normalizes a marketData[symbol] entry into {pct, change}. Handles both
// shapes actually seen in this codebase: a real {price,change,pct,direction}
// object (the server's own internal marketCache) and a bare "+1.23%"/
// "-4.5%" string (what every tier's client actually sends as
// sectorContext[symbol]). Returns null when neither shape yields a usable
// number, so the caller can filter it out the same way a missing symbol
// already was.
function normalizeMarketReading(raw: any): MarketReading | null {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const pct = parsePctString(raw);
    return pct === null ? null : { pct, change: raw };
  }
  if (typeof raw === 'object' && typeof raw.pct === 'number') {
    return { pct: raw.pct, change: raw.change };
  }
  return null;
}

// ─── EVALUATE PROXY STATUS ────────────────────────────────────────
// BUG FIX (Aug 13, 2026): this previously read marketData[symbol].pct
// directly, assuming an object shape. Every tier's client actually sends
// sectorContext[symbol] as a bare formatted `.change` string -- so `.pct`
// was always undefined, avgPct was always 0, and this function could
// NEVER return RED or YELLOW through /analyze, for any ticker, regardless
// of how far TSM/KOSPI/XBI/etc had actually moved. Fixed by normalizing
// each reading through normalizeMarketReading() above, which parses the
// real string wire format (and still accepts an object, so nothing that
// already passed real objects here breaks). Also fixed a second, smaller
// latent bug in the same function: changeStr rebuilt symbol labels by
// re-indexing the post-filter `readings` array against the pre-filter
// `symbols` array, which mislabels a reading whenever an earlier symbol
// in a multi-symbol rule (e.g. the TSM+KOSPI combined rule) fails to
// resolve -- symbol and reading are now kept paired together instead.
function evaluateProxyStatus(proxyRule: any, marketData: Record<string, any>): ProxyStatusResult {
  const symbols: string[] = proxyRule.proxy.symbols;
  const readings = symbols
    .map((s) => ({ symbol: s, reading: normalizeMarketReading(marketData[s.toLowerCase()]) }))
    .filter((x): x is { symbol: string; reading: MarketReading } => !!x.reading);

  if (!readings.length) return { status: 'GREEN', note: proxyRule.proxy.rationale };

  const avgPct = readings.reduce((a, x) => a + x.reading.pct, 0) / readings.length;
  const anyRedFlag = readings.some((x) => x.reading.pct <= -3);

  let status: ProxyStatusResult['status'] = 'GREEN';
  if (anyRedFlag || avgPct <= -3) status = 'RED';
  else if (avgPct <= -1) status = 'YELLOW';

  const changeStr = readings.map((x) => `${x.symbol} ${x.reading.change || '?'}`).join(', ');

  return {
    status,
    note: `${proxyRule.proxy.name}: ${changeStr}. ${proxyRule.proxy.rationale}`,
  };
}

// verdict_log.gates (Oct 19, 2026): each gate's color for one verdict, so
// accuracy can later be broken down by any gate. Only the G3 note is kept
// (it says how many bars the gate actually saw); other notes are left out
// to keep rows small. A missing gate is stored as null, never guessed.
// opts.g3Read === false (Oct 19, 2026): Gate 3 had no bar data, so its
// stored color is null ("not read"), never the YELLOW the model writes for
// "no opening bar data" -- that YELLOW looked identical to a real Yellow read.
function gatesForLog(gates: any, opts?: { g3Read?: boolean }): any {
  const g = gates || {};
  const st = (k: string) => (g[k] && typeof g[k].status === "string") ? g[k].status : null;
  const g3Read = !(opts && opts.g3Read === false);
  return {
    pre_gate: st("pre_gate"),
    sector:   st("sector"),
    g1:       st("g1_prewindow"),
    g2:       st("g2_catalyst"),
    g3:       g3Read ? st("g3_openbar") : null,
    g4:       st("g4_phase"),
    g5:       st("g5_korea"),
    g3_note:  g3Read
      ? ((g.g3_openbar && typeof g.g3_openbar.note === "string") ? g.g3_openbar.note : null)
      : "not read: no bar data",
  };
}

// The numbers behind each gate's color (Oct 19, 2026), stored in
// verdict_log.gates.inputs so a later query can test which definition
// actually predicts outcomes. Pure shaping only: numbers rounded to 2
// decimals, anything missing is null (never guessed).
function num(x: any): number | null {
  return (typeof x === "number" && isFinite(x)) ? Math.round(x * 100) / 100 : null;
}
function barsForLog(bars: any): any {
  if (!Array.isArray(bars) || !bars.length) return null;
  return bars.map((b: any) => ({ t: b.t || null, o: num(b.o), h: num(b.h), l: num(b.l), c: num(b.c), v: typeof b.v === "number" ? b.v : null }));
}
// Gate 4 record-only input (Oct 28, 2026): how far the price sits from its
// 50-day average, in %. Logged so the learning loop can test the proposed
// "stretched above the 50-day bumps one phase" modifier; nothing reads it
// for a verdict. A Sep-Oct backtest (217 graded calls) found only 10
// stretched (>=10%) GREEN/YELLOW cases and no hit-rate gap, so there is no
// cutoff to build on yet. Null without 50 closes or a price.
function pctAboveSma(closes: any, price: any, n: number): { sma: number; pct: number } | null {
  if (!Array.isArray(closes)) return null;
  const c = closes.map(Number).filter(v => isFinite(v) && v > 0);
  const p = Number(price);
  if (c.length < n || !isFinite(p) || p <= 0) return null;
  const sma = c.slice(-n).reduce((a, b) => a + b, 0) / n;
  return { sma: +sma.toFixed(4), pct: +((p / sma - 1) * 100).toFixed(2) };
}
// Best-fit proxy (Oct 28, 2026): of the regime checks run against each of a
// rule's proxy symbols, keep the one with the highest rolling correlation.
// UNKNOWN results (too little data) lose to any real reading.
function pickBestRegime(tried: Array<{ symbol: string; result: any }>): { symbol: string; result: any } | null {
  let best: { symbol: string; result: any } | null = null;
  for (const t of tried || []) {
    if (!t || !t.result) continue;
    if (!best) { best = t; continue; }
    const bu = best.result.state === "UNKNOWN", tu = t.result.state === "UNKNOWN";
    if (tu) continue;
    if (bu || Number(t.result.rolling) > Number(best.result.rolling)) best = t;
  }
  return best;
}
// Live price from one Alpaca stock snapshot (Oct 28, 2026, auto-refresh).
// Price = the latest IEX trade (fallback: the day's bar close). % change is
// measured against the SAME previous close the cards use (Finnhub's pc,
// passed in) so a refreshed % lines up with the card; Alpaca's own
// prevDailyBar close (IEX-only) is the fallback when that isn't known.
function livePriceFromSnapshot(snap: any, prevClose: number | null): { price: number; pct: number | null } | null {
  if (!snap) return null;
  const t = snap.latestTrade || snap.LatestTrade;
  const d = snap.dailyBar || snap.DailyBar;
  const pd = snap.prevDailyBar || snap.PrevDailyBar;
  const price = Number(t && t.p) > 0 ? Number(t.p) : Number(d && d.c) > 0 ? Number(d.c) : null;
  if (price == null) return null;
  const base = typeof prevClose === "number" && prevClose > 0 ? prevClose : Number(pd && pd.c) > 0 ? Number(pd.c) : null;
  return { price: +price.toFixed(4), pct: base ? +(((price - base) / base) * 100).toFixed(4) : null };
}

// Market-open push body (Oct 28, 2026; finally live -- Tra #117 sat unmerged
// as a draft since Sep 22 while the mirror carried it). The Sector Pulse's
// first sentence when there is one, else the Gate note. Capped at 140
// characters so Android doesn't cut the notification mid-word.
function pulsePushBody(cache: any): string {
  const pulse = cache && cache.pulse ? String(cache.pulse).trim() : "";
  if (pulse) {
    const splitAt = pulse.indexOf(". ");
    const first = splitAt > 0 ? pulse.slice(0, splitAt + 1) : pulse;
    return first.length > 140 ? first.slice(0, 139).trimEnd() + "\u2026" : first;
  }
  return cache && cache.gateNote ? String(cache.gateNote).slice(0, 110) : "Check today's read.";
}

// Pre-Gate cache lifetime (Oct 28, 2026). A real result is kept 24h; a
// FAILED check (SEC down, timeout) used to be cached as GREEN for the same
// 24h, leaving those tickers unscreened all day after a brief SEC outage.
// A failure is now kept only PRE_GATE_FAILED_RETRY_MS, then re-checked.
const PRE_GATE_FAILED_RETRY_MS = 10 * 60 * 1000;
function preGateCacheMs(result: any, normalMs: number): number {
  return result && result.checkFailed ? PRE_GATE_FAILED_RETRY_MS : normalMs;
}
// Dec 31, 2026: SEC's search answered HTTP 500 for 12 minutes and ten tickers
// were shown "clear" without being checked. A failed check is now UNKNOWN
// ("not checked"): it never counts as clear and never counts against a stock.
const PRE_GATE_LAST_GOOD_MAX_MS = 7 * 24 * 60 * 60 * 1000;
function preGateNotChecked(): any {
  return { status: "UNKNOWN", hardTrigger: false, checkFailed: true, note: "SEC filings not checked: the SEC site didn't answer. It will be tried again in about 10 minutes." };
}
// Cache entry after a check. On a failure the last real result (up to 7 days
// old) stands in, says so, and still counts as failed so it is retried soon.
function settlePreGate(fresh: any, prev: any, nowMs: number): { data: any; time: number; good: any } {
  if (fresh && !fresh.checkFailed) return { data: fresh, time: nowMs, good: { data: fresh, time: nowMs } };
  const good = prev && prev.good && nowMs - prev.good.time <= PRE_GATE_LAST_GOOD_MAX_MS ? prev.good : null;
  if (!good) return { data: fresh, time: nowMs, good: null };
  const day = new Date(good.time).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
  return { data: { ...good.data, checkFailed: true, note: `${good.data.note} (Last checked ${day}; the SEC site isn't answering now.)` }, time: nowMs, good: good };
}

// Confidence v2 -- SHADOW ONLY (Oct 28, 2026). Live confidence on a "clean"
// call is still the model's own rubric ("LOW: any YELLOW in critical
// gates"), which made every FLAT LOW (364 of 364) and did not predict misses
// (DOWN-LOW right more often than DOWN-MEDIUM). Mr. T chose the
// price-confirmed rule for every call, recorded beside the live label and
// graded, before anything user-facing changes.
// UP/DOWN: priceConfirmedConfidence + the same two ceilings live uses.
// FLAT: HIGH when the stock and its proxy are both quiet (within the same
// +/-1% band), LOW when both move the same way beyond it (a breakout may be
// starting), MEDIUM otherwise (one moving, opposite moves, or missing data).
function flatPriceConfidence(tickerPct: number | null, proxyPct: number | null): 'HIGH' | 'MEDIUM' | 'LOW' {
  const has = (v: number | null): v is number => v != null && isFinite(v);
  const quiet = (v: number | null) => has(v) && Math.abs(v) <= CONFIDENCE_NEGLIGIBLE_MOVE_PCT;
  const moving = (v: number | null) => has(v) && Math.abs(v) > CONFIDENCE_NEGLIGIBLE_MOVE_PCT;
  if (quiet(tickerPct) && quiet(proxyPct)) return 'HIGH';
  if (moving(tickerPct) && moving(proxyPct) && Math.sign(tickerPct as number) === Math.sign(proxyPct as number)) return 'LOW';
  return 'MEDIUM';
}
function confidenceV2(verdict: string, tickerPct: number | null, proxyPct: number | null, proxyFit: number | null | undefined, sameDirectionPct: number | null | undefined): 'HIGH' | 'MEDIUM' | 'LOW' | null {
  if (verdict === 'FLAT') return flatPriceConfidence(tickerPct, proxyPct);
  if (verdict !== 'UP' && verdict !== 'DOWN') return null;
  let c = priceConfirmedConfidence(verdict, tickerPct, proxyPct);
  c = applyProxyFitCeiling(c, proxyFit);
  return applyHistoricalAccuracyCeiling(c, sameDirectionPct);
}

// Agitator topical pool (Oct 28, 2026): put articles that mention the
// topic's own words first and, when at least one does, send only those to
// the model -- its "always pick the closest" rule otherwise picked an
// unrelated story from a generic news batch. Whole-word, case-insensitive,
// words of 3+ letters minus common filler. No match -> the pool unchanged.
const TOPIC_STOPWORDS = new Set(["the", "and", "for", "with", "from", "that", "this", "are", "was", "will", "has", "have", "its", "into", "over", "about", "after", "news", "stock", "stocks", "price", "prices", "market", "markets", "today", "new"]);
function rankTopicalArticles(query: string, articles: any[]): { articles: any[]; matched: number } {
  const list = Array.isArray(articles) ? articles : [];
  const words = String(query || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !TOPIC_STOPWORDS.has(w));
  if (!words.length) return { articles: list, matched: 0 };
  const res = words.map(w => new RegExp("\\b" + w + "\\b", "i"));
  const hits = list.filter(a => { const t = `${a && a.headline || ""} ${a && a.summary || ""}`; return res.some(r => r.test(t)); });
  return hits.length ? { articles: hits, matched: hits.length } : { articles: list, matched: 0 };
}
// Agitator topical path (Dec 29, 2026). Freshness is measured from the cited
// article's real publish time, never guessed by the model (a 20-month-old
// story once scored 78). Halves every 48 h: new 100, 1 day 71, 2 days 50,
// 1 week 9, 2 weeks 1. The half-life is a starting guess.
const FRESHNESS_HALF_LIFE_HOURS = 48;
function freshnessFromAge(publishedAtMs: any, nowMs: number): number | null {
  if (typeof publishedAtMs !== "number" || !Number.isFinite(publishedAtMs)) return null;
  const hours = Math.max(0, (nowMs - publishedAtMs) / 3600000);
  return Math.round(100 * Math.pow(0.5, hours / FRESHNESS_HALF_LIFE_HOURS));
}
// Model-suggested related companies: shape check only. The server still has to
// confirm each ticker's real company name and live price.
function parseSuggestedCompanies(raw: any, exclude: string[]): { symbol: string; name: string }[] {
  const seen = new Set((exclude || []).map(s => String(s).toUpperCase()));
  const out: { symbol: string; name: string }[] = [];
  for (const r of (Array.isArray(raw) ? raw : [])) {
    const symbol = String((r && r.ticker) || "").trim().toUpperCase();
    const name = String((r && r.name) || "").trim();
    if (!/^[A-Z]{1,5}$/.test(symbol) || !name || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push({ symbol, name });
    if (out.length >= 5) break;
  }
  return out;
}
// Does the suggested name belong to the ticker's real company? Compares the
// first word ("Amazon" vs "Amazon.com Inc"), so a right name on a wrong ticker
// is rejected.
function suggestedNameMatches(suggested: any, realName: any): boolean {
  const first = (t: any) => (String(t || "").toLowerCase().replace(/^the\s+/, "").split(/\s+/)[0] || "").replace(/[^a-z0-9]/g, "");
  const a = first(suggested), b = first(realName);
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}
function gateInputsForLog(x: any): any {
  const r = x || {};
  const g1 = r.gate1 || {}, rule = r.rule || {}, m = r.metrics || {}, ob = r.openingBar, coh = r.coherence;
  const proxy = rule.proxy || {};
  return {
    g1: { branch: g1.branch || null, change14: num(g1.change14), change60: num(g1.change60), force_down: !!g1.forceDown },
    g2: {
      type: r.type || null,
      corroboration: typeof r.corroborationCount === "number" ? r.corroborationCount : null,
      proxy: proxy.name || null,
      proxy_symbols: Array.isArray(proxy.symbols) ? proxy.symbols : null,
      proxy_tier: rule.tier || null,
      proxy_r: num(typeof rule.r === "string" ? Number(rule.r) : rule.r),
      dynamic: !!rule.dynamicallyResolved,
    },
    g3: {
      source: r.windowMode ? "window" : "opening_bar",
      read: !!r.g3Read,
      bars: r.windowMode
        ? barsForLog(r.windowBars)
        : (ob ? [{ t: null, o: num(ob.open), h: num(ob.high), l: num(ob.low), c: num(ob.close), v: typeof ob.volume === "number" ? ob.volume : null }] : null),
    },
    g4: (() => {
      const ext = pctAboveSma(r.dailyCloses, m.price, 50);
      return { range_position: num(m.rangePosition), price: num(m.price), week52hi: num(m.week52hi), week52lo: num(m.week52lo),
               sma50: ext ? ext.sma : null, pct_above_50d: ext ? ext.pct : null };
    })(),
    g5: {
      ticker_pct: num(r.tickerPct), proxy_pct: num(r.proxyPct),
      regime: (r.regime && r.regime.state) || null,
      rolling_r: num(r.regime && r.regime.rolling != null ? Number(r.regime.rolling) : null),
      coherence: coh ? { case: coh.case ?? null, verdict: coh.verdict || null, force_down: !!coh.forceDown } : null,
    },
    red_count: typeof r.redCount === "number" ? r.redCount : null,
    override: r.override || null,
  };
}

// Same-session FLAT band (Oct 19, 2026): a FLAT called late in the day has
// little time left to move, so a fixed band let it score almost
// automatically. For a same-session window the band scales by the square
// root of the share of the session still left at issue (floored at 15 min).
// Multi-session windows return null: the caller keeps its existing scale.
function sameSessionFlatScale(issueMinutesET: number, closeMin: number, sessions: number): number | null {
  if (sessions !== 0) return null;
  const OPEN = 570;
  const len = Math.max(closeMin - OPEN, 15);
  const left = Math.min(Math.max(closeMin - issueMinutesET, 15), len);
  return Math.sqrt(left / len);
}


// Gate 0 (Oct 19, 2026): the ONE set of market-gate rules. /market and the
// boot/9:30 cache warm used to each carry their own copy, and the warm copy
// turned ONE index down >1% into RED ("both down") -- which forces DOWN in
// /analyze. Both paths call this now. `data` is the /market quote map
// ({spy, qqq, btc, tsm, ...}, each {change, pct}).
function computeGate0(data: any): { gateStatus: string; gateNote: string; btcSignal: string; tsmWarning: string | null } {
  const d = data || {};
  const pct = (k: string) => (d[k] && typeof d[k].pct === "number") ? d[k].pct : 0;
  const chg = (k: string) => (d[k] && d[k].change) ? d[k].change : "?";
  const spyPct = pct("spy"), qqqPct = pct("qqq"), btcPct = pct("btc"), tsmPct = pct("tsm");
  const head = `SPY ${chg("spy")} QQQ ${chg("qqq")} — `;
  let gateStatus: string, rule: string;
  if (spyPct <= -1 && qqqPct <= -1)      { gateStatus = "RED";    rule = "both down >1%, broad market failure, risk-off"; }
  else if (spyPct <= -1 || qqqPct <= -1) { gateStatus = "YELLOW"; rule = "one index down >1%, sector rotation risk, cut size 50%"; }
  else if (spyPct <= -0.5 || qqqPct <= -0.5) { gateStatus = "YELLOW"; rule = "market under pressure, cut size 50%"; }
  else if (spyPct < 0 && qqqPct < 0)     { gateStatus = "GREEN";  rule = "both slightly negative, proceed with caution, half size"; }
  else if (spyPct < 0 || qqqPct < 0)     { gateStatus = "GREEN";  rule = "mixed signals, proceed at reduced size"; }
  else if (spyPct >= 0.5 && qqqPct >= 0.5) { gateStatus = "GREEN"; rule = "both up >0.5%, strong tailwind, full proceed"; }
  else                                   { gateStatus = "GREEN";  rule = "flat to mild positive, proceed normally"; }
  let btcSignal = "neutral";
  if (btcPct >= 2) btcSignal = "full conviction";
  else if (btcPct <= -5) btcSignal = "risk-off";
  else if (btcPct <= -2) btcSignal = "reduce size";
  const tsmWarning = tsmPct <= -3 ? `⚠ TSM ${chg("tsm")} — Taiwan semi stress, risk-off on AI/semi names` : null;
  return { gateStatus, gateNote: head + rule, btcSignal, tsmWarning };
}

// Sector Pulse input (Oct 19, 2026): each move rounded to 1 decimal so a
// 0.01% wiggle doesn't buy a new summary, and the summary quotes the same
// 1-decimal numbers a reader can check against the grid.
function pulsePct(q: any): string {
  if (!q || typeof q.pct !== "number" || q.change === "?" || !isFinite(q.pct)) return "?";
  const r = Math.round(q.pct * 10) / 10;
  const v = Object.is(r, -0) ? 0 : r;
  return (v > 0 ? "+" : "") + v.toFixed(1) + "%";
}

function buildPulseInput(d: any): string {
  const m = d || {};
  return [
    `AI/Tech: QQQ ${pulsePct(m.qqq)}, SOXX ${pulsePct(m.soxx)}, NVDA ${pulsePct(m.nvda)}`,
    `Biotech: XBI ${pulsePct(m.xbi)}, IBB ${pulsePct(m.ibb)}`,
    `Commodities: GLD ${pulsePct(m.gld)}, USO ${pulsePct(m.uso)}`,
    `Crypto: BTC ${pulsePct(m.btc)}`,
    `Broad: SPY ${pulsePct(m.spy)}, IWM ${pulsePct(m.iwm)}`,
  ].join("\n");
}

// Market leaning for the Sector Pulse (Oct 19, 2026). Computed here with
// fixed rules so the Pulse model only phrases it -- it can't pick a leaning
// the numbers contradict (it once called a down-gold day "defensive").
// Uses the same 1-decimal values the Pulse quotes; BTC is left out (it
// trades 24/7 and would unfreeze the Pulse overnight). Checked in order;
// the first match wins.
function r1(q: any): number | null {
  if (!q || typeof q.pct !== "number" || q.change === "?" || !isFinite(q.pct)) return null;
  const v = Math.round(q.pct * 10) / 10;
  return Object.is(v, -0) ? 0 : v;
}
function computeMarketLeaning(d: any): { label: string; direction: string } {
  const m = d || {};
  const spy = r1(m.spy), qqq = r1(m.qqq), gld = r1(m.gld), uso = r1(m.uso);
  const sectors = [r1(m.soxx), r1(m.nvda), r1(m.xbi), r1(m.ibb), r1(m.iwm)].filter((x): x is number => x != null);
  const idx = [spy, qqq].filter((x): x is number => x != null);
  const market = idx.length ? idx.reduce((a, b) => a + b, 0) / idx.length : null;
  const direction = market == null ? "flat" : market >= 0.3 ? "up" : market <= -0.3 ? "down" : "flat";
  const all = idx.concat(sectors, [gld, uso].filter((x): x is number => x != null));
  if (!all.length) return { label: "Unavailable", direction: "flat" };
  if (all.every(x => Math.abs(x) <= 0.3)) return { label: "Quiet", direction };
  if (direction === "down" && gld != null && gld >= 0.3) return { label: "Risk-off, safety bid", direction };
  if (direction === "down" && spy != null && qqq != null && spy < 0 && qqq < 0
      && sectors.filter(x => x < 0).length > sectors.length / 2) return { label: "Broad selloff", direction };
  const stocks = idx.concat(sectors);
  const commodityTop = Math.max(gld ?? -Infinity, uso ?? -Infinity);
  if (direction !== "up" && commodityTop >= 1 && stocks.every(x => x < commodityTop)) return { label: "Commodity-led", direction };
  const leaders = [qqq, r1(m.soxx), r1(m.nvda), r1(m.iwm)].filter((x): x is number => x != null);
  if (direction === "up" && spy != null && leaders.some(x => x > spy)) return { label: "Risk-on", direction };
  if (direction === "flat" && stocks.some(x => x >= 1) && stocks.some(x => x <= -1)) return { label: "Rotation", direction };
  return { label: direction === "up" ? "Mild gains" : direction === "down" ? "Mild losses" : "Mixed", direction };
}

// Plain-word Pulse input (Oct 20, 2026). Mr. T: the Pulse kept repeating
// the % numbers printed in the Gate grid right above it. The model now gets
// no numbers at all -- only the leaning, the direction, and which groups are
// leading or lagging, named in words -- so it can't echo them. Groups move
// less than 0.3% either way are left out (noise at the 1-decimal level the
// grid shows).
const PULSE_GROUPS: Array<[string, string[]]> = [
  ["big tech", ["qqq"]],
  ["chip stocks", ["soxx", "nvda"]],
  ["biotech", ["xbi", "ibb"]],
  ["small companies", ["iwm"]],
  ["gold", ["gld"]],
  ["oil", ["uso"]],
];
function pulseGroups(d: any): { leading: string[]; lagging: string[] } {
  const m = d || {};
  const rows: Array<{ name: string; v: number }> = [];
  for (const [name, keys] of PULSE_GROUPS) {
    const vals = keys.map(k => r1(m[k])).filter((x): x is number => x != null);
    if (vals.length) rows.push({ name, v: vals.reduce((a, b) => a + b, 0) / vals.length });
  }
  const leading = rows.filter(r => r.v >= 0.3).sort((a, b) => b.v - a.v).slice(0, 2).map(r => r.name);
  const lagging = rows.filter(r => r.v <= -0.3).sort((a, b) => a.v - b.v).slice(0, 2).map(r => r.name);
  return { leading, lagging };
}
const DIRECTION_WORDS: Record<string, string> = { up: "stocks are rising", down: "stocks are falling", flat: "stocks are roughly unchanged" };
function buildPulseWords(d: any): string {
  const lean = computeMarketLeaning(d);
  const g = pulseGroups(d);
  return [
    `Market leaning: ${lean.label}`,
    `Overall: ${DIRECTION_WORDS[lean.direction] || DIRECTION_WORDS.flat}`,
    `Leading: ${g.leading.join(", ") || "nothing stands out"}`,
    `Lagging: ${g.lagging.join(", ") || "nothing stands out"}`,
  ].join("\n");
}
// What each leaning means to someone who doesn't trade for a living. Used by
// the fallback sentence below and quoted in the Pulse prompt.
const LEANING_MEANING: Record<string, string> = {
  "Quiet": "a calm day with no real direction.",
  "Risk-off, safety bid": "investors are pulling back from stocks and moving into safer places like gold.",
  "Broad selloff": "most of the market is being sold at once, not just one corner of it.",
  "Commodity-led": "raw materials like oil and gold are doing better than stocks.",
  "Risk-on": "investors are willing to take chances, buying faster-growing stocks.",
  "Rotation": "money is moving from some groups into others while the overall market goes nowhere.",
  "Mild gains": "stocks are edging higher without much conviction.",
  "Mild losses": "stocks are drifting lower without much conviction.",
  "Mixed": "some groups are up and some are down, with no clear winner.",
  "Unavailable": "market data is not available right now.",
};
function joinWords(a: string[]): string {
  return a.length <= 1 ? (a[0] || "") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1];
}
// Built only from fixed rules -- used whenever the model's text is missing
// or contains a number.
function pulseFallbackText(d: any): string {
  const lean = computeMarketLeaning(d);
  const g = pulseGroups(d);
  const first = `${lean.label}: ${LEANING_MEANING[lean.label] || LEANING_MEANING.Mixed}`;
  if (lean.label === "Unavailable") return first;
  const verb = lean.direction === "down" ? "holding up" : "leading";
  const lead = g.leading.length ? `${joinWords(g.leading)} ${g.leading.length > 1 ? "are" : "is"} ${verb}` : "";
  const lag = g.lagging.length ? `${joinWords(g.lagging)} ${g.lagging.length > 1 ? "are" : "is"} lagging` : "";
  const second = [lead, lag].filter(Boolean).join(", while ");
  return second ? `${first} ${second.charAt(0).toUpperCase() + second.slice(1)}.` : first;
}
function pulseHasNumbers(text: string): boolean {
  return /[0-9%]/.test(text || "");
}

// ── Options probe for the DAY call (Oct 27, 2026, logging only) ─────────
// Mr. T: IV and delta should give Gate 3 a more dynamic lens -- IV sets how
// big a bar has to be to count and which bar schedule to use, delta says
// whether options traders lean with the bars. Step one only RECORDS these
// numbers on each DAY-eligible call (verdict_log.gates.inputs.options) so
// the thresholds below get tuned on real data before any verdict uses them.
// Alpaca's indicative options feed is ~15 min delayed.
const TRADING_MINUTES_PER_DAY = 390;
const DAY_SCHEDULE_FAST_RATIO = 1.3; // options expect a bigger day than usual
const DAY_SCHEDULE_SLOW_RATIO = 0.8; // options expect a quieter day than usual
const DELTA_LEAN_BAND = 0.15;

function occParts(occ: string): { expiry: string; type: string; strike: number } | null {
  const m = /^[A-Z.]+(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(occ || "");
  if (!m) return null;
  return { expiry: `20${m[1]}-${m[2]}-${m[3]}`, type: m[4], strike: parseInt(m[5], 10) / 1000 };
}

// snapshots: Alpaca's { [occSymbol]: snapshot } map. Pure; nowMs injected.
function summarizeOptionsChain(snapshots: any, price: number, nowMs: number, oiBySymbol?: Record<string, number> | null): any {
  const entries = Object.entries(snapshots || {});
  const out: any = { contracts: entries.length, withIv: 0, withDelta: 0, withVolume: 0, newestQuoteAgeMin: null,
    atmIv: null, atmDte: null, impliedDailyMovePct: null, deltaLeanVolume: null, deltaLeanOi: null, withOi: 0 };
  if (!entries.length || !(price > 0)) return out;
  let newest = 0, best: any = null, bestScore = Infinity;
  let volNum = 0, volDen = 0, oiNum = 0, oiDen = 0;
  for (const [occ, snap] of entries as Array<[string, any]>) {
    const parts = occParts(occ);
    if (!parts) continue;
    const iv = typeof snap?.impliedVolatility === "number" ? snap.impliedVolatility : snap?.greeks?.impliedVolatility;
    const delta = snap?.greeks?.delta;
    const vol = snap?.dailyBar?.v;
    const qt = Date.parse(snap?.latestQuote?.t || snap?.latestTrade?.t || "");
    if (isFinite(qt) && qt > newest) newest = qt;
    if (typeof iv === "number" && iv > 0) out.withIv++;
    if (typeof delta === "number") out.withDelta++;
    if (typeof vol === "number" && vol > 0) out.withVolume++;
    const dte = (Date.parse(parts.expiry + "T20:00:00Z") - nowMs) / 86400000;
    if (dte < 0) continue;
    // Headline IV: nearest-the-money contract 5-45 days out (0-4 DTE IV
    // swings wildly near expiry).
    if (typeof iv === "number" && iv > 0 && dte >= 5 && dte <= 45) {
      const score = Math.abs(parts.strike - price) / price * 100 + dte * 0.05;
      if (score < bestScore) { bestScore = score; best = { iv, dte }; }
    }
    if (typeof delta === "number") {
      if (typeof vol === "number" && vol > 0) { volNum += delta * vol; volDen += Math.abs(delta) * vol; }
      const oi = oiBySymbol ? oiBySymbol[occ] : undefined;
      if (typeof oi === "number" && oi > 0) { out.withOi++; oiNum += delta * oi; oiDen += Math.abs(delta) * oi; }
    }
  }
  if (newest) out.newestQuoteAgeMin = Math.round((nowMs - newest) / 60000);
  if (best) {
    out.atmIv = +best.iv.toFixed(4);
    out.atmDte = +best.dte.toFixed(1);
    out.impliedDailyMovePct = +(best.iv * 100 / Math.sqrt(252)).toFixed(3);
  }
  if (volDen > 0) out.deltaLeanVolume = +(volNum / volDen).toFixed(3);
  if (oiDen > 0) out.deltaLeanOi = +(oiNum / oiDen).toFixed(3);
  return out;
}

// Which bar schedule the IV-aware Gate 3 WOULD use (not used for verdicts yet).
function dayBarSchedule(impliedDailyMovePct: number | null, normalDailyMovePct: number | null): { ratio: number | null; barMinutes: number } {
  if (!(impliedDailyMovePct! > 0) || !(normalDailyMovePct! > 0)) return { ratio: null, barMinutes: 15 };
  const ratio = +(impliedDailyMovePct! / normalDailyMovePct!).toFixed(3);
  return { ratio, barMinutes: ratio > DAY_SCHEDULE_FAST_RATIO ? 5 : ratio < DAY_SCHEDULE_SLOW_RATIO ? 30 : 15 };
}

// The move one bar of `barMinutes` is expected to make, from the daily move.
function barYardstickPct(impliedDailyMovePct: number | null, barMinutes: number): number | null {
  if (!(impliedDailyMovePct! > 0)) return null;
  return +(impliedDailyMovePct! * Math.sqrt(barMinutes / TRADING_MINUTES_PER_DAY)).toFixed(3);
}

function deltaLeanLabel(lean: number | null): string | null {
  if (lean == null) return null;
  return lean > DELTA_LEAN_BAND ? "BULLISH" : lean < -DELTA_LEAN_BAND ? "BEARISH" : "NEUTRAL";
}


// ─── DAY calls survive a later same-day LONG re-run (Oct 29, 2026) ───
// "Last call of the day wins" (superseded) is the LONG rule. A re-run after
// the 1:30 PM ET (10:30 AM PT) DAY cutoff carries no DAY call, so it must not wipe the
// morning's DAY call: a DAY call is only replaced by a later same-day row
// that has its own DAY call (day_superseded). Given one account's same-day
// rows for a ticker, returns which DAY calls stand and which are replaced.
function daySupersedeSplit(rows: any[]): { keep: any; supersede: any[] } {
  const withDay = (rows || []).filter(r => r && r.day_verdict)
    .sort((a, b) => Date.parse(b.issued_at) - Date.parse(a.issued_at));
  return { keep: withDay.length ? withDay[0].id : null, supersede: withDay.slice(1).map(r => r.id) };
}
// A superseded row kept only for its DAY call: blank its LONG grades so no
// LONG stat counts it twice (the later row carries the day's LONG call).
function dropSupersededLong(rows: any[]): any[] {
  return (rows || []).map(r => (r && r.superseded
    ? { ...r, grade_long: null, return_long_pct: null, return_long14_pct: null, grade_day: null, return_day_pct: null }
    : r));
}

// ─── /auth/refresh grace for lost replies (Oct 29, 2026) ───
// Supabase rotates the refresh token on every use. When a phone sleeps or
// drops signal mid-refresh, Supabase has already issued the new token but
// the reply never reaches the page; the page's next refresh sends the
// burned token, Supabase calls it reuse, and the user is signed out. Tra
// remembers each exchange it made (old token -> new session); a token it
// already exchanged resolves to the newest session in its chain instead.
// Keys are hashes supplied by the caller; entries older than graceMs are ignored.
function followRefreshChain(map: Map<string, any>, key: string, nowMs: number, graceMs: number): { key: string; entry: any } | null {
  let cur = key, last: any = null;
  for (let hops = 0; hops < 100; hops++) {
    const e = map.get(cur);
    if (!e || nowMs - e.at > graceMs) break;
    last = e; cur = e.nextKey;
  }
  return last ? { key: cur, entry: last } : null;
}

// ─── LONG grade: 5 + 14 sessions, one merged grade (Nov 1, 2026) ───
// Mr. T's rules. A LONG call is right only if BOTH windows agree:
//   UP   -- gained more than +2% by the 5th session AND +3% or more by the 14th.
//   DOWN -- gained less than +1% at the 5th session AND at the 14th.
//   FLAT -- stayed within the ticker's normal move, scaled to each window
//           (normal daily move x sqrt(sessions)), at both the 5th and 14th.
// TRUE / FALSE only -- no half credit. r5/r14 = % move from the call price.
const LONG_UP_MIN_5 = 2;
const LONG_UP_MIN_14 = 3;
const LONG_DOWN_MAX = 1;
const LONG_FLAT_FALLBACK_DAILY = 1; // % per day when there's no history to size from
function gradeLongCall(verdict: string, r5: number, r14: number, normalDailyPct: number | null): string | null {
  if (!isFinite(r5) || !isFinite(r14)) return null;
  if (verdict === 'UP') return r5 > LONG_UP_MIN_5 && r14 >= LONG_UP_MIN_14 ? 'TRUE' : 'FALSE';
  if (verdict === 'DOWN') return r5 < LONG_DOWN_MAX && r14 < LONG_DOWN_MAX ? 'TRUE' : 'FALSE';
  const daily = normalDailyPct != null && normalDailyPct > 0 ? normalDailyPct : LONG_FLAT_FALLBACK_DAILY;
  return Math.abs(r5) <= daily * Math.sqrt(5) && Math.abs(r14) <= daily * Math.sqrt(14) ? 'TRUE' : 'FALSE';
}

// ─── Rule B-2: LONG trend filter, SHADOW only (frozen Nov 2, 2026) ───
// Approved by Mr. T. Never changes a live call: /analyze logs what B-2
// would say next to the live LONG call and both are graded the same way.
// Live only with his OK after >=100 kept post-approval calls clear 60% (both
// halves, and >=55% without the biggest ticker). Any change = new version.
//   1  UP   + Gate 1 UPTREND            -> FLAT
//   2  UP   + top 25% of 20-day range   -> FLAT
//   3  DOWN + Gate 1 DOWNTREND          -> FLAT
//   4  FLAT + Gate 1 UPTREND            -> DOWN (correction expected)
const B2_VERSION = 'B-2';
const B2_RANGE_SESSIONS = 20;
const B2_RANGE_MIN_SESSIONS = 15;
const B2_TOP_PCT = 75;
// Call price's position in the range of the last 20 completed closes, 0-100
// (above the high reads >100). null with fewer than 15 closes.
function rangePosition(completedCloses: number[], price: number): number | null {
  const c = (completedCloses || []).filter(x => typeof x === 'number' && x > 0).slice(-B2_RANGE_SESSIONS);
  if (c.length < B2_RANGE_MIN_SESSIONS || !(price > 0)) return null;
  const lo = Math.min(...c), hi = Math.max(...c);
  if (hi === lo) return 100;
  return +((price - lo) / (hi - lo) * 100).toFixed(1);
}
function ruleB2(verdict: string, trend: string | null, rangePos: number | null): { verdict: string; check: number | null } {
  if (verdict === 'UP' && trend === 'UPTREND') return { verdict: 'FLAT', check: 1 };
  if (verdict === 'UP' && rangePos != null && rangePos >= B2_TOP_PCT) return { verdict: 'FLAT', check: 2 };
  if (verdict === 'DOWN' && trend === 'DOWNTREND') return { verdict: 'FLAT', check: 3 };
  if (verdict === 'FLAT' && trend === 'UPTREND') return { verdict: 'DOWN', check: 4 };
  return { verdict: verdict, check: null };
}

// ─── LONG bracket: SHADOW only (BR-1, frozen Nov 2, 2026) ───
// Approved by Mr. T. Scores the LONG call from gate data that exists BEFORE
// the model runs, so a live UP can be checked against it ("confirmed before
// AI"). Never changes a live call; graded by the same 5+14 rule.
// Backtest on 714 graded calls (Aug 26-Oct 12): +8.5 pts over random pick vs
// live +2.6, positive in all four quarters; in-sample, one falling stretch.
//   trend  (Gate 1): UPTREND -1, DOWNTREND +1  (5-14 sessions snap back)
//   filing (Pre-Gate): RED -2, YELLOW -1
//   score >= +1 UP, <= -1 DOWN, 0 FLAT
// range52 (Gate 4) and catalyst (model's Gate 2) are logged per call but
// NOT scored: they weren't stored on the backtest rows. A version that
// scores them is a new version and its test starts over.
const BRACKET_VERSION = 'BR-1';
function longBracket(gate1Branch: string | null, preGateStatus: string | null): { verdict: string; score: number; trend: number; filing: number } {
  const trend = gate1Branch === 'UPTREND' ? -1 : gate1Branch === 'DOWNTREND' ? 1 : 0;
  const filing = preGateStatus === 'RED' ? -2 : preGateStatus === 'YELLOW' ? -1 : 0;
  const score = trend + filing;
  return { verdict: score >= 1 ? 'UP' : score <= -1 ? 'DOWN' : 'FLAT', score: score, trend: trend, filing: filing };
}
// LONG bracket veto (LIVE, Nov 23, 2026, approved by Mr. T): when the model
// calls UP and BR-1 (scored before the model ran) says DOWN, the LONG call
// ships as FLAT. Can only remove UP calls, never add one. Evidence (all
// graded LONG calls Aug 26-Nov 2): those 66 UPs were right 10.6% vs ~18%
// for a random UP pick, averaged -6.5% by session 14, spread over 13
// tickers and below random in every month. Off switch: LONG_BRACKET_VETO=off.
const BRACKET_VETO_VERSION = 'V-1';
function bracketVetoesUp(modelVerdict: string | null, bracketVerdict: string | null): boolean {
  return modelVerdict === 'UP' && bracketVerdict === 'DOWN';
}
// LONG direction controller (LIVE, Nov 23, 2026, Mr. T: "the algorithm is
// the controller"). The LONG call's direction is BR-1's, not the model's.
// Evidence (all graded LONG calls Aug 26-Nov 2, vs a random pick under the
// same 5+14 rule): model 35.2% vs 37.6% random (beats random on 4 of 17
// tickers); BR-1 43.9% vs 35.5% (13 of 17 tickers, positive every month).
// The model still reads Gates 2/3, writes the explanation when it agrees,
// and its own call still drives the DAY call. When they disagree the
// explanation is rule-written, sizing is QUARTER for UP / NONE otherwise
// (BR-1 UP calls clear the strict 5+14 UP bar only ~27% of the time).
// Off: LONG_DIRECTION=model (back to the model's call + the V-1 veto).
const LONG_CONTROL_VERSION = 'A-1';
function longControl(modelVerdict: string | null, modelSizing: string | null, bracket: { verdict: string; trend: number; filing: number } | null,
  change14: number | null): { verdict: string; agrees: boolean; sizing: string | null; reason: string | null; waitFor: string | null } | null {
  if (!bracket) return null;
  const v = bracket.verdict;
  if (v === modelVerdict) return { verdict: v, agrees: true, sizing: modelSizing, reason: null, waitFor: null };
  const c = typeof change14 === 'number' && isFinite(change14) ? ' (' + (change14 > 0 ? '+' : '') + change14.toFixed(1) + '% over 14 days)' : '';
  let reason: string; let waitFor: string;
  if (v === 'UP') {
    reason = 'Algorithm: in a downtrend' + c + '. Names like this have tended to rebound over the next 2-3 weeks.';
    waitFor = 'A first higher close to confirm the rebound; keep it small.';
  } else if (v === 'DOWN' && bracket.filing < 0 && bracket.trend >= 0) {
    reason = 'Algorithm: a recent SEC filing flag points lower over the next 2-3 weeks' + (bracket.trend > 0 ? ', outweighing the rebound setup' : '') + '.';
    waitFor = 'The filing concern to clear before any multi-week UP.';
  } else if (v === 'DOWN') {
    reason = 'Algorithm: already in an uptrend' + c + '. Names like this have tended to pull back over the next 2-3 weeks.';
    waitFor = 'A pullback before any multi-week UP.';
  } else {
    reason = 'Algorithm: the rebound setup is offset by an SEC filing flag, so no multi-week direction.';
    waitFor = 'Either the filing concern clearing or a clear trend.';
  }
  return { verdict: v, agrees: false, sizing: v === 'UP' ? 'QUARTER' : 'NONE', reason: reason, waitFor: waitFor };
}
// Record-only lane values for a future version (see above).
function bracketLanesForLog(rangePosition: any, g2Status: string | null): { range52: number | null; catalyst: number | null } {
  const rp = Number(rangePosition);
  const range52 = rangePosition == null || !isFinite(rp) ? null : rp > 70 ? -1 : rp < 30 ? 1 : 0;
  const catalyst = g2Status === 'GREEN' ? 1 : g2Status === 'RED' ? -1 : g2Status === 'YELLOW' ? 0 : null;
  return { range52: range52, catalyst: catalyst };
}

// Gate 0 RED and the Gate 1 breakdown force DOWN "regardless of any other
// gate". Gate 5's branch runs after them and must not reset that verdict
// (its coherence check could turn it FLAT). Nov 2, 2026, Mr. T.
function gate5MayOverride(gate0Status: string | null, gate1ForceDown: boolean): boolean {
  return gate0Status !== 'RED' && !gate1ForceDown;
}

// ET's UTC offset ("-04:00" in EDT, "-05:00" in EST) for an ET calendar date
// "YYYY-MM-DD", read at noon UTC that day (well clear of the 2am switch).
// fetchOpeningBar used to type "-04:00" in, so after DST ended its 9:30
// start became 8:30 ET and bar 1 was a pre-market bar (Nov 2, 2026).
function etOffsetIso(dateStr: string): string {
  const probe = new Date(dateStr + 'T12:00:00Z');
  const etNoon = new Date(probe.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const h = 12 - etNoon.getHours();
  return '-' + String(h).padStart(2, '0') + ':00';
}
// Is Finnhub's quote stale (Dec 29, 2026)? Finnhub's free /quote can stop
// updating for a name mid-session (MU/ALAB/IREN on Dec 22 held a 2:41 PM ET
// price past the close). quoteMs = the quote's own time (Finnhub t); during
// the regular session it is stale when more than 15 min old; outside it, when
// it predates the last regular-session close by more than 5 min. Unknown time
// = not stale (nothing to compare).
function quoteIsStale(quoteMs: number | null, nowMs: number, sessionOpen: boolean, lastCloseMs: number | null): boolean {
  if (typeof quoteMs !== 'number' || !(quoteMs > 0)) return false;
  if (sessionOpen) return nowMs - quoteMs > 15 * 60 * 1000;
  if (typeof lastCloseMs !== 'number') return false;
  return quoteMs < lastCloseMs - 5 * 60 * 1000;
}

// The regular-session open (9:30 ET) for an ET date, as an ISO timestamp.
function sessionOpenIso(dateStr: string): string {
  return dateStr + 'T09:30:00' + etOffsetIso(dateStr);
}


// ── Ticker news relevance (Nov 2, 2026) ─────────────────────────────────
// Finnhub's /company-news and Alpaca's news tag articles to tickers loosely
// (a Paramount/Spin Master piece came back tagged BB and, being newest,
// became BB's card headline and Gate 2 catalyst). Every per-ticker news
// pick goes through pickRelevantNews(): an article must actually be about
// the ticker before it can be shown. Tiers, best first:
//   3 = the headline names the ticker or the company
//   2 = the summary names it
//   1 = a feed tagged it to THIS ticker alone (a focused tag)
//   0 = anything else -- never shown
// Highest tier wins; newest within a tier. Applies to every ticker.
const NEWS_GENERIC_FIRST_WORDS = new Set([
  "american", "first", "general", "united", "international", "global", "national", "new",
  "applied", "advanced", "digital", "capital", "financial", "health", "bank", "real",
  "western", "eastern", "southern", "northern", "pacific", "atlantic", "royal", "select",
  "prime", "core", "blue", "green", "golden", "silver", "power", "data", "micro", "smart",
  "energy", "home", "great", "big", "public", "standard", "summit", "liberty", "pioneer",
]);
const LEGAL_SUFFIX_RE = /\b(inc|incorporated|corp|corporation|co|company|ltd|limited|plc|llc|lp|l\.p|n\.v|s\.a|ag|se|sa|nv|the|holdings?|group|class\s+[a-z]|common\s+stock|ordinary\s+shares|adr|ads)\b\.?/gi;
const US_EXCHANGE_PREFIX = /^(NYSE|NASDAQ|NasdaqGS|NasdaqGM|NasdaqCM|NYSEARCA|NYSEAMERICAN|AMEX|BATS|CBOE|OTC|OTCQX|OTCMKTS|TSX)$/i;
function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// The names an article could use for this company, longest first.
function companyNameVariants(companyName: string | null | undefined): string[] {
  if (!companyName) return [];
  const raw = String(companyName).replace(/[,]/g, " ").replace(/\s+/g, " ").trim();
  const core = raw.replace(LEGAL_SUFFIX_RE, " ").replace(/[.]/g, " ").replace(/\s+/g, " ").trim();
  const out: string[] = [];
  const add = (v: string) => { v = v.trim(); if (v && !out.some(o => o.toLowerCase() === v.toLowerCase())) out.push(v); };
  // "Nu Holdings Ltd" -> "Nu Holdings": keep the name with its first suffix
  // word when the core alone is too short to be distinctive.
  const firstSuffix = raw.replace(/\s*\b(inc|incorporated|corp|corporation|co|ltd|limited|plc|llc|lp|class\s+[a-z])\b\.?.*$/i, "").trim();
  if (core.length >= 4) add(core);
  if (firstSuffix.length >= 4) add(firstSuffix);
  const words = core.split(" ").filter(Boolean);
  if (words.length > 1 && words[0].length >= 4 && !NEWS_GENERIC_FIRST_WORDS.has(words[0].toLowerCase())) add(words[0]);
  return out.sort((a, b) => b.length - a.length);
}

function textNamesTicker(text: string | null | undefined, symbol: string, variants: string[]): boolean {
  if (!text) return false;
  const t = String(text);
  const sym = String(symbol || "").toUpperCase();
  if (sym) {
    const s = escapeRe(sym);
    // A short ticker ("ON", "NU", "ET") is also an everyday word, so it only
    // counts in ticker form: (ON), $ON, NASDAQ:ON. Longer tickers count as an
    // upper-case word on their own.
    // An exchange prefix counts only for US/Canadian listings: "LSE:ADM" is
    // Admiral Group, not Archer-Daniels-Midland. Every occurrence is checked.
    const re = new RegExp("(^|[^A-Za-z0-9])" + s + "(?![A-Za-z0-9])", "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(t))) {
      const before = t.slice(0, m.index + m[1].length);
      const pre = /([A-Za-z]+)\s?:\s?$/.exec(before);
      if (pre) {
        if (US_EXCHANGE_PREFIX.test(pre[1])) return true;
        continue; // a foreign listing's ticker
      }
      if (/[($]$/.test(before)) return true;
      if (sym.length >= 3) return true;
    }
  }
  for (const v of variants) {
    if (new RegExp("\\b" + escapeRe(v) + "\\b", "i").test(t)) return true;
  }
  return false;
}

interface NewsCandidate { headline: string; summary?: string; url: string; source?: string; timeMs: number; symbols?: string[] | null }

function newsRelevanceTier(a: NewsCandidate, symbol: string, companyName: string | null | undefined): number {
  const variants = companyNameVariants(companyName);
  if (textNamesTicker(a.headline, symbol, variants)) return 3;
  if (textNamesTicker(a.summary, symbol, variants)) return 2;
  const tags = Array.isArray(a.symbols) ? a.symbols.map(x => String(x).toUpperCase()) : null;
  if (tags && tags.length === 1 && tags[0] === String(symbol || "").toUpperCase()) return 1;
  return 0;
}

// Best relevant article from a mixed pool (any sources). null = none relevant.
function pickRelevantNews(pool: NewsCandidate[], symbol: string, companyName: string | null | undefined): (NewsCandidate & { tier: number }) | null {
  const seen = new Set<string>();
  let best: (NewsCandidate & { tier: number }) | null = null;
  for (const a of pool || []) {
    if (!a || !a.headline || !a.url || !Number.isFinite(a.timeMs)) continue;
    const k = a.url + "|" + a.headline.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    const tier = newsRelevanceTier(a, symbol, companyName);
    if (tier < 1) continue;
    if (!best || tier > best.tier || (tier === best.tier && a.timeMs > best.timeMs)) best = { ...a, tier };
  }
  return best;
}


// ── Related / sector news fallback (Nov 2, 2026) ────────────────────────
// Used only after a ticker's own news search finds nothing (ETFs most of
// all). Associated tickers in priority order, deduped, self and index/crypto
// symbols removed, capped.
const NON_EQUITY_SYMBOLS = new Set(["SPY", "QQQ", "DIA", "IWM", "VTI", "BTC", "ETH", "KOSPI", "VIX", "^VIX"]);
function associatedTickers(symbol: string, lists: Array<Array<string> | null | undefined>, cap: number = 4): string[] {
  const self = String(symbol || "").toUpperCase();
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list || []) {
      const t = String(raw || "").toUpperCase();
      if (!/^[A-Z]{1,5}$/.test(t) || t === self || NON_EQUITY_SYMBOLS.has(t) || out.includes(t)) continue;
      out.push(t);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

// Newest article whose headline or summary names one of the sector's
// keywords as a whole word. null when the sector has no keywords or none match.
function pickSectorNews(pool: NewsCandidate[], keywords: string[] | null | undefined): NewsCandidate | null {
  const kws = (keywords || []).filter(k => k && k.length >= 3);
  if (!kws.length) return null;
  const re = new RegExp("\\b(" + kws.map(escapeRe).join("|") + ")s?\\b", "i");
  let best: NewsCandidate | null = null;
  for (const a of pool || []) {
    if (!a || !a.headline || !a.url || !Number.isFinite(a.timeMs)) continue;
    if (!re.test(a.headline) && !re.test(a.summary || "")) continue;
    if (!best || a.timeMs > best.timeMs) best = a;
  }
  return best;
}

// The Gate 2 prompt line for a related/sector headline: labeled so the model
// reads it as sector context, never as the ticker's own catalyst. Only
// server-shaped fields are trusted (via must look like a ticker).
function relatedNewsContext(ticker: string, news: any): string | null {
  if (!news || !news.basis || !news.headline) return null;
  const head = String(news.headline).replace(/"/g, "'").slice(0, 300);
  const age = String(news.ageLabel || "").slice(0, 20);
  if (news.basis === "related" && /^[A-Z]{1,5}$/.test(String(news.via || ""))) {
    return `Related news via ${news.via} (${age}), NOT about ${ticker} itself: "${head}". No ${ticker}-specific news was found. For Gate 2, read this only as sector context for ${ticker}; a related company's story is not ${ticker}'s own catalyst, so do not classify it as COMPANY-SPECIFIC.`;
  }
  if (news.basis === "sector") {
    const sector = String(news.sector || "its sector").replace(/[^A-Za-z/ &-]/g, "").slice(0, 40);
    return `Sector news for ${sector} (${age}), NOT about ${ticker} itself: "${head}". No ${ticker}-specific news was found. For Gate 2, read this only as sector context for ${ticker}; do not classify it as COMPANY-SPECIFIC.`;
  }
  return null;
}

// The first complete top-level JSON object in a model reply, ignoring any
// text after it (Nov 26, 2026: the model sometimes appends a note after its
// JSON answer, and JSON.parse rejected the whole reply). String-aware, so a
// brace inside a quoted value doesn't count. Returns { json, trailing } where
// trailing is whatever followed the object (trimmed); json is the whole input
// when no balanced object is found, so JSON.parse still reports the real error.
function extractFirstJsonObject(text: string): { json: string; trailing: string } {
  const s = String(text || "");
  const start = s.indexOf("{");
  if (start < 0) return { json: s.trim(), trailing: "" };
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return { json: s.slice(start, i + 1), trailing: s.slice(i + 1).trim() };
    }
  }
  return { json: s.trim(), trailing: "" };
}

// ── BLIND READ (shadow trial S-2, Nov 30, 2026) ────────────────────
// The AI's direction call with NO framework rules and NO gate colors: the
// same public facts the live call sees (market moves, the stock's own
// trend/range numbers, news, filing flags), but nothing that tells it what
// to conclude. Mr. T: test the DAY core without the market rules, where the
// AI isn't told the rules either. Shadow only; never reaches a live call.
const BLIND_PROMPT_VERSION = 'B-1';
const BLIND_SYSTEM_PROMPT = [
  "You are a stock analyst. Using only the facts given, call the stock's likely direction over the next few trading sessions.",
  "Answer UP, DOWN or FLAT. FLAT means you expect no meaningful move either way.",
  "Size the call by how sure you are: HALF (strong case), QUARTER (some case), NONE (FLAT or very weak case).",
  "Weigh the facts yourself. There is no checklist and no fixed rule; nothing here forces an answer.",
  'Return only single-line minified JSON: {"verdict":"UP|DOWN|FLAT","sizing":"HALF|QUARTER|NONE","reason":"one sentence"}',
].join("\n");

type BlindFacts = {
  ticker: string; today: string;
  market: Record<string, string | null | undefined>;
  price?: number | null; rangePosition?: number | null; week52hi?: number | null; week52lo?: number | null; beta?: number | string | null;
  change14?: number | null; change60?: number | null;
  news?: { headline: string; ageLabel?: string | null; via?: string | null; sector?: string | null } | null;
  filingCategories?: string[] | null;
  filingsChecked?: boolean;
  carryover?: { mondayDate?: string; reactionPct?: number } | null;
};

function fmtNum(v: any, suffix?: string): string {
  return typeof v === 'number' && isFinite(v) ? `${Math.round(v * 100) / 100}${suffix || ''}` : 'unknown';
}

function blindReadMessage(f: BlindFacts): string {
  const mk = Object.entries(f.market || {}).filter(([, v]) => v && v !== '?').map(([k, v]) => `${k.toUpperCase()} ${v}`).join(', ') || 'unknown';
  let news = 'No company news in the last 14 days.';
  if (f.news && f.news.headline) {
    const about = f.news.via ? ` (this article is about ${f.news.via}, a related company, not ${f.ticker})`
      : f.news.sector ? ` (general ${f.news.sector} sector news, not about ${f.ticker})` : '';
    news = `Latest news (${f.news.ageLabel || 'recent'}): "${f.news.headline}"${about}`;
  }
  const filings = f.filingCategories && f.filingCategories.length
    ? `Recent SEC filings mention: ${f.filingCategories.join(', ')}.` : f.filingsChecked === false ? 'Recent SEC filings: could not be checked.' : 'Recent SEC filings: nothing notable found.';
  const carry = f.carryover && typeof f.carryover.reactionPct === 'number'
    ? `Monday ${f.carryover.mondayDate || ''} reaction to the prior Friday: ${f.carryover.reactionPct > 0 ? '+' : ''}${f.carryover.reactionPct}%.` : '';
  return [
    `Stock: ${f.ticker}`,
    `Today: ${f.today}`,
    `Market moves today: ${mk}`,
    `Price: ${fmtNum(f.price)}; 52-week range ${fmtNum(f.week52lo)} to ${fmtNum(f.week52hi)} (position ${fmtNum(f.rangePosition, '%')}); beta ${f.beta == null ? 'unknown' : f.beta}`,
    `Change over the last 14 sessions: ${fmtNum(f.change14, '%')}; last 60 sessions: ${fmtNum(f.change60, '%')}`,
    news,
    filings,
    carry,
  ].filter(Boolean).join('\n');
}

// Normalize the blind reply; null when it isn't a usable call.
function parseBlindRead(text: string): { verdict: string; sizing: string; reason: string } | null {
  try {
    const { json } = extractFirstJsonObject(String(text || '').replace(/```json|```/g, '').trim());
    const p = JSON.parse(json);
    const v = String(p.verdict || '').toUpperCase();
    if (v !== 'UP' && v !== 'DOWN' && v !== 'FLAT') return null;
    let z = String(p.sizing || '').toUpperCase();
    if (['HALF', 'QUARTER', 'NONE'].indexOf(z) < 0) z = v === 'FLAT' ? 'NONE' : 'QUARTER';
    if (v === 'FLAT') z = 'NONE';
    return { verdict: v, sizing: z, reason: String(p.reason || '').slice(0, 300) };
  } catch (e) { return null; }
}

// Trade-path record (P-1, Dec 21, 2026): how the price moved after a DAY
// call, bar by bar, next to its grade. Record only -- never changes a call
// or a grade. Every number is the raw % move from the entry (no direction),
// so an UP call reads it as is, a DOWN call reads it flipped, and the same
// record serves the coin-flip baseline. `bars` are the regular-session
// 15-min bars from the read on (the same ones the grade walks), ascending,
// in Alpaca's {t,o,h,l,c} shape. h1/h2/h3 are the close of the 4th/8th/12th
// bar after entry, null when the session ended first. `partial` is true
// when the last bar doesn't reach the session close (half day / gaps).

// ─── MARKET SESSION LABEL (Dec 21, 2026) ─────────────────────────────
// Nasdaq/NYSE Arca run 23/5 since Dec 6, 2026: Sunday 9 PM ET to Friday
// 8 PM ET, with an 8-9 PM ET pause each weekday. This only names the
// session for display -- HOLD and grading still key off the regular
// 9:30-close session (isMarketOpen), unchanged. Uncertain edge, kept
// conservative: the night session leading INTO a full holiday reads CLOSED.
// mins = minutes after midnight ET; closeMins = 960, or 780 on early closes.
function marketSession(mins: number, todayTrading: boolean, tomorrowTrading: boolean, closeMins?: number): string {
  const close = closeMins || 960;
  if (mins >= 1260) return tomorrowTrading ? 'OVERNIGHT' : 'CLOSED';
  if (!todayTrading) return 'CLOSED';
  if (mins < 240) return 'OVERNIGHT';
  if (mins < 570) return 'PRE-MARKET';
  if (mins < close) return 'OPEN';
  if (mins < 1200) return 'AFTER-HOURS';
  return 'CLOSED';
}

const TRADE_PATH_VERSION = 'P-1';
function etHHMM(ts: string): string {
  return new Date(ts).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit' });
}
function tradePath(bars: any[], entry: number, normalPct: number | null, closeMinET: number, barMin?: number): any {
  const step = barMin || 15;
  if (!(entry > 0) || !bars || !bars.length) return null;
  const pct = (px: number) => Math.round((px / entry - 1) * 10000) / 100;
  const rows: number[][] = [];
  let hi = -Infinity, lo = Infinity, hiAt: string | null = null, loAt: string | null = null;
  for (const b of bars) {
    const c = pct(Number(b.c)), h = pct(Number(b.h)), l = pct(Number(b.l));
    rows.push([c, h, l]);
    if (h > hi) { hi = h; hiAt = etHHMM(b.t); }
    if (l < lo) { lo = l; loAt = etHHMM(b.t); }
  }
  const at = (k: number) => rows.length >= k ? rows[k - 1][0] : null;
  const last = bars[bars.length - 1];
  const lastHHMM = etHHMM(last.t).split(':');
  const lastEnd = Number(lastHHMM[0]) * 60 + Number(lastHHMM[1]) + step;
  return {
    v: TRADE_PATH_VERSION,
    entry: entry,
    bar_min: step,
    normal_pct: normalPct == null ? null : Math.round(normalPct * 100) / 100,
    first_bar_at: etHHMM(bars[0].t),
    bars: rows,
    hi: hi, hi_at: hiAt, lo: lo, lo_at: loAt,
    at: { h1: at(4), h2: at(8), h3: at(12), close: rows[rows.length - 1][0] },
    partial: lastEnd < closeMinET,
  };
}

module.exports = {
  marketSession: marketSession,
  TRADE_PATH_VERSION: TRADE_PATH_VERSION,
  tradePath: tradePath,
  BLIND_PROMPT_VERSION: BLIND_PROMPT_VERSION,
  BLIND_SYSTEM_PROMPT: BLIND_SYSTEM_PROMPT,
  blindReadMessage: blindReadMessage,
  parseBlindRead: parseBlindRead,
  extractFirstJsonObject: extractFirstJsonObject,
  etOffsetIso: etOffsetIso,
  sessionOpenIso: sessionOpenIso,
  quoteIsStale: quoteIsStale,
  BRACKET_VERSION: BRACKET_VERSION,
  longBracket: longBracket,
  BRACKET_VETO_VERSION: BRACKET_VETO_VERSION,
  bracketVetoesUp: bracketVetoesUp,
  LONG_CONTROL_VERSION: LONG_CONTROL_VERSION,
  longControl: longControl,
  bracketLanesForLog: bracketLanesForLog,
  gate5MayOverride: gate5MayOverride,
  B2_VERSION: B2_VERSION,
  B2_TOP_PCT: B2_TOP_PCT,
  rangePosition: rangePosition,
  ruleB2: ruleB2,
  gradeLongCall: gradeLongCall,
  LONG_UP_MIN_5: LONG_UP_MIN_5,
  LONG_UP_MIN_14: LONG_UP_MIN_14,
  LONG_DOWN_MAX: LONG_DOWN_MAX,
  daySupersedeSplit: daySupersedeSplit,
  dropSupersededLong: dropSupersededLong,
  followRefreshChain: followRefreshChain,
  parsePctString: parsePctString,
  CONFIDENCE_NEGLIGIBLE_MOVE_PCT: CONFIDENCE_NEGLIGIBLE_MOVE_PCT,
  PROXY_FIT_FLOOR: PROXY_FIT_FLOOR,
  HISTORICAL_ACCURACY_FLOOR_PCT: HISTORICAL_ACCURACY_FLOOR_PCT,
  priceConfirmedConfidence: priceConfirmedConfidence,
  applyProxyFitCeiling: applyProxyFitCeiling,
  applyHistoricalAccuracyCeiling: applyHistoricalAccuracyCeiling,
  normalizeMarketReading: normalizeMarketReading,
  evaluateProxyStatus: evaluateProxyStatus,
  gatesForLog: gatesForLog,
  gateInputsForLog: gateInputsForLog,
  pctAboveSma: pctAboveSma,
  pickBestRegime: pickBestRegime,
  rankTopicalArticles: rankTopicalArticles,
  freshnessFromAge: freshnessFromAge,
  parseSuggestedCompanies: parseSuggestedCompanies,
  suggestedNameMatches: suggestedNameMatches,
  flatPriceConfidence: flatPriceConfidence,
  confidenceV2: confidenceV2,
  pulsePushBody: pulsePushBody,
  livePriceFromSnapshot: livePriceFromSnapshot,
  preGateCacheMs: preGateCacheMs,
  preGateNotChecked: preGateNotChecked,
  settlePreGate: settlePreGate,
  PRE_GATE_FAILED_RETRY_MS: PRE_GATE_FAILED_RETRY_MS,
  sameSessionFlatScale: sameSessionFlatScale,
  computeGate0: computeGate0,
  pulsePct: pulsePct,
  buildPulseInput: buildPulseInput,
  computeMarketLeaning: computeMarketLeaning,
  pulseGroups: pulseGroups,
  buildPulseWords: buildPulseWords,
  pulseFallbackText: pulseFallbackText,
  pulseHasNumbers: pulseHasNumbers,
  LEANING_MEANING: LEANING_MEANING,
  summarizeOptionsChain: summarizeOptionsChain,
  dayBarSchedule: dayBarSchedule,
  barYardstickPct: barYardstickPct,
  deltaLeanLabel: deltaLeanLabel,
  companyNameVariants: companyNameVariants,
  textNamesTicker: textNamesTicker,
  newsRelevanceTier: newsRelevanceTier,
  pickRelevantNews: pickRelevantNews,
  associatedTickers: associatedTickers,
  pickSectorNews: pickSectorNews,
  relatedNewsContext: relatedNewsContext,
};
