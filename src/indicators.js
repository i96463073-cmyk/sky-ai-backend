// ============================================================
// SKY AI — INDICATORS
// Properly implemented technical calculations (Wilder RSI/ADX, SMA-seeded EMA, MACD),
// candlestick patterns, support/resistance clusters, and an agreement check against a trade direction.
// Candles are objects with open/high/low/close, oldest first.
// ============================================================

const last = (a, n = 1) => a[a.length - n];

export function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** EMA seeded with the simple average of the first `period` values (standard method). */
export function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder's RSI. */
export function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let avgG = gain / period, avgL = loss / period;
  const calc = () => (avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL));
  out[period] = calc();
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + (d > 0 ? d : 0)) / period;
    avgL = (avgL * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = calc();
  }
  return out;
}

/** MACD line, signal line and histogram. */
export function macd(closes, fast = 12, slow = 26, signalPeriod = 9) {
  const f = ema(closes, fast), s = ema(closes, slow);
  const line = closes.map((_, i) => (f[i] !== null && s[i] !== null ? f[i] - s[i] : null));
  const firstValid = line.findIndex((v) => v !== null);
  const signal = new Array(closes.length).fill(null);
  if (firstValid >= 0) {
    const sig = ema(line.slice(firstValid), signalPeriod);
    for (let i = 0; i < sig.length; i++) signal[firstValid + i] = sig[i];
  }
  const hist = line.map((v, i) => (v !== null && signal[i] !== null ? v - signal[i] : null));
  return { line, signal, hist };
}

/** Wilder's ADX with +DI / -DI (trend strength, direction-free). */
export function adx(candles, period = 14) {
  const n = candles.length;
  const res = { adx: new Array(n).fill(null), plusDI: new Array(n).fill(null), minusDI: new Array(n).fill(null) };
  if (n < period * 2 + 1) return res;
  const tr = [], pdm = [], mdm = [];
  for (let i = 1; i < n; i++) {
    const c = candles[i], p = candles[i - 1];
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close)));
    const up = c.high - p.high, dn = p.low - c.low;
    pdm.push(up > dn && up > 0 ? up : 0);
    mdm.push(dn > up && dn > 0 ? dn : 0);
  }
  let sTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  let sP = pdm.slice(0, period).reduce((a, b) => a + b, 0);
  let sM = mdm.slice(0, period).reduce((a, b) => a + b, 0);
  const dx = [];
  const put = (idx) => {
    const pdi = sTR ? (100 * sP) / sTR : 0, mdi = sTR ? (100 * sM) / sTR : 0;
    res.plusDI[idx] = pdi; res.minusDI[idx] = mdi;
    dx.push(pdi + mdi ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0);
  };
  put(period);
  for (let i = period; i < tr.length; i++) {
    sTR = sTR - sTR / period + tr[i];
    sP = sP - sP / period + pdm[i];
    sM = sM - sM / period + mdm[i];
    put(i + 1);
  }
  let a = dx.slice(0, period).reduce((x, y) => x + y, 0) / period;
  res.adx[period * 2 - 1] = a;
  for (let i = period; i < dx.length; i++) {
    a = (a * (period - 1) + dx[i]) / period;
    res.adx[period + i] = a;
  }
  return res;
}

// ---------- candlestick patterns (last 3 candles) ----------
export function candlePatterns(candles) {
  const out = [];
  const n = candles.length;
  if (n < 3) return out;
  const info = (c) => {
    const body = Math.abs(c.close - c.open), range = c.high - c.low || 1e-12;
    return { body, range, up: c.close > c.open, down: c.close < c.open,
      upper: c.high - Math.max(c.open, c.close), lower: Math.min(c.open, c.close) - c.low, bodyTop: Math.max(c.open, c.close), bodyBot: Math.min(c.open, c.close) };
  };
  for (let k = 0; k < 3; k++) {
    const i = n - 1 - k;
    if (i < 1) break;
    const c = candles[i], p = candles[i - 1], a = info(c), b = info(p);
    const ago = k;
    if (a.body / a.range <= 0.1) out.push({ name: "Doji", direction: "neutral", candlesAgo: ago });
    if (a.up && b.down && a.bodyTop >= b.bodyTop && a.bodyBot <= b.bodyBot && a.body > b.body) out.push({ name: "Bullish engulfing", direction: "bullish", candlesAgo: ago });
    if (a.down && b.up && a.bodyTop >= b.bodyTop && a.bodyBot <= b.bodyBot && a.body > b.body) out.push({ name: "Bearish engulfing", direction: "bearish", candlesAgo: ago });
    if (a.body > 0 && a.lower >= 2 * a.body && a.upper <= a.body * 0.6 && a.bodyBot > c.low + a.range * 0.5) out.push({ name: "Hammer / bullish pin bar", direction: "bullish", candlesAgo: ago });
    if (a.body > 0 && a.upper >= 2 * a.body && a.lower <= a.body * 0.6 && a.bodyTop < c.high - a.range * 0.5) out.push({ name: "Shooting star / bearish pin bar", direction: "bearish", candlesAgo: ago });
    if (c.high < p.high && c.low > p.low) out.push({ name: "Inside bar", direction: "neutral", candlesAgo: ago });
    if (i >= 2) {
      const q = candles[i - 2], z = info(q);
      if (z.down && z.body / z.range > 0.5 && b.body / b.range < 0.3 && a.up && a.body / a.range > 0.5 && c.close > (q.open + q.close) / 2) out.push({ name: "Morning star", direction: "bullish", candlesAgo: ago });
      if (z.up && z.body / z.range > 0.5 && b.body / b.range < 0.3 && a.down && a.body / a.range > 0.5 && c.close < (q.open + q.close) / 2) out.push({ name: "Evening star", direction: "bearish", candlesAgo: ago });
    }
  }
  return out;
}

// ---------- support / resistance from swing points ----------
/** Clusters swing highs/lows that sit within 0.35 ATR of each other. A level needs 2+ touches. */
export function supportResistance(swings, atr, price, maxLevels = 3) {
  if (!Array.isArray(swings) || !(atr > 0)) return { support: [], resistance: [] };
  const tol = atr * 0.35;
  const pts = swings.map((s) => Number(s.price)).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const clusters = [];
  for (const p of pts) {
    const c = clusters.find((x) => Math.abs(x.level - p) <= tol);
    if (c) { c.level = (c.level * c.touches + p) / (c.touches + 1); c.touches++; } else clusters.push({ level: p, touches: 1 });
  }
  const strong = clusters.filter((c) => c.touches >= 2);
  return {
    support: strong.filter((c) => c.level < price).sort((a, b) => b.level - a.level).slice(0, maxLevels),
    resistance: strong.filter((c) => c.level > price).sort((a, b) => a.level - b.level).slice(0, maxLevels)
  };
}

// ---------- snapshot ----------
export function technicalSnapshot(candles) {
  const n = candles.length;
  const closes = candles.map((c) => Number(c.close));
  if (n < 60) return { ok: false, reason: "Not enough candles for indicators" };
  const r = rsi(closes, 14), m = macd(closes), e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = n >= 200 ? ema(closes, 200) : null;
  const d = adx(candles, 14);
  const price = last(closes);
  const v = (a) => (a ? last(a) : null);
  const hist = m.hist, h0 = v(hist), h1 = hist[n - 2], h2 = hist[n - 3];
  let cross = null;
  for (const [a, b] of [[h0, h1], [h1, h2]]) {
    if (a !== null && b !== null && a > 0 && b <= 0) { cross = "bullish"; break; }
    if (a !== null && b !== null && a < 0 && b >= 0) { cross = "bearish"; break; }
  }
  const x20 = v(e20), x50 = v(e50), x200 = e200 ? v(e200) : null;
  let emaTrend = "mixed";
  if (x20 !== null && x50 !== null) {
    if (price > x20 && x20 > x50 && (x200 === null || x50 > x200)) emaTrend = "bullish";
    else if (price < x20 && x20 < x50 && (x200 === null || x50 < x200)) emaTrend = "bearish";
  }
  const adxV = v(d.adx);
  return {
    ok: true, rsi: v(r), macd: v(m.line), macdSignal: v(m.signal), macdHist: h0, macdCross: cross,
    ema20: x20, ema50: x50, ema200: x200, emaTrend,
    adx: adxV, plusDI: v(d.plusDI), minusDI: v(d.minusDI),
    trendStrength: adxV === null ? null : adxV >= 40 ? "strong" : adxV >= 25 ? "moderate" : adxV >= 20 ? "weak" : "none",
    patterns: candlePatterns(candles)
  };
}

/** How many indicators support / oppose a trade direction ("bullish" or "bearish"). */
export function technicalAgreement(snap, direction) {
  const out = { agree: 0, oppose: 0, details: [] };
  if (!snap?.ok || (direction !== "bullish" && direction !== "bearish")) return out;
  const bull = direction === "bullish";
  const add = (state, text) => { if (state > 0) out.agree++; else if (state < 0) out.oppose++; out.details.push({ state: state > 0 ? "agree" : state < 0 ? "oppose" : "neutral", text }); };

  if (snap.emaTrend === "mixed") add(0, "Moving averages are mixed (no clean stack)");
  else add((snap.emaTrend === "bullish") === bull ? 1 : -1, `Moving averages ${snap.emaTrend === "bullish" ? "stacked up (20 > 50)" : "stacked down (20 < 50)"}`);

  if (snap.macdHist === null) add(0, "MACD not available");
  else add((snap.macdHist > 0) === bull ? 1 : -1, `MACD histogram ${snap.macdHist > 0 ? "positive" : "negative"}${snap.macdCross ? ` (${snap.macdCross} cross just happened)` : ""}`);

  if (snap.rsi === null) add(0, "RSI not available");
  else {
    const r = snap.rsi;
    if (bull && r >= 70) add(-1, `RSI ${r.toFixed(0)} is overbought, so a buy has less room`);
    else if (!bull && r <= 30) add(-1, `RSI ${r.toFixed(0)} is oversold, so a sell has less room`);
    else add((r > 50) === bull ? 1 : -1, `RSI ${r.toFixed(0)} is ${r > 50 ? "above" : "below"} 50`);
  }
  return out;
}
