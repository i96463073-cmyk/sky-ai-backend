// Market structure from confirmed swings: HH/HL/LH/LL labels, BOS and CHOCH.
//
// Rules
// - A break needs a candle CLOSE beyond the level (wicks never count; equal is not a break).
// - EXTERNAL events (returned in `events`):
//     BOS   = close beyond the highest unbroken high (bullish) / lowest unbroken low (bearish)
//             in the direction of the current trend, or the first break out of neutral.
//     CHOCH = close beyond the PROTECTED swing against the trend
//             (protected HL in bullish structure, protected LH in bearish structure).
// - INTERNAL events (returned in `internalEvents`): closes through smaller unbroken swings that
//   do not reach the external/protected level. They never move protected swings or the trend.
// - Protected swings move only on an external break: the leg origin (lowest low after the broken
//   high / highest high after the broken low, else the latest swing before it).
// - After a CHOCH, `state` is "transition" until a same-direction BOS or a confirmed swing
//   sequence (HL then HH / LH then LL) establishes the new trend.
// - A broken swing is consumed, so it can never fire twice.
import { fmt } from "./util.js";

const highest = (a) => a.reduce((b, s) => (!b || s.price >= b.price ? s : b), null);
const lowest = (a) => a.reduce((b, s) => (!b || s.price <= b.price ? s : b), null);
const latest = (a) => a.reduce((b, s) => (!b || s.index >= b.index ? s : b), null);

export function analyzeStructure(candles, swings) {
  let trend = "neutral"; // direction (kept for existing consumers)
  let state = "neutral"; // neutral | transition | established
  const events = [];
  const internalEvents = [];
  const labeled = [];
  let prevHigh = null; // most recent swing high of any state
  let prevLow = null;
  let protHigh = null; // protected swing high (bearish structure)
  let protLow = null; // protected swing low (bullish structure)
  const finish = () => ({
    trend, state, events, internalEvents, swings: labeled,
    lastSwingHigh: prevHigh, lastSwingLow: prevLow,
    protectedHigh: protHigh, protectedLow: protLow
  });
  if (!Array.isArray(candles) || candles.length === 0 || !Array.isArray(swings)) return finish();

  const byConfirm = new Map();
  for (const s of swings) {
    if (!s || (s.type !== "high" && s.type !== "low")) continue;
    if (!Number.isFinite(s.price) || !Number.isInteger(s.index) || !Number.isInteger(s.confirmIndex)) continue;
    if (!byConfirm.has(s.confirmIndex)) byConfirm.set(s.confirmIndex, []);
    byConfirm.get(s.confirmIndex).push(s);
  }

  let openHighs = []; // unbroken swing highs
  let openLows = [];
  const allHighs = [];
  const allLows = [];
  let lastHighLabel = null;
  let lastLowLabel = null;
  let need = null; // swing needed to confirm a transition: "low" | "high"

  const anchorLow = (afterIdx) => {
    const after = allLows.filter((s) => s.index > afterIdx);
    return after.length ? lowest(after) : latest(allLows.filter((s) => s.index < afterIdx));
  };
  const anchorHigh = (afterIdx) => {
    const after = allHighs.filter((s) => s.index > afterIdx);
    return after.length ? highest(after) : latest(allHighs.filter((s) => s.index < afterIdx));
  };

  for (let i = 0; i < candles.length; i++) {
    // 1. confirm swings
    for (const s of byConfirm.get(i) || []) {
      let label = null;
      if (s.type === "high") {
        if (prevHigh) label = s.price > prevHigh.price ? "HH" : s.price < prevHigh.price ? "LH" : "EQH";
        prevHigh = s; allHighs.push(s); openHighs.push(s); lastHighLabel = label;
      } else {
        if (prevLow) label = s.price > prevLow.price ? "HL" : s.price < prevLow.price ? "LL" : "EQL";
        prevLow = s; allLows.push(s); openLows.push(s); lastLowLabel = label;
      }
      labeled.push({ ...s, label });

      if (trend === "neutral") {
        // trend from a confirmed swing sequence (equal swings never establish one)
        if (lastHighLabel === "HH" && lastLowLabel === "HL") {
          trend = "bullish"; state = "established"; protLow = latest(allLows);
        } else if (lastHighLabel === "LH" && lastLowLabel === "LL") {
          trend = "bearish"; state = "established"; protHigh = latest(allHighs);
        }
      } else if (state === "transition") {
        if (trend === "bullish") {
          if (need === "low" && s.type === "low" && label === "HL") need = "high";
          else if (need === "high" && s.type === "high" && label === "HH") { state = "established"; need = null; }
        } else {
          if (need === "high" && s.type === "high" && label === "LH") need = "low";
          else if (need === "low" && s.type === "low" && label === "LL") { state = "established"; need = null; }
        }
      }
    }

    // 2. closed-candle break checks (invalid candles are skipped)
    const c = candles[i];
    if (!c || !Number.isFinite(c.close)) continue;
    const close = c.close;
    const topOpen = highest(openHighs);
    const botOpen = lowest(openLows);

    let up = null;
    if (trend === "bearish") { if (protHigh && close > protHigh.price) up = { type: "CHOCH", broken: protHigh }; }
    else if (topOpen && close > topOpen.price) up = { type: "BOS", broken: topOpen };
    let down = null;
    if (trend === "bullish") { if (protLow && close < protLow.price) down = { type: "CHOCH", broken: protLow }; }
    else if (botOpen && close < botOpen.price) down = { type: "BOS", broken: botOpen };

    if (up) {
      const { type, broken } = up;
      const initial = trend === "neutral";
      const wasBullish = trend === "bullish";
      events.push({
        type, direction: "bullish", scope: "external", index: i, time: c.iso, level: broken.price,
        swingIndex: broken.index, swingTime: broken.time, ...(initial ? { initial: true } : {}),
        why: `Candle closed at ${fmt(c.close)}, above the ${type === "CHOCH" ? "protected swing high" : "swing high"} ${fmt(broken.price)} (${broken.time}). ` +
          (type === "CHOCH" ? "Bearish structure lost its protected high: bullish change of character (new trend not yet confirmed)."
            : initial ? "First structural break from neutral: bullish."
            : "Continuation of bullish structure.")
      });
      openHighs = openHighs.filter((h) => h.price > close);
      protLow = anchorLow(broken.index);
      protHigh = null;
      if (protLow) openLows = openLows.filter((l) => l.index >= protLow.index);
      if (type === "BOS" && wasBullish) { state = "established"; need = null; }
      else { state = "transition"; need = "low"; }
      trend = "bullish";
    } else if (down) {
      const { type, broken } = down;
      const initial = trend === "neutral";
      const wasBearish = trend === "bearish";
      events.push({
        type, direction: "bearish", scope: "external", index: i, time: c.iso, level: broken.price,
        swingIndex: broken.index, swingTime: broken.time, ...(initial ? { initial: true } : {}),
        why: `Candle closed at ${fmt(c.close)}, below the ${type === "CHOCH" ? "protected swing low" : "swing low"} ${fmt(broken.price)} (${broken.time}). ` +
          (type === "CHOCH" ? "Bullish structure lost its protected low: bearish change of character (new trend not yet confirmed)."
            : initial ? "First structural break from neutral: bearish."
            : "Continuation of bearish structure.")
      });
      openLows = openLows.filter((l) => l.price < close);
      protHigh = anchorHigh(broken.index);
      protLow = null;
      if (protHigh) openHighs = openHighs.filter((h) => h.index >= protHigh.index);
      if (type === "BOS" && wasBearish) { state = "established"; need = null; }
      else { state = "transition"; need = "high"; }
      trend = "bearish";
    } else if (trend !== "neutral") {
      // internal: close through smaller unbroken swings, short of the external/protected level
      const exUp = openHighs.filter((h) => close > h.price);
      const exDown = openLows.filter((l) => close < l.price);
      if (exUp.length) {
        const s = latest(exUp);
        internalEvents.push({
          type: trend === "bullish" ? "BOS" : "CHOCH", direction: "bullish", scope: "internal", index: i, time: c.iso,
          level: s.price, swingIndex: s.index, swingTime: s.time,
          why: `Internal close at ${fmt(close)} above minor swing high ${fmt(s.price)}; external structure unchanged.`
        });
        openHighs = openHighs.filter((h) => !(close > h.price));
      } else if (exDown.length) {
        const s = latest(exDown);
        internalEvents.push({
          type: trend === "bearish" ? "BOS" : "CHOCH", direction: "bearish", scope: "internal", index: i, time: c.iso,
          level: s.price, swingIndex: s.index, swingTime: s.time,
          why: `Internal close at ${fmt(close)} below minor swing low ${fmt(s.price)}; external structure unchanged.`
        });
        openLows = openLows.filter((l) => !(close < l.price));
      }
    }
  }
  return finish();
}
