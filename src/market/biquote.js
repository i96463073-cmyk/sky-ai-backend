// Biquote market-data connector: fetch, validate, normalize, cache.
// Never fabricates data: any failure is returned as an explicit error.
//
// Observed response shape (owner's browser, 2026-10-26):
// {"symbol":"XAUUSD","interval":"15m","bars":[{"openTime":"2026-10-26T07:15:00Z",
//  "open":..,"high":..,"low":..,"close":..,"volume":0,"tickVolume":782,"isOpen":true}, ...]}
// Bars arrived newest-first; we sort ourselves. "volume" is 0 and is ignored;
// "tickVolume" is provider-supplied tick count, NOT exchange volume.
//
// Provider facts used by this file (Biquote API reference, https://biquote.io/docs/):
//   GET {base}/{SYMBOL}/ohlc?interval=<interval>&limit=<n>
//   limit: integer, optional, default 100, range 1-1000 ("Number of bars to return").
//   A `from=<ISO time>` parameter also exists; it is NOT used here because one request of up to 1000 bars is
//   already far more than the 30 closed higher-timeframe candles SKY needs, so no pagination is implemented.
//   Rate limit: 15,000 requests/min per client (Retry-After / X-RateLimit-* headers on a 429).
//   Biquote may return one extra still-forming candle beyond the requested limit; that is accepted here.

import { SYMBOLS, TIMEFRAMES } from "./symbols.js";

const DEFAULT_BASE = "https://biquote.io/api";
const TIMEOUT_MS = 8000;
const MAX_ATTEMPTS = 3;
const MAX_REPORTED_REJECTS = 10;
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// ---------- history depth ----------
const PROVIDER_MAX_LIMIT = 1000;      // documented upper bound of the OHLC "limit" parameter
const PROVIDER_DEFAULT_LIMIT = 100;   // documented default of the OHLC "limit" parameter
const HIGHER_TF_MIN_MS = 3600000;     // H1 and above are "higher timeframes" for SKY
const HIGHER_TF_REQUEST_FLOOR = 120;  // always ask for at least this many H1/H4 bars (well above the 30 needed)
const HIGHER_TF_MIN_CLOSED = 30;      // engine requirement; the adapter reports an error rather than pretend

// ---------- timeframe mapping ----------
// SKY timeframe -> Biquote interval. Other timeframes keep using whatever symbols.js defines for them.
const INTERVAL_BY_TF = { M15: "15m", H1: "1h", H4: "4h" };
const MS_BY_INTERVAL = { "15m": 900000, "1h": 3600000, "4h": 14400000 };

// Returns { interval, ms } for a SKY timeframe key, or null if the timeframe is not supported.
export function resolveTimeframe(tfKey) {
  const base = TIMEFRAMES ? TIMEFRAMES[tfKey] : undefined;
  const mapped = INTERVAL_BY_TF[String(tfKey).toUpperCase()];
  const interval = mapped || (base && base.interval);
  const ms = mapped ? MS_BY_INTERVAL[mapped] : base && base.ms;
  if (typeof interval !== "string" || typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  return { interval, ms };
}

// How many bars to ask the provider for. The caller's limit is honoured, but H1/H4 requests are raised to the
// floor so a small caller limit can never starve the engine of its 30 closed candles. Capped at the provider max.
export function effectiveLimit(requested, tf) {
  const n = Number(requested);
  let limit = Number.isInteger(n) && n > 0 ? n : PROVIDER_DEFAULT_LIMIT;
  if (tf && tf.ms >= HIGHER_TF_MIN_MS) limit = Math.max(limit, HIGHER_TF_REQUEST_FLOOR);
  return Math.min(limit, PROVIDER_MAX_LIMIT);
}

export class ProviderError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---------- market hours (DST-aware) ----------
// The Forex week runs from Sunday 17:00 to Friday 17:00 New York local time. The UTC equivalent moves by an
// hour with US daylight saving (Fri 21:00 UTC in summer, Fri 22:00 UTC in winter), so it is always derived
// from the America/New_York clock for the actual date and never from a fixed UTC hour. Uses the same
// Intl-based technique as engine.js; the server's own time zone and Kenya time are never involved.
const MARKET_TZ = "America/New_York";
const MARKET_SWITCH_HOUR = 17;                 // Friday close / Sunday open, New York local time
const MIN_VALID_MS = Date.UTC(2000, 0, 1);     // rejects 0/1970 values and seconds passed as milliseconds
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
let nyFormatter = null;

function newYorkClock(ms) {
  if (!nyFormatter) {
    nyFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: MARKET_TZ, weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23"
    });
  }
  const p = {};
  for (const part of nyFormatter.formatToParts(new Date(ms))) p[part.type] = part.value;
  const day = WEEKDAY_INDEX[p.weekday];
  const hour = Number(p.hour) % 24;
  const minute = Number(p.minute);
  if (day === undefined || !Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return { day, hour, minute };
}

function toValidMs(value) {
  if (value instanceof Date) value = value.getTime();
  if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_VALID_MS) return null;
  return value;
}

// Last-resort schedule if the New York clock cannot be read. It only ever closes EARLIER and opens LATER
// than the real market (Fri 21:00 UTC -> Sun 22:00 UTC), so it can never report a closed market as open.
function conservativeUtcClosed(ms) {
  const d = new Date(ms);
  const day = d.getUTCDay();
  const hour = d.getUTCHours();
  return day === 6 || (day === 5 && hour >= 21) || (day === 0 && hour < 22);
}

// Returns { status: "open" | "closed" | "unknown", reason }.
// "unknown" is returned for missing or invalid timestamps and is never treated as open.
export function getMarketStatus(value) {
  const ms = toValidMs(value);
  if (ms === null) return { status: "unknown", reason: "missing or invalid timestamp" };
  try {
    const c = newYorkClock(ms);
    if (c) {
      const afterSwitch = c.hour >= MARKET_SWITCH_HOUR;   // 17:00 sharp counts as after
      if (c.day === 6) return { status: "closed", reason: "Saturday (New York)" };
      if (c.day === 5 && afterSwitch) return { status: "closed", reason: "after Friday 17:00 New York close" };
      if (c.day === 0 && !afterSwitch) return { status: "closed", reason: "before Sunday 17:00 New York open" };
      return { status: "open", reason: "inside the weekly New York trading week" };
    }
  } catch {
    // fall through to the conservative schedule
  }
  return {
    status: conservativeUtcClosed(ms) ? "closed" : "open",
    reason: "fallback: approximate UTC schedule (New York clock unavailable)"
  };
}

// Same name and meaning as before (true = closed). Unknown/invalid timestamps count as closed, never open.
export function isMarketClosed(ms) {
  return getMarketStatus(ms).status !== "open";
}

export function validateBar(raw, tf) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { reason: "not an object" };
  if (typeof raw.openTime !== "string" || !TS_RE.test(raw.openTime)) return { reason: "bad openTime format" };
  const time = Date.parse(raw.openTime);
  if (!Number.isFinite(time)) return { reason: "bad openTime value" };
  if (tf.ms <= 3600000) {
    if (time % tf.ms !== 0) return { reason: "openTime not aligned to interval" };
  } else if (time % 3600000 !== 0) {
    // Multi-hour bars (H4 and up) open on whole hours; the exact anchor hour depends on the provider's
    // session clock and DST, so only whole-hour alignment is enforced here.
    return { reason: "openTime not aligned to a whole hour" };
  }

  const { open: o, high: h, low: l, close: c } = raw;
  for (const v of [o, h, l, c]) {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return { reason: "OHLC not positive finite numbers" };
  }
  if (h < Math.max(o, c, l)) return { reason: "high below open/close/low" };
  if (l > Math.min(o, c, h)) return { reason: "low above open/close/high" };
  if (typeof raw.isOpen !== "boolean") return { reason: "missing isOpen flag" };

  let tickVolume = null;
  if (raw.tickVolume !== undefined && raw.tickVolume !== null) {
    if (typeof raw.tickVolume !== "number" || !Number.isFinite(raw.tickVolume) || raw.tickVolume < 0)
      return { reason: "bad tickVolume" };
    tickVolume = raw.tickVolume;
  }
  return {
    candle: {
      time,
      iso: new Date(time).toISOString(),
      open: o,
      high: h,
      low: l,
      close: c,
      tickVolume,
      closed: !raw.isOpen
    }
  };
}

// Reports every place where consecutive candles are not exactly one interval apart.
//   missing  - number of whole candles absent between the two
//   expected - true when every missing slot falls inside the weekend/closed window
//   irregular (only when present) - spacing is not a whole multiple of the interval, or candles overlap
export function findGaps(candles, stepMs) {
  const gaps = [];
  for (let i = 1; i < candles.length; i++) {
    const delta = candles[i].time - candles[i - 1].time;
    if (delta === stepMs) continue;
    if (delta < stepMs) {
      gaps.push({ from: candles[i - 1].iso, to: candles[i].iso, missing: 0, expected: false, irregular: true });
      continue;
    }
    const irregular = delta % stepMs !== 0;
    const missing = Math.round(delta / stepMs) - 1;
    let expected = missing > 0;
    for (let k = 1; k <= Math.min(missing, 2000); k++) {
      if (!isMarketClosed(candles[i - 1].time + k * stepMs)) {
        expected = false;
        break;
      }
    }
    const gap = { from: candles[i - 1].iso, to: candles[i].iso, missing, expected };
    if (irregular) gap.irregular = true;
    gaps.push(gap);
  }
  return gaps;
}

// nowMs is optional. When supplied, a candle the provider flags as completed (isOpen:false) but whose interval has
// not actually ended yet is treated as still forming, so a forming candle can never be counted as closed.
export function normalizeBars(payload, symbolKey, tfKey, nowMs) {
  const tf = resolveTimeframe(tfKey);
  const providerSymbol = SYMBOLS[symbolKey]?.providerSymbol;
  if (!tf)
    return { ok: false, error: { code: "UNSUPPORTED_TIMEFRAME", message: "Unsupported timeframe: " + String(tfKey) } };
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.bars))
    return { ok: false, error: { code: "MALFORMED_RESPONSE", message: "Provider response has no bars array" } };
  if (typeof payload.symbol === "string" && payload.symbol.toUpperCase() !== providerSymbol)
    return { ok: false, error: { code: "UNEXPECTED_SYMBOL", message: "Provider returned a different symbol" } };
  if (typeof payload.interval === "string" && payload.interval !== tf.interval)
    return { ok: false, error: { code: "UNEXPECTED_INTERVAL", message: "Provider returned a different interval" } };
  if (payload.bars.length === 0)
    return { ok: false, error: { code: "NO_DATA", message: "Provider returned no candles" } };

  const byTime = new Map();
  const rejected = [];
  let rejectedCount = 0;
  let duplicatesRemoved = 0;
  let prematureClosed = 0;
  payload.bars.forEach((raw, index) => {
    const r = validateBar(raw, tf);
    if (!r.candle) {
      rejectedCount++;
      if (rejected.length < MAX_REPORTED_REJECTS) rejected.push({ index, reason: r.reason });
      return;
    }
    if (Number.isFinite(nowMs) && r.candle.closed && r.candle.time + tf.ms > nowMs) {
      r.candle.closed = false;
      prematureClosed++;
    }
    if (byTime.has(r.candle.time)) duplicatesRemoved++;
    byTime.set(r.candle.time, r.candle);
  });
  if (byTime.size === 0)
    return { ok: false, error: { code: "ALL_CANDLES_REJECTED", message: "Every candle failed validation" } };

  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  const warnings = [];
  for (let i = 0; i < candles.length - 1; i++) {
    if (!candles[i].closed) {
      warnings.push("An older candle is still flagged as forming");
      break;
    }
  }
  if (prematureClosed > 0)
    warnings.push("Provider flagged a candle as completed before its interval ended; treated as still forming");
  const gaps = findGaps(candles, tf.ms);
  if (gaps.some(g => g.irregular && !g.expected)) warnings.push("Irregular candle spacing detected");
  return {
    ok: true,
    candles,
    received: payload.bars.length,
    rejectedCount,
    rejected,
    duplicatesRemoved,
    closedCount: candles.filter(c => c.closed).length,
    gaps,
    warnings
  };
}

// Freshness of the newest candle relative to "now".
// stale = market should be open but the newest candle opened more than 2 intervals ago.
// If "now" is missing or invalid the market status cannot be established, so the result is "stale" (blocks
// signals, as it always did for a NaN clock) with a reason, never "fresh".
export function assessFreshness(candles, tfKey, nowMs) {
  if (!candles || candles.length === 0) return { status: "no_data" };
  const tf = resolveTimeframe(tfKey);
  const last = candles[candles.length - 1];
  if (!tf) return { status: "stale", ageMs: null, latestCandleTime: last.iso, reason: "unsupported timeframe" };
  const ageMs = nowMs - last.time;
  const market = getMarketStatus(nowMs);
  if (market.status === "unknown")
    return { status: "stale", ageMs: Number.isFinite(ageMs) ? ageMs : null, latestCandleTime: last.iso, reason: "market status unknown: invalid current time" };
  if (market.status === "closed") return { status: "market_closed", ageMs, latestCandleTime: last.iso };
  return { status: ageMs <= tf.ms * 2 ? "fresh" : "stale", ageMs, latestCandleTime: last.iso };
}

// ---------- network layer ----------

function parseRetryAfter(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 300) : null;
}

async function requestOnce(fetchImpl, url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, headers: { accept: "application/json" } });
    if (response.status === 429)
      throw new ProviderError("RATE_LIMITED", "Market-data provider rate limit reached", {
        retryAfter: parseRetryAfter(response.headers.get("retry-after"))
      });
    if (!response.ok)
      throw new ProviderError("HTTP_ERROR", "Market-data provider returned HTTP " + response.status, {
        status: response.status,
        retryable: response.status >= 500
      });
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new ProviderError("BAD_JSON", "Market-data provider returned invalid JSON");
    }
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    if (e && e.name === "AbortError") throw new ProviderError("TIMEOUT", "Market-data request timed out", { retryable: true });
    throw new ProviderError("NETWORK", "Could not reach the market-data provider", { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(fetchImpl, url, sleep) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await requestOnce(fetchImpl, url);
    } catch (e) {
      if (!(e instanceof ProviderError) || !e.retryable || attempt >= MAX_ATTEMPTS) throw e;
      await sleep(300 * attempt);
    }
  }
}

// ---------- cache, de-duplication, status ----------
// Per-Worker-instance memory only. It resets when the Worker restarts.

const cache = new Map();
const inflight = new Map();
const lastSuccessByKey = new Map();
export const providerState = { lastSuccessAt: null, lastError: null };

export function _resetForTests() {
  cache.clear();
  inflight.clear();
  lastSuccessByKey.clear();
  providerState.lastSuccessAt = null;
  providerState.lastError = null;
}

function unsupported(code, message) {
  return {
    ok: false,
    provider: "Biquote",
    error: { code, message, retryAfter: null },
    lastSuccessfulUpdate: null
  };
}

export async function getMarketData(env, symbolKey, tfKey, limit, deps = {}) {
  const fetchImpl = deps.fetchImpl || ((...a) => globalThis.fetch(...a));
  const now = deps.now || Date.now;
  const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));

  const symbol = SYMBOLS[symbolKey];
  if (!symbol || typeof symbol.providerSymbol !== "string")
    return unsupported("UNSUPPORTED_SYMBOL", "Unsupported symbol: " + String(symbolKey));
  const tf = resolveTimeframe(tfKey);
  if (!tf) return unsupported("UNSUPPORTED_TIMEFRAME", "Unsupported timeframe: " + String(tfKey));

  // The cache key uses the limit actually sent, so callers asking for different small limits on H4 share one
  // request instead of each hitting the provider.
  const requestLimit = effectiveLimit(limit, tf);
  const requiredClosed = tf.ms >= HIGHER_TF_MIN_MS ? HIGHER_TF_MIN_CLOSED : 0;
  const key = symbolKey + "|" + tfKey + "|" + requestLimit;
  const ttl = Math.min(60000, Math.max(15000, tf.ms / 10));

  const hit = cache.get(key);
  if (hit && now() - hit.at < ttl) return { ...hit.value, cached: true };
  if (inflight.has(key)) return inflight.get(key);

  const base = String((env && env.BIQUOTE_BASE_URL) || DEFAULT_BASE).replace(/\/+$/, "");
  const url =
    base + "/" + encodeURIComponent(symbol.providerSymbol) +
    "/ohlc?interval=" + encodeURIComponent(tf.interval) + "&limit=" + requestLimit;

  const load = async () => {
    try {
      const payload = await fetchWithRetry(fetchImpl, url, sleep);
      const fetchedAt = now();
      const norm = normalizeBars(payload, symbolKey, tfKey, fetchedAt);
      if (!norm.ok) throw new ProviderError(norm.error.code, norm.error.message);
      if (norm.closedCount < requiredClosed)
        throw new ProviderError(
          "INSUFFICIENT_HISTORY",
          "Provider supplied only " + norm.closedCount + " valid closed " + tfKey + " candles; " + requiredClosed + " are required",
          { closedCount: norm.closedCount, required: requiredClosed }
        );
      providerState.lastSuccessAt = fetchedAt;
      providerState.lastError = null;
      lastSuccessByKey.set(key, fetchedAt);
      const value = {
        ok: true,
        provider: "Biquote",
        symbol: symbolKey,
        timeframe: tfKey,
        interval: tf.interval,
        fetchedAt,
        cached: false,
        candles: norm.candles,
        quality: {
          requestedLimit: requestLimit,
          received: norm.received,
          accepted: norm.candles.length,
          closedCount: norm.closedCount,
          minClosedRequired: requiredClosed,
          sufficientClosed: norm.closedCount >= requiredClosed,
          rejectedCount: norm.rejectedCount,
          rejected: norm.rejected,
          duplicatesRemoved: norm.duplicatesRemoved,
          gaps: norm.gaps,
          unexpectedGaps: norm.gaps.filter(g => !g.expected).length,
          irregularSpacing: norm.gaps.filter(g => g.irregular).length,
          warnings: norm.warnings
        }
      };
      cache.set(key, { at: fetchedAt, value });
      return value;
    } catch (e) {
      const err = e instanceof ProviderError ? e : new ProviderError("INTERNAL", "Unexpected connector error");
      providerState.lastError = { code: err.code, message: err.message, at: now() };
      const error = { code: err.code, message: err.message, retryAfter: err.retryAfter ?? null };
      if (err.closedCount !== undefined) {
        error.closedCount = err.closedCount;
        error.required = err.required;
      }
      return {
        ok: false,
        provider: "Biquote",
        error,
        lastSuccessfulUpdate: lastSuccessByKey.get(key) ?? null
      };
    }
  };

  const p = load().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
// Run with: node --test tests/biquote.test.js
// Uses only mocked fetch responses; no network access.
// Assumes src/market/symbols.js defines the eight symbols below (providerSymbol) and the timeframes M15, H1, H4.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  getMarketData, normalizeBars, validateBar, findGaps, assessFreshness, resolveTimeframe,
  effectiveLimit, _resetForTests
} from "../src/market/biquote.js";
import { SYMBOLS } from "../src/market/symbols.js";

const H = 3600000;
const STEP = { M15: 900000, H1: H, H4: 4 * H };
const INTERVAL = { M15: "15m", H1: "1h", H4: "4h" };
const ALL_SYMBOLS = ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "NZDUSD"];

// Wednesday 2026-10-28 08:00 UTC: market open, 4h/1h/15m aligned.
const FORMING_OPEN = Date.UTC(2026, 9, 28, 8, 0, 0);
const NOW = FORMING_OPEN + H; // one hour into the forming candle

beforeEach(() => _resetForTests());

// Newest-first, like the real provider: one forming candle followed by `closed` completed candles.
function makeBars(tfKey, closed, { forming = true, formingOpen = FORMING_OPEN } = {}) {
  const step = STEP[tfKey];
  const bars = [];
  const mk = (time, i, isOpen) => {
    const base = 100 + i * 0.01;
    return {
      openTime: new Date(time).toISOString().replace(".000Z", "Z"),
      open: base, high: base + 0.02, low: base - 0.02, close: base + 0.005,
      volume: 0, tickVolume: 500 + i, isOpen
    };
  };
  if (forming) bars.push(mk(formingOpen, 0, true));
  for (let i = 1; i <= closed; i++) bars.push(mk(formingOpen - i * step, i, false));
  return bars;
}

function payloadFor(symbolKey, tfKey, bars) {
  return { symbol: SYMBOLS[symbolKey].providerSymbol, interval: INTERVAL[tfKey], bars };
}

function mockFetch(payload, urls = []) {
  return async url => {
    urls.push(url);
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(payload) };
  };
}

const deps = (payload, urls) => ({ fetchImpl: mockFetch(payload, urls), now: () => NOW, sleep: async () => {} });

// 1. Correct H4 interval request
test("H4 request uses interval=4h and the provider symbol", async () => {
  const urls = [];
  const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payloadFor("XAUUSD", "H4", makeBars("H4", 120)), urls));
  assert.equal(res.ok, true);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/XAUUSD\/ohlc\?interval=4h&limit=120$/);
  assert.equal(res.interval, "4h");
});

test("timeframe mapping: M15 -> 15m, H1 -> 1h, H4 -> 4h", () => {
  assert.equal(resolveTimeframe("M15").interval, "15m");
  assert.equal(resolveTimeframe("H1").interval, "1h");
  assert.equal(resolveTimeframe("H4").interval, "4h");
  assert.equal(resolveTimeframe("H4").ms, 4 * H);
  assert.equal(resolveTimeframe("NOPE"), null);
});

// 2. Historical candle retrieval (request depth)
test("small caller limits are raised to 120 for H4 and H1 but not for M15; cap is the provider max of 1000", () => {
  assert.equal(effectiveLimit(10, resolveTimeframe("H4")), 120);
  assert.equal(effectiveLimit(undefined, resolveTimeframe("H1")), 120);
  assert.equal(effectiveLimit(10, resolveTimeframe("M15")), 10);
  assert.equal(effectiveLimit(undefined, resolveTimeframe("M15")), 100);
  assert.equal(effectiveLimit(500, resolveTimeframe("H4")), 500);
  assert.equal(effectiveLimit(5000, resolveTimeframe("H4")), 1000);
});

test("a caller asking for only 10 H4 bars still requests 120 from the provider", async () => {
  const urls = [];
  await getMarketData({}, "EURUSD", "H4", 10, deps(payloadFor("EURUSD", "H4", makeBars("H4", 120)), urls));
  assert.match(urls[0], /limit=120$/);
});

// 3. At least 30 valid closed H4 candles
test("returns at least 30 closed H4 candles when the provider supplies enough history", async () => {
  const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payloadFor("XAUUSD", "H4", makeBars("H4", 120))));
  assert.equal(res.ok, true);
  const closed = res.candles.filter(c => c.closed);
  assert.equal(closed.length, 120);
  assert.ok(closed.length >= 30);
  assert.equal(res.quality.closedCount, 120);
  assert.equal(res.quality.minClosedRequired, 30);
  assert.equal(res.quality.sufficientClosed, true);
});

// 4. Open candles excluded
test("the forming H4 candle is flagged closed:false so the engine's closed-candle filter drops it", async () => {
  const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payloadFor("XAUUSD", "H4", makeBars("H4", 40))));
  const last = res.candles[res.candles.length - 1];
  assert.equal(last.time, FORMING_OPEN);
  assert.equal(last.closed, false);
  assert.equal(res.candles.filter(c => c.closed).some(c => c.time === FORMING_OPEN), false);
  assert.equal(res.quality.closedCount, 40);
});

test("a candle marked isOpen:false whose interval has not ended is still treated as forming", async () => {
  const bars = makeBars("H4", 40);
  bars[0].isOpen = false; // provider wrongly claims the forming candle is complete
  const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payloadFor("XAUUSD", "H4", bars)));
  assert.equal(res.candles[res.candles.length - 1].closed, false);
  assert.equal(res.quality.closedCount, 40);
  assert.ok(res.quality.warnings.some(w => /before its interval ended/.test(w)));
});

// 5. Correct OHLC parsing
test("OHLC and tick volume are parsed exactly", () => {
  const r = validateBar(
    { openTime: "2026-10-28T08:00:00Z", open: 2650.1, high: 2655.5, low: 2648.2, close: 2652.7, volume: 0, tickVolume: 782, isOpen: false },
    resolveTimeframe("H4")
  );
  assert.deepEqual(
    { o: r.candle.open, h: r.candle.high, l: r.candle.low, c: r.candle.close, tv: r.candle.tickVolume, closed: r.candle.closed },
    { o: 2650.1, h: 2655.5, l: 2648.2, c: 2652.7, tv: 782, closed: true }
  );
  assert.equal(r.candle.time, Date.UTC(2026, 9, 28, 8));
  assert.equal(r.candle.iso, "2026-10-28T08:00:00.000Z");
});

// 6. Chronological ordering
test("newest-first provider data is returned oldest-first", async () => {
  const res = await getMarketData({}, "GBPUSD", "H4", 120, deps(payloadFor("GBPUSD", "H4", makeBars("H4", 50))));
  for (let i = 1; i < res.candles.length; i++) assert.ok(res.candles[i].time > res.candles[i - 1].time);
  assert.equal(res.quality.unexpectedGaps, 0);
});

// 7. Duplicate handling
test("duplicate candles are removed and counted", async () => {
  const bars = makeBars("H4", 40);
  const payload = payloadFor("XAUUSD", "H4", [...bars, bars[5], bars[6]]);
  const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payload));
  assert.equal(res.quality.duplicatesRemoved, 2);
  assert.equal(new Set(res.candles.map(c => c.time)).size, res.candles.length);
  assert.equal(res.candles.length, 41);
});

// 8. Invalid OHLC rejection
test("invalid OHLC candles are rejected and never reach the output", async () => {
  const bars = makeBars("H4", 45);
  bars[2].high = bars[2].low - 1;           // high below low
  bars[3].open = -5;                        // non-positive
  bars[4].close = "2650";                   // not a number
  bars[5].low = bars[5].high + 1;           // low above high
  bars[6].openTime = "2026-10-28 04:00";    // bad timestamp format
  bars[7].isOpen = undefined;               // missing flag
  const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payloadFor("XAUUSD", "H4", bars)));
  assert.equal(res.ok, true);
  assert.equal(res.quality.rejectedCount, 6);
  assert.equal(res.candles.length, 46 - 6);
  for (const c of res.candles) assert.ok(c.high >= Math.max(c.open, c.close, c.low) && c.low <= Math.min(c.open, c.close, c.high));
});

test("H4 openTime that is not on a whole hour is rejected", () => {
  const r = validateBar({ openTime: "2026-10-28T04:30:00Z", open: 1, high: 2, low: 0.5, close: 1.5, isOpen: false }, resolveTimeframe("H4"));
  assert.equal(r.candle, undefined);
  assert.match(r.reason, /whole hour/);
});

// 9. Missing historical data
test("only 10 closed H4 candles -> INSUFFICIENT_HISTORY error, nothing fabricated or substituted", async () => {
  const urls = [];
  const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payloadFor("XAUUSD", "H4", makeBars("H4", 10)), urls));
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "INSUFFICIENT_HISTORY");
  assert.equal(res.error.closedCount, 10);
  assert.equal(res.error.required, 30);
  assert.equal(res.candles, undefined);
  assert.equal(urls.length, 1);                       // no silent fallback request for another timeframe
  assert.match(urls[0], /interval=4h/);
});

test("invalid candles do not count toward the 30 required", async () => {
  const bars = makeBars("H4", 35);
  for (let i = 1; i <= 10; i++) bars[i].high = bars[i].low - 1;
  const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payloadFor("XAUUSD", "H4", bars)));
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "INSUFFICIENT_HISTORY");
  assert.equal(res.error.closedCount, 25);
});

test("empty, malformed, wrong-symbol and wrong-interval responses are explicit errors", async () => {
  const cases = [
    [{ symbol: "XAUUSD", interval: "4h", bars: [] }, "NO_DATA"],
    [{ symbol: "XAUUSD", interval: "4h" }, "MALFORMED_RESPONSE"],
    [{ symbol: "EURUSD", interval: "4h", bars: makeBars("H4", 40) }, "UNEXPECTED_SYMBOL"],
    [{ symbol: "XAUUSD", interval: "1h", bars: makeBars("H4", 40) }, "UNEXPECTED_INTERVAL"]
  ];
  for (const [payload, code] of cases) {
    _resetForTests();
    const res = await getMarketData({}, "XAUUSD", "H4", 120, deps(payload));
    assert.equal(res.ok, false);
    assert.equal(res.error.code, code);
  }
});

test("HTTP 500 is retried then reported; 429 reports retryAfter; timeouts are errors", async () => {
  let calls = 0;
  const failing = async () => { calls++; return { ok: false, status: 500, headers: { get: () => null }, text: async () => "" }; };
  let res = await getMarketData({}, "XAUUSD", "H4", 120, { fetchImpl: failing, now: () => NOW, sleep: async () => {} });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "HTTP_ERROR");
  assert.equal(calls, 3);

  _resetForTests();
  const limited = async () => ({ ok: false, status: 429, headers: { get: () => "30" }, text: async () => "" });
  res = await getMarketData({}, "XAUUSD", "H4", 120, { fetchImpl: limited, now: () => NOW, sleep: async () => {} });
  assert.equal(res.error.code, "RATE_LIMITED");
  assert.equal(res.error.retryAfter, 30);

  _resetForTests();
  const aborting = async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; };
  res = await getMarketData({}, "XAUUSD", "H4", 120, { fetchImpl: aborting, now: () => NOW, sleep: async () => {} });
  assert.equal(res.error.code, "TIMEOUT");
});

test("unsupported symbol or timeframe returns an error instead of throwing", async () => {
  assert.equal((await getMarketData({}, "NOPE", "H4", 120, deps({}))).error.code, "UNSUPPORTED_SYMBOL");
  assert.equal((await getMarketData({}, "XAUUSD", "NOPE", 120, deps({}))).error.code, "UNSUPPORTED_TIMEFRAME");
});

// 10. All supported pairs and XAUUSD
for (const sym of ALL_SYMBOLS) {
  test("H4 works for " + sym, async () => {
    const urls = [];
    const res = await getMarketData({}, sym, "H4", 120, deps(payloadFor(sym, "H4", makeBars("H4", 120)), urls));
    assert.equal(res.ok, true);
    assert.equal(res.symbol, sym);
    assert.ok(res.candles.filter(c => c.closed).length >= 30);
    assert.ok(urls[0].includes("/" + SYMBOLS[sym].providerSymbol + "/ohlc?interval=4h"));
  });
}

// 11. Existing M15 and H1 behaviour
test("M15 request and parsing are unchanged (limit honoured, no H4-style floor, no 30-candle rule)", async () => {
  const urls = [];
  const res = await getMarketData({}, "EURUSD", "M15", 60, deps(payloadFor("EURUSD", "M15", makeBars("M15", 20)), urls));
  assert.equal(res.ok, true);
  assert.match(urls[0], /\/EURUSD\/ohlc\?interval=15m&limit=60$/);
  assert.equal(res.candles.length, 21);
  assert.equal(res.quality.minClosedRequired, 0);
  assert.equal(res.candles[res.candles.length - 1].closed, false);
});

test("M15 openTime must still align to 15 minutes", () => {
  const r = validateBar({ openTime: "2026-10-28T08:07:00Z", open: 1, high: 2, low: 0.5, close: 1.5, isOpen: false }, resolveTimeframe("M15"));
  assert.equal(r.reason, "openTime not aligned to interval");
});

test("H1 request uses interval=1h and returns 30+ closed candles", async () => {
  const urls = [];
  const res = await getMarketData({}, "USDJPY", "H1", 100, deps(payloadFor("USDJPY", "H1", makeBars("H1", 120)), urls));
  assert.equal(res.ok, true);
  assert.match(urls[0], /\/USDJPY\/ohlc\?interval=1h&limit=120$/);
  assert.ok(res.quality.closedCount >= 30);
});

test("H1 with fewer than 30 closed candles is reported as insufficient", async () => {
  const res = await getMarketData({}, "USDJPY", "H1", 100, deps(payloadFor("USDJPY", "H1", makeBars("H1", 12))));
  assert.equal(res.error.code, "INSUFFICIENT_HISTORY");
});

// Caching / de-duplication
test("repeat calls hit the cache and concurrent calls share one request", async () => {
  const urls = [];
  const d = deps(payloadFor("XAUUSD", "H4", makeBars("H4", 60)), urls);
  const [a, b] = await Promise.all([
    getMarketData({}, "XAUUSD", "H4", 120, d),
    getMarketData({}, "XAUUSD", "H4", 30, d)       // different caller limit, same effective request
  ]);
  assert.equal(a.ok && b.ok, true);
  assert.equal(urls.length, 1);
  const c = await getMarketData({}, "XAUUSD", "H4", 120, d);
  assert.equal(c.cached, true);
  assert.equal(urls.length, 1);
});

// Gaps and freshness
test("weekend gap is expected; a mid-week hole is unexpected; irregular spacing is flagged", () => {
  const mk = t => ({ time: t, iso: new Date(t).toISOString() });
  // Friday 2026-10-23 20:00 UTC (16:00 New York, still open) -> Sunday 2026-10-25 20:00 UTC: every missing slot is closed
  const weekend = findGaps([mk(Date.UTC(2026, 9, 23, 20)), mk(Date.UTC(2026, 9, 25, 20))], STEP.H4);
  assert.equal(weekend.length, 1);
  assert.equal(weekend[0].missing, 11);
  assert.equal(weekend[0].expected, true);
  // Fully closed slots only: Saturday 2026-10-24 00:00 -> Saturday 2026-10-24 12:00 is expected
  const closedOnly = findGaps([mk(Date.UTC(2026, 9, 24, 0)), mk(Date.UTC(2026, 9, 24, 12))], STEP.H4);
  assert.equal(closedOnly[0].missing, 2);
  assert.equal(closedOnly[0].expected, true);
  const hole = findGaps([mk(Date.UTC(2026, 9, 28, 0)), mk(Date.UTC(2026, 9, 28, 12))], STEP.H4);
  assert.equal(hole[0].missing, 2);
  assert.equal(hole[0].expected, false);
  const irregular = findGaps([mk(Date.UTC(2026, 9, 28, 0)), mk(Date.UTC(2026, 9, 28, 5))], STEP.H4);
  assert.equal(irregular[0].irregular, true);
});

test("H4 freshness: forming candle within 2 intervals is fresh, an old one is stale, weekend is market_closed", () => {
  const fresh = normalizeBars(payloadFor("XAUUSD", "H4", makeBars("H4", 40)), "XAUUSD", "H4", NOW).candles;
  assert.equal(assessFreshness(fresh, "H4", NOW).status, "fresh");
  assert.equal(assessFreshness(fresh, "H4", NOW + 3 * STEP.H4).status, "stale");
  assert.equal(assessFreshness(fresh, "H4", Date.UTC(2026, 9, 24, 12)).status, "market_closed");
  assert.equal(assessFreshness(fresh, "H4", NaN).status, "stale");
});
