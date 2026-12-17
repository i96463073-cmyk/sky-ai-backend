// ======================================================
// SKY AI - SIGNAL ENGINE v5.0.0 (single file)
// Replaces src/engine.js. Contains:
//   Part 1: decision engine (strict + relaxed tiers, lifecycle tracker)
//   Part 2: data loading, multi-timeframe (H4 + H1 + M15) analysis, all-pairs scanner
//
// MULTI-TIMEFRAME MODEL
//   H4  = primary direction (must be bullish/bearish, fresh, verified H4 data)
//   H1  = confirms H4 (must be bullish/bearish, fresh, same direction as H4)
//   M15 = the ONLY timeframe that can produce an executable BUY/SELL.
//         Entry, stop loss and take profits are computed from M15 candles only.
//   Anything missing, stale, neutral, insufficient or conflicting => NO_TRADE (WAIT).
//   There is no silent fallback to a single higher timeframe.
//
// Exports: scanAll, runScanner, getSignal, runSignalEngine, evaluateSetup, evaluateMtf,
//          evaluateWithQuota, buildChartAnnotations, SignalTracker, getTradingSession,
//          volatilityRegime, getClosedCandles, fetchMarketCached
// ======================================================
import { SYMBOLS, TIMEFRAMES } from "./market/symbols.js";
import { getMarketData, assessFreshness } from "./market/biquote.js";
import { analyze } from "./smc/analyze.js";
import { sessionContext, sessionSummary } from "./marketclock.js";
import { assessActivity, aggregateConditions } from "./activity.js";
import { technicalSnapshot, technicalAgreement } from "./indicators.js";

// ######################################################
// PART 1: DECISION ENGINE
// ######################################################
export const ENTRY_TF = "M15";       // the only timeframe allowed to generate executable signals
export const PRIMARY_HTF = "H4";     // primary direction
export const CONFIRM_HTF = "H1";     // confirms H4

const MAX_EVENT_AGE = 30;
const MAX_SWEEP_AGE = 25;
const MIN_STOP_ATR = 1.5;            // legacy floor: still used when volatility is high, extreme or unknown
const MAX_STOP_ATR = 3.0;            // legacy cap: strict profile, and every profile when volatility is not calm
const MIN_STOP_ATR_CALM = 1.2;       // floor when volatility is low/normal for THIS pair and timeframe
const RELAXED_MAX_STOP_ATR_CALM = 3.5; // relaxed-profile cap, only when volatility is low/normal
const STOP_BUFFER_ATR = 0.2;

// Volatility regime = this pair's current ATR(14) divided by the median of its own last 100 ATR values.
const VOL_ATR_PERIOD = 14;
const VOL_LOOKBACK = 100;
const VOL_MIN_SAMPLES = 40;
const VOL_LOW = 0.7;
const VOL_HIGH = 1.5;
const VOL_EXTREME = 2.2;
const TP_R_MULTIPLES = [2, 3, 4];
const MIN_TP1_R = 1.5;               // after capping by obstacles, TP1 must still be >= 1.5R
const USE_PREVIOUS_LEVELS = true;
const TARGET_BUFFER_ATR = 0.1;

// Daily quota
const MIN_DAILY_SIGNALS = 3;
const DAY_TIME_ZONE = "Africa/Nairobi";

// Lifecycle
const WATCH_EXPIRY_CANDLES = 12;
const COOLDOWN_CANDLES = 40;
const DEFAULT_CANDLE_MS = 15 * 60 * 1000;

// Confirmation candle
const REJECTION_WICK_RATIO = 0.5;

const PROFILES = {
  strict: {
    minScore: 95, killzonesOnly: true, requireSweep: true, requireSequence: true,
    rejectOnOpposingZone: true, minBodyATR: 0.5, strongConfirm: true, riskScale: 1,
    retestMaxAge: 1, maxZoneAtr: 1.0
  },
  relaxed: {
    minScore: 55, killzonesOnly: false, requireSweep: false, requireSequence: false,
    rejectOnOpposingZone: false, minBodyATR: 0.3, strongConfirm: false, riskScale: 0.5,
    retestMaxAge: 3, maxZoneAtr: 1.5
  }
};

// ======================================================
// HELPERS
// ======================================================
function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const fmtPrice = (symbol, v) => (finite(v) === null ? "—" : Number(v).toFixed(String(symbol).startsWith("XAU") ? 2 : String(symbol).endsWith("JPY") ? 3 : 5));

const marketOf = (a) => a ? {
  condition: a.condition, dataCondition: a.dataCondition ?? a.condition, label: a.label, advice: a.advice, reasons: a.reasons,
  metrics: a.metrics, volatilityScore: a.volatilityScore, liquidityScore: a.liquidityScore, trendStrength: a.trendStrength
} : null;
const techOf = (t, ag) => (t?.ok ? {
  rsi: finite(t.rsi) === null ? null : Number(t.rsi.toFixed(1)), macdHist: t.macdHist, macdCross: t.macdCross, emaTrend: t.emaTrend,
  adx: finite(t.adx) === null ? null : Number(t.adx.toFixed(1)), trendStrength: t.trendStrength,
  patterns: (t.patterns ?? []).slice(0, 3), agreement: ag ?? null
} : null);

// Wilder ATR series -> current ATR vs its own median. Returns { state, ratio }.
export function volatilityRegime(candles) {
  const unknown = { state: "unknown", ratio: null };
  if (!Array.isArray(candles) || candles.length < VOL_ATR_PERIOD + VOL_MIN_SAMPLES + 1) return unknown;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = Number(candles[i].high), l = Number(candles[i].low), pc = Number(candles[i - 1].close);
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (!Number.isFinite(tr)) return unknown;
    trs.push(tr);
  }
  if (trs.length < VOL_ATR_PERIOD + VOL_MIN_SAMPLES) return unknown;
  let a = trs.slice(0, VOL_ATR_PERIOD).reduce((t, v) => t + v, 0) / VOL_ATR_PERIOD;
  const series = [a];
  for (let i = VOL_ATR_PERIOD; i < trs.length; i++) {
    a = (a * (VOL_ATR_PERIOD - 1) + trs[i]) / VOL_ATR_PERIOD;
    series.push(a);
  }
  const current = series[series.length - 1];
  const sorted = series.slice(-VOL_LOOKBACK).sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  if (!(median > 0) || !(current > 0)) return unknown;
  const ratio = current / median;
  const state = ratio >= VOL_EXTREME ? "extreme" : ratio >= VOL_HIGH ? "high" : ratio <= VOL_LOW ? "low" : "normal";
  return { state, ratio: Number(ratio.toFixed(2)) };
}

function stopBounds(mode, regime) {
  const calm = regime?.state === "low" || regime?.state === "normal";
  if (!calm) return { min: MIN_STOP_ATR, max: MAX_STOP_ATR };
  return { min: MIN_STOP_ATR_CALM, max: mode === "relaxed" ? RELAXED_MAX_STOP_ATR_CALM : MAX_STOP_ATR };
}

function getDistance(price, top, bottom) {
  if (price < bottom) return bottom - price;
  if (price > top) return price - top;
  return 0;
}

function toMs(timestamp) {
  let ts = Number(timestamp);
  if (Number.isFinite(ts) && ts > 0 && ts < 1e12) ts *= 1000; // seconds -> ms
  return Number.isFinite(ts) && ts > 0 ? ts : Date.now();
}

function zonedParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "numeric", minute: "numeric", hourCycle: "h23"
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { hour: Number(p.hour) % 24, minute: Number(p.minute), dateKey: `${p.year}-${p.month}-${p.day}` };
}

function addAnnotation(out, type, item, extra = {}) {
  if (!item) return;
  out.push({
    id: `${type}-${item.index ?? item.candleIndex ?? item.confirmIndex ?? item.time ?? out.length}`,
    type,
    time: item.time ?? null,
    index: item.index ?? item.candleIndex ?? item.confirmIndex ?? null,
    price: finite(item.price ?? item.level),
    top: finite(item.top ?? item.high),
    bottom: finite(item.bottom ?? item.low),
    direction: item.direction ?? null,
    label: type.replaceAll("_", " "),
    reason: item.why ?? "",
    ...extra
  });
}

// ======================================================
// MULTI-TIMEFRAME AGREEMENT (pure; used by evaluateSetup and decide)
// mtf = { h4: {timeframe, trend, status, error}, h1: {...} }
// status: "ok" | "stale" | "insufficient" | "unavailable" | "error"
// Returns { ok, agreement, reason, entryTimeframe, h4, h1, m15 }
// ======================================================
const mtfSide = (x, tf) => ({
  timeframe: x?.timeframe ?? tf,
  trend: x?.trend ?? null,
  status: x?.status ?? "unavailable",
  error: x?.error ?? null
});

export function evaluateMtf(mtf, m15Trend = null) {
  const h4 = mtfSide(mtf?.h4, PRIMARY_HTF);
  const h1 = mtfSide(mtf?.h1, CONFIRM_HTF);
  const out = {
    ok: false, agreement: "WAIT", reason: "", entryTimeframe: ENTRY_TF,
    h4, h1, m15: { trend: m15Trend ?? null }
  };

  for (const [label, side] of [["H4", h4], ["H1", h1]]) {
    if (side.status !== "ok") {
      const why = { stale: "data is stale", insufficient: "has too few valid closed candles", unavailable: "data is unavailable", error: "data failed to load" }[side.status] ?? `status is ${side.status}`;
      out.agreement = side.status === "stale" ? "STALE" : side.status === "insufficient" ? "INSUFFICIENT_DATA" : "DATA_UNAVAILABLE";
      out.reason = `${label} ${why}${side.error ? ` (${side.error})` : ""}. WAIT: no fallback to another timeframe.`;
      return out;
    }
    if (side.trend !== "bullish" && side.trend !== "bearish") {
      out.agreement = "NEUTRAL";
      out.reason = `${label} structure is ${side.trend || "neutral"}. WAIT.`;
      return out;
    }
  }
  if (h4.trend !== h1.trend) {
    out.agreement = "CONFLICT";
    out.reason = `H4 (${h4.trend}) and H1 (${h1.trend}) conflict. WAIT.`;
    return out;
  }
  if (m15Trend !== h4.trend) {
    out.agreement = "M15_CONFLICT";
    out.reason = `M15 trend (${m15Trend || "unknown"}) does not match H4/H1 (${h4.trend}). WAIT.`;
    return out;
  }
  out.ok = true;
  out.agreement = "ALIGNED";
  out.reason = `H4, H1 and M15 are all ${h4.trend}.`;
  return out;
}

// ======================================================
// CHART ANNOTATIONS
// ======================================================
export function buildChartAnnotations(analysis = {}, decision = null) {
  const annotations = [];

  for (const swing of analysis.swings ?? []) {
    addAnnotation(annotations, "SWING", swing, {
      label: swing.label ? `${swing.label} ${swing.type}` : `Swing ${swing.type}`
    });
  }
  for (const event of analysis.structureEvents ?? []) {
    addAnnotation(annotations, event.type, event, {
      label: `${event.type} ${event.direction}`,
      startTime: event.swingTime,
      startIndex: event.swingIndex
    });
  }
  for (const pool of analysis.liquidityPools ?? []) {
    addAnnotation(annotations, "LIQUIDITY", pool, {
      label: `${pool.kind} ${pool.side}-side liquidity`,
      formedIndex: pool.formedIndex,
      status: pool.status
    });
  }
  for (const sweep of analysis.sweeps ?? []) {
    addAnnotation(annotations, "LIQUIDITY_SWEEP", sweep, {
      label: `${sweep.side}-side liquidity swept`
    });
  }
  for (const ob of analysis.orderBlocks ?? []) {
    addAnnotation(annotations, "ORDER_BLOCK", ob, {
      label: `${ob.direction} order block`,
      startTime: ob.time,
      startIndex: ob.candleIndex,
      endIndex: ob.mitigatedIndex,
      status: ob.status
    });
  }
  for (const fvg of analysis.fvg ?? []) {
    addAnnotation(annotations, "FVG", fvg, {
      label: `${fvg.direction} fair value gap`,
      startTime: fvg.time,
      startIndex: fvg.index,
      endIndex: fvg.mitigatedIndex,
      status: fvg.status
    });
  }

  const range = analysis.dealingRange;
  if (range?.valid) {
    annotations.push({
      id: "DEALING_RANGE", type: "DEALING_RANGE", top: finite(range.high), bottom: finite(range.low), label: "Dealing Range", reason: range.why ?? ""
    });
    annotations.push({
      id: "EQUILIBRIUM", type: "EQUILIBRIUM", price: finite(range.equilibrium), label: "50% Equilibrium"
    });
  }

  const isSignal = decision?.decision === "BUY" || decision?.decision === "SELL";
  if ((isSignal || decision?.watch) && decision?.levels) {
    const levels = decision.levels;
    const entry = finite(levels.entry);
    const sl = finite(levels.stop_loss);
    const targets = levels.take_profit ?? [];
    const tps = [finite(targets[0]), finite(targets[1]), finite(targets[2])];
    const lastTp = [...tps].reverse().find(t => t !== null) ?? null;

    if (entry !== null && sl !== null) {
      annotations.push({
        id: "RISK_ZONE", type: "RISK_ZONE", top: Math.max(entry, sl), bottom: Math.min(entry, sl), label: "RISK ZONE", color: "#ef4444"
      });
      annotations.push({
        id: "ENTRY", type: "ENTRY", price: entry, label: `ENTRY ${entry}`, color: "#ffffff"
      });
      if (lastTp !== null) {
        annotations.push({
          id: "REWARD_ZONE", type: "REWARD_ZONE", top: Math.max(entry, lastTp), bottom: Math.min(entry, lastTp), label: "REWARD ZONE", color: "#22c55e"
        });
      }
      tps.forEach((target, i) => {
        if (target === null) return;
        annotations.push({
          id: `TP${i + 1}`, type: `TP${i + 1}`, price: target, label: `TP${i + 1} ${target}`, color: "#84cc16"
        });
      });
    }
  }
  return annotations;
}

// ======================================================
// SESSION DETECTION (DST-safe)
// ======================================================
export function getTradingSession(timestamp = Date.now()) {
  const ms = toMs(timestamp);
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "UNKNOWN";

  const day = date.getUTCDay();
  if (day === 0 || day === 6) return "WEEKEND";

  const london = zonedParts(ms, "Europe/London").hour;
  const ny = zonedParts(ms, "America/New_York").hour;

  if (london >= 8 && london < 11) return "LONDON_OPEN";
  if (ny >= 8 && ny < 11) return "NY_OPEN";
  if (london >= 11 && london < 16) return "LONDON_MID";
  if (ny >= 11 && ny < 14) return "NY_MID";
  if (london >= 0 && london < 8) return "ASIAN";
  return "OFF_HOURS";
}

// ======================================================
// SEQUENCE CHECK: sweep -> structure break -> order block from that move
// ======================================================
function findSequence(events, sweeps, blocks) {
  for (const block of blocks) {
    const event = events.find(e => e.index === finite(block.confirmIndex));
    if (!event) continue;
    const di = finite(block.displacementIndex) ?? finite(block.candleIndex);
    if (di === null) continue;
    const sweep = sweeps.find(sw => sw.index <= di && sw.index <= event.index);
    if (sweep) return { sweep, event, block };
  }
  return null;
}

// ======================================================
// STRUCTURAL TARGETS
// ======================================================
function collectObstacles(analysis, trend, entry, options) {
  const dir = trend === "bullish" ? 1 : -1;
  const zones = [];
  const liquidity = [];

  const push = (list, price, label) => {
    const p = finite(price);
    if (p === null) return;
    const distance = (p - entry) * dir;
    if (distance > 0) list.push({ price: p, distance, label });
  };

  for (const ob of analysis.orderBlocks ?? []) {
    if (ob.direction === trend || ob.status !== "unmitigated") continue;
    push(zones, trend === "bullish" ? ob.bottom : ob.top, "Opposing order block");
  }
  for (const lvl of options.htfLevels ?? []) {
    const price = typeof lvl === "object" ? lvl.price : lvl;
    push(zones, price, typeof lvl === "object" && lvl.label ? lvl.label : "HTF level");
  }
  for (const pool of analysis.liquidityPools ?? []) {
    if (pool.kind !== "equal" || pool.status !== "unswept") continue;
    push(liquidity, pool.level ?? pool.price, trend === "bullish" ? "Equal highs" : "Equal lows");
  }
  const lv = analysis.levels;
  if (USE_PREVIOUS_LEVELS && lv?.available) {
    for (const [name, o] of [["Previous day", lv.previousDay], ["Previous week", lv.previousWeek]]) {
      if (!o || o.complete !== true) continue;
      push(liquidity, trend === "bullish" ? o.high : o.low, `${name} ${trend === "bullish" ? "high" : "low"}`);
    }
  }
  const byDistance = (a, b) => a.distance - b.distance;
  return { zones: zones.sort(byDistance), liquidity: liquidity.sort(byDistance) };
}

// ======================================================
// CONFIRMATION CANDLE
// ======================================================
function checkConfirmation(trend, candle, prev, atr, profile) {
  const open = finite(candle?.open), close = finite(candle?.close);
  const high = finite(candle?.high), low = finite(candle?.low);
  if (open === null || close === null) return { ok: false, why: "no candle data" };

  const bullish = trend === "bullish";
  if (bullish ? !(close > open) : !(close < open)) return { ok: false, why: "candle is not in trade direction" };

  const body = Math.abs(close - open);
  if (body < atr * profile.minBodyATR) {
    return { ok: false, why: `body ${(body / atr).toFixed(2)} ATR is below ${profile.minBodyATR} ATR` };
  }
  if (!profile.strongConfirm) return { ok: true, why: "directional candle with solid body" };

  const range = high !== null && low !== null ? high - low : 0;
  let rejection = false;
  if (range > 0) {
    const wick = bullish ? Math.min(open, close) - low : high - Math.max(open, close);
    rejection = wick / range >= REJECTION_WICK_RATIO;
  }

  const pH = finite(prev?.high), pL = finite(prev?.low);
  const pO = finite(prev?.open), pC = finite(prev?.close);
  const breaksPrev = bullish ? (pH !== null && close > pH) : (pL !== null && close < pL);
  const engulfs = pO !== null && pC !== null && (bullish
    ? (pC < pO && close >= pO && open <= pC)
    : (pC > pO && close <= pO && open >= pC));

  if (breaksPrev || engulfs || rejection) {
    return { ok: true, why: breaksPrev ? "closed beyond prior candle" : engulfs ? "engulfing candle" : "rejection wick" };
  }
  return { ok: false, why: "no break of prior candle, engulfing, or rejection wick" };
}

// ======================================================
// SIZING + TRADE MANAGEMENT
// ======================================================
function buildSizing(risk, options, riskScale, targetCount) {
  const acct = options.account;
  let sizing = null;
  if (acct && finite(acct.balance) > 0) {
    const riskPercent = (finite(acct.riskPercent) ?? 1) * riskScale;
    const valuePerUnit = finite(acct.valuePerUnit) ?? 1;
    const riskAmount = (Number(acct.balance) * riskPercent) / 100;
    let size = riskAmount / (risk * valuePerUnit);
    const step = finite(acct.lotStep);
    if (step && step > 0) size = Math.floor(size / step) * step;
    sizing = { riskPercent, riskAmount, size };
  }
  const splits = { 1: [100], 2: [50, 50], 3: [50, 30, 20] }[Math.min(3, Math.max(1, targetCount))];
  const management = [
    ...splits.map((pct, i) => `Close ${pct}% at TP${i + 1}`),
    "Move stop to break-even once TP1 is hit"
  ];
  return { sizing, management };
}

// ======================================================
// MAIN SETUP EVALUATION ENGINE
// options: { mode, symbol, timeframe, timestamp, mtf, htfTrend (manual override), htfLevels,
//            lastCandle, prevCandle, account:{balance,riskPercent,valuePerUnit,lotStep} }
//
// `analysis`, `lastCandle`, `prevCandle` and ATR MUST come from the M15 candles.
// Entry, stop and targets are built only from that M15 analysis.
// ======================================================
export function evaluateSetup(analysis, currentPrice, options = {}) {
  const mode = options.mode === "relaxed" ? "relaxed" : "strict";
  const P = PROFILES[mode];
  const price = finite(currentPrice);
  const atr = finite(analysis?.atr?.value);
  const trend = String(analysis?.trend ?? "").toLowerCase();

  const scores = {
    htf: 0, liquidity: 0, structure: 0, fvg_ob: 0,
    supply_demand: 0, premium_discount: 0, session: 0
  };
  const result = {
    decision: "NO_TRADE", direction: null, watch: false, score: 0, maxScore: 100, confidence: 0, quality: null,
    tier: mode.toUpperCase(), breakdown: scores, is_sd: false, confidenceLabel: "Insufficient evidence",
    reasons: [], confluence: [], evidence: [], candidateZone: null, levels: null,
    entryStatus: "NOT_CONFIRMED", session: null, setupKey: null, management: null, sizing: null,
    market: null, technical: null, explanation: [], sessionInfo: null, volatility: null,
    entryTimeframe: ENTRY_TF, mtf: null
  };
  let caution = false;
  const cautionNotes = [];

  // 0. ENTRY TIMEFRAME GATE: only M15 may produce executable signals (H1/H4 are context only).
  //    When no timeframe is passed (direct calls) the caller is responsible for passing M15 analysis.
  if (options.timeframe && options.timeframe !== ENTRY_TF) {
    result.reasons.push(`${options.timeframe} is a context timeframe. Executable entries come from ${ENTRY_TF} only.`);
    return result;
  }

  if (price === null || price <= 0 || atr === null || atr <= 0) {
    result.reasons.push("Invalid price or ATR."); return result;
  }
  if (!["bullish", "bearish"].includes(trend)) {
    result.reasons.push(`Market structure is ${trend || "unknown"}.`); return result;
  }

  result.direction = trend === "bullish" ? "BUY" : "SELL";

  const lastIndex = Number(analysis.candlesAnalysed) - 1;
  if (!Number.isFinite(lastIndex) || lastIndex < 0) {
    result.reasons.push("Invalid analysis: candlesAnalysed missing."); return result;
  }

  // 1. SESSION
  const tsNow = options.timestamp ?? analysis.latestCandleTime ?? Date.now();
  const session = getTradingSession(tsNow);
  result.session = session;
  const sc = sessionContext(tsNow, options.symbol);
  result.sessionInfo = { headline: sc.label, active: sc.active, overlap: sc.summary.overlap?.key ?? null, relevance: sc.relevance };
  if (!sc.tradable) {
    result.reasons.push(`Rejected: no suitable session is open (${sc.label}).`);
    return result;
  }
  const isOpen = session === "LONDON_OPEN" || session === "NY_OPEN";
  scores.session = isOpen ? 10 : 5;
  result.confluence.push(sc.summary.overlap ? sc.summary.overlap.name : session.replaceAll("_", " "));

  // 1b. MARKET ACTIVITY
  const act = options.activity;
  if (act) {
    result.market = marketOf(act);
    if ((act.dataCondition ?? act.condition) === "DEAD_ZONE") {
      result.reasons.push(`Rejected: DEAD ZONE DETECTED. ${act.reasons.slice(0, 2).join(" ")} Wait for better conditions.`);
      return result;
    }
    if ((act.dataCondition ?? act.condition) === "LOW_ACTIVITY") {
      if (options.blockLowActivity) { result.reasons.push("Rejected: LOW ACTIVITY and you chose to block low-activity signals."); return result; }
      caution = true; cautionNotes.push("Low market activity: half risk");
    }
    if (act.condition === "NEWS_VOLATILITY") { caution = true; cautionNotes.push("High-impact news is close: half risk"); }
  }

  // 1c. VOLATILITY REGIME
  const regime = options.volRegime ?? null;
  const bounds = stopBounds(mode, regime);
  result.volatility = regime ? { ...regime, minStopAtr: bounds.min, maxStopAtr: bounds.max } : null;
  if (regime?.state === "extreme") { caution = true; cautionNotes.push("Extreme volatility: half risk, no ATR relaxation"); }

  // 2. MULTI-TIMEFRAME ALIGNMENT (mandatory in BOTH tiers, never bypassed)
  //    H4 and H1 must each be fresh, sufficient, directional and agree with each other and with M15.
  //    options.htfTrend is an explicit manual override (applies to both H4 and H1); it is never used implicitly.
  const manual = String(options.htfTrend ?? "").toLowerCase();
  const mtfInput = options.mtf ?? (manual
    ? { h4: { timeframe: "manual", trend: manual, status: "ok" }, h1: { timeframe: "manual", trend: manual, status: "ok" } }
    : null);
  const mtfCheck = evaluateMtf(mtfInput, trend);
  result.mtf = mtfCheck;
  if (!mtfCheck.ok) {
    result.reasons.push(`Rejected: ${mtfCheck.reason}`);
    return result;
  }
  const htfTrend = mtfCheck.h4.trend;
  scores.htf = 20;
  result.confluence.push(`${trend.toUpperCase()} Trend + H4/H1 aligned`);

  // 2b. INDICATORS
  const tech = options.technical;
  let agreement = null;
  if (tech?.ok) {
    agreement = technicalAgreement(tech, trend);
    result.technical = techOf(tech, agreement);
    if (agreement.oppose >= 3) {
      result.reasons.push(`Rejected: moving averages, MACD and RSI all point against a ${result.direction}.`);
      return result;
    }
    if (agreement.oppose === 2) { caution = true; cautionNotes.push("Two of three indicators disagree: half risk"); }
    result.confluence.push(`Indicators: ${agreement.agree} agree, ${agreement.oppose} oppose`);
  }

  // 3. COLLECT CANDIDATES
  const recentEvents = [...(analysis.structureEvents ?? [])]
    .filter(e => {
      const i = finite(e.index);
      return e.direction === trend && i !== null && lastIndex - i >= 0 && lastIndex - i <= MAX_EVENT_AGE;
    })
    .sort((a, b) => b.index - a.index);
  if (!recentEvents.length) {
    result.reasons.push("Rejected: no recent BOS/CHoCH in the trade direction.");
    return result;
  }

  const recentSweeps = [...(analysis.sweeps ?? [])]
    .filter(s => {
      const i = finite(s.index);
      return s.direction === trend && i !== null && lastIndex - i >= 0 && lastIndex - i <= MAX_SWEEP_AGE;
    })
    .sort((a, b) => b.index - a.index);
  if (!recentSweeps.length && P.requireSweep) {
    result.reasons.push("Rejected: no recent liquidity sweep in the trade direction.");
    return result;
  }

  const validBlocks = (analysis.orderBlocks ?? [])
    .filter(ob => {
      if (ob.direction !== trend) return false;
      const touchedAt = ob.status === "mitigated" ? finite(ob.mitigatedIndex) : null;
      const freshTouch = touchedAt !== null && lastIndex - touchedAt >= 0 && lastIndex - touchedAt <= P.retestMaxAge;
      if (ob.status !== "unmitigated" && !freshTouch) return false;
      const top = finite(ob.top), bottom = finite(ob.bottom);
      if (top === null || bottom === null || top <= bottom) return false;
      if (trend === "bullish" && price < bottom) return false;
      if (trend === "bearish" && price > top) return false;
      // do not chase: price must still be within reach of the zone
      return getDistance(price, top, bottom) <= atr * P.maxZoneAtr;
    })
    .sort((a, b) =>
      getDistance(price, Number(a.top), Number(a.bottom)) - getDistance(price, Number(b.top), Number(b.bottom)));
  if (!validBlocks.length) {
    result.reasons.push("Rejected: no fresh unmitigated order block near price.");
    return result;
  }

  // 4. SEQUENCE
  let block = validBlocks[0];
  let event = recentEvents.find(e => e.index === finite(block.confirmIndex)) ?? recentEvents[0];
  let sweep = recentSweeps[0] ?? null;
  if (P.requireSequence) {
    const seq = findSequence(recentEvents, recentSweeps, validBlocks);
    if (!seq) {
      result.reasons.push("Rejected: events out of order (need sweep, then BOS/CHoCH, then order block).");
      return result;
    }
    ({ event, sweep, block } = seq);
    result.confluence.push("Sweep > Structure > OB sequence");
  }

  scores.structure = 20;
  result.confluence.push(`${event.type} Confirmed`);
  if (sweep) {
    scores.liquidity = 20;
    result.confluence.push("Liquidity Sweep");
  }

  const blockTop = Number(block.top);
  const blockBottom = Number(block.bottom);
  let obScore = 10;
  result.confluence.push("Order Block");
  result.setupKey = `${options.symbol ?? "?"}:${options.timeframe ?? "?"}:${result.direction}:${block.time ?? block.candleIndex ?? `${blockBottom}-${blockTop}`}`;

  // 5. FVG (bonus)
  const obStart = finite(block.candleIndex);
  const obMoveEnd = (finite(block.confirmIndex) ?? lastIndex) + 2;
  const relevantFvg = (analysis.fvg ?? []).find(fvg => {
    if (fvg.direction !== trend) return false;
    const fi = finite(fvg.index);
    if (fi === null || obStart === null || fi < obStart || fi > obMoveEnd) return false;
    if (fvg.status === "filled") {
      const filledAt = finite(fvg.mitigatedIndex);
      return filledAt !== null && lastIndex - filledAt >= 0 && lastIndex - filledAt <= P.retestMaxAge;
    }
    return true;
  });
  if (relevantFvg) { obScore += 5; result.confluence.push("Fair Value Gap"); }
  scores.fvg_ob = obScore;

  // 6. SUPPLY & DEMAND (bonus)
  const swingPoolStatus = new Map();
  for (const pool of analysis.liquidityPools ?? []) {
    if (pool.kind === "swing" && finite(pool.swingIndex) !== null) swingPoolStatus.set(pool.swingIndex, pool.status);
  }
  const validSD = (analysis.swings ?? []).slice(-5).find(sw => {
    const swingPrice = finite(sw.price);
    if (swingPrice === null) return false;
    if (!(sw.unmitigated === true || swingPoolStatus.get(sw.index) === "unswept")) return false;
    if (trend === "bullish" && sw.type === "low") return Math.abs(price - swingPrice) <= atr;
    if (trend === "bearish" && sw.type === "high") return Math.abs(price - swingPrice) <= atr;
    return false;
  });
  if (validSD) {
    scores.supply_demand = 5;
    result.is_sd = true;
    result.confluence.push(trend === "bullish" ? "Demand Zone" : "Supply Zone");
  }

  // 7. PREMIUM / DISCOUNT (mandatory)
  const range = analysis.dealingRange;
  const equilibrium = finite(range?.equilibrium);
  if (!range?.valid || equilibrium === null) {
    result.reasons.push(`Rejected: no valid dealing range (${range?.reason ?? "unavailable"}).`);
    return result;
  }
  if ((trend === "bullish" && price > equilibrium) || (trend === "bearish" && price < equilibrium)) {
    result.reasons.push(`Rejected: price is in the ${trend === "bullish" ? "premium" : "discount"} half of the range.`);
    return result;
  }
  scores.premium_discount = 10;
  result.confluence.push(trend === "bullish" ? "Discount Zone" : "Premium Zone");

  // 8. SCORE
  result.score = Object.values(scores).reduce((t, v) => t + v, 0);
  if (result.score < P.minScore) {
    result.reasons.push(`Score ${result.score}/100 is below the ${mode} minimum of ${P.minScore}.`);
    return result;
  }

  // 9. ENTRY, STOP (all from M15 analysis)
  result.candidateZone = { top: blockTop, bottom: blockBottom, orderBlockTime: block.time, status: block.status };
  const insideZone = price >= blockBottom && price <= blockTop;
  const retested = block.status === "mitigated";
  const atZone = insideZone || retested;
  if (retested) result.confluence.push("Order block retest");
  const entry = atZone ? price : (trend === "bullish" ? blockTop : blockBottom);

  const buffer = atr * STOP_BUFFER_ATR;
  const structuralSL = trend === "bullish" ? blockBottom - buffer : blockTop + buffer;
  const minimumDistance = atr * bounds.min;
  const stopLoss = trend === "bullish"
    ? Math.min(structuralSL, entry - minimumDistance)
    : Math.max(structuralSL, entry + minimumDistance);

  const risk = Math.abs(entry - stopLoss);
  if (!Number.isFinite(risk) || risk <= 0) {
    result.reasons.push("Invalid structural stop-loss."); return result;
  }
  if (risk > atr * bounds.max) {
    result.reasons.push(`Rejected: stop is ${(risk / atr).toFixed(1)} ATR, wider than the ${bounds.max} ATR limit.`);
    return result;
  }

  // 10. STRUCTURAL TARGETS
  const dir = trend === "bullish" ? 1 : -1;
  const obstacles = collectObstacles(analysis, trend, entry, options);
  const tp1Distance = risk * TP_R_MULTIPLES[0];

  const nearestZone = obstacles.zones[0];
  if (P.rejectOnOpposingZone && nearestZone && nearestZone.distance < tp1Distance) {
    result.reasons.push(`Rejected: ${nearestZone.label} at ${nearestZone.price} sits between entry and TP1.`);
    return result;
  }

  const nearestAny = [...obstacles.zones, ...obstacles.liquidity].sort((a, b) => a.distance - b.distance)[0];
  const reach = nearestAny ? nearestAny.distance - atr * TARGET_BUFFER_ATR : Infinity;
  if (reach < risk * MIN_TP1_R) {
    result.reasons.push(`Rejected: nearest obstacle (${nearestAny.label}) leaves less than ${MIN_TP1_R}R to TP1.`);
    return result;
  }

  const takeProfit = [];
  const minGap = risk * 0.5;
  for (const r of TP_R_MULTIPLES) {
    const d = Math.min(risk * r, reach);
    const tp = entry + dir * d;
    const prev = takeProfit[takeProfit.length - 1];
    if (prev === undefined || Math.abs(tp - prev) >= minGap) takeProfit.push(tp);
  }
  if (reach < risk * TP_R_MULTIPLES[2]) {
    result.confluence.push(`TPs capped at ${nearestAny.label}`);
  }

  result.levels = { entry, stop_loss: stopLoss, take_profit: takeProfit, risk };

  const dispCandle = (analysis.displacement ?? []).find(x => x.index === block.displacementIndex);
  result.evidence = {
    event: event ? { type: event.type, direction: event.direction, time: event.time, level: finite(event.level), swingTime: event.swingTime ?? null } : null,
    sweep: sweep ? { time: sweep.time, level: finite(sweep.level), side: sweep.side, kind: sweep.kind } : null,
    displacement: dispCandle ? { time: dispCandle.time } : null,
    block: { time: block.time, top: blockTop, bottom: blockBottom, status: block.status },
    fvg: relevantFvg ? { top: finite(relevantFvg.top), bottom: finite(relevantFvg.bottom), time: relevantFvg.time } : null,
    range: { high: finite(range.high), low: finite(range.low), equilibrium, zone: range.zone ?? null },
    swingZone: validSD ? { price: finite(validSD.price), type: validSD.type, time: validSD.time ?? null } : null,
    cap: nearestAny && reach < risk * TP_R_MULTIPLES[2] ? { label: nearestAny.label, price: nearestAny.price } : null,
    atr
  };

  const ordered = takeProfit.every((tp, i) =>
    (trend === "bullish" ? tp > (i ? takeProfit[i - 1] : entry) : tp < (i ? takeProfit[i - 1] : entry)));
  const sideOk = trend === "bullish" ? stopLoss < entry : stopLoss > entry;
  if (!ordered || !sideOk) {
    result.reasons.push(`Invalid ${result.direction} price structure.`); return result;
  }

  const ev = result.evidence, ex = [];
  ex.push(`H4 ${mtfCheck.h4.trend}, H1 ${mtfCheck.h1.trend}, M15 ${trend}: all aligned`);
  if (ev?.event) ex.push(`${ev.event.type === "CHOCH" ? "Change of character" : "Break of structure"} ${trend === "bullish" ? "up" : "down"} through ${fmtPrice(options.symbol, ev.event.level)}`);
  if (ev?.sweep) ex.push(`Liquidity sweep at ${fmtPrice(options.symbol, ev.sweep.level)} before the move`);
  ex.push(`Order block ${fmtPrice(options.symbol, blockBottom)} to ${fmtPrice(options.symbol, blockTop)} ${retested ? "has been retested" : "is still ahead of price"}`);
  if (ev?.fvg) ex.push("Fair value gap formed in the same move");
  ex.push(`Price is in the ${trend === "bullish" ? "discount" : "premium"} half of the range`);
  ex.push(`Higher timeframes (H4 and H1, ${htfTrend}) agree`);
  for (const d of agreement?.details ?? []) ex.push(`${d.state === "agree" ? "Agrees: " : d.state === "oppose" ? "Against: " : ""}${d.text}`);
  if (tech?.patterns?.length) ex.push(`Candle pattern: ${tech.patterns.map((x) => x.name).slice(0, 2).join(", ")}`);
  if (regime && regime.state !== "unknown") ex.push(`Volatility: ${regime.state} (${regime.ratio}x this pair's normal ATR)`);
  ex.push(`Session: ${sc.label}`);
  if (act) ex.push(`Market condition: ${act.label}`);
  for (const n of cautionNotes) ex.push(n);
  result.explanation = ex;

  const plan = buildSizing(risk, options, Math.min(P.riskScale, caution ? 0.5 : 1), takeProfit.length);
  result.sizing = plan.sizing;
  result.management = plan.management;

  // 11. ENTRY CONFIRMATION (M15 candles)
  if (!atZone) {
    result.watch = true;
    result.entryStatus = "WAITING_FOR_RETEST";
    result.confidenceLabel = "Setup forming";
    result.reasons.push("Setup forming: waiting for price to retest the order block.");
    return result;
  }

  const conf = checkConfirmation(trend, options.lastCandle, options.prevCandle, atr, P);
  if (!conf.ok) {
    result.watch = true;
    result.entryStatus = "WAITING_FOR_CONFIRMATION";
    result.confidenceLabel = "Setup forming";
    result.reasons.push(`In the order block, waiting for a stronger confirming candle (${conf.why}).`);
    return result;
  }

  result.entryStatus = "CONFIRMED_ENTRY";
  result.decision = result.direction;
  result.confidence = result.score;
  if (mode === "strict" && !caution) {
    result.quality = result.score >= 100 ? "HIGH" : "GOOD";
    result.confidenceLabel = result.score >= 100 ? "High Quality Setup" : "Good Setup";
  } else if (mode === "strict") {
    result.quality = "B-GRADE";
    result.confidenceLabel = "Cautious setup (reduced risk)";
  } else {
    result.quality = "B-GRADE";
    result.confidenceLabel = "Lower-confidence setup (reduced risk)";
  }
  result.reasons.push(`Filters passed (${mode}); entry confirmed on ${ENTRY_TF}: ${conf.why}.`);
  return result;
}

// ======================================================
// SIGNAL LIFECYCLE + DAILY QUOTA TRACKER
// ======================================================
export class SignalTracker {
  constructor(state = {}) {
    this.watches = new Map(Object.entries(state.watches ?? {}));
    this.dead = new Map(Object.entries(state.dead ?? {}));
    this.fired = new Map(Object.entries(state.fired ?? {}));
    this.daily = new Map(Object.entries(state.daily ?? {}));
  }

  snapshot(now = Date.now()) {
    const keep = map => Object.fromEntries([...map].filter(([, t]) => now - Number(t) < 2 * 86400000));
    const days = [...this.daily].slice(-7);
    return {
      watches: keep(this.watches), dead: keep(this.dead),
      fired: keep(this.fired), daily: Object.fromEntries(days)
    };
  }

  dayKey(ms) { return zonedParts(ms, DAY_TIME_ZONE).dateKey; }

  quota(timestamp) {
    const ms = toMs(timestamp);
    const count = Number(this.daily.get(this.dayKey(ms)) ?? 0);
    const day = new Date(ms).getUTCDay();
    const weekday = day !== 0 && day !== 6;

    return {
      date: this.dayKey(ms),
      count,
      target: MIN_DAILY_SIGNALS,
      met: count >= MIN_DAILY_SIGNALS,
      relaxedUnlocked: weekday && count < MIN_DAILY_SIGNALS
    };
  }

  review(result, ctx = {}) {
    const key = result.setupKey;
    if (!key) return result;
    const now = toMs(ctx.timestamp);
    const candleMs = finite(ctx.candleMs) ?? DEFAULT_CANDLE_MS;
    const kill = reason => {
      result.decision = "NO_TRADE"; result.watch = false; result.entryStatus = "NOT_CONFIRMED";
      result.confidenceLabel = "Insufficient evidence"; result.reasons.push(reason); return result;
    };

    const firedAt = Number(this.fired.get(key));
    if (Number.isFinite(firedAt) && now - firedAt < COOLDOWN_CANDLES * candleMs) {
      return kill("Cooldown: this order block already produced a signal.");
    }
    const deadAt = Number(this.dead.get(key));
    if (Number.isFinite(deadAt) && now - deadAt < COOLDOWN_CANDLES * candleMs) {
      return kill("Setup was expired or invalidated earlier; on cooldown.");
    }

    const isSignal = result.decision === "BUY" || result.decision === "SELL";
    if (isSignal) {
      this.fired.set(key, now);
      this.watches.delete(key);
      const dk = this.dayKey(now);
      this.daily.set(dk, Number(this.daily.get(dk) ?? 0) + 1);
      return result;
    }

    if (result.watch) {
      const close = finite(ctx.lastCandle?.close);
      const sl = finite(result.levels?.stop_loss);
      if (close !== null && sl !== null &&
          (result.direction === "BUY" ? close < sl : close > sl)) {
        this.watches.delete(key); this.dead.set(key, now);
        return kill("Invalidated: price closed through the stop zone before entry.");
      }
      const since = Number(this.watches.get(key));
      if (!Number.isFinite(since)) {
        this.watches.set(key, now);
      } else if (now - since > WATCH_EXPIRY_CANDLES * candleMs) {
        this.watches.delete(key); this.dead.set(key, now);
        return kill(`Expired: no entry within ${WATCH_EXPIRY_CANDLES} candles.`);
      }
    }
    return result;
  }
}

// ======================================================
// TOP-LEVEL ENTRY POINT (strict first, relaxed top-up; never bypasses MTF rules)
// ======================================================
export function evaluateWithQuota(analysis, currentPrice, options = {}, tracker = new SignalTracker()) {
  const ctx = {
    timestamp: options.timestamp ?? analysis?.latestCandleTime ?? Date.now(),
    candleMs: options.candleMs, lastCandle: options.lastCandle
  };
  const isSignal = r => r.decision === "BUY" || r.decision === "SELL";

  const strict = tracker.review(evaluateSetup(analysis, currentPrice, { ...options, mode: "strict" }), ctx);
  if (isSignal(strict)) { strict.quota = tracker.quota(ctx.timestamp); return strict; }

  const q = tracker.quota(ctx.timestamp);
  if (q.relaxedUnlocked) {
    const relaxed = tracker.review(evaluateSetup(analysis, currentPrice, { ...options, mode: "relaxed" }), ctx);
    if (isSignal(relaxed)) {
      relaxed.reasons.push(`Relaxed tier used to work toward the daily target (${q.count + 1}/${q.target}).`);
      relaxed.quota = tracker.quota(ctx.timestamp);
      return relaxed;
    }
    if (relaxed.watch && !strict.watch) { relaxed.quota = q; return relaxed; }
  }

  strict.quota = q;
  if (!q.met) {
    strict.reasons.push(`Daily quota ${q.count}/${q.target}: no setup met the criteria, so no trade was forced.`);
  }
  return strict;
}


// ######################################################
// PART 2: DATA, MULTI-TIMEFRAME ANALYSIS AND ALL-PAIRS SCANNER
// ######################################################
export const ENGINE_VERSION = "5.0.0";
export const DEFAULT_CANDLE_LIMIT = 300;
const MIN_CLOSED_CANDLES = 30;       // M15 minimum
const MIN_HTF_CANDLES = 50;          // H4 / H1 minimum closed candles
const HTF_CANDLE_LIMIT = DEFAULT_CANDLE_LIMIT;
const SCAN_CONCURRENCY = 4;
const MAX_CURRENCY_EXPOSURE = 2;

const TF_MS = { M5: 5 * 60e3, M15: 15 * 60e3, M30: 30 * 60e3, H1: 60 * 60e3, H4: 4 * 60 * 60e3 };

// ======================================================
// HELPERS
// ======================================================
function jsonSafe(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value, (_k, item) =>
      (typeof item === "number" && !Number.isFinite(item)) ? null : item));
  } catch { return null; }
}

export function getClosedCandles(candles) {
  if (!Array.isArray(candles)) return [];
  return candles
    .filter(c => c && c.closed === true)
    .filter(c => ["time", "open", "high", "low", "close"].every(k => Number.isFinite(Number(c[k]))))
    .filter(c => {
      const o = Number(c.open), h = Number(c.high), l = Number(c.low), cl = Number(c.close);
      return h >= Math.max(o, cl, l) && l <= Math.min(o, cl, h) && l > 0;
    })
    .sort((a, b) => Number(a.time) - Number(b.time));
}

function summarizeCandle(c) {
  if (!c) return null;
  return {
    time: Math.floor(Number(c.time) / 1000),
    iso: c.iso || new Date(Number(c.time)).toISOString(),
    open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close),
    volume: Number(c.tickVolume ?? c.volume ?? 0)
  };
}

const ohlc = c => c ? ({ open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close) }) : null;

function getQuality(market, closed) {
  const s = market.quality || {};
  return {
    received: Number(s.received ?? market.candles?.length ?? 0),
    accepted: Number(s.accepted ?? closed.length),
    closedAccepted: closed.length,
    rejectedCount: Number(s.rejectedCount ?? 0),
    rejected: jsonSafe(s.rejected ?? []),
    duplicatesRemoved: Number(s.duplicatesRemoved ?? 0),
    gaps: jsonSafe(s.gaps ?? []),
    unexpectedGaps: jsonSafe(s.unexpectedGaps ?? []),
    warnings: jsonSafe(s.warnings ?? [])
  };
}

function buildErrorResult({ symbol, timeframe, message, startedAt, extra = {} }) {
  return {
    ok: false, engineVersion: ENGINE_VERSION, status: "DATA_ERROR", symbol, timeframe,
    error: message, processingMs: Date.now() - startedAt, ...extra
  };
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

function errText(e, fallback) {
  if (!e) return fallback;
  if (typeof e === "string") return e;
  return [e.code, e.message].filter(Boolean).join(": ") || fallback;
}

// One market-data request per symbol/timeframe per run.
export function fetchMarketCached(env, symbol, tf, limit, cache) {
  if (!cache) return getMarketData(env, symbol, tf, limit);
  const key = `${symbol}:${tf}:${limit}`;
  if (!cache.has(key)) {
    cache.set(key, Promise.resolve(getMarketData(env, symbol, tf, limit))
      .catch(e => ({ ok: false, error: e?.message || "fetch failed" })));
  }
  return cache.get(key);
}

// Currency exposure
function exposureDelta(symbol, direction) {
  const base = symbol.slice(0, 3), quote = symbol.slice(3, 6);
  const s = direction === "BUY" ? 1 : -1;
  return { [base]: s, [quote]: -s };
}
function exposureBlocked(exposure, symbol, direction) {
  const delta = exposureDelta(symbol, direction);
  for (const [ccy, d] of Object.entries(delta)) {
    if (Math.abs((exposure[ccy] ?? 0) + d) > MAX_CURRENCY_EXPOSURE) return ccy;
  }
  return null;
}
function addExposure(exposure, symbol, direction) {
  for (const [ccy, d] of Object.entries(exposureDelta(symbol, direction))) {
    exposure[ccy] = (exposure[ccy] ?? 0) + d;
  }
}

// ======================================================
// HIGHER-TIMEFRAME LOADER (H4 / H1)
// Verifies the data really is that timeframe (candle spacing check) so another
// timeframe can never be silently substituted. Never fabricates candles.
// Returns { timeframe, trend, status, error } with status:
//   "ok" | "stale" | "insufficient" | "unavailable" | "error"
// ======================================================
function checkCadence(candles, tf) {
  const expected = TF_MS[tf];
  if (!expected) return { ok: false, why: `unknown candle length for ${tf}` };
  const times = candles.slice(-21).map(c => { let t = Number(c.time); if (t < 1e12) t *= 1000; return t; });
  const diffs = [];
  for (let i = 1; i < times.length; i++) diffs.push(times[i] - times[i - 1]);
  if (!diffs.length) return { ok: false, why: "not enough candles to verify spacing" };
  diffs.sort((a, b) => a - b);
  const median = diffs[Math.floor(diffs.length / 2)];
  const ok = median >= expected * 0.9 && median <= expected * 1.1;
  return ok ? { ok: true } : { ok: false, why: `candle spacing is ${Math.round(median / 60000)} min, expected ${Math.round(expected / 60000)} min` };
}

async function loadHtf(env, symbolKey, htfKey, cache, marketCache) {
  const cacheKey = `${symbolKey}:${htfKey}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey);

  const job = (async () => {
    const res = (status, trend = null, error = null) => ({ timeframe: htfKey, trend, status, error });
    if (!TIMEFRAMES[htfKey]) return res("unavailable", null, `${htfKey} is not configured in TIMEFRAMES.`);
    try {
      const m = await fetchMarketCached(env, symbolKey, htfKey, HTF_CANDLE_LIMIT, marketCache);
      if (!m || m.ok !== true) return res("unavailable", null, errText(m?.error, `${htfKey} data unavailable.`));

      const closed = getClosedCandles(m.candles);
      if (closed.length < MIN_HTF_CANDLES) return res("insufficient", null, `Only ${closed.length} valid closed ${htfKey} candles (need ${MIN_HTF_CANDLES}).`);

      const cadence = checkCadence(closed, htfKey);
      if (!cadence.ok) return res("error", null, `Data is not genuine ${htfKey}: ${cadence.why}.`);

      const fresh = assessFreshness(Array.isArray(m.candles) && m.candles.length ? m.candles : closed, htfKey, Date.now());
      if (fresh?.status === "stale") return res("stale", null, `Newest ${htfKey} candle is too old.`);

      const a = analyze(closed, htfKey);
      if (!a || a.ok !== true) return res("error", null, `${htfKey} analysis failed.`);
      const trend = String(a.trend ?? "").toLowerCase() || null;
      return res("ok", trend, null);
    } catch (e) {
      return res("error", null, e?.message || `${htfKey} fetch failed.`);
    }
  })();
  cache?.set(cacheKey, job);
  return job;
}

// Loads H4 and H1 together (shares caches, so repeated pairs/timeframes cost no extra requests)
async function loadMtf(env, symbolKey, htfCache, marketCache) {
  const [h4, h1] = await Promise.all([
    loadHtf(env, symbolKey, PRIMARY_HTF, htfCache, marketCache),
    loadHtf(env, symbolKey, CONFIRM_HTF, htfCache, marketCache)
  ]);
  return { h4, h1 };
}

const manualMtf = trend => ({
  h4: { timeframe: "manual", trend, status: "ok", error: null },
  h1: { timeframe: "manual", trend, status: "ok", error: null }
});

// Legacy single-value view of the multi-timeframe result (kept for API compatibility)
const legacyHtf = mtf => {
  const c = evaluateMtf(mtf, mtf?.h4?.trend ?? null);
  return { timeframe: `${PRIMARY_HTF}+${CONFIRM_HTF}`, trend: c.ok ? c.h4.trend : null, error: c.ok ? null : c.reason };
};

// ======================================================
// STEP 1: PREPARE (fetch + analyse; no decision yet)
// ======================================================
async function prepare(env, symbolKey, tfKey, options = {}) {
  const startedAt = Date.now();
  const fail = (message, extra) => ({ ok: false, result: buildErrorResult({ symbol: symbolKey, timeframe: tfKey, message, startedAt, extra }) });

  if (!SYMBOLS[symbolKey]) return fail(`Unsupported symbol: ${symbolKey}`);
  if (!TIMEFRAMES[tfKey]) return fail(`Unsupported timeframe: ${tfKey}`);

  const req = Number(options.limit);
  const limit = Number.isInteger(req) ? Math.max(50, Math.min(req, 500)) : DEFAULT_CANDLE_LIMIT;

  try {
    const market = await fetchMarketCached(env, symbolKey, tfKey, limit, options.marketCache);
    if (!market || market.ok !== true) {
      return fail(errText(market?.error, "Market data provider returned no valid data."), { provider: market?.provider ?? "unknown" });
    }

    const closedCandles = getClosedCandles(market.candles);
    const quality = getQuality(market, closedCandles);
    const freshness = assessFreshness(Array.isArray(market.candles) && market.candles.length ? market.candles : closedCandles, tfKey, Date.now());
    const chartCandles = closedCandles.map(summarizeCandle);

    const marketSummary = {
      provider: market.provider ?? "unknown", symbol: symbolKey, timeframe: tfKey,
      interval: market.interval ?? TIMEFRAMES[tfKey].interval,
      fetchedAt: market.fetchedAt ?? new Date().toISOString(),
      cached: Boolean(market.cached),
      candleCount: Array.isArray(market.candles) ? market.candles.length : 0,
      closedCandleCount: closedCandles.length,
      latestClosedCandle: chartCandles.at(-1) ?? null,
      currentPrice: chartCandles.at(-1)?.close ?? null,
      candles: chartCandles, quality, freshness
    };

    if (closedCandles.length < MIN_CLOSED_CANDLES) {
      return {
        ok: false,
        result: {
          ok: false, engineVersion: ENGINE_VERSION, status: "INSUFFICIENT_DATA",
          symbol: symbolKey, symbolName: SYMBOLS[symbolKey].name, timeframe: tfKey, market: marketSummary,
          signal: {
            decision: "NO_TRADE", direction: null, watch: false, score: 0, maxScore: null,
            confidenceLabel: "INSUFFICIENT_DATA", entryTimeframe: ENTRY_TF,
            reasons: [`Only ${closedCandles.length} valid closed candles are available.`, `At least ${MIN_CLOSED_CANDLES} are required.`],
            evidence: [], candidateZone: null, levels: null, entryStatus: "NOT_EVALUATED"
          },
          analysis: null, annotations: [], processingMs: Date.now() - startedAt
        }
      };
    }

    const analysis = analyze(closedCandles, tfKey);
    if (!analysis || analysis.ok !== true) {
      return fail(analysis?.error || "SMC analysis failed.", { market: marketSummary, analysis: jsonSafe(analysis) });
    }

    // H4 + H1 only matter for entry-timeframe (M15) evaluation.
    let mtf = null;
    if (tfKey === ENTRY_TF) {
      if (options.htfTrend) {
        mtf = manualMtf(String(options.htfTrend).toLowerCase());
      } else if (!options.deferHtf) {
        mtf = await loadMtf(env, symbolKey, options.htfCache, options.marketCache);
      }
    }

    return { ok: true, ctx: { symbolKey, tfKey, startedAt, market, marketSummary, closedCandles, chartCandles, analysis, mtf, htf: legacyHtf(mtf) } };
  } catch (error) {
    console.error("SKY AI PREPARE ERROR", { symbol: symbolKey, timeframe: tfKey, message: error?.message });
    return fail(error?.message || "Unexpected signal engine error.");
  }
}

// ======================================================
// STEP 2: DECIDE
// opts: { mode, tracker, activeSymbols, exposure, htfLevels, account, timestamp }
// ======================================================
function decide(ctx, opts = {}) {
  const { symbolKey, tfKey, startedAt, market, marketSummary, closedCandles, chartCandles, analysis, mtf } = ctx;
  const mode = opts.mode === "relaxed" ? "relaxed" : "strict";
  const tracker = opts.tracker ?? new SignalTracker();

  if (opts.activeSymbols?.includes(symbolKey)) {
    return {
      ok: false, engineVersion: ENGINE_VERSION, status: "SKIPPED", symbol: symbolKey, timeframe: tfKey,
      signal: { decision: "NO_TRADE", direction: null, score: 0, entryTimeframe: ENTRY_TF,
        reasons: [`${symbolKey} already has an active trade. Skipping to prevent overlap.`] }
    };
  }

  const currentPrice = chartCandles.at(-1).close;
  const lastClosed = closedCandles.at(-1);
  const prevClosed = closedCandles.at(-2);
  const candleMs = TF_MS[tfKey];
  const timestamp = opts.timestamp ?? Number(lastClosed.time);
  const lastCandle = ohlc(lastClosed);

  const newsInfo = opts.newsRisk?.[symbolKey] ?? null;
  if (!ctx._act) {
    ctx._act = assessActivity(closedCandles, {
      quietPrior: sessionSummary(timestamp).quietPrior, newsActive: !!newsInfo?.active, newsText: newsInfo?.text ?? null,
      previous: opts.previousConditions?.[symbolKey] ?? null
    });
  }
  if (!ctx._tech) ctx._tech = technicalSnapshot(closedCandles);
  if (!ctx._vol) ctx._vol = volatilityRegime(closedCandles);

  let setup = evaluateSetup(analysis, currentPrice, {
    mode, symbol: symbolKey, timeframe: tfKey,
    mtf, htfLevels: opts.htfLevels,
    account: opts.account, lastCandle, prevCandle: ohlc(prevClosed), candleMs, timestamp,
    activity: ctx._act, technical: ctx._tech, volRegime: ctx._vol, blockLowActivity: opts.blockLowActivity
  });
  if (!setup || typeof setup !== "object") {
    return buildErrorResult({ symbol: symbolKey, timeframe: tfKey, message: "Setup evaluator returned no valid result.", startedAt });
  }

  if (!setup.market) setup.market = marketOf(ctx._act);
  if (!setup.technical) setup.technical = techOf(ctx._tech, null);
  if (!setup.sessionInfo) { const c0 = sessionContext(timestamp, symbolKey); setup.sessionInfo = { headline: c0.label, active: c0.active, overlap: c0.summary.overlap?.key ?? null, relevance: c0.relevance }; }

  // never act on stale data
  if (marketSummary?.freshness?.status === "stale" && (setup.decision === "BUY" || setup.decision === "SELL" || setup.watch)) {
    setup.decision = "NO_TRADE"; setup.watch = false; setup.entryStatus = "NOT_CONFIRMED";
    setup.confidenceLabel = "Insufficient evidence";
    setup.reasons.push("Blocked: market data is stale (the newest candle is too old).");
  }

  // currency exposure cap
  if ((setup.decision === "BUY" || setup.decision === "SELL") && opts.exposure) {
    const ccy = exposureBlocked(opts.exposure, symbolKey, setup.decision);
    if (ccy) {
      setup.decision = "NO_TRADE"; setup.watch = false; setup.entryStatus = "NOT_CONFIRMED";
      setup.confidenceLabel = "Insufficient evidence";
      setup.reasons.push(`Blocked: already at max ${MAX_CURRENCY_EXPOSURE} same-side trades on ${ccy}.`);
    }
  }

  setup = tracker.review(setup, { timestamp, candleMs, lastCandle });

  const full = !opts.slim;
  const annotations = full ? buildChartAnnotations(analysis, setup) : [];
  const decision = setup.decision ?? "NO_TRADE";

  // Multi-timeframe summary that travels with every result
  const ltfTrend = String(analysis.trend ?? "").toLowerCase() || null;
  const isEntryTf = tfKey === ENTRY_TF;
  const mtfSummary = {
    ...(setup.mtf ?? evaluateMtf(mtf, isEntryTf ? ltfTrend : null)),
    m15: {
      trend: isEntryTf ? ltfTrend : null,
      entryStatus: setup.entryStatus ?? null,
      confirmed: setup.entryStatus === "CONFIRMED_ENTRY" && (decision === "BUY" || decision === "SELL")
    }
  };
  const waitReason = decision === "NO_TRADE" ? (setup.reasons?.at(-1) ?? mtfSummary.reason ?? null) : null;

  return {
    ok: true, engineVersion: ENGINE_VERSION,
    status: decision === "NO_TRADE" ? (setup.watch ? "SETUP_FORMING" : "NO_TRADE") : "SETUP_FOUND",
    tier: setup.tier ?? mode.toUpperCase(),
    symbol: symbolKey, symbolName: SYMBOLS[symbolKey].name, timeframe: tfKey,
    entryTimeframe: ENTRY_TF,
    provider: market.provider ?? "unknown", fetchedAt: market.fetchedAt ?? null, cached: Boolean(market.cached),
    processingMs: Date.now() - startedAt,
    price: currentPrice,
    htf: { timeframe: ctx.htf?.timeframe ?? null, trend: ctx.htf?.trend ?? null },
    mtf: jsonSafe(mtfSummary),
    market: full ? marketSummary : null,
    analysis: full ? jsonSafe(analysis) : null,
    setup: full ? jsonSafe(setup) : null,
    annotations: full && Array.isArray(annotations) ? jsonSafe(annotations) : [],
    signal: {
      decision, direction: setup.direction ?? null, watch: Boolean(setup.watch),
      entryTimeframe: ENTRY_TF,
      tier: setup.tier ?? null, quality: setup.quality ?? null,
      score: setup.score ?? null, maxScore: setup.maxScore ?? null,
      confidence: setup.confidence ?? null, confluence: jsonSafe(setup.confluence ?? []),
      breakdown: jsonSafe(setup.breakdown ?? null), is_sd: Boolean(setup.is_sd),
      confidenceLabel: setup.confidenceLabel ?? null, session: setup.session ?? null,
      reasons: jsonSafe(setup.reasons ?? []), evidence: jsonSafe(setup.evidence ?? []),
      candidateZone: jsonSafe(setup.candidateZone ?? null), levels: jsonSafe(setup.levels ?? null),
      sizing: jsonSafe(setup.sizing ?? null), management: jsonSafe(setup.management ?? null),
      entryStatus: setup.entryStatus ?? null,
      market: jsonSafe(setup.market ?? null), technical: jsonSafe(setup.technical ?? null),
      explanation: jsonSafe(setup.explanation ?? []), session_info: jsonSafe(setup.sessionInfo ?? null),
      volatility: jsonSafe(setup.volatility ?? null),
      mtf: jsonSafe(mtfSummary),
      wait_reason: waitReason,
      news_risk: jsonSafe(newsInfo)
    }
  };
}

// ======================================================
// SINGLE SYMBOL (same API as before)
// Non-M15 timeframes return analysis/chart data but can never return BUY/SELL.
// ======================================================
export async function getSignal(env, symbolKey = "XAUUSD", tfKey = "M15", options = {}) {
  const prep = await prepare(env, symbolKey, tfKey, options);
  if (!prep.ok) return prep.result;
  try {
    return decide(prep.ctx, options);
  } catch (error) {
    console.error("SKY AI DECIDE ERROR", { symbol: symbolKey, timeframe: tfKey, message: error?.message, stack: error?.stack });
    return buildErrorResult({ symbol: symbolKey, timeframe: tfKey, message: error?.message || "Unexpected signal engine error.", startedAt: prep.ctx.startedAt });
  }
}

export async function runSignalEngine(env, symbolKey = "XAUUSD", tfKey = "M15") {
  return JSON.stringify(await getSignal(env, symbolKey, tfKey));
}

// ======================================================
// TRACKER STATE (optional KV binding named SKY_STATE; otherwise in-memory)
// ======================================================
async function loadTracker(env) {
  try {
    const saved = await env?.SKY_STATE?.get("tracker", "json");
    return new SignalTracker(saved ?? {});
  } catch { return new SignalTracker(); }
}
async function saveTracker(env, tracker) {
  try { await env?.SKY_STATE?.put("tracker", JSON.stringify(tracker.snapshot())); } catch { /* ignore */ }
}

// ======================================================
// SCAN ALL PAIRS
// options: { symbols, timeframes, tracker, activeSymbols, openTrades, marketCache, concurrency,
//            account, htfLevels, timestamp, full }
// - Only M15 contexts are ever evaluated for signals; H4 and H1 are loaded as filters
//   (cached, shared across pairs/timeframes). Other timeframes passed in `timeframes` are fetched
//   for charts/context but cannot produce signals.
// - Pass 1 (strict) then Pass 2 (relaxed, only when under the daily target). Both enforce MTF rules.
// ======================================================
export async function scanAll(env, options = {}) {
  const startedAt = Date.now();
  const symbols = options.symbols ?? Object.keys(SYMBOLS);
  const timeframes = options.timeframes ?? [ENTRY_TF];
  const ownTracker = !options.tracker;
  const tracker = options.tracker ?? await loadTracker(env);
  const nowTs = options.timestamp ?? Date.now();
  const concurrency = options.concurrency ?? SCAN_CONCURRENCY;

  const session = getTradingSession(nowTs);
  const sc0 = sessionSummary(nowTs);
  const tradableNow = !sc0.closed && sc0.active.length > 0;
  const strictSession = tradableNow;
  const q0 = tracker.quota(nowTs);
  const mainSessionActive =
    sc0.active.includes("LONDON") ||
    sc0.active.includes("NEW_YORK");

  const relaxedActive =
    q0.relaxedUnlocked &&
    tradableNow &&
    mainSessionActive;

  const out = {
    ok: true, engineVersion: ENGINE_VERSION, session, strictSession, relaxedActive,
    entryTimeframe: ENTRY_TF, higherTimeframes: [PRIMARY_HTF, CONFIRM_HTF],
    sessions: { headline: sc0.headline, active: sc0.active, overlap: sc0.overlap?.key ?? null, closed: sc0.closed },
    ranking: [], best: null, marketCondition: null, markets: {},
    scanned: { symbols: symbols.length, timeframes, combos: symbols.length * timeframes.length },
    quota: q0, signals: [], candidates: [], prices: {}, rejections: {}, errors: [], skipped: null, summary: {}
  };
  if (!strictSession && !relaxedActive) {
    out.skipped = sc0.closed ? "Forex market closed (weekend)." : `No Forex session is open (${sc0.headline}).`;
    out.processingMs = Date.now() - startedAt;
    return out;
  }

  const activeSymbols = [...(options.activeSymbols ?? [])];
  const exposure = {};
  for (const t of options.openTrades ?? []) addExposure(exposure, String(t.symbol).toUpperCase(), t.direction);
  const htfCache = new Map();
  const marketCache = options.marketCache ?? new Map();

  // the entry timeframe is always scanned, even if the caller forgot to list it
  const scanTfs = timeframes.includes(ENTRY_TF) ? timeframes : [ENTRY_TF, ...timeframes];
  const jobs = symbols.flatMap(s => scanTfs.map(tf => ({ s, tf })));
  const prepared = await mapPool(jobs, concurrency,
    ({ s, tf }) => prepare(env, s, tf, { ...options, htfCache, marketCache, deferHtf: true }));

  const okCtx = [];
  for (const p of prepared) {
    if (p.ok) okCtx.push(p.ctx);
    else out.errors.push({
      symbol: p.result.symbol, timeframe: p.result.timeframe, status: p.result.status,
      error: p.result.error ?? p.result.signal?.reasons?.[0] ?? "unknown"
    });
  }

  // M15 contexts are the only ones that get decisions
  const entryCtx = okCtx.filter(c => c.tfKey === ENTRY_TF);

  // Resolve H4 + H1 for every M15 context (shared caches: one H4 and one H1 request per symbol)
  await mapPool(entryCtx, concurrency, async ctx => {
    if (options.htfTrend) {
      ctx.mtf = manualMtf(String(options.htfTrend).toLowerCase());
    } else {
      const ltf = String(ctx.analysis.trend ?? "").toLowerCase();
      if (ltf !== "bullish" && ltf !== "bearish") { ctx.mtf = null; ctx.htf = legacyHtf(null); return; }  // no direction, no need to spend requests
      ctx.mtf = await loadMtf(env, ctx.symbolKey, htfCache, marketCache);
    }
    ctx.htf = legacyHtf(ctx.mtf);
  });

  for (const ctx of okCtx) {
    const last = ctx.chartCandles.at(-1)?.close;
    if (last !== undefined && (ctx.tfKey === ENTRY_TF || out.prices[ctx.symbolKey] === undefined)) out.prices[ctx.symbolKey] = last;
  }

  const all = [];
  const base = {
    tracker, activeSymbols, exposure, account: options.account, htfLevels: options.htfLevels, timestamp: nowTs, slim: true,
    newsRisk: options.newsRisk, previousConditions: options.previousConditions, blockLowActivity: options.blockLowActivity
  };
  const accept = result => {
    result.signal.daily_count = tracker.quota(nowTs).count;
    out.signals.push(result);
    activeSymbols.push(result.symbol);
    addExposure(exposure, result.symbol, result.signal.decision);
  };

  // PASS 1: strict
  const strictByCtx = new Map();
  if (strictSession) {
    for (const ctx of entryCtx) {
      const result = decide(ctx, { ...base, mode: "strict" });
      strictByCtx.set(ctx, result);
      all.push({ ctx, result, mode: "strict" });
      if (result.status === "SETUP_FOUND") accept(result);
    }
  }

  // PASS 2: relaxed top-up (same H4/H1/M15 rules; only the scoring/zone thresholds are looser)
  if (relaxedActive) {
    const order = [...entryCtx].sort((a, b) =>
      (strictByCtx.get(b)?.status === "SETUP_FORMING") - (strictByCtx.get(a)?.status === "SETUP_FORMING"));
    for (const ctx of order) {
      if (tracker.quota(nowTs).met) break;
      if (activeSymbols.includes(ctx.symbolKey)) continue;
      const result = decide(ctx, { ...base, mode: "relaxed" });
      all.push({ ctx, result, mode: "relaxed" });
      if (result.status === "SETUP_FOUND") accept(result);
    }
  }

  // best candidate per symbol
  const rank = r => (r.status === "SETUP_FOUND" ? 1000 : 0) + (r.signal?.score ?? 0);
  const best = new Map();
  for (const { result } of all) {
    if (result.status !== "SETUP_FOUND" && result.status !== "SETUP_FORMING") continue;
    const cur = best.get(result.symbol);
    if (!cur || rank(result) > rank(cur)) best.set(result.symbol, result);
  }

  // one-line verdict per pair
  const info = r => (r.status === "SETUP_FOUND" ? 3 : r.status === "SETUP_FORMING" ? 2 : r.status === "NO_TRADE" ? 1 : 0);
  for (const { ctx, result, mode } of all) {
    const sym = result.symbol;
    if (!sym || !result.signal) continue;
    const cur = out.summary[sym];
    if (cur && info(result) <= cur._i) continue;
    out.summary[sym] = {
      timeframe: result.timeframe, mode, status: result.status, direction: result.signal.direction ?? null,
      score: result.signal.score ?? null, quality: result.signal.quality ?? null,
      reason: result.signal.reasons?.at(-1) ?? null,
      trend: ctx.analysis?.trend ?? null, htf: ctx.htf?.trend ?? null,
      mtf: result.signal.mtf ?? null,
      zone: ctx.analysis?.dealingRange?.zone ?? null, price: ctx.chartCandles?.at(-1)?.close ?? null,
      condition: result.signal.market?.condition ?? null, _i: info(result), _r: { ctx, result }
    };
  }

  // ---- smart ranking
  const rankOne = (sym, ctx, result) => {
    const sig = result.signal || {}, act = sig.market || {}, tech = sig.technical || {};
    const found = result.status === "SETUP_FOUND", forming = result.status === "SETUP_FORMING";
    const score = Number(sig.score) || 0;
    const quality = found ? 22 + Math.max(0, Math.min(18, ((score - 55) * 18) / 45)) : forming ? 10 + Math.max(0, Math.min(6, ((score - 55) * 6) / 45)) : 0;
    const lv = sig.levels;
    let rr = 0;
    if (lv && finite(lv.entry) !== null && finite(lv.stop_loss) !== null && lv.take_profit?.length) {
      const rk = Math.abs(lv.entry - lv.stop_loss);
      rr = rk ? Math.abs(lv.take_profit[lv.take_profit.length - 1] - lv.entry) / rk : 0;
    }
    const rrPts = (Math.min(rr, 4) / 4) * 15;
    const trendPts = finite(tech.adx) !== null ? (Math.min(tech.adx, 40) / 40) * 15 : act.trendStrength != null ? (act.trendStrength / 100) * 15 : 0;
    const volPts = ((((act.volatilityScore ?? 50) + (act.liquidityScore ?? act.volatilityScore ?? 50)) / 2) / 100) * 15;
    const relevance = sessionContext(nowTs, sym).relevance;
    const sessPts = relevance * 10;
    const ni = options.newsRisk?.[sym];
    const newsPen = ni?.level === "HIGH" ? -20 : ni?.level === "WATCH" ? -5 : 0;
    let total = quality + rrPts + trendPts + volPts + sessPts + newsPen;
    if ((act.dataCondition ?? act.condition) === "DEAD_ZONE") total = Math.min(total, 10);
    else if ((act.dataCondition ?? act.condition) === "LOW_ACTIVITY") total *= 0.8;
    if (!found && !forming) total = Math.min(total, 35);
    return {
      symbol: sym, timeframe: result.timeframe, status: result.status, direction: sig.direction ?? null,
      score: sig.score ?? null, quality: sig.quality ?? null, rank: Math.max(0, Math.round(total)),
      tier: found ? 2 : forming ? 1 : 0, rr: Number(rr.toFixed(1)),
      condition: act.condition ?? null, conditionLabel: act.label ?? null,
      trendStrength: tech.trendStrength ?? null, adx: tech.adx ?? null, relevance: Number(relevance.toFixed(2)),
      news: ni?.level ?? "CLEAR", reason: sig.reasons?.at(-1) ?? null,
      mtf: sig.mtf?.agreement ?? null,
      parts: { quality: Math.round(quality), rr: Math.round(rrPts), trend: Math.round(trendPts), liquidity: Math.round(volPts), session: Math.round(sessPts), news: newsPen }
    };
  };
  out.ranking = Object.entries(out.summary).map(([sym, v]) => rankOne(sym, v._r.ctx, v._r.result))
    .sort((a, b) => b.tier - a.tier || b.rank - a.rank);
  out.best = out.ranking.find((r) => r.status === "SETUP_FOUND") ?? null;
  for (const [sym, v] of Object.entries(out.summary)) {
    const a = v._r?.result?.signal?.market;
    if (a) out.markets[sym] = { ...a, trend: v.trend, htf: v.htf, price: v.price };
  }
  out.marketCondition = aggregateConditions(Object.values(out.markets), Object.values(options.newsRisk ?? {}).some((x) => x?.active),
    Object.values(options.newsRisk ?? {}).find((x) => x?.active)?.text ?? null);
  for (const v of Object.values(out.summary)) { delete v._i; delete v._r; }

  // which gate rejects most
  const mainMode = strictSession ? "strict" : "relaxed";
  for (const { result, mode } of all) {
    if (mode !== mainMode || result.status !== "NO_TRADE") continue;
    const why = String(result.signal?.reasons?.at(-1) ?? "unknown").replace(/[\d.]+/g, "#");
    out.rejections[why] = (out.rejections[why] ?? 0) + 1;
  }

  if (ownTracker) await saveTracker(env, tracker);

  const slim = r => options.full ? r : (({ market, analysis, setup, annotations, ...rest }) => rest)(r);
  out.signals = out.signals.sort((a, b) => (b.signal.score ?? 0) - (a.signal.score ?? 0)).map(slim);
  out.candidates = [...best.values()].map(slim);
  out.quota = tracker.quota(nowTs);
  out.processingMs = Date.now() - startedAt;
  return out;
}

export async function runScanner(env, options = {}) {
  return JSON.stringify(jsonSafe(await scanAll(env, options)));
}
