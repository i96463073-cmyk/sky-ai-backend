
import { fmt } from "./util.js";
import { zoned, zonedToUtc } from "../marketclock.js";

const HOUR_MS = 60 * 60 * 1000;
const MAX_DATE_MS = 8640000000000000;

function validTimestamp(ms) {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS;
}

function validSession(session) {
  return !!session &&
    typeof session.tz === "string" &&
    Number.isInteger(session.open) &&
    Number.isInteger(session.close) &&
    session.open >= 0 &&
    session.open <= 23 &&
    session.close >= 1 &&
    session.close <= 24 &&
    session.open < session.close;
}

function validCandle(candle) {
  return candle &&
    validTimestamp(candle.time) &&
    Number.isFinite(candle.high) &&
    Number.isFinite(candle.low) &&
    candle.high >= candle.low;
}

function localDate(ms, tz) {
  const z = zoned(ms, tz);
  return { y: z.y, m: z.m, d: z.d, wd: z.wd };
}

function isWeekday(wd) {
  return wd >= 1 && wd <= 5;
}

function sessionWindow(date, session) {
  const from = zonedToUtc(
    date.y,
    date.m,
    date.d,
    session.open,
    0,
    session.tz
  );

  // close === 24 means midnight at the beginning of the next local day.
  const closeDate = session.close === 24
    ? new Date(Date.UTC(date.y, date.m - 1, date.d + 1))
    : new Date(Date.UTC(date.y, date.m - 1, date.d));

  const to = zonedToUtc(
    closeDate.getUTCFullYear(),
    closeDate.getUTCMonth() + 1,
    closeDate.getUTCDate(),
    session.close === 24 ? 0 : session.close,
    0,
    session.tz
  );

  return { from, to };
}

/**
 * Return the sessions active at a UTC timestamp.
 * Session hours are evaluated in each session's local timezone.
 */
export function sessionsAt(ms, cfg) {
  if (!validTimestamp(ms) || !cfg?.sessions) return [];

  const active = [];

  for (const [name, session] of Object.entries(cfg.sessions)) {
    if (!validSession(session)) continue;

    try {
      const local = localDate(ms, session.tz);

      if (!isWeekday(local.wd)) continue;

      const { from, to } = sessionWindow(local, session);

      if (ms >= from && ms < to) {
        active.push(name);
      }
    } catch {
      // Ignore invalid or unsupported timezone definitions.
    }
  }

  return active;
}

/**
 * Calculate the high/low range for the local session date
 * containing the newest candle.
 *
 * complete is true when the latest candle reaches the session close.
 */
export function sessionRange(candles, name, stepMs, cfg) {
  if (!Array.isArray(candles) || candles.length === 0) {
    return { available: false, reason: "No candles available" };
  }

  if (!Number.isFinite(stepMs) || stepMs <= 0) {
    return { available: false, reason: "Invalid timeframe duration" };
  }

  if (stepMs > HOUR_MS) {
    return {
      available: false,
      reason: "Timeframe too coarse for session ranges"
    };
  }

  const session = cfg?.sessions?.[name];

  if (!validSession(session)) {
    return {
      available: false,
      reason: "Invalid or unsupported session definition"
    };
  }

  const last = candles[candles.length - 1];

  if (!validCandle(last)) {
    return {
      available: false,
      reason: "Invalid newest candle"
    };
  }

  if (!candles.every(validCandle)) {
    return {
      available: false,
      reason: "Invalid candle data"
    };
  }

  try {
    const date = localDate(last.time, session.tz);

    if (!isWeekday(date.wd)) {
      return {
        available: false,
        reason: "Session is not active on this local weekend date"
      };
    }

    const { from, to } = sessionWindow(date, session);

    const inside = candles.filter(c =>
      c.time >= from && c.time < to
    );

    if (inside.length === 0) {
      return {
        available: false,
        reason: "No candles in this session yet"
      };
    }

    const high = Math.max(...inside.map(c => c.high));
    const low = Math.min(...inside.map(c => c.low));

    const complete = last.time + stepMs >= to;

    return {
      available: true,
      session: name,
      high,
      low,
      complete,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      why: `${name} session (${session.open}:00-${session.close}:00 ${session.tz}) high ${fmt(high)}, low ${fmt(low)}${complete ? "" : " (session still in progress)"}.`
    };
  } catch {
    return {
      available: false,
      reason: "Could not calculate session boundaries"
    };
  }
}
