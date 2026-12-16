// Tunable parameters for the SMC engine. Every rule in docs/SMC_RULES.md uses these.
import { SESSIONS as CLOCK } from "../marketclock.js";

export const ENGINE_VERSION = "smc-0.1.0";

// Session windows are local wall-clock hours in each city's own IANA time zone, so daylight saving
// (UK, US, Australia) moves the UTC time automatically. London, New York and Sydney take their zone and
// hours from marketclock.js so the engine and the SMC analysis cannot disagree. Tokyo has no DST.
const fromClock = (key) => ({ tz: CLOCK[key].tz, open: CLOCK[key].open, close: CLOCK[key].close });

export const DEFAULTS = {
  atrPeriod: 14,          // Wilder ATR period
  swingLeft: 3,           // candles to the left that must be lower (highs) / higher (lows)
  swingRight: 3,          // candles to the right; also the confirmation delay
  eqAtrFactor: 0.1,       // equal highs/lows tolerance = factor x ATR
  sweepMinAtr: 0.05,      // minimum wick penetration of a liquidity level = factor x ATR
  dispBodyAtr: 1.5,       // displacement: body >= factor x ATR (ATR of the previous candle)
  dispBodyRatio: 0.6,     // displacement: body / full range >= ratio
  fvgMinAtr: 0.1,         // minimum FVG height = factor x ATR
  obWindow: 3,            // displacement must be within this many candles before the structure break
  obLookback: 5,          // order-block candle is searched this many candles before the displacement
  rangeMinAtr: 1,         // dealing range must be at least this many ATR tall
  // Local-time session windows [open, close) on local weekdays (Mon-Fri), market open only.
  // "asia" keeps its historical length of 09:00-16:00 Tokyo time (= 00:00-07:00 UTC all year, Tokyo has no
  // DST), so the Asian range used for liquidity is unchanged. marketclock.js uses 09:00-18:00 for Tokyo's
  // trading-hours gate; that is a separate purpose and is not altered here.
  sessions: {
    asia: { tz: "Asia/Tokyo", open: 9, close: 16 },
    london: fromClock("LONDON"),      // 08:00-17:00 Europe/London
    newyork: fromClock("NEW_YORK"),   // 08:00-17:00 America/New_York
    sydney: fromClock("SYDNEY")       // 08:00-17:00 Australia/Sydney (new key; spans UTC midnight)
  }
};
