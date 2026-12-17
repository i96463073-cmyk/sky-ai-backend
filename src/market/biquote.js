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
