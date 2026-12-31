// ═══════════════════════════════════════════════════════════════
// TRADE VERDICT API — v4.0.0
// Built July 19, 2026
// Key changes from v3.x:
//   - Smart proxy algorithm for Gate 5 (never N/A)
//   - News-aware Gate 2 catalyst analysis
//   - Market closed detection → all verdicts HOLD
//   - Gate 0 server-enforced (not AI-estimated)
//   - Temperature=0 for deterministic verdicts
//   - Sector classification via Finnhub profile
// ═══════════════════════════════════════════════════════════════

const express   = require("express");
const cors      = require("cors");
const credits   = require("./credits");
const gx        = require("./gates-extended");
const ah        = require("./analyze-helpers");
const g3w       = require("./gate3-window");
const learn     = require("./learning");
const { createClient } = require("@supabase/supabase-js");
const kg = require("./neo4j-graph");
const mcpServer = require("./mcp-server");
const oauth = require("./oauth-server");
const pushNotifications = require("./push-notifications");

// ── SUPABASE CLIENT ───────────────────────────────────────────────
// This is the ONLY client that should ever be used for service_role-
// privileged work (credits.rpc(), subscribers, watchlist/track-record
// sync). persistSession:false is deliberate — see authClient() below for
// why this client must never accumulate a signed-in session.
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
  : null;

// ── CRF VERSION (Proposal 7 — Verdict Accuracy Scorecard, Aug 26, 2026) ──
// Tags every verdict_log row so future CRF/gate-logic changes never
// silently blend with historical accuracy that was measured under
// different rules. Bump this by hand on every change that can alter what
// verdict/sizing/confidence a given input produces (gate weighting,
// forceDown/corroboration authority, confidence rules, sizing rules) —
// NOT on cosmetic/UI-only changes. Last bumped: Aug 22, 2026 (Pre-Gate
// joined the corroboration pool; Gate 4 moved server-side; Gate 3 Friday
// full-weight exception; single-RED-among-2/3/4 sizing exception).
const CRF_VERSION = "2026-08-22";

// Grading windows -- redesigned Sep 7, 2026 from a single 3-trading-day
// check, direct feedback: this app's own verdicts are scoped for opening-
// drive/intraday decisions, so a single lagging multi-day check is both
// too slow to say anything about the near-term call AND, on its own,
// too thin to say anything about whether the read held up past the very
// next session either. Two independent checks now run per verdict:
//   - PRIMARY: a fixed 24 REAL (calendar) hours after issue -- catches
//     the fast, intraday-relevant read this app is actually built to
//     make, regardless of trading-day boundaries. Feeds directionalPct
//     on its own, same "fast, low-bar accuracy read" role the single
//     check used to fill.
//   - SECONDARY: a fixed 5 TRADING days later. Deliberately NOT branched
//     by day-of-week -- 5 trading days from ANY issue day lands on the
//     same weekday the following week (Mon->Mon, Fri->Fri; a trading
//     week is always 5 sessions, so adding 5 always crosses exactly one
//     weekend once, regardless of start day), so it already represents a
//     consistent ~7 real calendar days of elapsed time no matter which
//     day of the week a verdict issues on -- confirmed by direct
//     calculation before implementing, not assumed. Feeds strictPct
//     ONLY, and only once BOTH checks are in (see computeAccuracyStats)
//     -- direct instruction: the long check validates/tightens the
//     strict score rather than being surfaced as a separate UI number.
// Existing verdict_log rows logged before this shipped never get a
// secondary window backfilled (no grade_due_at_secondary was ever
// computed for them) -- deliberate, not an oversight: they keep
// contributing to directionalPct exactly as before, they just never
// enter the strict pool, which only ever counts rows that have a real
// secondary grade.
const PRIMARY_GRADING_WINDOW_HOURS = 24;
const SECONDARY_GRADING_WINDOW_TRADING_DAYS = 5;

function addHours(date, hours) {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

function addTradingDays(date, n) {
  const d = new Date(date.getTime());
  let added = 0;
  while (added < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay(); // 0 = Sun, 6 = Sat
    if (day !== 0 && day !== 6) added++;
  }
  return d;
}

// ── Horizon grading (Sep 29, 2026) ─────────────────────────────────────
// Each verdict is graded at the close of the session that matches the
// user's own Aggression Dial "recheck" cadence, instead of one fixed
// window for everyone. Session 0 = the session the verdict was issued in.
// Free and pre-dial rows have no dial position and get the CRF default.
// Only verdicts issued while the market was open are horizon-graded:
// off-hours verdicts are built on inputs that don't exist yet (opening
// bar, session context) and aren't tradable when issued, so they're
// logged for the record but never counted in any accuracy stat.
const HORIZON_SESSIONS_BY_DIAL = {
  ACTIVE_SWING:  0, // Aggressive -- "every session": that session's close
  ACTIVE_LEAN:   1, // Light Aggressive -- "daily"
  NEUTRAL:       1, // CRF default
  POSITION_LEAN: 2, // Light Passive -- "2-3x per week"
  POSITION_LONG: 5, // Passive -- "weekly"
};
function horizonSessionsFor(dialPosition) {
  const n = HORIZON_SESSIONS_BY_DIAL[dialPosition];
  return n == null ? HORIZON_SESSIONS_BY_DIAL.NEUTRAL : n;
}
function isTradingDate(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`).getUTCDay();
  return d !== 0 && d !== 6 && !MARKET_HOLIDAYS.has(dateStr);
}
function nextTradingDate(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  do { d.setUTCDate(d.getUTCDate() + 1); } while (!isTradingDate(d.toISOString().slice(0, 10)));
  return d.toISOString().slice(0, 10);
}
function prevTradingDate(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  do { d.setUTCDate(d.getUTCDate() - 1); } while (!isTradingDate(d.toISOString().slice(0, 10)));
  return d.toISOString().slice(0, 10);
}
// { targetDate: "YYYY-MM-DD", dueAt: Date } -- dueAt is 20 minutes after
// that session's close, so the daily bar is final before it's read.
function horizonTargetFor(issuedAt, sessions) {
  let date = etDateStr(new Date(issuedAt.toLocaleString("en-US", { timeZone: "America/New_York" })));
  for (let i = 0; i < sessions; i++) date = nextTradingDate(date);
  const closeHour = MARKET_EARLY_CLOSE_DAYS.has(date) ? 13 : 16;
  // Close time in ET -> UTC. Offset taken from the target date itself so
  // DST changes between issue and target are handled.
  const probe = new Date(`${date}T12:00:00Z`);
  const etNoon = new Date(probe.toLocaleString("en-US", { timeZone: "America/New_York" })); // ET wall clock at 12:00 UTC
  const offsetHours = 12 - etNoon.getHours(); // 4 during EDT, 5 during EST
  const dueAt = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), closeHour + offsetHours, 20));
  return { targetDate: date, dueAt };
}

// ── Day trade / Long grading (Sep 30, 2026) ────────────────────────────
// Mr. T's call: the Scorecard shows two plain numbers instead of a dial-
// dependent "directional accuracy" and an avg-return figure. Every market-
// hours verdict is graded twice, the same way for every user and tier:
//   day  = close of the session it was issued in (half credit if it touched
//          +4% in the call's direction but closed wrong -- Aggressive's target)
//   long = 5th AND 14th session after issue, one merged TRUE/FALSE grade
//          (Nov 1, 2026, ah.gradeLongCall -- Mr. T's rules; was: close of
//          the 5th session, half credit at +16%)
// FLAT uses the ticker's normal daily move as its band; the long window
// scales that band by sqrt(5), since a 5-session move is naturally bigger
// than a 1-day one (standard volatility-over-time scaling).
// The dial-horizon grade (grade_horizon) keeps running for the internal
// confidence ceiling and the ticker card's TRACK RECORD line.
const GRADE_WINDOWS = {
  day:  { sessions: 0, target: 4,  flatScale: 1,
          due: "day_due_at",  date: "day_target_date",  grade: "grade_day",  ret: "return_day_pct",  at: "graded_at_day" },
  long: { sessions: 5, target: 16, flatScale: Math.sqrt(5),
          due: "long_due_at", date: "long_target_date", grade: "grade_long", ret: "return_long_pct", at: "graded_at_long" },
};
// The LONG grade's confirming window (Nov 1, 2026): the grade waits for it.
const LONG_CONFIRM_SESSIONS = 14;
function dayLongTargetFields(issuedAt) {
  const out = {};
  for (const w of Object.values(GRADE_WINDOWS)) {
    const t = horizonTargetFor(issuedAt, w.sessions);
    out[w.date] = t.targetDate;
    out[w.due] = t.dueAt.toISOString();
  }
  const c = horizonTargetFor(issuedAt, LONG_CONFIRM_SESSIONS);
  out.long14_target_date = c.targetDate;
  out.long14_due_at = c.dueAt.toISOString();
  return out;
}

// Pass supabase client to credit system
credits.setSupabase(supabase);

// Public anon key — safe to keep in source, it's already public in every
// tier's page source (see e.g. pro/app.js's SUPABASE_ANON constant).
// Overridable via env if it's ever rotated.
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY
  || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9pbm9tY2lrZHlpc3JiZmVlaXJwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ2NzM3NzgsImV4cCI6MjEwMDI0OTc3OH0.PiMDYsSZjNd4Iw-0wbQH4niDvUmW8ymycmiyb5Raf1w";

// A FRESH client, never reused or stored in a module-level variable — see
// call sites (/auth/login, /auth/signup). signInWithPassword/signUp
// persist a session onto whatever client instance they're called on, and
// that instance's own .from()/.rpc() calls then send the session's
// access_token instead of the key it was constructed with. `supabase`
// above is shared across every concurrent request in this process; if
// login/signup ran on it, the moment any one user logged in, every other
// in-flight or subsequent request's privileged calls (credits included)
// would silently start executing as THAT user's `authenticated` role
// instead of `service_role` — confirmed as the root cause of the Aug 4,
// 2026 credits RLS mystery (see CLAUDE.md: revoking anon/authenticated
// grants broke production instantly, even though service_role's own
// grants were untouched and a SQL-editor `set role service_role` test
// worked fine). A throwaway client here has no session to leak.
function authClient() {
  return createClient(process.env.SUPABASE_URL, SUPABASE_ANON_KEY);
}

// Wraps fetch with an AbortController-based timeout so a slow/hanging
// upstream (SEC, Finnhub, Alpaca, Anthropic) fails fast with a clear error
// instead of leaving a request hanging indefinitely. Every call site below
// already has its own try/catch fallback (or, for the two /analyze paths,
// a 500 response) — this just gives those fallbacks a bounded time to kick
// in instead of one slow provider stalling an entire ticker load.
async function fetchWithTimeout(url, opts = {}, ms = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getSubscriber(email) {
  if (!supabase || !email) return null;
  try {
    const { data, error } = await supabase
      .from("subscribers")
      .select("*")
      .ilike("email", email.trim());

    if (error) { console.error("[SUB LOOKUP] Query error:", error.message); return null; }
    if (!data || data.length === 0) {
      console.log(`[SUB LOOKUP] No rows matched ILIKE "${email.trim()}"`);
      return null;
    }
    console.log(`[SUB LOOKUP] Found ${data.length} matching row(s)`);

    const rank = { shark: 4, pro: 3, starter: 2, free: 1 };
    data.sort((a, b) => {
      const aActive = (a.status || "").trim().toLowerCase() === "active" ? 10 : 0;
      const bActive = (b.status || "").trim().toLowerCase() === "active" ? 10 : 0;
      return (bActive + (rank[b.tier] || 0)) - (aActive + (rank[a.tier] || 0));
    });
    return data[0];
  } catch(e) { console.error("[SUB LOOKUP] Exception:", e.message); return null; }
}

async function upsertSubscriber(email, tier, stripeCustomerId, stripeSubId) {
  if (!supabase) { console.log("[UPSERT] No supabase client"); return; }
  console.log(`[UPSERT] Attempting to upsert: ${email} tier=${tier}`);
  try {
    const { data, error } = await supabase.from("subscribers").upsert({
      email,
      tier,
      status: "active",
      stripe_customer_id: stripeCustomerId || null,
      stripe_subscription_id: stripeSubId || null,
      updated_at: new Date().toISOString(),
    }, { onConflict: "email" }).select();
    if (error) {
      console.error(`[UPSERT] FAILED for ${email}:`, error.message, error.details, error.hint);
    } else {
      console.log(`[UPSERT] Success for ${email}, returned:`, data);
    }
  } catch(e) { console.error(`[UPSERT] Exception for ${email}:`, e.message); }
}

async function validateSupabaseToken(token) {
  if (!supabase || !token) return null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return null;
    return data.user;
  } catch(e) { return null; }
}

// validateSupabaseToken() (a Supabase Auth network call) + getSubscriber()
// (a DB query) together cost two Supabase round trips on EVERY
// authenticated request. A single page load can fire dozens of concurrent
// requests carrying the identical token (e.g. the batched ticker-data
// hydration across a large watchlist) -- without this, each one separately
// re-validates the same token and re-looks-up the same subscriber, which
// multiplies real Supabase latency by the request count for no benefit
// (the same user isn't changing tier mid-burst). Short TTL keeps a real
// tier change (upgrade/downgrade/cancellation) from staying stale for more
// than a minute.
const authCache = new Map(); // token -> { data: {user, tier}, time }
const AUTH_CACHE_MS = 60 * 1000;

// The time-based cache above only helps requests that land AFTER an earlier
// one already finished and populated it. A burst of concurrent requests
// carrying the identical token (exactly the watchlist-hydration case the
// comment above describes) all check the cache before any of them has had
// time to fill it, so every single one independently re-runs both Supabase
// round trips — the cache does nothing for the burst that motivated it in
// the first place. Track the in-flight promise per token, same pattern as
// the frontend's shared/ticker-cache.js inFlight map, so concurrent callers
// share one real lookup instead of each starting their own.
const authInFlight = new Map(); // token -> Promise

async function resolveAuth(token) {
  const cached = authCache.get(token);
  if (cached && Date.now() - cached.time < AUTH_CACHE_MS) return cached.data;

  const inFlight = authInFlight.get(token);
  if (inFlight) return inFlight;

  const p = (async () => {
    try {
      const user = await validateSupabaseToken(token);
      if (!user) { authCache.delete(token); return null; }

      const sub = await getSubscriber(user.email);
      const subStatus = sub ? (sub.status || "").trim().toLowerCase() : "none";
      const tier = credits.withOwnerFloor(user.email, (sub && subStatus === "active") ? sub.tier : "free");
      console.log(`Auth: ${user.email} → subscriber ${sub ? "found" : "MISSING"} (status: ${subStatus}) → tier: ${tier}`);

      const data = { user, tier };
      authCache.set(token, { data, time: Date.now() });
      if (authCache.size > 500) {
        const oldest = [...authCache.entries()].sort((a, b) => a[1].time - b[1].time).slice(0, 100);
        oldest.forEach(([k]) => authCache.delete(k));
      }
      return data;
    } finally {
      authInFlight.delete(token);
    }
  })();
  authInFlight.set(token, p);
  return p;
}
const app     = express();

// Render sits behind a proxy — trust its X-Forwarded-For so req.ip is the
// visitor's real address, not Render's internal hop. Needed for anonymous
// free-tier credit tracking (see getClientIp below).
app.set("trust proxy", true);

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) return fwd.split(",")[0].trim();
  return req.ip || req.connection?.remoteAddress || "unknown";
}

app.use(cors());

// IMPORTANT: Stripe webhook needs raw body — must be mounted BEFORE express.json()
app.use("/stripe/webhook", express.raw({ type: "application/json" }));
app.use("/stripe/credits", express.raw({ type: "application/json" }));

app.use(express.json());
// The OAuth shim's /authorize approval form and /token grant requests
// use the standard application/x-www-form-urlencoded body (RFC 6749) --
// this no-ops for every other route, which sends/expects JSON.
app.use(express.urlencoded({ extended: true }));

// ─── SECRET TOKEN ─────────────────────────────────────────────────
// ── MULTI-TIER AUTH MIDDLEWARE ────────────────────────────────────
// Each tier has its own API key set as an env variable:
// FREE_KEY, STARTER_KEY, PRO_KEY, SHARK_KEY
// The client sends x-app-secret header with their tier key
// Server identifies tier and attaches user status to req

const TIER_KEYS = {
  free:    process.env.FREE_KEY    || process.env.APP_SECRET,
  starter: process.env.STARTER_KEY,
  pro:     process.env.PRO_KEY,
  shark:   process.env.SHARK_KEY,
};

// A dedicated, separate credential for the MCP server's own automated
// use (see mcp-server.js) -- deliberately its own env var, not a reuse
// of PRO_KEY, so an MCP client's usage can never be confused with, or
// drain the credit pool of, any real paying tier-key-based access.
// Fixed pro-tier access, fixed dedicated credits key ("mcp:agent") --
// that key's own credits/tier row is provisioned once directly via
// Supabase (get_or_create_user_credits/set_user_tier/
// add_purchased_credits, same RPCs credits.js itself calls), not
// per-caller and not through any signup flow.
const MCP_AGENT_KEY = process.env.MCP_AGENT_KEY;
// Shadow DAY trials (Nov 25, 2026): the in-process runner calls /analyze over
// loopback with this per-boot random token. It never leaves the process, so
// only the runner can make a shadow request.
const SHADOW_RUN_TOKEN = require("crypto").randomBytes(24).toString("hex");
const MCP_AGENT_CREDITS_KEY = "mcp:agent";

// OAuth discovery/registration/authorization endpoints are, by spec,
// always reachable without the app's own secret/token -- they ARE the
// gate (see oauth-server.js's own comment on how /authorize still
// requires the real MCP_AGENT_KEY before issuing anything).
const OAUTH_PUBLIC_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/mcp2",
  "/register",
  "/authorize",
  "/token",
]);

app.use(async (req, res, next) => {
  if (req.path === "/") return next();
  if (req.path === "/auth/login") return next();
  if (req.path === "/auth/signup") return next();
  if (req.path === "/auth/refresh") return next();
  if (req.path === "/auth/reset") return next();
  if (req.path === "/auth/reset-confirm") return next();
  if (req.path === "/stripe/webhook") return next();
  if (req.path === "/stripe/credits") return next();
  if (OAUTH_PUBLIC_PATHS.has(req.path)) return next();

  const provided  = req.query.secret || req.headers["x-app-secret"];
  const authToken = req.query.supabase_token || req.headers["x-supabase-token"];
  const bearer    = (req.headers["authorization"] || "").match(/^Bearer\s+(.+)$/i)?.[1];

  // ── PATH 1: Supabase token (authenticated users) ──────────────
  if (authToken) {
    const resolved = await resolveAuth(authToken);
    if (!resolved) return res.status(401).json({ error: "Invalid session token" });

    req.userEmail  = resolved.user.email;
    req.userId     = resolved.user.id;
    req.userTier   = resolved.tier;
    req.userKey    = `sub:${resolved.user.email}`;  // stable key — email not JWT
    req.tierConfig = credits.TIERS[resolved.tier];
    return next();
  }

  // ── PATH 0: in-process shadow DAY trials runner (loopback only) ──
  if (req.headers["x-shadow-run"] && req.headers["x-shadow-run"] === SHADOW_RUN_TOKEN) {
    req.userTier   = "pro";
    req.userKey    = "shadow:runner";
    req.tierConfig = credits.TIERS.pro;
    req.shadowRun  = true;
    return next();
  }

  // ── PATH 1.5: dedicated MCP-agent credential (fixed pro tier) ──
  // Either the raw shared secret (query/header, same as every other
  // tier's own access pattern) or a bearer token minted by the OAuth
  // shim above after that same secret was verified once at /authorize.
  if (provided && MCP_AGENT_KEY && provided === MCP_AGENT_KEY) {
    req.userTier   = "pro";
    req.userKey    = MCP_AGENT_CREDITS_KEY;
    req.tierConfig = credits.TIERS.pro;
    return next();
  }
  if (bearer && oauth.validateAccessToken(bearer)) {
    req.userTier   = "pro";
    req.userKey    = MCP_AGENT_CREDITS_KEY;
    req.tierConfig = credits.TIERS.pro;
    return next();
  }

  // ── PATH 2: Tier key (legacy / direct access) ─────────────────
  if (provided) {
    let matchedTier = null;
    for (const [tier, key] of Object.entries(TIER_KEYS)) {
      if (key && provided === key) { matchedTier = tier; break; }
    }
    if (!matchedTier) return res.status(401).json({ error: "Invalid API key" });
    req.userTier   = matchedTier;
    // Free tier ships one public secret to every visitor, so the secret
    // itself can't be the credit key (every anonymous visitor would share
    // one pool). Key anonymous free-tier users by IP instead — each IP
    // gets its own 3-credits/week allowance (see credits.js checkWeeklyReset).
    // Paid tiers reaching this legacy path keep the shared-secret key.
    req.userKey    = matchedTier === "free" ? `ip:${getClientIp(req)}` : provided;
    req.tierConfig = credits.TIERS[matchedTier];
    return next();
  }

  return res.status(401).json({ error: "No API key or session token provided" });
});

// ─── MARKET HOURS DETECTION ───────────────────────────────────────
// Full-day NYSE/NASDAQ market holidays, keyed by ET calendar date (YYYY-MM-DD).
// Hand-computed from NYSE's published holiday calendar (fixed dates plus the
// standard weekend-observed-date shift) and cross-checked via web search
// against NYSE Group's own 2025/2026/2027 holiday announcement — not fetched
// live, so this needs a manual update for 2028+. Good Friday is the one that
// most needs re-verifying each year (Easter has no simple closed-form date;
// an early pass here miscalculated 2027's Good Friday by hand before it was
// caught against a real Easter-date source) — verify against NYSE's own
// published schedule (nyse.com/trade/hours-calendars) before trusting a
// future year added here without a source check.
const MARKET_HOLIDAYS = new Set([
  // 2026
  "2026-01-01", // New Year's Day
  "2026-01-19", // Martin Luther King, Jr. Day
  "2026-02-16", // Washington's Birthday (Presidents Day)
  "2026-04-03", // Good Friday
  "2026-05-25", // Memorial Day
  "2026-06-19", // Juneteenth National Independence Day
  "2026-07-03", // Independence Day (observed — Jul 4 falls on a Saturday)
  "2026-09-07", // Labor Day
  "2026-11-26", // Thanksgiving Day
  "2026-12-25", // Christmas Day
  // 2027
  "2027-01-01", // New Year's Day
  "2027-01-18", // Martin Luther King, Jr. Day
  "2027-02-15", // Washington's Birthday (Presidents Day)
  "2027-03-26", // Good Friday
  "2027-05-31", // Memorial Day
  "2027-06-18", // Juneteenth (observed — Jun 19 falls on a Saturday)
  "2027-07-05", // Independence Day (observed — Jul 4 falls on a Sunday)
  "2027-09-06", // Labor Day
  "2027-11-25", // Thanksgiving Day
  "2027-12-24", // Christmas Day (observed — Dec 25 falls on a Saturday)
]);

// Early-close (1:00pm ET, not a full closure) trading days. 2027 has no
// separate Christmas Eve early close — Dec 25 falls on a Saturday, so
// Christmas itself is already a full-holiday observed date (Dec 24, above).
const MARKET_EARLY_CLOSE_DAYS = new Set([
  "2026-11-27", // day after Thanksgiving
  "2026-12-24", // Christmas Eve
  "2027-11-26", // day after Thanksgiving
]);

function etDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isMarketOpen() {
  return isMarketOpenAt(new Date());
}

// Same check as isMarketOpen(), for any instant -- used to stamp each
// verdict_log row with whether the market was actually open when it was
// issued (Sep 29, 2026; see logVerdict).
function isMarketOpenAt(when) {
  // Convert to ET
  const et = new Date(when.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const day = et.getDay(); // 0=Sun, 6=Sat
  if (day === 0 || day === 6) return false;
  const dateStr = etDateStr(et);
  if (MARKET_HOLIDAYS.has(dateStr)) return false;
  const h = et.getHours(), m = et.getMinutes();
  const mins = h * 60 + m;
  const closeMins = MARKET_EARLY_CLOSE_DAYS.has(dateStr) ? 780 : 960; // 1:00pm vs 4:00pm ET
  return mins >= 570 && mins < closeMins; // 9:30am–close ET
}

// Named trading session for display (OVERNIGHT / PRE-MARKET / OPEN /
// AFTER-HOURS / CLOSED), per the 23/5 schedule (ah.marketSession). Display
// only: HOLD and grading still use isMarketOpen()/isMarketOpenAt().
// isTradingDate() is defined once, near HORIZON_SESSIONS_BY_DIAL.
function marketSessionAt(when) {
  const et = new Date(when.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const dateStr = etDateStr(et);
  const next = new Date(dateStr + "T12:00:00Z"); next.setUTCDate(next.getUTCDate() + 1);
  const nextStr = next.toISOString().slice(0, 10);
  const closeMins = MARKET_EARLY_CLOSE_DAYS.has(dateStr) ? 780 : 960;
  return ah.marketSession(et.getHours() * 60 + et.getMinutes(), isTradingDate(dateStr), isTradingDate(nextStr), closeMins);
}

// Today's weekday in ET (0=Sun..6=Sat) — shared by every day-of-week check
// in this file so they can't drift from each other on the timezone
// conversion itself, only on what they each do with the resulting number.
function etWeekday() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" })).getDay();
}

// Human-readable Pacific-time string for device_visits' first_seen_pt/
// last_seen_pt columns. timestamptz always stores (and Supabase's own table
// editor always displays) UTC -- that's normal Postgres behavior and isn't
// something this app's schema can change. These are plain sortable text
// siblings written alongside the real timestamptz columns so the table
// reads in PT directly, without depending on the dashboard's own display
// settings. Pacific, not Eastern, because this pair is for Mr. T's own
// reading of a device/account admin table -- not tied to market hours the
// way etWeekday() above is, so it's not this app's usual ET convention.
function ptTimestampStr(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  }).formatToParts(date).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  const hh = parts.hour === "24" ? "00" : parts.hour; // ICU midnight quirk
  return `${parts.year}-${parts.month}-${parts.day} ${hh}:${parts.minute}:${parts.second} PT`;
}

// Gate 3's weekly-carryover decay label for today, or null on Mon/Fri/
// weekend (those days keep their own same-day overlay rule instead — see
// fetchWeeklyCarryover's comment). Sessions-since-Monday is just today's
// ET weekday minus Monday's (1): Tue=1, Wed=2, Thu=3.
function carryoverDecayLabel() {
  const day = etWeekday();
  const sessionsSinceMonday = day - 1;
  if (sessionsSinceMonday === 1) return { sessionsSinceMonday, weight: 'MODERATE' };
  if (sessionsSinceMonday === 2) return { sessionsSinceMonday, weight: 'REDUCED' };
  if (sessionsSinceMonday === 3) return { sessionsSinceMonday, weight: 'MINIMAL — largely faded' };
  return null; // Mon, Fri, or weekend
}

// ─── SMART PROXY ALGORITHM ────────────────────────────────────────
// Classifies any ticker into a proxy category using Finnhub sector data
// Never returns N/A — every ticker gets a meaningful proxy
//
// Moved into gates-extended.ts (Sep 13, 2026) — same real PROXY_RULES/
// DEFAULT_PROXY/classifyTicker, unchanged in content — so the standalone
// regime-prewarm sweep below (runRegimePrewarmSweep) can require the real
// classification data directly instead of a second, hand-maintained copy
// of the ticker lists that could silently drift out of sync. These three
// names are used throughout this file exactly as before, just via `gx.`.
const PROXY_RULES   = gx.PROXY_RULES;
const DEFAULT_PROXY = gx.DEFAULT_PROXY;
const classifyTicker = gx.classifyTicker;

// ─── PRE-GATE — THESIS INTEGRITY (Patch 3, Aug 1 2026) ─────────────
// Runs BEFORE Gate 0. Screens for solvency, dilution, and guidance-cut risk
// via SEC EDGAR full-text search across recent filings. No corroboration
// required — like Gate 0 RED and Gate 1 forceDown, a hard trigger here can
// force a DOWN verdict on its own (see FORCEDOWN_EXEMPT.PRE_GATE in
// gates-extended.js).
//
// TRIGGER TABLE — FIRST DRAFT, NEEDS REVIEW. Nothing more specific than the
// three category names (solvency/dilution/guidance-cut) ever existed in the
// framework docs; these keyword lists are a reasonable starting point, not
// an authoritative spec. Tune against real false-positive/negative rates
// before trusting this to force verdicts unattended.
//
// Widened solvency keywords (Aug 18, 2026, re-landed after a same-day
// revert of the persistent-flag work built on top of this): a distress
// 8-K rarely uses the narrow auditor-opinion phrasing below on its own --
// it announces a bankruptcy filing, a debt default, or a delisting notice
// (Items 1.03/2.04/3.01). This fix itself was never disproven by anything
// that happened later the same day -- only the NEW enforcement mechanism
// built on top of it (persistent flag, wide lookback, cross-company
// guard) caused a live false positive and got reverted. Re-landing this
// half alone, paired with real diagnostic logging this time, before
// rebuilding any enforcement on top of it.
const PRE_GATE_TRIGGERS = {
  solvency: {
    hardOrSoft: "hard",
    // "going concern" was removed as its own standalone keyword (Aug 19,
    // 2026) -- confirmed via a real live false positive on STWD (Starwood
    // Property Trust, a healthy company): the phrase isn't exclusively an
    // auditor going-concern qualification, it's also standard M&A/legal
    // terminology for a VALUATION METHOD ("fair saleable value...
    // determined on a going concern basis" -- meaning valued as an
    // operating business, not liquidated). The actual matched hit was
    // Section 5.7 "Solvency" of a merger agreement exhibit, boilerplate
    // every deal includes, with zero connection to real distress. A real
    // auditor going-concern qualification always pairs it with
    // "substantial doubt" (the required U.S. GAAP/PCAOB terminology for
    // an actual doubt determination), which is why that keyword alone is
    // kept and is sufficient -- confirmed it still catches BALY's real
    // warning ("raise substantial doubt about the company's ability to
    // continue as a going concern") on "substantial doubt" alone.
    // "insolvent"/"insolvency" removed the same way (Aug 20, 2026) --
    // confirmed live on STWD again after the "going concern" fix: still
    // RED, same 2 hits, same company, now matching "insolvent" instead.
    // A scoped EDGAR search for "insolvent" on STWD's own CIK returned
    // 1,648 hits, all boilerplate -- the word is standard language in
    // risk-factor/counterparty-risk/credit-agreement text regardless of
    // the filer's own health, the identical failure mode "going concern"
    // had. That confirmed pattern generalizes to the remaining generic,
    // definitional terms below -- "event of default", "notice of
    // default", "acceleration of indebtedness", and "receivership" are
    // all standard defined terms in loan-agreement/indenture exhibits,
    // describing what WOULD constitute a default, not that one actually
    // happened. Removed as a class rather than waiting for a third live
    // false positive on each one individually, given the same underlying
    // mechanism (a bare legal/financial term with no requirement that the
    // filer is actively asserting it about itself) is now confirmed
    // twice. What's left is deliberately narrow: an actual auditor
    // determination ("substantial doubt") or an actual bankruptcy/
    // delisting event -- phrases that are inherently about something
    // having actually happened, not hypothetical/definitional boilerplate.
    // Real trade-off, not free: this will miss real distress language
    // that doesn't use one of these specific phrases -- precision over
    // recall, a deliberate choice given today's confirmed false-positive
    // cost, not a claim that recall no longer matters.
    keywords: [
      "substantial doubt",
      "chapter 11", "chapter 7 bankruptcy", "voluntary petition for bankruptcy",
      "bankruptcy protection",
      "notice of delisting", "delisting notice",
    ],
  },
  dilution: {
    hardOrSoft: "soft",
    keywords: [
      "at-the-market offering", "atm offering", "shelf registration",
      "convertible notes offering", "registered direct offering",
      "private placement of common stock",
    ],
  },
  guidanceCut: {
    hardOrSoft: "soft",
    keywords: [
      "lowered guidance", "reduced guidance", "withdrew guidance",
      "revised outlook downward",
    ],
  },
};
// 8-K/10-Q/10-K alone is an operating-company-disclosure-only view. A real
// coverage gap for the "dilution" category above (Aug 12, 2026): an ATM
// program, shelf registration, or registered-direct offering is disclosed
// via a registration statement (S-1/S-3) or its prospectus supplement
// (424B2/3/4/5) -- these don't always also get a fresh 8-K, especially a
// periodic draw under an ATM program already set up under an existing
// shelf. Solvency/guidance-cut language can show up in these forms too
// (e.g. a going-concern risk factor in a new S-1), so widening the form
// list benefits every trigger category, not just dilution.
const PRE_GATE_FORMS = "8-K,10-Q,10-K,S-1,S-3,424B2,424B3,424B4,424B5";
const PRE_GATE_LOOKBACK_DAYS = 45;
const PRE_GATE_ESCALATION_WINDOW_DAYS = 30;
const PRE_GATE_ESCALATION_COUNT = 2;
// Real filings from a single registered offering routinely land under
// several distinct SEC accession numbers within days of each other (a
// preliminary + final 424B5 for the same deal, the closing 8-K, a later
// 10-Q mention) -- confirmed live (Aug 27, 2026): TWST showed 4 distinct
// accessions, sequentially numbered by the same filing agent, all
// detected in one evaluatePreGate() sweep. Scoped via AskUserQuestion:
// filings within this many days of each other collapse into one
// escalation-counted event, since they're almost always the paperwork
// trail for one real transaction, not repeated separate raises.
const PRE_GATE_CLUSTER_WINDOW_DAYS = 7;
const SEC_USER_AGENT = process.env.SEC_EDGAR_USER_AGENT || "TradeTribunal research contact@example.com";

// SEC's fair-access policy caps requests at 10/sec. Unlike Finnhub/Alpaca
// (see finnhubThrottle/alpacaThrottle below), nothing paced calls to SEC at
// all — every /ticker/:symbol request awaits evaluatePreGate() before it can
// return anything, and both the CIK map and the per-symbol Pre-Gate result
// live in plain in-memory Maps/vars that go cold on every deploy. A burst of
// concurrent requests for many *different* symbols right after a cold start
// (a fresh deploy, or simply a large watchlist's first load of the day) fires
// one full-text-search call per symbol with nothing pacing them — the exact
// failure shape the Finnhub throttle exists to prevent, just against a
// stricter per-second limit instead of per-minute, and on the one path with
// no queue in front of it at all.
const SEC_MAX_PER_SEC = 8;
// Minimum gap enforced between any two releases, on top of the rolling
// per-second cap above. Confirmed live (Sep 2, 2026): a cold-start burst of
// Pre-Gate evaluations for many different tickers was releasing several SEC
// full-text-search calls within the same millisecond (all still legal under
// the 8/sec rolling-window check on their own) and efts.sec.gov started
// returning "Internal server error" 500s for that whole burst -- consistent
// with a real backend choking on concurrent simultaneous connections, not
// just aggregate rate. Spacing every release out evenly (~125ms apart)
// keeps the same 8/sec ceiling but removes the near-instant bursts that
// theory points at. Unconfirmed against SEC directly (this sandbox can't
// reach sec.gov) -- watch Render logs for whether the 500 bursts stop.
const SEC_MIN_GAP_MS = Math.ceil(1000 / SEC_MAX_PER_SEC);
const secCallTimes = [];
let secLastRelease = 0;
let secQueue = Promise.resolve();

function secThrottle() {
  const turn = secQueue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (secCallTimes.length && now - secCallTimes[0] > 1000) secCallTimes.shift();
      const sinceLastRelease = now - secLastRelease;
      if (secCallTimes.length < SEC_MAX_PER_SEC && sinceLastRelease >= SEC_MIN_GAP_MS) {
        secCallTimes.push(now);
        secLastRelease = now;
        return;
      }
      const waitForWindow = secCallTimes.length >= SEC_MAX_PER_SEC ? (1000 - (now - secCallTimes[0]) + 20) : 0;
      const waitForGap = sinceLastRelease < SEC_MIN_GAP_MS ? (SEC_MIN_GAP_MS - sinceLastRelease) : 0;
      await new Promise(r => setTimeout(r, Math.max(waitForWindow, waitForGap, 10)));
    }
  });
  secQueue = turn.catch(() => {}); // one slow/failed turn must not wedge the queue for everyone behind it
  return turn;
}

// Ticker -> CIK map, refreshed daily. SEC's full-text search filters by CIK,
// not ticker symbol, so this is required to scope a search to one company.
// tickerCikInFlight mirrors authInFlight above: without it, every concurrent
// request landing while the map is cold (null, or >24h old) independently
// re-fetches and re-parses the entire SEC ticker list instead of the whole
// burst sharing one fetch.
let tickerCikCache = null;
let tickerCikNameCache = null; // ticker -> company name (title), logged alongside CIK resolution for direct diagnosis
let tickerCikCacheAt = 0;
let tickerCikInFlight = null;

// Secondary ticker->CIK map, built from SEC's fund-specific ticker file
// (company_tickers_mf.json). "mf" = mutual fund, but it maps by the same
// series/class registration structure most ETFs use too, and covers
// entries the primary company_tickers.json map above sometimes misses.
// Root-caused live (Aug 12, 2026): DRAM (Roundhill Memory ETF) kept
// showing "No SEC CIK found," but it has a real, findable CIK -- 1976517,
// Roundhill ETF Trust (confirmed via SEC's own EDGAR filing URLs
// referencing DRAM directly, e.g. an 8-A Cert PDF under
// /Archives/edgar/data/1976517/.../8A_Cert_DRAM.pdf). DRAM only started
// trading Apr 2, 2026 -- plausible the primary file's per-ticker coverage
// for a fund that recently-launched, sharing a trust CIK with many other
// Roundhill funds, simply hasn't caught up, or was never reliable for
// this class of security to begin with.
//
// Fetched LAZILY -- only the first time a primary-map lookup misses, not
// eagerly alongside it -- since the overwhelming majority of tickers
// resolve through the primary map, and eagerly fetching this second,
// larger, fund-specific file on every cold cache would be pure waste for
// those.
//
// UNVERIFIED against SEC's actual live file -- this sandbox's egress
// proxy blocks sec.gov outright (confirmed via curl 403 and WebFetch
// EGRESS_BLOCKED), so this was researched via web search rather than by
// fetching and inspecting the file directly. Parsed defensively against
// the documented {fields:[...], data:[[...]]} array shape (same shape as
// the sibling company_tickers_exchange.json) by looking up field
// positions by NAME rather than hardcoding indices, and fails safe to
// null on any shape mismatch. Also worth knowing: PRE_GATE_FORMS is
// "8-K,10-Q,10-K" -- operating-company forms a fund like DRAM will never
// file -- so fixing the CIK lookup changes the note from "No SEC CIK
// found" to "No solvency/dilution/guidance-cut language found," not to
// an active RED/YELLOW trigger. That's expected: Pre-Gate's trigger
// categories are operating-company risk concepts that don't really apply
// to a passively-tracked ETF, so a clean GREEN pass-through is the
// realistic outcome, not a sign the fix didn't work. Check Render logs
// for "getCikFromFundMap" errors, or confirm live that DRAM's Pre-Gate
// note changes after this deploys.
let fundTickerCikCache = null;
let fundTickerCikCacheAt = 0;
let fundTickerCikInFlight = null;

async function getCikFromFundMap(symbol) {
  const now = Date.now();
  if (!fundTickerCikCache || now - fundTickerCikCacheAt > 24 * 60 * 60 * 1000) {
    if (!fundTickerCikInFlight) {
      fundTickerCikInFlight = (async () => {
        try {
          await secThrottle();
          const res = await fetchWithTimeout("https://www.sec.gov/files/company_tickers_mf.json", {
            headers: { "User-Agent": SEC_USER_AGENT },
          }, 8000);
          if (!res.ok) throw new Error(`SEC company_tickers_mf ${res.status}`);
          const data = await res.json();
          const fields = Array.isArray(data.fields) ? data.fields : [];
          const rows   = Array.isArray(data.data)   ? data.data   : [];
          const cikIdx    = fields.indexOf("cik");
          const symbolIdx = fields.indexOf("symbol");
          const map = {};
          if (cikIdx !== -1 && symbolIdx !== -1) {
            rows.forEach(row => {
              const ticker = row[symbolIdx];
              if (ticker) map[String(ticker).toUpperCase()] = String(row[cikIdx]).padStart(10, "0");
            });
          }
          fundTickerCikCache = map;
          fundTickerCikCacheAt = Date.now();
        } catch (e) {
          console.error("getCikFromFundMap fetch:", e.message);
        } finally {
          fundTickerCikInFlight = null;
        }
      })();
    }
    await fundTickerCikInFlight;
    if (!fundTickerCikCache) return null;
  }
  return fundTickerCikCache[symbol.toUpperCase()] || null;
}

// Follow-up (Aug 12, 2026): the company_tickers_mf.json fallback above
// did NOT fix DRAM -- confirmed live, no change to its Pre-Gate note.
// Most likely explanation, per further research (still can't fetch
// sec.gov directly from this sandbox to confirm outright): that file's
// "mf" naming isn't incidental -- it appears to cover traditional
// NAV-priced open-end mutual funds specifically, not exchange-traded
// funds, so an ETF like DRAM was never going to show up there regardless
// of any staleness/coverage-lag theory. Two more tiers added below,
// specifically so this doesn't just become "one more guess that might
// not work for the next ticker either":
//
// Tier 3 (KNOWN_CIK_OVERRIDES): a small, explicit, hand-confirmed map for
// tickers already proven to have a real CIK the automated lookups above
// miss. Not meant to scale by itself -- it's a guaranteed, zero-risk fix
// for specifically-reported cases (starting with DRAM, CIK 1976517 /
// Roundhill ETF Trust, confirmed via SEC's own EDGAR filing URLs
// referencing it directly) while tier 4 below is the actual general fix.
//
// Tier 4 (getCikFromEdgarSearch): SEC's own live company/ticker search --
// the same mechanism that powers EDGAR's search box -- queried only when
// every static file above misses. Unlike the static ticker-file tiers,
// this hits SEC's current database directly rather than a periodically-
// cached snapshot, so it should catch genuinely new listings (DRAM
// itself only started trading Apr 2, 2026) without needing a hardcoded
// override for every future one. SEC's classic browse-edgar endpoint
// accepts a ticker directly in its CIK parameter (well-documented,
// long-standing SEC behavior -- this is literally how EDGAR's own search
// box resolves a typed ticker), and its atom output wraps a match in a
// <company-info><cik> element. UNVERIFIED against a live response, same
// sandbox limitation as everything else SEC-related in this file --
// parsed defensively (primary <cik> tag match, loose numeric fallback)
// and fails safe to null. Its own small 24h cache (edgarSearchCikCache)
// exists because this is the slowest tier and, unlike the bulk map
// fetches above, isn't naturally cached in one shared object -- without
// it, the same recurring miss would re-hit SEC on every single request
// for that ticker instead of once a day.
const KNOWN_CIK_OVERRIDES = {
  DRAM: "0001976517", // Roundhill Memory ETF / Roundhill ETF Trust
};

const edgarSearchCikCache = new Map(); // symbol -> { cik, time }

async function getCikFromEdgarSearch(symbol) {
  const cached = edgarSearchCikCache.get(symbol);
  if (cached && Date.now() - cached.time < 24 * 60 * 60 * 1000) return cached.cik;
  try {
    await secThrottle();
    const url = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(symbol)}&type=&dateb=&owner=include&count=10&output=atom`;
    const res = await fetchWithTimeout(url, { headers: { "User-Agent": SEC_USER_AGENT } }, 8000);
    if (!res.ok) throw new Error(`SEC browse-edgar ${res.status}`);
    const text = await res.text();
    // Tag match first (atom output); "CIK#:" label second (SEC's actual
    // documented label text on the HTML company page, deliberately NOT a
    // bare "CIK=" match -- that would false-positive on the request URL's
    // own query string being echoed back into the response somewhere).
    const m = text.match(/<cik>(\d+)<\/cik>/i) || text.match(/CIK#:\s*(\d{1,10})/i);
    const cik = m ? m[1].padStart(10, "0") : null;
    edgarSearchCikCache.set(symbol, { cik, time: Date.now() });
    return cik;
  } catch (e) {
    console.error(`getCikFromEdgarSearch ${symbol}:`, e.message);
    return null;
  }
}

async function getCik(symbol) {
  const sym = symbol.toUpperCase();
  const now = Date.now();
  if (!tickerCikCache || now - tickerCikCacheAt > 24 * 60 * 60 * 1000) {
    if (!tickerCikInFlight) {
      tickerCikInFlight = (async () => {
        try {
          await secThrottle();
          const res = await fetchWithTimeout("https://www.sec.gov/files/company_tickers.json", {
            headers: { "User-Agent": SEC_USER_AGENT },
          }, 8000);
          if (!res.ok) throw new Error(`SEC company_tickers ${res.status}`);
          const data = await res.json();
          const map = {};
          const nameMap = {};
          Object.values(data).forEach(row => {
            const t = String(row.ticker).toUpperCase();
            map[t] = String(row.cik_str).padStart(10, "0");
            if (row.title) nameMap[t] = row.title;
          });
          tickerCikCache = map;
          tickerCikNameCache = nameMap;
          tickerCikCacheAt = Date.now();
        } catch (e) {
          console.error("getCik ticker map fetch:", e.message);
        } finally {
          tickerCikInFlight = null;
        }
      })();
    }
    await tickerCikInFlight;
  }
  // Diagnostic logging (Aug 18, 2026, re-landed observation-only after
  // today's enforcement mechanism -- persistent flag/wide lookback/
  // cross-company guard -- was reverted for causing a live false
  // positive). Before rebuilding any of that, get real Render-log
  // evidence of which CIK/company a ticker actually resolves to and what
  // the real SEC full-text search returns. Grep Render logs for
  // "[PRE-GATE]".
  const primary = tickerCikCache ? (tickerCikCache[sym] || null) : null;
  if (primary) {
    console.log(`[PRE-GATE] ${sym} -> CIK ${primary} (primary map: ${tickerCikNameCache?.[sym] || "name unknown"})`);
    return primary;
  }
  if (KNOWN_CIK_OVERRIDES[sym]) {
    console.log(`[PRE-GATE] ${sym} -> CIK ${KNOWN_CIK_OVERRIDES[sym]} (KNOWN_CIK_OVERRIDES)`);
    return KNOWN_CIK_OVERRIDES[sym];
  }
  const fundCik = await getCikFromFundMap(sym);
  if (fundCik) {
    console.log(`[PRE-GATE] ${sym} -> CIK ${fundCik} (fund ticker map)`);
    return fundCik;
  }
  const edgarCik = await getCikFromEdgarSearch(sym);
  console.log(`[PRE-GATE] ${sym} -> CIK ${edgarCik || "NOT FOUND"} (live EDGAR search, last-resort tier)`);
  return edgarCik;
}

async function searchEdgarFilings(cik, keywords) {
  const startdt = new Date(Date.now() - PRE_GATE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const enddt = new Date().toISOString().slice(0, 10);
  const q = keywords.map(k => `"${k}"`).join(" OR ");
  // dateRange=custom is required by efts.sec.gov whenever startdt/enddt are
  // supplied -- the real EDGAR full-text-search UI always includes it
  // alongside a custom date range. Without it the request is liable to be
  // rejected or the date filter silently dropped. Re-landed alongside the
  // keyword widening above -- neither of these two request-correctness
  // fixes was ever disproven by anything that happened later the same
  // day; only the persistence/enforcement layer built on top got reverted.
  const url = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(q)}` +
    `&dateRange=custom&ciks=${cik}&forms=${PRE_GATE_FORMS}&startdt=${startdt}&enddt=${enddt}`;
  // Diagnostic logging, re-landed observation-only (Aug 18, 2026) -- see
  // getCik() above. This is the actual evidence needed before any
  // enforcement mechanism gets rebuilt on top of this function.
  console.log(`[PRE-GATE] searchEdgarFilings request: ${url}`);
  try {
    await secThrottle();
    const res = await fetchWithTimeout(url, { headers: { "User-Agent": SEC_USER_AGENT } }, 8000);
    console.log(`[PRE-GATE] searchEdgarFilings response: HTTP ${res.status} for CIK ${cik}`);
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "(could not read body)");
      console.log(`[PRE-GATE] searchEdgarFilings error body (first 500 chars): ${bodyText.slice(0, 500)}`);
      throw new Error(`EDGAR full-text search ${res.status}`);
    }
    const data = await res.json();
    const allHits = data?.hits?.hits || [];
    const companies = allHits.map(h => (h._source?.display_names || []).join(", ")).join(" | ") || "(none)";
    console.log(`[PRE-GATE] searchEdgarFilings CIK ${cik}: ${allHits.length} hit(s), total=${data?.hits?.total?.value ?? "?"}, companies: ${companies}`);

    // Exhibit-vs-primary-document filter (Aug 21, 2026). Root cause of the
    // STWD false positive: the matched text lived in an EX-2.1 merger-
    // agreement exhibit's boilerplate "Solvency" representation (Section
    // 5.7), not in the 10-Q's own primary financial statements. EDGAR's
    // full-text search indexes exhibits alongside the primary document and
    // returns both under the same CIK/form -- confirmed via SEC's own
    // documented response shape, each hit's _source.file_type identifies
    // which sub-document actually matched (e.g. "10-Q" for the primary
    // document, "EX-2.1"/"EX-99.1"/etc. for an attached exhibit). A real
    // auditor going-concern opinion is part of the audited financial
    // statements themselves -- it is never filed as an attachment -- so a
    // hit is only trustworthy when it matched inside the primary document.
    // Fail permissive (keep the hit) if file_type is missing/unrecognized,
    // matching this codebase's established "don't block on thin metadata"
    // posture (see companyNamesLikelyMatch's own reasoning, elsewhere in
    // this file's history) -- excluding on absence of a signal would be a
    // new, unverified assumption of its own.
    const isExhibit = (h) => {
      const ft = h._source?.file_type;
      return typeof ft === "string" && /^EX-/i.test(ft.trim());
    };
    const hits = allHits.filter(h => !isExhibit(h));
    const excluded = allHits.length - hits.length;
    if (excluded > 0) {
      const exhibitTypes = allHits.filter(isExhibit).map(h => h._source?.file_type).join(", ");
      console.log(`[PRE-GATE] searchEdgarFilings CIK ${cik}: excluded ${excluded} exhibit-only hit(s) (${exhibitTypes}), ${hits.length} primary-document hit(s) remain`);
    }
    return hits;
  } catch (e) {
    // null = the search did not run. [] means it ran and found nothing.
    // Returning [] here reported SEC outages as "clear" (Dec 31, 2026).
    console.error(`[PRE-GATE] searchEdgarFilings ${cik} FAILED:`, e.message);
    return null;
  }
}

// Groups sorted trigger timestamps (ms) into clusters — any two
// consecutive triggers within PRE_GATE_CLUSTER_WINDOW_DAYS of each other
// join the same cluster (chained, not each one measured against only the
// cluster's first element), so a whole run of closely-spaced filings for
// one real transaction collapses into a single escalation-counted event.
function countTriggerClusters(sortedTimestampsMs) {
  if (!sortedTimestampsMs.length) return 0;
  const windowMs = PRE_GATE_CLUSTER_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  let clusters = 1;
  for (let i = 1; i < sortedTimestampsMs.length; i++) {
    if (sortedTimestampsMs[i] - sortedTimestampsMs[i - 1] > windowMs) clusters++;
  }
  return clusters;
}

// 30-day soft-trigger escalation history — see pre_gate_triggers table
// (Supabase DDL handed off separately). Gracefully no-ops (never escalates
// via history, only same-request hard triggers still work) if Supabase
// isn't configured or the table doesn't exist yet.
//
// Two-part fix (Aug 27, 2026) — confirmed live: TWST escalated to a HARD
// trigger, forcing DOWN, off what turned out to be one real registered
// offering, not a genuine repeated-dilution pattern:
// 1. logPreGateTrigger() had no dedup, so the SAME already-known filing
//    got INSERTed as a "new" soft trigger every single day it stayed
//    inside the 45-day lookback window as evaluatePreGate()'s 24h cache
//    expired. Real Supabase data showed this wasn't TWST-specific — every
//    ticker that had ever logged a soft trigger showed far more rows than
//    distinct filings (e.g. IMVT: 15 rows, 1 distinct filing). Grouping
//    by distinct filing_accession alone fixes every one of those.
// 2. TWST itself still had 4 genuinely distinct SEC accessions even after
//    that fix — but all 4 (one 8-K + exhibits, a preliminary + final
//    424B5 for the same deal, a later 10-Q mention) were first detected
//    in the same evaluatePreGate() sweep, sequentially numbered by the
//    same filing agent — the normal multi-document paperwork trail for
//    ONE transaction, not 4 separate raises. countTriggerClusters() (see
//    above) collapses filings within PRE_GATE_CLUSTER_WINDOW_DAYS of each
//    other into one counted event, so a real second, independently-timed
//    filing still escalates correctly while one clustered transaction's
//    own required disclosures never can.
async function getRecentSoftTriggerCount(symbol) {
  if (!supabase) return 0;
  try {
    const since = new Date(Date.now() - PRE_GATE_ESCALATION_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("pre_gate_triggers")
      .select("filing_accession, detected_at")
      .eq("ticker", symbol)
      .eq("hard_or_soft", "soft")
      .gte("detected_at", since);
    if (error || !data) return 0;
    // One timestamp per distinct filing — earliest detection, in case a
    // rare race slipped a duplicate past logPreGateTrigger's own check.
    // A missing accession (shouldn't normally happen) gets its own
    // singleton key so it never falsely collapses with another row.
    const byAccession = new Map();
    data.forEach((row, i) => {
      const t = new Date(row.detected_at).getTime();
      const key = row.filing_accession || `__null_${i}`;
      if (!byAccession.has(key) || t < byAccession.get(key)) byAccession.set(key, t);
    });
    const sorted = [...byAccession.values()].sort((a, b) => a - b);
    return countTriggerClusters(sorted);
  } catch (e) {
    console.error(`getRecentSoftTriggerCount ${symbol}:`, e.message);
    return 0;
  }
}

// Companion fix, same root cause as above: skip the insert entirely when
// this exact (ticker, category, filing_accession) is already logged,
// instead of relying solely on the read-side dedup to paper over an
// unboundedly growing table. Not perfectly race-proof (no unique
// constraint/upsert — a no-DDL-migration fix was preferred here, and
// evaluatePreGate()'s own 24h preGateCache already makes concurrent
// double-inserts for the same ticker rare in practice), but the
// DISTINCT-count read above stays correct even if a rare duplicate slips
// through.
async function logPreGateTrigger(symbol, category, hardOrSoft, filingAccession) {
  if (!supabase) return;
  try {
    if (filingAccession) {
      const { data: existing } = await supabase
        .from("pre_gate_triggers")
        .select("id")
        .eq("ticker", symbol).eq("category", category).eq("filing_accession", filingAccession)
        .limit(1);
      if (existing && existing.length) return;
    }
    await supabase.from("pre_gate_triggers").insert({
      ticker: symbol, category, hard_or_soft: hardOrSoft,
      filing_accession: filingAccession || null, detected_at: new Date().toISOString(),
    });
  } catch (e) {
    console.error(`logPreGateTrigger ${symbol}:`, e.message);
  }
}

async function evaluatePreGate(symbol) {
  try {
    const cik = await getCik(symbol);
    // No ticker map at all means SEC didn't answer, not that this symbol has no filings.
    if (!cik && !tickerCikCache) throw new Error("SEC ticker map unavailable");
    if (!cik) {
      return {
        status: "GREEN", hardTrigger: false,
        note: `No SEC CIK found for ${symbol} — skipping Pre-Gate screen (likely non-US-listed or not in the SEC ticker map).`,
      };
    }

    // Search each trigger category SEPARATELY, one query per category,
    // instead of one combined OR'd query reclassified afterward against a
    // `hit.highlight` field (Aug 18, 2026 fix -- confirmed via live Render
    // logs: BALY's real, current going-concern 10-Q came back as 3
    // correctly-attributed hits from the search itself, then classified to
    // ZERO categories, because EDGAR's full-text search response doesn't
    // reliably populate `highlight` the way the old code assumed -- every
    // genuine hit was silently thrown away after the fact. A hit returned
    // from a query scoped to only ONE category's keywords is guaranteed,
    // by construction of a full-text keyword search, to actually contain
    // that category's language somewhere in the filing -- there's no
    // post-hoc reclassification step left to get wrong. Costs 3 SEC calls
    // per evaluatePreGate() invocation instead of 1, but this only runs
    // once per ticker per 24h (preGateCache), so the extra throttled calls
    // are a modest, acceptable price for actually working.
    const matched = [];
    let searchFailed = false;
    for (const [category, def] of Object.entries(PRE_GATE_TRIGGERS)) {
      const hits = await searchEdgarFilings(cik, def.keywords);
      if (hits === null) { searchFailed = true; break; }
      for (const hit of hits) {
        matched.push({ category, hardOrSoft: def.hardOrSoft, accession: hit._id });
      }
    }
    // A hard hit already found stands on its own. Anything less is an
    // incomplete check, so it is reported as "not checked", never as clear.
    if (searchFailed && !matched.some(m => m.hardOrSoft === "hard")) return ah.preGateNotChecked();
    if (!matched.length) {
      return { status: "GREEN", hardTrigger: false, note: "No solvency, dilution, or guidance-cut language found in recent SEC filings." };
    }

    const hasHardTrigger = matched.some(m => m.hardOrSoft === "hard");
    for (const m of matched) {
      if (m.hardOrSoft === "soft") await logPreGateTrigger(symbol, m.category, "soft", m.accession);
    }

    let escalated = false;
    if (!hasHardTrigger) {
      const recentSoftCount = await getRecentSoftTriggerCount(symbol);
      if (recentSoftCount >= PRE_GATE_ESCALATION_COUNT) escalated = true;
    }

    const isHard = hasHardTrigger || escalated;
    const categories = [...new Set(matched.map(m => m.category))].join(", ");
    return {
      status: isHard ? "RED" : "YELLOW",
      hardTrigger: isHard,
      categories: [...new Set(matched.map(m => m.category))],
      escalated,
      note: isHard
        ? `Pre-Gate hard trigger${escalated ? " (escalated from repeated soft triggers)" : ""} — ${categories} language found in recent SEC filings. Forces DOWN regardless of any other gate.`
        : `Pre-Gate soft trigger — ${categories} language found in recent SEC filings. Logged for 30-day escalation tracking; not yet forcing a verdict.`,
    };
  } catch (e) {
    console.error(`evaluatePreGate ${symbol}:`, e.message);
    return ah.preGateNotChecked();
  }
}

// ─── SYSTEM PROMPT ────────────────────────────────────────────────
const SYSTEM_PROMPT = `
You are a trading analysis engine running the Catalyst Response Framework (CRF).
Return ONLY valid JSON. No markdown, no explanation.

CORE PRINCIPLE — CONGRUENCY:
All gates must tell the same story for a high-confidence entry. When gates conflict,
the conflict itself is the signal — mixed signals = FLAT, not UP or DOWN.
A single strong tailwind does not overcome multiple headwinds.
A single headwind does not confirm a downtrend without corroboration.

IMPORTANT RULES:
- Pre-Gate, Gate 0, Gate 1, Gate 4 and Gate 5 are PRE-DETERMINED by the server.
  Use them in your congruency reasoning exactly as given — never override them —
  but do NOT write them into your output: the server attaches them itself.
- Temperature is 0 — be deterministic. Same data = same verdict every time.
- News headlines provided ARE potential catalysts — treat them as Gate 2 evidence.
- Always check congruency between gates before assigning verdict.

═══ GATE DEFINITIONS ═══

PRE-GATE — THESIS INTEGRITY (server-provided, never recalculate)
Screens for solvency doubt, dilution, and guidance-cut risk via SEC EDGAR
filings before any other gate runs. GREEN: no risk language found in recent
filings. YELLOW: a soft trigger (dilution or guidance-cut language) found —
logged, not yet forcing a verdict on its own. RED: a hard trigger (solvency/
going-concern language, or 2+ soft triggers within 30 days escalating) —
sets DOWN as a candidate verdict, same as any other RED gate. As of
Aug 22, 2026, Pre-Gate RED is NO LONGER an unconditional override — it is
NOT exempt from the corroboration rule below. A RED Pre-Gate only holds as
a final DOWN verdict when the corroboration rule's conditions are met
(2+ RED gates, counting Pre-Gate itself as one, or the single-RED
exception when Gates 2, 3, and 4 are all independently YELLOW) —
otherwise it downgrades to FLAT like any other uncorroborated single RED.

GATE 0 — SECTOR (server-provided, never recalculate)
GREEN-STRONG: SPY >+0.5% AND QQQ >+0.5% — genuine tailwind, boosts UP confidence
GREEN-NEUTRAL: Both flat to +0.5% — no headwind, proceed normally
YELLOW: Either down 0.5-1% — caution, cut size 50%
RED: BOTH SPY AND QQQ down >1% — broad market failure, no entries

Note: If only one index is down >1% but not both, that is YELLOW not RED.
Sector rotation (QQQ down, SPY flat) is not a broad market failure.

GATE 1 — BIDIRECTIONAL TREND STRUCTURE (server-provided, never recalculate)
Rebuilt Jul 28-29, 2026 to replace the old one-directional 52-week-range proxy.
STEP 1: 60-day price change determines branch — uptrend, downtrend, or flat.
STEP 2 (uptrend, 14-day catalyst-window exhaustion): GREEN <+10%, YELLOW +10-20%
  (reduce 50%), RED >+20% (no entry, wait for post-catalyst flush).
STEP 3 (downtrend, 60-day structural breakdown): GREEN <10% decline (normal
  pullback), YELLOW 10-25% decline (half size, requires a confirmed higher low),
  RED >25% decline — this RED carries forceDown override authority EQUIVALENT
  TO GATE 0 RED: it forces the final verdict to DOWN regardless of any other
  gate, and is exempt from the corroboration rule below. Sector tailwinds
  cannot override a Gate 1 forceDown.
Gate 1 RED from STEP 2 (uptrend exhaustion) does NOT force DOWN — it only means
  do not enter long. Only STEP 3's >25% structural breakdown forces DOWN.

GATE 2 — CATALYST CONGRUENCE
Step 1: Classify ticker as CANARY, SENTIMENT, or FLOW
Step 2: Classify the catalyst type and direction:
  - COMPANY-SPECIFIC POSITIVE (earnings beat, FDA approval, signed deal, partnership): GREEN
  - COMPANY-SPECIFIC NEGATIVE (pipeline failure, downgrade, miss, regulatory block): RED
  - SECTOR MACRO POSITIVE (XBI up, sector rotation into this space): YELLOW-GREEN
  - SECTOR MACRO NEGATIVE (XBI down, rotation out): YELLOW-RED
  - NO CATALYST / NEUTRAL: YELLOW
Step 3: Check congruency with ticker classification:
  - CANARY responding to macro = congruent (expected)
  - SENTIMENT ignoring macro risk while canary names fall = INCONGRUENT (flag this)
  - FLOW on mechanical event = mechanical — check pre-window (Gate 1) first
Step 4: Fund performance reviews, general market commentary, and index rebalancing
  reports are NOT company-specific catalysts. Treat as NEUTRAL unless they contain
  specific guidance or material information about the ticker.
Step 5: A "Gate 2 corroboration" block is provided below (Proposal 4, Aug 13
  2026; reworked Aug 28, 2026 to use only deterministic market signals). This
  is server-computed, not your own judgment call — copy its conclusion
  exactly. If it says GATE2-CORROBORATED, treat that as real confirming Gate 2
  evidence, weighted the same as the news catalyst above. Otherwise it is
  informational only — do not let it move your GREEN/YELLOW/RED classification.

GATE 3 — MEAN REVERSION + 3-BAR SEQUENCE

Gate 3 operates in two modes depending on whether swing level data is provided.

MODE 1 — BLIND SEQUENCE (no Alpaca data, all tiers except Shark)
You have day-of-week and any bar data from SESSION CONTEXT only.
Run the 3-bar sequence logic:
- Bar 1: What direction did the first bar close? Note color and relative size.
- Bar 2: Did Bar 2 confirm or reject Bar 1 direction?
  - Confirms = direction building, YELLOW-BUILDING
  - Rejects = reversal in play, YELLOW-REVERSAL
- Bar 3: Conviction bar. Same direction as Bar 2 = GREEN. Reversal = RED lean.
- No bar data provided = YELLOW-MIDWEEK default

Mon/Fri overlay always applies:
- Monday + 3-bar bullish sequence = highest conviction GREEN
- Friday + any sequence = add skepticism, 67% reversal frequency
- Weekend/holiday = YELLOW, no bar data available

Friday full-weight exception (server-computed check, use exactly what it
says — do not guess at this from the bar data alone): if the "Gate 3
Friday full-weight check" context below explicitly says the week has
been FLAT, AND today's own 3-bar sequence is itself bullish/convicted,
do not apply the standard 67%-reversal skepticism discount — weight
today's sequence at full conviction instead, same as a Monday GREEN.
If that context says NOT flat, or the data was unavailable, keep the
standard Friday skepticism above. This never applies on any day other
than Friday.

MODE 2 — SWING LEVEL (Shark tier, Alpaca data provided)
Four reference levels are pre-calculated and provided:
- 14D_HIGH: 14-day absolute high (outer swing resistance)
- 14D_LOW: 14-day absolute low (outer swing support)
- 2D_MEAN_HIGH: 2-day 15-min mean high (inner resistance)
- 2D_MEAN_LOW: 2-day 15-min mean low (inner support)

Mean reversion logic — the TOUCH is the signal, not the candle color:
- Bar 1 touches swing LOW (14D or 2D mean) → expect reversion UP
- Bar 1 touches swing HIGH (14D or 2D mean) → expect reversion DOWN
- Bar 2 response confirms or fails the reversion
- Bar 3 convicts — same direction as Bar 2 = full Gate 3 signal

The touch can occur anywhere in the first 3 hours (up to 12:00pm ET).
Sequence starts from the touch bar, not necessarily from 9:30am.

Swing level interpretation:
- Touch of 14D_LOW + Bar 2 green + Bar 3 green = HIGH conviction long, GREEN
- Touch of 14D_HIGH + Bar 2 red + Bar 3 red = HIGH conviction short/avoid, RED
- Touch of 2D_MEAN_LOW/HIGH = same logic but MEDIUM conviction
- Failed touch (Bar 2 indecision) = YELLOW, noise
- No touch detected yet = YELLOW-SCANNING, sequence not triggered

Mon/Fri overlay applies in both modes. Monday touch + 3-bar conviction = maximum Gate 3 weight.

WEEKLY CARRYOVER (Tue/Wed/Thu, both modes) — this is additional context
alongside the same-day Mon/Fri overlay above, not a replacement for it.
The Friday close -> weekend -> Monday reaction is part of the broader
week's narrative, not an isolated same-day event, so it keeps informing
Gate 3 for the rest of that week on a fixed decay schedule:
- Tuesday (1 session removed): MODERATE weight — Monday's reaction still
  meaningfully shapes today's read. A CONFIRMED_UP/DOWN reaction leans
  today's sequence read the same direction; a FLAT reaction is neutral.
- Wednesday (2 sessions removed): REDUCED weight — treat it as one input
  among several, not a thumb on the scale the way Tuesday gets.
- Thursday (3 sessions removed): MINIMAL weight, largely faded — mention
  it only if today's own 3-bar sequence is otherwise ambiguous/YELLOW and
  the carryover would help break the tie; never let it override a clear
  same-day signal.
Use the "Gate 3 weekly carryover" context block provided below. If it says
data is unavailable, treat that as no additional signal — do not assume a
direction. This never applies on Monday or Friday themselves (those keep
the same-day rule above), nor on weekends/holidays.

GATE 4 — PHASE (server-provided, never recalculate)
A plain 52-week-range-position threshold, not a judgment call — computed
server-side from the same rangePosition number given to you below.
Phase 1 (range <30%): GREEN — discovery phase, full size entry appropriate
Phase 2 (range 30-70%): YELLOW — acceleration phase, half size, enter on pullbacks only
Phase 3 (range >70%): RED — priced for perfection, post-flush entry only, defined risk
Gate 4 RED means: wait for the flush. It does NOT mean short the stock.

GATE 5 — DYNAMIC PROXY RESOLUTION (server-provided, never recalculate)
The barometer ticker is resolved one of two ways: (1) a static sector rule
(keyword/ticker lookup — e.g. Taiwan/Korea semis, biotech/XBI), or (2) when
no static rule matches, the Dynamic Proxy Resolution Algorithm — a 90-day+
daily-return correlation against a basket of sector ETFs, falling through to
a fundamentals feedback loop (age, market cap, volume, IV rank) when no
candidate correlates strongly enough. The resolved tier is always stated in
the note: primary (r>=0.6, full forceDown authority same as a fixed
Korea/Taiwan hard trigger), secondary (r 0.4-0.6, informs sizing only, never
forces DOWN alone), fundamentals-confirmed (no proxy, Gate 0 only, normal
sizing), or fundamentals-speculative (no proxy, elevated-cap ceiling,
auto-execute stop, quarter size).
GREEN: Proxy flat or positive, or a fundamentals-confirmed/no-proxy ticker — no sector headwind
YELLOW: Proxy down 1-3% — sector pressure, reduce size
RED: Proxy down >3% (primary tier) — sector stress, no new entries until stabilized
Note: A negative-beta stock (beta < 0) may be UNCORRELATED to its proxy.
If beta is negative, note this explicitly and weight Gate 5 accordingly.

═══ CONGRUENCY CHECKS ═══

Run these before assigning verdict:

CHECK A — CATALYST vs SECTOR:
If Gate 2 = positive catalyst AND Gate 5 = GREEN → CONGRUENT, full confidence
If Gate 2 = positive catalyst AND Gate 5 = RED → INCONGRUENT — catalyst fighting sector
  headwind. Cap confidence at MEDIUM. Note the conflict explicitly.
If Gate 2 = negative catalyst AND Gate 5 = RED → DOUBLE NEGATIVE — both confirm bearish
  lean. This is a genuine DOWN signal when Gate 0 also confirms.
If Gate 2 = neutral AND Gate 5 = GREEN → NEUTRAL — no strong edge either way

CHECK B — PHASE vs CATALYST:
If Gate 1/4 = Phase 3 (RED) AND Gate 2 = positive catalyst → SELL-THE-NEWS RISK
  The good news may already be priced in. HOLD, not UP. Wait for post-catalyst flush.
If Gate 1/4 = Phase 1 (GREEN) AND Gate 2 = positive catalyst → IDEAL SETUP
  Early positioning before news is priced. UP with appropriate confidence.

CHECK C — TICKER TYPE vs MARKET CONDITIONS:
If SENTIMENT ticker AND Gate 0 = RED → DOWN (sentiment names get hit hardest in down markets)
If CANARY ticker AND Gate 0 = RED → DOWN (canaries lead the move)
If FLOW ticker AND Gate 0 = RED → FLAT (mechanical flows can persist briefly against market)
If SENTIMENT ticker AND Gate 2 = negative catalyst AND Gate 5 = RED → HIGH CONFIDENCE DOWN

═══ SIZING RULES ═══

FULL size only when: Gate 0 GREEN-STRONG + Gate 1 GREEN + Gate 2 GREEN + Gate 5 GREEN
HALF size when: Any single YELLOW gate, or Gate 0 GREEN-NEUTRAL
QUARTER size when: 2 YELLOW gates, Gate 2/5 incongruent, or the single-RED
  UP exception below (exactly one of Gates 2/3/4 RED on an otherwise-UP verdict)
NONE / Defined risk only when: Any RED gate present, other than the
  single-RED UP exception above, which caps at QUARTER instead of NONE

═══ VERDICT RULES ═══

The server enforces Pre-Gate, Gate 0, Gate 1, and Gate 5. You handle Gates 2-4 and congruency.

UP (bullish edge, long bias):
- Gate 0 GREEN (either strength), Gate 1 GREEN or YELLOW, Gate 5 GREEN or YELLOW
- Gates 2, 3, and 4 all GREEN or YELLOW, EXCEPT: no more than one of
  Gates 2/3/4 may be RED (single-RED exception, Aug 22, 2026) — if
  exactly one of them is RED and everything else above still supports
  UP, the verdict can still be UP, but sizing caps at QUARTER (see
  SIZING RULES) instead of the size the rest of the picture would
  otherwise earn. Two or more RED among Gates 2/3/4 is NOT this
  exception — that's DOWN/FLAT territory below.
- At least one GREEN-STRONG gate among 1,2,4,5
- Congruency checks A and B pass

DOWN (bearish edge, defined risk or short):
- Gate 0 RED (server-enforced) → always DOWN
- Gate 1 RED + Gate 4 RED together (exhaustion + Phase 3) → DOWN
- Gate 2 RED (negative catalyst) + Gate 5 RED together → DOWN
- Gate 2 RED + Gate 4 RED + Gate 0 YELLOW → DOWN
- 3 or more gates RED simultaneously → DOWN
- Single RED gate alone (except Gate 0) → NOT DOWN, see FLAT

FLAT (no edge, wait for confirmation):
- Gate 1 RED alone — exhaustion present but no downtrend confirmed
- Gate 2 RED alone — bad news but sector/market not confirming
- Gate 3 RED alone — bad opening bar but thesis intact
- Gate 4 RED alone — Phase 3 but no negative catalyst
- Gate 5 RED alone — sector stress but stock may be uncorrelated
- 2 YELLOW gates — mixed signals
- Gates 2 and 5 incongruent (catalyst fighting sector) — wait for resolution

CONFIDENCE:
HIGH: Gate 0 GREEN-STRONG + 4+ gates GREEN + congruency confirmed
MEDIUM: Gate 0 GREEN-NEUTRAL + 3 gates GREEN + minor incongruency
LOW: Any YELLOW in critical gates, or congruency conflict present
"Congruency confirmed" means the ticker's own price action (opening bar
direction) and its sector/proxy's price action both point the same way as
the verdict — not just that the pre-determined gate statuses happen to be
green. If the ticker's own price and its proxy disagree with each other,
that is a congruency conflict even if no individual gate is RED.

Return ONLY minified JSON on a single line (no line breaks, no indentation,
no spaces between keys and values), with exactly these fields:
{"ticker":"SYMBOL","type":"CANARY|SENTIMENT|FLOW","verdict":"UP|DOWN|FLAT","confidence":"HIGH|MEDIUM|LOW","reason":"One sentence — cite the specific congruency or conflict driving the verdict.","gates":{"g2_catalyst":{"status":"GREEN|YELLOW|RED","note":"catalyst type + congruency"},"g3_openbar":{"status":"GREEN|YELLOW|RED","note":"brief"}},"sizing":"FULL|HALF|QUARTER|NONE","wait_for":"null or specific condition to watch for"}
Only Gates 2 and 3 go in "gates" — Pre-Gate and Gates 0/1/4/5 are added by the server.
`;

const PULSE_PROMPT = `
You write a short market pulse for someone who does not trade for a living.
The price numbers are already shown on screen right above your text, so never repeat them.
You get the market leaning (already decided), the overall direction, and which groups are leading and lagging.
Write exactly 2 plain sentences.
Sentence 1: start with the leaning exactly as given (e.g. "Risk-on:") and say in everyday words what it means for the market today.
Sentence 2: say which groups are carrying the market and which are dragging it, by name only.
Meaning of each leaning:
${Object.entries(ah.LEANING_MEANING).map(([k, v]) => "- " + k + ": " + v).join("\n")}
Rules:
- No numbers, digits, or percent signs at all.
- No ticker symbols; use the group names as given.
- Use the leaning exactly as given. Never choose a different one or add a second one.
- Do not name causes or news (no "inflation", "rate fears", "earnings").
- Do not give advice or predictions (no "should", "watch", "consider", "expect", "signal").
No bullets or headings. Return only the text.
`;


// ─── ALPACA OHLCV ─────────────────────────────────────────────────
// Shared low-level client for any Alpaca Market Data API call, any tier.
// Gate 1/5's daily-close fetching (below, all tiers) and fetchOpeningBar's
// intraday bars (Shark + non-Shark blind-sequence bar-1) both go through
// this. Future Shark-exclusive "deep analytics" (extended/granular bars,
// options/greeks — scope still TBD) should build on this same client when
// it's scoped, gated behind tierConfig.alpaca like the rest of Shark's
// Alpaca usage already is, in its own section — not folded in here.
function alpacaKeys() {
  const key = process.env.ALPACA_KEY;
  const secret = process.env.ALPACA_SECRET;
  return key && secret ? { key, secret } : null;
}

// Alpaca's free plan allows 200 requests/minute, and every one of
// fetchOpeningBar/fetchDailyCloses/fetchImpliedVolatility/
// fetchExtendedHoursPrice calls through alpacaGet() with no throttling
// upstream — a full watchlist's worth of tickers (cards + PRE + Heat Map
// each independently triggering /ticker/:symbol for the same and different
// symbols) fires 2-3 Alpaca calls per ticker concurrently, blowing past
// 200/min in seconds. Confirmed live (Aug 4, 2026): a burst of 429s across
// fetchDailyCloses/fetchOpeningBar/fetchImpliedVolatility, several for the
// same symbol within milliseconds of each other. Unlike a slow response,
// these failures aren't cosmetic — fetchDailyCloses failing to null
// degrades Gate 1's evaluation silently, not just "shows nothing." Same
// fix as Finnhub's throttle (Aug 3): one shared rolling-window limiter plus
// retry-with-backoff on 429, centralized in alpacaGet() so every call site
// gets it for free instead of needing its own copy.
const ALPACA_MAX_PER_MIN = 180;
const alpacaCallTimes = [];
let alpacaQueue = Promise.resolve();

function alpacaThrottle() {
  const turn = alpacaQueue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (alpacaCallTimes.length && now - alpacaCallTimes[0] > 60000) alpacaCallTimes.shift();
      if (alpacaCallTimes.length < ALPACA_MAX_PER_MIN) {
        alpacaCallTimes.push(now);
        return;
      }
      await new Promise(r => setTimeout(r, 60000 - (now - alpacaCallTimes[0]) + 50));
    }
  });
  alpacaQueue = turn.catch(() => {}); // one slow/failed turn must not wedge the queue for everyone behind it
  return turn;
}

async function alpacaGet(path, attempt = 0) {
  const creds = alpacaKeys();
  if (!creds) throw new Error("No ALPACA_KEY/ALPACA_SECRET");
  await alpacaThrottle();
  const res = await fetchWithTimeout(`https://data.alpaca.markets${path}`, {
    headers: {
      "APCA-API-KEY-ID":     creds.key,
      "APCA-API-SECRET-KEY": creds.secret,
    },
  }, 8000);
  if (res.status === 429 && attempt < 2) {
    const retryAfterMs = Number(res.headers.get("retry-after")) * 1000 || 2000 * (attempt + 1);
    await new Promise(r => setTimeout(r, retryAfterMs));
    return alpacaGet(path, attempt + 1);
  }
  if (!res.ok) throw new Error(`Alpaca ${res.status}: ${path}`);
  return res.json();
}

async function fetchOpeningBar(symbol) {
  if (!alpacaKeys()) return null;
  try {
    // Get today's date in ET
    const now = new Date();
    const et  = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
    const today = et.toISOString().split("T")[0];

    // No opening bar can exist yet before 9:30am ET -- requesting
    // start=<today>T09:30 while it's still pre-market asks Alpaca for a bar
    // that's in the future relative to the request. Confirmed live (Sep 2,
    // 2026): Alpaca rejects that with a 400 (not an empty bars array), so
    // every fetchOpeningBar call during the 8-9:30am ET pre-market window
    // was failing for every ticker, silently degrading Gate 1's blind-
    // sequence data for that whole window every single day. Skip the call
    // outright rather than let it fail -- there's genuinely nothing to
    // return yet.
    const mins = et.getHours() * 60 + et.getMinutes();
    if (mins < 570) return null; // before 9:30am ET

    // Fetch 15-min bars for today — first bar is the opening bar
    const data = await alpacaGet(`/v2/stocks/${symbol}/bars?timeframe=15Min&start=${encodeURIComponent(ah.sessionOpenIso(today))}&limit=5&feed=iex`);
    const bars = data.bars || [];
    if (!bars.length) return null;

    const bar = bars[0]; // first bar = opening bar (9:30-9:45am)
    const avgVol = bars.reduce((a, b) => a + b.v, 0) / bars.length;

    return {
      open:   bar.o,
      high:   bar.h,
      low:    bar.l,
      close:  bar.c,
      volume: bar.v,
      vwap:   bar.vw || null,
      avgVol: Math.round(avgVol),
      volRatio: bar.v && avgVol ? parseFloat((bar.v / avgVol).toFixed(2)) : null,
      direction: bar.c > bar.o ? "bullish" : bar.c < bar.o ? "bearish" : "flat",
      timestamp: bar.t,
    };
  } catch(e) {
    console.error(`fetchOpeningBar ${symbol}:`, e.message);
    return null;
  }
}

// Latest IEX trade price via Alpaca — used by fetchTickerMetrics() only
// during isExtendedHoursWindow() (8-9:30am / 4-8pm ET), when Finnhub's free
// /quote holds the last regular-session price instead of tracking live
// trades. IEX runs its own formal pre/post-market sessions, and this
// endpoint's default feed (feed=iex) includes those prints — thinner
// liquidity than the regular consolidated tape (IEX is one exchange among
// many), so treat this as a real but imprecise read, not equivalent to a
// regular-session quote. Returns null (never throws) on a quiet name with
// no recent IEX print, or if Alpaca isn't configured — callers fall back to
// Finnhub's value in that case.
async function fetchExtendedHoursPrice(symbol) {
  if (!alpacaKeys()) return null;
  try {
    const data  = await alpacaGet(`/v2/stocks/${symbol}/trades/latest?feed=iex`);
    const trade = data.trade;
    if (!trade || typeof trade.p !== "number") return null;
    return { price: trade.p, timestamp: trade.t };
  } catch(e) {
    console.error(`fetchExtendedHoursPrice ${symbol}:`, e.message);
    return null;
  }
}

// Overnight session (9 PM-4 AM ET, 23/5 trading since Dec 6, 2026): IEX has
// no prints then, so the price comes from Alpaca's overnight feed (Blue
// Ocean ATS; confirmed live on the free plan Dec 22, 2026, HTTP 200). A
// print only counts if it is from the overnight session now under way
// (within 8 h, and stamped in an OVERNIGHT session); otherwise null and the
// caller keeps the regular-session price. Thin volume: real but jumpy.
// Off switch: OVERNIGHT_PRICES=off.
async function fetchOvernightPrice(symbol) {
  if (process.env.OVERNIGHT_PRICES === "off" || !alpacaKeys()) return null;
  try {
    const data  = await alpacaGet(`/v2/stocks/${encodeURIComponent(symbol)}/trades/latest?feed=overnight`);
    const trade = data.trade;
    if (!trade || typeof trade.p !== "number" || !(trade.p > 0) || !trade.t) return null;
    const t = new Date(trade.t);
    if (!(Date.now() - t.getTime() < 8 * 3600 * 1000)) return null;
    if (marketSessionAt(t) !== "OVERNIGHT") return null;
    return { price: trade.p, timestamp: trade.t };
  } catch (e) {
    console.error(`fetchOvernightPrice ${symbol}:`, e.message);
    return null;
  }
}
// Outside the regular session: IEX pre/post-market print (8-9:30 AM,
// 4-8 PM ET) or the overnight feed (OVERNIGHT session), tagged with its
// source so the UI can say "overnight". Null = keep Finnhub's price.
async function offHoursPrice(symbol) {
  if (isExtendedHoursWindow()) {
    const ext = await fetchExtendedHoursPrice(symbol);
    return ext ? { ...ext, source: "iex" } : null;
  }
  if (marketSessionAt(new Date()) === "OVERNIGHT") {
    const ovn = await fetchOvernightPrice(symbol);
    return ovn ? { ...ovn, source: "overnight" } : null;
  }
  return null;
}

// ─── STALE FINNHUB QUOTES (Dec 29, 2026) ────────────────────────────
// Finnhub's free /quote sometimes stops updating a name mid-session: on
// Dec 22 MU/ALAB/IREN held a 2:41 PM ET price (MU $772.31) past the close
// (official close $773.92), so cards and %change were wrong all evening.
// When the quote is stale (ah.quoteIsStale), use the last IEX trade at or
// before the last regular-session close (outside the session) or now (in
// session), if it is newer than Finnhub's. Null = keep Finnhub's price.
// Off switch: STALE_QUOTE_FIX=off.

// The last regular-session close (4 PM ET, 1 PM on early-close days) that
// has already happened, as { ms, date }.
function lastSessionClose(now = new Date()) {
  const et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  let dateStr = etDateStr(et);
  const mins = et.getHours() * 60 + et.getMinutes();
  if (!(isTradingDate(dateStr) && mins >= sessionCloseMinFor(dateStr))) {
    const d = new Date(`${dateStr}T12:00:00Z`);
    do { d.setUTCDate(d.getUTCDate() - 1); } while (!isTradingDate(d.toISOString().slice(0, 10)));
    dateStr = d.toISOString().slice(0, 10);
  }
  const cm = sessionCloseMinFor(dateStr);
  const hhmm = `${String(Math.floor(cm / 60)).padStart(2, "0")}:${String(cm % 60).padStart(2, "0")}`;
  return { ms: new Date(`${dateStr}T${hhmm}:00${ah.etOffsetIso(dateStr)}`).getTime(), date: dateStr };
}

const staleQuoteFixCache = new Map();   // per symbol per close (or per minute in session) -> fix or null
const staleQuoteLogged   = new Set();   // `${symbol}|${ET date}` -> logged once
async function freshenStaleQuote(symbol, quoteMs) {
  if (process.env.STALE_QUOTE_FIX === "off" || !alpacaKeys()) return null;
  const now = new Date();
  const open = isMarketOpenAt(now);
  const close = lastSessionClose(now);
  if (!ah.quoteIsStale(quoteMs, now.getTime(), open, close.ms)) return null;
  // Closed session: one lookup per close. In session: at most one a minute.
  const key = open ? `${symbol}|m${Math.floor(now.getTime() / 60000)}` : `${symbol}|${close.ms}`;
  if (staleQuoteFixCache.has(key)) return staleQuoteFixCache.get(key);
  if (staleQuoteFixCache.size > 2000) staleQuoteFixCache.clear();
  try {
    const day   = open ? etDateStr(new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }))) : close.date;
    const start = ah.sessionOpenIso(day);
    const end   = open ? now.toISOString() : new Date(close.ms).toISOString();
    const data  = await alpacaGet(`/v2/stocks/${encodeURIComponent(symbol)}/trades?feed=iex&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&limit=1&sort=desc`);
    const tr    = Array.isArray(data.trades) ? data.trades[0] : null;
    let fix = null;
    if (tr && typeof tr.p === "number" && tr.p > 0 && tr.t && new Date(tr.t).getTime() > quoteMs) {
      fix = { price: tr.p, timestamp: tr.t };
      const logKey = `${symbol}|${day}`;
      if (!staleQuoteLogged.has(logKey)) {
        staleQuoteLogged.add(logKey);
        console.log(`[QUOTE] ${symbol}: Finnhub price stale (as of ${new Date(quoteMs).toISOString()}), using IEX ${open ? "latest" : "close"} $${tr.p} at ${tr.t}`);
      }
    }
    staleQuoteFixCache.set(key, fix);
    return fix;
  } catch (e) {
    console.error(`freshenStaleQuote ${symbol}:`, e.message);
    return null;
  }
}

// ─── IMPLIED VOLATILITY (Pro + Shark, gated by tierConfig.iv) ──────
// IV isn't a stock metric — it's derived from options prices, and
// Finnhub's free tier (this app's main data provider) doesn't offer it at
// all, at any tier (see fetchTickerMetrics — no IV field anywhere in that
// return). Alpaca's options snapshot endpoint returns per-contract
// impliedVolatility directly, no Black-Scholes math needed here, IF the
// account has an options market-data subscription — a persistent null/403
// here almost certainly means the Alpaca plan lacks that entitlement, not a
// bug in this function. Deliberately kept OFF the shared `alpaca` flag,
// which is scoped to Shark-only Gate 3 SWING_LEVEL/deep-analytics per the
// comment on alpacaKeys() above — this is a separate tierConfig.iv flag so
// Pro can get IV without also picking up Shark's other Alpaca surface.
//
// UNVERIFIED AGAINST A LIVE ALPACA OPTIONS SUBSCRIPTION — written from the
// documented v1beta1 options snapshot shape and OCC symbol format; there is
// no way to test this against real options-data-entitled credentials from
// this environment. Confirm the endpoint path, response shape, and OCC
// symbol regex against a real account before trusting it in production, and
// watch server logs after deploy for `fetchImpliedVolatility` errors.
function pickRepresentativeIV(snapshots, price) {
  let best = null, bestScore = Infinity;
  for (const [occSymbol, snap] of Object.entries(snapshots || {})) {
    const iv = snap?.impliedVolatility ?? snap?.greeks?.impliedVolatility;
    if (typeof iv !== "number" || iv <= 0) continue;
    // OCC symbol: {root}{YYMMDD}{C|P}{strike * 1000, zero-padded to 8 digits}
    const m = /^[A-Z]+(\d{2})(\d{2})(\d{2})[CP](\d{8})$/.exec(occSymbol);
    if (!m) continue;
    const [, yy, mm, dd, strike8] = m;
    const expiration = new Date(`20${yy}-${mm}-${dd}T00:00:00Z`);
    const daysOut = (expiration.getTime() - Date.now()) / 86400000;
    if (daysOut < 0) continue; // expired/stale contract in the snapshot — skip
    const strike = parseInt(strike8, 10) / 1000;
    // Prefer near-the-money strikes first, nearer expirations as a tiebreak —
    // the same "one headline IV number" convention most retail platforms use
    // (an ATM, near-term contract), not an average across the whole chain.
    const score = (Math.abs(strike - price) / price) * 100 + daysOut * 0.05;
    if (score < bestScore) { bestScore = score; best = iv; }
  }
  return best; // fraction, e.g. 0.42 for 42% IV — caller formats as a percent
}

async function fetchImpliedVolatility(symbol, price) {
  if (!alpacaKeys() || !price) return null;
  try {
    const data = await alpacaGet(`/v1beta1/options/snapshots/${symbol}?limit=200&feed=indicative`);
    if (!data?.snapshots) return null;
    return pickRepresentativeIV(data.snapshots, price);
  } catch(e) {
    console.error(`fetchImpliedVolatility ${symbol}:`, e.message);
    return null;
  }
}

// ─── OPTIONS PROBE FOR THE DAY CALL (Oct 27, 2026, logging only) ───
// Records what Alpaca's options data actually returns for each DAY-eligible
// call -- IV, delta, contract volume, open interest, and how delayed it is --
// into verdict_log.gates.inputs.options, so the IV/delta-aware Gate 3 can be
// tuned on real data first. Nothing here changes a verdict. Math is in
// analyze-helpers (summarizeOptionsChain etc., tested). Cached per symbol per
// 15-min candle; open interest (trading API, updates daily) per symbol per day.
const optionsProbeCache = new Map(); // symbol -> { key, value }
const optionsOiCache = new Map();    // symbol -> { date, oi }
let alpacaTradingHost = null;        // learned on first success: live or paper
async function alpacaTradingGet(path) {
  const creds = alpacaKeys();
  if (!creds) throw new Error("No ALPACA_KEY/ALPACA_SECRET");
  const hosts = alpacaTradingHost ? [alpacaTradingHost] : ["https://api.alpaca.markets", "https://paper-api.alpaca.markets"];
  let lastErr = null;
  for (const host of hosts) {
    await alpacaThrottle();
    const r = await fetchWithTimeout(`${host}${path}`, { headers: { "APCA-API-KEY-ID": creds.key, "APCA-API-SECRET-KEY": creds.secret } }, 8000);
    if (r.ok) { alpacaTradingHost = host; return r.json(); }
    lastErr = new Error(`Alpaca trading ${r.status} (${host})`);
  }
  throw lastErr;
}
async function fetchOptionsOpenInterest(symbol, dateStr, expiryLte) {
  const hit = optionsOiCache.get(symbol);
  if (hit && hit.date === dateStr) return hit.oi;
  let oi = null;
  try {
    const data = await alpacaTradingGet(`/v2/options/contracts?underlying_symbols=${symbol}&expiration_date_lte=${expiryLte}&limit=1000`);
    const list = Array.isArray(data?.option_contracts) ? data.option_contracts : [];
    oi = {};
    for (const c of list) { const n = Number(c.open_interest); if (c.symbol && isFinite(n)) oi[c.symbol] = n; }
  } catch (e) { console.error(`fetchOptionsOpenInterest ${symbol}:`, e.message); }
  optionsOiCache.set(symbol, { date: dateStr, oi });
  return oi;
}
const roundPct3 = (n) => n == null ? null : +n.toFixed(3);
async function probeOptionsForDay(symbol, price) {
  const c = nowCandle();
  const key = `${c.date}:${c.key}`;
  const hit = optionsProbeCache.get(symbol);
  if (hit && hit.key === key) return hit.value;
  let value;
  try {
    if (!alpacaKeys() || !(price > 0)) throw new Error(!alpacaKeys() ? "no Alpaca keys" : "no price");
    const lte = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);
    const gte = (price * 0.85).toFixed(2), lteStrike = (price * 1.15).toFixed(2);
    const snapP = alpacaGet(`/v1beta1/options/snapshots/${symbol}?feed=indicative&limit=1000&expiration_date_lte=${lte}&strike_price_gte=${gte}&strike_price_lte=${lteStrike}`);
    const [data, oi, normal] = await Promise.all([snapP, fetchOptionsOpenInterest(symbol, c.date, lte), fetchNormalDailyMovePct(symbol, c.date)]);
    const sum = ah.summarizeOptionsChain(data?.snapshots, price, Date.now(), oi);
    const sched = ah.dayBarSchedule(sum.impliedDailyMovePct, normal);
    const lean = sum.deltaLeanOi != null ? sum.deltaLeanOi : sum.deltaLeanVolume;
    value = {
      ok: true, ...sum, normalDailyMovePct: roundPct3(normal), moveRatio: sched.ratio,
      wouldUseBarMinutes: sched.barMinutes, barYardstickPct: ah.barYardstickPct(sum.impliedDailyMovePct, sched.barMinutes),
      bar15YardstickPct: ah.barYardstickPct(sum.impliedDailyMovePct, 15),
      deltaLean: lean, deltaLeanLabel: ah.deltaLeanLabel(lean), oiSource: oi ? alpacaTradingHost : null,
    };
    console.log(`[OPTIONS PROBE] ${symbol} contracts=${sum.contracts} iv=${sum.withIv} delta=${sum.withDelta} vol=${sum.withVolume} oi=${sum.withOi} age=${sum.newestQuoteAgeMin}m atmIv=${sum.atmIv} move=${sum.impliedDailyMovePct}%/normal=${roundPct3(normal)}% bars=${sched.barMinutes}m lean=${value.deltaLeanLabel}`);
  } catch (e) {
    console.error(`[OPTIONS PROBE] ${symbol} failed:`, e.message);
    value = { ok: false, error: String(e.message || e).slice(0, 120) };
  }
  optionsProbeCache.set(symbol, { key, value });
  if (optionsProbeCache.size > 500) optionsProbeCache.clear();
  return value;
}

// ─── FINNHUB HELPERS ──────────────────────────────────────────────
const FH_KEY = () => process.env.FINNHUB_KEY;

// Finnhub's free tier allows 60 calls/minute. fetchTickerMetrics() alone
// fires 3 Finnhub calls per ticker with no throttling anywhere upstream —
// a cold market-data cache (a fresh deploy, or any ticker's first request
// of the day) means every one of those calls actually hits Finnhub instead
// of being served from symbolMarketCache. A single Pro watchlist's worth of
// tickers loading at once blows past 60/min in seconds: every call in that
// burst gets a 429, and since nothing retried, the entire first load after
// a deploy showed "No quote" everywhere instead of just being slow. This
// queues every Finnhub call through one shared rolling-window limiter so
// the burst gets spaced out instead of rejected outright, backed by a
// retry-with-backoff for any 429 that still slips through (e.g. a call
// already in flight when the window rolled over).
const FINNHUB_MAX_PER_MIN = 55;
const finnhubCallTimes = [];
let finnhubQueue = Promise.resolve();

function finnhubThrottle() {
  const turn = finnhubQueue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (finnhubCallTimes.length && now - finnhubCallTimes[0] > 60000) finnhubCallTimes.shift();
      if (finnhubCallTimes.length < FINNHUB_MAX_PER_MIN) {
        finnhubCallTimes.push(now);
        return;
      }
      await new Promise(r => setTimeout(r, 60000 - (now - finnhubCallTimes[0]) + 50));
    }
  });
  finnhubQueue = turn.catch(() => {}); // one slow/failed turn must not wedge the queue for everyone behind it
  return turn;
}

async function finnhubGet(path, attempt = 0) {
  const key = FH_KEY();
  if (!key) throw new Error("No FINNHUB_KEY");
  await finnhubThrottle();
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetchWithTimeout(`https://finnhub.io/api/v1${path}${sep}token=${key}`,
    { headers: { "User-Agent": "TradeTribunal/4.0" } }, 8000);
  if (res.status === 429 && attempt < 2) {
    const retryAfterMs = Number(res.headers.get("retry-after")) * 1000 || 2000 * (attempt + 1);
    await new Promise(r => setTimeout(r, retryAfterMs));
    return finnhubGet(path, attempt + 1);
  }
  if (!res.ok) throw new Error(`Finnhub ${res.status}: ${path}`);
  return res.json();
}

async function fetchQuote(symbol) {
  try {
    const isCrypto = symbol === "X:BTCUSD";
    const sym  = isCrypto ? "BINANCE:BTCUSDT" : symbol;
    const data = await finnhubGet(`/quote?symbol=${sym}`);
    if (!data.c || data.c === 0) throw new Error("No price");
    let price  = data.c;
    let pct    = data.dp || ((data.c - data.pc) / data.pc * 100);
    // When the shown price was set (Finnhub's t is unix seconds). Outside the
    // regular session the app labels prices with this so a frozen print
    // (IEX stops at 5 PM ET; overnight isn't in our feeds) never reads as live.
    let asOf   = typeof data.t === "number" && data.t > 0 ? new Date(data.t * 1000).toISOString() : null;
    // Same pre/post-market substitution fetchTickerMetrics() already does
    // for card display -- Finnhub's free /quote.c freezes at the last
    // regular-session trade through the 4-8pm ET post-market window, so a
    // real after-close move (a common shape: earnings released after the
    // bell) was invisible here even though the rest of the app already
    // accounts for it. Confirmed live (Aug 27, 2026): the Agitator Gauge
    // showed CRM flat at its regular-session close while a real
    // post-earnings rally was already "all over the news." Skipped for
    // crypto -- it trades 24/7 with no market-hours concept, and Alpaca
    // has no listing for the Binance-mapped symbol used above anyway.
    let source = null;
    if (!isCrypto) {
      const ext = await offHoursPrice(symbol);
      if (ext && typeof data.pc === "number" && data.pc > 0) {
        price  = ext.price;
        pct    = ((ext.price - data.pc) / data.pc) * 100;
        source = ext.source;
        if (ext.timestamp) asOf = new Date(ext.timestamp).toISOString();
      } else if (!ext && typeof data.pc === "number" && data.pc > 0) {
        const fix = await freshenStaleQuote(symbol, asOf ? new Date(asOf).getTime() : null);
        if (fix) {
          price = fix.price;
          pct   = ((fix.price - data.pc) / data.pc) * 100;
          asOf  = new Date(fix.timestamp).toISOString();
        }
      }
    }
    const sign = pct >= 0 ? "+" : "";
    return {
      price:     price.toFixed(2),
      change:    `${sign}${pct.toFixed(2)}%`,
      pct,
      direction: pct >= 0.5 ? "green" : pct <= -0.5 ? "red" : "flat",
      asOf,
      source,
    };
  } catch(e) {
    console.error(`fetchQuote ${symbol}:`, e.message);
    return null;
  }
}

// 52-week high/low, beta, market cap, IPO date, and 20-day-avg volume don't
// move intraday — they're daily-cadence facts at best (52W range/avgVol) or
// effectively static (market cap, IPO date). Before this split they still
// rode the same fetch as live price/quote, which respects each tier's
// cacheMinutes (as tight as 1 minute for Pro) — so a Pro watchlist re-hit
// Finnhub for these on every single refresh, all day, for numbers that
// hadn't actually changed since yesterday. That's most of the per-ticker
// Finnhub call volume that trips the rate limiter above on a cold cache.
// Splitting them onto their own 24h cache, decoupled from the price clock,
// cuts recurring Finnhub calls from 3/ticker down to 1/ticker after the
// first fetch of the day — same pattern Pre-Gate got in Session Log Part 5.
const FUNDAMENTALS_REFRESH_MS = 24 * 60 * 60 * 1000;
const symbolFundamentalsCache = new Map(); // symbol -> { data, time }

async function fetchTickerFundamentals(symbol) {
  try {
    const [metric, profile] = await Promise.allSettled([
      finnhubGet(`/stock/metric?symbol=${symbol}&metric=all`),
      finnhubGet(`/stock/profile2?symbol=${symbol}`),
    ]);
    // Both calls run raw here (not through a try/catch-to-null wrapper) so a
    // genuine Finnhub failure surfaces as "rejected" instead of looking
    // identical to "fetched fine, Finnhub just has no data for this field" —
    // the caller needs that distinction to decide whether to commit this
    // result to the 24h cache or retry on the next request.
    if (metric.status === "rejected" && profile.status === "rejected") return null;
    const m = metric.status  === "fulfilled" ? metric.value  : null;
    const p = profile.status === "fulfilled" ? profile.value : null;

    const week52hi = m?.metric?.["52WeekHigh"] || null;
    const week52lo = m?.metric?.["52WeekLow"]  || null;
    const beta     = m?.metric?.beta            || null;
    // Fundamentals for Gate 5's Dynamic Proxy fallback loop (Patch 2).
    // marketCap: Finnhub reports profile2.marketCapitalization in millions USD.
    // yearsPublic: derived from profile2.ipo (IPO date string).
    // avgVol20d: Finnhub's stock/metric has no exact 20-day field on the free
    // tier — 10DayAverageTradingVolume (reported in millions of shares) is the
    // closest available proxy, used as an approximation.
    const marketCap   = p?.marketCapitalization ? p.marketCapitalization * 1e6 : null;
    const yearsPublic = p?.ipo ? (Date.now() - new Date(p.ipo).getTime()) / (365.25 * 24 * 3600 * 1000) : null;
    const avgVol20d   = m?.metric?.["10DayAverageTradingVolume"]
      ? m.metric["10DayAverageTradingVolume"] * 1e6 : null;
    return { week52hi, week52lo, beta, marketCap, yearsPublic, avgVol20d, sectorInfo: p };
  } catch(e) {
    console.error(`fetchTickerFundamentals ${symbol}:`, e.message);
    return null;
  }
}

// Finnhub previous close per symbol, kept for /prices (live auto-refresh)
// so its % change matches the card's own % change.
const prevCloseBySymbol = new Map();  // symbol -> { pc, time } (Finnhub prev close, set by fetchTickerMetrics)

async function fetchTickerMetrics(symbol) {
  try {
    const q = await finnhubGet(`/quote?symbol=${symbol}`).catch(() => null);
    if (!q?.c) throw new Error("No quote");
    let price = q.c;
    let priceAsOf = typeof q.t === "number" && q.t > 0 ? new Date(q.t * 1000).toISOString() : null;
    let pct   = q.dp ?? null; // today's %change — Gate 5 Proxy Coherence Check (Patch 4) needs this
    if (typeof q.pc === "number" && q.pc > 0) prevCloseBySymbol.set(symbol, { pc: q.pc, time: Date.now() });

    // Pre/post-market: Finnhub's `c`/`dp` above are frozen at the last
    // regular-session values (see isExtendedHoursWindow()'s comment) —
    // substitute Alpaca's live IEX print when one's available, recomputing
    // %change against Finnhub's `pc` (previous close, reliable at any hour
    // since it doesn't need to track live trades). Falls back to Finnhub's
    // own (stale but non-null) values if Alpaca has nothing for this name.
    // Overnight session: the overnight feed's print, same %change rule.
    let priceSource = null;
    const ext = await offHoursPrice(symbol);
    if (ext && typeof q.pc === "number" && q.pc > 0) {
      price = ext.price;
      pct   = ((ext.price - q.pc) / q.pc) * 100;
      priceSource = ext.source;
      if (ext.timestamp) priceAsOf = new Date(ext.timestamp).toISOString();
    } else if (!ext && typeof q.pc === "number" && q.pc > 0) {
      const fix = await freshenStaleQuote(symbol, priceAsOf ? new Date(priceAsOf).getTime() : null);
      if (fix) {
        price     = fix.price;
        pct       = ((fix.price - q.pc) / q.pc) * 100;
        priceAsOf = new Date(fix.timestamp).toISOString();
      }
    }

    let fundEntry = symbolFundamentalsCache.get(symbol);
    if (!fundEntry || Date.now() - fundEntry.time >= FUNDAMENTALS_REFRESH_MS) {
      const fresh = await fetchTickerFundamentals(symbol);
      // Only commit a SUCCESSFUL fetch to the 24h cache — a transient
      // Finnhub blip shouldn't blank out 52W/beta/market cap for an entire
      // day. On failure, serve whatever's cached (even if stale) without
      // bumping its timestamp, so the very next request tries again.
      if (fresh) fundEntry = { data: fresh, time: Date.now() };
      else if (!fundEntry) fundEntry = { data: {}, time: 0 };
    }
    const f = fundEntry.data;

    let rangePosition = null;
    if (f.week52hi && f.week52lo && f.week52hi !== f.week52lo) {
      rangePosition = Math.round((price - f.week52lo) / (f.week52hi - f.week52lo) * 100);
    }
    symbolFundamentalsCache.set(symbol, fundEntry);
    return {
      price, pct, priceAsOf, priceSource, week52hi: f.week52hi ?? null, week52lo: f.week52lo ?? null, beta: f.beta ?? null,
      rangePosition,
      phaseProxy: rangePosition !== null
        ? rangePosition > 70 ? "PHASE_3"
        : rangePosition > 30 ? "PHASE_2" : "PHASE_1"
        : null,
      sectorInfo: f.sectorInfo ?? null,
      marketCap: f.marketCap ?? null, yearsPublic: f.yearsPublic ?? null, avgVol20d: f.avgVol20d ?? null,
    };
  } catch(e) {
    console.error(`fetchTickerMetrics ${symbol}:`, e.message);
    return null;
  }
}

// ─── DAILY CLOSES (shared) ──────────────────────────────────────────
// Ascending [oldest...newest] daily-close series from Alpaca. Reused by
// Gate 1 (needs >=61 session bars) and Gate 5's Dynamic Proxy correlation
// math (Patch 2, gates-extended.js) — 130 calendar days comfortably covers
// both. Do NOT date-anchor into this array; index positionally (sessions).
//
// Sourced from Alpaca, not Finnhub — Finnhub's /stock/candle returns 403
// on the current API key; historical candles are gated behind their paid
// tiers (confirmed via Render logs + finnhubio/Finnhub-API#546, a known,
// persistent restriction, not transient). Finnhub could be reinstated as
// an alternate source later if that plan is ever upgraded, but there's no
// reason to keep a dead fallback path for a 403 that isn't going away on
// its own. adjustment=split avoids a stock split reading as a fake crash
// in Gate 1's % change math.
const dailyCloseLastDate = new Map(); // symbol -> "YYYY-MM-DD" of the last daily bar fetched
// Daily closes without today's still-forming bar (rule B-2's 20-day range).
function completedDailyCloses(symbol, closes) {
  if (!Array.isArray(closes)) return null;
  const today = etDateStr(new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" })));
  return dailyCloseLastDate.get(symbol) === today ? closes.slice(0, -1) : closes;
}
async function fetchDailyCloses(symbol, lookbackDays = 130) {
  if (!alpacaKeys()) return null;
  try {
    const end   = new Date();
    const start = new Date(end.getTime() - lookbackDays * 24 * 60 * 60 * 1000);
    const startStr = start.toISOString().split("T")[0];
    const endStr   = end.toISOString().split("T")[0];
    const data = await alpacaGet(
      `/v2/stocks/${symbol}/bars?timeframe=1Day&start=${startStr}&end=${endStr}&limit=${lookbackDays + 10}&feed=iex&adjustment=split`
    );
    const bars = data.bars || [];
    if (bars.length < 2) return null;
    // Rule B-2 (Nov 2, 2026) needs completed sessions only: remember the
    // last bar's date so today's in-progress bar can be left out.
    if (bars[bars.length - 1].t) dailyCloseLastDate.set(symbol, String(bars[bars.length - 1].t).slice(0, 10));
    return bars.map(b => b.c);
  } catch (e) {
    console.error(`fetchDailyCloses ${symbol}:`, e.message);
    return null;
  }
}

// ─── GATE 3 WEEKLY CARRYOVER (Tue/Wed/Thu decay context) ──────────
// Gate 3's Mon/Fri overlay only ever fired as a same-day flag -- "today
// happens to be Monday" / "today happens to be Friday" -- with nothing
// carrying Monday's reaction to Friday's move into the rest of the week,
// even though the framework's own intent (confirmed directly, Aug 12,
// 2026) is that the Friday -> weekend -> Monday sequence is part of the
// broader week's narrative, not an isolated same-day event.
//
// Deliberately a SEPARATE small fetch, not a derivation from
// fetchDailyCloses's array above -- that array is bare closes with no
// dates attached and is explicitly indexed positionally, not by calendar
// date (see the "Do NOT date-anchor" comment on it, and the Gate 1 Patch 4
// story in CLAUDE.md about exactly this class of bug). Finding "last
// Friday" and "the Monday after it" needs real dates, so this fetches its
// own short window of bars WITH timestamps and locates them by actual
// weekday rather than by guessing array offsets from today's weekday --
// robust to holidays and to whatever ambiguity exists around whether
// today's own in-progress bar is included. Only ~10 days requested (vs
// dailyCloses's 130), and callers only invoke this on Tue/Wed/Thu (see
// refreshMarketEntry) since Monday/Friday already have their own same-day
// rule and don't need it.
async function fetchWeeklyCarryover(symbol) {
  if (!alpacaKeys()) return null;
  try {
    const end   = new Date();
    const start = new Date(end.getTime() - 10 * 24 * 60 * 60 * 1000);
    const data = await alpacaGet(
      `/v2/stocks/${symbol}/bars?timeframe=1Day&start=${start.toISOString().split("T")[0]}&end=${end.toISOString().split("T")[0]}&limit=15&feed=iex&adjustment=split`
    );
    const bars = data.bars || [];
    if (bars.length < 2) return null;

    const etDay = (isoTime) =>
      new Date(new Date(isoTime).toLocaleString("en-US", { timeZone: "America/New_York" })).getDay();

    // Walk backward looking for a Monday bar immediately preceded (in this
    // trading-day series) by a Friday bar -- true regardless of any
    // Thu/holiday gaps elsewhere in the window.
    for (let i = bars.length - 1; i >= 1; i--) {
      if (etDay(bars[i].t) !== 1) continue;       // Monday
      if (etDay(bars[i - 1].t) !== 5) continue;   // immediately preceded by Friday
      const fridayClose = bars[i - 1].c, mondayClose = bars[i].c;
      const reactionPct = Math.round(((mondayClose - fridayClose) / fridayClose) * 10000) / 100;
      return {
        fridayClose, mondayClose, reactionPct,
        reaction: reactionPct > 0.3 ? 'CONFIRMED_UP' : reactionPct < -0.3 ? 'CONFIRMED_DOWN' : 'FLAT',
        mondayDate: new Date(bars[i].t).toISOString().split('T')[0],
      };
    }
    return null;
  } catch (e) {
    console.error(`fetchWeeklyCarryover ${symbol}:`, e.message);
    return null;
  }
}

// fetchWeekOwnRange — Gate 3 Friday full-weight check (Aug 22, 2026).
// Only ever called on Friday itself (see /analyze) -- classifies whether
// THIS week (Monday's close through the most recent completed session,
// normally Thursday) has been flat, so a genuinely convicted Friday
// opening-bar sequence isn't automatically discounted by the standard
// 67%-reversal skepticism the same way a directional week would be.
// Called directly from /analyze, not relayed through /ticker/:symbol --
// same pattern as fetchEarningsCalendarFlag below: a conditional, day-gated fetch that
// adds zero call volume on the 4 days it doesn't apply, with no new
// client-relay field or frontend change needed anywhere.
// Own dated-bars fetch, same reasoning as fetchWeeklyCarryover just above
// -- dailyCloses (Gate 1's own array) is deliberately NOT date-anchored
// (see its own comment), so it can't be reused to find "this week's
// Monday" robustly across holidays.
async function fetchWeekOwnRange(symbol) {
  if (!alpacaKeys()) return null;
  try {
    const end   = new Date();
    const start = new Date(end.getTime() - 10 * 24 * 60 * 60 * 1000);
    const data = await alpacaGet(
      `/v2/stocks/${symbol}/bars?timeframe=1Day&start=${start.toISOString().split("T")[0]}&end=${end.toISOString().split("T")[0]}&limit=15&feed=iex&adjustment=split`
    );
    const bars = data.bars || [];
    if (bars.length < 2) return null;

    const etDay = (isoTime) =>
      new Date(new Date(isoTime).toLocaleString("en-US", { timeZone: "America/New_York" })).getDay();

    // Most recent bar in the window is the most recent completed session
    // (normally Thursday's close, when this runs on a real Friday).
    const latest = bars[bars.length - 1];
    // Walk backward from there to find this week's own Monday bar.
    let monday = null;
    for (let i = bars.length - 1; i >= 0; i--) {
      if (etDay(bars[i].t) === 1) { monday = bars[i]; break; }
    }
    if (!monday || monday.t === latest.t) return null;

    const mondayClose = monday.c, latestClose = latest.c;
    const pctMove = Math.round(((latestClose - mondayClose) / mondayClose) * 10000) / 100;
    return {
      mondayClose, latestClose, pctMove,
      flat: Math.abs(pctMove) <= 0.3, // same tolerance as fetchWeeklyCarryover's own CONFIRMED_UP/DOWN vs FLAT threshold
      throughDate: new Date(latest.t).toISOString().split("T")[0],
    };
  } catch (e) {
    console.error(`fetchWeekOwnRange ${symbol}:`, e.message);
    return null;
  }
}

// ─── GATE 1 — BIDIRECTIONAL TREND STRUCTURE (server-enforced) ─────
// Rebuilt Jul 28-29, 2026. Replaces the old 52-week-range-position
// proxy inside fetchTickerMetrics() as the source of truth for Gate 1.
//
// Patch 4 (Aug 1, 2026): the original implementation measured "60 days"/
// "14 days" via calendar-day date-arithmetic (walking the candle timestamps
// to find the bar nearest N*86400 seconds ago). Measured live data showed
// this flips the verdict branch on names like NBIS depending on which unit
// is used. RESOLVED: 60/14 mean TRADING SESSIONS, not calendar days — see
// gates-extended.js's evaluateGate1Sessions() for the full writeup. This
// function now just fetches the ascending close series and hands it off,
// with no date arithmetic of its own.
async function fetchGate1Metrics(symbol) {
  return fetchDailyCloses(symbol);
}

// evaluateGate1 — adapts gx.evaluateGate1Sessions() (session-based, Patch 4
// bug fix) into the {status, sizing, forceDown, note} shape /analyze already
// expects, so no other call site needs to change. forceDown === true has
// override authority equivalent to Gate 0 RED: it forces a DOWN verdict
// regardless of any other gate (see /analyze).
function evaluateGate1(closesAscending) {
  const r = gx.evaluateGate1Sessions(closesAscending);
  if (!r.ok) {
    return { status: "YELLOW", sizing: "HALF", forceDown: false, unit: r.unit, note: r.note };
  }
  return { status: r.color, sizing: r.sizing, forceDown: r.forceDown, unit: r.unit, branch: r.branch, note: r.note,
           change14: r.change14, change60: r.change60 };
}

// evaluateGate4 — Phase, a plain 52-week-range-position threshold, not an
// LLM judgment call (Aug 22, 2026). rangePosition is already computed
// server-side in fetchTickerFundamentals()'s caller above and relayed to
// /analyze inside metricsData -- this just applies the same GREEN <30% /
// YELLOW 30-70% / RED >70% thresholds the prompt used to hand the model
// and ask it to apply itself. Same "PRE-DETERMINED, copy exactly" pattern
// as Gate 0/1/5.
function evaluateGate4(metricsData) {
  const rp = metricsData?.rangePosition;
  if (rp === null || rp === undefined) {
    return { status: "GREEN", note: "52-week range position unavailable — treating as no signal." };
  }
  if (rp > 70) {
    return { status: "RED", note: `${rp}% of 52-week range — Phase 3, priced for perfection. Wait for a post-catalyst flush; do not chase.` };
  }
  if (rp > 30) {
    return { status: "YELLOW", note: `${rp}% of 52-week range — Phase 2, acceleration. Half size, enter on pullbacks only.` };
  }
  return { status: "GREEN", note: `${rp}% of 52-week range — Phase 1, discovery. Full size entry appropriate.` };
}

const MAX_NEWS_AGE_HOURS = 14 * 24; // 14 days (Mr. T, Nov 3, 2026; was 300 h = 12.5 days)

// A per-ticker news feed can legitimately include a broad market-wide
// "top gainers and losers" / sector-roundup article tagged against every
// large constituent of an index the ticker belongs to -- technically "in
// AAPL's feed" because Apple gets a passing mention, not actually a story
// about Apple. Confirmed live (Aug 27, 2026, Agitator Gauge bare-name
// search): reported as "not getting related news at all" even though a
// real article was returned. Used to PREFER a relevant candidate out of
// several, never to hide news entirely -- every call site still falls
// back to the plain most-recent article when nothing scores as relevant,
// so this can only improve or neutrally match prior behavior.
function isHeadlineRelevant(headline, symbol, companyName) {
  if (!headline) return false;
  const h = String(headline).toLowerCase();
  if (symbol && new RegExp("\\b" + symbol.toLowerCase() + "\\b").test(h)) return true;
  if (!companyName) return false;
  const core = String(companyName)
    .replace(/\b(inc|incorporated|corp|corporation|co|company|ltd|limited|plc|the|holdings?|group|class\s+[a-z])\b\.?/gi, "")
    .replace(/[.,]/g, "")
    .trim()
    .split(/\s+/)[0];
  if (!core || core.length < 3) return false;
  return new RegExp("\\b" + core.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(h);
}

// Finnhub /company-news for a symbol over the last `hours`: every article,
// newest first, as relevance candidates (pickRelevantNews decides).
async function fetchFinnhubNewsPool(symbol, hours) {
  try {
    const now  = new Date();
    const from = new Date(now.getTime() - hours * 3600000).toISOString().split("T")[0];
    const to   = now.toISOString().split("T")[0];
    const data = await finnhubGet(`/company-news?symbol=${symbol}&from=${from}&to=${to}`);
    if (!Array.isArray(data)) return [];
    return data
      .map(i => ({ headline: i.headline, summary: i.summary || "", url: i.url, source: i.source, timeMs: (i.datetime || 0) * 1000, symbols: null }))
      .filter(a => a.headline && a.url && a.timeMs > 0 && (now - a.timeMs) / 3600000 <= hours);
  } catch (e) {
    console.error(`fetchFinnhubNewsPool ${symbol}:`, e.message);
    return [];
  }
}

function newsResult(item) {
  const ageHrs = Math.max(0, Math.round((Date.now() - item.timeMs) / 3600000));
  return {
    headline: item.headline,
    url:      item.url,
    source:   item.source,
    ageLabel: ageHrs < 1 ? "just now"
      : ageHrs < 24 ? `${ageHrs}h ago`
      : `${Math.floor(ageHrs / 24)}d ago`,
    ageHours: ageHrs,
  };
}

// Second news source, Alpaca's /v1beta1/news (Benzinga-sourced, same
// account/throttle as every other Alpaca call here via alpacaGet()).
// Queried alongside Finnhub every time, not only as an empty-result
// fallback -- confirmed live (Aug 4, 2026, BB) that Finnhub can return a
// real, non-empty article that's simply older than a materially newer
// story it doesn't have at all, so "Finnhub returned something" isn't
// sufficient on its own to call the coverage current.
//
// UNVERIFIED AGAINST LIVE ALPACA NEWS ENTITLEMENT -- written from Alpaca's
// documented v1beta1/news response shape (id, headline, summary, url,
// source, created_at, symbols); Alpaca's free plan is documented to
// include News API access at the same 200/min as market data, but there's
// no way to confirm the exact field names/behavior against a real account
// from this sandbox. Fails safe (null) on any error including a 403 if the
// account genuinely lacks the entitlement -- confirm after deploy that a
// real symbol returns a real headline, not just silent nulls.
async function fetchAlpacaNewsPool(symbol, hours) {
  if (!alpacaKeys()) return [];
  try {
    const now    = new Date();
    const cutoff = new Date(now.getTime() - hours * 3600000);
    const data   = await alpacaGet(
      `/v1beta1/news?symbols=${symbol}&start=${cutoff.toISOString()}&end=${now.toISOString()}&limit=50&sort=desc`
    );
    const articles = Array.isArray(data?.news) ? data.news : [];
    return articles
      .map(a => ({ headline: a.headline, summary: a.summary || "", url: a.url, source: a.source || "Benzinga", timeMs: new Date(a.created_at).getTime(), symbols: Array.isArray(a.symbols) ? a.symbols : null }))
      .filter(a => a.headline && a.url && Number.isFinite(a.timeMs));
  } catch (e) {
    console.error(`fetchAlpacaNewsPool ${symbol}:`, e.message);
    return [];
  }
}

// Fix 2 (Notion "Proposal 5 — Amendment," Sep 1 2026): news_cache,
// per-ticker overwrite, two-timestamp design (supabase-ddl-patch11). Wired
// into fetchNews() itself -- the ONE shared function every per-ticker news
// lookup in this file already goes through (ticker cards via
// /ticker/:symbol, the Agitator's primary ticker and its comps) -- per
// direct instruction, not scoped to the Agitator alone. The live fetch
// below always runs first, every time; the cache is read as a fallback
// ONLY when the live call itself comes back with nothing.
// last_checked_at updates on every check regardless of outcome (proves the
// app looked); published_at only updates when the returned article is
// genuinely different (a new URL) -- keeping these separate is what stops
// Proposal 7's Corroboration Decay Indicator from reading a totally
// unchanged article as falsely "Fresh" just because the app happened to
// check again. The same write also feeds corroboration_log directly
// (source: finnhub_secondary) on a genuinely NEW article only -- one write
// path, not two separate pipelines for the same underlying event.
async function upsertNewsCache(symbol, item) {
  if (!supabase) return;
  try {
    const { data: existing } = await supabase.from("news_cache").select("url").eq("ticker", symbol).maybeSingle();
    const isNewArticle = !existing || existing.url !== item.url;
    const row = { ticker: symbol, last_checked_at: new Date().toISOString() };
    if (isNewArticle) {
      row.headline     = item.headline;
      row.url          = item.url;
      row.source       = item.source;
      row.published_at = new Date(Date.now() - item.ageHours * 3600000).toISOString();
    }
    await supabase.from("news_cache").upsert(row, { onConflict: "ticker" });
    if (isNewArticle) {
      await supabase.from("corroboration_log").insert({ ticker: symbol, source: "finnhub_secondary" });
    }
  } catch (e) {
    console.error(`upsertNewsCache ${symbol}:`, e.message);
  }
}

async function readNewsCacheFallback(symbol, companyName) {
  if (!supabase) return null;
  try {
    const { data } = await supabase.from("news_cache").select("*").eq("ticker", symbol).maybeSingle();
    if (!data || !data.headline || !data.published_at) return null;
    // A cached article from before Nov 2, 2026 may be a loosely tagged,
    // unrelated story: it only comes back if it is actually about the ticker.
    if (ah.newsRelevanceTier({ headline: data.headline, url: data.url, timeMs: 0 }, symbol, companyName) < 3) return null;
    const ageHrs = Math.round((Date.now() - new Date(data.published_at).getTime()) / 3600000);
    return {
      headline: data.headline, url: data.url, source: data.source,
      ageLabel: ageHrs < 1 ? "just now" : ageHrs < 24 ? `${ageHrs}h ago` : `${Math.floor(ageHrs / 24)}d ago`,
      ageHours: ageHrs,
    };
  } catch (e) {
    console.error(`readNewsCacheFallback ${symbol}:`, e.message);
    return null;
  }
}

// Company name for news relevance: the 24h fundamentals cache when it has
// one, otherwise one profile2 lookup kept for a day (same finnhubGet budget).
const companyNameCache = new Map(); // symbol -> { name, time }
async function companyNameFor(symbol) {
  const fromFund = symbolFundamentalsCache.get(symbol)?.data?.sectorInfo?.name;
  if (fromFund) return fromFund;
  const hit = companyNameCache.get(symbol);
  if (hit && Date.now() - hit.time < FUNDAMENTALS_REFRESH_MS) return hit.name;
  try {
    const p = await finnhubGet(`/stock/profile2?symbol=${symbol}`);
    const name = (p && p.name) || null;
    companyNameCache.set(symbol, { name, time: Date.now() });
    return name;
  } catch (e) {
    return null; // not cached: retry next time
  }
}

// Per-ticker news (ticker cards, Gate 2's catalyst, the Agitator). Nov 2,
// 2026 rebuild: the old version showed the newest article either feed had
// tagged to the symbol, relevant or not. Now an article must be about the
// ticker (ah.pickRelevantNews tiers), and when the first look finds none
// the search widens step by step before giving up:
//   1. Finnhub + Alpaca, last MAX_NEWS_AGE_HOURS (both always, pooled)
//   2. Finnhub + Alpaca, last NEWS_WIDE_HOURS (30 days)
//   3. Marketaux keyword search on the company name (daily budget; at most
//      once per symbol per MARKETAUX_TICKER_RETRY_MS)
//   4. the last relevant article this ticker had (news_cache)
//   5. related news: an associated ticker's own article, or sector news
//      (fetchRelatedNews), labeled basis/via so the card and Gate 2 know it
//      isn't the ticker's own. Off for the Agitator (opts.related=false).
// Only when all five come back empty is there no headline, logged as
// [NEWS] ... no ticker-specific, related or sector article.
const NEWS_WIDE_HOURS = 30 * 24;
const MARKETAUX_TICKER_RETRY_MS = 6 * 60 * 60 * 1000;
const marketauxTickerTried = new Map(); // symbol -> time of last Marketaux try
async function fetchNews(symbol, companyName, opts = {}) {
  const name = companyName || await companyNameFor(symbol).catch(() => null);
  const pick = (pool) => ah.pickRelevantNews(pool, symbol, name);

  const [fh, al] = await Promise.all([fetchFinnhubNewsPool(symbol, MAX_NEWS_AGE_HOURS), fetchAlpacaNewsPool(symbol, MAX_NEWS_AGE_HOURS)]);
  let best = pick([...fh, ...al]);
  let step = "recent";

  if (!best) {
    const [fh2, al2] = await Promise.all([fetchFinnhubNewsPool(symbol, NEWS_WIDE_HOURS), fetchAlpacaNewsPool(symbol, NEWS_WIDE_HOURS)]);
    best = pick([...fh2, ...al2]);
    step = "30d";
  }

  if (!best && name) {
    const last = marketauxTickerTried.get(symbol) || 0;
    if (Date.now() - last >= MARKETAUX_TICKER_RETRY_MS) {
      marketauxTickerTried.set(symbol, Date.now());
      const mx = await fetchMarketauxNews(name).catch(() => []);
      best = pick(mx.map(a => ({ headline: a.headline, summary: a.summary, url: a.url, source: a.source, timeMs: a.timestamp,
        symbols: (a.entities || []).length === 1 ? a.entities.map(e => e.symbol) : null })));
      step = "marketaux";
    }
  }

  if (best) {
    const live = newsResult(best);
    if (step !== "recent") console.log(`[NEWS] ${symbol}: found via ${step} (tier ${best.tier})`);
    await upsertNewsCache(symbol, live);
    return live;
  }
  const cached = await readNewsCacheFallback(symbol, name);
  if (cached) return cached;

  // 5. Related / sector news (Mr. T, Nov 2, 2026: "For ETFs it could pull
  // sector news or news from associated tickers"; every ticker, labeled).
  // Not written to news_cache: that row is the ticker's own last article.
  const related = opts.related === false ? null : await fetchRelatedNews(symbol, name).catch(e => { console.error(`fetchRelatedNews ${symbol}:`, e.message); return null; });
  if (related) {
    console.log(`[NEWS] ${symbol}: no ticker-specific article; using ${related.basis} news${related.via ? " via " + related.via : ""}`);
    return related;
  }
  console.log(`[NEWS] ${symbol}: no ticker-specific, related or sector article (name: ${name || "unknown"}; pools ${fh.length}+${al.length})`);
  return null;
}

// Associated tickers, best first: Knowledge Graph peers (curated + measured
// correlation), the ticker's own Gate 5 proxy (for an ETF this is usually
// the benchmark it tracks best), its category's member list, then Finnhub's
// same-industry peers. Each candidate's article must be about THAT ticker
// (tier 2+), newest wins. If none, the newest general-market article that
// names the ticker's sector keywords.
async function fetchRelatedNews(symbol, name) {
  const rule = gx.classifyTicker(symbol, symbolFundamentalsCache.get(symbol)?.data?.sectorInfo || (name ? { name } : null));
  const proxySyms = symbolMarketCache.get(symbol)?.data?.proxyRule?.proxy?.symbols || null;
  const [graph, peers] = await Promise.all([
    fetchGraphPeers(symbol).catch(() => []),
    fetchTickerPeers(symbol).catch(() => []),
  ]);
  const assoc = ah.associatedTickers(symbol, [graph, proxySyms, rule && rule !== DEFAULT_PROXY ? rule.tickers : null, peers], 4);
  let best = null;
  for (const t of assoc) {
    const tName = await companyNameFor(t).catch(() => null);
    const [p1, p2] = await Promise.all([fetchFinnhubNewsPool(t, MAX_NEWS_AGE_HOURS), fetchAlpacaNewsPool(t, MAX_NEWS_AGE_HOURS)]);
    const pick = ah.pickRelevantNews([...p1, ...p2], t, tName);
    if (pick && pick.tier >= 2 && (!best || pick.timeMs > best.pick.timeMs)) best = { pick, via: t };
  }
  if (best) return { ...newsResult(best.pick), basis: "related", via: best.via };

  if (rule && rule !== DEFAULT_PROXY && Array.isArray(rule.keywords)) {
    const general = await fetchGeneralNews().catch(() => []);
    const pool = general.map(a => ({ headline: a.headline, summary: a.summary, url: a.url, source: a.source, timeMs: a.timestamp }));
    const sec = ah.pickSectorNews(pool, rule.keywords);
    if (sec) return { ...newsResult(sec), basis: "sector", sector: rule.category };
  }
  return null;
}

// Proposal 4's original news-content-match corroboration source
// (fetchNewsBodiesForCorroboration/stripHtmlForCorroboration, Aug 13,
// 2026) removed here (Aug 28, 2026) -- it only ever mattered for
// matching a user-typed Session Context claim against real article
// text, and Session Context was retired app-wide (Aug 26-27, 2026,
// replaced by the Agitator Gauge). See the corroboration block in
// /analyze and gx.computeGate2Corroboration() for the real, always-on
// deterministic replacement (Gate 3 buildup pattern + earnings-calendar
// event, no user text needed).

// Corroboration source 3: a real dated calendar event. Silent/boolean only
// -- true if the ticker has an earnings date within a window around today,
// false if the call succeeds with none, null on any fetch error (treated as
// "not corroborated" by corroborateSessionContext, never as a false
// positive). Routed through finnhubGet()/finnhubThrottle() like every other
// Finnhub call in this file.
// ─── PROPOSAL 6 — AGGRESSION DIAL (Aug 26, 2026) ──────────────────────
// The Notion log's own "dial-proof gates" list named a "hard pre-earnings
// exit rule" as already-existing, fixed-at-all-5-positions infrastructure
// -- grepped both repos before building anything and confirmed no such
// rule exists anywhere in this app. This is that rule, built as the real
// prerequisite it actually is, not a pointer to existing code.
//
// Deliberately its own function, not a reuse of fetchEarningsCalendarFlag()
// above: that one's -3/+14 day window is tuned for Session Context
// corroboration ("is there an earnings date anywhere near this claim"),
// not "is a real entry about to walk into an earnings print" -- a
// forward-only, tight window is what an exit rule actually needs.
async function checkUpcomingEarnings(symbol) {
  try {
    const now  = new Date();
    const from = now.toISOString().split("T")[0];
    const to   = new Date(now.getTime() + 2 * 86400000).toISOString().split("T")[0];
    const data = await finnhubGet(`/calendar/earnings?symbol=${symbol}&from=${from}&to=${to}`);
    const items = data?.earningsCalendar;
    if (!Array.isArray(items) || !items.length) return null;
    return items[0]?.date || true;
  } catch (e) {
    console.error(`checkUpcomingEarnings ${symbol}:`, e.message);
    return null; // fail-safe: a Finnhub error never blocks an entry on its own
  }
}

// Dial position metadata. Only sizingCeiling is actually enforced --
// monitoringCadence/entryGuidance/stopGuidance/recheckInterval are
// informational display text the Pro UI shows independently (this app
// has no stop-order tracking, no per-ticker scheduling/notifications, and
// no gamma-exposure computation anywhere, so those can't be real,
// server-enforced mechanics yet -- disclosed here rather than faked).
// Per direct instruction: ceiling-only, never a floor -- Position-Lean/
// Position/Long's "larger position size" is portfolio-construction
// guidance (shown as text), not a mandate to inflate a verdict's real,
// gate-earned sizing. NEUTRAL is a guaranteed no-op, matching "= current
// CRF behavior unchanged."
const SIZING_ORDER = ["NONE", "QUARTER", "HALF", "FULL"];
const DIAL_POSITIONS = {
  ACTIVE_SWING:  { sizingCeiling: "HALF" },
  ACTIVE_LEAN:   { sizingCeiling: "FULL" },
  NEUTRAL:       { sizingCeiling: "FULL" },
  POSITION_LEAN: { sizingCeiling: "FULL" },
  POSITION_LONG: { sizingCeiling: "FULL" },
};
// Phase 1.5 (Aug 26 2026) -- Starter's own restricted Dial range, per the
// Notion plan's original "Narrow" (Starter) vs "Medium" (Pro) framing,
// confirmed via AskUserQuestion rather than shipped as parity-with-Pro.
// Keyed by tierConfig.dialRange ("full" for Pro, "narrow" for Starter);
// an unset/unrecognized range falls back to "full" -- harmless for any
// tier where tierConfig.dial is itself false. This is enforcement, not
// just a UI restriction: the client only ever offers the buttons for its
// own tier's range, but a stale/tampered dialPosition value from any
// tier still gets silently rejected back to NEUTRAL here, same fail-safe
// posture as every other dial validation in this function.
const DIAL_RANGES = {
  full:   ["ACTIVE_SWING", "ACTIVE_LEAN", "NEUTRAL", "POSITION_LEAN", "POSITION_LONG"],
  narrow: ["ACTIVE_LEAN", "NEUTRAL", "POSITION_LEAN"],
};
function applySizingCeiling(sizing, dialPosition) {
  const ceiling = DIAL_POSITIONS[dialPosition]?.sizingCeiling || "FULL";
  const cur = SIZING_ORDER.indexOf(sizing);
  const cap = SIZING_ORDER.indexOf(ceiling);
  if (cur === -1 || cap === -1 || cur <= cap) return sizing;
  return ceiling;
}

async function fetchEarningsCalendarFlag(symbol) {
  try {
    const now  = new Date();
    const from = new Date(now.getTime() - 3 * 86400000).toISOString().split("T")[0];
    const to   = new Date(now.getTime() + 14 * 86400000).toISOString().split("T")[0];
    const data = await finnhubGet(`/calendar/earnings?symbol=${symbol}&from=${from}&to=${to}`);
    const items = data?.earningsCalendar;
    return Array.isArray(items) && items.length > 0;
  } catch (e) {
    console.error(`fetchEarningsCalendarFlag ${symbol}:`, e.message);
    return null;
  }
}

// Finnhub's /search matches against a company's registered legal name
// (e.g. "ALPHABET INC-CL A"), not the consumer brand name it trades
// under in everyday speech -- so a plain-text search for "Google" or
// "Facebook" finds nothing at all, since neither word appears anywhere
// in "Alphabet Inc"/"Meta Platforms Inc". Confirmed live (Aug 27, 2026):
// the Agitator Gauge reported "Couldn't find a company for 'Google'"
// even though GOOGL/GOOG obviously exist -- same bug class as the DRAM
// SEC-CIK gap documented elsewhere in this file, fixed the same way: a
// small, hand-confirmed override, checked first, guaranteed correct
// regardless of whatever Finnhub's own fuzzy search actually does with
// the term. Deliberately narrow -- only the reported case plus the
// other universally-known instance of this exact bug class, not a
// speculative general brand-name database.
const KNOWN_BRAND_TICKER_OVERRIDES = {
  google: "GOOGL",
  alphabet: "GOOGL",
  youtube: "GOOGL",
  facebook: "META",
  instagram: "META",
  whatsapp: "META",
  // QNX -- BlackBerry's automotive/embedded real-time OS, widely used in
  // connected vehicles -- is a product/division name that shares zero
  // words with BlackBerry's own canonical name ("BLACKBERRY LTD"), the
  // same class of gap as Google/Alphabet above. Confirmed live (Sep 1,
  // 2026): querying "Qnx automotive iot" found no company and fell
  // through to the topical fallback, which then picked an unrelated Dell
  // supply-chain article as the closest available match -- exactly the
  // failure mode this override map exists to close.
  qnx: "BB",
};

// ─── FIX 1 (Notion "Proposal 5 — Amendment: Entity Resolution, News
// Caching, Options Data Gap, Topical Fallback," logged Aug 25 2026, built
// Sep 1 2026) — deterministic entity resolution ───────────────────────
// Supersedes the event-marker keyword-blocklist patches that used to live
// here (EVENT_NAME_MARKERS/containsEventNameMarker, now removed). Root
// cause those patches kept getting bypassed by new phrasings: Finnhub's
// /search does loose string overlap against ~5,000 company names with no
// relevance ranking a caller can trust blindly -- "Jackson" fuzzy-matching
// "Jackson Financial Inc" on shared-word overlap alone was never going to
// be fixable by tuning a keyword list, only by no longer letting Finnhub's
// fuzzy match make the accept/reject decision at all. Finnhub's role is
// now exactly this and nothing more: supply a candidate ticker + that
// company's real registered name. All matching logic runs here, against
// the query AS TYPED, never a keyword blocklist.
function stripLegalSuffix(name) {
  return String(name || "")
    .replace(/\b(inc|incorporated|corp|corporation|co|company|ltd|limited|plc|holdings?|group|trust|the|class\s+[a-z])\b\.?/gi, "")
    .replace(/[.,]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
const NAME_MATCH_STOPWORDS = new Set(["of", "and", "a", "an"]);
function normalizeNameWords(text) {
  return stripLegalSuffix(text).toLowerCase().split(/\s+/).filter(w => w && !NAME_MATCH_STOPWORDS.has(w));
}
// exact  -- every word on both sides matches (nothing left over either way;
//   "Tesla" vs "Tesla, Inc." after suffix-stripping).
// partial -- every word the QUERY has is present in the canonical name, but
//   the canonical name has MORE real words than the query supplied (e.g.
//   "Summit" vs "Summit Therapeutics" -- plausibly right, not auto-accepted).
// none   -- the query contains a word the canonical name does NOT have at
//   all (e.g. "Jackson Hole Economic Policy Symposium" vs "Jackson
//   Financial" -- "Hole"/"Economic"/"Policy"/"Symposium" appear nowhere in
//   the canonical name). This is what actually separates the two cases
//   that look identical under a naive "shares a word" test -- the
//   comparison always runs against the FULL text a caller is testing,
//   never a pre-decomposed single word, which is what let a keyword-
//   overlap fuzzy match through in the first place.
function classifyEntityMatch(query, canonicalName) {
  const qWords = normalizeNameWords(query);
  const cWords = normalizeNameWords(canonicalName);
  if (!qWords.length || !cWords.length) return "none";
  const cSet = new Set(cWords);
  if (!qWords.every(w => cSet.has(w))) return "none";
  return new Set(qWords).size >= cSet.size ? "exact" : "partial";
}

// Known-ticker shortcut: for a symbol already on the system-tracked list or
// a caller-supplied watchlist, skip Finnhub /search entirely -- don't
// depend on Finnhub's candidate generation actually surfacing the right
// company for a ticker this app (or this user) already tracks. Two cases:
// (1) the query IS one of the known bare tickers already (zero-cost,
// always safe, works with no fundamentals data at all); (2) the query is
// typed as a company NAME for one of them, checked only against that
// ticker's real name if it's already sitting in the 24h fundamentals cache
// (a read-only peek, never a new fetch -- a cache miss here just means no
// shortcut benefit this one time, not a wrong answer, so it falls through
// to the normal Finnhub path below).
const SYSTEM_TRACKED_SYMBOLS = ["SPY","QQQ","IWM","SOXX","XBI","GLD","USO","IBB","NVDA","TSM","MSFT"];
function resolveKnownTicker(query, knownSymbols) {
  const q = query.trim();
  if (!q || !knownSymbols || !knownSymbols.size) return null;
  const upper = q.toUpperCase();
  if (/^[A-Z]{1,6}$/i.test(q) && knownSymbols.has(upper)) {
    return { symbol: upper, companyName: null, matchType: "exact" };
  }
  for (const sym of knownSymbols) {
    const name = symbolFundamentalsCache.get(sym)?.data?.sectorInfo?.name;
    if (!name) continue;
    const matchType = classifyEntityMatch(q, name);
    if (matchType !== "none") return { symbol: sym, companyName: name, matchType };
  }
  return null;
}

// Company-name -> ticker resolution for Import's free-text entry (Aug
// 2026). Only ever called for an Import entry that already failed the
// plain-ticker regex client-side (shared/watchlist.ts's parseTickers) --
// typing a real ticker directly never round-trips through this at all.
// Also the shared resolver behind the Agitator Gauge's own free-text
// query. Routed through the same finnhubGet()/finnhubThrottle() queue as
// every other Finnhub call in this file. Results (including misses) are
// cached in symbolSearchCache above so a popular name isn't re-searched
// on every Import/Agitator lookup across every user -- keyed by query
// text, not by the classification outcome, so a 'partial'/'none' result
// for one caller is still a genuine cache hit for the next identical query.
//
// knownSymbols (optional Set<string>): the caller's own known-ticker list
// (system-tracked + their watchlist) for the shortcut above -- checked
// BEFORE any Finnhub call when supplied.
async function resolveCompanyEntity(query, knownSymbols) {
  const key = query.trim().toLowerCase();
  if (!key) return null;
  if (KNOWN_BRAND_TICKER_OVERRIDES[key]) {
    return { symbol: KNOWN_BRAND_TICKER_OVERRIDES[key], companyName: null, matchType: "exact" };
  }
  const known = resolveKnownTicker(query, knownSymbols);
  if (known) return known;
  const cached = symbolSearchCache.get(key);
  if (cached && Date.now() - cached.time < SYMBOL_SEARCH_MAX_AGE_MS) return cached.result;
  let result = null;
  try {
    const data = await finnhubGet(`/search?q=${encodeURIComponent(query)}`);
    const hits = Array.isArray(data?.result) ? data.result : [];
    // Finnhub's search already ranks by relevance -- restrict to a plain,
    // bare US-listed symbol (no exchange suffix like ".DE"/".MX") and an
    // actual tradable security type, not a warrant/index/mutual-fund-class
    // row a bare name search can also surface -- then judge each one
    // (in Finnhub's own ranked order) against the query AS TYPED via
    // classifyEntityMatch; first hit that isn't 'none' wins.
    const tradable = hits.filter(h => typeof h.symbol === "string" && /^[A-Z]{1,5}$/.test(h.symbol)
      && (h.type === "Common Stock" || h.type === "ETP"));
    const qUpper = query.trim().toUpperCase();
    for (const hit of tradable) {
      // A query that IS a real ticker, just not typed in the exact-caps
      // form parseTickers() requires client-side (e.g. "iau" for the real
      // IAU ETF), never resolved here before: classifyEntityMatch only
      // ever compared the query against the candidate's NAME
      // ("ISHARES GOLD TRUST"), and a bare ticker string is never a literal
      // word within a company's own registered name -- so a perfectly
      // correct Finnhub hit was silently discarded every time, regardless
      // of the name-matching logic. Checked first, as its own "exact"
      // match: Finnhub already did the real work of finding the right
      // entity, this just stops throwing that answer away.
      if (hit.symbol === qUpper) { result = { symbol: hit.symbol, companyName: hit.description, matchType: "exact" }; break; }
      const matchType = classifyEntityMatch(query, hit.description || "");
      if (matchType !== "none") { result = { symbol: hit.symbol, companyName: hit.description, matchType }; break; }
    }
  } catch (e) {
    console.error(`resolveCompanyEntity "${query}":`, e.message);
  }
  symbolSearchCache.set(key, { result, time: Date.now() });
  return result;
}

// ─── AGITATOR GAUGE — commodity/currency spot codes (Sep 2026) ────────────
// Deliberately its own mechanism, NOT folded into KNOWN_BRAND_TICKER_
// OVERRIDES above -- a live report of "xau"/"xag" not resolving was first
// (wrongly) fixed by rerouting those queries to GLD/SLV as if they were
// company-name aliases, then reverted on direct correction: XAU/XAG are
// ISO 4217 currency codes for gold/silver (troy ounce), not equity tickers
// or company names at all -- there is no company to "figure out" for a
// metal, the same way there's none for typing "USD". Silently rerouting
// them to an ETF's ticker misrepresents what the user actually asked for
// (a spot commodity price) as if it were a company match. This is that
// literal, narrower thing instead: a real live spot price, shown as its
// own distinct Agitator result (no company, no comps, no Gate data --
// none of those concepts apply to a commodity spot price), never as a
// resolved ticker/company.
// proxyTicker: a real, tradable ETP that tracks this metal (GLD/SLV), via
// the same already-proven fetchQuote() path every other ticker on this
// page uses -- kept alongside the real spot price below (not just a
// fallback for it) since it's what actually lets a user act on the
// price with a real hyperlinked ticker. NOT the same instrument as the
// metal itself (GLD tracks ~1/10oz of gold minus expenses, not 1:1) --
// always labeled "tradable proxy," never presented as an equivalent
// price, same posture as the two-repo XAU/GLD aliasing correction
// earlier in this file's history.
const COMMODITY_CODES = {
  xau: { name: "Gold", unit: "oz t", url: "https://www.investing.com/currencies/xau-usd", proxyTicker: "GLD" },
  xag: { name: "Silver", unit: "oz t", url: "https://www.investing.com/currencies/xag-usd", proxyTicker: "SLV" },
  // Added Sep 5, 2026 -- no confirmed free real-spot vendor exists for any
  // of these five (goldprice.dev's own docs cap out at XAU/XAG/copper even
  // on its paid Pro tier, with no platinum/palladium on any tier; gold-
  // api.com markets itself as gold/silver/crypto only) -- so these are
  // proxy-only from day one, never attempting a spot fetch. This is not a
  // degraded state for them the way it would be for XAU/XAG on a vendor
  // outage: fetchCommodityPrice() below returns null immediately for any
  // code other than xau/xag, and the existing "spot price unavailable --
  // showing its tradable proxy instead" copy already reads honestly for
  // "no source exists," not just "the source failed this once."
  wti: { name: "Crude Oil (WTI)", unit: "bbl", url: "https://www.investing.com/commodities/crude-oil", proxyTicker: "USO" },
  natgas: { name: "Natural Gas", unit: "MMBtu", url: "https://www.investing.com/commodities/natural-gas", proxyTicker: "UNG" },
  copper: { name: "Copper", unit: "lb", url: "https://www.investing.com/commodities/copper", proxyTicker: "CPER" },
  platinum: { name: "Platinum", unit: "oz t", url: "https://www.investing.com/commodities/platinum", proxyTicker: "PPLT" },
  palladium: { name: "Palladium", unit: "oz t", url: "https://www.investing.com/commodities/palladium", proxyTicker: "PALL" },
};
// Word-level aliases so a normal typed word ("gold", "oil", "natural gas")
// actually reaches the commodity path above -- a real, confirmed gap found
// during a Sep 5, 2026 audit: the commodity match used to be a bare
// `COMMODITY_CODES[raw.toLowerCase()]` lookup, which only matches the
// literal ISO-style code strings ("xau"/"xag") a normal user would never
// actually type. Every alias here is matched against the ENTIRE trimmed/
// lowercased query, never a substring inside a longer phrase -- "gas
// prices surge" does not match "gas" and falls through to normal
// resolution exactly as before, so this is purely additive, not a new way
// for the commodity path to misfire on an unrelated query.
const COMMODITY_ALIASES = {
  xau: "xau", gold: "xau",
  xag: "xag", silver: "xag",
  wti: "wti", oil: "wti", crude: "wti", "crude oil": "wti", "wti crude": "wti",
  natgas: "natgas", gas: "natgas", "natural gas": "natgas", "nat gas": "natgas",
  copper: "copper", hg: "copper",
  platinum: "platinum", xpt: "platinum",
  palladium: "palladium", xpd: "palladium",
};
function resolveCommodityCode(raw) {
  return COMMODITY_ALIASES[String(raw || "").trim().toLowerCase()] || null;
}
// Guaranteed-real, hand-picked backfill for the commodity path's RELATED
// section (CLAUDE.md, "every query gets a news article + 2-3
// recommendations, EVERY TIME" -- a permanent rule, not per-request
// polish). computeTopicalFallback()'s own dynamic company extraction from
// real gold/silver news is tried FIRST (below) since it's the more
// specific, currently-relevant answer -- this list only pads the result
// up to a real minimum when that dynamic extraction comes back short
// (a real, live possibility: a macro-only gold story can legitimately
// name zero companies). Each metal's own tradable proxy (GLD for xau,
// SLV for xag) is deliberately excluded here since it's already shown in
// its own "Tradable proxy" line -- listing it twice would be redundant,
// not a second real recommendation.
const COMMODITY_RELATED_FALLBACK = {
  xau: [
    { symbol: "GDX", name: "VanEck Gold Miners ETF" },
    { symbol: "NEM", name: "Newmont Corporation" },
    { symbol: "SLV", name: "iShares Silver Trust" },
  ],
  xag: [
    { symbol: "SIL", name: "Global X Silver Miners ETF" },
    { symbol: "PAAS", name: "Pan American Silver Corp." },
    { symbol: "GLD", name: "SPDR Gold Shares" },
  ],
  wti: [
    { symbol: "XOM", name: "Exxon Mobil Corporation" },
    { symbol: "CVX", name: "Chevron Corporation" },
    { symbol: "OXY", name: "Occidental Petroleum Corporation" },
  ],
  natgas: [
    { symbol: "LNG", name: "Cheniere Energy, Inc." },
    { symbol: "EQT", name: "EQT Corporation" },
    { symbol: "RRC", name: "Range Resources Corporation" },
  ],
  copper: [
    { symbol: "FCX", name: "Freeport-McMoRan Inc." },
    { symbol: "SCCO", name: "Southern Copper Corporation" },
    { symbol: "COPX", name: "Global X Copper Miners ETF" },
  ],
  platinum: [
    { symbol: "SBSW", name: "Sibanye Stillwater Limited" },
    { symbol: "PLG", name: "Platinum Group Metals Ltd." },
    { symbol: "GLD", name: "SPDR Gold Shares" },
  ],
  palladium: [
    { symbol: "SBSW", name: "Sibanye Stillwater Limited" },
    { symbol: "PLG", name: "Platinum Group Metals Ltd." },
    { symbol: "SLV", name: "iShares Silver Trust" },
  ],
};
// Real spot price via goldprice.dev's public /v1/prices endpoint -- a
// purpose-built, keyless (no signup/API key for basic use) commodity
// spot-price API, chosen after a live report that Finnhub's OANDA:XAU_USD/
// XAG_USD forex quote was producing nothing (plausibly a free-tier
// forex-entitlement gap on Finnhub, whose own documented product is
// stock/company data, not a commodities feed). Confirmed via the
// provider's own published docs (WebSearch; this sandbox's egress proxy
// blocks goldprice.dev itself, so the live response was never fetched
// directly here) to accept `symbol=XAU-USD-SPOT`/`XAG-USD-SPOT` and
// return `{price, bid, ask, computed_at, is_stale}`. Parsed defensively
// (accepts a top-level numeric `price`, or the bid/ask midpoint if
// `price` itself is absent) and fails safe to null on any shape mismatch
// or network error. A short cache absorbs rapid repeat checks of the
// same metal.
//
// REQUIRES GOLDPRICE_API_KEY -- confirmed live (Sep 5, 2026, real Render
// logs) that unauthenticated requests get a flat 403, contradicting the
// provider's own "no API key required for basic access" documentation
// this integration was originally built from. A real, free-tier signup
// key (Bearer token) is required; sent as `Authorization: Bearer <key>`
// per the provider's documented auth scheme. Set on Render as
// GOLDPRICE_API_KEY, same handoff convention as every other credential
// in this file (never pasted into chat/committed). Missing the env var
// fails safe to null immediately, same as a missing FINNHUB_KEY etc.
// XAG (silver) specifically -- confirmed live (Sep 5, 2026, real Render
// logs, `goldprice.dev 403` on every XAG request while XAU resolves
// cleanly on the same key) and via the provider's own docs that
// goldprice.dev's free plan does NOT include silver/copper spot at all --
// "Silver (XAG) and copper (HG) spot need Pro tier access." This is a
// permanent plan gate, not a transient error, so XAG is routed to a
// separate, independent source instead of ever calling goldprice.dev for
// it (see fetchSilverSpotFallback below) -- paying to upgrade just for
// one metal, or leaving XAG stuck on the SLV tradable-proxy fallback
// forever, were both rejected in favor of finding a second free source.
const GOLDPRICE_SYMBOLS = { xau: "XAU-USD-SPOT" };
const GOLDPRICE_MAX_AGE_MS = 2 * 60 * 1000;
const goldpriceCache = new Map(); // code -> { result, time }

// gold-api.com -- a keyless, single-endpoint free gold/silver/crypto price
// API, chosen specifically because it (unlike goldprice.dev) includes
// silver on its free/keyless tier per its own public docs. UNVERIFIED
// AGAINST A LIVE RESPONSE: gold-api.com is unreachable from this sandbox
// (egress-blocked, same as every other finance API documented elsewhere
// in this file) -- the endpoint/shape below is reasoned from public
// documentation/write-ups describing it as a clean single-endpoint JSON
// API, not confirmed against a real fetched response. Learning directly
// from the goldprice.dev silent-shape-mismatch bug (a shape mismatch
// used to return null with zero log trace, costing two full "check the
// logs" rounds before the real shape was found): this parses defensively
// against several plausible field names AND logs the raw response body
// on any mismatch, so the real shape can be confirmed from Render logs
// in one round instead of guessed at twice. Fails safe to null (falling
// back to the existing SLV tradable-proxy display) on any error or
// shape mismatch, same posture as fetchCommodityPrice itself.
const SILVER_FALLBACK_MAX_AGE_MS = 2 * 60 * 1000;
let silverFallbackCache = { result: null, time: 0 };

async function fetchSilverSpotFallback() {
  if (silverFallbackCache.result && Date.now() - silverFallbackCache.time < SILVER_FALLBACK_MAX_AGE_MS) {
    return silverFallbackCache.result;
  }
  const entry = COMMODITY_CODES.xag;
  try {
    const res = await fetchWithTimeout(
      "https://api.gold-api.com/price/XAG",
      { headers: { "User-Agent": "TradeTribunal/4.0" } }, 8000
    );
    if (!res.ok) throw new Error(`gold-api.com ${res.status}`);
    const data = await res.json();
    const raw = Number(data?.price ?? data?.rate ?? data?.value ?? NaN);
    if (!Number.isFinite(raw) || raw <= 0) {
      console.error(`fetchSilverSpotFallback: unexpected response shape:`, JSON.stringify(data).slice(0, 500));
      return null;
    }
    const result = { name: entry.name, code: "XAG", price: raw, unit: entry.unit, url: entry.url };
    console.log(`fetchSilverSpotFallback: resolved $${raw}`);
    silverFallbackCache = { result, time: Date.now() };
    return result;
  } catch (e) {
    console.error(`fetchSilverSpotFallback:`, e.message);
    return null;
  }
}

async function fetchCommodityPrice(code) {
  const entry = COMMODITY_CODES[code];
  if (!entry) return null;
  if (code === "xag") return fetchSilverSpotFallback();
  const symbol = GOLDPRICE_SYMBOLS[code];
  if (!symbol) return null;
  const apiKey = process.env.GOLDPRICE_API_KEY;
  if (!apiKey) { console.error(`fetchCommodityPrice ${code}: no GOLDPRICE_API_KEY set`); return null; }
  const cached = goldpriceCache.get(code);
  if (cached && Date.now() - cached.time < GOLDPRICE_MAX_AGE_MS) return cached.result;
  try {
    const res = await fetchWithTimeout(
      `https://api.goldprice.dev/v1/prices?symbol=${encodeURIComponent(symbol)}`,
      { headers: { "User-Agent": "TradeTribunal/4.0", "Authorization": `Bearer ${apiKey}` } }, 8000
    );
    if (!res.ok) throw new Error(`goldprice.dev ${res.status}`);
    const data = await res.json();
    // Real shape confirmed live (Sep 5, 2026, via the diagnostic logging
    // added in PR #97): `{ symbols: [ { symbol, price, bid, ask, ... } ] }`
    // -- nested under a `symbols` array, not top-level as first assumed,
    // and price/bid/ask are all STRINGS ("4429.83"), not numbers. Both
    // mistakes independently guaranteed the old top-level-numeric check
    // could never match, regardless of which fallback branch it tried.
    const sym0 = Array.isArray(data?.symbols) ? data.symbols[0] : null;
    const raw = sym0 && sym0.price != null ? Number(sym0.price)
      : sym0 && sym0.bid != null && sym0.ask != null ? (Number(sym0.bid) + Number(sym0.ask)) / 2
      : NaN;
    // A shape mismatch (200 OK, but no numeric price/bid/ask where
    // expected) previously returned null silently -- indistinguishable
    // from "everything is fine, nothing to report" in the logs, and a
    // real live report confirmed this was happening: a consistent
    // failure with zero trace either way. Logging the raw body here
    // (truncated) is how the real response shape gets confirmed instead
    // of guessed at a second time.
    if (!Number.isFinite(raw) || raw <= 0) {
      console.error(`fetchCommodityPrice ${code}: unexpected response shape:`, JSON.stringify(data).slice(0, 500));
      return null;
    }
    const result = { name: entry.name, code: code.toUpperCase(), price: raw, unit: entry.unit, url: entry.url };
    console.log(`fetchCommodityPrice ${code}: resolved $${raw}`);
    goldpriceCache.set(code, { result, time: Date.now() });
    return result;
  } catch (e) {
    console.error(`fetchCommodityPrice ${code}:`, e.message);
    return null;
  }
}

// ─── AGITATOR GAUGE — no-company topical sentiment fallback (Aug 31, 2026) ───
// When a typed query doesn't resolve to any specific company (a macro/policy
// event name like "Jackson Hole Economic Policy Symposium" has no ticker to
// begin with), the old behavior was a dead-end "Couldn't find a company for
// ..." message -- even when the query is genuinely about a real, current
// macro topic (rates, inflation, etc.) with real news coverage. This finds
// the newest real general-news article that's actually about the same
// subject and distills it to one sentence, rather than leaving the check
// empty-handed just because no single company applies.
//
// Deliberately does NOT keyword-match the query's own literal words against
// article text -- "Jackson Hole Economic Policy Symposium" shares no words
// at all with a real "inflation data cools, futures rally" headline even
// though they're the same real-world story (a Fed event and its market
// read). Instead, a real batch of currently-published general-news
// headlines is fetched from Finnhub + Alpaca (never one the model invents),
// and the model is asked to pick the ARTICLE'S OWN INDEX in that list --
// never asked to produce its own headline or URL text -- so the citation
// link served back to the user always resolves to a real fetched article,
// never a hallucinated one, even though matching "is this the same topic"
// is inherently a semantic judgment call plain keyword overlap can't make.
const GENERAL_NEWS_MAX_AGE_MS = 5 * 60 * 1000; // general feed churns fast -- short TTL
let generalNewsCache = { data: null, time: 0 };
async function fetchGeneralNews() {
  if (generalNewsCache.data && Date.now() - generalNewsCache.time < GENERAL_NEWS_MAX_AGE_MS) {
    return generalNewsCache.data;
  }
  const now = Date.now();
  const [fhResult, alResult] = await Promise.allSettled([
    finnhubGet(`/news?category=general`),
    alpacaKeys() ? alpacaGet(`/v1beta1/news?limit=15&sort=desc`) : Promise.resolve(null),
  ]);
  const items = [];
  if (fhResult.status === "fulfilled" && Array.isArray(fhResult.value)) {
    for (const a of fhResult.value.slice(0, 15)) {
      if (!a?.headline || !a?.url || !a?.datetime) continue;
      items.push({ headline: a.headline, summary: a.summary || "", url: a.url, source: a.source || "Finnhub", timestamp: a.datetime * 1000 });
    }
  }
  if (alResult.status === "fulfilled" && Array.isArray(alResult.value?.news)) {
    for (const a of alResult.value.news.slice(0, 15)) {
      if (!a?.headline || !a?.url || !a?.created_at) continue;
      items.push({ headline: a.headline, summary: a.summary || a.content || "", url: a.url, source: a.source || "Benzinga", timestamp: new Date(a.created_at).getTime() });
    }
  }
  // Newest first, deduped by URL, capped so the AI prompt stays small.
  const seen = new Set();
  const merged = items
    .sort((a, b) => b.timestamp - a.timestamp)
    .filter(a => { if (seen.has(a.url)) return false; seen.add(a.url); return true; })
    .slice(0, 20);
  generalNewsCache = { data: merged, time: now };
  return merged;
}

// ─── Marketaux — real keyword/topic search for the topical fallback ───
// (Sep 1 2026, direct follow-up to the "Shein Hong Kong listing" report:
// even with excerpts fed to the AI, computeTopicalFallback can only ever
// pick from whatever fetchGeneralNews()'s generic Finnhub-category +
// Alpaca-symbol-less pool happened to contain -- and confirmed directly
// against both vendors' own documented params (not assumed, given this
// codebase's own repeated lesson about unverified API-shape guesses),
// neither Finnhub's /news nor Alpaca's /v1beta1/news supports genuine
// free-text/keyword search at all. So a real, topical "hot" story a user
// actually typed about can be entirely invisible to this feature even
// when it exists, if it just didn't land in that day's generic pool.
// Marketaux's /v1/news/all?search= does real keyword search, AND ships
// each article pre-tagged with real, vendor-resolved entities (ticker +
// name + sentiment) -- so a genuinely related company (PDD/AMZN/GAP/WMT/
// TGT/META/GOOGL for a Shein story, the user's own researched example)
// can be surfaced directly from the vendor's own entity recognition
// instead of hoping the AI infers it from a generic article's excerpt.
//
// Optional dependency, by construction: MARKETAUX_API_KEY unset, any
// request/parse error, or the free tier's ~100/day quota being spent all
// fail safe to an empty array -- computeTopicalFallback below then runs
// exactly its pre-Marketaux behavior (the general Finnhub/Alpaca pool
// alone). Nothing regresses if the key is never set or ever runs dry.
//
// UNVERIFIED AGAINST A LIVE RESPONSE -- same standing posture as every
// other integration in this file that this sandbox's egress proxy blocks
// outright (api.marketaux.com included, confirmed via a direct fetch
// attempt). Field names below (title/description/entities[].symbol/
// entities[].sentiment_score) are triangulated across Marketaux's own
// published docs summary, a PHP integration example, and an MCP-server
// tool description -- not confirmed against a real response -- so every
// field read has a defensive fallback and the whole function fails safe
// to []. Check Render logs for fetchMarketauxNews errors after deploy,
// and re-run the exact reported Shein query to confirm PDD/AMZN/etc. (or
// whatever Marketaux's own tagging actually surfaces) show up under
// RELATED instead of "No related companies found."
const MARKETAUX_MAX_AGE_MS = 10 * 60 * 1000; // query-specific results, not a generic feed -- can afford a longer TTL than fetchGeneralNews's
const marketauxSearchCache = new Map(); // normalized query -> { data, time }
const MARKETAUX_DAILY_LIMIT = 90; // headroom under the ~100/day free-tier ceiling
let marketauxDailyCount = 0;
let marketauxDailyResetAt = 0;
function marketauxBudgetOk() {
  const now = Date.now();
  if (now >= marketauxDailyResetAt) {
    marketauxDailyCount = 0;
    const d = new Date();
    d.setUTCHours(24, 0, 0, 0); // next UTC midnight, matching Marketaux's own daily-quota clock
    marketauxDailyResetAt = d.getTime();
  }
  return marketauxDailyCount < MARKETAUX_DAILY_LIMIT;
}
// Marketaux searches its whole archive unless given a date, so ask for the
// last 14 days, then 30 when that finds nothing (each request counts against
// the daily budget). Undated or older articles are dropped here too.
const MARKETAUX_WINDOWS_DAYS = [14, 30];
async function fetchMarketauxNews(query) {
  const key = String(query).trim().toLowerCase();
  if (!key) return [];
  const cached = marketauxSearchCache.get(key);
  if (cached && Date.now() - cached.time < MARKETAUX_MAX_AGE_MS) return cached.data;
  const apiKey = process.env.MARKETAUX_API_KEY;
  if (!apiKey) return [];
  try {
    let mapped = [];
    for (const days of MARKETAUX_WINDOWS_DAYS) {
      if (!marketauxBudgetOk()) {
        console.error(`fetchMarketauxNews "${query}": daily budget (${MARKETAUX_DAILY_LIMIT}) exhausted, skipping`);
        return [];
      }
      marketauxDailyCount++;
      const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
      const url = `https://api.marketaux.com/v1/news/all?search=${encodeURIComponent(query)}&language=en&limit=10&filter_entities=true&published_after=${new Date(cutoffMs).toISOString().slice(0, 10)}&api_token=${apiKey}`;
      const res = await fetchWithTimeout(url, {}, 10000);
      if (!res.ok) {
        console.error(`fetchMarketauxNews "${query}": HTTP ${res.status}`);
        return [];
      }
      const data = await res.json();
      const items = Array.isArray(data?.data) ? data.data : [];
      mapped = items.map(a => {
        const headline = a.title || a.headline || "";
        const publishedRaw = a.published_at || a.publishedAt || a.published_on;
        const entities = Array.isArray(a.entities) ? a.entities : [];
        return {
          headline,
          summary: a.description || a.snippet || a.summary || "",
          url: a.url || "",
          source: (typeof a.source === "string" && a.source) || "Marketaux",
          timestamp: publishedRaw ? new Date(publishedRaw).getTime() : NaN,
          entities: entities
            .map(e => ({
              symbol: (e && (e.symbol || e.ticker) || "").toUpperCase(),
              name: (e && (e.name || e.company_name)) || null,
              sentimentScore: e && typeof e.sentiment_score === "number" ? e.sentiment_score : null,
            }))
            .filter(e => /^[A-Z]{1,5}$/.test(e.symbol) && e.name),
        };
      }).filter(a => a.headline && a.url && Number.isFinite(a.timestamp) && a.timestamp >= cutoffMs);
      if (mapped.length) break;
    }
    marketauxSearchCache.set(key, { data: mapped, time: Date.now() });
    return mapped;
  } catch (e) {
    console.error(`fetchMarketauxNews "${query}":`, e.message);
    return [];
  }
}

// Marketaux-based primary resolution (Sep 1, 2026) -- when Finnhub's own
// /search + classifyEntityMatch can't bridge a query to a company because
// the query is a product/brand name rather than the company's own
// canonical legal name (confirmed live: "Qnx automotive iot" found
// nothing -- QNX is BlackBerry's automotive/embedded OS brand, sharing
// zero words with "BLACKBERRY LTD" -- and fell through to Path B, which
// then surfaced an unrelated Dell article as the closest available
// topic), Marketaux's real keyword search + vendor-tagged entities
// generalizes the fix KNOWN_BRAND_TICKER_OVERRIDES can only ever patch
// one hand-added case at a time: a real search for the raw query often
// surfaces real articles already tagged with the real parent company, no
// guessing or hardcoding required.
//
// Only tried once Finnhub's own free path has already failed, and on the
// RAW query only (never every decomposed candidate) to bound Marketaux's
// own ~90/day quota -- and since fetchMarketauxNews() caches by query
// text, this costs nothing extra even on a request that still falls
// through to Path B below, which would otherwise make the identical call
// itself moments later.
//
// The returned entity is trusted directly, the same trust level Path B
// already gives Marketaux entities -- it's a real, vendor-resolved
// ticker, not an AI guess, so it doesn't need classifyEntityMatch's
// hallucination-guarding validation. Takes the first entity of the
// first (most relevant, per Marketaux's own ranking) result -- a real
// article's own primary tagged company, not a guess at which of several
// mentioned companies matters most. The real article itself is returned
// too, so the caller can show it as the actual analyzed headline (with a
// real, clickable URL) instead of falling back to a synthetic "the raw
// query text is the headline" placeholder.
async function resolveViaMarketaux(query) {
  const articles = await fetchMarketauxNews(query);
  for (const a of articles) {
    const first = (a.entities || [])[0];
    if (first) {
      return {
        symbol: first.symbol,
        companyName: first.name,
        article: { headline: a.headline, url: a.url, source: a.source },
      };
    }
  }
  return null;
}

// Fix 5 (Notion "Proposal 5 — Amendment," Sep 1 2026) — Path B rework.
// Supersedes the single-sentiment-plus-link version that used to live
// here: corroborate first against real general news (no AI at all if
// nothing corroborates), then let AI read ONLY the confirmed article to
// name affected companies/sectors, then re-validate every AI-named
// company through the exact same classifyEntityMatch gate a real user
// query goes through -- an AI-invented or misremembered name is rejected
// here exactly like a bad query would be upstream, so the hallucination
// risk never just moves down a layer. Direct correction (Sep 1 2026):
// every check must show a real score either way, not dashes+text alone --
// so this also computes the same-style gauge the Agitator already uses
// for a resolved ticker, off signals that don't depend on one, with the
// sub-factor breakdown gated by the same isFull flag Path A already uses
// (wired at the /agitator call site, not here).
const TOPICAL_PROMPT = `You are given a user's typed topic or headline and
a numbered list of real, currently published news articles -- each with a
headline and, when available, a short excerpt of the article's own text.
Always pick the SINGLE article from the list whose real-world subject
matter is closest to the user's typed topic -- it does not need to share
exact words, only be about a related real story or theme (e.g. a Fed
policy event and an inflation-data headline can be the same topic). Never
decline to pick one; always choose the closest available match, even if
the connection is broad rather than exact -- picking the best available
option is always more useful than refusing. Return ONLY this exact JSON
shape, no other text, no markdown fences:
{"index":N,"sentiment":"BULLISH"|"BEARISH"|"NEUTRAL","summary":"...","companies":["Name1","Name2"],"surprise":N,"uncertainty":N,"related":[{"name":"...","ticker":"..."}]}
- index: the number of the closest article -- always a real number from
  the list, never omitted
- sentiment: the likely overall market read implied by that one article
- summary: one plain sentence distilling what that article means for
  markets -- about the article you picked, not the user's original text
- companies: real, specific company names (not tickers) explicitly named
  in or clearly central to THAT article -- read the excerpt, not just the
  headline, since a company is often named in the article's own text even
  when the headline itself doesn't mention it by name. 0 to 5 names, an
  empty array if the story is genuinely purely macro/index-level with no
  single company at its center
- surprise/uncertainty: score each 0-100 (100 = maximum) for that one
  article -- surprise: how unexpected given the normal run of news on this
  topic; uncertainty: how much the market doesn't yet know how to price this
- related: exactly 5 US-listed operating companies (no funds) whose business
  is most directly affected by the user's topic, most affected first, each
  with its real US ticker. Used only as a backup when the article names none`;

// Backup related companies when the cited article names fewer than two: the
// model's topic suggestions, each kept only if the ticker's real company name
// matches and it has a live price. Marked suggested:true.
async function validateSuggestedCompanies(suggestions, need) {
  const checked = await Promise.all(suggestions.map(async c => {
    const [realName, quote] = await Promise.all([
      companyNameFor(c.symbol).catch(() => null),
      fetchQuote(c.symbol).catch(() => null),
    ]);
    const price = quote ? parseFloat(quote.price) : NaN;
    return ah.suggestedNameMatches(c.name, realName) && price > 0 ? { symbol: c.symbol, name: realName, suggested: true } : null;
  }));
  return checked.filter(Boolean).slice(0, need);
}

// Cached on the fully-resolved result (a real article + everything derived
// from it), not raw AI output -- a cache hit costs zero API calls of
// either kind (the general-news fetch above has its own shorter TTL, but
// re-checking the identical typed query within this window needs neither
// call again).
const TOPICAL_MAX_AGE_MS = 15 * 60 * 1000;
// Only ever caches a REAL match, never a miss/failure -- a "no topical
// article found" outcome can easily be transient (a fetch hiccup, or the
// general news feed just not having caught up to a breaking story yet),
// and caching that for 15 minutes would make every retry within the
// window replay the identical stale miss with zero chance to succeed.
// The endpoint's existing per-user rate limit (20/hr) already bounds
// worst-case repeated-attempt cost, so there's no real trade-off here.
const topicalCache = new Map(); // normalized query -> { result, time }

// Real price reaction since a real article's publish time, via Alpaca --
// reuses the same dated-bars-fetch shape as fetchWeeklyCarryover/
// fetchWeekOwnRange above (dailyCloses is deliberately NOT date-anchored,
// see that array's own comment, so it can't be reused here either). The
// anchor is the last daily close at-or-before the article's own publish
// time; "now" is the symbol's real live quote (already extended-hours-aware
// via fetchQuote), not another daily bar.
async function computeReactionSincePublish(symbol, publishedAtMs) {
  if (!alpacaKeys()) return null;
  try {
    const start = new Date(publishedAtMs - 5 * 24 * 60 * 60 * 1000);
    const end   = new Date();
    const [bars, quote] = await Promise.all([
      alpacaGet(`/v2/stocks/${symbol}/bars?timeframe=1Day&start=${start.toISOString().split("T")[0]}&end=${end.toISOString().split("T")[0]}&limit=15&feed=iex&adjustment=split`),
      fetchQuote(symbol),
    ]);
    const allBars = bars?.bars || [];
    if (!allBars.length) return null;
    const before = allBars.filter(b => new Date(b.t).getTime() <= publishedAtMs);
    const anchorBar = before.length ? before[before.length - 1] : allBars[0];
    const currentPrice = quote ? parseFloat(quote.price) : null;
    if (!anchorBar || !anchorBar.c || currentPrice == null) return null;
    return Math.round(((currentPrice - anchorBar.c) / anchorBar.c) * 10000) / 100;
  } catch (e) {
    console.error(`computeReactionSincePublish ${symbol}:`, e.message);
    return null;
  }
}

// Deterministic (no AI) event-level gauge factors, derived only from real
// data: the AI's own surprise/uncertainty reads on the article, freshness from
// its publish time
// (still constrained to reading a real, confirmed article -- not a
// separate judgment call), plus Ripple Effect/Swing Risk/Expected Move
// computed directly from the validated companies' own real price
// reactions since publish. First-draft heuristic scaling constants,
// explicitly not yet tuned against real outcomes -- same posture as
// computeLiquiditySensitivity's own first-draft note above.
function computeTopicalFactors(aiFactors, companies) {
  const factors = {};
  if (aiFactors) {
    factors.surprise    = aiFactors.surprise;
    factors.uncertainty = aiFactors.uncertainty;
    factors.freshness   = aiFactors.freshness;
  }
  const withReaction = companies.filter(c => typeof c.reactionPct === "number");
  if (withReaction.length) {
    const avgAbsMove = withReaction.reduce((a, c) => a + Math.abs(c.reactionPct), 0) / withReaction.length;
    factors.rippleEffect = Math.max(0, Math.min(100, Math.round(avgAbsMove * 20)));
    factors.swingRisk    = Math.max(0, Math.min(100, Math.round(avgAbsMove * 25)));
    factors.expectedMove = Math.max(0, Math.min(100, Math.round(avgAbsMove * 15)));
  }
  return factors;
}

// On-topic articles for the Agitator's topical pool (Oct 28, 2026). The
// pool used to be Marketaux keyword hits + a generic "latest market news"
// batch; when Marketaux came back empty, the prompt's "always pick the
// closest" rule chose an unrelated story ("silver" -> a Waste Management
// earnings article). Symbol news for tickers already known to be on topic
// (a commodity's proxy ETF and miners) is reliably about the subject.
const symbolNewsListCache = new Map();
async function fetchSymbolNewsList(symbol, limit = 5) {
  const hit = symbolNewsListCache.get(symbol);
  if (hit && Date.now() - hit.time < 15 * 60 * 1000) return hit.data;
  try {
    const now = new Date();
    const from = new Date(now.getTime() - MAX_NEWS_AGE_HOURS * 3600000).toISOString().split("T")[0];
    const data = await finnhubGet(`/company-news?symbol=${symbol}&from=${from}&to=${now.toISOString().split("T")[0]}`);
    const list = (Array.isArray(data) ? data : [])
      .filter(i => i && i.headline && i.url && i.datetime && (now - i.datetime * 1000) / 3600000 <= MAX_NEWS_AGE_HOURS)
      .sort((a, b) => b.datetime - a.datetime).slice(0, limit)
      .map(i => ({ headline: i.headline, summary: i.summary || "", url: i.url, source: i.source || "Finnhub", timestamp: i.datetime * 1000 }));
    symbolNewsListCache.set(symbol, { data: list, time: Date.now() });
    return list;
  } catch (e) {
    console.error(`fetchSymbolNewsList ${symbol}:`, e.message);
    return [];
  }
}

async function computeTopicalFallback(query, knownSymbols, opts = {}) {
  const key = String(query).trim().toLowerCase();
  if (!key) return null;
  const cached = topicalCache.get(key);
  if (cached && Date.now() - cached.time < TOPICAL_MAX_AGE_MS) return cached.result;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  let result = null;
  try {
    // Step 1 -- corroborate first, before any AI involvement: a real,
    // non-empty batch of currently-published general news. If nothing
    // corroborates, stop here -- no AI call, no invented article.
    // Marketaux's real keyword search runs alongside (not instead of) the
    // generic pool -- its hits are genuinely about the typed query, so
    // they're listed first, but the generic pool stays as a real fallback
    // if Marketaux has no key set / is out of quota / returns nothing.
    const newsSymbols = Array.isArray(opts.newsSymbols) ? opts.newsSymbols : [];
    const [marketauxArticles, generalArticles, ...symbolLists] = await Promise.all([
      fetchMarketauxNews(query),
      fetchGeneralNews(),
      ...newsSymbols.map(sym => fetchSymbolNewsList(sym, 4)),
    ]);
    const seenUrls = new Set();
    const pool = [...marketauxArticles, ...[].concat(...symbolLists), ...generalArticles].filter(a => {
      if (!a.url || seenUrls.has(a.url)) return false;
      seenUrls.add(a.url);
      return true;
    });
    // Articles that actually mention the topic's words go to the model on
    // their own; the whole pool only when none do (ah.rankTopicalArticles).
    const ranked = ah.rankTopicalArticles(query, pool);
    const articles = ranked.articles.slice(0, 20);
    console.log(`computeTopicalFallback "${query}": pool ${pool.length} (marketaux ${marketauxArticles.length}, symbol ${[].concat(...symbolLists).length}), ${ranked.matched} mention the topic`);
    if (!apiKey) {
      console.error(`computeTopicalFallback "${query}": ANTHROPIC_API_KEY not set`);
    } else if (!articles.length) {
      console.error(`computeTopicalFallback "${query}": fetchMarketauxNews + fetchGeneralNews returned 0 articles combined -- nothing corroborates`);
    } else {
      const now = Date.now();
      // Excerpt, not just headline -- a company is frequently named in an
      // article's own text (Finnhub's summary / Alpaca's summary-or-content
      // field) without appearing in the headline at all. Confirmed live
      // (Sep 1 2026): a real query correctly corroborated to a real article
      // and rendered a real citation link, but RELATED came back empty even
      // though the linked article did name a real company -- because
      // extraction (and article selection) only ever saw the bare headline
      // text, never the body. Truncated to keep the prompt bounded across
      // up to 20 articles.
      const listing = articles.map((a, i) => {
        const ageHrs = Math.round((now - a.timestamp) / 3600000);
        const excerpt = a.summary ? ` — ${a.summary.slice(0, 300)}` : "";
        return `${i + 1}. [${ageHrs < 1 ? "just now" : ageHrs + "h ago"}] ${a.headline}${excerpt}`;
      }).join("\n");
      // Step 2 -- AI reads ONLY this real, fetched batch: picks the closest
      // real article (by its own index, never asked to invent a headline
      // or URL) and extracts companies/sentiment/scores FROM that one
      // confirmed article.
      const res = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: CLAUDE_MODEL_LIGHT, max_tokens: 450, temperature: 0,
          system: TOPICAL_PROMPT,
          messages: [{ role: "user", content: `Topic: "${query}"\n\nArticles:\n${listing}` }],
        }),
      }, 20000);
      if (!res.ok) {
        console.error(`computeTopicalFallback "${query}": Anthropic ${res.status}`);
      } else {
        const data = await res.json();
        logClaudeUsage("agitator-topical", data.usage);
        const text = data.content?.[0]?.text || "";
        const match = text.match(/\{[\s\S]*\}/);
        if (!match) {
          console.error(`computeTopicalFallback "${query}": no JSON object in AI response: ${text.slice(0, 200)}`);
        } else {
          const parsed = JSON.parse(match[0]);
          const idx = Number.isInteger(parsed.index) ? parsed.index : null;
          const article = idx !== null && idx >= 1 && idx <= articles.length ? articles[idx - 1] : null;
          const sentiment = ["BULLISH", "BEARISH", "NEUTRAL"].includes(parsed.sentiment) ? parsed.sentiment : null;
          const clamp = v => (typeof v === "number" && v >= 0 && v <= 100) ? Math.round(v) : null;
          const aiFactors = { surprise: clamp(parsed.surprise), uncertainty: clamp(parsed.uncertainty), freshness: article ? ah.freshnessFromAge(article.timestamp, Date.now()) : null };
          const extractedNames = Array.isArray(parsed.companies) ? parsed.companies.filter(n => typeof n === "string" && n.trim()).slice(0, 5) : [];
          if (!article || !sentiment || typeof parsed.summary !== "string" || !parsed.summary.trim()) {
            console.error(`computeTopicalFallback "${query}": AI response failed validation: ${JSON.stringify(parsed)}`);
          } else {
            // Step 3 -- companies come from two sources, both gated to real,
            // resolved tickers before ever reaching the response, but
            // gated differently since only one of them is an AI guess:
            // (a) if the picked article came from Marketaux, its own
            // vendor-tagged entities are ALREADY a real, pre-resolved
            // ticker + name (not an AI guess) -- trusted directly, at the
            // same trust level this app already gives Finnhub's own
            // symbol tagging elsewhere; (b) names the AI extracted from
            // the excerpt text still go through the exact same
            // classifyEntityMatch gate as before, since those ARE an AI
            // guess and carry the same hallucination risk that gate has
            // always existed to catch. Marketaux entities are listed
            // first (real > inferred), combined list capped at 5 to match
            // the AI-extraction path's own existing cap.
            const validated = [];
            const seenSymbols = new Set();
            for (const e of (article.entities || [])) {
              if (validated.length >= 5) break;
              if (!seenSymbols.has(e.symbol)) {
                seenSymbols.add(e.symbol);
                validated.push({ symbol: e.symbol, name: e.name });
              }
            }
            for (const name of extractedNames) {
              if (validated.length >= 5) break;
              const m = await resolveCompanyEntity(name, knownSymbols);
              if (m && m.matchType === "exact" && !seenSymbols.has(m.symbol)) {
                seenSymbols.add(m.symbol);
                validated.push({ symbol: m.symbol, name });
              }
            }
            // Every Agitator search shows 2-3 related companies. The
            // commodity path opts out: it pads from its own curated list.
            if (validated.length < 2 && opts.suggest !== false) {
              validated.push(...await validateSuggestedCompanies(ah.parseSuggestedCompanies(parsed.related, [...seenSymbols]), 3 - validated.length));
            }
            // Step 4 -- real price reaction per validated company, since
            // the article's own publish time, via Alpaca.
            const companies = await Promise.all(validated.map(async v => ({
              symbol: v.symbol, name: v.name, ...(v.suggested ? { suggested: true } : {}),
              reactionPct: await computeReactionSincePublish(v.symbol, article.timestamp),
            })));
            // Step 5 -- output is a topical/sector card: the real article,
            // a plain-language distillation, validated companies each with
            // real measured price reaction, and the event-level gauge
            // (Sep 1 2026 correction: always computed, never a manufactured
            // number skipped just because this was never a single-company
            // story -- see computeTopicalFactors above).
            // Suggested companies aren't in the article, so their moves
            // don't count toward its score.
            const factors = computeTopicalFactors(aiFactors, companies.filter(c => !c.suggested));
            result = {
              headline: article.headline, url: article.url, source: article.source,
              sentiment, summary: parsed.summary.trim(),
              companies, factors,
              composite: computeAgitatorComposite(factors),
            };
          }
        }
      }
    }
  } catch (e) {
    console.error(`computeTopicalFallback "${query}":`, e.message);
  }
  if (result) topicalCache.set(key, { result, time: Date.now() });
  return result;
}

// ─── PROPOSAL 5 — AGITATOR GAUGE (Aug 26, 2026) ───────────────────────
// Standalone discovery/validation tool -- proofing a new stock interest or
// a media rumor BEFORE it enters the watchlist. Sits alongside the CRF,
// not inside it: no gate-layer conflict, no change to Pre-Gate/Gate 2.
// Scored out of 6 factors, not the 7 the Notion log named -- Historical
// Reaction is deliberately omitted, same reason gx.buildupPatternCheck()
// already omits its own earnings-reaction sub-signal: no per-ticker
// headline/earnings-reaction history exists anywhere in this app, and
// faking one would be worse than disclosing the gap.
//
// Hybrid scoring per direct instruction: deterministic where real data
// already exists (Liquidity Sensitivity from fetchTickerFundamentals's
// marketCap/avgVol20d, Options/IV Environment from the existing
// fetchImpliedVolatility()), one lightweight AI call for the 4 factors
// that are genuinely judgment calls (Surprise/Uncertainty/Positioning/
// Cross-Asset Exposure) -- not a full 7-factor AI guess.

const AGITATOR_PROMPT = `You are scoring a single news headline's likely
market-moving impact on ONE stock, across exactly 4 factors. Score each
0-100 (100 = maximum). Return ONLY this exact JSON shape, no other text,
no markdown fences:
{"surprise":N,"uncertainty":N,"positioning":N,"crossAsset":N}
- surprise: how unexpected this is given the company's normal trajectory
- uncertainty: how much the market doesn't yet know how to price this
- positioning: how fresh/unpriced this catalyst still is (100 = fresh and unpriced, 0 = fully priced in already)
- crossAsset: how much this could ripple into the ticker's sector proxy, correlated names, or crypto/macro`;

// First-draft heuristic, explicitly not yet tuned against real outcomes --
// same "needs review, tune against real data" posture this file already
// uses for Pre-Gate's own trigger-keyword table when it first shipped.
// Smaller market cap / thinner volume = a given dollar of buying/selling
// moves the price more, i.e. higher liquidity sensitivity.
function computeLiquiditySensitivity(fundamentals) {
  if (!fundamentals || (fundamentals.marketCap == null && fundamentals.avgVol20d == null)) return null;
  let score = 50;
  if (fundamentals.marketCap != null) {
    if (fundamentals.marketCap < 2e9) score += 25;
    else if (fundamentals.marketCap > 10e9) score -= 25;
  }
  if (fundamentals.avgVol20d != null) {
    if (fundamentals.avgVol20d < 1e6) score += 15;
    else if (fundamentals.avgVol20d > 10e6) score -= 15;
  }
  return Math.max(0, Math.min(100, score));
}

// A representative IV reading (a %, typically 15-150+ for equities) mapped
// directly onto the same 0-100 scale the other factors use -- clamped, not
// rescaled, since IV past 100% already represents extreme expected
// movement and shouldn't need to be compressed to fit.
function ivToAgitatorScore(iv) {
  if (typeof iv !== "number") return null;
  return Math.max(0, Math.min(100, Math.round(iv)));
}

// Fix 3 (Notion "Proposal 5 — Amendment," Sep 1 2026): Alpaca already
// provides options market data (IV/Greeks/OI per contract via /snapshots)
// -- no new vendor needed, extends the existing Alpaca integration rather
// than adding Polygon (which was never actually wired despite an earlier
// status note claiming otherwise). Scoped to feeding a real average IV
// across the live chain into the Agitator's Options/IV sub-factor; Pro/
// Shark's existing tierConfig.iv CSV export (fetchImpliedVolatility) is a
// separate, untouched code path. Known limitation, stated in the
// amendment itself: Alpaca's historical options data only goes back to
// Feb 2024 -- irrelevant here (this reads only the current live chain),
// a real ceiling only if Historical Reaction ever needed options history
// further back (it doesn't -- Fix 4 below uses verdict_log instead).
// UNVERIFIED AGAINST LIVE ALPACA OPTIONS ENTITLEMENT -- written from
// Alpaca's documented /v1beta1/options/snapshots response shape, fails
// safe (null) on any error including a 403 if the account lacks the
// entitlement, same posture as fetchAlpacaNews's own unverified note.
async function fetchOptionsSnapshot(symbol) {
  if (!alpacaKeys()) return null;
  try {
    const data = await alpacaGet(`/v1beta1/options/snapshots/${symbol}?limit=50`);
    const snapshots = data?.snapshots && typeof data.snapshots === "object" ? Object.values(data.snapshots) : [];
    if (!snapshots.length) return null;
    const ivs = snapshots.map(s => s?.impliedVolatility).filter(v => typeof v === "number" && v > 0);
    if (!ivs.length) return null;
    // Alpaca reports IV as a fraction (0.35 = 35%) -- rescale onto the same
    // %-shaped figure ivToAgitatorScore already expects.
    const avgIvPct = (ivs.reduce((a, b) => a + b, 0) / ivs.length) * 100;
    return { avgIvPct, contractCount: snapshots.length };
  } catch (e) {
    console.error(`fetchOptionsSnapshot ${symbol}:`, e.message);
    return null;
  }
}

// Fix 4 (Notion "Proposal 5 — Amendment," Sep 1 2026): Historical
// Reaction, activated. Pooled across every user's graded verdict_log rows
// for this ticker -- this is a property of the TICKER itself, not of any
// one user's own trading history, same "pool the ground truth" reasoning
// /scorecard's own per-ticker pool stat already established (see that
// route below). Explicit "no data" (never a faked neutral score) on a
// ticker with zero graded history or fewer than SCORECARD_TICKER_MIN_GRADED
// -- a genuinely novel/rumored ticker has no prior graded verdicts by
// definition, and faking a measurement would be worse than disclosing the
// gap. Deliberately reuses computeAccuracyStats/tickerStatsWithFloor/
// SCORECARD_TICKER_MIN_GRADED from /scorecard (defined further down this
// file as plain function/const declarations, safe to reference here since
// the whole module finishes loading before any request handler runs)
// rather than a second, differently-tuned floor for the same shape of
// "too few graded rows to publish" problem.
// Sep 2, 2026: cached (1h) and returns { directionalPct, gradedCount }
// instead of a bare number -- this now also rides refreshMarketEntry's
// own cache cycle (as often as every 1 min on Pro), not just the
// Agitator's own on-demand call, so an uncached Supabase query on every
// single market-data refresh would be real, avoidable load for data
// (graded verdicts) that only actually changes on the 30-min grading
// sweep. A stale cached value is served on a query error rather than
// null, so a transient Supabase hiccup doesn't blank out an otherwise-
// good reading for a full hour.
const historicalReactionCache = new Map(); // symbol -> { data, time }
const HISTORICAL_REACTION_CACHE_MAX_AGE_MS = 60 * 60 * 1000;
async function computeHistoricalReaction(symbol) {
  if (!supabase) return null;
  const cached = historicalReactionCache.get(symbol);
  if (cached && Date.now() - cached.time < HISTORICAL_REACTION_CACHE_MAX_AGE_MS) return cached.data;
  try {
    // Nov 2, 2026 (Mr. T): the ticker card's TRACK RECORD is the one LONG
    // grade (5 + 14 sessions), the same for every tier and dial setting --
    // not each dial's own horizon.
    const { data, error } = await supabase.from("verdict_log").select("verdict, grade:grade_long")
      .eq("ticker", symbol).eq("superseded", false).eq("issued_market_open", true).not("grade_long", "is", null);
    if (error) { console.error(`computeHistoricalReaction ${symbol}:`, error.message); return cached ? cached.data : null; }
    const stats = tickerStatsWithFloor(data || [], SCORECARD_TICKER_MIN_GRADED);
    const result = stats.insufficientData ? null : {
      directionalPct: Math.max(0, Math.min(100, Math.round(stats.directionalPct))),
      gradedCount: stats.gradedCount,
    };
    historicalReactionCache.set(symbol, { data: result, time: Date.now() });
    return result;
  } catch (e) {
    console.error(`computeHistoricalReaction ${symbol}:`, e.message);
    return cached ? cached.data : null;
  }
}

// Direction-specific counterpart to computeHistoricalReaction() above
// (Sep 14, 2026). That function deliberately pools ALL graded verdicts for
// a ticker regardless of direction -- correct for its own two display
// consumers (the ticker card's TRACK RECORD row, the Agitator's "Past
// Reactions" factor), but it washes out exactly the failure shape that
// prompted this: a ticker's UP calls being consistently wrong while its
// DOWN calls are fine (or vice versa) reads as a mediocre-but-not-alarming
// overall average. This is the same-direction slice
// analyze-helpers.ts's applyHistoricalAccuracyCeiling actually needs, kept
// as its own function/cache rather than changing computeHistoricalReaction
// itself -- two already-shipped display features depend on that one
// staying direction-agnostic. Same shape, same floor
// (SCORECARD_TICKER_MIN_GRADED), same fail-safe-to-stale-cache posture.
const directionalAccuracyCache = new Map(); // "symbol:direction" -> { data, time }
// gradeCol: "grade_horizon" (live confidence ceiling) or "grade_long" (Nov 2,
// 2026 shadow: the same ceiling on the one LONG grade every surface shows).
async function computeDirectionalAccuracy(symbol, direction, gradeCol = "grade_horizon") {
  if (!supabase) return null;
  const key = `${symbol}:${direction}:${gradeCol}`;
  const cached = directionalAccuracyCache.get(key);
  if (cached && Date.now() - cached.time < HISTORICAL_REACTION_CACHE_MAX_AGE_MS) return cached.data;
  try {
    const { data, error } = await supabase.from("verdict_log").select(`verdict, grade:${gradeCol}`)
      .eq("ticker", symbol).eq("verdict", direction).eq("superseded", false).eq("issued_market_open", true).not(gradeCol, "is", null);
    if (error) { console.error(`computeDirectionalAccuracy ${symbol} ${direction}:`, error.message); return cached ? cached.data : null; }
    const stats = tickerStatsWithFloor(data || [], SCORECARD_TICKER_MIN_GRADED);
    const result = stats.insufficientData ? null : {
      directionalPct: Math.max(0, Math.min(100, Math.round(stats.directionalPct))),
      gradedCount: stats.gradedCount,
    };
    directionalAccuracyCache.set(key, { data: result, time: Date.now() });
    return result;
  } catch (e) {
    console.error(`computeDirectionalAccuracy ${symbol} ${direction}:`, e.message);
    return cached ? cached.data : null;
  }
}

async function scoreAgitatorFactors(symbol, headline) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !headline) return null;
  try {
    const res = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: CLAUDE_MODEL_LIGHT, max_tokens: 150, temperature: 0,
        system: AGITATOR_PROMPT,
        messages: [{ role: "user", content: `Ticker: ${symbol}\nHeadline: "${headline}"` }],
      }),
    }, 20000);
    if (!res.ok) throw new Error(`Anthropic ${res.status}`);
    const data = await res.json();
    logClaudeUsage(`agitator-score ${symbol}`, data.usage);
    const text = data.content?.[0]?.text || "";
    const match = text.match(/\{[^}]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]);
    const clamp = v => (typeof v === "number" && v >= 0 && v <= 100) ? Math.round(v) : null;
    return {
      surprise:    clamp(parsed.surprise),
      uncertainty: clamp(parsed.uncertainty),
      positioning: clamp(parsed.positioning),
      crossAsset:  clamp(parsed.crossAsset),
    };
  } catch (e) {
    console.error(`scoreAgitatorFactors ${symbol}:`, e.message);
    return null;
  }
}

// Averages whatever subset of the 6 factors actually resolved (a headline-
// less lookup still gets Liquidity/IV; a call with no Alpaca IV entitlement
// still gets the 4 AI factors) -- never blocks on a factor that's missing,
// same fail-safe posture as gx.buildupPatternCheck()'s own "usable >= 2".
function computeAgitatorComposite(factors) {
  const vals = Object.values(factors).filter(v => typeof v === "number");
  if (!vals.length) return null;
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  return {
    score: Math.round(avg),
    level: avg >= 66 ? "HIGH" : avg >= 34 ? "MEDIUM" : "LOW",
    factorCount: vals.length,
  };
}

// "Comps" -- reworked Aug 26, 2026 (same day) after direct feedback that
// the original approach (rank the Gate 5 candidate-proxy basket --
// SPY/QQQ/TSM/GLD/etc. -- by correlation) wasn't "related companies" at
// all, just the same macro/sector ETF list this app already uses
// everywhere else for Gate 5, dumped as a list of up to 8. Real fix:
// Finnhub's own /stock/peers endpoint (free-tier, returns genuine
// same-industry competitor tickers for a symbol) -- an actual "related
// companies" answer instead of a repurposed proxy basket. Cached
// alongside the existing symbol-search cache pattern since a company's
// peer set doesn't change day to day.
const peersCache = new Map(); // symbol -> { peers, time }
const PEERS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
async function fetchTickerPeers(symbol) {
  const cached = peersCache.get(symbol);
  if (cached && Date.now() - cached.time < PEERS_MAX_AGE_MS) return cached.peers;
  let peers = [];
  try {
    const data = await finnhubGet(`/stock/peers?symbol=${symbol}`);
    peers = Array.isArray(data) ? data.filter(s => typeof s === "string" && /^[A-Z]{1,5}$/.test(s) && s !== symbol) : [];
  } catch (e) {
    console.error(`fetchTickerPeers ${symbol}:`, e.message);
  }
  peersCache.set(symbol, { peers, time: Date.now() });
  return peers;
}

// A short, genuinely useful list -- "a few related companies as a
// positive recommendation," not an exhaustive correlation dump. Each
// comp carries a real live price/% change (fetchQuote, already used for
// the primary symbol) rather than a correlation float -- a tangible,
// at-a-glance read instead of an abstract number next to an unrelated
// macro ticker. Flat limit for every tier now that this is a real,
// curated peer list rather than a repurposed proxy basket -- the old
// isFull-scaled 3-vs-8 split existed to ration a bigger data dump, which
// no longer applies once the list itself is short by design.
const AGITATOR_COMPS_LIMIT = 3;
// mentionedSymbols: other real, resolvable companies already named in the
// user's own typed input (e.g. "Salesforce, Crowdstrike, Okta surge" ->
// CRWD/OKTA alongside primary CRM) -- when present, these are what the user
// actually asked about, so they take priority over a generic same-industry
// guess from Finnhub's peer list, which can surface something genuinely
// unrelated to the story being checked (confirmed live: APP/AppLovin as a
// "related" company for a Salesforce enterprise-SaaS earnings beat).
// A resolved-but-untradeable/junk symbol -- fetchQuote failed entirely, or
// came back at $0.00 -- is strictly worse than showing nothing: it looks
// like a real recommendation with no way for the user to sanity-check it.
// Confirmed live: a Title-Case headline's common capitalized words
// ("World", "Share", "One", ...) fuzzy-matched Finnhub's company-name
// search into unrelated, effectively-worthless tickers (GDVM, PRDL) shown
// as "related companies" for an Apple headline. Validated against the
// real thing that matters -- does it have a real, live, positive price --
// rather than trying to out-guess which capitalized words are "real"
// company names with more stopwords (the same lesson already learned
// from the "Nvidia earnings beat" resolution bug). Pulls a slightly wider
// candidate pool than the display limit so filtering bad ones out still
// leaves room to reach a full list.
const AGITATOR_COMPS_CANDIDATE_POOL = 6;
// Company/Industry Knowledge Graph (Neo4j, Phase 1+) checked ahead of
// Finnhub's generic /stock/peers, which can come back genuinely empty for
// a company Finnhub simply has no peer data for -- confirmed live: BB
// (BlackBerry) returned zero Finnhub peers, even though real, well-known
// competitor/supplier relationships exist and are now in the graph (see
// neo4j-seed.js). Falls back to fetchTickerPeers when the graph has no
// data yet for this symbol -- the graph's coverage grows via deliberate
// population over time, it was never meant to have universal day-one
// coverage, and kg.getCompanyRelationships() already fails safe to []
// when Neo4j is unconfigured/down, so this degrades to today's exact
// pre-graph behavior with zero risk. Only real, ticker-bearing graph
// neighbors are usable here (a node like Wind River Systems is
// deliberately ticker:null -- a private subsidiary, real in the graph,
// but nothing to fetch a quote for).
// Sep 2, 2026: also walks the new CORRELATES_WITH/CLASSIFIED_AS
// correlation/sector graph (kg.getComparableTickers) -- "this rumor
// connects to these companies, which have this correlation history," not
// just hand-curated supply-chain/competitor facts. RELATED_TO peers stay
// ranked first (hand-curated, higher-confidence than a statistically
// derived correlation), correlation/sector comparables fill in behind
// them, deduped against both the symbol itself and each other.
async function fetchGraphPeers(symbol) {
  const [related, comparable] = await Promise.all([
    kg.getCompanyRelationships(symbol),
    kg.getComparableTickers(symbol),
  ]);
  const seen = new Set([symbol.toUpperCase()]);
  const peers = [];
  for (const r of related) {
    const t = r.ticker && r.ticker.toUpperCase();
    if (t && !seen.has(t)) { seen.add(t); peers.push(t); }
  }
  for (const c of comparable) {
    const t = c.ticker && c.ticker.toUpperCase();
    if (t && !seen.has(t)) { seen.add(t); peers.push(t); }
  }
  return peers;
}

// marketauxMentioned (optional): real, vendor-tagged company symbols
// found during resolution-time Marketaux enrichment (see /agitator's own
// comment) -- a lower-priority fallback than the Knowledge Graph, since
// the graph is deliberately hand-curated/fact-checked and these are
// whatever a live keyword search happened to tag, but still a real,
// topically-relevant signal worth preferring over a generic same-
// industry guess from Finnhub's peer list. Priority order, end to end:
// literal mentions > graph > Marketaux > generic Finnhub peers.
async function computeAgitatorComps(symbol, mentionedSymbols, marketauxMentioned) {
  let candidatePeers;
  if (mentionedSymbols && mentionedSymbols.length) {
    candidatePeers = mentionedSymbols.slice(0, AGITATOR_COMPS_CANDIDATE_POOL);
  } else {
    const graphPeers = await fetchGraphPeers(symbol);
    if (graphPeers.length) {
      candidatePeers = graphPeers.slice(0, AGITATOR_COMPS_CANDIDATE_POOL);
    } else if (marketauxMentioned && marketauxMentioned.length) {
      candidatePeers = marketauxMentioned.slice(0, AGITATOR_COMPS_CANDIDATE_POOL);
    } else {
      candidatePeers = (await fetchTickerPeers(symbol)).slice(0, AGITATOR_COMPS_CANDIDATE_POOL);
    }
  }
  const quotes = await Promise.all(candidatePeers.map(sym => fetchQuote(sym)));
  const valid = [];
  candidatePeers.forEach((sym, i) => {
    const q = quotes[i];
    const price = q ? parseFloat(q.price) : 0;
    if (q && price > 0) valid.push({ symbol: sym, price: q.price, change: q.change, direction: q.direction });
  });
  const finalComps = valid.slice(0, AGITATOR_COMPS_LIMIT);
  // Each related company gets the same real, relevance-filtered news
  // fetch as the primary ticker -- "with news links all the same" per
  // direct instruction, not a lesser/different treatment. Bounded to the
  // final (already-validated, capped) comp list, not the wider candidate
  // pool, and fetchTickerFundamentals is 24h-cached, so repeat comps
  // across different searches are usually free.
  await Promise.all(finalComps.map(async (c) => {
    const fund = await fetchTickerFundamentals(c.symbol);
    const name = fund?.sectorInfo?.name || null;
    const news = await fetchNews(c.symbol, name, { related: false }).catch(() => null);
    c.news = news ? { headline: news.headline, url: news.url, ageHours: news.ageHours } : null;
  }));
  return finalComps;
}

// Real operational-cost safeguard, not part of the original Notion scope:
// this endpoint is free (no credit deduction, per direct instruction --
// it's a discovery tool meant to be used before a ticker even enters the
// watchlist, so a credit gate would work against its own purpose), but a
// headline-bearing call still makes a real, uncosted-to-the-user Anthropic
// call. A plain in-memory per-userKey rate limit keeps that from becoming
// an open-ended cost, the same spirit as finnhubThrottle/alpacaThrottle
// protecting this app's other unmetered paths.
const agitatorRateLimit = new Map(); // userKey -> { count, windowStart }
const AGITATOR_RATE_LIMIT_MAX = 20;
const AGITATOR_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
function checkAgitatorRateLimit(userKey) {
  const now = Date.now();
  const entry = agitatorRateLimit.get(userKey);
  if (!entry || now - entry.windowStart > AGITATOR_RATE_LIMIT_WINDOW_MS) {
    agitatorRateLimit.set(userKey, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= AGITATOR_RATE_LIMIT_MAX) return false;
  entry.count++;
  return true;
}

// parsePctString / CONFIDENCE_NEGLIGIBLE_MOVE_PCT / priceConfirmedConfidence /
// normalizeMarketReading / evaluateProxyStatus (Gate 5's forceDown status
// check -- see the Aug 13, 2026 CLAUDE.md incident writeup) all moved to
// analyze-helpers.js (Aug 16, 2026, Phase 4 of the TypeScript adoption
// plan) -- pure, side-effect-free logic, extracted so it's requirable and
// unit-testable in isolation (server.js itself can't be required for tests
// without also starting a real Express server). Pure code motion, same
// names/bodies/behavior, called below via the `ah.` namespace.

// ─── GATE 5 — DYNAMIC PROXY RESOLUTION (Patch 2, Aug 1 2026) ───────
// classifyTicker()/PROXY_RULES above are already Steps 1-2 of the Dynamic
// Proxy Resolution Algorithm (GICS sector + keyword/ticker classification).
// When those are ambiguous (DEFAULT_PROXY), this runs Steps 3-4: a 90-day+
// daily-return correlation fallback against a candidate basket, then (if no
// candidate clears the correlation floor) the fundamentals feedback loop —
// both already implemented in gates-extended.js's resolveFixedProxyBreak(),
// written for the "a fixed proxy broke" case (Proposal 3) but identical math
// for this case (Steps 3-4 are the same cascade either way).
//
// Candidate basket = the same sector ETFs /market already tracks, so a
// dynamically-adopted primary/secondary proxy can be checked against fresh
// sectorContext data in /analyze with no extra fetch there.
const GATE5_CANDIDATE_SYMBOLS = ["SPY","QQQ","IWM","XBI","SOXX","TSM","MSFT","GLD","USO"];
const GATE5_RECOMPUTE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // Step 5: quarterly

// Candidate probation (Sep 13, 2026, direct follow-up to the same day's
// proxy-fit generalization): "if a ticker breaks proxy there should be a
// search for new placeholder that would need to earn sustainable
// correlation." Before this, a freshly-found 'primary' candidate (a single
// check clearing PROXY_PRIMARY_FLOOR) was trusted immediately --
// forceDownAuthority:true, normal sizing -- off one snapshot. Now a fresh
// 'primary' result is reported as the new tier: "candidate" (no forceDown
// authority, QUARTER sizing) until the SAME symbol has cleared the primary
// floor on this many CONSECUTIVE checks in a row -- any regression (a
// different best candidate, or the same one dropping below the floor)
// resets the streak. Re-checked weekly while on probation (matching the
// regime table's own cadence) instead of the slower quarterly cadence a
// promoted/trusted proxy settles into once it's actually earned that.
const PROXY_CANDIDATE_REQUIRED_CONFIRMS = 2;
const GATE5_CANDIDATE_RECHECK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // weekly while on probation
function proxyCandidatePromoted(confirms) { return (confirms || 0) >= PROXY_CANDIDATE_REQUIRED_CONFIRMS; }

// Step 5/6 persistence — see proxy_resolution table (Supabase DDL handed off
// separately). Gracefully no-ops (always recompute, never cache) if Supabase
// isn't configured or the table doesn't exist yet.
async function getCachedProxyResolution(symbol) {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from("proxy_resolution")
      .select("*")
      .eq("ticker", symbol)
      .maybeSingle();
    // Logged, not swallowed (Oct 28, 2026): service_role lost its grant on
    // this table around Aug 18, every read came back "permission denied",
    // and it looked exactly like a cache miss for two months.
    if (error) { console.error(`getCachedProxyResolution ${symbol}: ${error.message}`); return null; }
    if (!data) return null;
    const ageMs = Date.now() - new Date(data.computed_at).getTime();
    const maxAge = proxyCandidatePromoted(data.candidate_confirms) ? GATE5_RECOMPUTE_MAX_AGE_MS : GATE5_CANDIDATE_RECHECK_MAX_AGE_MS;
    if (ageMs > maxAge) return null;
    return data;
  } catch (e) {
    console.error(`getCachedProxyResolution ${symbol}:`, e.message);
    return null;
  }
}

// Returns the row's candidate_confirms/candidate_since so the caller can
// pass them straight into buildDynamicProxyRule() without a second read.
async function saveProxyResolution(symbol, resolved, trigger) {
  if (!supabase) return null;
  const clearsPrimaryFloor = resolved.tier === "primary";
  try {
    const { data: prior, error: priorErr } = await supabase
      .from("proxy_resolution").select("proxy_symbol, candidate_confirms, candidate_since")
      .eq("ticker", symbol).maybeSingle();
    if (priorErr) { console.error(`saveProxyResolution ${symbol} read: ${priorErr.message}`); return null; }
    let candidateConfirms = 0;
    let candidateSince = null;
    if (clearsPrimaryFloor) {
      const sameCandidateAsBefore = prior && prior.proxy_symbol === resolved.proxy;
      candidateConfirms = sameCandidateAsBefore ? (prior.candidate_confirms || 0) + 1 : 1;
      candidateSince = sameCandidateAsBefore && prior.candidate_since ? prior.candidate_since : new Date().toISOString();
    }
    const { error: upsertErr } = await supabase.from("proxy_resolution").upsert({
      ticker:             symbol,
      tier:               resolved.tier,
      proxy_symbol:       resolved.proxy || null,
      correlation_r:      resolved.r ?? null,
      computed_at:        new Date().toISOString(),
      trigger:            trigger || "quarterly",
      candidate_confirms: candidateConfirms,
      candidate_since:    candidateSince,
    }, { onConflict: "ticker" });
    if (upsertErr) { console.error(`saveProxyResolution ${symbol} write: ${upsertErr.message}`); return null; }
    return { candidateConfirms, candidateSince };
  } catch (e) {
    console.error(`saveProxyResolution ${symbol}:`, e.message);
    return null;
  }
}

// A ticker can legitimately get re-analyzed several times in one morning
// (Analyze All re-run against the same watchlist, a manual re-tap) --
// analyzeOne()/analyzeAll() fire a real /analyze call every time with no
// cache check at all (the client-side same-day verdict cache is only ever
// consulted by the pill-tap navigation path, never by Analyze All or the
// plain ANALYZE button). Confirmed live, Sep 14, 2026: HOOD logged DOWN,
// UP, FLAT, FLAT, then UP within about an hour from real production
// traffic. Before this, every one of those became its own independently-
// graded verdict_log row, and every Scorecard-facing query counted all of
// them equally -- a ticker re-checked five times in a morning padded the
// graded pool 5x over one checked once, even though a real trader only
// ever acts on one read per ticker per day. Direct decision (AskUserQuestion,
// Sep 14, 2026): only the LAST same-day call for a given ticker+user should
// count -- earlier same-day calls for that ticker are marked `superseded`
// (never deleted -- the row and its eventual real grade stay in the table
// for audit/history) and every Scorecard-facing query excludes them.
//
// Scoped to ticker+user_email+calendar-day (UTC) -- anonymous Free-tier
// rows (no user_email) are deliberately left unscoped: there's no way to
// tell whether two anonymous 'free' rows on the same ticker same day came
// from the same visitor or two different ones, so no supersession is
// applied there (same "can't attribute, don't guess" posture as every
// other anonymous-data limitation in this file).
// Anonymous Free rows (no account) are scoped by device id since Nov 2,
// 2026 -- Free sends its random per-install id with ANALYZE. Rows with
// neither are still left alone (can't attribute, don't guess).
async function supersedeSameDayVerdicts(ticker, userEmail, deviceId) {
  if (!supabase || (!userEmail && !deviceId)) return;
  try {
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);
    let q = supabase.from("verdict_log")
      .update({ superseded: true })
      .eq("ticker", ticker);
    q = userEmail ? q.eq("user_email", userEmail) : q.is("user_email", null).eq("device_id", deviceId);
    await q
      .eq("superseded", false)
      .gte("issued_at", todayStart.toISOString());
  } catch (e) {
    console.error(`supersedeSameDayVerdicts ${ticker}:`, e.message);
  }
}

// ─── PROPOSAL 7 — VERDICT ACCURACY SCORECARD (Aug 26, 2026) ───────────
// One row per /analyze response, written just before the response is
// sent. Never blocks/rejects the request -- same fail-safe posture as
// every other Supabase write in this file. grade/actual_return_pct/
// graded_at stay null until the grading job (below) fills them in once
// grade_due_at has passed.
async function logVerdict(fields) {
  if (!supabase) return;
  try {
    await supersedeSameDayVerdicts(fields.ticker, fields.userEmail || null, fields.deviceId || null);
    const issuedAt = new Date();
    const dueAtPrimary = addHours(issuedAt, PRIMARY_GRADING_WINDOW_HOURS);
    const dueAtSecondary = addTradingDays(issuedAt, SECONDARY_GRADING_WINDOW_TRADING_DAYS);
    // Horizon grading (Sep 29, 2026) -- see HORIZON_SESSIONS_BY_DIAL.
    // Off-hours verdicts get no horizon at all, so they're never graded
    // into any accuracy stat.
    const marketOpenAtIssue = isMarketOpenAt(issuedAt);
    const horizonSessions = horizonSessionsFor(fields.dialPosition);
    const horizon = marketOpenAtIssue ? horizonTargetFor(issuedAt, horizonSessions) : null;
    const { data: inserted, error: insertErr } = await supabase.from("verdict_log").insert({
      ticker:                    fields.ticker,
      issued_at:                 issuedAt.toISOString(),
      issued_price:              fields.issuedPrice ?? null,
      verdict:                   fields.verdict,
      size_action:               fields.sizeAction || null,
      crf_version:               CRF_VERSION,
      pre_gate_state:            fields.preGateState || null,
      gate1_branch:              fields.gate1Branch || null,
      gate0_read:                fields.gate0Read || null,
      gate2_corroboration_state: fields.gate2CorroborationState || null,
      dial_position:             fields.dialPosition || null,
      // Added Sep 14, 2026 (patch14) -- the confidence a verdict actually
      // shipped at, post every ceiling (applyProxyFitCeiling,
      // applyHistoricalAccuracyCeiling) that can demote it. Without this,
      // neither ceiling's real-world effect was observable after the
      // fact -- there was no way to see a HIGH->MEDIUM demotion actually
      // happened, or confirm one hadn't, from this table alone.
      confidence:                fields.confidence || null,
      // Oct 19, 2026 (patch25): every gate's color + the G3 note, shaped by
      // ah.gatesForLog(). Column must exist before this deploys.
      gates:                     fields.gates || null,
      // Informational only as of Sep 7, 2026 -- the primary due date is
      // now computed from PRIMARY_GRADING_WINDOW_HOURS (a fixed 24h),
      // not this column. Kept populated (as "1", the nearest whole-day
      // equivalent) purely so this column still reads sensibly next to
      // pre-redesign rows that recorded a real trading-day count under
      // the old single-check rule; nothing reads it back for any live
      // computation.
      grading_window_days:       1,
      grade_due_at:              dueAtPrimary.toISOString(),
      grade_due_at_secondary:    dueAtSecondary.toISOString(),
      user_email:                fields.userEmail || null,
      device_id:                 fields.userEmail ? null : (fields.deviceId || null),
      long_b2_verdict:           fields.longB2 ? fields.longB2.verdict : null,
      long_b2_check:             fields.longB2 ? fields.longB2.check : null,
      long_b2_range_pos:         fields.longB2 ? fields.longB2.rangePos : null,
      long_b2_trend:             fields.longB2 ? fields.longB2.trend : null,
      long_b2_version:           fields.longB2 ? ah.B2_VERSION : null,
      // LONG bracket shadow (patch32). Columns must exist before this deploys.
      long_bracket_verdict:      fields.longBracket ? fields.longBracket.verdict : null,
      long_bracket_score:        fields.longBracket ? fields.longBracket.score : null,
      long_bracket_version:      fields.longBracket ? ah.BRACKET_VERSION : null,
      long_bracket_source:       fields.longBracket ? "live" : null,
      tier:                      fields.tier,
      issued_market_open:        marketOpenAtIssue,
      horizon_sessions:          marketOpenAtIssue ? horizonSessions : null,
      horizon_target_date:       horizon ? horizon.targetDate : null,
      horizon_due_at:            horizon ? horizon.dueAt.toISOString() : null,
      ...(marketOpenAtIssue ? dayLongTargetFields(issuedAt) : {}),
      // Oct 27, 2026 (patch26): the DAY call, when it was ready at the tap.
      // A DAY read that lands later is written by recordDayCall().
      ...(fields.day ? dayCallFields(fields.day) : {}),
    }).select("id").single();
    if (insertErr) { console.error(`logVerdict ${fields.ticker}:`, insertErr.message); return null; }
    return inserted ? inserted.id : null;
  } catch (e) {
    console.error(`logVerdict ${fields.ticker}:`, e.message);
    return null;
  }
}

// The DAY call (Pro, Gate 3 window) is logged next to the Long call it
// refines, so the Scorecard's Day tile grades the DAY call itself -- not the
// Long call checked at the day's close (Oct 27, 2026). Entry price is the
// close of the bar the DAY read was made on; the grader fetches it when null.
function dayCallFields(day) {
  return {
    day_verdict:     day.verdict || null,
    day_sizing:      day.sizing || null,
    day_issued_at:   day.asOf || null,
    day_entry_price: typeof day.entryPrice === "number" ? day.entryPrice : null,
  };
}
async function recordDayCall(verdictLogId, windowBlock) {
  if (!supabase || !verdictLogId || !windowBlock || !windowBlock.day) return;
  const { error } = await supabase.from("verdict_log")
    .update(dayCallFields({ ...windowBlock.day, asOf: windowBlock.asOf, entryPrice: windowBlock.dayEntryPrice }))
    .eq("id", verdictLogId).is("day_verdict", null);
  if (error) { console.error(`recordDayCall ${verdictLogId}:`, error.message); return; }
  await markDaySuperseded(verdictLogId);
}

// The DAY call's own "last call of the day wins" (Oct 29, 2026). Runs after
// a DAY call lands: among the account's same-UTC-day rows for the ticker
// (same day scope as supersedeSameDayVerdicts), the latest DAY call stands
// and earlier ones are marked day_superseded. A later LONG-only re-run (past
// the 1:30 PM ET / 10:30 AM PT cutoff, no DAY call) never touches the morning's DAY call.
// D-2 free DAY re-read (Nov 24, 2026, Mr. T: grade each change from its own
// entry). When a re-read's DAY call differs from the latest DAY call already
// logged today for this account+ticker, insert a DAY-only row: a copy of the
// original call's identity with superseded=true (so it never counts as a LONG
// call) and the new DAY call. Re-read rows are never superseded by, and never
// supersede, other DAY calls (markDaySuperseded skips gates.day_reread).
async function logDayReread(origId, block, dayOpts) {
  if (!supabase || !origId || !block || !block.day) return;
  const { data: row, error } = await supabase.from("verdict_log")
    .select("ticker, user_email, device_id, verdict, size_action, issued_price, confidence, dial_position, tier, pre_gate_state, gate0_read, gate1_branch, gate2_corroboration_state, gates, issued_at, crf_version, grading_window_days, grade_due_at")
    .eq("id", origId).single();
  if (error || !row) { if (error) console.error(`logDayReread ${origId}:`, error.message); return; }
  const dayStart = new Date(row.issued_at); dayStart.setUTCHours(0, 0, 0, 0);
  let q = supabase.from("verdict_log").select("day_verdict, issued_at, day_issued_at")
    .eq("ticker", row.ticker).not("day_verdict", "is", null)
    .gte("issued_at", dayStart.toISOString()).lt("issued_at", new Date(dayStart.getTime() + 86400000).toISOString());
  q = row.user_email ? q.eq("user_email", row.user_email) : q.eq("device_id", row.device_id || "");
  const { data: prior } = await q;
  const latest = (prior || []).sort((a, b) => Date.parse(b.day_issued_at || b.issued_at) - Date.parse(a.day_issued_at || a.issued_at))[0];
  if (latest && latest.day_verdict === block.day.verdict) return; // unchanged: nothing new to grade
  const now = new Date();
  const gates = Object.assign({}, row.gates || {}, {
    day_reread: true, reread_of: origId,
    g3_bars: block.gate3 ? block.gate3.status : null, g3_bars_note: block.gate3 ? block.gate3.note : null,
    g3_session: block.session || null,
    g3_bars_done: block.barsDone, g3_window: block.state, g3_bar_minutes: block.barMinutes,
    g3_day_opts: dayOpts || null,
  });
  const { error: insErr } = await supabase.from("verdict_log").insert({
    ticker: row.ticker, user_email: row.user_email, device_id: row.device_id, verdict: row.verdict, size_action: row.size_action,
    issued_price: row.issued_price, confidence: row.confidence, dial_position: row.dial_position, tier: row.tier,
    pre_gate_state: row.pre_gate_state, gate0_read: row.gate0_read, gate1_branch: row.gate1_branch,
    gate2_corroboration_state: row.gate2_corroboration_state, gates,
    // NOT NULL columns (Nov 24, 2026: the first live re-read insert failed on crf_version).
    crf_version: row.crf_version, grading_window_days: row.grading_window_days, grade_due_at: row.grade_due_at,
    issued_at: now.toISOString(), issued_market_open: isMarketOpenAt(now),
    superseded: true, day_superseded: false,
    ...dayCallFields({ ...block.day, asOf: block.asOf, entryPrice: block.dayEntryPrice }),
  });
  if (insErr) console.error(`logDayReread ${row.ticker}:`, insErr.message);
  else console.log(`[DAY] ${row.ticker}: re-read changed DAY to ${block.day.verdict} (${block.day.rule || ""})`);
}

async function markDaySuperseded(verdictLogId) {
  try {
    const { data: row } = await supabase.from("verdict_log")
      .select("ticker, user_email, issued_at").eq("id", verdictLogId).single();
    if (!row || !row.user_email) return;
    const dayStart = new Date(row.issued_at); dayStart.setUTCHours(0, 0, 0, 0);
    const { data: rows, error } = await supabase.from("verdict_log")
      .select("id, issued_at, day_verdict, day_superseded, gates")
      .eq("ticker", row.ticker).eq("user_email", row.user_email)
      .not("day_verdict", "is", null)
      .gte("issued_at", dayStart.toISOString())
      .lt("issued_at", new Date(dayStart.getTime() + 86400000).toISOString());
    if (error) { console.error(`markDaySuperseded ${verdictLogId}:`, error.message); return; }
    // D-2 free re-reads are graded each on their own: never part of this rule.
    const own = (rows || []).filter(r => !(r.gates && r.gates.day_reread));
    const { keep } = ah.daySupersedeSplit(own);
    for (const r of own) {
      const want = r.id !== keep;
      if (!!r.day_superseded !== want) await supabase.from("verdict_log").update({ day_superseded: want }).eq("id", r.id);
    }
  } catch (e) {
    console.error(`markDaySuperseded ${verdictLogId}:`, e.message);
  }
}

// Only logs actual hits (one row per source that matched), matching
// corroboration_log's "timestamp per source hit" design -- a miss isn't a
// row. Label mapping matches gx.computeGate2Corroboration()'s own
// matchedLabels keys so this can never drift from what GATE2-
// CORROBORATED actually counted. news_content_match retired Aug 28, 2026
// along with the user-typed-claim source it mapped to.
const CORROBORATION_SOURCE_MAP = {
  gate3_buildup_pattern:  "gate3_buildup",
  earnings_calendar_event: "earnings_calendar",
};
async function logCorroborationHits(ticker, corroboration) {
  if (!supabase || !corroboration) return;
  const rows = (corroboration.matchedLabels || [])
    .map(label => CORROBORATION_SOURCE_MAP[label])
    .filter(Boolean)
    .map(source => ({ ticker, source }));
  if (!rows.length) return;
  try {
    await supabase.from("corroboration_log").insert(rows);
  } catch (e) {
    console.error(`logCorroborationHits ${ticker}:`, e.message);
  }
}

// Proposal 7's own zone definitions (0.75% flat band + 1.75-pt margin band
// each side = 2.5% confirm threshold, no gap/overlap). The TRUE/MARGINAL/
// FALSE mapping per verdict direction below is this session's own
// interpretation, NOT copied from a "full grading matrix" -- the Notion
// log only carried the R-zone boundaries, referencing a matrix from chat
// that wasn't in the log itself. Reasoning: UP/DOWN get TRUE only on a
// same-direction Strong move, MARGINAL on a same-direction Weak move,
// FALSE on flat or wrong-direction; FLAT gets TRUE on a real flat
// outcome, MARGINAL on either Weak band (close to flat), FALSE on either
// Strong band (a real move happened despite the flat call). Flag to Mr. T
// to confirm this matches what was actually worked out in chat.
// Sep 22, 2026 -- direct instruction: narrow the UP grading margin to a
// single +0.1% threshold (previously required +0.75%/+2.5% for
// MARGINAL/TRUE) and lean the HOLD/FLAT band asymmetrically toward the
// downside, -1.5% to +0.5% -- deliberately overlapping both the new UP
// band above (0.1%-0.5% counts as both a real UP AND a correct HOLD) and
// DOWN's own WEAK_DOWN band below (-1.5% to -0.75% counts as both a
// correct HOLD and a MARGINAL DOWN). This replaces the old shared "zone"
// partition (one classification feeding all three verdicts) with three
// independent per-verdict checks, since a clean partition can't express
// overlap by construction. DOWN's own thresholds are untouched -- only
// UP's margin and the HOLD band were asked for; DOWN still requires the
// same +/-0.75%/2.5% bands as before.
//
// FLAT/HOLD's own MARGINAL tier (same day, direct follow-up): a real
// impact check on live verdict_log data showed the strict TRUE-or-nothing
// HOLD band above dropped FLAT's directional accuracy from 59.3% to
// 26.6% -- almost entirely because the old scheme's WEAK_UP/WEAK_DOWN
// MARGINAL credit (out to +/-2.5%) was gone. Given a MARGINAL band too:
// a 1.0-point buffer around the leaned core, asymmetric the same
// direction as the core itself (2.5% tolerated below vs. 1.5% above,
// vs. the core's own 1.5%-below/0.5%-above) -- HOLD gets the same
// "close enough" credit UP/DOWN already have via their own MARGINAL
// tiers, instead of a hard cliff right at the leaned band's edge.
//
// Feeds every consumer of the stored `grade` column (computeAccuracyStats,
// computeHistoricalReaction, computeDirectionalAccuracy -- and, through
// that last one, analyze-helpers.ts's applyHistoricalAccuracyCeiling in
// /analyze itself), not just the Scorecard display. Not retroactive --
// only verdict_log rows graded after this deploys use the new bands;
// already-graded rows keep whatever grade the old bands assigned.
function classifyVerdictReturn(verdict, r) {
  if (verdict === "UP") return r > 0.1 ? "TRUE" : "FALSE";

  if (verdict === "DOWN") {
    if (r <= -2.5) return "TRUE";
    if (r < -0.75) return "MARGINAL";
    return "FALSE";
  }

  // FLAT / HOLD -- leans down. TRUE core: -1.5% to +0.5%. MARGINAL buffer
  // around it: +0.5% to +1.5% above, -1.5% to -2.5% below.
  if (r <= 0.5 && r >= -1.5) return "TRUE";
  if (r <= 1.5 && r >= -2.5) return "MARGINAL";
  return "FALSE";
}

// Runs every 30 minutes, grades any verdict_log row whose primary or
// secondary due date has passed (see the grading-windows comment above
// addTradingDays for what each one means and why). Same "poll on an
// interval, no external cron infra" shape as the Market-Open Cache Warm
// below -- this app's only other recurring scheduled job, and (per
// Proposal 7's own plan) the "quarterly proxy recompute" this was
// originally supposed to match is actually a lazy on-request staleness
// check, not a real cron -- that pattern doesn't fit a sweep across every
// user's due rows, so this reuses the interval pattern instead. Batched
// (50 rows/tick, per window) so a large backlog can't fire an unbounded
// burst of Finnhub calls in one tick -- fetchQuote() already rides the
// shared finnhubThrottle() queue regardless.
const GRADING_BATCH_SIZE = 50;
// One shared grader for both windows -- the primary (grade/actual_return_pct/
// graded_at) and secondary (grade_secondary/actual_return_pct_secondary/
// graded_at_secondary) columns are structurally identical, just named
// differently, so this takes the three column names as parameters rather
// than duplicating the whole loop body per window.
async function gradeDueRows(dueColumn, gradeColumn, returnColumn, gradedAtColumn) {
  const nowIso = new Date().toISOString();
  const { data: due, error } = await supabase
    .from("verdict_log")
    .select("id, ticker, verdict, issued_price")
    .is(gradedAtColumn, null)
    .lte(dueColumn, nowIso)
    .limit(GRADING_BATCH_SIZE);
  if (error) { console.error(`runVerdictGradingSweep query (${dueColumn}):`, error.message); return 0; }
  if (!due || !due.length) return 0;

  for (const row of due) {
    if (row.issued_price == null) {
      // No entry price captured (e.g. logged before this column existed,
      // or metricsData.price was missing) -- can't compute a real return.
      // Mark graded with no grade rather than re-querying it forever.
      await supabase.from("verdict_log").update({ [gradedAtColumn]: new Date().toISOString() }).eq("id", row.id);
      continue;
    }
    const quote = await fetchQuote(row.ticker);
    if (!quote) continue; // fail-safe: leave ungraded, retry next sweep
    const actualPrice = parseFloat(quote.price);
    const r = (actualPrice - row.issued_price) / row.issued_price * 100;
    const grade = classifyVerdictReturn(row.verdict, r);
    await supabase.from("verdict_log").update({
      [returnColumn]: r,
      [gradeColumn]: grade,
      [gradedAtColumn]: new Date().toISOString(),
    }).eq("id", row.id);
  }
  return due.length;
}
// Horizon grader (Sep 29, 2026). Grades against the target session's
// official daily close (Alpaca daily bar, raw prices so a later split
// can't distort it) rather than whatever the live quote happens to be
// when the sweep runs -- the 24h/5d graders above keep running for the
// record, but only this one feeds accuracy stats. A row that can't be
// graded (no entry price, or no bar for its ticker -- e.g. crypto -- a
// few days after its target) is closed out with no grade instead of
// being retried forever.
const HORIZON_GRADING_BATCH_SIZE = 150;
const HORIZON_GIVE_UP_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
const sessionCloseCache = new Map(); // "SYM:YYYY-MM-DD" -> close
async function fetchSessionClose(symbol, dateStr) {
  const key = `${symbol}:${dateStr}`;
  if (sessionCloseCache.has(key)) return sessionCloseCache.get(key);
  if (!alpacaKeys()) return null;
  try {
    const data = await alpacaGet(
      `/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=1Day&start=${dateStr}&end=${dateStr}&limit=1&feed=iex&adjustment=raw`
    );
    const bar = (data.bars || [])[0];
    const close = bar && typeof bar.c === "number" && bar.c > 0 ? bar.c : null;
    if (close != null) sessionCloseCache.set(key, close);
    return close;
  } catch (e) {
    console.error(`fetchSessionClose ${symbol} ${dateStr}:`, e.message);
    return null;
  }
}
// ── Trade-path grading + per-ticker FLAT band (Sep 29, 2026) ─────────
// UP/DOWN verdicts are graded by the trade they'd actually have been:
// walk regular-session 15-min bars from the moment the verdict was issued
// to its horizon close and see whether the dial's profit target or its
// stop was hit first. Targets are 2x the stop wherever the dial only lists
// a stop (Light Passive, Passive, CRF Default -- confirmed by Mr. T); the
// Aggressive tiers keep the +4% targets they already show. A bar that
// touches both counts as the stop (can't tell which came first inside it).
// A bar that opens past a level fills at its open (gap). Neither level hit
// by the horizon close -> graded on the close, same as before.
const TRADE_PATH_BY_DIAL = {
  ACTIVE_SWING:  { target: 4,  stop: 1 },
  ACTIVE_LEAN:   { target: 4,  stop: 3 },
  NEUTRAL:       { target: 6,  stop: 3 },
  POSITION_LEAN: { target: 10, stop: 5 },
  POSITION_LONG: { target: 16, stop: 8 },
};
function tradePathFor(dialPosition) {
  return TRADE_PATH_BY_DIAL[dialPosition] || TRADE_PATH_BY_DIAL.NEUTRAL;
}
// ET minutes-since-midnight and ET date for a bar timestamp.
function etClock(ts) {
  const et = new Date(new Date(ts).toLocaleString("en-US", { timeZone: "America/New_York" }));
  return { date: etDateStr(et), minutes: et.getHours() * 60 + et.getMinutes() };
}
// Pure: given regular-session bars (ascending), the entry price and the
// verdict direction, return { outcome, pathReturnPct } or null when there
// are no bars. pathReturnPct is signed in the verdict's favor (+ = the
// trade made money). closePrice is used when neither level is hit.
function walkTradePath(bars, entry, direction, levels, closePrice) {
  const dir = direction === "UP" ? 1 : -1;
  const targetPx = entry * (1 + dir * levels.target / 100);
  const stopPx   = entry * (1 - dir * levels.stop / 100);
  const signed = (px) => dir * (px - entry) / entry * 100;
  for (const b of bars) {
    const hitsStop   = dir === 1 ? b.l <= stopPx   : b.h >= stopPx;
    const hitsTarget = dir === 1 ? b.h >= targetPx : b.l <= targetPx;
    const openedPastStop   = dir === 1 ? b.o <= stopPx   : b.o >= stopPx;
    const openedPastTarget = dir === 1 ? b.o >= targetPx : b.o <= targetPx;
    if (openedPastStop)   return { outcome: "STOP",   pathReturnPct: signed(b.o) };
    if (openedPastTarget) return { outcome: "TARGET", pathReturnPct: signed(b.o) };
    if (hitsStop)   return { outcome: "STOP",   pathReturnPct: -levels.stop };
    if (hitsTarget) return { outcome: "TARGET", pathReturnPct: levels.target };
  }
  if (closePrice == null) return null;
  return { outcome: "NEITHER", pathReturnPct: signed(closePrice) };
}
// Pure: grades an UP/DOWN call per Mr. T's rule (Sep 29, 2026). The close
// decides it -- closing in the call's direction by any amount is right,
// closing against it by any amount is wrong. The one exception: if the
// price reached the dial's target % at any point in the window but still
// closed against the call, that's half credit (MARGINAL). The stop plays
// no part in the grade; it only feeds path_return_pct (avg return/trade).
function gradeDirectionalCall(bars, entry, direction, targetPct, closeReturnPct) {
  const dir = direction === "UP" ? 1 : -1;
  if (dir * closeReturnPct > 0) return "TRUE";
  const targetPx = entry * (1 + dir * targetPct / 100);
  const touched = (bars || []).some(b => dir === 1 ? b.h >= targetPx : b.l <= targetPx);
  return touched ? "MARGINAL" : "FALSE";
}
async function fetchSessionBars(symbol, fromIso, toIso, barMinutes = 15) {
  if (!alpacaKeys()) return null;
  try {
    const data = await alpacaGet(
      `/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=${barMinutes}Min&start=${encodeURIComponent(fromIso)}&end=${encodeURIComponent(toIso)}&limit=1000&feed=iex&adjustment=raw`
    );
    return (data.bars || []).filter(b => {
      const { date, minutes } = etClock(b.t);
      const close = MARKET_EARLY_CLOSE_DAYS.has(date) ? 13 * 60 : 16 * 60;
      return isTradingDate(date) && minutes >= 9 * 60 + 30 && minutes < close;
    });
  } catch (e) {
    console.error(`fetchSessionBars ${symbol}:`, e.message);
    return null;
  }
}
// Average absolute daily % move over the 20 sessions before the verdict's
// issue date -- the ticker's own "normal day". Split-adjusted so a split
// doesn't read as a giant move.
const FLAT_BAND_LOOKBACK_SESSIONS = 20;
const normalMoveCache = new Map(); // "SYM:YYYY-MM-DD" -> pct
async function fetchNormalDailyMovePct(symbol, issueDateStr) {
  const key = `${symbol}:${issueDateStr}`;
  if (normalMoveCache.has(key)) return normalMoveCache.get(key);
  if (!alpacaKeys()) return null;
  try {
    const end = new Date(`${issueDateStr}T12:00:00Z`); end.setUTCDate(end.getUTCDate() - 1);
    const start = new Date(end); start.setUTCDate(start.getUTCDate() - 45);
    const data = await alpacaGet(
      `/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=1Day&start=${start.toISOString().slice(0, 10)}&end=${end.toISOString().slice(0, 10)}&limit=100&feed=iex&adjustment=split`
    );
    const closes = (data.bars || []).map(b => b.c).filter(c => typeof c === "number" && c > 0);
    const moves = [];
    for (let i = 1; i < closes.length; i++) moves.push(Math.abs(closes[i] / closes[i - 1] - 1) * 100);
    const recent = moves.slice(-FLAT_BAND_LOOKBACK_SESSIONS);
    if (recent.length < 10) return null;
    const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
    normalMoveCache.set(key, avg);
    return avg;
  } catch (e) {
    console.error(`fetchNormalDailyMovePct ${symbol}:`, e.message);
    return null;
  }
}
// FLAT is right when the move stayed within half the ticker's normal day
// (Mr. T's call), close-enough out to one full normal day. Falls back to
// the fixed band when there's no history to size it from.
// Same-session FLAT band shrinks with the time left in the session at issue
// (Oct 19, 2026, ah.sameSessionFlatScale); multi-session windows keep their
// existing scale. Applies to rows graded from now on.
function flatScaleFor(issuedAtIso, sessions, fallbackScale) {
  const c = nowCandle(new Date(issuedAtIso));
  const s = ah.sameSessionFlatScale(c.minutes, c.closeMin, sessions);
  return s == null ? fallbackScale : s;
}
function classifyFlatReturn(r, normalMovePct) {
  const a = Math.abs(r);
  if (a < 0.1) return "TRUE"; // truly flat always counts in full
  if (normalMovePct == null) return classifyVerdictReturn("FLAT", r);
  if (a <= 0.5 * normalMovePct) return "TRUE";
  if (a <= normalMovePct) return "MARGINAL";
  return "FALSE";
}

async function gradeHorizonRows() {
  const now = Date.now();
  const { data: due, error } = await supabase
    .from("verdict_log")
    .select("id, ticker, verdict, issued_price, issued_at, dial_position, horizon_sessions, horizon_target_date, horizon_due_at")
    .eq("issued_market_open", true)
    .is("graded_at_horizon", null)
    .lte("horizon_due_at", new Date(now).toISOString())
    .order("horizon_due_at", { ascending: true })
    .limit(HORIZON_GRADING_BATCH_SIZE);
  if (error) { console.error("gradeHorizonRows query:", error.message); return 0; }
  if (!due || !due.length) return 0;
  let graded = 0;
  for (const row of due) {
    const close = row.issued_price == null ? null : await fetchSessionClose(row.ticker, row.horizon_target_date);
    if (close == null) {
      const stale = row.issued_price == null || now - new Date(row.horizon_due_at).getTime() > HORIZON_GIVE_UP_AFTER_MS;
      if (stale) await supabase.from("verdict_log").update({ graded_at_horizon: new Date().toISOString() }).eq("id", row.id);
      continue;
    }
    const r = (close - row.issued_price) / row.issued_price * 100;
    const update = { actual_return_pct_horizon: r, graded_at_horizon: new Date().toISOString() };
    if (row.verdict === "UP" || row.verdict === "DOWN") {
      const bars = await fetchSessionBars(row.ticker, new Date(row.issued_at).toISOString(), new Date(row.horizon_due_at).toISOString());
      if (bars == null) continue; // fetch failed -- retry next sweep
      const levels = tradePathFor(row.dial_position);
      const path = walkTradePath(bars, row.issued_price, row.verdict, levels, close);
      update.path_outcome    = path.outcome;
      update.path_return_pct = path.pathReturnPct;
      update.grade_horizon   = gradeDirectionalCall(bars, row.issued_price, row.verdict, levels.target, r);
    } else {
      const issueDate = etDateStr(new Date(new Date(row.issued_at).toLocaleString("en-US", { timeZone: "America/New_York" })));
      const normal = await fetchNormalDailyMovePct(row.ticker, issueDate);
      const band = normal == null ? null : normal * flatScaleFor(row.issued_at, row.horizon_sessions, 1);
      update.flat_band_pct = band == null ? null : +(0.5 * band).toFixed(3);
      update.grade_horizon = classifyFlatReturn(r, band);
    }
    await supabase.from("verdict_log").update(update).eq("id", row.id);
    graded++;
  }
  return graded;
}

// Backfill for rows logged before horizon grading shipped (Sep 29, 2026):
// stamps issued_market_open and the horizon target using the same helpers
// logVerdict() uses, so history and new rows follow one rule. Pure
// compute, no network calls; a no-op once every row has been stamped.
const HORIZON_BACKFILL_BATCH_SIZE = 500;
async function backfillHorizonFields() {
  const { data: rows, error } = await supabase
    .from("verdict_log")
    .select("id, issued_at, dial_position")
    .is("issued_market_open", null)
    .limit(HORIZON_BACKFILL_BATCH_SIZE);
  if (error) { console.error("backfillHorizonFields query:", error.message); return 0; }
  if (!rows || !rows.length) return 0;
  for (const row of rows) {
    const issuedAt = new Date(row.issued_at);
    const open = isMarketOpenAt(issuedAt);
    const sessions = horizonSessionsFor(row.dial_position);
    const h = open ? horizonTargetFor(issuedAt, sessions) : null;
    await supabase.from("verdict_log").update({
      issued_market_open:  open,
      horizon_sessions:    open ? sessions : null,
      horizon_target_date: h ? h.targetDate : null,
      horizon_due_at:      h ? h.dueAt.toISOString() : null,
    }).eq("id", row.id);
  }
  return rows.length;
}

// Grades one window (day or long) for every due market-hours verdict. Same
// close source, give-up rule and batching as gradeHorizonRows above.
// LONG (Nov 1, 2026): one grade from the 5th and 14th session closes,
// ah.gradeLongCall. Due once the 14th session has closed.
async function gradeLongRows() {
  const w = GRADE_WINDOWS.long;
  const now = Date.now();
  const { data: due, error } = await supabase
    .from("verdict_log")
    .select("id, ticker, verdict, issued_price, issued_at, long_target_date, long14_target_date, long14_due_at, long_b2_verdict, long_bracket_verdict")
    .eq("issued_market_open", true)
    .is(w.at, null)
    .not("long14_due_at", "is", null)
    .lte("long14_due_at", new Date(now).toISOString())
    .order("long14_due_at", { ascending: true })
    .limit(HORIZON_GRADING_BATCH_SIZE);
  if (error) { console.error("gradeLongRows query:", error.message); return 0; }
  if (!due || !due.length) return 0;
  let graded = 0;
  for (const row of due) {
    const c5 = row.issued_price == null ? null : await fetchSessionClose(row.ticker, row.long_target_date);
    const c14 = c5 == null ? null : await fetchSessionClose(row.ticker, row.long14_target_date);
    if (c5 == null || c14 == null) {
      const stale = row.issued_price == null || now - new Date(row.long14_due_at).getTime() > HORIZON_GIVE_UP_AFTER_MS;
      if (stale) await supabase.from("verdict_log").update({ [w.at]: new Date().toISOString() }).eq("id", row.id);
      continue;
    }
    const r5 = (c5 - row.issued_price) / row.issued_price * 100;
    const r14 = (c14 - row.issued_price) / row.issued_price * 100;
    let normal = null;
    const isFlat = (v) => v != null && v !== "UP" && v !== "DOWN";
    if (isFlat(row.verdict) || isFlat(row.long_b2_verdict) || isFlat(row.long_bracket_verdict)) {
      const issueDate = etDateStr(new Date(new Date(row.issued_at).toLocaleString("en-US", { timeZone: "America/New_York" })));
      normal = await fetchNormalDailyMovePct(row.ticker, issueDate);
    }
    const grade = ah.gradeLongCall(row.verdict, r5, r14, normal);
    // Rule B-2 shadow graded by the same rule on the same moves.
    const gradeB2 = row.long_b2_verdict ? ah.gradeLongCall(row.long_b2_verdict, r5, r14, normal) : null;
    const gradeBracket = row.long_bracket_verdict ? ah.gradeLongCall(row.long_bracket_verdict, r5, r14, normal) : null;
    await supabase.from("verdict_log").update({ [w.ret]: r5, return_long14_pct: r14, [w.grade]: grade, grade_long_b2: gradeB2, grade_long_bracket: gradeBracket, [w.at]: new Date().toISOString() }).eq("id", row.id);
    graded++;
  }
  return graded;
}
// LONG bracket backfill (Nov 2, 2026, Mr. T): scores already-graded LONG
// calls with ah.longBracket from their stored Gate 1 branch + Pre-Gate, and
// grades that verdict on the same stored 5/14-session returns. Marked
// source 'backfill' so the readout keeps these in-sample rows apart from
// calls made after approval. FLAT uses the row's stored band (flat_band_pct
// is half the normal daily move), else the fallback.
async function backfillLongBracket() {
  const { data: rows, error } = await supabase
    .from("verdict_log")
    .select("id, gate1_branch, pre_gate_state, return_long_pct, return_long14_pct, flat_band_pct")
    .eq("issued_market_open", true)
    .is("long_bracket_verdict", null)
    .not("grade_long", "is", null)
    .not("return_long14_pct", "is", null)
    .limit(500);
  if (error) { console.error("backfillLongBracket query:", error.message); return 0; }
  let n = 0;
  for (const r of rows || []) {
    const b = ah.longBracket(r.gate1_branch || null, r.pre_gate_state || null);
    const normal = r.flat_band_pct != null ? Number(r.flat_band_pct) * 2 : null;
    const grade = ah.gradeLongCall(b.verdict, Number(r.return_long_pct), Number(r.return_long14_pct), normal);
    const { error: e } = await supabase.from("verdict_log").update({
      long_bracket_verdict: b.verdict, long_bracket_score: b.score, long_bracket_version: ah.BRACKET_VERSION,
      long_bracket_source: "backfill", grade_long_bracket: grade,
    }).eq("id", r.id);
    if (e) { console.error("backfillLongBracket update:", e.message); break; }
    n++;
  }
  return n;
}
async function gradeWindowRows(kind) {
  const w = GRADE_WINDOWS[kind];
  const now = Date.now();
  const { data: due, error } = await supabase
    .from("verdict_log")
    .select(`id, ticker, verdict, issued_price, issued_at, ${w.date}, ${w.due}`)
    .eq("issued_market_open", true)
    .is(w.at, null)
    .lte(w.due, new Date(now).toISOString())
    .order(w.due, { ascending: true })
    .limit(HORIZON_GRADING_BATCH_SIZE);
  if (error) { console.error(`gradeWindowRows ${kind} query:`, error.message); return 0; }
  if (!due || !due.length) return 0;
  let graded = 0;
  for (const row of due) {
    const close = row.issued_price == null ? null : await fetchSessionClose(row.ticker, row[w.date]);
    if (close == null) {
      const stale = row.issued_price == null || now - new Date(row[w.due]).getTime() > HORIZON_GIVE_UP_AFTER_MS;
      if (stale) await supabase.from("verdict_log").update({ [w.at]: new Date().toISOString() }).eq("id", row.id);
      continue;
    }
    const r = (close - row.issued_price) / row.issued_price * 100;
    let grade;
    if (row.verdict === "UP" || row.verdict === "DOWN") {
      const bars = await fetchSessionBars(row.ticker, new Date(row.issued_at).toISOString(), new Date(row[w.due]).toISOString());
      if (bars == null) continue; // fetch failed -- retry next sweep
      grade = gradeDirectionalCall(bars, row.issued_price, row.verdict, w.target, r);
    } else {
      const issueDate = etDateStr(new Date(new Date(row.issued_at).toLocaleString("en-US", { timeZone: "America/New_York" })));
      const normal = await fetchNormalDailyMovePct(row.ticker, issueDate);
      grade = classifyFlatReturn(r, normal == null ? null : normal * flatScaleFor(row.issued_at, w.sessions, w.flatScale));
    }
    await supabase.from("verdict_log").update({ [w.ret]: r, [w.grade]: grade, [w.at]: new Date().toISOString() }).eq("id", row.id);
    graded++;
  }
  return graded;
}
// Grades the DAY call itself (Oct 27, 2026) at the same session's close,
// from the bar the DAY read was made on -- the Day tile's only input. Same
// rules as the Day window (target, MARGINAL, FLAT band scaled to the time
// left in the session at the DAY read). One bars fetch covers both the entry
// bar and the path to the close.
// Regular-session close in ET minutes for a date (1:00 PM on early-close days).
function sessionCloseMinFor(dateStr) {
  return MARKET_EARLY_CLOSE_DAYS.has(dateStr) ? 13 * 60 : 16 * 60;
}

// One-time backfill (Dec 21, 2026): the trade-path record (ah.tradePath, P-1)
// for DAY calls and shadow runs graded before it existed. Re-fetches each
// row's session bars through the Alpaca throttle, TRADE_PATH_BACKFILL_BATCH
// rows per table per sweep. A row whose bars can't be had gets
// {v, missing:true} so it is never retried. A no-op once caught up.
const TRADE_PATH_BACKFILL_BATCH = 50;
async function backfillTradePaths() {
  if (!supabase) return 0;
  let n = 0;
  const missing = { v: ah.TRADE_PATH_VERSION, missing: true };
  const { data: rows, error } = await supabase.from("verdict_log")
    .select("id, ticker, day_issued_at, day_entry_price, day_target_date, day_due_at")
    .not("graded_at_day_call", "is", null).not("grade_day_call", "is", null).is("day_path", null)
    .not("day_issued_at", "is", null).not("day_entry_price", "is", null)
    .order("day_issued_at", { ascending: true }).limit(TRADE_PATH_BACKFILL_BATCH);
  if (error) console.error("backfillTradePaths verdict_log query:", error.message);
  for (const row of rows || []) {
    const readMs = Date.parse(row.day_issued_at);
    const bars = row.day_due_at ? await fetchSessionBars(row.ticker, new Date(readMs).toISOString(), new Date(row.day_due_at).toISOString()) : null;
    const after = (bars || []).filter(b => Date.parse(b.t) >= readMs);
    const normal = after.length ? await fetchNormalDailyMovePct(row.ticker, row.day_target_date) : null;
    const path = after.length ? ah.tradePath(after, Number(row.day_entry_price), normal, sessionCloseMinFor(row.day_target_date)) : null;
    const { error: e } = await supabase.from("verdict_log").update({ day_path: path || missing }).eq("id", row.id);
    if (e) { console.error("backfillTradePaths verdict_log update:", e.message); break; }
    n++;
  }
  const { data: sh, error: shErr } = await supabase.from("shadow_day_trials")
    .select("id, ticker, run_date, read_at, entry_price, due_at, normal_move_pct")
    .not("graded_at", "is", null).not("return_pct", "is", null).is("path", null)
    .order("read_at", { ascending: true }).limit(TRADE_PATH_BACKFILL_BATCH);
  if (shErr) console.error("backfillTradePaths shadow query:", shErr.message);
  for (const row of sh || []) {
    const readMs = Date.parse(row.read_at);
    const bars = await fetchSessionBars(row.ticker, new Date(readMs).toISOString(), row.due_at);
    const after = (bars || []).filter(b => Date.parse(b.t) >= readMs);
    const normal = row.normal_move_pct != null ? Number(row.normal_move_pct) : null;
    const path = after.length ? ah.tradePath(after, Number(row.entry_price), normal, sessionCloseMinFor(row.run_date)) : null;
    const { error: e } = await supabase.from("shadow_day_trials").update({ path: path || missing }).eq("id", row.id);
    if (e) { console.error("backfillTradePaths shadow update:", e.message); break; }
    n++;
  }
  if (n) console.log(`[PATH] trade-path backfill: ${n} row(s).`);
  return n;
}

async function gradeDayCallRows() {
  const w = GRADE_WINDOWS.day;
  const now = Date.now();
  const { data: due, error } = await supabase
    .from("verdict_log")
    .select("id, ticker, day_verdict, day_issued_at, day_entry_price, day_target_date, day_due_at")
    .eq("issued_market_open", true)
    .not("day_verdict", "is", null)
    .not("day_issued_at", "is", null)
    .is("graded_at_day_call", null)
    .lte("day_due_at", new Date(now).toISOString())
    .order("day_due_at", { ascending: true })
    .limit(HORIZON_GRADING_BATCH_SIZE);
  if (error) { console.error("gradeDayCallRows query:", error.message); return 0; }
  if (!due || !due.length) return 0;
  let graded = 0;
  for (const row of due) {
    const stale = now - new Date(row.day_due_at).getTime() > HORIZON_GIVE_UP_AFTER_MS;
    const readMs = Date.parse(row.day_issued_at);
    const close = await fetchSessionClose(row.ticker, row.day_target_date);
    const bars = await fetchSessionBars(row.ticker, new Date(readMs - 60 * 60000).toISOString(), new Date(row.day_due_at).toISOString());
    if (close == null || bars == null) {
      if (stale) await supabase.from("verdict_log").update({ graded_at_day_call: new Date().toISOString() }).eq("id", row.id);
      continue;
    }
    const before = bars.filter(b => Date.parse(b.t) < readMs);
    const entry = row.day_entry_price != null ? Number(row.day_entry_price) : (before.length ? before[before.length - 1].c : null);
    if (!(entry > 0)) {
      if (stale) await supabase.from("verdict_log").update({ graded_at_day_call: new Date().toISOString() }).eq("id", row.id);
      continue;
    }
    const r = (close - entry) / entry * 100;
    let grade;
    if (row.day_verdict === "UP" || row.day_verdict === "DOWN") {
      grade = gradeDirectionalCall(bars.filter(b => Date.parse(b.t) >= readMs), entry, row.day_verdict, w.target, r);
    } else {
      const normal = await fetchNormalDailyMovePct(row.ticker, row.day_target_date);
      grade = classifyFlatReturn(r, normal == null ? null : normal * flatScaleFor(row.day_issued_at, 0, w.flatScale));
    }
    const pathNormal = await fetchNormalDailyMovePct(row.ticker, row.day_target_date);
    const dayPath = ah.tradePath(bars.filter(b => Date.parse(b.t) >= readMs), entry, pathNormal, sessionCloseMinFor(row.day_target_date));
    await supabase.from("verdict_log").update({
      day_entry_price: entry, return_day_call_pct: r, grade_day_call: grade, graded_at_day_call: new Date().toISOString(),
      day_path: dayPath,
    }).eq("id", row.id);
    graded++;
  }
  return graded;
}

// One-time recovery (Oct 27, 2026): DAY reads that landed after the tap
// between Oct 19 and this deploy were saved only in day_refinement_jobs.
// Writes each onto its verdict_log row -- same ticker, same ET day, same
// account, same Long verdict, the day's last (non-superseded) call -- then
// marks the job with that row id so it never runs twice. A no-op after.
async function backfillDayCallsFromJobs() {
  const { data: jobs, error } = await supabase.from("day_refinement_jobs")
    .select("wkey, date_et, user_key, ticker, long, status, window_block")
    .eq("status", "READY").is("verdict_log_id", null).limit(200);
  if (error) { console.error("backfillDayCallsFromJobs query:", error.message); return 0; }
  let n = 0;
  for (const j of jobs || []) {
    const day = j.window_block && j.window_block.day;
    const email = typeof j.user_key === "string" && j.user_key.startsWith("sub:") ? j.user_key.slice(4) : null;
    let rowId = -1; // -1 = looked, nothing to attach (keeps it from re-running)
    if (day && email && j.long && j.long.verdict) {
      const start = new Date(`${j.date_et}T00:00:00-05:00`).getTime() - 2 * 3600000;
      const { data: rows } = await supabase.from("verdict_log")
        .select("id, issued_at, verdict, day_verdict")
        .eq("ticker", j.ticker).eq("user_email", email).eq("superseded", false).eq("verdict", j.long.verdict)
        .gte("issued_at", new Date(start).toISOString()).lte("issued_at", new Date(start + 28 * 3600000).toISOString())
        .order("issued_at", { ascending: false }).limit(5);
      const row = (rows || []).find(r => etDateStr(new Date(new Date(r.issued_at).toLocaleString("en-US", { timeZone: "America/New_York" }))) === j.date_et);
      if (row) {
        rowId = row.id;
        if (!row.day_verdict) await recordDayCall(row.id, j.window_block);
        n++;
      }
    }
    await supabase.from("day_refinement_jobs").update({ verdict_log_id: rowId }).eq("wkey", j.wkey).eq("date_et", j.date_et);
  }
  return n;
}

// Stamps day/long targets on market-hours rows logged before Sep 30, 2026.
// Pure compute, no network; a no-op once every row is stamped.
async function backfillDayLongFields() {
  const { data: rows, error } = await supabase
    .from("verdict_log")
    .select("id, issued_at")
    .eq("issued_market_open", true)
    .or("day_due_at.is.null,long14_due_at.is.null")
    .limit(HORIZON_BACKFILL_BATCH_SIZE);
  if (error) { console.error("backfillDayLongFields query:", error.message); return 0; }
  if (!rows || !rows.length) return 0;
  for (const row of rows) {
    await supabase.from("verdict_log").update(dayLongTargetFields(new Date(row.issued_at))).eq("id", row.id);
  }
  return rows.length;
}

// Keep grading a window in batches until it's caught up, instead of one
// HORIZON_GRADING_BATCH_SIZE batch per 30-min sweep (Sep 30, 2026 -- a
// backlog of a few hundred rows used to take hours to show up on the
// Scorecard). Stops when a batch grades nothing (caught up, or only rows
// whose bars fetch keeps failing are left -- those retry next sweep) or after
// GRADING_MAX_BATCHES_PER_SWEEP, so a stuck row can never spin this forever.
// Every Alpaca call still goes through alpacaGet()'s shared throttle.
const GRADING_MAX_BATCHES_PER_SWEEP = 10;
async function gradeUntilCaughtUp(gradeBatch) {
  let total = 0;
  for (let i = 0; i < GRADING_MAX_BATCHES_PER_SWEEP; i++) {
    const n = await gradeBatch();
    total += n;
    if (!n) break;
  }
  return total;
}

// New grades change every accuracy number the app shows -- drop the caches
// that hold them so the Scorecard/TRACK RECORD/confidence ceiling read the
// new grades now, not up to 30-60 minutes later.
function clearAccuracyCaches() {
  scorecardPoolCache = { data: null, time: 0 };
  historicalReactionCache.clear();
  directionalAccuracyCache.clear();
}

// ─── LEARNING FROM THE TABLES (Oct 27, 2026) ──────────────────────
// Stage 1: signal_stats -- hit rate per input value, DAY and LONG calls
// separately. Stage 2: tuning_runs -- past DAY calls re-run under other
// settings and graded. RECORD ONLY: nothing here changes a live setting;
// Mr. T approves every change by hand first. Pure logic in learning.ts.
// Runs once per day after 5pm ET (after the day's grades land). Off switch:
// LEARNING_JOBS=off.
const LEARNING_LOOKBACK_DAYS = 90;
const LEARNING_RUN_AFTER_ET_MIN = 17 * 60;
let learningLastRunDate = null;
let learningRunning = false;
function etSessionOpenMs(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const noonUtc = Date.UTC(y, m - 1, d, 16, 0); // 11am or noon ET
  const etHour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hour12: false }).format(new Date(noonUtc)));
  const offsetH = 16 - etHour; // 4 in EDT, 5 in EST
  return Date.UTC(y, m - 1, d, 9 + offsetH, 30);
}
// A row stands for its LONG call (not superseded) or for its DAY call (a DAY
// call no later same-day DAY call replaced). See markDaySuperseded().
const DAY_OR_LONG_STANDS = "superseded.eq.false,and(day_superseded.eq.false,day_verdict.not.is.null)";
async function fetchLearningRows() {
  const since = new Date(Date.now() - LEARNING_LOOKBACK_DAYS * 86400000).toISOString();
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from("verdict_log")
      .select("id, ticker, user_email, issued_at, verdict, size_action, confidence, dial_position, tier, pre_gate_state, gate0_read, gate1_branch, gate2_corroboration_state, gates, grade_long, return_long_pct, grade_day, day_verdict, day_sizing, grade_day_call, return_day_call_pct, day_due_at, superseded")
      // LONG calls: the day's last row. DAY calls: the day's last DAY call,
      // which may sit on a row a later LONG-only re-run superseded.
      .or(DAY_OR_LONG_STANDS).eq("issued_market_open", true).gte("issued_at", since)
      .order("issued_at", { ascending: true }).range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...ah.dropSupersededLong(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
async function writeSignalStats(rows, dialChanges) {
  if (dialChanges) learn.annotateDialShift(rows, dialChanges);
  const stats = learn.computeSignalStats(rows).map(x => ({ ...x, window_days: LEARNING_LOOKBACK_DAYS, computed_at: new Date().toISOString() }));
  const { error: delErr } = await supabase.from("signal_stats").delete().neq("call_type", "");
  if (delErr) throw new Error("signal_stats delete: " + delErr.message);
  for (let i = 0; i < stats.length; i += 500) {
    const { error } = await supabase.from("signal_stats").insert(stats.slice(i, i + 500));
    if (error) throw new Error("signal_stats insert: " + error.message);
  }
  return stats.length;
}
const LOCKING_OVERRIDES = new Set(["gate0_red", "gate1_forcedown", "gate5_forcedown", "earnings_block"]);
async function runShadowTuner(rows) {
  const now = Date.now();
  const eligible = rows.filter(r => r.gates && r.gates.g3_window && r.day_due_at && Date.parse(r.day_due_at) <= now);
  const cache = new Map();
  const memo = (k, f) => { if (!cache.has(k)) cache.set(k, f()); return cache.get(k); };
  const inputs = [];
  for (const r of eligible) {
    const e = learn.etParts(r.issued_at);
    if (!e) continue;
    const openMs = etSessionOpenMs(e.date);
    const closeIso = new Date(openMs + 6.5 * 3600000).toISOString();
    const opt = (r.gates.inputs && r.gates.inputs.options) || {};
    const barsBySize = {};
    for (const size of [5, 15, 30]) barsBySize[size] = await memo(`${r.ticker}:${e.date}:${size}`, () => fetchSessionBars(r.ticker, new Date(openMs).toISOString(), closeIso, size));
    const close = await memo(`${r.ticker}:${e.date}:close`, () => fetchSessionClose(r.ticker, e.date));
    const normal = await memo(`${r.ticker}:${e.date}:normal`, () => fetchNormalDailyMovePct(r.ticker, e.date));
    const opts = r.gates.g3_day_opts;
    inputs.push({
      row: r, date: e.date, close, normal,
      input: {
        // A vetoed row's DAY call was refined from the model's UP, not the shipped FLAT.
        long: (r.gates.inputs && r.gates.inputs.long_source)
          ? { verdict: r.gates.inputs.long_source.model, sizing: (opts && opts.day_base_sizing) || r.gates.inputs.long_source.model_sizing || "NONE" }
          : (r.gates.inputs && r.gates.inputs.long_veto)
          ? { verdict: r.gates.inputs.long_veto.from, sizing: r.gates.inputs.long_veto.sizing || "NONE" }
          : { verdict: r.verdict, sizing: r.size_action || "NONE" },
        locked: opts ? opts.locked : LOCKING_OVERRIDES.has(r.gates.inputs && r.gates.inputs.override),
        fridaySkeptic: opts ? opts.fridaySkeptic : e.day === "Fri", // approximation before Oct 27 logging
        // D-2 rows (Nov 24, 2026) replay with g3w.dayCall and their logged lock/v2Low.
        dayVersion: opts && opts.version ? opts.version : null, v2Low: opts ? opts.v2Low || null : null,
        issuedAtMs: Date.parse(r.issued_at), openMs, cutoffMs: openMs + (g3w.WINDOW_CUTOFF_MIN - g3w.SESSION_OPEN_MIN) * 60000,
        barsBySize, impliedDailyMovePct: opt.impliedDailyMovePct ?? null, normalDailyMovePct: opt.normalDailyMovePct ?? null,
        deltaLean: typeof opt.deltaLean === "number" ? opt.deltaLean : null,
        // For the shadow Gate 2+3 DAY design (Oct 28): Gate 2's catalyst color, and the earnings block.
        g2Status: r.gates.g2 || null,
        earningsBlock: (r.gates.inputs && r.gates.inputs.override) === "earnings_block",
      },
    });
  }
  const gradeOne = (x, rep) => {
    if (!rep || rep.skipped || x.close == null || !(rep.entry > 0)) return null;
    const ret = (x.close - rep.entry) / rep.entry * 100;
    if (rep.verdict === "UP" || rep.verdict === "DOWN") {
      const path = (x.input.barsBySize[15] || []).filter(b => Date.parse(b.t) >= rep.readMs);
      return gradeDirectionalCall(path, rep.entry, rep.verdict, GRADE_WINDOWS.day.target, ret);
    }
    return classifyFlatReturn(ret, x.normal == null ? null : x.normal * flatScaleFor(new Date(rep.readMs).toISOString(), 0, GRADE_WINDOWS.day.flatScale));
  };
  const runAt = new Date().toISOString();
  const liveReps = inputs.map(x => learn.replayDayCall(x.input, learn.LIVE_PARAMS));
  const liveAgg = learn.aggregateResults(inputs.map((x, i) => ({ verdict: liveReps[i].verdict, grade: gradeOne(x, liveReps[i]), date: x.date })));
  // Faithfulness: only calls made under the same read as today's live
  // (plain 15-min, no options lens -- g3_lens null). Oct 27's lens-on calls
  // are compared under the "Oct 27 options lens" candidate instead.
  const logged = inputs.filter((x, i) => x.row.day_verdict && liveReps[i].verdict && !x.row.gates.g3_lens);
  const matches = logged.filter((x, i) => liveReps[inputs.indexOf(x)].verdict === x.row.day_verdict).length;
  const out = [];
  for (const c of learn.TUNING_CANDIDATES) {
    const reps = c.param === "live" ? liveReps : inputs.map(x => learn.replayDayCall(x.input, c.params));
    const agg = learn.aggregateResults(inputs.map((x, i) => ({ verdict: reps[i].verdict, grade: gradeOne(x, reps[i]), date: x.date })));
    const changed = reps.filter((r, i) => r.verdict !== liveReps[i].verdict || r.sizing !== liveReps[i].sizing).length;
    const ev = c.param === "live" ? { delta: 0, margin: null, meets: false, why: `replay matches the logged DAY call on ${matches} of ${logged.length}` } : learn.evaluateCandidate(liveAgg, agg);
    out.push({
      run_at: runAt, param: c.param, candidate: c.candidate, is_live: c.param === "live",
      n_calls: inputs.length, n_changed: changed, n_dir: agg.nDir, pct_dir: agg.pctDir, n_flat: agg.nFlat, pct_flat: agg.pctFlat,
      early_pct: agg.earlyPct, late_pct: agg.latePct, delta_vs_live: ev.delta, margin: ev.margin, meets_guardrails: ev.meets, note: ev.why,
    });
  }
  const { error } = await supabase.from("tuning_runs").insert(out);
  if (error) throw new Error("tuning_runs insert: " + error.message);
  // Record-only tag breakdowns for live and the shadow Gate 2+3 design:
  // the 5-min confidence layer, the opening thrust candle, quiet vs big day
  // and (shadow) which gates drove the call. Lands in signal_stats under
  // call_type shadow_live / shadow_g23.
  try {
    const g23 = learn.TUNING_CANDIDATES.find(c => c.params.dayModel === "g23");
    const sets = [["shadow_live", liveReps], ["shadow_g23", g23 ? inputs.map(x => learn.replayDayCall(x.input, g23.params)) : []]];
    const rowsOut = [];
    for (const [callType, reps] of sets) {
      const items = inputs.map((x, i) => {
        const rep = reps[i];
        if (!rep || rep.skipped) return null;
        const callDir = rep.verdict === "UP" ? 1 : rep.verdict === "DOWN" ? -1 : 0;
        return {
          verdict: rep.verdict, grade: gradeOne(x, rep),
          ret: x.close != null && rep.entry > 0 ? (x.close - rep.entry) / rep.entry * 100 : null,
          tags: {
            sub5_conviction: learn.subBarConviction(rep.window, x.input.barsBySize[5]),
            thrust_candle: learn.thrustCandle(x.input.barsBySize[5], x.input.openMs, callDir),
            expected_move: learn.isQuietDay(x.input) ? "quiet day" : (x.input.impliedDailyMovePct > 0 ? "not quiet" : "no options data"),
            g23_strength: rep.strength,
          },
        };
      }).filter(Boolean);
      rowsOut.push(...learn.shadowTagStats(callType, items).map(r => ({ ...r, window_days: LEARNING_LOOKBACK_DAYS, computed_at: runAt })));
    }
    if (rowsOut.length) {
      const { error: tagErr } = await supabase.from("signal_stats").insert(rowsOut);
      if (tagErr) throw new Error(tagErr.message);
    }
  } catch (e) { console.error("[LEARNING] shadow tag stats:", e.message); }
  return { calls: inputs.length, proposals: out.filter(x => x.meets_guardrails).length };
}
async function maybeRunLearningJobs(force = false) {
  if (!supabase || learningRunning || (process.env.LEARNING_JOBS || "").toLowerCase() === "off") return;
  const c = nowCandle();
  if (!force && (c.minutes < LEARNING_RUN_AFTER_ET_MIN || learningLastRunDate === c.date)) return;
  learningRunning = true;
  try {
    if (!force) {
      const { data } = await supabase.from("signal_stats").select("computed_at").order("computed_at", { ascending: false }).limit(1);
      const last = data && data[0] && data[0].computed_at ? learn.etParts(data[0].computed_at) : null;
      if (last && last.date === c.date) { learningLastRunDate = c.date; return; }
    }
    // Audit trail first, so tonight's dial_shift signal sees every change.
    let dialAdded = 0, dialChanges = null;
    try { dialAdded = await syncInferredDialChanges(); dialChanges = await fetchDialChanges(); }
    catch (e) { console.error("[LEARNING] dial audit sync:", e.message); }
    const rows = await fetchLearningRows();
    const nStats = await writeSignalStats(rows, dialChanges);
    const t = await runShadowTuner(rows);
    learningLastRunDate = c.date;
    console.log(`[LEARNING] ${rows.length} calls -> ${nStats} signal rows; shadow tuner replayed ${t.calls} DAY calls, ${t.proposals} candidate(s) clear the guardrails (record only, nothing applied); ${dialAdded} dial change(s) rebuilt.`);
  } catch (e) {
    console.error("[LEARNING] failed:", e.message);
  } finally { learningRunning = false; }
}

let verdictGradingSweepRunning = false;
async function runVerdictGradingSweep() {
  if (!supabase) return;
  // A long catch-up sweep can outlast the next timer tick -- never run two at once.
  if (verdictGradingSweepRunning) return;
  verdictGradingSweepRunning = true;
  try {
    const backfilled = await backfillHorizonFields();
    if (backfilled) console.log(`Verdict horizon backfill: ${backfilled} row(s) stamped.`);
    const primaryCount = await gradeDueRows("grade_due_at", "grade", "actual_return_pct", "graded_at");
    const secondaryCount = await gradeDueRows("grade_due_at_secondary", "grade_secondary", "actual_return_pct_secondary", "graded_at_secondary");
    const horizonCount = await gradeUntilCaughtUp(gradeHorizonRows);
    const dayLongStamped = await backfillDayLongFields();
    if (dayLongStamped) console.log(`Verdict day/long backfill: ${dayLongStamped} row(s) stamped.`);
    const dayCount = await gradeUntilCaughtUp(() => gradeWindowRows("day"));
    const longCount = await gradeUntilCaughtUp(gradeLongRows);
    const bracketBackfilled = await backfillLongBracket();
    if (bracketBackfilled) console.log(`LONG bracket backfill: ${bracketBackfilled} graded call(s) scored.`);
    const dayRecovered = await backfillDayCallsFromJobs();
    if (dayRecovered) console.log(`Day call backfill: ${dayRecovered} DAY read(s) attached from day_refinement_jobs.`);
    const dayCallCount = await gradeUntilCaughtUp(gradeDayCallRows);
    await gradeShadowTrials().catch(e => console.error("gradeShadowTrials:", e.message));
    await gradeShadowLong().catch(e => console.error("gradeShadowLong:", e.message));
    await backfillTradePaths().catch(e => console.error("backfillTradePaths:", e.message));
    if (primaryCount || secondaryCount || horizonCount || dayCount || longCount || dayCallCount) {
      console.log(`Verdict grading sweep: ${primaryCount} primary, ${secondaryCount} secondary, ${horizonCount} horizon, ${dayCount} day, ${longCount} long, ${dayCallCount} DAY-call row(s) graded.`);
    }
    if (horizonCount || dayCount || longCount || dayCallCount) clearAccuracyCaches();
    maybeRunLearningJobs().catch(e => console.error("[LEARNING]:", e.message));
  } catch (e) {
    console.error("runVerdictGradingSweep:", e.message);
  } finally {
    verdictGradingSweepRunning = false;
  }
}
setInterval(() => { runVerdictGradingSweep().catch(e => console.error("runVerdictGradingSweep:", e.message)); }, 30 * 60 * 1000);
// One pass shortly after boot so a deploy doesn't wait 30 minutes to work
// through any backlog (e.g. the Sep 29, 2026 horizon backfill).
setTimeout(() => { runVerdictGradingSweep().catch(e => console.error("runVerdictGradingSweep:", e.message)); }, 60 * 1000);
// Audit trail: rebuild dial history once after boot (the nightly learning
// job keeps it current from then on).
setTimeout(() => {
  syncInferredDialChanges().then(n => { if (n) console.log(`Dial audit: ${n} change(s) rebuilt from verdict history.`); })
    .catch(e => console.error("syncInferredDialChanges:", e.message));
}, 90 * 1000);

// ─── PROPOSAL 3 — FIXED-PROXY REGIME VALIDATION (Aug 13, 2026) ────────
// gates-extended.js's regimeValidation()/resolveFixedProxyBreak() have
// existed since Patch 4 but were never wired up -- they need a place to
// persist state on a weekly cadence (lighter than Patch 2's quarterly
// dynamic-proxy recompute above, since this is a health check on the fixed
// Taiwan/Korea proxy assignment itself, not a full re-derivation). Same
// shape as proxy_resolution above: gracefully no-ops (always returns null,
// meaning "no regime signal, proceed normally" to hasForceDownAuthority) if
// Supabase isn't configured or the table doesn't exist yet.
const REGIME_RECOMPUTE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // weekly

async function getCachedRegimeState(symbol) {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from("proxy_regime_state")
      .select("*")
      .eq("ticker", symbol)
      .maybeSingle();
    if (error || !data) return null;
    const ageMs = Date.now() - new Date(data.computed_at).getTime();
    if (ageMs > REGIME_RECOMPUTE_MAX_AGE_MS) return null;
    return data;
  } catch (e) {
    console.error(`getCachedRegimeState ${symbol}:`, e.message);
    return null;
  }
}

async function saveRegimeState(symbol, proxySymbol, result) {
  if (!supabase) return;
  try {
    await supabase.from("proxy_regime_state").upsert({
      ticker:       symbol,
      proxy_symbol: proxySymbol,
      state:        result.state,
      action:       result.action,
      rolling_r:    result.rolling ?? null,
      baseline_r:   result.baseline ?? null,
      computed_at:  new Date().toISOString(),
    }, { onConflict: "ticker" });
  } catch (e) {
    console.error(`saveRegimeState ${symbol}:`, e.message);
  }
}

// Generalized (Sep 13, 2026) from "Taiwan/Korea semis only" to every static
// PROXY_RULES category -- regimeValidation() itself was always generic (any
// two close series), it just never got called for anything but the one
// category it launched with. Caller (refreshMarketEntry) now invokes this
// for ANY ticker with a static classification, not just AI/Semiconductor --
// a dynamically-resolved (DEFAULT_PROXY) ticker is still skipped, since it
// already gets its own quarterly correlation check via resolveGate5's
// Dynamic Proxy Resolution Algorithm, and running this too would just be a
// second, redundant correlation compute for the same relationship.
// proxySymbol is the classification's own first proxy symbol (a multi-
// symbol proxy like "USO + GLD" correlates against its first symbol only,
// as a representative series -- the same simplification Gate 5's own
// evaluateProxyStatus() already makes when averaging multi-symbol % moves).
// tickerCloses is the ticker's own ascending daily closes (already fetched
// by refreshMarketEntry for Gate 1 -- reused here, no extra fetch); the
// proxy's own closes are fetched fresh only on a cache miss, so this adds
// an Alpaca call at most once a week per gated ticker, never on every
// /ticker/:symbol refresh. The cached row's own proxy_symbol is checked
// against the one requested -- a classification/proxy reassignment can't
// silently reuse a correlation computed against a now-wrong instrument.
// Best-fit proxy (Oct 28, 2026): a rule can list several proxy symbols
// ("USO + GLD" for Commodities). The check used to use only the FIRST one, so
// gold/silver/miners were measured against oil and all read BROKEN (r < 0).
// Now every listed symbol is tried and the best-correlated one is kept and
// saved as proxy_symbol. Symbols with no US daily bars (KOSPI) are skipped.
// Multi-symbol rows cached before this fix are recomputed once.
const REGIME_BEST_FIT_SINCE_MS = Date.parse("2026-10-28T00:00:00Z");
async function resolveProxyRegime(symbol, tickerCloses, proxySymbols) {
  const list = (Array.isArray(proxySymbols) ? proxySymbols : [proxySymbols]).filter(Boolean);
  if (!tickerCloses || !list.length) return null;

  const cached = await getCachedRegimeState(symbol);
  const cacheFresh = cached && list.includes(cached.proxy_symbol)
    && (list.length === 1 || Date.parse(cached.computed_at) >= REGIME_BEST_FIT_SINCE_MS);
  if (cacheFresh) {
    const checkedDate = new Date(cached.computed_at).toLocaleDateString("en-US",
      { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" });
    return {
      state: cached.state, action: cached.action,
      rolling: cached.rolling_r, baseline: cached.baseline_r,
      note: `Cached weekly regime check (${checkedDate}): ${cached.state}${list.length > 1 ? ` vs ${cached.proxy_symbol}` : ""}.`,
      proxySymbol: cached.proxy_symbol,
    };
  }

  const tried = [];
  for (const sym of list) {
    const proxyCloses = await fetchDailyCloses(sym, 130);
    if (proxyCloses) tried.push({ symbol: sym, result: gx.regimeValidation(tickerCloses, proxyCloses) });
  }
  const pick = ah.pickBestRegime(tried);
  if (!pick) return null;
  const best = pick.result, bestSymbol = pick.symbol;
  if (best.state !== "UNKNOWN") {
    await saveRegimeState(symbol, bestSymbol, best);
    syncCorrelationToGraph(symbol, bestSymbol, best.rolling, best.state, "regime_check");
  }
  return { ...best, proxySymbol: bestSymbol };
}

// ─── PROPOSAL 3 PREWARM — proactive correlation-table sweep (Sep 13, 2026) ──
// Every regime check above only ever ran LAZILY — the first time a real
// user happened to analyze that specific ticker after its cached row (if
// any) went stale. Cheap, but it also means a ticker nobody's checked
// recently sits with no fresh correlation number at all, even though the
// confidence-ceiling clamp in /analyze now depends on one for every static
// category, not just Taiwan/Korea semis. This sweep walks every ticker
// PROXY_RULES itself names (the real classification data, via
// gx.PROXY_RULES — not a second, hand-maintained copy of the same list
// that could drift out of sync with it) once a day and calls the exact
// same resolveProxyRegime() a live /ticker/:symbol request would, so its
// own weekly cache (REGIME_RECOMPUTE_MAX_AGE_MS above) is usually already
// warm by the time a real request needs it.
//
// Deliberately NOT a separate service or process — same in-process
// setInterval pattern already used above for runVerdictGradingSweep(). A
// real standalone worker would mean its own deploy, its own monitoring,
// and (per Render's own pricing — see the Neo4j seed cron job elsewhere in
// this codebase's history) its own recurring cost, for a job cheap enough
// to just run inline: PROXY_RULES names at most a few dozen tickers total
// across every category, each needing at most 2 already-throttled Alpaca
// calls (the ticker's own closes, the proxy's) — nowhere near enough
// volume to need its own rate budget or infrastructure. Sequential, not
// Promise.all, with a small pace delay between tickers — this is a
// background nice-to-have and should never compete with a real user's
// live request for alpacaThrottle() headroom.
const REGIME_PREWARM_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily
const REGIME_PREWARM_DELAY_MS = 2000; // pace between tickers, not a burst
// Candidate Probation bridge (Sep 22, 2026): the sweep above only ever
// warmed proxy_regime_state -- a BROKEN read there never, on its own,
// triggered the real re-resolution search (resolveGate5's dynamic-proxy
// branch, which is what actually writes a proxy_resolution row and puts a
// ticker on Candidate Probation). That only ran when a live /analyze or
// /ticker/:symbol request happened to reach resolveGate5() for that exact
// symbol afterward. Confirmed live (Sep 22, 2026 audit): every one of the
// 11 real BROKEN tickers at the time had ZERO proxy_resolution row, ever,
// despite this sweep having marked them BROKEN daily, on autopilot,
// across the whole ticker universe, for over a week. The two systems were
// simply decoupled -- regime tracking ran independent of real traffic,
// candidate resolution didn't. Given this app's real usage volume, that
// gap could sit open indefinitely on its own.
async function resolveCandidateIfBroken(symbol, tickerCloses, regime) {
  if (regime?.state !== "BROKEN") return;
  try {
    // metrics:null -- resolveGate5's own classifyTicker call needs no
    // sectorInfo hint for a symbol already resolved off PROXY_RULES' own
    // tickers list (same reasoning as staticRule above); tickerCloses is
    // reused from the regime check that just ran, no extra fetch.
    // forceRecompute:false so an existing, still-fresh proxy_resolution
    // row (7-day probation / 90-day promoted cache) is reused rather than
    // redundantly re-searched every single day this sweep runs.
    await resolveGate5(symbol, null, tickerCloses, false, regime);
  } catch (e) {
    console.error(`resolveCandidateIfBroken ${symbol}:`, e.message);
  }
}

async function runRegimePrewarmSweep() {
  if (!supabase) return;
  const tickers = new Set();
  for (const rule of gx.PROXY_RULES) {
    for (const t of rule.tickers || []) tickers.add(t);
  }
  for (const symbol of tickers) {
    try {
      // No sectorInfo needed — every symbol here came directly off a rule's
      // own `tickers` list, so classifyTicker's direct-ticker-match branch
      // resolves it without ever needing the keyword fallback.
      const staticRule = gx.classifyTicker(symbol, null);
      const proxySymbols = staticRule.proxy?.symbols || [];
      if (proxySymbols.length) {
        const tickerCloses = await fetchDailyCloses(symbol);
        if (tickerCloses) {
          const regime = await resolveProxyRegime(symbol, tickerCloses, proxySymbols);
          await resolveCandidateIfBroken(symbol, tickerCloses, regime);
        }
      }
    } catch (e) {
      console.error(`runRegimePrewarmSweep ${symbol}:`, e.message);
    }
    await new Promise(r => setTimeout(r, REGIME_PREWARM_DELAY_MS));
  }
}
// The sweep used to run only on the 24h interval, which a restart resets --
// and Tra redeploys several times a day, so it almost never ran (Oct 28,
// 2026). Now it also runs ~2 min after boot, and at most once per ET day:
// the daily tick and the boot run share runRegimePrewarmOncePerDay().
const REGIME_PREWARM_BOOT_DELAY_MS = 2 * 60 * 1000;
let regimePrewarmLastDateET = null;
function runRegimePrewarmOncePerDay() {
  const today = etDateStr(new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" })));
  if (regimePrewarmLastDateET === today) return;
  regimePrewarmLastDateET = today;
  runRegimePrewarmSweep()
    .then(() => console.log(`runRegimePrewarmSweep: done (${today})`))
    .catch(e => console.error("runRegimePrewarmSweep:", e.message));
}
setTimeout(runRegimePrewarmOncePerDay, REGIME_PREWARM_BOOT_DELAY_MS);
setInterval(runRegimePrewarmOncePerDay, 60 * 60 * 1000);

// Maps a resolveFixedProxyBreak()-shaped result (fresh or reconstructed from
// a cached row) into a proxyRule-compatible object: ah.evaluateProxyStatus() can
// consume it unchanged (reads rule.proxy.symbols/name/rationale), and /analyze
// reads the extra tier/forceDownAuthority/sizingOverride/etc fields directly
// off the same object once it round-trips back through req.body.
//
// candidateConfirms (Sep 13, 2026, candidate probation): only meaningful when
// resolved.tier === "primary" -- a fresh 'primary' result only reports as the
// real, forceDown-authorized "primary" tier once the SAME symbol has cleared
// PROXY_PRIMARY_FLOOR on PROXY_CANDIDATE_REQUIRED_CONFIRMS consecutive checks;
// below that it reports as the new "candidate" tier (no forceDown authority,
// QUARTER sizing) -- see the comment on saveProxyResolution/
// getCachedProxyResolution above for how the streak itself is tracked.
function buildDynamicProxyRule(resolved, candidateConfirms) {
  if (resolved.tier === "primary" && !proxyCandidatePromoted(candidateConfirms)) {
    const n = candidateConfirms || 0;
    return {
      category: "Dynamic",
      proxy: {
        name: `${resolved.proxy} (candidate proxy, evaluating${resolved.r != null ? `, r=${resolved.r.toFixed(2)}` : ""})`,
        symbols: [resolved.proxy],
        rationale: `Searching for a new proxy after the prior one broke down. ${resolved.proxy} clears the primary ` +
          `correlation floor but hasn't earned sustainable correlation yet (${n}/${PROXY_CANDIDATE_REQUIRED_CONFIRMS} ` +
          `consecutive confirms) -- trades on Gate 0 + its own price-action gates alone until promoted. Re-checked weekly.`,
      },
      tier: "candidate",
      forceDownAuthority: false,
      sizingOverride: "QUARTER",
      dynamicallyResolved: true,
    };
  }
  if (resolved.tier === "primary" || resolved.tier === "secondary") {
    return {
      category: "Dynamic",
      proxy: {
        name: `${resolved.proxy} (dynamically resolved${resolved.r != null ? `, r=${resolved.r.toFixed(2)}` : ""})`,
        symbols: [resolved.proxy],
        rationale: resolved.note,
      },
      tier: resolved.tier,
      forceDownAuthority: !!resolved.forceDownAuthority,
      dynamicallyResolved: true,
    };
  }
  // fundamentals-confirmed / fundamentals-speculative — no market-data proxy
  // symbols exist for these tiers; per spec they trade on Gate 0 alone, so we
  // reuse DEFAULT_PROXY's SPY+IWM broad-market symbols as the closest
  // equivalent to "Gate 0 only" and it can never independently force DOWN.
  const isSpeculative = resolved.tier === "fundamentals-speculative";
  return {
    ...DEFAULT_PROXY,
    proxy: { ...DEFAULT_PROXY.proxy, rationale: resolved.note },
    tier: resolved.tier,
    forceDownAuthority: false,
    dynamicallyResolved: true,
    sizingOverride: isSpeculative ? "QUARTER" : "NORMAL",
    autoExecuteStop: isSpeculative,
    elevatedCapCeiling: isSpeculative,
  };
}

// ─── NEO4J GRAPH SYNC — correlation/classification edges (Sep 2, 2026) ──
// Persists the two proxy-related computations this file was already
// doing (static PROXY_RULES classification, the Dynamic Proxy Resolution
// Algorithm's correlation coefficient) into the graph's new :Sector/
// :CLASSIFIED_AS/:CORRELATES_WITH shape (neo4j-graph.js) -- feeds the
// Agitator Gauge's comps (fetchGraphPeers below) and /scorecard's
// per-ticker peer-accuracy breakdown (Proposal 7). Fire-and-forget
// (never awaited at the call site) and internally fail-safe (never
// throws) -- same posture as every other Neo4j call in this file; a
// down/unconfigured graph must never add latency or a failure mode to
// the hot /ticker/:symbol path these run from.
//
// Classification sync is deduped per-process (a Set, not a cache with
// TTL) -- a ticker's STATIC classification never changes at runtime, so
// writing it more than once per process lifetime is pure waste, and this
// runs on every /ticker/:symbol refresh for the common (static) case,
// unlike the correlation sync below which only fires on the already-rare
// dynamic-resolution/regime-check paths.
const graphClassificationSynced = new Set();
function sectorIdFor(category) {
  return category.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}
function syncClassificationToGraph(symbol, category, tier) {
  if (!kg.isConfigured() || graphClassificationSynced.has(symbol)) return;
  graphClassificationSynced.add(symbol);
  (async () => {
    try {
      const sectorId = sectorIdFor(category);
      await kg.upsertSector({ sector_id: sectorId, name: category });
      await kg.upsertClassification(symbol, sectorId, { tier });
    } catch (e) {
      console.error(`syncClassificationToGraph ${symbol}:`, e.message);
    }
  })();
}
function syncCorrelationToGraph(symbol, proxySymbol, coefficient, tier, source) {
  if (!kg.isConfigured() || !proxySymbol) return;
  kg.upsertCorrelation(symbol, proxySymbol, { coefficient, tier, source })
    .catch(e => console.error(`syncCorrelationToGraph ${symbol}:`, e.message));
}

// regime (optional 5th param, Proposal 3, Aug 13 2026): the caller's
// already-resolved weekly regime check (generalized Sep 13, 2026 to every
// static category -- see resolveProxyRegime's own comment -- null only for
// a dynamically-resolved DEFAULT_PROXY ticker). A BROKEN regime strips the
// static rule's authority to stay fixed -- falls through to the Dynamic
// Proxy Resolution Algorithm below exactly like a DEFAULT_PROXY ticker,
// instead of returning the static rule unconditionally. This is the
// "graduates into the dynamic system, triggered by breakdown instead of
// onboarding" fallback the proposal describes.
//
// Widened Sep 13, 2026 (same day, direct follow-up) from AI/Semiconductor
// only to every static category -- "if a ticker breaks proxy there should
// be a search for new [proxy]." This is now safe to widen unconditionally:
// the forceDown-authority concern flagged when this was first scoped down
// ("would that category start earning forceDown authority too?") doesn't
// actually apply here -- the fallthrough's own forceDownAuthority is set
// per-tier inside buildDynamicProxyRule() (true only for a genuinely
// promoted "primary" proxy, never for "candidate"/"secondary"/fundamentals-
// *), completely independent of FORCEDOWN_EXEMPT's category-scoped
// TAIWAN_PROXY/GATE_5_KOREA entries (those govern only the STATIC fixed-
// proxy path's own forceDown authority, checked separately in /analyze via
// tickerGating -- see the comment there). And with candidate probation
// (above) now gating a fresh 'primary' result behind
// PROXY_CANDIDATE_REQUIRED_CONFIRMS consecutive checks before it can even
// report as "primary" at all, a newly-found replacement proxy for ANY
// category earns real forceDown authority only after proving itself, not
// off one lucky snapshot -- closing the actual gap this widening used to
// risk opening.
async function resolveGate5(symbol, metrics, tickerCloses, forceRecompute, regime) {
  const staticRule = classifyTicker(symbol, metrics?.sectorInfo);
  const regimeBroken = staticRule !== DEFAULT_PROXY && regime?.state === "BROKEN";
  if (staticRule !== DEFAULT_PROXY && !regimeBroken) {
    syncClassificationToGraph(symbol, staticRule.category, "primary");
    return { ...staticRule, tier: "primary", forceDownAuthority: false, dynamicallyResolved: false };
  }

  if (!forceRecompute) {
    const cached = await getCachedProxyResolution(symbol);
    if (cached) {
      // Plain-English note, not raw cache internals — this reaches the UI
      // verbatim via proxyRule.proxy.rationale, and a bare ISO timestamp +
      // "r=0.928" correlation coefficient read as debug output to a user,
      // not an explanation. Same info, described instead of dumped.
      const checkedDate = new Date(cached.computed_at).toLocaleDateString("en-US",
        { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" });
      const coherencePct = cached.correlation_r != null
        ? `${Math.round(Number(cached.correlation_r) * 100)}% coherence` : null;
      return buildDynamicProxyRule({
        tier: cached.tier,
        proxy: cached.proxy_symbol,
        r: cached.correlation_r,
        note: `Proxy match confirmed via price correlation` +
          (coherencePct ? ` (${coherencePct})` : "") +
          `. Last checked ${checkedDate}.`,
      }, cached.candidate_confirms);
    }
  }

  if (!tickerCloses) {
    // No candle history to correlate — fall back to the static default,
    // same behavior as before Patch 2 existed.
    return { ...DEFAULT_PROXY, tier: "primary", forceDownAuthority: false, dynamicallyResolved: false };
  }

  const candidateEntries = await Promise.all(
    GATE5_CANDIDATE_SYMBOLS.map(async sym => [sym, await fetchDailyCloses(sym, 130)])
  );
  const candidateBasket = {};
  for (const [sym, closes] of candidateEntries) if (closes) candidateBasket[sym] = closes;

  const fundamentals = {
    yearsPublic: metrics?.yearsPublic,
    marketCap:   metrics?.marketCap,
    avgVol20d:   metrics?.avgVol20d,
    ivRank:      undefined, // Finnhub free tier doesn't provide IV — deliberate conservative bias, see gates-extended.js
  };

  const resolved = gx.resolveFixedProxyBreak(tickerCloses, candidateBasket, fundamentals);
  const saved = await saveProxyResolution(symbol, resolved, forceRecompute ? "pre_gate_hard_trigger" : "quarterly");
  syncCorrelationToGraph(symbol, resolved.proxy, resolved.r, resolved.tier,
    forceRecompute ? "pre_gate_hard_trigger" : "quarterly");
  return buildDynamicProxyRule(resolved, saved?.candidateConfirms);
}

// ─── CLAUDE MODEL CHOICE + USAGE LOGGING (Sep 28, 2026) ───────────────
// The Anthropic account hit its monthly usage cap Sep 27. /analyze -- the
// verdict itself -- stays on Sonnet; the short, structured side jobs
// (Sector Pulse's 2-sentence summary, Agitator headline scoring, Agitator
// topical article pick/extraction) moved to Haiku 4.5 at 1/3 the price.
// Topical extraction stays guarded by classifyEntityMatch() either way, so
// a weaker pick can't put a wrong company on the card.
const CLAUDE_MODEL_ANALYZE = "claude-sonnet-4-6";

// Prompt-cache warm gate for /analyze (Oct 28, 2026). Analyze All fires up to
// 15 calls at once; with a cold cache every one of them paid the 1.25x cache
// WRITE for the ~4.4k-token rules block (Render logs, Oct 21-27: whole
// batches at cache_write=4377, cache_read=0), because none could read an
// entry another hadn't finished writing. Now, when the cache is cold, one
// tiny request (max_tokens 1, same model + same system block) writes it and
// every concurrent call waits on that before sending, so they read it at
// ~0.1x. A warm cache (any hit in the last ANALYZE_CACHE_WARM_MS) skips the
// gate. Never blocks longer than ANALYZE_WARM_WAIT_MS; a failed warm-up just
// lets calls proceed as before.
const ANALYZE_CACHE_WARM_MS = 4 * 60 * 1000;   // cache lives 5 min, refreshed on every hit
const ANALYZE_WARM_WAIT_MS = 8000;
let analyzeCacheWarmAt = 0;
let analyzeCacheWarming = null;
function noteAnalyzeCacheUse(usage) {
  if (usage && ((usage.cache_read_input_tokens || 0) > 0 || (usage.cache_creation_input_tokens || 0) > 0)) analyzeCacheWarmAt = Date.now();
}
async function ensureAnalyzeCacheWarm(apiKey) {
  if (Date.now() - analyzeCacheWarmAt < ANALYZE_CACHE_WARM_MS) return;
  if (!analyzeCacheWarming) {
    analyzeCacheWarming = (async () => {
      const res = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: CLAUDE_MODEL_ANALYZE, max_tokens: 1, temperature: 0,
          system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: "ok" }],
        }),
      }, ANALYZE_WARM_WAIT_MS);
      if (!res.ok) { console.error(`analyze cache warm: Anthropic ${res.status}`); return; }
      const data = await res.json();
      logClaudeUsage("analyze-warm", data.usage);
      noteAnalyzeCacheUse(data.usage);
    })().catch(e => console.error("analyze cache warm:", e.message)).finally(() => { analyzeCacheWarming = null; });
  }
  await Promise.race([analyzeCacheWarming, new Promise(r => setTimeout(r, ANALYZE_WARM_WAIT_MS))]);
}
const CLAUDE_MODEL_LIGHT   = "claude-haiku-4-5";

// One line per Claude call so spend can be checked against the Anthropic
// bill (Tra never recorded token usage before). cache_read > 0 on /analyze
// confirms the SYSTEM_PROMPT prompt cache is actually hitting.
function logClaudeUsage(label, usage) {
  if (!usage) return;
  console.log(`[CLAUDE USAGE] ${label} in=${usage.input_tokens || 0} out=${usage.output_tokens || 0} cache_read=${usage.cache_read_input_tokens || 0} cache_write=${usage.cache_creation_input_tokens || 0}`);
}

// Sector Pulse (Oct 19-20, 2026). The input is words only -- the leaning,
// direction, and leading/lagging groups (ah.buildPulseWords) -- so the Pulse
// can't repeat the numbers in the grid above it, and it only changes when one
// of those words changes. An identical input reuses the last summary. Any
// reply that still contains a number is swapped for ah.pulseFallbackText().
let lastPulseInput = null, lastPulseText = null;
let pulseInFlight = null, pulseInFlightInput = null;
const PULSE_WAIT_MS = 8000;

function pulseInputFor(marketData) {
  // Words only -- no numbers -- so the Pulse can't echo the grid above it
  // (ah.buildPulseWords). BTC isn't one of the groups, so the overnight
  // 24/7-crypto churn stays out too.
  return ah.buildPulseWords(marketData);
}

async function generatePulse(marketData) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const msg = pulseInputFor(marketData);
  if (msg === lastPulseInput && lastPulseText) return lastPulseText;
  if (pulseInFlight && pulseInFlightInput === msg) return pulseInFlight;
  pulseInFlightInput = msg;
  pulseInFlight = (async () => {
    try {
      const res = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: CLAUDE_MODEL_LIGHT, max_tokens: 120,
          temperature: 0,
          system: PULSE_PROMPT,
          messages: [{ role: "user", content: `${msg}\nWrite the 2-sentence pulse.` }],
        }),
      }, 20000);
      if (!res.ok) throw new Error(`Anthropic ${res.status}`);
      const data = await res.json();
      logClaudeUsage("pulse", data.usage);
      let text = data.content?.[0]?.text?.trim() || null;
      // Backstop: a reply with any number in it is replaced by the
      // rule-built sentence, so repeated numbers never reach the screen.
      if (!text || ah.pulseHasNumbers(text)) {
        if (text) console.warn("Pulse: model reply had numbers, using fallback:", text.slice(0, 160));
        text = ah.pulseFallbackText(marketData);
      }
      lastPulseInput = msg; lastPulseText = text;
      return text;
    } catch(e) { return ah.pulseFallbackText(marketData); }
    finally { pulseInFlight = null; pulseInFlightInput = null; }
  })();
  return pulseInFlight;
}

// Waits for the Pulse that matches `marketData` so the refresh goes out with
// a summary built from the same numbers as the grid. If it takes longer than
// PULSE_WAIT_MS, the caller gets {pulse:null, pending} and sends the old one,
// then swaps the new one into the cache when it lands.
async function pulseForSnapshot(marketData) {
  const p = generatePulse(marketData);
  const TIMEOUT = Symbol("timeout");
  const r = await Promise.race([p, new Promise(res => setTimeout(() => res(TIMEOUT), PULSE_WAIT_MS))]);
  return r === TIMEOUT ? { pulse: null, pending: p } : { pulse: r || null, pending: null };
}

// ─── HEALTH CHECK ─────────────────────────────────────────────────
// ── USER STATUS ───────────────────────────────────────────────────
app.get("/status", async (req, res) => {
  const status = await credits.getUserStatus(req.userKey, req.userTier);
  res.json(status);
});

// Company-name -> ticker lookup, powering Import's free-text entry
// (shared/watchlist.ts's addTickers()). Free, no credit cost -- a plain
// data lookup like /ticker/:symbol, not an AI call like /analyze.
// ─── Live prices for auto-refresh (Oct 28, 2026) ──────────────────────
// Mr. T: refresh data as often as new data exists while the market is open,
// with no AI involved. Two speeds: the app polls GET /prices every 60s for
// price / % change / pill color, and re-fetches the full card on its tier's
// own cache window (Free 15 / Starter 5 / Pro 1 min, unchanged). Prices for
// every requested symbol come from ONE Alpaca multi-symbol snapshot call
// (IEX feed, real time) through alpacaGet()'s shared throttle, cached 30s
// per symbol across all users -- so the cost doesn't grow with users or
// watchlist size the way per-ticker Finnhub quotes would (60/min free cap).
// Regular session only; outside it the endpoint answers without calling
// Alpaca and the cards keep their last full-refresh values.
const LIVE_PRICE_TTL_MS = 30 * 1000;
const LIVE_PRICE_MAX_SYMBOLS = 60;
const livePriceCache = new Map();     // symbol -> { data: {price, pct}, time }
async function fetchLivePrices(symbols) {
  const now = Date.now();
  const out = {};
  const stale = [];
  for (const sym of symbols) {
    const hit = livePriceCache.get(sym);
    if (hit && now - hit.time < LIVE_PRICE_TTL_MS) out[sym] = hit.data; else stale.push(sym);
  }
  if (stale.length && alpacaKeys()) {
    try {
      const data = await alpacaGet(`/v2/stocks/snapshots?symbols=${stale.map(encodeURIComponent).join(",")}&feed=iex`);
      const snaps = (data && data.snapshots) || data || {};
      const pcFreshMs = 18 * 60 * 60 * 1000; // a prev close from today's session, not last week's
      for (const sym of stale) {
        const pcEntry = prevCloseBySymbol.get(sym);
        const pc = pcEntry && now - pcEntry.time < pcFreshMs ? pcEntry.pc : null;
        const lp = ah.livePriceFromSnapshot(snaps[sym], pc);
        if (lp) { out[sym] = lp; livePriceCache.set(sym, { data: lp, time: now }); }
      }
    } catch (e) {
      console.error("fetchLivePrices:", e.message);
    }
  }
  return out;
}

app.get("/prices", async (req, res) => {
  const symbols = [...new Set(String(req.query.symbols || "").split(",")
    .map(s => s.trim().toUpperCase())
    .filter(s => /^[A-Z]{1,5}(\.[A-Z])?$/.test(s)))].slice(0, LIVE_PRICE_MAX_SYMBOLS);
  if (!isMarketOpen()) return res.json({ marketOpen: false, prices: {} });
  if (!symbols.length) return res.json({ marketOpen: true, prices: {} });
  res.json({ marketOpen: true, prices: await fetchLivePrices(symbols) });
});

app.get("/lookup", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "q is required" });
  try {
    const match = await resolveCompanyEntity(q);
    // Fix 1 (entity resolution): only an 'exact' match is trusted enough to
    // silently add a ticker to someone's watchlist via Import -- a
    // 'partial'/'none' result reports as a plain miss here (no confirm-UI
    // for Import in this pass, unlike the Agitator's own suggestion flow
    // below), which is strictly safer than the old "any fuzzy hit wins"
    // behavior this endpoint had before.
    const symbol = match && match.matchType === "exact" ? match.symbol : null;
    res.json({ symbol });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PROPOSAL 5 — GET /agitator (Aug 26, 2026) ────────────────────────
// Free (no credit deduction) and Pro-gated for now (tierConfig.agitator),
// per the same Pro-first rollout as Proposal 7. "Full" (expanded comps +
// a second corroborating news source) reuses tierConfig.tracker -- already
// Pro/Shark-exclusive, same reuse-an-existing-flag reasoning as
// /scorecard's own breakdown gate, rather than a second new flag for the
// identical tier split.
// Reworked Aug 26, 2026 (same day) after direct feedback that two separate
// inputs ("ticker/company" + an optional headline box) wasn't what was
// asked for -- one box that "recognizes context from a company like a
// real search engine designed for the stock market." A short, name-shaped
// query (<=4 words, no sentence-ending punctuation) resolves exactly as
// before -- zero behavior change for the common "type AAPL"/"type Tesla"
// case. A longer, sentence-shaped query is treated as a pasted headline/
// rumor: still tried as a literal company-name search first (Finnhub's
// own fuzzy search occasionally still surfaces the right hit), and if
// that misses, this pulls out capitalized proper-noun-looking phrases
// from the text and tries each in turn -- the same searchSymbolByName()
// lookup, just fed better candidates than the raw sentence. Either way,
// the one thing typed becomes both the resolved symbol AND (for the
// headline-shaped path) the exact headline scored/displayed, since the
// user typed the real thing to check.
const CANDIDATE_STOPWORDS = new Set(["The","This","That","These","Those","A","An","Is","Are","Was","Were","Why","How","What","When","Where","Who","Will","Could","Should","Would","New","Real","Big","Not","And","But","For","With","After","Before","Amid","Says","Said","It","Its","There","Here"]);
// EVENT_NAME_MARKERS / containsEventNameMarker (a hand-maintained keyword
// blocklist for scheduled-event names like "Symposium"/"Summit" that kept
// getting bypassed by new phrasings -- different casing, then a phrase
// with no marker word at all) removed Sep 1 2026, superseded by Fix 1's
// classifyEntityMatch above: comparing the query AS TYPED (never a
// decomposed single word) against Finnhub's own returned company name
// rejects "Jackson Hole Economic Policy Symposium" vs "Jackson Financial
// Inc" as 'none' on its own -- the query has four words the canonical name
// doesn't contain -- with no keyword list needed. A single decomposed word
// like "Jackson" alone can still classify as 'partial' against "Jackson
// Financial Inc", but 'partial' is never auto-accepted (see the
// resolution logic in /agitator below) -- worst case it surfaces an
// unconfirmed "Did you mean" suggestion, never a silent wrong resolve.
function extractCompanyCandidates(text) {
  const words = String(text).split(/\s+/);
  const runs = [];
  let current = [];
  for (const w of words) {
    // Strip a possessive suffix ('s / ’s) BEFORE the shape test, so
    // "Nvidia's" -> "Nvidia" instead of failing the shape test outright
    // on the internal apostrophe and silently dropping the one word that
    // matters most in a real headline like "Nvidia's Real Story...".
    let clean = w.replace(/['’]s$/i, "");
    clean = clean.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, "");
    // A token that itself contains a digit (Q3, G20, iPhone15) is
    // alphanumeric jargon, not a plain capitalized word -- stripping its
    // trailing digits down to a bare leftover letter ("G20" -> "G") lets
    // that fragment pass the shape test below and silently splice two
    // otherwise-unrelated runs together across it. Confirmed live (Sep 1,
    // 2026): a real Agitator query ending "...From His G20 Speech"
    // decomposed into "...From His G Speech" as one meaningless merged
    // candidate, wasting a Finnhub call (422) on a string that was never
    // going to resolve. Force a run break on the ORIGINAL token here
    // instead, exactly like a lowercase word already does -- this also
    // improves the "Tesla Q3 Earnings" case the comment above already
    // anticipated: "Tesla" now becomes its own clean run immediately
    // rather than only surfacing as a fallback individual word after a
    // "Tesla Q Earnings" merged run is tried and fails first.
    const hasDigit = /\d/.test(w);
    if (!hasDigit && clean && /^[A-Z][a-zA-Z]*$/.test(clean) && !CANDIDATE_STOPWORDS.has(clean)) {
      current.push(clean);
    } else {
      if (current.length) runs.push(current.join(" "));
      current = [];
    }
  }
  if (current.length) runs.push(current.join(" "));
  // Also add each run's own individual words as fallback candidates -- an
  // incidental adjacent capitalized token (a mid-sentence "Q3" cleaning to
  // "Q", a trailing "CEO") can merge into an otherwise-useful run (e.g.
  // "Tesla Q"), and the merged phrase may not resolve on its own even
  // though the real company name inside it would. Tried after every full
  // run, never instead of one.
  const candidates = [];
  for (const run of runs) {
    const parts = run.split(" ");
    candidates.push(run);
    if (parts.length > 1) candidates.push(...parts);
  }
  // Longest runs first -- "Roundhill Memory ETF" is a better candidate than
  // its own substring "Roundhill" alone -- then dedupe while preserving order.
  const seen = new Set();
  return candidates.sort((a, b) => b.split(" ").length - a.split(" ").length).filter(r => {
    const k = r.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

app.get("/agitator", async (req, res) => {
  if (!req.tierConfig?.agitator) {
    return res.status(403).json({ error: "Agitator Gauge not available on this tier yet" });
  }
  if (!checkAgitatorRateLimit(req.userKey)) {
    return res.status(429).json({ error: "Too many Agitator checks this hour — try again later." });
  }
  const raw = String(req.query.q || "").trim();
  if (!raw) return res.status(400).json({ error: "q is required" });
  // Legacy separate `headline` param still honored if a not-yet-updated
  // client sends it, but the single-box client below never does.
  let headlineOverride = req.query.headline ? String(req.query.headline).trim() : null;

  // Commodity/currency spot code (xau/xag) -- checked first and short-
  // circuits entirely: none of the ticker-resolution logic below applies
  // (there's no company to resolve). Always returns its own commodity
  // result and never falls through to company resolution/the topical-news
  // fallback -- a live report confirmed the old fall-through behavior
  // surfaced an unrelated Benzinga article for a metal once the forex
  // spot-price fetch failed, which reads as broken, not a graceful
  // degrade. The real fix: fetch the spot price AND the tradable proxy
  // ticker's own live quote (GLD/SLV, via the same reliable fetchQuote()
  // every other ticker on this page uses) concurrently, and build a
  // result from whichever succeeded -- the proxy quote is the guaranteed
  // half, since it doesn't depend on any forex-data entitlement.
  const commodityCode = resolveCommodityCode(raw);
  const commodityEntry = commodityCode ? COMMODITY_CODES[commodityCode] : null;
  if (commodityEntry) {
    // Same isFull gate Path B uses just below (req.tierConfig?.tracker,
    // true for Pro/Shark) -- kept consistent so every Agitator result
    // shape follows the identical "composite always, sub-factors Pro-only"
    // rule, not a commodity-specific variant.
    const isFullCommodity = !!req.tierConfig?.tracker;
    // Mandatory rule (CLAUDE.md, Sep 5 2026): every Agitator query,
    // commodities included, gets a real cited news article and 2-3
    // real recommendations -- reuses computeTopicalFallback() (the same
    // corroborated-article + validated-company mechanism every other
    // Agitator result already goes through) with the metal's own name
    // ("Gold"/"Silver") as the query, rather than building a second,
    // parallel news/related mechanism just for this one path.
    const [spot, proxyQuote, topical] = await Promise.all([
      fetchCommodityPrice(commodityCode),
      fetchQuote(commodityEntry.proxyTicker),
      computeTopicalFallback(commodityEntry.name, new Set(), { newsSymbols: [commodityEntry.proxyTicker, ...(COMMODITY_RELATED_FALLBACK[commodityCode] || []).slice(0, 2).map(c => c.symbol)].filter(Boolean), suggest: false }),
    ]);
    // Related recommendations: the dynamic, currently-relevant companies
    // computeTopicalFallback() actually found in real gold/silver news
    // come first (real > static); padded up to 3 from the guaranteed
    // hand-picked list only when the dynamic extraction came back short
    // (it legitimately can -- a macro-only gold story can name zero
    // companies) -- excluding this metal's own proxy ticker either way,
    // since that's already shown in its own line, not a second
    // recommendation. Each final symbol gets a fresh, real live quote --
    // computeTopicalFallback()'s own `reactionPct` is a since-publish
    // delta, not a live price, so this isn't reusable as-is here.
    const relatedSymbols = [];
    const seenRelated = new Set([commodityEntry.proxyTicker]);
    for (const c of (topical?.companies || [])) {
      if (relatedSymbols.length >= 3) break;
      if (seenRelated.has(c.symbol)) continue;
      seenRelated.add(c.symbol);
      relatedSymbols.push(c.symbol);
    }
    for (const c of (COMMODITY_RELATED_FALLBACK[commodityCode] || [])) {
      if (relatedSymbols.length >= 3) break;
      if (seenRelated.has(c.symbol)) continue;
      seenRelated.add(c.symbol);
      relatedSymbols.push(c.symbol);
    }
    const relatedQuotes = await Promise.all(relatedSymbols.map(s => fetchQuote(s)));
    const related = relatedSymbols.map((symbol, i) => {
      const q = relatedQuotes[i];
      const known = COMMODITY_RELATED_FALLBACK[commodityCode]?.find(c => c.symbol === symbol);
      const fromTopical = topical?.companies?.find(c => c.symbol === symbol);
      return { symbol, name: known?.name || fromTopical?.name || symbol, price: q ? q.price : null, change: q ? q.change : null, direction: q ? q.direction : "flat" };
    });
    return res.json({
      resolved: false,
      query: raw,
      commodity: {
        name: commodityEntry.name,
        code: commodityCode.toUpperCase(),
        price: spot ? spot.price : null,
        unit: commodityEntry.unit,
        url: commodityEntry.url,
        proxyTicker: commodityEntry.proxyTicker,
        proxyPrice: proxyQuote ? proxyQuote.price : null,
        proxyChange: proxyQuote ? proxyQuote.change : null,
        news: topical ? { headline: topical.headline, url: topical.url, source: topical.source, sentiment: topical.sentiment, summary: topical.summary } : null,
        related,
        // Signal breakdown -- computeTopicalFallback() already computes
        // this (it's the same function Path B uses), previously discarded
        // here rather than forwarded. Same shape/gate as Path B's own
        // topical.composite/topical.factors below, so a commodity query
        // gets the identical signal treatment as any other unresolved
        // query, not a lesser one.
        composite: topical ? topical.composite : null,
        factors: (topical && isFullCommodity) ? topical.factors : undefined,
      },
    });
  }

  try {
    // Fix 1 known-ticker shortcut inputs: the system-tracked list, plus
    // whatever watchlist the caller supplies via a `watchlist` query param
    // (sent by every tier's client, including anonymous Free, from its own
    // local tv_wl -- the shortcut is a backend optimization available to
    // every user regardless of sign-in state), plus (when signed in, any
    // tier) that account's own saved server-side watchlist.
    const knownSymbols = new Set(SYSTEM_TRACKED_SYMBOLS);
    String(req.query.watchlist || "").split(",").forEach(t => {
      const s = t.trim().toUpperCase();
      if (/^[A-Z]{1,6}$/.test(s)) knownSymbols.add(s);
    });
    if (req.userEmail && supabase) {
      try {
        const { data } = await supabase.from("watchlists").select("tickers")
          .eq("email", req.userEmail.trim().toLowerCase()).maybeSingle();
        (data?.tickers || []).forEach(t => knownSymbols.add(t));
      } catch (e) { console.error(`GET /agitator known-ticker lookup:`, e.message); }
    }

    // No word-count/punctuation heuristic -- that version (same day)
    // mis-shipped: it gated candidate-extraction behind "looks long/
    // sentence-shaped," so a short-but-not-a-real-name phrase like
    // "Nvidia earnings beat" (3 words, no terminal punctuation) took the
    // bare-name path, resolution correctly failed to match the literal
    // 3-word string, and extraction never even ran -- reported live as
    // "Couldn't find a company." The real distinction that matters isn't
    // length, it's whether raw resolved AS TYPED: if it did (a real
    // ticker, or an 'exact' entity match), there's no headline in what was
    // typed, just a name. If it didn't, extraction runs regardless of
    // length, and succeeding there is itself the proof the input was
    // headline/rumor-shaped -- that's what makes it the score-this-text
    // case.
    //
    // Fix 1 (Sep 1 2026): resolution now classifies every candidate
    // (the full raw text first, then each decomposed phrase) as
    // exact/partial/none via classifyEntityMatch rather than trusting any
    // Finnhub hit. Only 'exact' auto-resolves to Path A. A 'partial' is
    // never auto-accepted -- it's carried as `suggestion` for a one-tap
    // "Did you mean" confirm, while Path B (below) still computes and
    // ships alongside it so there's always something to look at either way.
    let symbol = null, directMatch = false;
    let suggestion = null;
    // Set only when primary resolution came via Marketaux -- a REAL,
    // already-fetched, linkable article, never a synthetic placeholder.
    let marketauxArticle = null;
    if (/^[A-Z]{1,6}$/.test(raw)) {
      symbol = raw;
      directMatch = true;
    } else {
      const primary = await resolveCompanyEntity(raw, knownSymbols);
      if (primary && primary.matchType === "exact") {
        symbol = primary.symbol;
        directMatch = true;
      } else {
        let bestPartial = primary && primary.matchType === "partial" ? primary : null;
        for (const candidate of extractCompanyCandidates(raw)) {
          const cand = await resolveCompanyEntity(candidate, knownSymbols);
          if (cand && cand.matchType === "exact") { symbol = cand.symbol; break; }
          if (cand && cand.matchType === "partial" && !bestPartial) bestPartial = cand;
        }
        // Finnhub's own search + classifyEntityMatch can only ever bridge
        // a query to a company whose CANONICAL LEGAL NAME shares the
        // query's own words -- a real, structural gap for a product/brand
        // name (see resolveViaMarketaux's own comment for the live-
        // reported "Qnx" -> BlackBerry case) that KNOWN_BRAND_TICKER_
        // OVERRIDES can only ever patch one hand-added entry at a time.
        // Tried here, once, on the raw query only, before falling to
        // Path B -- see resolveViaMarketaux's comment for why this costs
        // nothing extra even on a request that still falls through below.
        if (!symbol) {
          const viaMarketaux = await resolveViaMarketaux(raw);
          if (viaMarketaux) {
            symbol = viaMarketaux.symbol;
            marketauxArticle = viaMarketaux.article;
          }
        }
        if (!symbol && bestPartial) {
          suggestion = { company: bestPartial.companyName, ticker: bestPartial.symbol };
        }
      }
    }
    if (!symbol) {
      const isFullPathB = !!req.tierConfig?.tracker;
      const topical = await computeTopicalFallback(raw, knownSymbols);
      return res.json({
        resolved: false, query: raw, suggestion,
        topical: topical ? {
          headline: topical.headline, url: topical.url, source: topical.source,
          sentiment: topical.sentiment, summary: topical.summary,
          companies: topical.companies,
          composite: topical.composite,
          factors: isFullPathB ? topical.factors : undefined,
        } : null,
      });
    }
    symbol = symbol.toUpperCase();
    // Whenever resolution didn't already come WITH a real Marketaux
    // article (a bare ticker/name match, or a brand override like
    // "qnx" -> BB that resolves the symbol but consults no news source
    // at all), still try a real Marketaux search on the raw query for
    // enrichment -- a real article and real related-company candidates,
    // not just a bare symbol with nothing else to show. Confirmed live
    // (Sep 1, 2026): "Qnx automotive iot" correctly resolved to BB via
    // the override, but then showed the raw query text as a fake,
    // unlinked "headline" AND (before the Knowledge Graph was wired in
    // and populated for this case) "No related companies found." Only
    // skipped for a real directMatch (a plain ticker or exact company
    // name), since that case already gets a real, relevance-filtered
    // fetchNews() call below.
    //
    // marketauxMentioned is kept SEPARATE from mentionedSymbols (the
    // scan just below, for companies literally named in the user's own
    // text) -- it's passed to computeAgitatorComps as a lower-priority
    // fallback than the Knowledge Graph, since the graph is deliberately
    // hand-curated/fact-checked and Marketaux's entities here are just
    // whatever a live keyword search happened to tag. Priority order,
    // end to end: literal mentions > graph > Marketaux > generic Finnhub
    // peers.
    let marketauxMentioned = [];
    if (!directMatch && !marketauxArticle) {
      const enrichArticles = await fetchMarketauxNews(raw);
      if (enrichArticles.length) {
        const top = enrichArticles[0];
        marketauxArticle = { headline: top.headline, url: top.url, source: top.source };
        for (const a of enrichArticles) {
          for (const e of (a.entities || [])) {
            if (e.symbol !== symbol && !marketauxMentioned.includes(e.symbol)) {
              marketauxMentioned.push(e.symbol);
            }
          }
        }
      }
    }
    // Sep 2, 2026 -- real bug found and fixed: this used to set
    // headlineOverride = raw right here whenever enrichment came back
    // empty, and headlineOverride's own presence is what the block below
    // uses to decide whether to skip the real per-ticker fetchNews() call
    // entirely. So a resolved-but-un-enriched ticker (exactly the BB/QNX
    // case -- Marketaux has no article for an artificial query like "Qnx
    // automotive iot") never even TRIED the same real fetchNews(symbol,
    // companyName) call every other resolved ticker gets -- it went
    // straight to echoing the raw query text as a fake, unlinked
    // "headline," even though a real BlackBerry article was one real
    // fetch away. Fixed by not tainting headlineOverride here at all --
    // it now only ever reflects a genuine, explicit client-supplied
    // `headline` param (see its declaration above), so the block below's
    // `else if (headlineOverride)` branch means exactly what it always
    // should have: skip fetchNews only when the CLIENT explicitly handed
    // us a specific headline/rumor to score, never as a side effect of
    // enrichment coming up empty. The raw-text echo is still there as a
    // genuine last resort -- see effectiveHeadline below -- just moved to
    // AFTER the real news fetch has actually had a chance to run.

    // Scan the SAME candidate list for other real companies the user
    // already named alongside the primary one -- e.g. "Salesforce,
    // Crowdstrike, Okta surge" should surface CRWD/OKTA as the related
    // companies, not a generic industry-peer guess (confirmed live: APP/
    // AppLovin surfaced as a "related" company for a Salesforce earnings
    // beat, which makes no sense next to actual enterprise-SaaS peers the
    // user had just named). Only an 'exact' classification counts as a
    // genuinely mentioned company -- a 'partial' here shouldn't silently
    // become a recommended related company either. Cheap on the common
    // single-company case: extractCompanyCandidates is pure/no-network,
    // and skipped entirely when raw is already a bare ticker; every
    // resolveCompanyEntity call here is cache-backed, and several will
    // already have run (success or fail) during primary resolution above.
    // Not capped by how many are FOUND -- only by how many candidates get
    // SCANNED. computeAgitatorComps validates each one against a real live
    // quote before it's ever shown, so a resolved-but-junk candidate (a
    // common capitalized word from a Title-Case headline fuzzy-matching an
    // unrelated ticker) needs to not consume one of the display slots --
    // it needs a chance to be replaced by a later, real candidate instead.
    const mentionedSymbols = [];
    if (!/^[A-Z]{1,6}$/.test(raw)) {
      const MENTION_SCAN_CAP = 6;
      let scanned = 0;
      for (const candidate of extractCompanyCandidates(raw)) {
        if (scanned >= MENTION_SCAN_CAP) break;
        scanned++;
        const cand = await resolveCompanyEntity(candidate, knownSymbols);
        if (cand && cand.matchType === "exact" && cand.symbol.toUpperCase() !== symbol
          && !mentionedSymbols.includes(cand.symbol.toUpperCase())) {
          mentionedSymbols.push(cand.symbol.toUpperCase());
        }
      }
    }

    const isFull = !!req.tierConfig?.tracker;
    let fundamentals, quote, news;
    if (marketauxArticle) {
      // Primary resolution came from a real, already-fetched, keyword-
      // matched Marketaux article -- use it directly as the analyzed
      // headline (real, linkable, and already fresh) instead of either
      // the synthetic raw-text headlineOverride or a fresh fetchNews()
      // call that would just discard a real article already in hand.
      [fundamentals, quote] = await Promise.all([fetchTickerFundamentals(symbol), fetchQuote(symbol)]);
      news = marketauxArticle;
    } else if (headlineOverride) {
      // No real news fetch needed here -- company-name relevance
      // filtering doesn't apply, keep the original fully-parallel fetch.
      [fundamentals, quote] = await Promise.all([fetchTickerFundamentals(symbol), fetchQuote(symbol)]);
      news = null;
    } else {
      // Fundamentals fetched first so the company's real name (Finnhub's
      // own profile2.name) is available to filter news for actual
      // relevance -- see isHeadlineRelevant()'s own comment. A per-ticker
      // news feed can legitimately return a broad market-wide roundup
      // article that only passingly mentions this company; reported live
      // as "not getting related news at all" even though a real article
      // came back. Costs a small amount of sequential latency only on a
      // cold fundamentals cache (24h TTL) -- acceptable for this free,
      // rate-limited discovery endpoint.
      fundamentals = await fetchTickerFundamentals(symbol);
      const companyName = fundamentals?.sectorInfo?.name || null;
      [quote, news] = await Promise.all([fetchQuote(symbol), fetchNews(symbol, companyName, { related: false }).catch(() => null)]);
    }
    // Last resort: nothing real anywhere (no Marketaux article, no
    // explicit client-supplied headline, and the real per-ticker
    // fetchNews() above -- now actually attempted regardless of why
    // symbol resolved -- also came back empty). Echoes the raw query
    // text so the card still shows something instead of a blank
    // headline, same fallback as before, just reached only after a real
    // source has actually been tried rather than instead of trying one.
    const effectiveHeadline = headlineOverride || (news ? news.headline : null) || raw;
    const price = quote ? parseFloat(quote.price) : null;

    // Fix 3 (Notion amendment): Alpaca's /snapshots options data extends
    // (doesn't replace) the Options/IV sub-factor -- a real average IV
    // across the live chain instead of only the single "representative"
    // figure fetchImpliedVolatility already computes elsewhere for Pro's
    // CSV export. Scoped to the Agitator only; Pro/Shark's existing
    // tierConfig.iv CSV export is untouched. Market Positioning stays
    // AI-judged for now -- the amendment names an options-data source but
    // gives no concrete deterministic formula for "positioning" the way it
    // does for IV, and inventing one here would be a shakier, unverified
    // guess beyond what's actually specified.
    const [aiFactors, iv, optionsSnapshot, historicalReaction] = await Promise.all([
      effectiveHeadline ? scoreAgitatorFactors(symbol, effectiveHeadline) : null,
      req.tierConfig?.iv ? fetchImpliedVolatility(symbol, price) : null,
      fetchOptionsSnapshot(symbol),
      computeHistoricalReaction(symbol),
    ]);

    const liquidity = computeLiquiditySensitivity(fundamentals);
    const ivEnvironment = ivToAgitatorScore(optionsSnapshot?.avgIvPct ?? iv);

    const factorsForComposite = {};
    if (aiFactors) Object.assign(factorsForComposite, aiFactors);
    if (liquidity != null) factorsForComposite.liquidity = liquidity;
    if (ivEnvironment != null) factorsForComposite.ivEnvironment = ivEnvironment;
    // Fix 4 (Notion amendment): Historical Reaction, deliberately left out
    // of the composite average -- it's a track-record signal about how
    // this app's own past verdicts on this ticker have graded, not a
    // reading on the CURRENT headline's own impact the way every other
    // factor here is. Surfaced in `factors` for Pro's breakdown only (see
    // below), not folded into the single score every tier sees.
    const composite = computeAgitatorComposite(factorsForComposite);

    const comps = await computeAgitatorComps(symbol, mentionedSymbols, marketauxMentioned);

    res.json({
      resolved: true, symbol,
      // The resolved ticker's own real, live price move -- so a claimed
      // rally/catalyst can be checked directly against actual trading
      // instead of only an abstract AI-scored signal reading. `quote` was
      // already fetched above (its `price` field feeds the IV lookup);
      // this is the first time `change`/`direction` are surfaced.
      tickerQuote: quote ? { price: quote.price, change: quote.change, direction: quote.direction } : null,
      headlineUsed: effectiveHeadline,
      // Only a real, fetched article (not a user-pasted headline/rumor,
      // which has no source URL) is ever linkable.
      headlineUsedUrl: (!headlineOverride && news) ? news.url || null : null,
      // Phase 0 fix (Aug 26, 2026): the sub-factor breakdown is Pro's
      // "full dynamic gauge" per the Notion log's own tier table -- Starter
      // gets "Simple gauge (low/med/high)" only. This was missed in the
      // original pass (only comps-count/secondary-news were tier-gated);
      // caught before Starter's own flag ever flips on. Omitted entirely
      // (not just hidden client-side) so a non-full tier never receives
      // data it isn't meant to show.
      factors: isFull ? {
        surprise:    aiFactors?.surprise    ?? null,
        uncertainty: aiFactors?.uncertainty ?? null,
        positioning: aiFactors?.positioning ?? null,
        crossAsset:  aiFactors?.crossAsset  ?? null,
        liquidity, ivEnvironment,
        // Fix 4 (Notion amendment, Sep 1 2026): activated from verdict_log
        // (Proposal 7) -- null still means "no data," now genuinely meaning
        // zero/too-few graded verdicts for this ticker rather than "no
        // source exists at all." Sep 2, 2026: computeHistoricalReaction()
        // now returns { directionalPct, gradedCount } (also consumed by
        // the ticker card's own TRACK RECORD line, which needs the count
        // too) -- this row still shows only the percentage, matching
        // every other Agitator factor gauge's bare-number display.
        historicalReaction: historicalReaction?.directionalPct ?? null,
      } : undefined,
      composite, comps,
    });
  } catch (e) {
    console.error(`GET /agitator "${raw}":`, e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── WATCHLIST SYNC (any authenticated account, any tier) ───────────
// Keyed by email so the SAME saved list follows a user through tier
// changes. Deliberately gated on req.userEmail presence, not req.userTier —
// a lapsed Starter/Pro/Shark subscriber still has req.userEmail (PATH 1
// Supabase-token auth above; only their *resolved* tier falls to "free"),
// so this is exactly how a lapsed user keeps their list instead of losing
// it. Anonymous free-tier visitors (PATH 2, tier-key auth) never get
// req.userEmail and 401 here — anonymous browsing stays localStorage-only,
// there's no account to key cloud storage to.
//
// Stores the FULL list untruncated — tier caps are enforced client-side per
// tier (shared/watchlist.js's maxTickers), same as everywhere else in this
// app. A lapsed Starter user with 7 saved tickers gets all 7 back from here;
// the free-tier frontend then displays only the first 3 (its own cap) but
// doesn't destroy the other 4 — they reappear if the user resubscribes.
// ── DEVICE VISIT PING (anonymous device counting, no PII) ─────────
// Direct instruction: know how many different phones actually access the
// app, without phishing or asking for anything. Deliberately narrower
// than the credits table's own `ip:<address>` keys, which turned out to
// badly overcount real people once checked — a phone on T-Mobile's CGNAT
// gets a new public IP every time it hops a cell tower, so "unique IPs"
// silently counted the same device many times over.
//
// The client (shared/device-id.ts) generates a random UUID once and
// keeps it in localStorage — an app-generated identifier for a browser
// storage slot, not anything requested from or identifying the person.
// `platform` comes from `document.referrer` — Chrome itself sets that to
// `android-app://<package>` on the one navigation that launches a page
// inside an installed Trusted Web Activity, a passive signal the browser
// already exposes, not anything fingerprinted. No IP, no user-agent is
// accepted or stored here, on purpose.
//
// Fires on every tier's boot() regardless of sign-in state — an
// anonymous visitor is exactly who this exists to count. Same auth
// gating as every other route (the tier secret every client already
// ships, or a real Supabase session token), no credit cost.
//
// user_email is NOT sent by the client at all — it's read off req.userEmail,
// which the same global auth middleware every other route already goes
// through sets whenever the request carries a real Supabase session token
// (see PATH 1 above). So a signed-in user's device correlates to their
// account automatically, using auth data that was already reaching this
// route; nothing new is collected client-side to make that happen.
//
// device_visits is keyed by (device_id, user_email), not device_id alone —
// a device signed into by 2+ accounts (a shared device, or one person's own
// second account) gets one row PER account, never collapsing one login's
// history into another's. Anonymous activity (no session on this ping) gets
// its own row too, keyed by the empty-string sentinel below rather than
// NULL — Postgres treats every NULL as distinct within a unique/primary
// key, so NULL would insert a fresh "anonymous" row on every single
// anonymous ping instead of updating one running counter.
//
// first_seen_pt/last_seen_pt are plain human-readable Pacific-time text
// siblings of the real timestamptz columns — see ptTimestampStr() above.
const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
app.post("/device-ping", async (req, res) => {
  const { deviceId, platform } = req.body || {};
  if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) {
    return res.status(400).json({ error: "Invalid deviceId" });
  }
  const plat = platform === "twa" ? "twa" : "web";
  if (!supabase) return res.json({ success: true, stored: false });
  try {
    // Read-then-write to bump visit_count -- a race between two concurrent
    // pings from the same (device, account) pair can undercount by one;
    // acceptable for a nice-to-have counter on a low-stakes analytics
    // table, not worth a dedicated Postgres function the way credits.js's
    // real balance needs. first_seen_at/first_seen_pt/first_tier are
    // deliberately left out of the update payload below (only present as
    // insert defaults) so a returning (device, account) pair's original
    // first-seen data is never overwritten.
    const accountKey = req.userEmail || "";
    const nowDate = new Date();
    const nowIso  = nowDate.toISOString();
    const { data: existing } = await supabase
      .from("device_visits")
      .select("visit_count")
      .eq("device_id", deviceId)
      .eq("user_email", accountKey)
      .maybeSingle();
    const { error } = await supabase.from("device_visits").upsert({
      device_id:     deviceId,
      user_email:    accountKey,
      platform:      plat,
      first_tier:    existing ? undefined : (req.userTier || null),
      last_seen_at:  nowIso,
      last_seen_pt:  ptTimestampStr(nowDate),
      first_seen_pt: existing ? undefined : ptTimestampStr(nowDate),
      visit_count:   (existing?.visit_count || 0) + 1,
    }, { onConflict: "device_id,user_email" });
    if (error) throw error;

    res.json({ success: true });
  } catch (e) {
    console.error("POST /device-ping:", e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get("/watchlist", async (req, res) => {
  if (!req.userEmail) return res.status(401).json({ error: "Sign in required" });
  if (!supabase) return res.json({ tickers: [] });
  try {
    // Normalized the same way as the write path below — see the comment
    // there for why this has to match exactly.
    const { data, error } = await supabase
      .from("watchlists")
      .select("tickers")
      .eq("email", req.userEmail.trim().toLowerCase())
      .maybeSingle();
    if (error) { console.error("GET /watchlist:", error.message); return res.json({ tickers: [] }); }
    const tickers = (data && data.tickers) || [];
    console.log(`GET /watchlist: ${req.userEmail.trim().toLowerCase()} -> row ${data ? "found" : "NOT FOUND"}, ${tickers.length} tickers`);
    res.json({ tickers });
  } catch(e) { console.error("GET /watchlist:", e.message); res.json({ tickers: [] }); }
});

app.post("/watchlist", async (req, res) => {
  if (!req.userEmail) return res.status(401).json({ error: "Sign in required" });
  const { tickers, seed } = req.body;
  if (!Array.isArray(tickers)) return res.status(400).json({ error: "tickers must be an array" });
  // Storage-abuse guard, not a tier-enforcement point — tiers already cap
  // client-side per their own maxTickers before this is ever called.
  const clean = tickers
    .filter(t => typeof t === "string" && /^[A-Z]{1,6}$/.test(t))
    .slice(0, 1000);
  if (!supabase) return res.json({ success: true, stored: false });
  // Normalize consistently with the GET lookup above so a case difference
  // between how Supabase Auth issued this session's email and how it was
  // stored on an earlier write can never make the two sides miss each other.
  const emailKey = req.userEmail.trim().toLowerCase();
  try {
    // supabase-js doesn't throw on a DB-level error (e.g. the watchlists
    // table not existing yet because the migration hasn't been run) — it
    // resolves with { error } instead, so this has to be checked explicitly
    // or a failed write would silently report success:true.
    //
    // `seed` marks the client's "nothing came back from GET, so push what's
    // local (tier defaults or pre-login state) instead of starting empty"
    // call (see shared/watchlist-sync.js). A GET miss there is ambiguous —
    // it can mean a genuinely new account, but it can just as easily mean a
    // transient read failure or a race against a write that's still in
    // flight, and the client can't tell those apart. `ignoreDuplicates`
    // turns this into an ON CONFLICT DO NOTHING: it seeds a truly-new row
    // but can never clobber a row that already exists, so a false-negative
    // GET can no longer destroy real saved data. A normal (non-seed) save —
    // the user actually adding/removing/reordering — still overwrites, same
    // as always.
    const { error } = await supabase.from("watchlists").upsert({
      email:      emailKey,
      tickers:    clean,
      updated_at: new Date().toISOString(),
    }, seed ? { onConflict: "email", ignoreDuplicates: true } : { onConflict: "email" });
    if (error) { console.error("POST /watchlist:", error.message); return res.status(500).json({ error: error.message, stored: false }); }
    console.log(`POST /watchlist: ${emailKey} -> ${seed ? "SEED (ignoreDuplicates)" : "normal overwrite"}, ${clean.length} tickers`);
    res.json({ success: true, stored: true, count: clean.length });
  } catch(e) {
    console.error("POST /watchlist:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── TRACK RECORD SYNC (Pro only for now) ──────────────────────────
// Mirrors /watchlist above exactly -- same auth gating (req.userEmail,
// any signed-in tier, though only pro/app.js actually calls
// initTrackRecordSync() as of this writing -- see shared/track-record-sync.js)
// and the same seed/ignoreDuplicates write semantics, for the same reason:
// a GET miss is ambiguous between "genuinely new account" and "transient
// read failure/race," so a seed write can only insert, never clobber.
//
// Stores the full, already-capped entries array shared/track-record.js
// builds (capped at 200 client-side); re-capped server-side too as a
// storage-abuse guard, not because the client cap can't be trusted -- same
// posture as /watchlist's tickers cap.
app.get("/track", async (req, res) => {
  if (!req.userEmail) return res.status(401).json({ error: "Sign in required" });
  if (!supabase) return res.json({ entries: [] });
  try {
    const { data, error } = await supabase
      .from("accuracy_log")
      .select("entries")
      .eq("email", req.userEmail.trim().toLowerCase())
      .maybeSingle();
    if (error) { console.error("GET /track:", error.message); return res.json({ entries: [] }); }
    const entries = (data && data.entries) || [];
    console.log(`GET /track: ${req.userEmail.trim().toLowerCase()} -> row ${data ? "found" : "NOT FOUND"}, ${entries.length} entries`);
    res.json({ entries });
  } catch(e) { console.error("GET /track:", e.message); res.json({ entries: [] }); }
});

// ─── PROPOSAL 7 — /scorecard (Aug 26, 2026) ───────────────────────────
// Free tier: aggregate, system-wide, pooled across every anonymous Free
// visitor (tier='free' rows, no user_email filter) -- this is the only
// query anyone reaches without a real signed-in session, and it never
// returns a single row's data, only a pooled count/percentage, so it
// can't leak any one user's history. Paid tiers: personalized, filtered
// by user_email, same "real sign-in required" posture as GET /track.
// Suppressed to insufficientData until n>=20 graded rows either way (an
// early 100%/0% off 2-3 samples is worse than no number).
const SCORECARD_MIN_GRADED = 20;
// Per-ticker slices see far fewer graded rows than the overall scorecard
// (one ticker out of a whole watchlist), so requiring 20 here would almost
// never populate any ticker row early on -- still enforce a real floor
// (not 1-2 samples) rather than publishing a noisy 100%/0% per ticker,
// same reasoning as SCORECARD_MIN_GRADED itself, just scaled to the
// smaller sample size this narrower breakdown actually sees.
const SCORECARD_TICKER_MIN_GRADED = 5;
// Strict now requires BOTH the fast (24h, primary) and the longer
// (5-trading-day, secondary) checks to agree the verdict held up --
// direct instruction (Sep 7, 2026): the long check validates/tightens the
// strict score rather than being surfaced as its own separate UI number.
// Rows with no secondary grade yet (freshly issued, still short of its
// due date, or logged before this two-window redesign shipped and so
// never got a secondary due date at all) simply aren't counted in the
// strict denominator either -- directionalPct is completely unaffected
// by this and keeps using every primary-graded row immediately, same
// "fast, low-bar accuracy read" role the single check used to fill.
// Sep 29, 2026: every accuracy reader now selects grade_horizon (aliased
// to `grade`) and only market-hours verdicts, so `grade` below means the
// verdict's own dial-horizon grade. strictPct stays null from here on --
// grade_secondary isn't selected any more, and no UI shows it.
// Sep 29, 2026 (Mr. T's call): the headline number counts UP/DOWN calls
// only -- the ones you'd trade. FLAT is reported on its own (flatPct) so
// it can't prop up the main number. gradedCount is the UP/DOWN count, so
// every floor built on it gates on real directional calls. Callers must
// select `verdict` alongside `grade`.
function computeAccuracyStats(rows) {
  // TRUE = full credit, MARGINAL = half credit (Mr. T, Sep 29, 2026), FALSE = none.
  const credit = (g) => g === "TRUE" ? 1 : g === "MARGINAL" ? 0.5 : 0;
  const pctRight = (rs) => +(rs.reduce((a, r) => a + credit(r.grade), 0) / rs.length * 100).toFixed(1);
  const directional = rows.filter(r => r.verdict === "UP" || r.verdict === "DOWN");
  const flat = rows.filter(r => r.verdict !== "UP" && r.verdict !== "DOWN");
  return {
    gradedCount:     directional.length,
    strictPct:       null,
    directionalPct:  directional.length ? pctRight(directional) : null,
    flatGradedCount: flat.length,
    flatPct:         flat.length >= SCORECARD_TICKER_MIN_GRADED ? pctRight(flat) : null,
  };
}
function tickerStatsWithFloor(rows, minGraded) {
  const stats = computeAccuracyStats(rows);
  if (stats.gradedCount < minGraded) return { gradedCount: stats.gradedCount, insufficientData: true };
  return stats;
}

// ── Scorecard (rebuilt Sep 30, 2026) ───────────────────────────────────
// Mr. T's call: two plain numbers -- Day trade accuracy and Long accuracy
// (see GRADE_WINDOWS) -- replace directional accuracy + avg return. Every
// number on the card is pooled across every user and tier, so the headline,
// the UP/DOWN/FLAT rows and the top tickers always describe the same set of
// calls. (Before this, the headline was the viewer's own calls while the
// rows below were everyone's, under a "Pooled" label -- which is why they
// didn't add up.) Each tile hides until its window has SCORECARD_MIN_GRADED
// graded UP/DOWN calls; each row needs SCORECARD_TICKER_MIN_GRADED.
let scorecardPoolCache = { data: null, time: 0 };
const SCORECARD_POOL_CACHE_MAX_AGE_MS = 30 * 60 * 1000; // the grading sweep runs every 30 min
async function fetchScorecardPool() {
  if (scorecardPoolCache.data && Date.now() - scorecardPoolCache.time < SCORECARD_POOL_CACHE_MAX_AGE_MS) {
    return scorecardPoolCache.data;
  }
  // Paged (Oct 29, 2026): a single select stops at Supabase's 1,000-row cap
  // and the pool was ~900 rows, so it would have started dropping calls.
  const data = [];
  for (let from = 0; ; from += 1000) {
    const { data: page, error } = await supabase
      .from("verdict_log").select("id, ticker, verdict, grade_day, grade_long, return_day_pct, return_long_pct, return_long14_pct, day_verdict, grade_day_call, return_day_call_pct, superseded")
      .eq("issued_market_open", true)
      .or("and(superseded.eq.false,or(grade_day.not.is.null,grade_long.not.is.null,grade_day_call.not.is.null)),and(day_superseded.eq.false,grade_day_call.not.is.null)")
      .order("id", { ascending: true }).range(from, from + 999);
    if (error) { console.error("fetchScorecardPool:", error.message); return scorecardPoolCache.data || []; }
    data.push(...ah.dropSupersededLong(page || []));
    if (!page || page.length < 1000) break;
  }
  scorecardPoolCache = { data, time: Date.now() };
  return scorecardPoolCache.data;
}
const GRADE_CREDIT = { TRUE: 1, MARGINAL: 0.5, FALSE: 0 };
// { pct, gradedCount } for one window over the given rows; pct null below minGraded.
function windowStats(rows, gradeKey, minGraded) {
  const graded = rows.filter(r => r[gradeKey] != null && GRADE_CREDIT[r[gradeKey]] != null);
  const pct = graded.length >= minGraded
    ? +(graded.reduce((a, r) => a + GRADE_CREDIT[r[gradeKey]], 0) / graded.length * 100).toFixed(1)
    : null;
  return { pct, gradedCount: graded.length };
}
// Pro-only proof detail for a tile: the 95% margin of error on its pct, and
// what calling UP on every one of those same calls would have scored
// ("always-UP" baseline -- stocks drift up, so beating 50% alone proves
// little). Baseline counts a call right when that window's close was up.
function tileProof(rows, gradeKey, retKey, pct) {
  const graded = rows.filter(r => r[gradeKey] != null && GRADE_CREDIT[r[gradeKey]] != null);
  if (pct == null || !graded.length) return null;
  const p = pct / 100;
  const margin = +(1.96 * Math.sqrt(p * (1 - p) / graded.length) * 100).toFixed(1);
  const withRet = graded.filter(r => r[retKey] != null && isFinite(Number(r[retKey])));
  const alwaysUpPct = withRet.length
    ? +(withRet.filter(r => Number(r[retKey]) > 0).length / withRet.length * 100).toFixed(1)
    : null;
  return { margin, alwaysUpPct };
}
// LONG tile proof (Nov 1, 2026). Under the 5+14 rules UP and DOWN have very
// different base rates (a random stock clears the UP bar ~20% of the time,
// the DOWN bar ~50%), so "always UP" no longer says anything. Baseline =
// "random pick": for each graded call, how often ANY graded stock in the
// pool passed that call's rule; averaged over the calls.
function longTileProof(pool, directional, pct) {
  const proof = tileProof(directional, "grade_long", "return_long_pct", pct);
  if (!proof) return null;
  const moves = pool.filter(r => r.return_long_pct != null && r.return_long14_pct != null)
    .map(r => [Number(r.return_long_pct), Number(r.return_long14_pct)]);
  const graded = directional.filter(r => GRADE_CREDIT[r.grade_long] != null);
  if (!moves.length || !graded.length) return { margin: proof.margin, randomPct: null };
  const passRate = (v) => moves.filter(([a, b]) => ah.gradeLongCall(v, a, b, null) === "TRUE").length / moves.length;
  const rate = { UP: passRate("UP"), DOWN: passRate("DOWN") };
  const randomPct = +(graded.reduce((a, r) => a + rate[r.verdict], 0) / graded.length * 100).toFixed(1);
  return { margin: proof.margin, randomPct };
}
const isDirectional = (r) => r.verdict === "UP" || r.verdict === "DOWN";
// Oct 27, 2026: the Day tile grades the DAY call itself (Pro, Gate 3
// window), not the Long call checked at the day's close. Kept separate from
// the other tiers' calls until DAY calls prove out (Mr. T: 65%+).
const isDirectionalDay = (r) => r.day_verdict === "UP" || r.day_verdict === "DOWN";
const SCORECARD_TOP_TICKERS_LIMIT = 5;
function computeTopTickers(pool, limit) {
  const byTicker = new Map();
  for (const r of pool.filter(r => isDirectional(r) || isDirectionalDay(r))) {
    if (!byTicker.has(r.ticker)) byTicker.set(r.ticker, []);
    byTicker.get(r.ticker).push(r);
  }
  const ranked = [];
  for (const [ticker, rows] of byTicker) {
    // DAY-call and Long grades pooled into one number per ticker, so the
    // list stays a single column.
    const samples = rows.flatMap(r => [isDirectionalDay(r) ? r.grade_day_call : null, r.grade_long]).filter(g => GRADE_CREDIT[g] != null);
    if (samples.length < SCORECARD_TICKER_MIN_GRADED) continue;
    const pct = +(samples.reduce((a, g) => a + GRADE_CREDIT[g], 0) / samples.length * 100).toFixed(1);
    ranked.push({ ticker, pct, gradedCount: samples.length });
  }
  ranked.sort((a, b) => b.pct - a.pct || b.gradedCount - a.gradedCount);
  return ranked.slice(0, limit);
}

app.get("/scorecard", async (req, res) => {
  // Gated per tier (credits.js TIERS.<tier>.scorecard).
  if (!req.tierConfig?.scorecard) {
    return res.status(403).json({ error: "Scorecard not available on this tier yet" });
  }
  if (!supabase) return res.json({ insufficientData: true, gradedCount: 0 });
  try {
    const pool = await fetchScorecardPool();
    const directional = pool.filter(isDirectional);
    const directionalDay = pool.filter(isDirectionalDay);
    // Day = the DAY call graded at the day's close. Long = the Long call
    // graded 5 trading days later. longAtClose = the Long call checked at
    // the day's close (what the Day tile used to show), kept as its own line.
    const day  = windowStats(directionalDay, "grade_day_call", SCORECARD_MIN_GRADED);
    const long = windowStats(directional, "grade_long", SCORECARD_MIN_GRADED);
    const longAtClose = windowStats(directional, "grade_day", SCORECARD_MIN_GRADED);
    if (day.pct == null && long.pct == null && longAtClose.pct == null) {
      return res.json({ insufficientData: true, gradedCount: Math.max(day.gradedCount, long.gradedCount, longAtClose.gradedCount) });
    }
    const row = (verdict) => ({
      day: windowStats(pool.filter(r => r.day_verdict === verdict), "grade_day_call", SCORECARD_TICKER_MIN_GRADED),
      long: windowStats(pool.filter(r => r.verdict === verdict), "grade_long", SCORECARD_TICKER_MIN_GRADED),
    });
    // How often the DAY call differed from the Long call it refines.
    const dayGraded = pool.filter(r => r.day_verdict && GRADE_CREDIT[r.grade_day_call] != null);
    const dayVsLong = { calls: dayGraded.length, differed: dayGraded.filter(r => r.day_verdict !== r.verdict).length };
    // Range + always-UP comparison are Pro/Shark only (tierConfig.tracker).
    const proof = req.tierConfig?.tracker
      ? { day: tileProof(directionalDay, "grade_day_call", "return_day_call_pct", day.pct),
          long: longTileProof(pool, directional, long.pct) }
      : undefined;
    res.json({
      scope: "pooled",
      proof,
      gradedCount: Math.max(day.gradedCount, long.gradedCount),
      day, long, longAtClose,
      dayVsLong: req.tierConfig?.tracker ? dayVsLong : undefined,
      breakdown: { up: row("UP"), down: row("DOWN"), flat: row("FLAT") },
      topTickers: computeTopTickers(pool, SCORECARD_TOP_TICKERS_LIMIT),
    });
  } catch (e) {
    console.error("GET /scorecard:", e.message);
    res.json({ insufficientData: true, gradedCount: 0 });
  }
});

// The learning tables, read-only (Pro/Shark). Signals with fewer than 5
// graded calls are left out; the latest shadow-tuner run comes with each
// candidate's guardrail note. Nothing here applies a change.
app.get("/learning", async (req, res) => {
  if (!req.tierConfig?.tracker) return res.status(403).json({ error: "Pro only" });
  if (!supabase) return res.json({ signals: [], tuning: [] });
  try {
    const [{ data: signals }, { data: latest }] = await Promise.all([
      supabase.from("signal_stats").select("call_type, signal, value, n, pct, avg_move_pct, computed_at").gte("n", 5).order("signal"),
      supabase.from("tuning_runs").select("run_at").order("run_at", { ascending: false }).limit(1),
    ]);
    let tuning = [];
    if (latest && latest[0]) {
      const { data } = await supabase.from("tuning_runs").select("*").eq("run_at", latest[0].run_at).order("id");
      tuning = data || [];
    }
    res.json({ signals: signals || [], tuning });
  } catch (e) {
    console.error("GET /learning:", e.message);
    res.status(500).json({ error: "Learning data unavailable" });
  }
});

// ── Proposal 7: Gate-Override Audit Trail (Oct 27, 2026) ───────────────
// Every Aggression Dial change, lined up later with how calls did before and
// after (app grades only -- Mr. T's call, no Robinhood join). Observational:
// nothing here blocks a dial move or touches a verdict. The client only
// says where the dial landed; the server decides what it moved from, so a
// stale or tampered client can't write a wrong change. Changes the app
// never logged (history before this, an old cached page, a failed log
// call) are rebuilt nightly from each account's verdict sequence
// (learn.inferDialChanges, source 'rebuilt').
const DIAL_TIERS = ["starter", "pro"];
async function fetchDialVerdicts(userEmail) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from("verdict_log").select("user_email, tier, dial_position, issued_at")
      .in("tier", DIAL_TIERS).not("user_email", "is", null).not("dial_position", "is", null);
    if (userEmail) q = q.eq("user_email", userEmail);
    const { data, error } = await q.order("issued_at", { ascending: true }).range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
async function fetchDialChanges(userEmail) {
  let q = supabase.from("dial_changes").select("user_email, tier, from_position, to_position, direction, source, changed_at, changed_after");
  if (userEmail) q = q.eq("user_email", userEmail);
  const { data, error } = await q.order("changed_at", { ascending: true }).limit(5000);
  if (error) throw new Error(error.message);
  return data || [];
}
// Fills in missed changes; returns how many rows it added. userEmail scopes
// it to one account (used before answering /dial-audit).
async function syncInferredDialChanges(userEmail) {
  if (!supabase) return 0;
  const [verdicts, changes] = await Promise.all([fetchDialVerdicts(userEmail), fetchDialChanges(userEmail)]);
  const add = learn.inferDialChanges(verdicts, changes).map(c => ({ ...c, changed_pt: ptTimestampStr(new Date(c.changed_at)) }));
  if (!add.length) return 0;
  const { error } = await supabase.from("dial_changes").insert(add);
  if (error) throw new Error("dial_changes insert: " + error.message);
  return add.length;
}
// Where the server last saw this account's dial: its newest logged change
// or its newest verdict, whichever is later.
async function lastKnownDialPosition(userEmail) {
  const [{ data: c }, { data: v }] = await Promise.all([
    supabase.from("dial_changes").select("to_position, changed_at").eq("user_email", userEmail).order("changed_at", { ascending: false }).limit(1),
    supabase.from("verdict_log").select("dial_position, issued_at").eq("user_email", userEmail).in("tier", DIAL_TIERS).not("dial_position", "is", null).order("issued_at", { ascending: false }).limit(1),
  ]);
  const lc = c && c[0], lv = v && v[0];
  if (lc && (!lv || Date.parse(lc.changed_at) >= Date.parse(lv.issued_at))) return lc.to_position;
  return lv ? lv.dial_position : null;
}
const dialAuditCache = new Map(); // userEmail -> { at, body }
const DIAL_AUDIT_CACHE_MS = 10 * 60 * 1000;

app.post("/dial-change", async (req, res) => {
  if (!req.userEmail) return res.status(401).json({ error: "Sign in required" });
  if (!req.tierConfig?.dial) return res.status(403).json({ error: "No dial on this tier" });
  const to = req.body && req.body.to;
  const allowed = DIAL_RANGES[req.tierConfig.dialRange] || DIAL_RANGES.full;
  if (!DIAL_POSITIONS[to] || !allowed.includes(to)) return res.status(400).json({ error: "Invalid dial position" });
  if (!supabase) return res.json({ logged: false });
  try {
    const from = await lastKnownDialPosition(req.userEmail);
    if (from === to) return res.json({ logged: false, reason: "unchanged" });
    const now = new Date();
    const { error } = await supabase.from("dial_changes").insert({
      user_email: req.userEmail, tier: req.userTier || null, from_position: from, to_position: to,
      direction: learn.dialDirection(from, to), source: "app", changed_at: now.toISOString(), changed_pt: ptTimestampStr(now),
    });
    if (error) throw error;
    dialAuditCache.delete(req.userEmail);
    res.json({ logged: true, from, to });
  } catch (e) {
    console.error("POST /dial-change:", e.message);
    res.status(500).json({ error: "Could not log the dial change" });
  }
});

// The signed-in account's own audit: recent changes and, for the latest one,
// accuracy + stop-out rate (dial-horizon grade) since vs before it.
app.get("/dial-audit", async (req, res) => {
  if (!req.userEmail) return res.status(401).json({ error: "Sign in required" });
  if (!req.tierConfig?.dial) return res.status(403).json({ error: "No dial on this tier" });
  if (!supabase) return res.json({ changes: [], latest: null });
  const hit = dialAuditCache.get(req.userEmail);
  if (hit && Date.now() - hit.at < DIAL_AUDIT_CACHE_MS) return res.json(hit.body);
  try {
    await syncInferredDialChanges(req.userEmail);
    const changes = await fetchDialChanges(req.userEmail);
    const { data: rows, error } = await supabase.from("verdict_log")
      // Nov 2, 2026 (Mr. T): the same LONG and DAY grades as the Scorecard,
      // not each dial's own horizon or stop-out path.
      .select("issued_at, dial_position, verdict, grade_long, day_verdict, grade_day_call, superseded")
      .eq("user_email", req.userEmail).eq("issued_market_open", true)
      .or(DAY_OR_LONG_STANDS).order("issued_at", { ascending: true }).limit(5000);
    if (error) throw new Error(error.message);
    const body = { ...learn.dialAuditSummary(changes, ah.dropSupersededLong(rows || [])), minGraded: SCORECARD_TICKER_MIN_GRADED };
    dialAuditCache.set(req.userEmail, { at: Date.now(), body });
    res.json(body);
  } catch (e) {
    console.error("GET /dial-audit:", e.message);
    res.status(500).json({ error: "Dial audit unavailable" });
  }
});

const TRACK_VERDICTS = new Set(["UP", "DOWN", "FLAT"]);
app.post("/track", async (req, res) => {
  if (!req.userEmail) return res.status(401).json({ error: "Sign in required" });
  const { entries, seed } = req.body;
  if (!Array.isArray(entries)) return res.status(400).json({ error: "entries must be an array" });
  const clean = entries
    .filter(e => e && typeof e === "object"
      && typeof e.ticker === "string" && /^[A-Z]{1,6}$/.test(e.ticker)
      && TRACK_VERDICTS.has(e.verdict)
      && typeof e.correct === "boolean"
      && typeof e.ts === "string" && !isNaN(Date.parse(e.ts))
      && typeof e.session === "string")
    .map(e => ({
      ticker: e.ticker, verdict: e.verdict, correct: e.correct, ts: e.ts, session: e.session,
      ...(typeof e.trigger === "string" ? { trigger: e.trigger } : {}),
    }))
    .slice(-200);
  if (!supabase) return res.json({ success: true, stored: false });
  const emailKey = req.userEmail.trim().toLowerCase();
  try {
    const { error } = await supabase.from("accuracy_log").upsert({
      email:      emailKey,
      entries:    clean,
      updated_at: new Date().toISOString(),
    }, seed ? { onConflict: "email", ignoreDuplicates: true } : { onConflict: "email" });
    if (error) { console.error("POST /track:", error.message); return res.status(500).json({ error: error.message, stored: false }); }
    console.log(`POST /track: ${emailKey} -> ${seed ? "SEED (ignoreDuplicates)" : "normal overwrite"}, ${clean.length} entries`);
    res.json({ success: true, stored: true, count: clean.length });
  } catch(e) {
    console.error("POST /track:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── ADD CREDITS (Stripe webhook or manual) ────────────────────────
app.post("/credits/add", async (req, res) => {
  const { count } = req.body;
  if (!count || count <= 0) return res.status(400).json({ error: "Invalid count" });
  const newTotal = await credits.addPurchasedCredits(req.userKey, count, req.userTier);
  res.json({ success: true, totalCredits: newTotal });
});

app.get("/", (req, res) => res.json({
  status: "ok", version: "4.0.0",
  marketOpen: isMarketOpen(),
  anthropic: !!process.env.ANTHROPIC_API_KEY,
  finnhub:   !!process.env.FINNHUB_KEY,
  secured:   !!process.env.APP_SECRET,
}));

// ─── MARKET + PULSE ───────────────────────────────────────────────
// Newest SPY/QQQ price time in a /market snapshot (BTC excluded: it trades
// 24/7, so its time would make stale stock prices look current).
function pricesAsOfFrom(data) {
  const ts = ["spy", "qqq"].map(k => data[k] && data[k].asOf).filter(Boolean).sort();
  return ts.length ? ts[ts.length - 1] : null;
}
// "overnight" when SPY or QQQ is priced from the overnight feed, else null.
function pricesSourceFrom(data) {
  return ["spy", "qqq"].some(k => data[k] && data[k].source === "overnight") ? "overnight" : null;
}
let marketCache = null, cacheTime = 0;
const CACHE_MS  = 4 * 60 * 1000;

app.get("/market", async (req, res) => {
  const force = req.query.force === "true";
  if (!force && marketCache && Date.now() - cacheTime < CACHE_MS)
    return res.json({ ...marketCache, cached: true });

  try {
    const tickers = [
      { symbol: "SPY",             key: "spy"  },
      { symbol: "QQQ",             key: "qqq"  },
      { symbol: "BINANCE:BTCUSDT", key: "btc"  },
      { symbol: "IWM",             key: "iwm"  },
      { symbol: "SOXX",            key: "soxx" },
      { symbol: "XBI",             key: "xbi"  },
      { symbol: "GLD",             key: "gld"  },
      { symbol: "USO",             key: "uso"  },
      { symbol: "IBB",             key: "ibb"  },
      { symbol: "NVDA",            key: "nvda" },
      { symbol: "TSM",             key: "tsm"  },
      { symbol: "MSFT",            key: "msft" },
    ];

    const results = await Promise.allSettled(tickers.map(t => fetchQuote(t.symbol)));
    const data = {};
    results.forEach((r, i) => {
      data[tickers[i].key] = r.status === "fulfilled" && r.value
        ? r.value : { price:"?", change:"?", direction:"flat", pct:0 };
    });

    // Gate 0 rules live in one place (ah.computeGate0), shared with the cache warm.
    const { gateStatus, gateNote, btcSignal, tsmWarning } = ah.computeGate0(data);

    const marketOpen = isMarketOpen();

    // Wait (briefly) for the Pulse built from these same numbers.
    const { pulse, pending } = await pulseForSnapshot(data);
    const result = {
      ...data, gateStatus, gateNote, btcSignal, tsmWarning,
      marketOpen, session: marketSessionAt(new Date()), pricesAsOf: pricesAsOfFrom(data), pricesSource: pricesSourceFrom(data),
      pulse: pulse || marketCache?.pulse || null,
      timestamp: new Date().toISOString(), cached: false,
    };
    marketCache = result;
    cacheTime   = Date.now();
    res.json(result);
    if (pending) pending.then(p => { if (p && marketCache === result) marketCache.pulse = p; }).catch(() => {});
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── TICKER DATA CACHES ─────────────────────────────────────────────
// Two independent caches with two independent refresh rules, because news
// and market data go stale on completely different clocks: a headline can
// drop at 6pm on a Saturday, but a stock's price/opening-bar/trend data
// cannot move at all while the market's closed. Sharing one cache/TTL
// between them meant either serving stale news for 15+ minutes during the
// day, or re-fetching identical Friday-close market data on every single
// weekend page load — this splits them so each refetches only when its own
// underlying reality can actually have changed.
const newsCache        = new Map(); // symbol -> { data, time }
const symbolMarketCache = new Map(); // symbol -> { data: {metrics,openingBar,dailyCloses,proxyRule,weeklyCarryover}, time }
// Pre-Gate (SEC filings) is a THIRD clock, slower than either of the above:
// 10-Q/10-K/8-K filings don't change minute to minute like price does, but
// it was riding the same short market-data TTL, so Pro tier was re-hitting
// SEC's full-text search endpoint roughly every minute per ticker during
// market hours. SEC's endpoint is slower and far more aggressively
// rate-limited than Finnhub/Alpaca, so a burst of many tickers loading at
// once (a big watchlist's first load, or Analyze All) could trip its
// throttling -- almost certainly the real source of the reported ~40s loads
// and per-ticker timeouts. Its own 24h cache fixes both: far fewer SEC
// calls overall, and none of them bunched into the same price-driven burst.
const preGateCache      = new Map(); // symbol -> { data, time }
const NEWS_REFRESH_MS     = 30 * 60 * 1000;
const PRE_GATE_REFRESH_MS = 24 * 60 * 60 * 1000;

// Company-name -> ticker lookup cache (Import's free-text entry -- see
// searchSymbolByName() below). A week-long TTL, not a market-data-length
// one: unlike price/news, a name<->symbol mapping essentially never
// changes day to day, so there's no reason to treat this like a live feed.
const symbolSearchCache      = new Map(); // lowercased query -> { symbol, time }
const SYMBOL_SEARCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// News window: 8am-8pm ET, every day of the week (including weekends) —
// unlike price/trend data, a headline can land any day, so this window is
// deliberately NOT gated on weekday like market data below.
function isNewsWindow() {
  const et   = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  const mins = et.getHours() * 60 + et.getMinutes();
  return mins >= 480 && mins < 1200; // 8:00am–8:00pm ET
}

// Market-data refresh window: 8am-8pm ET, Monday through Sunday, EXCEPT
// Saturday. That covers pre-market/after-hours prospecting on every weekday
// (not just the 9:30-4 regular session isMarketOpen() would allow) plus
// Sunday evening, when futures reopen and next-week positioning starts —
// but skips Saturday entirely, where nothing about a ticker's price data can
// realistically move. Outside this window the cached copy is served
// regardless of age. This is deliberately a different, wider check than
// isMarketOpen() (which still gates the actual Gate 0 SPY/QQQ trading logic
// elsewhere in this file) — this one only governs cache-refresh eligibility.
//
// Briefly narrowed to 9:30am-8pm on Aug 4, 2026 after finding Finnhub's
// free /quote doesn't reflect pre-market trades in its `c` field (holds the
// last regular-session price until 9:30) — confirmed live (CIFR showing
// $24.16 pre-market against a real $21.80). Reverted the same day: IEX
// Exchange runs its own formal pre-market (4:00am-9:30am ET) and post-market
// (4:00pm-8:00pm ET) sessions, and Alpaca's bars/latest-trade endpoints
// (feed=iex, already used elsewhere in this file) include those IEX prints
// by default. So the fix isn't to stop refreshing during extended hours —
// it's to source the price from Alpaca instead of Finnhub during them. See
// isExtendedHoursWindow() and fetchExtendedHoursPrice().
function isMarketDataWindow() {
  const et  = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  const day = et.getDay(); // 0=Sun, 6=Sat
  if (day === 6) return false;
  const mins = et.getHours() * 60 + et.getMinutes();
  return mins >= 480 && mins < 1200; // 8:00am–8:00pm ET
}

// The sub-window of isMarketDataWindow() where Finnhub's free /quote can't
// be trusted for price: IEX's own pre-market (4:00am-9:30am ET) and
// post-market (4:00pm-8:00pm ET) sessions, minus the part that overlaps
// isMarketDataWindow's 8am floor (pre-8am IEX pre-market isn't covered by
// either window, consistent with this app's existing 8am prospecting
// convention). Regular session (9:30-4:00) is excluded here — Finnhub is
// confirmed accurate then, no need to route it through the thinner IEX tape.
function isExtendedHoursWindow() {
  const et   = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  const mins = et.getHours() * 60 + et.getMinutes();
  return (mins >= 480 && mins < 570) || (mins >= 960 && mins < 1200); // 8-9:30am or 4-8pm ET
}

// Fetches and stores a fresh symbolMarketCache entry for one ticker —
// metrics/opening bar/gate1 daily closes/Gate 5 proxy resolution. Factored
// out of /ticker/:symbol's own staleness check so the market-open warm pass
// below (marketOpenWarm()) can refresh every already-tracked symbol through
// the exact same path, instead of a second copy that could drift from it.
// hardTrigger comes from the caller's own Pre-Gate lookup (its own 24h
// cache, doesn't need to line up with this function's clock) — defaults to
// false for callers (like the warm pass) that don't have it handy, same as
// a symbol with no Pre-Gate history yet would resolve to.
async function refreshMarketEntry(symbol, hardTrigger = false) {
  // Weekly carryover only matters Tue/Wed/Thu (see carryoverDecayLabel) —
  // Mon/Fri keep their own same-day overlay and don't need it, so this
  // skips the extra Alpaca call entirely on 4 of 7 days, weekends included.
  const wantCarryover = carryoverDecayLabel() !== null;

  const [metricsRes, barRes, gate1Res, carryoverRes, historicalReactionRes] = await Promise.allSettled([
    fetchTickerMetrics(symbol),
    fetchOpeningBar(symbol),
    fetchGate1Metrics(symbol),
    wantCarryover ? fetchWeeklyCarryover(symbol) : Promise.resolve(null),
    computeHistoricalReaction(symbol),
  ]);
  const metrics     = metricsRes.status === "fulfilled" ? metricsRes.value : null;
  const openingBar  = barRes.status     === "fulfilled" ? barRes.value     : null;
  const dailyCloses = gate1Res.status   === "fulfilled" ? gate1Res.value   : null; // ascending closes, Patch 4
  const weeklyCarryover = carryoverRes.status === "fulfilled" ? carryoverRes.value : null;
  // { directionalPct, gradedCount } | null -- Sep 2, 2026, replaces the
  // /scorecard "BY TICKER" breakdown (removed same day): a pooled,
  // cross-user accuracy read for THIS ticker specifically, surfaced on
  // the ticker's own analyzed card instead, on every tier -- no sign-in
  // or tier gate needed, matching computeHistoricalReaction's existing
  // free/unauthenticated-safe posture (already used by the Agitator
  // Gauge this same way).
  const historicalReaction = historicalReactionRes.status === "fulfilled" ? historicalReactionRes.value : null;

  // Proposal 3 — weekly correlation-strength health check. Generalized
  // (Sep 13, 2026) from "Taiwan/Korea semis only" to every static
  // PROXY_RULES category (null for a DEFAULT_PROXY/dynamically-resolved
  // ticker, which already gets its own quarterly check below). Computed
  // BEFORE resolveGate5 below so a BROKEN regime can steer that function's
  // own static-vs-dynamic branch (still AI/Semiconductor-only, a deliberate
  // scope boundary tied to that category's own forceDown-authority
  // mechanism — see resolveGate5's comment), and so both the response and
  // resolveGate5 share one regime value instead of resolving it twice. The
  // real number this now carries for every static category — rolling_r —
  // feeds the confidence-ceiling clamp in /analyze below, whether or not
  // the regime STATE ever matters for that category's own forceDown logic.
  const staticRule = classifyTicker(symbol, metrics?.sectorInfo);
  const regime = staticRule !== DEFAULT_PROXY
    ? await resolveProxyRegime(symbol, dailyCloses, staticRule.proxy?.symbols || [])
    : null;

  // Gate 5 — static classification, falling through to the Dynamic Proxy
  // Resolution Algorithm (correlation + fundamentals loop) when ambiguous,
  // or when the regime check above says the fixed proxy has gone BROKEN.
  const proxyRule = await resolveGate5(symbol, metrics, dailyCloses, hardTrigger, regime);

  const marketEntry = { data: { metrics, openingBar, dailyCloses, proxyRule, weeklyCarryover, regime, historicalReaction }, time: Date.now() };
  symbolMarketCache.set(symbol, marketEntry);
  return marketEntry;
}

// ─── PROPOSAL 7 — CORROBORATION DECAY (Aug 26, 2026) ──────────────────
// Computed inline off the most recent corroboration_log hit for this
// ticker (across whoever's analysis produced it -- corroboration_log has
// no user scoping, matching its "timestamp per source hit" design). No
// new endpoint, no new fetch cadence -- reuses whatever /ticker/:symbol
// already runs on. Real gap, disclosed rather than hidden: Proposal 7
// says decay should tie to the Agitator Gauge's Immediacy sub-factor, but
// Proposal 5 (Agitator) hasn't been built yet, so this uses one fixed
// 24h half-life for every hit regardless of source until Agitator ships
// -- Free/Starter/Pro all effectively get the "fixed decay rate" tier
// from Proposal 7's own rollout table for now, not the Agitator-tied
// variable rate Pro/Shark are meant to eventually have. Returns null
// (render nothing) for a ticker with zero corroboration_log rows --
// most tickers, most of the time, since the underlying check only ever
// runs when a user typed Session Context text.
const DECAY_HALF_LIFE_HOURS = 24;
async function computeCorroborationDecay(symbol) {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from("corroboration_log")
      .select("hit_at")
      .eq("ticker", symbol)
      .order("hit_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data) return null;
    const hoursSince = (Date.now() - new Date(data.hit_at).getTime()) / 3600000;
    const freshnessPct = Math.max(0, Math.round(100 - (hoursSince / DECAY_HALF_LIFE_HOURS) * 100));
    return { freshnessPct, label: freshnessPct >= 50 ? "FRESH" : "STALE", hitAt: data.hit_at };
  } catch (e) {
    console.error(`computeCorroborationDecay ${symbol}:`, e.message);
    return null;
  }
}

// ─── TICKER DATA ──────────────────────────────────────────────────
app.get("/ticker/:symbol", async (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  try {
    // ── NEWS + PRE-GATE — run concurrently, not sequentially. Neither
    // depends on the other (or on anything else in this handler) — News is
    // its own 30-minute cadence, Pre-Gate its own 24h cache (see the
    // comment on preGateCache above) — but they used to run one after the
    // other anyway, so a cold Pre-Gate cache (SEC-throttled, can be the
    // slowest thing in this whole request) delayed News for no reason, and
    // both delayed the market-data fetch below from even starting. This
    // doesn't change what either computes, just removes serial waiting
    // that had no correctness reason behind it — market data's real
    // dependency on preGate.hardTrigger (see resolveGate5 below) still
    // gets the fully-resolved, fresh value, same as before.
    const [news, preGate] = await Promise.all([
      (async () => {
        let newsEntry = newsCache.get(symbol);
        if (!newsEntry || (isNewsWindow() && Date.now() - newsEntry.time >= NEWS_REFRESH_MS)) {
          const newsData = await fetchNews(symbol).catch(() => null);
          newsEntry = { data: newsData, time: Date.now() };
          newsCache.set(symbol, newsEntry);
        }
        return newsEntry.data;
      })(),
      (async () => {
        let preGateEntry = preGateCache.get(symbol);
        // A failed check (SEC down) is retried after minutes, not kept as a
        // pass for 24h (ah.preGateCacheMs, Oct 28, 2026).
        if (!preGateEntry || Date.now() - preGateEntry.time >= ah.preGateCacheMs(preGateEntry.data, PRE_GATE_REFRESH_MS)) {
          // SEC down: use the last real result until a re-check works.
          preGateEntry = ah.settlePreGate(await evaluatePreGate(symbol), preGateEntry || null, Date.now());
          preGateCache.set(symbol, preGateEntry);
        }
        return preGateEntry.data;
      })(),
    ]);

    // ── MARKET DATA — metrics/opening bar/gate1/proxy rule.
    // Shared across every tier requesting this symbol (the underlying data
    // isn't tier-specific), but judged stale against the REQUESTING tier's
    // own cacheMinutes, so a Pro request (1 min) still forces a refresh a
    // Free request (15 min) wouldn't have asked for — everyone just reads
    // whatever the freshest fetch left behind. Refreshed only inside
    // isMarketDataWindow() (weekdays + Sunday evening, 8am-8pm ET) — outside
    // that the cached copy is served regardless of age, since nothing about
    // it can have changed. fetchTickerMetrics() internally routes the price
    // itself through Alpaca instead of Finnhub during isExtendedHoursWindow().
    const tierCacheMinutes = req.tierConfig?.cacheMinutes ?? 15;
    let marketEntry = symbolMarketCache.get(symbol);
    const marketStale = !marketEntry ||
      (isMarketDataWindow() && Date.now() - marketEntry.time >= tierCacheMinutes * 60 * 1000);
    if (marketStale) marketEntry = await refreshMarketEntry(symbol, preGate.hardTrigger);
    const { metrics, openingBar, dailyCloses, proxyRule, weeklyCarryover, regime, historicalReaction } = marketEntry.data;

    // Server-enforced Gate 1 — pure/cheap derivation from dailyCloses, so it's
    // recomputed on every request (cache hit or not) rather than stored,
    // same result either way, passed through untouched by /analyze.
    const gate1 = evaluateGate1(dailyCloses);

    // IV — Pro + Shark only (tierConfig.iv), needs metrics.price to pick a
    // representative contract. Deliberately left outside both caches above:
    // it's a narrow, already tier-gated feature, and its own upstream
    // (Alpaca options snapshots) is a separate cost/staleness profile that
    // doesn't need to ride on the same invalidation rule as the rest.
    const iv = req.tierConfig?.iv ? await fetchImpliedVolatility(symbol, metrics?.price) : null;

    // Corroboration Decay Indicator (Proposal 7) — gated on the same
    // scorecard flag as /scorecard itself, since both parts of Proposal 7
    // were approved and are rolling out on the same Pro-first schedule.
    const corroborationDecay = req.tierConfig?.scorecard ? await computeCorroborationDecay(symbol) : null;

    res.json({ symbol, metrics, news, openingBar, proxyRule, gate1, preGate, iv, weeklyCarryover, regime, corroborationDecay, historicalReaction, timestamp: new Date().toISOString() });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── ANALYZE CACHE ────────────────────────────────────────────────
const analyzeCache = new Map();

function getCached(key, maxMinutes) {
  const entry = analyzeCache.get(key);
  if (!entry) return null;
  const ageMs = Date.now() - entry.time;
  if (ageMs > maxMinutes * 60 * 1000) { analyzeCache.delete(key); return null; }
  return entry.data;
}

function setCache(key, data) {
  analyzeCache.set(key, { data, time: Date.now() });
  // Clean old entries periodically
  if (analyzeCache.size > 500) {
    const oldest = [...analyzeCache.entries()]
      .sort((a,b) => a[1].time - b[1].time)
      .slice(0, 100);
    oldest.forEach(([k]) => analyzeCache.delete(k));
  }
}

// ─── GATE 3 ROLLING WINDOW + DAY VERDICT (Oct 19, 2026, Pro beta) ──────
// Pure rules live in gate3-window.ts. This block owns the I/O: the Alpaca
// bar fetch, the beta switch, the per-candle verdict cache, the pending
// Day jobs, and the Supabase Realtime push when a Day read lands.
//
// Beta switch (Mr. T flips it for full launch, no code change):
//   GATE3_BETA_EMAILS  = comma list of Pro accounts that get it now
//   GATE3_WINDOW_TIERS = comma list of tiers that get it for everyone
// Unset = off. Everyone else keeps the old bar-1-only behavior.
function envList(name) {
  return (process.env[name] || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
}
function gate3WindowEnabled(req) {
  if (envList("GATE3_WINDOW_TIERS").includes(req.userTier)) return true;
  return req.userTier === "pro" && !!req.userEmail && envList("GATE3_BETA_EMAILS").includes(req.userEmail.toLowerCase());
}

function sessionCloseMin(dateStr) { return MARKET_EARLY_CLOSE_DAYS.has(dateStr) ? 13 * 60 : 16 * 60; }
function nowCandle(now = new Date()) {
  const { date, minutes } = etClock(now);
  const closeMin = sessionCloseMin(date);
  const trading = isTradingDate(date);
  return { date, minutes, closeMin, trading, key: trading ? g3w.candleKey(date, minutes, closeMin) : null };
}

// Options lens (Oct 27, 2026): the bar schedule and what counts as a real
// bar come from the options data (probeOptionsForDay). Off switch:
// GATE3_OPTIONS_LENS=off keeps the plain 15-min, any-move read.
const DEFAULT_GATE3_SCHEDULE = { barMinutes: 15, yardstickPct: null, lean: null, source: "default" };
function gate3ScheduleFrom(probe) {
  if ((process.env.GATE3_OPTIONS_LENS || "").toLowerCase() === "off") return { ...DEFAULT_GATE3_SCHEDULE, source: "off" };
  if (!probe || !probe.ok || !(probe.impliedDailyMovePct > 0)) return DEFAULT_GATE3_SCHEDULE;
  const barMinutes = probe.wouldUseBarMinutes || 15;
  return { barMinutes, yardstickPct: ah.barYardstickPct(probe.impliedDailyMovePct, barMinutes), lean: probe.deltaLeanLabel || null, source: "options" };
}

// One Alpaca call per symbol per candle of the schedule's bar size, shared
// by every caller -- the bars can't change until the next candle closes.
const gate3BarsCache = new Map(); // symbol -> { key, bars }
// The window's clock runs g3w.BAR_SETTLE_MS (62 s) behind the real one, so a
// bar only counts once Alpaca has had time to publish it (Nov 3, 2026).
function settledNow(now = new Date()) { return new Date(now.getTime() - g3w.BAR_SETTLE_MS); }
async function fetchGate3Window(symbol, realNow = new Date(), schedule = DEFAULT_GATE3_SCHEDULE) {
  const sched = schedule || DEFAULT_GATE3_SCHEDULE;
  const barMin = sched.barMinutes || 15;
  const now = settledNow(realNow);
  const c = nowCandle(now);
  const key = c.trading ? g3w.candleKey(c.date, c.minutes, c.closeMin, barMin) : null;
  const openMs = Math.floor(now.getTime() / 60000) * 60000 - (c.minutes - g3w.SESSION_OPEN_MIN) * 60000;
  const readyAt = new Date(openMs + g3w.BARS_NEEDED * barMin * 60000 + g3w.BAR_SETTLE_MS).toISOString();
  const cutoffAt = new Date(openMs + (g3w.WINDOW_CUTOFF_MIN - g3w.SESSION_OPEN_MIN) * 60000 + g3w.BAR_SETTLE_MS).toISOString();
  const base = { dateET: c.date, candleKey: key, readyAt, cutoffAt, barsNeeded: g3w.BARS_NEEDED, schedule: sched };
  const preState = g3w.windowState(c.trading, c.minutes, c.closeMin, 0);
  if (preState === "CLOSED" || preState === "EXPIRED") return { ...base, state: preState, barsDone: 0, seq: null, asOf: null };

  let bars = [];
  if (c.minutes >= g3w.SESSION_OPEN_MIN + barMin) {
    const hit = gate3BarsCache.get(`${symbol}:${barMin}`);
    if (hit && hit.key === key) bars = hit.bars;
    else {
      bars = await fetchSessionBars(symbol, new Date(openMs).toISOString(), realNow.toISOString(), barMin);
      // Guard: only keep a fetch for the rest of the candle when it already
      // has every bar that should be done; otherwise the next call re-fetches.
      if (bars && g3w.completedBars(bars, now.getTime(), barMin).length >= g3w.expectedCompletedCount(openMs, now.getTime(), barMin)) {
        gate3BarsCache.set(`${symbol}:${barMin}`, { key, bars });
      } else if (bars) {
        console.log(`[GATE3] ${symbol}: newest ${barMin}-min bar not published yet; not caching, will re-fetch`);
      }
    }
  }
  if (bars === null) return { ...base, state: "FORMING", barsDone: 0, seq: null, asOf: null, fetchFailed: true };
  const done = g3w.completedBars(bars, now.getTime(), barMin);
  const state = g3w.windowState(c.trading, c.minutes, c.closeMin, done.length);
  const last = done[done.length - 1];
  return {
    ...base, state,
    barsDone: Math.min(done.length, g3w.BARS_NEEDED),
    seq: state === "RESOLVED" ? g3w.classifySequence(done.slice(-g3w.BARS_NEEDED), { yardstickPct: sched.yardstickPct, lean: sched.lean, barMinutes: barMin }) : null,
    bars: done.slice(-g3w.BARS_NEEDED), // logged in verdict_log.gates.inputs; not sent to the card
    // D-3: the day so far -- session open -> latest completed close, every bar since 9:30 ET.
    session: state === "RESOLVED" ? g3w.sessionRead(done) : null,
    asOf: last ? new Date(Date.parse(last.t) + barMin * 60000).toISOString() : null,
  };
}

function ptClock(iso) {
  try { return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" }) + " PT"; } catch (e) { return ""; }
}

// The client-facing window block. long = the verdict the model + server
// rules produced (that's still what verdict_log grades, so the Scorecard
// is unchanged); day = long refined by the bars, or null while forming.
// DAY options from a stored long object: D-2 jobs carry lock/v2Low/version;
// jobs saved before D-2 keep the old locked/refine behavior.
function dayOptsFrom(long) {
  if (long && g3w.isDayCallVersion(long.dayVersion)) return { version: long.dayVersion, v2Low: long.v2Low || null, fridaySkeptic: !!long.fridaySkeptic };
  return { locked: !!(long && long.locked), fridaySkeptic: !!(long && long.fridaySkeptic) };
}
function buildWindowBlock(win, long, opts) {
  const gate3 = win.seq
    ? { status: win.seq.status, note: win.seq.note }
    : win.state === "FORMING"
      ? { status: null, note: win.fetchFailed ? "Bar data unavailable right now." : `${win.barsDone}/${win.barsNeeded} ${(win.schedule && win.schedule.barMinutes) || 15}-min bars done. Day read at ${ptClock(win.readyAt)}.` }
      : win.state === "EXPIRED"
        ? { status: null, note: "Day window passed (10:30 AM PT). Long verdict only." }
        : { status: null, note: "Market closed. Long verdict only." };
  const day = win.state !== "RESOLVED" ? null
    // D-3: the day so far (every completed bar since the open) confirms the 3-bar read.
    // D-2 jobs/cache entries saved earlier today keep the plain 3-bar read.
    : opts && g3w.isDayCallVersion(opts.version) ? g3w.dayCall(long, win.seq, opts.version === "D-2" ? opts : { ...opts, session: win.session || null })
    : g3w.refineDayVerdict(long, win.seq, opts);
  return {
    state: win.state, barsDone: win.barsDone, barsNeeded: win.barsNeeded,
    readyAt: win.readyAt, cutoffAt: win.cutoffAt, asOf: win.asOf, candleKey: win.candleKey,
    // Options lens: which bar size this read used, the bar yardstick, and the delta lean.
    barMinutes: (win.schedule && win.schedule.barMinutes) || 15,
    lens: win.schedule && win.schedule.source === "options" ? { yardstickPct: win.schedule.yardstickPct, lean: win.schedule.lean } : null,
    pending: win.state === "FORMING", gate3, long: { verdict: long.verdict, sizing: long.sizing }, day,
    session: win.session || null,
    // Close of the bar the DAY read was made on -- the DAY call's entry price.
    dayEntryPrice: day && win.bars && win.bars.length ? win.bars[win.bars.length - 1].c : null,
  };
}

// Catalyst check for reusing a cached Long after the cutoff: same news
// headline and same Pre-Gate status as when it was made. Uses the same
// 30-min news cadence /ticker already runs on, so no new fetch volume.
async function catalystKey(symbol) {
  let e = newsCache.get(symbol);
  if (!e || (isNewsWindow() && Date.now() - e.time >= NEWS_REFRESH_MS)) {
    const d = await fetchNews(symbol).catch(() => null);
    e = { data: d, time: Date.now() };
    newsCache.set(symbol, e);
  }
  const pg = preGateCache.get(symbol)?.data;
  // "Not checked" turning into "clear" is not news, so it must not charge for a fresh analysis.
  return `${e.data?.headline || ""}|${pg?.status === "UNKNOWN" ? "GREEN" : (pg?.status || "")}`;
}

// Per-user verdict cache. Same candle -> reuse. After the 10:30 AM PT cutoff ->
// reuse a cached Long made after the cutoff, if the catalyst check passes
// and Gate 0 hasn't changed. Anything else -> a fresh analysis.
const windowVerdictCache = new Map(); // wkey -> { result, dateET, candleKey, postCutoff, catalyst, gate0 }
function windowCacheKey(req, ticker, dial, hold) { return `w:${req.userKey}:${ticker}:${dial}:${hold ? 1 : 0}`; }
async function windowCacheLookup(wkey, ticker, gate0) {
  const e = windowVerdictCache.get(wkey);
  if (!e) return null;
  const c = nowCandle(settledNow()); // same settle-shifted clock as fetchGate3Window
  if (!c.key || e.dateET !== c.date) return null;
  // Same candle of the bar size that read used (5/15/30 min).
  if (e.candleKey === g3w.candleKey(c.date, c.minutes, c.closeMin, e.barMinutes || 15)) return e.result;
  const postCutoff = c.minutes >= g3w.WINDOW_CUTOFF_MIN;
  if (postCutoff && e.postCutoff && e.gate0 === gate0 && (await catalystKey(ticker)) === e.catalyst) return e.result;
  // D-2 (Nov 24, 2026, Mr. T): before the cutoff a later tap re-reads the bars
  // for free -- same AI read, fresh DAY call, no model call, no credit.
  if (!postCutoff && e.long && g3w.isDayCallVersion(e.long.dayVersion)) return { reread: e };
  return null;
}

// "Price already against" for both directions (confidence v2 LOW), from the
// opening bar's move and the proxy's move -- the same inputs /analyze uses.
function dayV2Low(tickerPct, proxyPct, rolling) {
  return {
    UP: ah.confidenceV2("UP", tickerPct, proxyPct, rolling, null) === "LOW",
    DOWN: ah.confidenceV2("DOWN", tickerPct, proxyPct, rolling, null) === "LOW",
  };
}

// Free DAY re-read on a later tap (D-2): fresh bars and fresh v2 numbers from
// this request, the cached AI read. A DAY call that differs from the last one
// shown is logged as its own graded call (logDayReread).
async function rereadDay(e, T, body) {
  const win = await fetchGate3Window(T, new Date(), e.long.schedule);
  if (!win) return null;
  const ob = body && body.openingBarData;
  const tickerPct = ob && ob.open ? (ob.close - ob.open) / ob.open * 100 : null;
  const syms = ((e.long.v2Proxy && e.long.v2Proxy.symbols) || []).map(s => String(s).toLowerCase());
  const vals = syms.map(s => ah.parsePctString(body && body.sectorContext ? body.sectorContext[s] : null)).filter(v => v !== null);
  const proxyPct = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  const long = { ...e.long, v2Low: dayV2Low(tickerPct, proxyPct, e.long.v2Proxy ? e.long.v2Proxy.rolling : null) };
  const block = buildWindowBlock(win, long, dayOptsFrom(long));
  const result = { ...e.result, window: block };
  e.result = result; e.long = long;
  if (win.candleKey) e.candleKey = win.candleKey;
  if (block.day && e.verdictLogId) {
    await logDayReread(e.verdictLogId, block, { ...e.dayOptsLog, v2Low: long.v2Low }).catch(err => console.error(`rereadDay ${T}:`, err.message));
  }
  if (block.day) e.lastDay = block.day.verdict;
  return result;
}

// Pending Day jobs: an ANALYZE tapped before the 3rd bar closes. When it
// closes, the Day read is computed from the stored Long (no model call, no
// credit) and pushed to the user. Persisted so a deploy doesn't drop them.
const dayJobs = new Map(); // wkey -> job
async function saveDayJob(job) {
  dayJobs.set(job.wkey, job);
  if (!supabase) return;
  const { error } = await supabase.from("day_refinement_jobs").upsert({
    wkey: job.wkey, date_et: job.dateET, user_key: job.userKey, user_id: job.userId || null,
    ticker: job.ticker, long: job.long, ready_at: job.readyAt, status: job.status,
    window_block: job.window || null, verdict_log_id: job.verdictLogId || null, updated_at: new Date().toISOString(),
  }, { onConflict: "wkey,date_et" });
  if (error) console.error("saveDayJob:", error.message);
}
async function hydrateDayJobs() {
  if (!supabase) return;
  const { data, error } = await supabase.from("day_refinement_jobs")
    .select("wkey,date_et,user_key,user_id,ticker,long,ready_at,status,window_block,verdict_log_id")
    .eq("date_et", nowCandle().date).eq("status", "PENDING");
  if (error) { console.error("hydrateDayJobs:", error.message); return; }
  for (const r of data || []) {
    dayJobs.set(r.wkey, { wkey: r.wkey, dateET: r.date_et, userKey: r.user_key, userId: r.user_id, ticker: r.ticker, long: r.long, readyAt: r.ready_at, status: r.status, window: r.window_block, verdictLogId: r.verdict_log_id });
  }
}

// Supabase Realtime broadcast to a private per-user topic (day:<auth uid>).
// The realtime.messages RLS policy (supabase-ddl-patch24) only lets that
// signed-in user subscribe to their own topic. Best-effort: the client also
// asks GET /day/:ticker when readyAt passes, so a missed push isn't lost.
async function broadcastDay(userId, payload) {
  if (!userId || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return;
  try {
    const r = await fetchWithTimeout(`${process.env.SUPABASE_URL}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` },
      body: JSON.stringify({ messages: [{ topic: `day:${userId}`, event: "day", payload, private: true }] }),
    }, 8000);
    if (!r.ok) console.error(`broadcastDay: Realtime ${r.status}: ${(await r.text()).slice(0, 200)}`);
  } catch (e) { console.error("broadcastDay:", e.message); }
}

// Resolve one pending job if its bars are in. Returns the job (updated).
async function resolveDayJob(job) {
  if (job.status !== "PENDING" || Date.now() < Date.parse(job.readyAt)) return job;
  const win = await fetchGate3Window(job.ticker, new Date(), job.long && job.long.schedule);
  if (win.dateET !== job.dateET || win.state === "CLOSED" || win.state === "EXPIRED") job.status = "EXPIRED";
  else if (win.state === "RESOLVED") job.status = "READY";
  else return job; // still forming (or a fetch hiccup) -- try again next tick
  job.window = buildWindowBlock(win, job.long, dayOptsFrom(job.long));
  await saveDayJob(job);
  if (job.status === "READY") await recordDayCall(job.verdictLogId, job.window);
  const cached = windowVerdictCache.get(job.wkey);
  if (cached && cached.dateET === job.dateET) cached.result = { ...cached.result, window: job.window };
  await broadcastDay(job.userId, { ticker: job.ticker, status: job.status, window: job.window });
  console.log(`Day read ${job.ticker} (${job.userKey}): ${job.status} ${job.window.day ? job.window.day.verdict : ""}`);
  return job;
}

let dayJobSweepRunning = false;
async function runDayJobSweep() {
  if (dayJobSweepRunning || !dayJobs.size) return;
  dayJobSweepRunning = true;
  try {
    const today = nowCandle().date;
    for (const job of [...dayJobs.values()]) {
      if (job.dateET !== today || job.status !== "PENDING") { dayJobs.delete(job.wkey); continue; }
      await resolveDayJob(job).catch(e => console.error("resolveDayJob:", e.message));
      if (job.status !== "PENDING") dayJobs.delete(job.wkey);
    }
  } finally { dayJobSweepRunning = false; }
}
setInterval(() => { runDayJobSweep().catch(e => console.error("runDayJobSweep:", e.message)); }, 60 * 1000);
setTimeout(() => { hydrateDayJobs().catch(e => console.error("hydrateDayJobs:", e.message)); }, 5000);

// Free (no credit, no model call): the Day read for a pending ANALYZE.
app.get("/day/:ticker", async (req, res) => {
  const ticker = req.params.ticker.toUpperCase();
  const dial = DIAL_POSITIONS[req.query.dial] ? req.query.dial : "NEUTRAL";
  const wkey = windowCacheKey(req, ticker, dial, req.query.hold === "1");
  let job = dayJobs.get(wkey);
  if (!job && supabase) {
    const { data } = await supabase.from("day_refinement_jobs")
      .select("wkey,date_et,user_key,user_id,ticker,long,ready_at,status,window_block,verdict_log_id")
      .eq("wkey", wkey).eq("date_et", nowCandle().date).maybeSingle();
    if (data) job = { wkey: data.wkey, dateET: data.date_et, userKey: data.user_key, userId: data.user_id, ticker: data.ticker, long: data.long, readyAt: data.ready_at, status: data.status, window: data.window_block, verdictLogId: data.verdict_log_id };
  }
  if (!job) return res.status(404).json({ error: "No pending Day read for this ticker." });
  job = await resolveDayJob(job).catch(() => job);
  res.json({ ticker, status: job.status, readyAt: job.readyAt, window: job.window || null });
});

// ─── ANALYZE ──────────────────────────────────────────────────────
// Shown on the ticker card whenever /analyze can't produce a verdict for a
// reason on our side (not the user's) -- always paired with a credit refund.
const ANALYSIS_UNAVAILABLE_MSG = "Analysis is temporarily unavailable. You weren't charged a credit \u2014 please try again later.";

app.post("/analyze", async (req, res) => {
  const { ticker, sectorContext, marketContext, metricsData, newsData, openingBarData, proxyRule, gate1Data, preGateData, weeklyCarryoverData, regimeData, dialPosition, holdThroughEarnings, stream, deviceId } = req.body;
  // Anonymous Free calls carry the device id (Nov 2, 2026) so "last call of
  // the day counts" applies per device, like it does per signed-in account.
  const anonDeviceId = !req.userEmail && typeof deviceId === "string" && DEVICE_ID_RE.test(deviceId) ? deviceId.toLowerCase() : null;
  if (!ticker) return res.status(400).json({ error: "ticker is required" });
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: "ANTHROPIC_API_KEY not set" });

  // ── PROPOSAL 6 — AGGRESSION DIAL (Aug 26, 2026) ──────────────────
  // Only takes effect where the Dial feature itself is enabled
  // (tierConfig.dial, Pro-first) -- scoped exactly to the feature's own
  // rollout rather than a blast-radius-widening CRF-wide change. A
  // missing/unrecognized value falls back to NEUTRAL, which is a
  // guaranteed no-op (sizingCeiling FULL, no earnings check) -- so this
  // is safe even before the client sends a real dial position.
  const allowedDialPositions = DIAL_RANGES[req.tierConfig?.dialRange] || DIAL_RANGES.full;
  const effectiveDialPosition = (req.tierConfig?.dial && DIAL_POSITIONS[dialPosition] && allowedDialPositions.includes(dialPosition)) ? dialPosition : "NEUTRAL";

  // Gate 3 rolling window + Day verdict (Oct 19, 2026) -- beta accounts only
  // (see gate3WindowEnabled). Off = exactly the old behavior below.
  // Shadow runs (Nov 25, 2026): always read the 3-bar window; never charge,
  // never touch a cache, never write verdict_log (see runShadowSlot).
  const shadowRun = !!req.shadowRun;
  const windowMode = shadowRun || gate3WindowEnabled(req);
  const T = ticker.toUpperCase();
  const wkey = windowMode ? windowCacheKey(req, T, effectiveDialPosition, holdThroughEarnings) : null;

  // D-2 free DAY re-read (no credit needed, so it runs before the credit check).
  if (windowMode && !shadowRun) {
    const hit = await windowCacheLookup(wkey, T, sectorContext?.gateStatus || "GREEN");
    if (hit && hit.reread) {
      const fresh = await rereadDay(hit.reread, T, req.body).catch(err => { console.error(`rereadDay ${T}:`, err.message); return null; });
      // If the bars can't be fetched, show the last result rather than charge.
      return res.json({ ...(fresh || hit.reread.result), fromCache: true, reread: !!fresh });
    }
  }

  // ── CREDIT CHECK ──────────────────────────────────────────────
  const userStatus = shadowRun ? { totalCredits: 1 } : await credits.getUserStatus(req.userKey, req.userTier);

  // Check ticker limit
  if (req.userTier !== "shark" && req.userTier !== "pro") {
    const maxTickers = credits.TIERS[req.userTier]?.maxTickers || 3;
    // ticker count check happens client-side via watchlist cap
    // server enforces single-call ticker limit via the request itself
  }

  // Check credit balance — 1 credit per analyze call
  if (userStatus.totalCredits < 1) {
    return res.status(402).json({
      error:       "Insufficient credits",
      code:        "NO_CREDITS",
      totalCredits: userStatus.totalCredits,
      tier:         req.userTier,
      message:     "Purchase more credits or upgrade your plan to continue analyzing.",
    });
  }

  // Check cache before deducting credit
  const cacheKey    = `${req.userTier}:${ticker.toUpperCase()}`;
  const cacheMinutes = credits.TIERS[req.userTier]?.cacheMinutes || 15;
  const cached      = shadowRun ? null : windowMode
    ? await windowCacheLookup(wkey, T, sectorContext?.gateStatus || "GREEN")
    : getCached(cacheKey, cacheMinutes);
  if (cached && !cached.reread) {
    return res.json({ ...cached, fromCache: true });
  }

  // Deduct 1 credit (only if not cached). Tracked so every exit below that
  // ends WITHOUT a verdict (Anthropic down/usage-capped, timeout,
  // unparseable response) can refund it -- a user should never pay for an
  // error. Sep 28, 2026: an Anthropic account usage cap made every ANALYZE
  // fail with a raw "Anthropic error 400" while still charging for it.
  const charged = shadowRun ? false : await credits.deductCredit(req.userKey, 1, req.userTier);
  let refunded = false;
  const refundIfCharged = async (reason) => {
    if (!charged || refunded) return;
    refunded = true;
    try {
      await credits.refundCredit(req.userKey, 1);
      console.log(`/analyze ${ticker}: refunded credit (${reason})`);
    } catch (e) {
      console.error(`/analyze ${ticker}: credit refund failed (${reason}):`, e.message);
    }
  };

  // Dial-proof at all 5 positions, no exceptions, per direct instruction --
  // only runs where the Dial feature itself is enabled (tierConfig.dial),
  // and only when the caller hasn't already opted in for this specific
  // run (the "one-time opt-in toggle," never a persistent default, per
  // the Notion log's own framing).
  const upcomingEarnings = (req.tierConfig?.dial && !holdThroughEarnings)
    ? await checkUpcomingEarnings(ticker) : null;

  // ── PRE-GATE — THESIS INTEGRITY, PRE-DETERMINED (Patch 3) ──────────
  // Computed server-side once in /ticker/:symbol and passed through here
  // untouched — same pattern as Gate 0/1/5. Runs conceptually before Gate 0;
  // no corroboration required, can force DOWN on its own.
  const preGateResult = preGateData || ah.preGateNotChecked();

  // ── GATE 0 — PRE-DETERMINED ───────────────────────────────────────
  // gate0Status defaults to GREEN on missing data deliberately -- a fail-
  // safe posture (never force a false DOWN off absent data), unchanged.
  // gate0Reported (Sep 2, 2026) keeps the RAW client-sent value separate,
  // used only for the verdict_log audit trail below -- so the Scorecard's
  // "BY GATE 0 READ" breakdown can distinguish a genuine GREEN read from
  // "the client never sent gateStatus at all," which the enforcement
  // default alone would silently collapse into the same GREEN bucket.
  const gate0Status   = sectorContext?.gateStatus || "GREEN";
  const gate0Reported = sectorContext?.gateStatus || "UNKNOWN";
  const gate0Note     = sectorContext?.gateNote   || "Sector data unavailable";

  // ── GATE 5 — SMART PROXY PRE-DETERMINED ──────────────────────────
  const rule        = proxyRule || DEFAULT_PROXY;
  const gate5Result = ah.evaluateProxyStatus(rule, sectorContext || {});

  // ── GATE 1 — BIDIRECTIONAL TREND, PRE-DETERMINED ─────────────────
  // Computed server-side once in /ticker/:symbol and passed through here
  // untouched — same pattern as Gate 0/Gate 5. Never recalculated by the LLM.
  const gate1Result = gate1Data || evaluateGate1(null);

  // ── GATE 4 — PHASE, PRE-DETERMINED (Aug 22, 2026) ────────────────
  // Plain math off metricsData.rangePosition (already computed and sent by
  // the client every call) -- no reason for the LLM to eyeball a number
  // it's just been handed and re-derive the same three thresholds itself.
  const gate4Result = evaluateGate4(metricsData);

  // ── PROPOSAL 9 — STAGED GATE DELIVERY (Oct 19, 2026, beta only) ──────
  // The five server gates above are already final, so they go to the card
  // now; Gate 3's bars follow when Alpaca answers; Gates 2 + the verdict
  // when the model does. Same single model call and same Alpaca calls as
  // before -- results are just sent as they're ready (NDJSON, one object
  // per line). A gate whose input never arrived is flagged so the card can
  // show it as not read.
  const streaming = windowMode && !!stream;
  const send = (obj) => { if (streaming && !res.writableEnded) res.write(JSON.stringify(obj) + "\n"); };
  const fail = (status, body) => {
    if (streaming) { send({ type: "error", status, ...body }); res.end(); }
    else res.status(status).json(body);
  };
  const gateMissing = {
    pre_gate: preGateResult.status === "UNKNOWN", g1_prewindow: !gate1Data,
    g4_phase: !(metricsData && metricsData.rangePosition != null), g5_korea: !proxyRule,
  };
  if (streaming) {
    res.status(200);
    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("X-Accel-Buffering", "no");
    if (res.flushHeaders) res.flushHeaders();
    send({ type: "gates", gateMissing, gates: {
      pre_gate: { status: preGateResult.status, note: preGateResult.note },
      sector: { status: gate0Status, note: gate0Note },
      g1_prewindow: { status: gate1Result.status, note: gate1Result.note },
      g4_phase: { status: gate4Result.status, note: gate4Result.note },
      g5_korea: { status: gate5Result.status, note: gate5Result.note },
    } });
  }
  // DAY-call options probe (logging only) runs alongside the window fetch.
  const optionsP = windowMode
    ? probeOptionsForDay(T, typeof metricsData?.price === "number" ? metricsData.price : null).catch(() => null)
    : null;
  const windowP = windowMode
    ? optionsP.then(p => fetchGate3Window(T, new Date(), gate3ScheduleFrom(p))).then(w => {
        const b = buildWindowBlock(w, { verdict: "FLAT", sizing: "NONE" }, {});
        send({ type: "gate3", window: { state: b.state, barsDone: b.barsDone, barsNeeded: b.barsNeeded, readyAt: b.readyAt, asOf: b.asOf, pending: b.pending, gate3: b.gate3 } });
        return w;
      }).catch(e => { console.error(`fetchGate3Window ${T}:`, e.message); return null; })
    : null;

  // ── BUILD NEWS CONTEXT ────────────────────────────────────────────
  let newsContext = "No news within the last 14 days. Gate 2 catalyst = NEUTRAL.";
  const relatedCtx = newsData && newsData.basis && newsData.ageHours <= MAX_NEWS_AGE_HOURS ? ah.relatedNewsContext(ticker, newsData) : null;
  if (relatedCtx) {
    newsContext = relatedCtx;
  } else if (newsData && !newsData.basis && newsData.ageHours <= MAX_NEWS_AGE_HOURS) {
    newsContext = `Recent news (${newsData.ageLabel}): "${newsData.headline}" — treat this as a potential catalyst for Gate 2 analysis. Classify as COMPANY-SPECIFIC POSITIVE, NEGATIVE, or NEUTRAL based on the headline content.`;
  }

  // ── BUILD OPENING BAR CONTEXT ──────────────────────────────────
  const isShark = req.userTier === "shark";
  let barContext = "No opening bar data — BLIND SEQUENCE mode. Use SESSION CONTEXT bar data if provided by user.";
  let barMode   = "BLIND_SEQUENCE";

  if (openingBarData) {
    const vStr = openingBarData.volRatio
      ? `${openingBarData.volRatio}x average volume (${openingBarData.volume?.toLocaleString()} vs avg ${openingBarData.avgVol?.toLocaleString()})`
      : `${openingBarData.volume?.toLocaleString()} shares`;

    if (isShark && openingBarData.swingLevels) {
      // Shark tier — full swing level mode
      barMode   = "SWING_LEVEL";
      const sl  = openingBarData.swingLevels;
      barContext = `Gate 3 MODE: SWING_LEVEL
14D_HIGH: ${sl.high14d} | 14D_LOW: ${sl.low14d}
2D_MEAN_HIGH: ${sl.meanHigh2d} | 2D_MEAN_LOW: ${sl.meanLow2d}
Completed bars today: ${openingBarData.barsToday || 1}
Bar 1 (opening): O=${openingBarData.open} H=${openingBarData.high} L=${openingBarData.low} C=${openingBarData.close} Vol=${vStr} Direction=${openingBarData.direction}
${openingBarData.allBars ? `All bars today: ${JSON.stringify(openingBarData.allBars)}` : ''}
Touch detected: ${openingBarData.touchLevel || 'none yet — scanning'}
Apply mean reversion 3-bar sequence logic.`;
    } else {
      // Non-Shark with Alpaca bar 1 only — blind sequence
      barMode   = "BLIND_SEQUENCE";
      barContext = `Gate 3 MODE: BLIND_SEQUENCE
Bar 1 (opening): O=${openingBarData.open} H=${openingBarData.high} L=${openingBarData.low} C=${openingBarData.close} Vol=${vStr} Direction=${openingBarData.direction}
No swing levels available. Apply 3-bar sequence logic with Mon/Fri overlay.
Check SESSION CONTEXT for additional bar data provided by user.`;
    }
  }
  // Beta: the server reads today's bars itself for the Day verdict, so the
  // model's verdict is the multi-day (Long) call. Kept in the user message
  // only -- SYSTEM_PROMPT stays byte-identical so its prompt cache still hits.
  if (windowMode) {
    barMode = "LONG_VIEW";
    barContext = "Intraday bars are read separately by the server for today's Day verdict. Your verdict is the multi-day (Long) call. For g3_openbar give only the day-of-week overlay and weekly carryover read; do not judge intraday bars.";
  }

  // ── BUILD WEEKLY CARRYOVER CONTEXT (Gate 3 Tue/Wed/Thu decay) ──────
  // Decay weight is computed server-side from today's real ET weekday
  // (carryoverDecayLabel), same reasoning as the "Today:" line below —
  // never trust the client for what day it is. The underlying Friday/
  // Monday closes (weeklyCarryoverData) are also server-sourced, just
  // relayed through the client from its earlier /ticker/:symbol response
  // (same pattern as gate1Data/proxyRule/openingBarData above).
  let carryoverContext = "N/A — Monday/Friday keep their own same-day overlay rule instead.";
  const decay = carryoverDecayLabel();
  if (decay && weeklyCarryoverData) {
    const wc = weeklyCarryoverData;
    carryoverContext = `Last Friday closed $${wc.fridayClose}, the following Monday (${wc.mondayDate}) closed $${wc.mondayClose} (${wc.reactionPct > 0 ? '+' : ''}${wc.reactionPct}%, ${wc.reaction}). ${decay.sessionsSinceMonday} session(s) removed from that Monday — carryover weight: ${decay.weight}.`;
  } else if (decay) {
    carryoverContext = `Weekly carryover data unavailable this run — treat as no additional signal (do not assume a direction).`;
  }

  // ── BUILD GATE 3 FRIDAY FULL-WEIGHT CONTEXT (Aug 22, 2026) ─────────
  // Only relevant/fetched on Friday itself (real ET weekday, same "never
  // trust the client for what day it is" reasoning as everything else
  // here) -- adds zero call volume the other 4 days of the week.
  let fridayWeightContext = "N/A — not Friday, this override doesn't apply.";
  let weekRange = null;
  if (etWeekday() === 5) {
    weekRange = await fetchWeekOwnRange(ticker.toUpperCase());
    fridayWeightContext = weekRange
      ? `This week (Monday $${weekRange.mondayClose} → ${weekRange.throughDate} $${weekRange.latestClose}, ${weekRange.pctMove > 0 ? '+' : ''}${weekRange.pctMove}%) has been ${weekRange.flat ? 'FLAT' : 'NOT flat'}.`
      : `Week-range data unavailable this run — treat as NOT flat (apply the standard Friday skepticism discount).`;
  }

  // ── BUILD METRICS CONTEXT ─────────────────────────────────────────
  let metricsContext = "No metrics data — estimate from training knowledge.";
  if (metricsData) {
    metricsContext = `
52-week range position: ${metricsData.rangePosition !== null ? metricsData.rangePosition+"%" : "unknown"}
Phase proxy: ${metricsData.phaseProxy || "unknown"}
Beta: ${metricsData.beta || "unknown"}
Current price: $${metricsData.price || "?"}
52W High: $${metricsData.week52hi || "?"}, 52W Low: $${metricsData.week52lo || "?"}
`;
  }

  // ── TICKER/PROXY SESSION % CHANGE ───────────────────────────────────
  // Shared by the Gate 5 Proxy Coherence Check (Proposal 2) below and the
  // Session Context buildup-pattern check (Proposal 4) further down --
  // computed once here rather than twice. Deliberately do NOT read
  // metricsData.pct / sectorContext.<sym>.pct -- every tier's client only
  // ever sends sectorContext[sym] as the formatted `.change` string (e.g.
  // "+1.23%"), never a raw `.pct` number, and metricsData never carries a
  // `.pct` field either, so both are always null/undefined in practice.
  // That's the BUG FIX (Aug 13, 2026) documented on ah.evaluateProxyStatus()
  // above -- this is the second half of it: the Coherence Check read the
  // same two always-null fields, so it never ran either, silently falling
  // through to the plain forceDown branch every time. Sourced instead from
  // openingBarData's own bar-1 open->close and a parse of sectorContext's
  // change strings via ah.parsePctString(), both of which are actually
  // populated.
  const tickerPct = (openingBarData && openingBarData.open)
    ? (openingBarData.close - openingBarData.open) / openingBarData.open * 100
    : null;
  const proxyPct = (() => {
    const syms = (rule.proxy?.symbols || []).map(s => s.toLowerCase());
    const vals = syms.map(s => ah.parsePctString(sectorContext?.[s])).filter(v => v !== null);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  })();
  // Proposal 3 (Aug 13, 2026; generalized to every static category Sep 13,
  // 2026): regimeData is computed server-side once in refreshMarketEntry()/
  // resolveProxyRegime() on a weekly cadence (proxy_regime_state table) and
  // relayed through here untouched, same pattern as gate1Data/
  // weeklyCarryoverData above — never recalculated by the LLM. null (no
  // regime signal, e.g. a dynamically-resolved ticker, or Supabase not
  // configured) is treated by both hasForceDownAuthority() below and the
  // confidence-ceiling clamp further down as "proceed normally." Declared
  // here (not just at its original Gate-5-authority call site) so the
  // confidence clamp — which runs after every branch that can set
  // confidence, including a "clean" verdict with no override at all — has
  // it in scope too.
  const regime = regimeData || null;

  // ── GATE 2 CORROBORATION (Aug 28, 2026 rework of Proposal 4) ────────
  // Runs unconditionally on every /analyze call now -- both remaining
  // sources (Gate 3's buildup pattern, a real scheduled earnings event)
  // are deterministic market data this request already needs/fetches
  // elsewhere, never dependent on user-typed text, so there's no "only
  // when typed" cost gate left to apply. See gates-extended.ts's own
  // comment for why the third source (news-content match against a
  // user-typed claim) was removed rather than kept dark.
  const hasEarningsEvent = await fetchEarningsCalendarFlag(ticker);
  const buildup = gx.buildupPatternCheck({
    volRatio: typeof openingBarData?.volRatio === "number" ? openingBarData.volRatio : null,
    tickerPct, proxyPct,
    hasFreshNews: !!(newsData && !newsData.basis && newsData.ageHours <= 24), // related/sector news is not this ticker's own
  });
  const contextCorroboration = gx.computeGate2Corroboration({ buildup, hasEarningsEvent });
  if (!shadowRun) await logCorroborationHits(ticker, contextCorroboration);

  const userMessage = `
Analyze ${ticker.toUpperCase()}.

PRE-GATE — USE EXACTLY THIS (do not recalculate, server-enforced thesis integrity check):
Status: ${preGateResult.status}
Note: ${preGateResult.note}

GATE 0 — USE EXACTLY THIS (do not recalculate):
Status: ${gate0Status}
Note: ${gate0Note}

GATE 1 — USE EXACTLY THIS (do not recalculate, server-enforced bidirectional trend):
Status: ${gate1Result.status}
Sizing: ${gate1Result.sizing}
Note: ${gate1Result.note}

GATE 4 — USE EXACTLY THIS (do not recalculate, server-enforced phase):
Status: ${gate4Result.status}
Note: ${gate4Result.note}

GATE 5 — USE EXACTLY THIS (do not recalculate):
Status: ${gate5Result.status}
Note: ${gate5Result.note}

Market data for Gates 2-3 context:
SPY ${sectorContext?.spy||"?"}, QQQ ${sectorContext?.qqq||"?"}, BTC ${sectorContext?.btc||"?"}
XBI ${sectorContext?.xbi||"?"}, IBB ${sectorContext?.ibb||"?"}, SOXX ${sectorContext?.soxx||"?"}
TSM ${sectorContext?.tsm||"?"}, MSFT ${sectorContext?.msft||"?"}
GLD ${sectorContext?.gld||"?"}, USO ${sectorContext?.uso||"?"}
BTC signal: ${sectorContext?.btcSignal||"neutral"}
Today: ${new Date().toLocaleDateString("en-US",{weekday:"long",month:"short",day:"numeric",year:"numeric",timeZone:"America/New_York"})}

Ticker metrics: ${metricsContext}
News context: ${newsContext}
Gate 3 bar mode: ${barMode}
Opening bar context: ${barContext}
Gate 3 weekly carryover: ${carryoverContext}
Gate 3 Friday full-weight check: ${fridayWeightContext}
Additional context: ${marketContext || "None"}
Gate 2 corroboration: ${contextCorroboration.note}

Run Gates 2 and 3 only. Pre-Gate, Gate 0, Gate 1, Gate 4, and Gate 5 are provided above — use them in your reasoning, but do not repeat them in your output.
Return only single-line minified JSON.
`;

  // LONG bracket shadow (BR-1, ah.longBracket): scored from gate data that
  // exists before the model runs. Logged only; never changes the call.
  let longBracketPre = null;
  try { longBracketPre = ah.longBracket(gate1Result.branch || null, preGateResult.status || null); } catch (e) { longBracketPre = null; }

  try {
    await ensureAnalyzeCacheWarm(apiKey);
    const response = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL_ANALYZE, max_tokens: 800,
        temperature: 0,
        // SYSTEM_PROMPT (~4k tokens) is byte-identical on every call -- all
        // per-ticker data lives in the user message -- so it's prompt-cached:
        // a repeat within ~5 min reads it at ~10% of the input price instead
        // of paying full price every time. Don't interpolate anything
        // per-request into SYSTEM_PROMPT or the cache silently stops hitting
        // (watch cache_read in the [CLAUDE USAGE] log line).
        system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: userMessage }],
      }),
    }, 25000);

    if (!response.ok) {
      // The raw Anthropic body stays in Render logs only -- it's
      // infrastructure detail (billing caps, key problems) users can't act
      // on, and it used to render verbatim on the card as "Anthropic error 400".
      const errText = await response.text();
      console.error(`/analyze ${ticker}: Anthropic ${response.status}: ${errText.slice(0, 500)}`);
      await refundIfCharged(`anthropic ${response.status}`);
      return fail(503, { error: ANALYSIS_UNAVAILABLE_MSG, code: "AI_UNAVAILABLE" });
    }

    const data  = await response.json();
    logClaudeUsage(`analyze ${ticker}`, data.usage);
    noteAnalyzeCacheUse(data.usage);
    const text  = data.content?.[0]?.text || "";
    const stripped = text.replace(/```json|```/g, "").trim();
    // Read only the first complete JSON object; the model sometimes adds a
    // note after it (Nov 25, 2026: ARCC/HOOD failed on that).
    const { json: clean, trailing } = ah.extractFirstJsonObject(stripped);
    if (trailing) console.warn(`/analyze ${ticker}: ignored ${trailing.length} char(s) after the AI's JSON: ${trailing.slice(0, 120)}`);

    try {
      const parsed = JSON.parse(clean);
      // The AI's own read, before any server market rule (shadow trials).
      const aiRaw = { verdict: parsed.verdict, sizing: parsed.sizing };

      // The model only writes Gates 2 and 3 (the two judgment gates); the
      // other five are server-computed and attached here. Rebuilt in the
      // canonical order so the response shape is identical to before.
      const modelGates = parsed.gates || {};
      parsed.gates = {
        pre_gate: null, sector: null, g1_prewindow: null,
        g2_catalyst: modelGates.g2_catalyst, g3_openbar: modelGates.g3_openbar,
        g4_phase: null, g5_korea: null,
      };

      // ── SERVER ENFORCEMENT: Pre-Gate ──────────────────────────────
      parsed.gates.pre_gate = { status: preGateResult.status, note: preGateResult.note };

      // ── SERVER ENFORCEMENT: Gate 0 ────────────────────────────────
      parsed.gates.sector = { status: gate0Status, note: gate0Note };

      // ── SERVER ENFORCEMENT: Gate 1 ────────────────────────────────
      parsed.gates.g1_prewindow = { status: gate1Result.status, note: gate1Result.note };

      // ── SERVER ENFORCEMENT: Gate 4 ────────────────────────────────
      parsed.gates.g4_phase = { status: gate4Result.status, note: gate4Result.note };

      // ── SERVER ENFORCEMENT: Gate 5 ────────────────────────────────
      parsed.gates.g5_korea = { status: gate5Result.status, note: gate5Result.note };

      // ── SERVER ENFORCEMENT: Gate 2 corroboration (Aug 28, 2026 rework) ──
      // Corroboration state is server-computed (not left to the model's own
      // judgment, same "PRE-DETERMINED, copy exactly" posture as the gates
      // above) and always attached to the response as its own field, so
      // verdict_log/the Scorecard breakdown can see both the corroborated
      // AND uncorroborated cases -- but the Gate 2 note itself is only
      // annotated on an actual positive hit, not on every single analysis
      // (this now runs unconditionally, and most tickers on most days won't
      // have both signals, so tagging every miss would just be noise).
      parsed.contextCorroboration = contextCorroboration;
      if (contextCorroboration.corroborated && parsed.gates?.g2_catalyst) {
        parsed.gates.g2_catalyst.note = (parsed.gates.g2_catalyst.note || "")
          + ` [Gate 2: GATE2-CORROBORATED, ${contextCorroboration.matchCount}/2]`;
      }

      // ── SERVER ENFORCEMENT: Pre-Gate ──────────────────────────────
      // No longer an unconditional override (Aug 22, 2026, direct
      // instruction) — a RED Pre-Gate sets DOWN as a CANDIDATE verdict,
      // same as any other RED gate, and is now subject to the CONGRUENCY
      // check below (2+ RED gates, counting Pre-Gate itself as one, or the
      // new Gates-2/3/4-all-YELLOW escape hatch) before it's allowed to
      // stand. Previously this had blanket forceDown authority equivalent
      // to Gate 0 RED — deliberately walked back: a single SEC filing
      // shouldn't be able to force DOWN entirely alone anymore.
      // Which override (if any) set the final verdict -- logged with the
      // gate inputs so accuracy can be broken down by it later.
      let overrideFired = null;
      let coherenceResult = null;
      if (preGateResult.hardTrigger) {
        overrideFired = "pre_gate_candidate";
        parsed.verdict = "DOWN";
        parsed.reason  = `Pre-Gate thesis-integrity concern — ${preGateResult.note}`;
      }

      // ── SERVER ENFORCEMENT: Gate 0 ────────────────────────────────
      if (gate0Status === "RED") {
        // Both SPY AND QQQ down >1% — genuine broad market failure
        overrideFired     = "gate0_red";
        parsed.verdict    = "DOWN";
        parsed.confidence = ah.priceConfirmedConfidence("DOWN", tickerPct, proxyPct);
        parsed.reason     = `Broad market failure — ${gate0Note}. No entries until market stabilizes.`;
      } else if (gate0Status === "YELLOW" && parsed.verdict === "UP") {
        // Sector rotation or mild headwind — was a flat MEDIUM cap; now
        // reflects whether the ticker's own price is actually cutting
        // through the headwind (confirmed) or the model's UP call isn't
        // backed by real price action yet (unconfirmed/contradicted).
        parsed.confidence = ah.priceConfirmedConfidence("UP", tickerPct, proxyPct);
      }

      // ── SERVER ENFORCEMENT: Gate 1 forceDown ──────────────────────
      // 60-day structural breakdown >25% has override authority equivalent
      // to Gate 0 RED. Forces DOWN regardless of any other gate, sizing NONE,
      // and skips the corroboration check below entirely — this is a hard
      // code-level override, not a prompt instruction, so it can't be missed.
      if (gate1Result.forceDown) {
        overrideFired     = "gate1_forcedown";
        parsed.verdict    = "DOWN";
        parsed.sizing      = "NONE";
        parsed.confidence = ah.priceConfirmedConfidence("DOWN", tickerPct, proxyPct);
        parsed.reason      = `Gate 1 structural breakdown override — ${gate1Result.note}`;
        parsed.wait_for    = "Structural reversal (higher high + reclaim of 50-day MA) required before re-evaluating.";
      }

      // ── FORCEDOWN AUTHORITY REGISTRY (Patch 4 / Proposal 1) ────────
      // tickerGating: which fixed-proxy exemption scopes this ticker falls
      // under. Today only the combined AI/Semiconductor PROXY_RULES entry
      // (TSM+KOSPI) exists, so 'ai-semi-gated' and 'korea-gated' are granted
      // together — KOSPI itself isn't in the /market tracked symbol set, so
      // in practice only the Taiwan (TSM) leg is checkable; Korea gating is
      // registered for when a live KOSPI feed is wired.
      // `regime` (Proposal 3) is declared once, above, near tickerPct/
      // proxyPct — see that comment for why.
      const tickerGating = (!rule.dynamicallyResolved && rule.category === "AI/Semiconductor")
        ? ["ai-semi-gated", "korea-gated"]
        : [];
      const gate5Auth = tickerGating.length
        ? gx.hasForceDownAuthority("TAIWAN_PROXY", tickerGating, regime)
        : (rule.forceDownAuthority
            ? { authorized: true, reason: "Dynamically-resolved primary proxy (Patch 2)." }
            : { authorized: false, reason: "Not corroboration-exempt — needs >=2 RED gates for DOWN." });

      // ── SERVER ENFORCEMENT: Gate 5 ───────────────────────────────
      const g2Status = parsed.gates?.g2_catalyst?.status || "GREEN";
      let gate5ForceDown = false;
      // Gate 0 RED / Gate 1 breakdown already forced DOWN "regardless of any
      // other gate" -- Gate 5 must not reset it (Nov 2, 2026, ah.gate5MayOverride).
      const gate5Applies = ah.gate5MayOverride(gate0Status, !!gate1Result.forceDown);
      if (gate5Applies && gate5Result.status === "RED" && gate5Auth.authorized) {
        // Korea/Taiwan-gated hard trigger, or a dynamically-resolved primary
        // proxy (Patch 2) — both can force DOWN alone, same override
        // authority as Gate 0 RED / Gate 1 forceDown. For the fixed
        // Korea/Taiwan case, run the Proxy Coherence Check (Proposal 2)
        // first — a decoupled/lagging ticker downgrades to an unconfirmed
        // label instead of forcing DOWN blind.
        // BUG FIX (Aug 13, 2026): this condition/call used to read
        // metricsData.pct and sectorContext.tsm.pct directly — both are
        // always null/undefined given the real client payload shape (see
        // the tickerPct/proxyPct comment above), so this branch never
        // actually ran; every RED-and-authorized case fell through to the
        // plain forceDown else below instead. Now uses tickerPct/proxyPct,
        // computed once above from data that's actually populated.
        if (tickerGating.length && tickerPct != null && proxyPct != null) {
          const coherence = gx.proxyCoherenceCheck(tickerPct, proxyPct);
          coherenceResult = coherence;
          overrideFired = coherence.forceDown ? "gate5_coherence_down" : "gate5_coherence_flat";
          // proxyCoherenceCheck() returns 'HOLD' for case 3 (possible
          // decoupling) — the project's terminology rule restricts the
          // verdict field to UP|DOWN|FLAT only, so map it here. The fuller
          // "possible proxy decoupling" explanation still reaches the user
          // via parsed.reason (coherence.note), just not as the verdict enum.
          parsed.verdict = coherence.verdict === "HOLD" ? "FLAT" : coherence.verdict;
          parsed.reason  = coherence.note;
          if (coherence.forceDown) {
            gate5ForceDown    = true;
            parsed.sizing     = "NONE";
            // Case 1: ticker actively moved WITH the proxy -- two
            // independent signals genuinely confirming each other, HIGH.
            // Case 2: ticker is flat/inside the coherence check's own flat
            // band -- the trigger still applies (hasn't been contradicted),
            // but the ticker hasn't actually confirmed it either, just
            // hasn't caught up yet -- MEDIUM, not HIGH.
            parsed.confidence = coherence.case === 1 ? "HIGH" : "MEDIUM";
          } else {
            parsed.confidence = "LOW";
          }
        } else {
          // No coherence check possible (not tickerGating-eligible, or
          // tickerPct/proxyPct genuinely missing) -- still run the generic
          // price-confirmation read rather than a flat MEDIUM, so a
          // dynamically-resolved primary proxy (Patch 2, not Taiwan/Korea-
          // gated, so it skips proxyCoherenceCheck above) still gets real
          // credit when its own tickerPct/proxyPct happen to be available
          // and actually agree.
          gate5ForceDown    = true;
          overrideFired     = "gate5_forcedown";
          parsed.verdict    = "DOWN";
          parsed.sizing      = "NONE";
          parsed.confidence = ah.priceConfirmedConfidence("DOWN", tickerPct, proxyPct);
          parsed.reason      = `Gate 5 forceDown — ${gate5Result.note}`;
          parsed.wait_for    = `${rule.proxy.name} must stabilize before re-evaluating.`;
        }
      } else if (gate5Applies && gate5Result.status === "RED") {
        // Not independently exempt — original congruency-only handling.
        // Gate 5 RED alone = FLAT (sector stress, not confirmed downtrend)
        // Gate 5 RED + Gate 2 RED = DOWN (double negative, congruent bearish)
        if (g2Status === "RED") {
          overrideFired     = "gate5_g2_down";
          parsed.verdict    = "DOWN";
          // Two independent gates (sector proxy + catalyst) already agree;
          // if the ticker's own price and its proxy's price also confirm
          // the same direction, that's every signal this app checks
          // aligning at once -- the actual HIGH bar, not just MEDIUM by
          // default because a rule fired.
          parsed.confidence = ah.priceConfirmedConfidence("DOWN", tickerPct, proxyPct);
          parsed.wait_for   = `${rule.proxy.name} and catalyst headwind both need to clear.`;
        } else if (parsed.verdict === "UP") {
          overrideFired     = "gate5_flat";
          parsed.verdict    = "FLAT";
          parsed.confidence = "LOW";
          parsed.wait_for   = `${rule.proxy.name} to stabilize. Catalyst positive but sector fighting it.`;
        }
      }

      // ── SERVER ENFORCEMENT: Gate 5 dynamic-proxy sizing/risk flags ──
      // fundamentals-speculative tier (Patch 2 Step 4) — elevated-cap
      // ceiling + auto-execute stop + quarter sizing, per spec, regardless
      // of verdict direction.
      if (rule.sizingOverride === "QUARTER" && parsed.sizing !== "NONE") {
        parsed.sizing = "QUARTER";
      }
      if (rule.elevatedCapCeiling || rule.autoExecuteStop) {
        parsed.riskFlags = {
          elevatedCapCeiling: !!rule.elevatedCapCeiling,
          autoExecuteStop:    !!rule.autoExecuteStop,
        };
      }

      // ── CONGRUENCY: a lone non-exempt RED gate should never be DOWN ──
      // (Exceptions: Gate 0 RED, Gate 1 forceDown, and Gate 5 forceDown
      // (Korea/Taiwan hard trigger or dynamically-resolved primary proxy)
      // are all corroboration-exempt per the Corroboration Rule — any one
      // of them can force DOWN on its own. Pre-Gate lost its own blanket
      // exemption Aug 22, 2026 — it's now a normal member of the
      // corroboration pool below, same as Gates 1/2/4/5.)
      const g1Status = parsed.gates?.g1_prewindow?.status || "GREEN";
      // Gate 3 with no bar data is "not read" -- it gets no vote in the
      // three-YELLOW check below (the model writes YELLOW for "no opening
      // bar data", which used to count as a real caution vote).
      const g3Read = windowMode ? true : !!openingBarData;
      const g3Status = g3Read ? (parsed.gates?.g3_openbar?.status || "GREEN") : null;
      const g4Status = parsed.gates?.g4_phase?.status || "GREEN";
      const downForceAuthorized = gate0Status === "RED" || gate1Result.forceDown || gate5ForceDown;
      if (parsed.verdict === "DOWN" && !downForceAuthorized) {
        // DOWN without an exempt gate requires corroboration. Pre-Gate
        // counts toward the RED tally here — direct instruction, Aug 22,
        // 2026 — same as it counts toward every other congruency check.
        const redCount = [preGateResult.status, g1Status, g2Status, g4Status, gate5Result.status]
          .filter(x => x === "RED").length;
        // Single-RED escape hatch (Aug 22, 2026): if Gates 2, 3, and 4 are
        // ALL independently showing caution (YELLOW), that's treated as
        // sufficient corroboration on its own, even with only one outright
        // RED gate (Pre-Gate included) — three gates agreeing something's
        // off doesn't need a second RED to be taken seriously.
        const threeYellowBreakdown = g2Status === "YELLOW" && g3Status === "YELLOW" && g4Status === "YELLOW";
        if (redCount < 2 && !threeYellowBreakdown) {
          // Single non-exempt RED gate, no 3-yellow corroboration either — not enough for DOWN
          overrideFired     = "congruency_flat";
          parsed.verdict    = "FLAT";
          parsed.confidence = "LOW";
          parsed.wait_for   = parsed.wait_for || "Additional confirmation needed before directional entry.";
        }
      }

      // ── SERVER ENFORCEMENT: proxy-fit confidence ceiling (Sep 13, 2026) ──
      // Real verdict_log data (Sep 13, 2026): ALAB's Gate 5 proxy (TSM) sits
      // at rolling_r 0.49 against its own 0.66 baseline — regimeValidation()
      // reads that as INTACT (unchanged from its own history), but INTACT
      // only means the relationship hasn't DEGRADED, never that it was ever
      // STRONG. Roughly half of ALAB's real move is proxy-unrelated by that
      // number, yet 0 of its 8 real UP verdicts graded TRUE, and none of
      // them ever tripped Pre-Gate/Gate 0/Gate 1/Gate 5 RED — every one was
      // a "clean" verdict riding the model's own self-assigned confidence,
      // untouched by any override branch above. That's exactly why this
      // clamp runs once, HERE, after every branch that can set confidence
      // (including a clean, no-override verdict) rather than being threaded
      // into priceConfirmedConfidence() itself — that function only ever
      // fires on specific override branches, so it structurally can't reach
      // ALAB's actual failure shape. Deliberately one-directional: never
      // upgrades or downgrades LOW/MEDIUM, only caps HIGH — a real
      // disagreement (LOW) is still meaningful even against a weak proxy,
      // and this shouldn't make LOW more common than it already is.
      parsed.confidence = ah.applyProxyFitCeiling(parsed.confidence, regime?.rolling);

      // ── SERVER ENFORCEMENT: same-direction historical-accuracy ceiling (Sep 14, 2026) ──
      // Direct follow-up to the proxy-fit ceiling above, from a live sweep
      // confirming everything documented in this file was actually wired:
      // that sweep's own honest gap was "the historical grading data feeds
      // a readout, never the verdict itself." This closes that gap for
      // confidence specifically (confirmed via AskUserQuestion: confidence-
      // cap only, never sizing or the verdict direction -- see
      // applyHistoricalAccuracyCeiling's own comment in analyze-helpers.ts
      // for the full reasoning and the "stopped clock" risk that ruled out
      // a stronger intervention). Only queried when it could actually
      // matter -- a clean HIGH on a real UP/DOWN call -- so the common
      // non-HIGH case costs zero extra Supabase load.
      const confidenceBeforeHistCeiling = parsed.confidence;
      if (parsed.confidence === "HIGH" && (parsed.verdict === "UP" || parsed.verdict === "DOWN")) {
        const directionalAccuracy = await computeDirectionalAccuracy(ticker.toUpperCase(), parsed.verdict);
        parsed.confidence = ah.applyHistoricalAccuracyCeiling(parsed.confidence, directionalAccuracy?.directionalPct);
      }

      // ── INVARIANT: LOW confidence always ships with a real wait_for ──
      // Confirmed (Aug 16, 2026) this wasn't actually guaranteed: the Proxy
      // Coherence Check's "possible decoupling" branch above sets confidence
      // to LOW without touching wait_for at all, and the model's own
      // self-assigned LOW (per the CONFIDENCE rubric, when no server
      // override fires) was never instructed to pair one either. A single
      // choke point here — after every branch that can set confidence has
      // already run — is more robust than patching each site individually,
      // and doesn't overwrite a real wait_for the model or an earlier branch
      // already provided.
      if (parsed.confidence === "LOW" && (!parsed.wait_for || parsed.wait_for === "null")) {
        parsed.wait_for = "Additional confirmation needed before directional entry.";
      }

      // ── PROPOSAL 6 — AGGRESSION DIAL: sizing ceiling + pre-earnings ──
      // Both applied last, after every other sizing rule has already run,
      // so nothing downstream can re-inflate past either one. The ceiling
      // never raises sizing (see applySizingCeiling); the earnings block
      // forces NONE outright, regardless of verdict direction -- this
      // isn't a directional call, it's "don't size into a print."
      parsed.sizing = applySizingCeiling(parsed.sizing, effectiveDialPosition);
      const sizingBeforeEarnings = parsed.sizing; // DAY ignores the earnings block (D-2, Mr. T)
      let earningsBlocked = false;
      if (upcomingEarnings) {
        earningsBlocked = true;
        overrideFired   = overrideFired || "earnings_block";
        parsed.sizing   = "NONE";
        parsed.wait_for = `Earnings imminent${typeof upcomingEarnings === "string" ? ` (${upcomingEarnings})` : ""} — no new entries until it's reported, unless you explicitly hold through it.`;
      }

      // ── LONG direction: the algorithm is the controller (A-1, Nov 23, 2026, Mr. T) ──
      // BR-1 (scored before the model ran) sets the LONG call. The model's own
      // call (after every server override above) is kept as modelLongVerdict:
      // the DAY call below still refines it, and the frozen B-2 shadow reads it.
      // LONG_DIRECTION=model reverts to the model's call with the V-1 veto
      // (LONG_BRACKET_VETO=off turns that off too).
      const modelLongVerdict = parsed.verdict;
      const modelLongSizing  = parsed.sizing;
      let longVeto = null;     // V-1 veto (only when LONG_DIRECTION=model)
      let longSource = null;   // A-1 controller record
      const algoInControl = process.env.LONG_DIRECTION !== "model";
      const ctl = algoInControl ? ah.longControl(parsed.verdict, parsed.sizing, longBracketPre, typeof gate1Result.change14 === "number" ? gate1Result.change14 : null) : null;
      if (ctl) {
        longSource = { model: modelLongVerdict, model_sizing: modelLongSizing, bracket: ctl.verdict, score: longBracketPre.score, agrees: ctl.agrees, version: ah.LONG_CONTROL_VERSION };
        if (!ctl.agrees) {
          longSource.prior_override = overrideFired || null; // the rule that set the AI's call, if any
          overrideFired     = overrideFired || "algo_direction";
          parsed.verdict    = ctl.verdict;
          parsed.sizing     = applySizingCeiling(ctl.sizing, effectiveDialPosition);
          if (earningsBlocked) parsed.sizing = "NONE";
          parsed.confidence = ctl.verdict === "FLAT" ? "LOW" : ah.applyProxyFitCeiling(ah.priceConfirmedConfidence(ctl.verdict, tickerPct, proxyPct), regime?.rolling);
          parsed.reason     = ctl.reason;
          if (!earningsBlocked) parsed.wait_for = ctl.waitFor;
        }
      } else if (!algoInControl && process.env.LONG_BRACKET_VETO !== "off" && longBracketPre && ah.bracketVetoesUp(parsed.verdict, longBracketPre.verdict)) {
        longVeto = { from: modelLongVerdict, sizing: modelLongSizing, bracket: longBracketPre.verdict, score: longBracketPre.score, version: ah.BRACKET_VETO_VERSION };
        overrideFired     = overrideFired || "bracket_veto";
        parsed.verdict    = "FLAT";
        parsed.sizing     = "NONE";
        parsed.confidence = "LOW";
        parsed.wait_for   = gate1Result.branch === "UPTREND"
          ? "Trend check: names already in an uptrend have tended to pull back over the next 2-3 weeks. Wait for a pullback before a multi-week UP."
          : "Trend check: a recent SEC filing flag outweighs the upside over the next 2-3 weeks. Wait for it to clear before a multi-week UP.";
      }
      if (parsed.confidence === "LOW" && (!parsed.wait_for || parsed.wait_for === "null")) {
        parsed.wait_for = "Additional confirmation needed before directional entry.";
      }

      let windowBarsLog = null;
      let pendingDayJob = null; // saved after logVerdict, so it can carry the row id
      let dayOptsLog = null;    // locked / fridaySkeptic, logged for exact shadow replays
      // analyzedAt: when the AI read was made; a free DAY re-read reuses it (Pro card shows it).
      const result = { ...parsed, marketOpen: isMarketOpen(), earningsBlocked, analyzedAt: new Date().toISOString() };
      if (windowMode) {
        // The verdict above is the Long call (still what verdict_log grades,
        // so the Scorecard doesn't change). The Day call is that Long refined
        // by the bars -- rules only, no second model call.
        const win = await windowP;
        windowBarsLog = win && win.bars ? win.bars : null;
        // DAY call D-2 (g3w.dayCall): its own call, separate from LONG, and never
        // held by a rule (Mr. T: "a day call should never be locked for the day").
        // The market rules still shape the AI's read it starts from. No earnings
        // lock. A price already moving against the DAY direction makes it FLAT.
        const marketRule = gate0Status === "RED" ? "gate0_red" : gate1Result.forceDown ? "gate1_forcedown" : gate5ForceDown ? "gate5_forcedown" : null;
        const locked = false;
        const fridaySkeptic = etWeekday() === 5 && !(weekRange && weekRange.flat);
        const v2Proxy = { symbols: (rule.proxy?.symbols || []).slice(0, 6), rolling: regime?.rolling ?? null };
        const v2Low = dayV2Low(tickerPct, proxyPct, v2Proxy.rolling);
        // schedule rides along so a DAY read that lands later uses the same bar size;
        // v2Proxy lets a free re-read recompute "price against" from fresh numbers.
        const long = { verdict: modelLongVerdict, sizing: earningsBlocked ? sizingBeforeEarnings : modelLongSizing, locked, v2Low, v2Proxy, dayVersion: g3w.DAY_CALL_VERSION, fridaySkeptic, schedule: win ? win.schedule : null };
        dayOptsLog = { locked, fridaySkeptic: !!fridaySkeptic, market_rule: marketRule, v2Low, version: g3w.DAY_CALL_VERSION, day_base_sizing: long.sizing };
        result.gateMissing = gateMissing;
        result.window = win ? buildWindowBlock(win, long, dayOptsFrom(long)) : null;
        const c = nowCandle();
        if (c.key && !shadowRun) {
          if (windowVerdictCache.size > 2000) windowVerdictCache.clear();
          windowVerdictCache.set(wkey, { result, long, lastDay: result.window && result.window.day ? result.window.day.verdict : null, dateET: c.date, candleKey: win && win.candleKey ? win.candleKey : c.key, barMinutes: win && win.schedule ? win.schedule.barMinutes : 15, postCutoff: c.minutes >= g3w.WINDOW_CUTOFF_MIN, catalyst: await catalystKey(T), gate0: gate0Status });
        }
        if (win && result.window.pending && !shadowRun) pendingDayJob = { dateET: win.dateET, long, readyAt: win.readyAt };
      } else {
        setCache(cacheKey, result);
      }
      // Logging only: what the options data says for this DAY-eligible call.
      // Capped so a slow options call can't hold the response.
      const optionsProbe = optionsP
        ? await Promise.race([optionsP, new Promise(r => setTimeout(() => r({ ok: false, error: "timeout" }), 3000))])
        : null;
      const logInputs = ah.gateInputsForLog({
            gate1: gate1Result, type: parsed.type, corroborationCount: contextCorroboration.matchCount,
            rule, metrics: metricsData, windowMode, g3Read: windowMode ? !!(windowBarsLog && windowBarsLog.length >= 3) : g3Read,
            windowBars: windowBarsLog, openingBar: openingBarData,
            // Gate 4 record-only (Oct 28): 50-day average from the server's own
            // cached closes -- no client relay, so no frontend change.
            dailyCloses: (symbolMarketCache.get(T) && symbolMarketCache.get(T).data) ? symbolMarketCache.get(T).data.dailyCloses : null,
            tickerPct, proxyPct, regime, coherence: coherenceResult,
            redCount: [preGateResult.status, g1Status, g2Status, g4Status, gate5Result.status].filter(x => x === "RED").length,
            override: overrideFired,
          });
      if (optionsProbe) logInputs.options = optionsProbe;
      if (longVeto) logInputs.long_veto = longVeto;
      if (longSource) logInputs.long_source = longSource;
      // Which rule set the SHIPPED LONG call: override names the first rule that
      // fired on the AI's call; final_override is the last word (Nov 24, 2026).
      logInputs.final_override = longSource && !longSource.agrees ? "algo_direction" : (logInputs.override || null);
      // Confidence v2, shadow only (ah.confidenceV2): logged beside the live
      // label so the two can be graded side by side. The historical-accuracy
      // ceiling only needs its query when v2 would otherwise be HIGH.
      try {
        let v2 = ah.confidenceV2(parsed.verdict, tickerPct, proxyPct, regime?.rolling, null);
        if (v2 === "HIGH" && (parsed.verdict === "UP" || parsed.verdict === "DOWN")) {
          const acc = await computeDirectionalAccuracy(ticker.toUpperCase(), parsed.verdict);
          v2 = ah.confidenceV2(parsed.verdict, tickerPct, proxyPct, regime?.rolling, acc?.directionalPct);
        }
        logInputs.confidence_v2 = v2;
      } catch (e) { logInputs.confidence_v2 = null; }
      // Shadow (Nov 2, 2026): the same historical ceiling read from the LONG
      // grade instead of the dial horizon. Logged only; the live ceiling is
      // unchanged until Mr. T approves switching it.
      try {
        if (confidenceBeforeHistCeiling === "HIGH" && (parsed.verdict === "UP" || parsed.verdict === "DOWN")) {
          const accL = await computeDirectionalAccuracy(ticker.toUpperCase(), parsed.verdict, "grade_long");
          logInputs.conf_ceiling_long = { pct: accL ? accL.directionalPct : null, n: accL ? accL.gradedCount : 0,
            would: ah.applyHistoricalAccuracyCeiling("HIGH", accL ? accL.directionalPct : undefined) };
        }
      } catch (e) { /* shadow only */ }
      // Rule B-2 shadow (frozen Nov 2, 2026; ah.ruleB2): what the LONG call
      // would be under the trend filter, from inputs known right now.
      let longB2 = null;
      try {
        const cachedCloses = symbolMarketCache.get(T) && symbolMarketCache.get(T).data ? symbolMarketCache.get(T).data.dailyCloses : null;
        const rangePos = ah.rangePosition(completedDailyCloses(T, cachedCloses), metricsData?.price);
        const trend = gate1Result.branch === "UPTREND" || gate1Result.branch === "DOWNTREND" ? gate1Result.branch : null;
        longB2 = { ...ah.ruleB2(modelLongVerdict, trend, rangePos), rangePos, trend };
      } catch (e) { longB2 = null; }
      if (longBracketPre) {
        try {
          logInputs.long_bracket = { ...longBracketPre, version: ah.BRACKET_VERSION,
            ...ah.bracketLanesForLog(metricsData?.rangePosition, parsed.gates?.g2_catalyst?.status || null),
            confirms_up: modelLongVerdict === "UP" && longBracketPre.verdict === "UP" };
        } catch (e) { /* shadow only */ }
      }
      if (shadowRun) {
        // Shadow trial S-2: one extra AI call, same facts, no framework rules
        // and no gate colors (ah.BLIND_SYSTEM_PROMPT). Fails safe to null.
        const aiBlind = await runBlindRead(apiKey, {
          ticker: ticker.toUpperCase(),
          today: new Date().toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" }),
          market: { spy: sectorContext?.spy, qqq: sectorContext?.qqq, iwm: sectorContext?.iwm, soxx: sectorContext?.soxx, xbi: sectorContext?.xbi,
            ibb: sectorContext?.ibb, tsm: sectorContext?.tsm, msft: sectorContext?.msft, gld: sectorContext?.gld, uso: sectorContext?.uso, btc: sectorContext?.btc },
          price: typeof metricsData?.price === "number" ? metricsData.price : null,
          rangePosition: typeof metricsData?.rangePosition === "number" ? metricsData.rangePosition : null,
          week52hi: typeof metricsData?.week52hi === "number" ? metricsData.week52hi : null,
          week52lo: typeof metricsData?.week52lo === "number" ? metricsData.week52lo : null,
          beta: metricsData?.beta ?? null,
          change14: typeof gate1Result.change14 === "number" ? gate1Result.change14 : null,
          change60: typeof gate1Result.change60 === "number" ? gate1Result.change60 : null,
          news: newsData && newsData.headline && newsData.ageHours <= MAX_NEWS_AGE_HOURS
            ? { headline: newsData.headline, ageLabel: newsData.ageLabel || null,
                via: newsData.basis === "related" ? (newsData.via || null) : null,
                sector: newsData.basis === "sector" ? (newsData.sector || "market") : null }
            : null,
          filingCategories: Array.isArray(preGateResult.categories) ? preGateResult.categories : null,
          filingsChecked: preGateResult.status !== "UNKNOWN",
          carryover: carryoverDecayLabel() && weeklyCarryoverData ? { mondayDate: weeklyCarryoverData.mondayDate, reactionPct: weeklyCarryoverData.reactionPct } : null,
        });
        // Shadow DAY trials: hand the runner the snapshot; write nothing.
        return res.json({ ...result, shadow: {
          aiRaw, aiBlind, aiAfterRules: { verdict: modelLongVerdict, sizing: earningsBlocked ? sizingBeforeEarnings : modelLongSizing },
          override: overrideFired, inputs: logInputs, dayOpts: dayOptsLog,
        } });
      }
      const verdictLogId = await logVerdict({
        ticker, verdict: parsed.verdict, sizeAction: parsed.sizing,
        issuedPrice: typeof metricsData?.price === "number" ? metricsData.price : null,
        preGateState: preGateResult.status, gate1Branch: gate1Result.branch,
        gate0Read: gate0Reported,
        gate2CorroborationState: `${contextCorroboration.corroborated ? "GATE2-CORROBORATED" : "UNCORROBORATED"} (${contextCorroboration.matchCount}/2)`,
        dialPosition: effectiveDialPosition, // Free (no dial) logs as NEUTRAL = CRF Default, the same rules it runs under
        confidence: parsed.confidence,
        // Beta: G3 on the card is the bar read, not the model's week read --
        // keep both so the stored G3 says how many bars it actually saw.
        gates: Object.assign(ah.gatesForLog(parsed.gates, { g3Read }), result.window ? {
          g3_bars: result.window.gate3 ? result.window.gate3.status : null,
          g3_session: result.window.session || null,
          g3_bars_note: result.window.gate3 ? result.window.gate3.note : null,
          g3_bars_done: result.window.barsDone,
          g3_window: result.window.state,
          g3_bar_minutes: result.window.barMinutes,
          // Exact inputs the shadow tuner needs to replay this DAY call.
          g3_day_opts: dayOptsLog,
          g3_lens: result.window.lens,
        } : {}, {
          // Oct 19, 2026: the numbers behind each color (ah.gateInputsForLog).
          inputs: logInputs,
        }),
        userEmail: req.userEmail, tier: req.userTier, deviceId: anonDeviceId, longB2, longBracket: longBracketPre,
        day: result.window && result.window.day ? { ...result.window.day, asOf: result.window.asOf, entryPrice: result.window.dayEntryPrice } : null,
      });
      // The free DAY re-read (D-2) logs its changes against this row.
      if (wkey && windowVerdictCache.has(wkey)) {
        const ce = windowVerdictCache.get(wkey);
        ce.verdictLogId = verdictLogId; ce.dayOptsLog = dayOptsLog;
      }
      // Saved after the log row exists so a DAY read that lands later can be
      // written onto that same row (recordDayCall).
      if (pendingDayJob) {
        await saveDayJob({ wkey, dateET: pendingDayJob.dateET, userKey: req.userKey, userId: req.userId, ticker: T,
          long: pendingDayJob.long, readyAt: pendingDayJob.readyAt, status: "PENDING", verdictLogId });
      }
      if (streaming) { send({ type: "final", result }); res.end(); }
      else res.json(result);
    } catch (parseErr) {
      console.error(`/analyze ${ticker}: failed to parse/enforce AI response: ${parseErr && parseErr.message} | raw: ${text.slice(0, 300)}`);
      await refundIfCharged("unparseable response");
      fail(500, { error: ANALYSIS_UNAVAILABLE_MSG, code: "AI_BAD_RESPONSE" });
    }
  } catch(err) {
    console.error(`/analyze ${ticker}: ${err && err.message}`);
    await refundIfCharged("request failed");
    fail(503, { error: ANALYSIS_UNAVAILABLE_MSG, code: "AI_UNAVAILABLE" });
  }
});


// ─── AUTH ENDPOINTS ───────────────────────────────────────────────

// Login with email + password
app.post("/auth/login", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Auth not configured" });
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: "Email and password required" });
  try {
    const { data, error } = await authClient().auth.signInWithPassword({ email, password });
    if (error) return res.status(401).json({ error: error.message });
    const sub = await getSubscriber(data.user.email);
    const subStatus = sub ? (sub.status || "").trim().toLowerCase() : "none";
    const tier = credits.withOwnerFloor(data.user.email, (sub && subStatus === "active") ? sub.tier : "free");

    // Determine correct app URL for this tier
    const TIER_URLS = {
      free:    "https://tradetribunal.app/",
      starter: "https://tradetribunal.app/starter/",
      pro:     "https://tradetribunal.app/pro/",
      shark:   "https://tradetribunal.app/shark/",
    };
    const redirectUrl = TIER_URLS[tier] || TIER_URLS.free;

    console.log(`Login: ${data.user.email} → tier ${tier} → ${redirectUrl}`);

    res.json({
      token:       data.session.access_token,
      email:       data.user.email,
      tier,
      redirectUrl,
      expiresAt:   data.session.expires_at,
      // Lets the client silently renew the ~1h access token instead of
      // forcing a re-login every hour (shared/session.ts, 24h sign-in).
      refreshToken: data.session.refresh_token,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Trade a refresh token for a fresh access token. Uses the throwaway
// authClient(), never the shared admin client (see the Aug 4, 2026
// session-contamination fix above).
// Lost-reply grace (Oct 29, 2026): see ah.followRefreshChain(). Every
// exchange Tra makes is remembered (sha256 of the old token -> the new
// session) for REFRESH_GRACE_MS. A token Tra already exchanged gets the
// newest session in its chain (refreshed again if that one is about to
// expire) instead of a "refresh_token_already_used" sign-out. Memory only:
// a deploy forgets the chain. Same-token requests share one Supabase call.
const REFRESH_GRACE_MS = 24 * 60 * 60 * 1000;
const REFRESH_REUSE_MIN_LEFT_SEC = 5 * 60;
const refreshExchanges = new Map(); // tokenHash -> { nextKey, nextToken, session, at }
const refreshInFlight = new Map();  // tokenHash -> Promise<session>
function refreshTokenKey(t) { return require("crypto").createHash("sha256").update(String(t)).digest("hex"); }
async function exchangeRefreshToken(token) {
  const key = refreshTokenKey(token);
  if (refreshInFlight.has(key)) return refreshInFlight.get(key);
  const p = (async () => {
    const { data, error } = await authClient().auth.refreshSession({ refresh_token: token });
    if (error || !data?.session) { const e = new Error((error && error.message) || "Refresh failed"); e.status = 401; throw e; }
    const session = { token: data.session.access_token, refreshToken: data.session.refresh_token, expiresAt: data.session.expires_at };
    const now = Date.now();
    refreshExchanges.set(key, { nextKey: refreshTokenKey(session.refreshToken), nextToken: session.refreshToken, session, at: now });
    for (const [k, v] of refreshExchanges) if (now - v.at > REFRESH_GRACE_MS) refreshExchanges.delete(k);
    return session;
  })();
  refreshInFlight.set(key, p);
  try { return await p; } finally { refreshInFlight.delete(key); }
}
app.post("/auth/refresh", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Auth not configured" });
  const { refreshToken } = req.body || {};
  if (!refreshToken) return res.status(400).json({ error: "refreshToken required" });
  try {
    const chain = ah.followRefreshChain(refreshExchanges, refreshTokenKey(refreshToken), Date.now(), REFRESH_GRACE_MS);
    let session;
    if (chain) {
      const s = chain.entry.session;
      session = s.expiresAt && s.expiresAt - Date.now() / 1000 > REFRESH_REUSE_MIN_LEFT_SEC
        ? s
        : await exchangeRefreshToken(chain.entry.nextToken);
      console.log("/auth/refresh: already-exchanged token resolved from Tra's chain (lost reply recovered)");
    } else {
      session = await exchangeRefreshToken(refreshToken);
    }
    res.json(session);
  } catch(e) {
    if (e.status === 401) return res.status(401).json({ error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// Signup
app.post("/auth/signup", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Auth not configured" });
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: "Email and password required" });
  try {
    const { data, error } = await authClient().auth.signUp({
      email,
      password,
      options: { emailRedirectTo: "https://tradetribunal.app/" },
    });
    if (error) return res.status(400).json({ error: error.message });
    // Create free subscriber record
    await upsertSubscriber(email, "free", null, null);
    res.json({ message: "Account created. Check your email to confirm.", email });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Get current session info
app.get("/auth/me", async (req, res) => {
  res.json({
    email:  req.userEmail || null,
    tier:   req.userTier,
    config: req.tierConfig,
  });
});


// Reset password — sends magic link via Supabase
app.post("/auth/reset", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Auth not configured" });
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: "Email required" });
  try {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: "https://tradetribunal.app/reset",
    });
    if (error) return res.status(400).json({ error: error.message });
    res.json({ message: "Reset link sent" });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Consume a password-recovery link (from /reset/) and set a new password.
// Handles both Supabase recovery-link shapes: the classic implicit-grant
// hash (#access_token=...&type=recovery) and the newer OTP-style query
// param (?token_hash=...&type=recovery) — reset/index.html forwards
// whichever one it parsed out of the URL. This existed in the trade-verdict
// mirror (PR #16, Aug 1) but was never ported here — the actual deploy
// target — so every real reset attempt 401'd with "No API key or session
// token provided" (this path wasn't in the auth-middleware's exemption
// list above either, on top of the route itself not existing).
//
// getUser(accessToken) and verifyOtp() both go through authClient(), not
// the shared admin `supabase` client — verifyOtp establishes a session
// exactly like signInWithPassword/signUp do, so running it on the admin
// client would reintroduce the same session-contamination bug fixed
// elsewhere in this file (see authClient()'s comment above). Only the
// actual privileged write (admin.updateUserById) needs service_role.
app.post("/auth/reset-confirm", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Auth not configured" });
  const { accessToken, tokenHash, password } = req.body;
  if (!password || password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });
  if (!accessToken && !tokenHash) return res.status(400).json({ error: "Missing or expired reset link" });
  try {
    let userId = null;
    if (accessToken) {
      const { data, error } = await authClient().auth.getUser(accessToken);
      if (error || !data?.user) return res.status(401).json({ error: "This reset link is invalid or has expired" });
      userId = data.user.id;
    } else {
      const { data, error } = await authClient().auth.verifyOtp({ token_hash: tokenHash, type: "recovery" });
      if (error || !data?.user) return res.status(401).json({ error: "This reset link is invalid or has expired" });
      userId = data.user.id;
    }
    const { error: updateErr } = await supabase.auth.admin.updateUserById(userId, { password });
    if (updateErr) return res.status(400).json({ error: updateErr.message });
    res.json({ message: "Password updated" });
  } catch(e) { res.status(500).json({ error: e.message }); }
});



// ─── STRIPE WEBHOOK ───────────────────────────────────────────────
// Receives events from Stripe when subscriptions change
// Set this URL in Stripe Dashboard → Webhooks:
// https://tra-zacg.onrender.com/stripe/webhook

app.post("/stripe/webhook", async (req, res) => {
  const sig         = req.headers["stripe-signature"];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  // Map Stripe price IDs to tier keys
  // Set these in Render environment variables
  const PRICE_TO_TIER = {
    [process.env.STRIPE_STARTER_PRICE_ID]: { tier: "starter", key: process.env.STARTER_KEY },
    [process.env.STRIPE_PRO_PRICE_ID]:     { tier: "pro",     key: process.env.PRO_KEY     },
    [process.env.STRIPE_SHARK_PRICE_ID]:   { tier: "shark",   key: process.env.SHARK_KEY   },
  };

  let event;
  try {
    // Verify webhook signature if secret is set
    if (webhookSecret) {
      const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else {
      event = JSON.parse(req.body);
    }
  } catch(err) {
    console.error("Stripe webhook error:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const data = event.data.object;
  console.log(`[STRIPE WEBHOOK] Event: ${event.type}`);

  // Try multiple ways to find email
  let email = data.customer_email
           || data.customer_details?.email
           || data.metadata?.email
           || data.receipt_email
           || null;

  // If no email but we have a customer ID, fetch the customer to get email
  if (!email && data.customer && process.env.STRIPE_SECRET_KEY) {
    try {
      const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
      const customer = await stripe.customers.retrieve(data.customer);
      email = customer.email;
      console.log(`[STRIPE WEBHOOK] Fetched email from customer: ${email}`);
    } catch(e) {
      console.error(`[STRIPE WEBHOOK] Failed to fetch customer:`, e.message);
    }
  }

  // Try multiple ways to find price ID — including deep in invoice lines
  const priceId = data.items?.data?.[0]?.price?.id
               || data.price?.id
               || data.lines?.data?.[0]?.price?.id
               || data.lines?.data?.[0]?.pricing?.price_details?.price
               || data.plan?.id
               || data.metadata?.price_id
               || null;

  const tierInfo = PRICE_TO_TIER[priceId];
  // Tier to store for this account: the billed one, or Pro for an owner
  // account (OWNER_PRO_EMAILS), so a renewal can't knock it back down.
  const grantTier = (billed) => credits.withOwnerFloor(email, billed);

  console.log(`[STRIPE WEBHOOK] Email: ${email || "NOT FOUND"}, Price: ${priceId || "NOT FOUND"}, Tier: ${tierInfo?.tier || "NOT MATCHED"}`);

  switch(event.type) {
    // Also handle checkout.session.completed — this fires immediately after payment
    case "checkout.session.completed":
      if (email && data.mode === "subscription") {
        // Look up the subscription to get the price ID
        try {
          const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
          const sub = await stripe.subscriptions.retrieve(data.subscription);
          const subPriceId = sub.items.data[0].price.id;
          const subTierInfo = PRICE_TO_TIER[subPriceId];
          if (subTierInfo) {
            await credits.upgradeTier(`sub:${email}`, grantTier(subTierInfo.tier));
            await upsertSubscriber(email, grantTier(subTierInfo.tier), data.customer, data.subscription);
            console.log(`[STRIPE WEBHOOK] Checkout: ${email} upgraded to ${grantTier(subTierInfo.tier)}`);
          } else {
            console.log(`[STRIPE WEBHOOK] Checkout: no tier match for price ${subPriceId}`);
          }
        } catch(err) {
          console.error(`[STRIPE WEBHOOK] Checkout retrieve failed:`, err.message);
        }
      }
      break;
    case "customer.subscription.created":
    case "customer.subscription.updated":
      if (tierInfo && email) {
        // Use email-based key so credits align with Supabase auth
        await credits.upgradeTier(`sub:${email}`, grantTier(tierInfo.tier));
        await upsertSubscriber(email, grantTier(tierInfo.tier), data.customer, data.id);
        console.log(`[STRIPE WEBHOOK] Subscription: ${email} upgraded to ${grantTier(tierInfo.tier)}`);
      } else {
        console.log(`[STRIPE WEBHOOK] Subscription: missing email or tier match — email=${email}, tier=${tierInfo?.tier}`);
      }
      break;

    case "customer.subscription.deleted":
      // Downgrade to free on cancellation — credits remain. Key must
      // match the sub:<email> convention used everywhere else (auth
      // middleware, upgradeTier, purchases) — this used to build a
      // different, never-read key here, so the cancellation never
      // actually reached the record real requests use.
      if (email && tierInfo) {
        await credits.setTier(`sub:${email}`, grantTier("free"));
        await upsertSubscriber(email, grantTier("free"), null, null);
        console.log(`Stripe: ${email} cancelled — now ${grantTier("free")}, credits preserved`);
      }
      break;

    case "invoice.payment_succeeded":
      // Initial payment or monthly renewal — ensure subscriber row is correct
      if (email && tierInfo) {
        await credits.upgradeTier(`sub:${email}`, grantTier(tierInfo.tier));
        await upsertSubscriber(email, grantTier(tierInfo.tier), data.customer, data.subscription);
        console.log(`[STRIPE WEBHOOK] Payment: ${email} confirmed on ${grantTier(tierInfo.tier)}`);
      } else {
        console.log(`[STRIPE WEBHOOK] Payment: email=${email}, tier=${tierInfo?.tier} — skipped`);
      }
      break;

    case "invoice.payment_failed":
      console.error(`Stripe: payment failed for ${email}`);
      break;
  }

  res.json({ received: true });
});

// ─── CREDIT PURCHASE (one-time, $0.99 for 10 credits) ─────────────
app.post("/stripe/credits", async (req, res) => {
  // This endpoint receives Stripe payment_intent.succeeded events
  // for one-time credit purchases
  let event;
  try {
    event = JSON.parse(req.body);
  } catch(err) {
    return res.status(400).send("Invalid payload");
  }

  if (event.type === "payment_intent.succeeded") {
    const email    = event.data.object.metadata?.email;
    const quantity = parseInt(event.data.object.metadata?.credits || "10");
    if (email) {
      // /stripe/credits is exempted from the auth middleware (it's a
      // server-to-server Stripe webhook, not a logged-in app request), so
      // req.userKey is never set here — it must be undefined. Key off the
      // buyer's email instead, same convention as the subscriber webhook.
      credits.addPurchasedCredits(`sub:${email}`, quantity);
      console.log(`Credits: added ${quantity} purchased credits for ${email}`);
    } else {
      console.error("Credits: payment_intent.succeeded with no email in metadata — cannot attribute purchase");
    }
  }
  res.json({ received: true });
});

// Refreshes marketCache (the fixed SPY/QQQ/BTC/etc. tracked-symbol list
// backing Gate 0 and the /market overview) via fetchQuote. Factored out so
// both the boot-time warm and the market-open warm pass below use the same
// logic instead of two copies drifting apart. Gate 0 itself comes from
// ah.computeGate0, the same rules /market uses (Oct 19, 2026 -- this used to
// carry its own copy that called one index down >1% RED and forced DOWN).
async function warmTrackedMarketCache() {
  const tickers = [
    { symbol: "SPY",             key: "spy"  },
    { symbol: "QQQ",             key: "qqq"  },
    { symbol: "BINANCE:BTCUSDT", key: "btc"  },
    { symbol: "IWM",             key: "iwm"  },
    { symbol: "SOXX",            key: "soxx" },
    { symbol: "XBI",             key: "xbi"  },
    { symbol: "GLD",             key: "gld"  },
    { symbol: "USO",             key: "uso"  },
    { symbol: "IBB",             key: "ibb"  },
    { symbol: "NVDA",            key: "nvda" },
    { symbol: "TSM",             key: "tsm"  },
    { symbol: "MSFT",            key: "msft" },
  ];
  const results = await Promise.allSettled(tickers.map(t => fetchQuote(t.symbol)));
  const data = {};
  results.forEach((r, i) => {
    data[tickers[i].key] = r.status === "fulfilled" && r.value
      ? r.value : { price:"?", change:"?", direction:"flat", pct:0 };
  });
  const { gateStatus, gateNote, btcSignal, tsmWarning } = ah.computeGate0(data);
  const marketOpen = isMarketOpen();
  const { pulse, pending } = await pulseForSnapshot(data);
  const result = { ...data, gateStatus, gateNote, btcSignal, tsmWarning, marketOpen, session: marketSessionAt(new Date()), pricesAsOf: pricesAsOfFrom(data), pricesSource: pricesSourceFrom(data), pulse: pulse || marketCache?.pulse || null, timestamp: new Date().toISOString(), cached: false };
  marketCache = result;
  cacheTime = Date.now();
  console.log(`Market cache warmed. Gate: ${gateStatus}. Market open: ${marketOpen}`);
  if (pending) pending.then(p => { if (p && marketCache === result) marketCache.pulse = p; }).catch(() => {});
}

// ─── MARKET-OPEN CACHE WARM ─────────────────────────────────────────
// The 9:30am ET open is exactly when symbolMarketCache entries most need
// to be fresh, and exactly when they're least likely to be: isMarketDataWindow()
// has been closed all morning (see its comment), so nothing has auto-
// refreshed since the prior close. Without this, whichever ticker a user
// happens to load first after 9:30 pays for its own refresh individually,
// and everyone else keeps seeing a stale price until their own next
// request happens to land. This proactively refreshes the fixed tracked
// list AND every symbol currently sitting in symbolMarketCache (i.e.
// anything any tier's watchlist has touched recently) the moment the bell
// rings, so real traffic ramping up right after open finds already-fresh
// data instead of triggering the refresh itself. Fires once per trading
// day, in a 5-minute window starting at 9:30 (not a single instant) so a
// missed tick from event-loop load doesn't just skip the day entirely.
let lastOpenWarmDate = null;
async function savedWatchlistSymbols() {
  if (!supabase) return [];
  try {
    const { data, error } = await supabase.from("watchlists").select("tickers");
    if (error) { console.error("savedWatchlistSymbols:", error.message); return []; }
    const out = new Set();
    for (const row of data || []) for (const t of (Array.isArray(row.tickers) ? row.tickers : [])) {
      const sym = String(t).trim().toUpperCase();
      if (/^[A-Z]{1,6}(-[A-Z]{2,4})?$/.test(sym)) out.add(sym);
    }
    return [...out];
  } catch (e) {
    console.error("savedWatchlistSymbols:", e.message);
    return [];
  }
}
setInterval(async () => {
  const et  = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  const day = et.getDay(); // 0=Sun, 6=Sat
  if (day === 0 || day === 6) return; // no 9:30 open on Sat/Sun
  const mins = et.getHours() * 60 + et.getMinutes();
  const dateKey = et.toISOString().slice(0, 10);
  if (mins < 570 || mins >= 575 || lastOpenWarmDate === dateKey) return;
  lastOpenWarmDate = dateKey;
  console.log("Market open — warming cache for all tracked symbols...");
  try {
    await warmTrackedMarketCache();
    // Every symbol on a saved account watchlist, not only what's already in
    // memory -- a restart empties symbolMarketCache, and Oct 27's warm
    // covered 3 symbols instead of ~40 (Oct 28, 2026). Free-tier
    // watchlists live in the browser only, so they can't be included.
    const watchlistSymbols = Array.from(new Set([...symbolMarketCache.keys(), ...(await savedWatchlistSymbols())]));
    await Promise.allSettled(watchlistSymbols.map(s => {
      const hardTrigger = preGateCache.get(s)?.data?.hardTrigger || false;
      return refreshMarketEntry(s, hardTrigger).catch(e => console.error(`Market open warm ${s}:`, e.message));
    }));
    console.log(`Market open cache warm complete: ${watchlistSymbols.length} watchlist symbol(s) refreshed.`);
  } catch(e) {
    console.error("Market open cache warm failed:", e.message);
  }
  // Anonymous re-engagement push, riding the bell instead of a separate
  // schedule -- see push-notifications.js. Real content (this morning's
  // actual Gate read), not a bare "come back" ping, and it fires from the
  // exact cache warmTrackedMarketCache() above just populated, so it's
  // never stale relative to what a user would see opening the app right
  // now. Best-effort: a push failure here must never affect the cache
  // warm it rides alongside.
  try {
    const gs = marketCache?.gateStatus || "?";
    const gn = ah.pulsePushBody(marketCache);
    const { sent, removed } = await pushNotifications.sendPushToAllSubscribers(supabase, {
      title: `Gate ${gs} — market's open`,
      body: gn,
      url: "/",
    });
    if (sent || removed) console.log(`Market-open push: sent ${sent}, removed ${removed} dead subscription(s).`);
  } catch (e) {
    console.error("Market-open push failed:", e.message);
  }
}, 60 * 1000);

// ─── START ────────────────────────────────────────────────────────

// ─── SHADOW DAY TRIALS (Nov 25, 2026, Mr. T) ─────────────────────────────
// Twice a day (7:17 and 9:00 AM PT) the server runs the real analysis on a
// frozen ticker list in complete shadow: no credit, no cache, no verdict_log,
// no Scorecard or learning input. Each run stores one snapshot per ticker and
// every frozen trial's DAY call (shadow-trials.ts, S-1) in shadow_day_trials;
// gradeShadowTrials() grades them at that session's close exactly like a live
// DAY call. Off switch: Render env SHADOW_TRIALS=off. Window: 3 weeks.
const st = require("./shadow-trials");
const SHADOW_TICKERS = (process.env.SHADOW_TICKERS || "ALAB,ARCC,AS,BB,DRAM,ET,HOOD,IMVT,IREN,MU,NU,PLTR,SDGR,TWST,VCYT")
  .split(",").map(x => x.trim().toUpperCase()).filter(Boolean);
const SHADOW_FIRST_DATE = process.env.SHADOW_TRIALS_START || "2026-11-25";
const SHADOW_LAST_DATE  = process.env.SHADOW_TRIALS_UNTIL || "2026-12-15";
const SHADOW_SLOTS = [{ slot: "0717PT", min: 10 * 60 + 17 }, { slot: "0900PT", min: 12 * 60 }]; // ET minutes
const SHADOW_RULE_OVERRIDES = new Set(["gate1_forcedown", "gate0_red", "gate5_coherence_down", "gate5_coherence_flat",
  "gate5_forcedown", "gate5_g2_down", "gate5_flat", "pre_gate_candidate", "congruency_flat"]);
const shadowSlotsStarted = new Set();

function shadowSectorContext(market) {
  const chg = (k) => (market && market[k] ? market[k].change : "?");
  return {
    spy: chg("spy"), qqq: chg("qqq"), btc: chg("btc"), iwm: chg("iwm"), soxx: chg("soxx"), xbi: chg("xbi"),
    ibb: chg("ibb"), gld: chg("gld"), uso: chg("uso"), tsm: chg("tsm"), msft: chg("msft"),
    gateStatus: (market && market.gateStatus) || "GREEN", gateNote: (market && market.gateNote) || "",
    btcSignal: (market && market.btcSignal) || "neutral",
  };
}
async function shadowLoopback(path, body) {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: body ? "POST" : "GET",
    headers: Object.assign({ "x-shadow-run": SHADOW_RUN_TOKEN }, body ? { "content-type": "application/json" } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, data };
}
// Shadow trial S-2: the AI's read with no framework rules and no gate colors.
// Same model and temperature as /analyze; only the prompt differs. Null on
// any failure, so the S-1 trials still record.
async function runBlindRead(apiKey, facts) {
  if (!apiKey) return null;
  try {
    const r = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: CLAUDE_MODEL_ANALYZE, max_tokens: 200, temperature: 0,
        system: ah.BLIND_SYSTEM_PROMPT,
        messages: [{ role: "user", content: ah.blindReadMessage(facts) }],
      }),
    }, 20000);
    if (!r.ok) { console.error(`[SHADOW] blind read ${facts.ticker}: Anthropic ${r.status}`); return null; }
    const data = await r.json();
    logClaudeUsage(`blind ${facts.ticker}`, data.usage);
    const call = ah.parseBlindRead(data.content?.[0]?.text || "");
    if (!call) console.error(`[SHADOW] blind read ${facts.ticker}: unusable reply: ${(data.content?.[0]?.text || "").slice(0, 200)}`);
    return call ? Object.assign(call, { version: ah.BLIND_PROMPT_VERSION }) : null;
  } catch (e) { console.error(`[SHADOW] blind read ${facts.ticker}:`, e.message); return null; }
}
// S-3 switch inputs: signed % numbers the analysis already fetched (no new
// calls), so a strong move up is as visible as a strong move down.
function shadowPattern(market, inputs) {
  const n = (v) => (typeof v === "number" && isFinite(v) ? Math.round(v * 100) / 100 : null);
  const mp = (k) => (market && market[k] ? n(market[k].pct) : null);
  const g1 = (inputs && inputs.g1) || {}, g2 = (inputs && inputs.g2) || {}, g5 = (inputs && inputs.g5) || {};
  return {
    spy: mp("spy"), qqq: mp("qqq"),
    c14: n(g1.change14), c60: n(g1.change60),
    tickerDay: n(g5.ticker_pct), proxyDay: n(g5.proxy_pct),
    proxy: Array.isArray(g2.proxy_symbols) && g2.proxy_symbols.length ? g2.proxy_symbols.join("+") : null,
  };
}
// ── S-4: the DAY-only prompt (Dec 30, 2026, Mr. T approved) ──
// Same-day facts, all measured at the DAY read's own moment (asOf) from the
// same IEX bars, then one short AI call. Shadow only: called from
// shadowAnalyzeOne, never from /analyze.
const shadowMoveCache = new Map(); // `${symbol}|${asOf}` -> { bars, move }
async function shadowSymbolMove(symbol, asOf) {
  const key = `${symbol}|${asOf}`;
  if (shadowMoveCache.has(key)) return shadowMoveCache.get(key);
  const asOfMs = Date.parse(asOf);
  const { date, minutes } = etClock(asOf);
  const openMs = asOfMs - (minutes - (9 * 60 + 30)) * 60000;
  const bars = await fetchSessionBars(symbol, new Date(openMs).toISOString(), asOf);
  let prevClose = null;
  try {
    const end = new Date(`${date}T12:00:00Z`); end.setUTCDate(end.getUTCDate() - 1);
    const start = new Date(end); start.setUTCDate(start.getUTCDate() - 10);
    const d = await alpacaGet(`/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=1Day&start=${start.toISOString().slice(0, 10)}&end=${end.toISOString().slice(0, 10)}&limit=20&feed=iex&adjustment=split`);
    const daily = (d.bars || []).filter(b => String(b.t).slice(0, 10) < date);
    // Must be the last trading day's own bar. Alpaca treats a date-only end as
    // inclusive (checked Dec 31, 2026 against Robinhood closes), but a missing
    // bar would otherwise measure from two sessions back without a trace.
    const want = prevTradingDate(date), last = daily[daily.length - 1];
    if (last && String(last.t).slice(0, 10) === want) prevClose = last.c;
    else console.log(`[SHADOW] prior close ${symbol}: no ${want} bar (newest ${last ? String(last.t).slice(0, 10) : "none"}), left blank`);
  } catch (e) { console.error(`[SHADOW] prior close ${symbol}:`, e.message); }
  const out = { bars: (bars || []).filter(b => Date.parse(b.t) + 15 * 60000 <= asOfMs), move: st.moveAt(bars, prevClose, asOfMs, openMs) };
  // Only a complete read is worth keeping: a gap is tried again for the next ticker.
  if (out.move.sinceOpen !== null && out.move.sincePrev !== null) {
    if (shadowMoveCache.size > 500) shadowMoveCache.clear();
    shadowMoveCache.set(key, out);
  }
  return out;
}
async function shadowDayFacts(T, td, asOf, entry) {
  const { date, minutes } = etClock(asOf);
  // BTC has no stock bars; IBIT (spot-bitcoin ETF) stands in on the same feed and clock.
  const proxies = ((td.proxyRule && td.proxyRule.proxy && td.proxyRule.proxy.symbols) || [])
    .map(x => (/^BTC/i.test(x) ? "IBIT" : String(x).toUpperCase())).filter(x => x !== T);
  const stock = await shadowSymbolMove(T, asOf);
  const spy = await shadowSymbolMove("SPY", asOf), qqq = await shadowSymbolMove("QQQ", asOf);
  const sector = [];
  for (const x of proxies) sector.push((await shadowSymbolMove(x, asOf)).move);
  const normal = await fetchNormalDailyMovePct(T, date);
  return {
    ticker: T, price: entry,
    timeET: `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`,
    minutesLeft: sessionCloseMinFor(date) - minutes,
    // The exact band the grader calls a right FLAT: half the normal move, scaled to the time left.
    flatRangePct: normal == null ? null : Math.max(0.1, 0.5 * normal * flatScaleFor(asOf, 0, GRADE_WINDOWS.day.flatScale)),
    stock: stock.move, sector: st.averageMoves(sector), sectorLabel: proxies.length ? proxies.join(" + ") : null,
    spy: spy.move, qqq: qqq.move,
    bars: stock.bars.map(b => (b.c - b.o) / b.o * 100),
    news: st.dayNewsLine(td.news, MAX_NEWS_AGE_HOURS),
  };
}
async function runDayRead(apiKey, facts) {
  if (!apiKey) return null;
  try {
    const r = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: CLAUDE_MODEL_ANALYZE, max_tokens: 200, temperature: 0,
        system: st.DAY_SYSTEM_PROMPT,
        messages: [{ role: "user", content: st.dayPromptMessage(facts) }],
      }),
    }, 20000);
    if (!r.ok) { console.error(`[SHADOW] day read ${facts.ticker}: Anthropic ${r.status}`); return null; }
    const data = await r.json();
    logClaudeUsage(`day ${facts.ticker}`, data.usage);
    const text = data.content?.[0]?.text || "";
    const call = ah.parseBlindRead(text);
    if (!call) console.error(`[SHADOW] day read ${facts.ticker}: unusable reply: ${text.slice(0, 200)}`);
    return call;
  } catch (e) { console.error(`[SHADOW] day read ${facts.ticker}:`, e.message); return null; }
}
// One ticker: real analysis in shadow, then every trial from that snapshot.
async function shadowAnalyzeOne(T, market) {
  const tk = await shadowLoopback(`/ticker/${encodeURIComponent(T)}`);
  if (!tk.ok || !tk.data) return { error: `ticker ${tk.status}` };
  const td = tk.data;
  const an = await shadowLoopback("/analyze", {
    ticker: T, sectorContext: shadowSectorContext(market), marketContext: "",
    metricsData: td.metrics || null, newsData: td.news || null, openingBarData: td.openingBar || null,
    proxyRule: td.proxyRule || null, gate1Data: td.gate1 || null, preGateData: td.preGate || null,
    weeklyCarryoverData: td.weeklyCarryover || null, regimeData: td.regime || null,
    dialPosition: "NEUTRAL", holdThroughEarnings: false,
  });
  if (!an.ok || !an.data || !an.data.shadow) return { error: `analyze ${an.status}`, serverError: an.status >= 500 };
  const res = an.data, sh = res.shadow, win = res.window || {};
  if (win.state !== "RESOLVED" || !win.day || !(win.dayEntryPrice > 0)) return { error: `no DAY read (${win.state || "no window"})`, retry: true };
  const g3 = win.gate3 && win.gate3.status;
  // S-4. A failure here leaves both new trials null; the other trials still record.
  let dayFacts = null, dayAi = null;
  try {
    dayFacts = await shadowDayFacts(T, td, win.asOf, win.dayEntryPrice);
    // No clean number for the stock itself -> no call, never a guess.
    if (dayFacts.stock.sinceOpen !== null) dayAi = await runDayRead(process.env.ANTHROPIC_API_KEY, dayFacts);
  } catch (e) { console.error(`[SHADOW] day facts ${T}:`, e.message); }
  const snapshot = {
    liveDay: { verdict: win.day.verdict, sizing: win.day.sizing },
    liveLong: res.verdict ? { verdict: res.verdict, sizing: res.sizing || "NONE" } : null,
    aiRaw: sh.aiRaw && sh.aiRaw.verdict ? { verdict: sh.aiRaw.verdict, sizing: sh.aiRaw.sizing || "NONE" } : null,
    aiBlind: sh.aiBlind && sh.aiBlind.verdict ? { verdict: sh.aiBlind.verdict, sizing: sh.aiBlind.sizing } : null,
    g0Red: !!(res.gates && res.gates.sector && res.gates.sector.status === "RED"),
    g1Breakdown: !!(sh.inputs && sh.inputs.g1 && sh.inputs.g1.force_down),
    pattern: shadowPattern(market, sh.inputs),
    ruleFired: SHADOW_RULE_OVERRIDES.has(sh.override),
    barsDir: g3 === "GREEN" ? 1 : g3 === "RED" ? -1 : g3 === "YELLOW" ? 0 : null,
    v2Low: sh.dayOpts && sh.dayOpts.v2Low ? sh.dayOpts.v2Low : null,
    session: win.session || null,
    deltaLean: sh.inputs && sh.inputs.options && typeof sh.inputs.options.deltaLean === "number" ? sh.inputs.options.deltaLean : null,
    pctAbove50: sh.inputs && sh.inputs.g4 && typeof sh.inputs.g4.pct_above_50d === "number" ? sh.inputs.g4.pct_above_50d : null,
    g5Status: res.gates && res.gates.g5_korea ? res.gates.g5_korea.status : null,
    dayFacts, dayAi: dayAi ? { verdict: dayAi.verdict, sizing: dayAi.sizing } : null,
  };
  return {
    snapshot: Object.assign({}, snapshot, { override: sh.override || null, aiAfterRules: sh.aiAfterRules,
      blind_reason: sh.aiBlind ? sh.aiBlind.reason || null : null, blind_version: sh.aiBlind ? sh.aiBlind.version || null : null,
      day_reason: dayAi ? dayAi.reason || null : null, day_version: dayAi ? st.DAY_PROMPT_VERSION : null,
      long: { verdict: res.verdict, sizing: res.sizing }, gates: ah.gatesForLog(res.gates || {}, { g3Read: true }),
      g3_note: win.gate3 ? win.gate3.note : null, day_note: win.day.note || null }),
    trials: st.computeTrials(snapshot), readAt: win.asOf, entry: win.dayEntryPrice,
  };
}
async function runShadowSlot(dateET, slot) {
  const { data: have, error } = await supabase.from("shadow_day_trials").select("ticker").eq("run_date", dateET).eq("slot", slot);
  if (error) { console.error("[SHADOW] lookup:", error.message); return; }
  const done = new Set((have || []).map(r => r.ticker));
  const todo = SHADOW_TICKERS.filter(t => !done.has(t));
  if (!todo.length) return;
  const mk = await shadowLoopback("/market");
  const market = mk.ok ? mk.data : null;
  let ok = 0, failed = [];
  for (const T of todo) {
    let out = null, serverRetried = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      try { out = await shadowAnalyzeOne(T, market); } catch (e) { out = { error: e.message }; }
      if (!out.error) break;
      // A server error gets one quick retry (shadow calls cost no credit);
      // an unresolved DAY read keeps its two 75 s retries.
      if (out.serverError && !serverRetried) { serverRetried = true; await new Promise(r => setTimeout(r, 5000)); continue; }
      if (!out.retry || attempt >= 2) break;
      await new Promise(r => setTimeout(r, 75000));
    }
    if (out.error) { failed.push(`${T}: ${out.error}`); continue; }
    const due = horizonTargetFor(new Date(out.readAt), 0).dueAt.toISOString();
    const l5 = horizonTargetFor(new Date(out.readAt), 5), l14 = horizonTargetFor(new Date(out.readAt), 14);
    const { error: insErr } = await supabase.from("shadow_day_trials").insert({
      run_date: dateET, slot, ticker: T, read_at: out.readAt, entry_price: out.entry, due_at: due,
      long5_target_date: l5.targetDate, long14_target_date: l14.targetDate, long14_due_at: l14.dueAt.toISOString(),
      version: st.TRIALS_VERSION, snapshot: out.snapshot, trials: out.trials,
    });
    if (insErr) failed.push(`${T}: insert ${insErr.message}`); else ok++;
  }
  console.log(`[SHADOW] ${dateET} ${slot}: ${ok}/${todo.length} ticker(s) recorded${failed.length ? "; failed " + failed.join(" | ") : ""}`);
}
async function maybeRunShadowSlots() {
  if (!supabase || process.env.SHADOW_TRIALS === "off") return;
  const now = new Date();
  const { date, minutes } = etClock(now);
  if (date < SHADOW_FIRST_DATE || date > SHADOW_LAST_DATE || !isMarketOpenAt(now)) return;
  for (const s of SHADOW_SLOTS) {
    const key = `${date}:${s.slot}`;
    if (minutes < s.min || minutes >= s.min + 20 || shadowSlotsStarted.has(key)) continue;
    shadowSlotsStarted.add(key);
    runShadowSlot(date, s.slot).catch(e => console.error(`[SHADOW] ${key}:`, e.message));
  }
}
setInterval(() => { maybeRunShadowSlots().catch(e => console.error("[SHADOW]:", e.message)); }, 30 * 1000);

// Grade every trial at its session's close: same rules as a live DAY call
// (UP/DOWN from the entry to the close, half credit for touching +4% then
// closing wrong; FLAT within the ticker's normal move, shrunk for the part
// of the session left).
async function gradeShadowTrials() {
  if (!supabase) return 0;
  const w = GRADE_WINDOWS.day;
  const now = Date.now();
  const { data: due, error } = await supabase.from("shadow_day_trials")
    .select("id, ticker, run_date, read_at, entry_price, due_at, trials")
    .is("graded_at", null).lte("due_at", new Date(now).toISOString()).order("due_at", { ascending: true }).limit(60);
  if (error) { console.error("gradeShadowTrials query:", error.message); return 0; }
  let graded = 0;
  for (const row of due || []) {
    const stale = now - new Date(row.due_at).getTime() > HORIZON_GIVE_UP_AFTER_MS;
    const readMs = Date.parse(row.read_at);
    const close = await fetchSessionClose(row.ticker, row.run_date);
    const bars = await fetchSessionBars(row.ticker, new Date(readMs - 60 * 60000).toISOString(), row.due_at);
    const entry = Number(row.entry_price);
    if (close == null || bars == null || !(entry > 0)) {
      if (stale) await supabase.from("shadow_day_trials").update({ graded_at: new Date().toISOString() }).eq("id", row.id);
      continue;
    }
    const r = (close - entry) / entry * 100;
    const after = bars.filter(b => Date.parse(b.t) >= readMs);
    const normal = await fetchNormalDailyMovePct(row.ticker, row.run_date);
    const band = normal == null ? null : normal * flatScaleFor(row.read_at, 0, w.flatScale);
    const grades = {};
    for (const [name, call] of Object.entries(row.trials || {})) {
      if (!call) { grades[name] = null; continue; }
      grades[name] = call.verdict === "UP" || call.verdict === "DOWN"
        ? gradeDirectionalCall(after, entry, call.verdict, w.target, r)
        : classifyFlatReturn(r, band);
    }
    const { error: upErr } = await supabase.from("shadow_day_trials").update({
      close_price: close, return_pct: r, normal_move_pct: normal, grades, graded_at: new Date().toISOString(),
      path: ah.tradePath(after, entry, normal, sessionCloseMinFor(row.run_date)),
    }).eq("id", row.id);
    if (upErr) console.error("gradeShadowTrials update:", upErr.message); else graded++;
  }
  if (graded) console.log(`[SHADOW] graded ${graded} shadow run(s).`);
  return graded;
}

// Every shadow trial is also graded on the LONG rule (patch34, Dec 12, 2026),
// so each trial's call reads DAY and LONG on the same row. Same 5+14 rule as
// verdict_log (ah.gradeLongCall), from the run's entry price. live_long (the
// shipped LONG call, snapshot.long) is graded too, on rows from before it
// was a trial as well.
async function backfillShadowLongTargets() {
  const { data: rows, error } = await supabase.from("shadow_day_trials")
    .select("id, read_at").is("long14_due_at", null).not("read_at", "is", null).limit(200);
  if (error) { console.error("backfillShadowLongTargets query:", error.message); return 0; }
  let n = 0;
  for (const r of rows || []) {
    const at = new Date(r.read_at);
    const l5 = horizonTargetFor(at, 5), l14 = horizonTargetFor(at, 14);
    const { error: e } = await supabase.from("shadow_day_trials").update({
      long5_target_date: l5.targetDate, long14_target_date: l14.targetDate, long14_due_at: l14.dueAt.toISOString(),
    }).eq("id", r.id);
    if (e) { console.error("backfillShadowLongTargets update:", e.message); break; }
    n++;
  }
  return n;
}
async function gradeShadowLong() {
  if (!supabase) return 0;
  await backfillShadowLongTargets();
  const now = Date.now();
  const { data: due, error } = await supabase.from("shadow_day_trials")
    .select("id, ticker, run_date, entry_price, long5_target_date, long14_target_date, long14_due_at, trials, long:snapshot->long")
    .is("long_graded_at", null).not("long14_due_at", "is", null).lte("long14_due_at", new Date(now).toISOString())
    .order("long14_due_at", { ascending: true }).limit(60);
  if (error) { console.error("gradeShadowLong query:", error.message); return 0; }
  let graded = 0;
  for (const row of due || []) {
    const entry = Number(row.entry_price);
    const c5 = entry > 0 ? await fetchSessionClose(row.ticker, row.long5_target_date) : null;
    const c14 = c5 == null ? null : await fetchSessionClose(row.ticker, row.long14_target_date);
    if (c5 == null || c14 == null) {
      if (!(entry > 0) || now - new Date(row.long14_due_at).getTime() > HORIZON_GIVE_UP_AFTER_MS) {
        await supabase.from("shadow_day_trials").update({ long_graded_at: new Date().toISOString() }).eq("id", row.id);
      }
      continue;
    }
    const r5 = (c5 - entry) / entry * 100, r14 = (c14 - entry) / entry * 100;
    const calls = Object.assign({}, row.trials || {});
    for (const name of st.DAY_ONLY_TRIALS) delete calls[name]; // asked about today only
    if (!calls.live_long && row.long && row.long.verdict) calls.live_long = { verdict: row.long.verdict, sizing: row.long.sizing };
    const needsBand = Object.values(calls).some(c => c && c.verdict !== "UP" && c.verdict !== "DOWN");
    const normal = needsBand ? await fetchNormalDailyMovePct(row.ticker, row.run_date) : null;
    const longGrades = {};
    for (const [name, call] of Object.entries(calls)) longGrades[name] = call && call.verdict ? ah.gradeLongCall(call.verdict, r5, r14, normal) : null;
    const { error: upErr } = await supabase.from("shadow_day_trials").update({
      long_return5_pct: r5, long_return14_pct: r14, long_grades: longGrades, long_graded_at: new Date().toISOString(),
    }).eq("id", row.id);
    if (upErr) console.error("gradeShadowLong update:", upErr.message); else graded++;
  }
  if (graded) console.log(`[SHADOW] LONG-graded ${graded} shadow run(s).`);
  return graded;
}

const PORT = process.env.PORT || 3001;
mcpServer.mountMcpRoutes(app, PORT);
oauth.mountOAuthRoutes(app, supabase);
pushNotifications.mountPushRoutes(app, supabase);
credits.loadCredits(); // no-op with Supabase backend
app.listen(PORT, async () => {
  console.log(`Trade Tribunal API v4.0.0 on port ${PORT}`);
  console.log(`Anthropic: ${!!process.env.ANTHROPIC_API_KEY}`);
  console.log(`Finnhub:   ${!!process.env.FINNHUB_KEY}`);
  console.log(`Alpaca:    ${!!(process.env.ALPACA_KEY && process.env.ALPACA_SECRET)}`);
  console.log(`Secured:   ${!!process.env.APP_SECRET}`);
  console.log(`Market open: ${isMarketOpen()}`);
  console.log(`Free key:    ${!!process.env.FREE_KEY}`);
  console.log(`Starter key: ${!!process.env.STARTER_KEY}`);
  console.log(`Pro key:     ${!!process.env.PRO_KEY}`);
  console.log(`Shark key:   ${!!process.env.SHARK_KEY}`);
  console.log(`Stripe key:  ${!!process.env.STRIPE_SECRET_KEY}`);
  console.log(`Supabase:    ${!!supabase}`);
  console.log(`Stripe WH:   ${!!process.env.STRIPE_WEBHOOK_SECRET}`);
  console.log(`Neo4j:       ${kg.isConfigured()}`);
  console.log(`Goldprice:   ${!!process.env.GOLDPRICE_API_KEY}`);

  // Company/Industry Knowledge Graph (Phase 1) — idempotent, never thrown
  // into boot: a Neo4j outage/misconfig at startup must not take the API
  // down with it, same fail-safe posture as every other external
  // dependency here.
  if (kg.isConfigured()) {
    try {
      const result = await kg.ensureSchema();
      console.log(`Neo4j schema: ${result.ok ? "ok" : "FAILED — " + result.reason}`);
    } catch (e) {
      console.error("Neo4j schema setup failed:", e.message);
    }
  }

  // Pre-warm market data cache on startup so first user request is instant
  console.log(`Pre-warming market data cache...`);
  try {
    await warmTrackedMarketCache();
  } catch(e) {
    console.error("Cache warm-up failed:", e.message);
  }
});

// ─── OVERNIGHT FEED PROBE (Dec 21, 2026; record only) ───────────────
// Nasdaq/NYSE Arca trade 9 PM-4 AM ET since Dec 6, 2026, but our free
// Alpaca plan's IEX feed has no overnight prints. Alpaca's docs disagree on
// whether Basic can read feed=overnight / feed=boats. Once per ET night
// (10 PM-3 AM ET, OVERNIGHT session only) ask both for SPY and log the HTTP
// status + a truncated body: [OVERNIGHT PROBE]. Two calls a night, changes
// nothing live. Off switch: OVERNIGHT_PROBE=off.
let overnightProbeDate = null;
async function maybeRunOvernightProbe() {
  if (process.env.OVERNIGHT_PROBE === "off") return;
  const creds = alpacaKeys();
  if (!creds) return;
  const now = new Date();
  if (marketSessionAt(now) !== "OVERNIGHT") return;
  const et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const mins = et.getHours() * 60 + et.getMinutes();
  if (!(mins >= 1320 || mins < 180)) return;
  // One probe per night: a night belongs to the date it started on.
  const nightOf = new Date(et.getTime() - (mins < 180 ? 86400000 : 0));
  const key = etDateStr(nightOf);
  if (overnightProbeDate === key) return;
  overnightProbeDate = key;
  const start = new Date(now.getTime() - 3 * 3600 * 1000).toISOString();
  const end   = new Date(now.getTime() - 20 * 60 * 1000).toISOString();
  const paths = [
    "/v2/stocks/snapshots?symbols=SPY&feed=overnight",
    `/v2/stocks/bars?symbols=SPY&timeframe=15Min&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&feed=boats`,
  ];
  for (const path of paths) {
    try {
      await alpacaThrottle();
      const res = await fetchWithTimeout(`https://data.alpaca.markets${path}`, {
        headers: { "APCA-API-KEY-ID": creds.key, "APCA-API-SECRET-KEY": creds.secret },
      }, 8000);
      const body = (await res.text()).slice(0, 400);
      console.log(`[OVERNIGHT PROBE] ${path.split("?")[0]} ${path.includes("feed=boats") ? "boats" : "overnight"}: HTTP ${res.status} ${body}`);
    } catch (e) {
      console.log(`[OVERNIGHT PROBE] ${path.split("?")[0]}: error ${e.message}`);
    }
  }
}
setInterval(() => { maybeRunOvernightProbe().catch(e => console.error("[OVERNIGHT PROBE]:", e.message)); }, 5 * 60 * 1000);

// ─── FULL-MARKET BAR PROBE (Dec 31, 2026; record only, temporary) ────
// Can the free Alpaca plan read all-exchange (feed=sip) bars once they are
// 15+ minutes old? One pass 45 s after boot: today's 15-min bars, IEX vs all
// exchanges, for SPY and the thin shadow names. Logs [SIP PROBE]; changes
// nothing. Remove once answered.
async function runSipProbe() {
  const creds = alpacaKeys();
  if (!creds) return;
  const now = Date.now(), start = ah.sessionOpenIso(etDateStr(new Date(now)));
  if (now - Date.parse(start) < 35 * 60 * 1000) return;
  const ask = async (label, feed, ageSec) => {
    const end = new Date(now - ageSec * 1000).toISOString();
    try {
      await alpacaThrottle();
      const res = await fetchWithTimeout(`https://data.alpaca.markets/v2/stocks/bars?symbols=SPY,SMHX,SDGR,IMVT,VCYT&timeframe=15Min&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&limit=1000&feed=${feed}`, {
        headers: { "APCA-API-KEY-ID": creds.key, "APCA-API-SECRET-KEY": creds.secret },
      }, 8000);
      const text = await res.text();
      if (!res.ok) { console.log(`[SIP PROBE] ${label}: HTTP ${res.status} ${text.slice(0, 200)}`); return; }
      const bars = JSON.parse(text).bars || {};
      console.log(`[SIP PROBE] ${label} end=${end}: HTTP 200 ` + Object.keys(bars).map(k => {
        const b = bars[k];
        return `${k} n=${b.length} last=${b[b.length - 1].t.slice(11, 16)} first3=${b.slice(0, 3).map(x => `${x.t.slice(11, 16)} o${x.o} c${x.c} v${x.v}`).join(", ")}`;
      }).join(" | "));
    } catch (e) { console.log(`[SIP PROBE] ${label}: error ${e.message}`); }
  };
  await ask("iex 16min old", "iex", 960);
  await ask("sip 16min old", "sip", 960);
  await ask("sip 15min05s old", "sip", 905);
  await ask("sip 10min old", "sip", 600);
}
setTimeout(() => { runSipProbe().catch(e => console.log("[SIP PROBE]:", e.message)); }, 45 * 1000);

// ─── FINNHUB STREAM PROBE (Dec 22, 2026; record only) ───────────────
// Question: does Finnhub's free WebSocket trade stream carry after-hours
// prints past 5 PM ET (when IEX, and so our free Alpaca feed, stops)?
// Twice per trading day (first tick after 6:00 PM ET and after 7:30 PM ET,
// AFTER-HOURS session only) open one stream for a few symbols, listen 120 s,
// then log per symbol: trade count, last price, last trade time (ET) and
// the condition codes seen: [FINNHUB STREAM PROBE]. Changes nothing live.
// Off switch: FINNHUB_STREAM_PROBE=off.
const FINNHUB_STREAM_PROBE_SYMBOLS = ["SPY", "QQQ", "AAPL", "NVDA", "MU", "PLTR", "HOOD", "ALAB", "IREN"];
const finnhubStreamProbeDone = new Set();
function probeEtTime(ms) {
  return new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit" });
}
async function maybeRunFinnhubStreamProbe() {
  if (process.env.FINNHUB_STREAM_PROBE === "off") return;
  const key = FH_KEY();
  if (!key) return;
  if (typeof WebSocket === "undefined") {
    console.log("[FINNHUB STREAM PROBE] skipped: no global WebSocket in this Node version");
    return;
  }
  const now = new Date();
  if (marketSessionAt(now) !== "AFTER-HOURS") return;
  const et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const mins = et.getHours() * 60 + et.getMinutes();
  const slot = mins >= 1170 ? "7:30pm" : mins >= 1080 ? "6:00pm" : null;
  if (!slot) return;
  const runKey = `${etDateStr(now)} ${slot}`;
  if (finnhubStreamProbeDone.has(runKey)) return;
  finnhubStreamProbeDone.add(runKey);

  const stats = {};
  const other = [];
  await new Promise((resolve) => {
    let ws;
    const finish = () => { try { ws && ws.close(); } catch (_) {} resolve(); };
    const timer = setTimeout(finish, 120000);
    try {
      ws = new WebSocket(`wss://ws.finnhub.io?token=${encodeURIComponent(key)}`);
    } catch (e) {
      other.push(`connect error ${e.message}`);
      clearTimeout(timer);
      return resolve();
    }
    ws.addEventListener("open", () => {
      for (const s of FINNHUB_STREAM_PROBE_SYMBOLS) ws.send(JSON.stringify({ type: "subscribe", symbol: s }));
    });
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)); } catch (_) { return; }
      if (msg.type === "trade" && Array.isArray(msg.data)) {
        for (const t of msg.data) {
          const st = stats[t.s] || (stats[t.s] = { n: 0, last: null, lastT: 0, conds: new Set() });
          st.n += 1;
          if (t.t >= st.lastT) { st.lastT = t.t; st.last = t.p; }
          for (const c of (t.c || [])) st.conds.add(String(c));
        }
      } else if (msg.type !== "ping" && other.length < 5) {
        other.push(JSON.stringify(msg).slice(0, 200));
      }
    });
    ws.addEventListener("error", (e) => { if (other.length < 5) other.push(`socket error ${e.message || "unknown"}`); });
    ws.addEventListener("close", (e) => { clearTimeout(timer); if (e.code !== 1000 && e.code !== 1005 && other.length < 5) other.push(`closed ${e.code} ${e.reason || ""}`.trim()); resolve(); });
  });

  const parts = FINNHUB_STREAM_PROBE_SYMBOLS.map((s) => {
    const st = stats[s];
    if (!st) return `${s}: 0 trades`;
    return `${s}: ${st.n} trades, last ${st.last} at ${probeEtTime(st.lastT)} ET, conds [${[...st.conds].join(",")}]`;
  });
  console.log(`[FINNHUB STREAM PROBE] ${slot} ET, 120 s: ${parts.join(" | ")}${other.length ? " | other: " + other.join(" ; ") : ""}`);
}
setInterval(() => { maybeRunFinnhubStreamProbe().catch(e => console.error("[FINNHUB STREAM PROBE]:", e.message)); }, 60 * 1000);
