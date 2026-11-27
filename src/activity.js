// ============================================================
// SKY AI — MARKET ACTIVITY ENGINE (Dead Zone detection)
// Classifies a market from REAL candle data, never from the clock alone.
//   DEAD ZONE / LOW ACTIVITY / NORMAL MARKET / HIGH ACTIVITY / NEWS VOLATILITY
// A quiet time of day only makes the detector more sensitive; the candles must still show weakness.
// Spread is NOT used: the data feed has no bid/ask, and numbers are never invented.
// ============================================================

export const CONDITIONS = {
  DEAD_ZONE:       { label: "DEAD ZONE",       advice: "Avoid trading. Wait for better conditions.", rank: 0 },
  LOW_ACTIVITY:    { label: "LOW ACTIVITY",    advice: "Be cautious.", rank: 1 },
  NORMAL:          { label: "NORMAL MARKET",   advice: "Standard analysis.", rank: 2 },
  HIGH_ACTIVITY:   { label: "HIGH ACTIVITY",   advice: "Look for quality opportunities.", rank: 3 },
  NEWS_VOLATILITY: { label: "NEWS VOLATILITY", advice: "Exercise additional caution.", rank: 2 }
};

const median = (a) => {
  const s = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function atrSeries(c, period = 14) {
  const out = new Array(c.length).fill(null), tr = [];
  for (let i = 0; i < c.length; i++) {
    tr.push(i === 0 ? c[i].high - c[i].low : Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close)));
    if (i === period - 1) out[i] = tr.reduce((a, b) => a + b, 0) / period;
    else if (i >= period) out[i] = (out[i - 1] * (period - 1) + tr[i]) / period;
  }
  return out;
}

/**
 * candles: closed candles, oldest first (needs ~60+). Options:
 *   quietPrior : true in the quiet hand-over hours (makes detection more sensitive, never decisive)
 *   newsActive : a major release is close (label becomes NEWS VOLATILITY)
 *   previous   : the previous condition for this pair (hysteresis, so it does not flicker in/out of a dead zone)
 */
export function assessActivity(candles, { quietPrior = false, newsActive = false, newsText = null, previous = null } = {}) {
  const c = (candles || []).filter((x) => x && Number.isFinite(x.high) && Number.isFinite(x.low) && Number.isFinite(x.close));
  const n = c.length;
  if (n < 60) {
    return { condition: "NORMAL", dataCondition: "NORMAL", ...CONDITIONS.NORMAL, insufficient: true, reasons: ["Not enough candles to judge activity."], metrics: {}, volatilityScore: null, liquidityScore: null, trendStrength: null };
  }
  const atr = atrSeries(c);
  const atrNow = atr[n - 1];
  const BASE = 288;   // about 3 days of M15 candles
  const base = atr.slice(Math.max(0, n - BASE)).filter((v) => v !== null);
  const atrBase = median(base);
  const atrRatio = atrNow && atrBase ? atrNow / atrBase : 1;
  const atr8 = atr[n - 9];
  const atrTrend = atr8 ? atrNow / atr8 : 1;

  const win = 16;
  const rangeAt = (end) => {
    let hi = -Infinity, lo = Infinity;
    for (let i = end - win + 1; i <= end; i++) { hi = Math.max(hi, c[i].high); lo = Math.min(lo, c[i].low); }
    return hi - lo;
  };
  const range16 = rangeAt(n - 1);
  const rolling = [];
  for (let e = Math.max(win - 1, n - BASE); e < n; e += 2) rolling.push(rangeAt(e));
  const rangeBase = median(rolling);
  const rangeRatio = rangeBase ? range16 / rangeBase : 1;

  let path = 0;
  for (let i = n - win; i < n; i++) path += Math.abs(c[i].close - c[i - 1].close);
  const efficiency = path ? Math.abs(c[n - 1].close - c[n - 1 - win].close) / path : 0;

  const vols = c.map((x) => Number(x.tickVolume ?? x.volume)).filter((v) => Number.isFinite(v) && v > 0);
  let volumeRatio = null;
  if (vols.length >= n * 0.8) {
    const volBase = median(c.slice(-BASE).map((x) => Number(x.tickVolume ?? x.volume)));
    const volNow = mean(c.slice(-8).map((x) => Number(x.tickVolume ?? x.volume)));
    volumeRatio = volBase ? volNow / volBase : null;
  }

  const bodyAtr = atrNow ? mean(c.slice(-8).map((x) => Math.abs(x.close - x.open))) / atrNow : null;

  let fb = 0;
  for (let i = n - 20; i < n; i++) {
    const prior = c.slice(i - 10, i);
    const ph = Math.max(...prior.map((x) => x.high)), pl = Math.min(...prior.map((x) => x.low));
    if (c[i].high > ph && c[i].close < ph) fb++;
    if (c[i].low < pl && c[i].close > pl) fb++;
  }

  const f = {
    lowVol: atrRatio < 0.70,
    shrinking: atrTrend < 0.92 && atrRatio < 0.95,
    narrow: rangeRatio < 0.65,
    sideways: efficiency < 0.22,
    weakVol: volumeRatio !== null && volumeRatio < 0.60,
    fakeouts: fb >= 3 && rangeRatio < 0.9
  };
  const core = [f.lowVol, f.narrow, f.sideways, f.weakVol].filter(Boolean).length;
  const needDead = quietPrior ? 2 : 3;

  let dataCondition = "NORMAL";
  if (core >= needDead && (f.lowVol || f.narrow)) dataCondition = "DEAD_ZONE";
  else if (core >= 2 || (f.lowVol && f.shrinking)) dataCondition = "LOW_ACTIVITY";
  else if (atrRatio >= 1.25 && efficiency >= 0.30 && (volumeRatio === null || volumeRatio >= 1.1) && core === 0) dataCondition = "HIGH_ACTIVITY";
  // hysteresis: once in a dead zone, stay there until at least two weakness signs have cleared
  if (previous === "DEAD_ZONE" && dataCondition === "LOW_ACTIVITY" && core >= 2 && (f.lowVol || f.narrow)) dataCondition = "DEAD_ZONE";

  const condition = newsActive ? "NEWS_VOLATILITY" : dataCondition;
  const reasons = [];
  if (f.lowVol) reasons.push(`Volatility is only ${Math.round(atrRatio * 100)}% of its normal level (ATR).`);
  if (f.shrinking) reasons.push("Volatility is still shrinking.");
  if (f.narrow) reasons.push(`The last ${win} candles moved in a range ${Math.round((1 - rangeRatio) * 100)}% narrower than usual.`);
  if (f.sideways) reasons.push(`Price is going nowhere: its net move is only ${Math.round(efficiency * 100)}% of the distance it travelled.`);
  if (f.weakVol) reasons.push(`Market participation is weak: tick volume is ${Math.round(volumeRatio * 100)}% of normal.`);
  if (f.fakeouts) reasons.push(`${fb} failed breakouts in the last 20 candles (price pokes out of the range and returns).`);
  if (quietPrior && (core >= 1)) reasons.push("It is also a quiet hand-over period between sessions.");
  if (condition === "HIGH_ACTIVITY") reasons.push(`Volatility is ${Math.round(atrRatio * 100)}% of normal and price is moving with direction.`);
  if (newsActive) reasons.unshift(newsText || "A major economic release is close.");
  if (!reasons.length) reasons.push("Volatility, range and participation are all around normal.");

  return {
    condition, dataCondition, ...CONDITIONS[condition], reasons,
    metrics: {
      atrRatio: Number(atrRatio.toFixed(2)), atrTrend: Number(atrTrend.toFixed(2)), rangeRatio: Number(rangeRatio.toFixed(2)),
      efficiency: Number(efficiency.toFixed(2)), volumeRatio: volumeRatio === null ? null : Number(volumeRatio.toFixed(2)),
      bodyAtr: bodyAtr === null ? null : Number(bodyAtr.toFixed(2)), failedBreakouts: fb, weakSigns: core
    },
    volatilityScore: Math.round(clamp(atrRatio * 50, 0, 100)),
    liquidityScore: volumeRatio === null ? null : Math.round(clamp(volumeRatio * 50, 0, 100)),
    trendStrength: Math.round(clamp(efficiency * 100, 0, 100))
  };
}

/** One market-wide condition from the per-pair conditions. */
export function aggregateConditions(list, newsAny = false, newsText = null) {
  const items = (list || []).filter((x) => x && x.condition);
  const count = (k) => items.filter((x) => (x.dataCondition || x.condition) === k).length;
  const total = items.length || 1;
  let condition = "NORMAL";
  if (newsAny) condition = "NEWS_VOLATILITY";
  else if (count("DEAD_ZONE") / total >= 0.6) condition = "DEAD_ZONE";
  else if ((count("DEAD_ZONE") + count("LOW_ACTIVITY")) / total >= 0.6) condition = "LOW_ACTIVITY";
  else if (count("HIGH_ACTIVITY") / total >= 0.4) condition = "HIGH_ACTIVITY";
  return {
    condition, ...CONDITIONS[condition],
    counts: { dead: count("DEAD_ZONE"), low: count("LOW_ACTIVITY"), normal: count("NORMAL"), high: count("HIGH_ACTIVITY") },
    reasons: newsAny ? [newsText || "A major economic release is close."] : [],
    total: items.length
  };
}
