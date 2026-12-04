// ============================================================
// SKY AI — MARKET CLOCK
// The four Forex sessions, defined in their OWN city time zones so daylight saving
// (Australia, UK, US) is handled automatically. Everything is displayed in Kenya time (EAT, UTC+3).
//
//   Sydney    08:00-17:00  Australia/Sydney
//   Tokyo     09:00-18:00  Asia/Tokyo
//   London    08:00-17:00  Europe/London
//   New York  08:00-17:00  America/New_York
//
// The Forex market itself is closed from Friday 17:00 New York time to Sunday 17:00 New York time.
// ============================================================

export const DISPLAY_TZ = "Africa/Nairobi";

export const SESSIONS = {
  SYDNEY:   { key: "SYDNEY",   name: "Sydney",   tz: "Australia/Sydney",  open: 8, close: 17, priority: ["AUDUSD", "NZDUSD", "AUDJPY", "NZDJPY"] },
  TOKYO:    { key: "TOKYO",    name: "Tokyo",    tz: "Asia/Tokyo",        open: 9, close: 18, priority: ["USDJPY", "AUDJPY", "EURJPY", "GBPJPY"] },
  LONDON:   { key: "LONDON",   name: "London",   tz: "Europe/London",     open: 8, close: 17, priority: ["GBPUSD", "EURUSD", "GBPJPY", "EURGBP", "EURJPY"] },
  NEW_YORK: { key: "NEW_YORK", name: "New York", tz: "America/New_York",  open: 8, close: 17, priority: ["EURUSD", "GBPUSD", "USDJPY", "USDCAD", "XAUUSD"] }
};
const ORDER = ["SYDNEY", "TOKYO", "LONDON", "NEW_YORK"];

// What is typically happening in each overlap (descriptive text, not a measurement)
export const OVERLAPS = [
  { key: "LONDON_NEW_YORK", a: "LONDON", b: "NEW_YORK", name: "London–New York overlap", note: "Highest liquidity of the day. Big moves, breakouts and retests are most common." },
  { key: "TOKYO_LONDON", a: "TOKYO", b: "LONDON", name: "Tokyo–London overlap", note: "Short handover: Europe opens while Asia is closing. JPY and EUR pairs can move." },
  { key: "SYDNEY_TOKYO", a: "SYDNEY", b: "TOKYO", name: "Sydney–Tokyo overlap", note: "Asian-hours trade. AUD, NZD and JPY pairs are most active." }
];

// ---------- time zone helpers (formatters are cached: free-plan CPU is tiny) ----------
const fmts = new Map();
function partsFmt(tz) {
  if (!fmts.has(tz)) {
    fmts.set(tz, new Intl.DateTimeFormat("en-GB", {
      timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
      weekday: "short", hourCycle: "h23"
    }));
  }
  return fmts.get(tz);
}
const WD = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 };

/** Local wall-clock fields for an instant in a time zone. */
export function zoned(ms, tz) {
  const p = Object.fromEntries(partsFmt(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return {
    y: Number(p.year), m: Number(p.month), d: Number(p.day),
    h: Number(p.hour) % 24, min: Number(p.minute), s: Number(p.second), wd: WD[p.weekday]
  };
}

/** UTC offset of a zone at an instant, in ms (positive east of UTC). */
function offsetMs(ms, tz) {
  const z = zoned(Math.floor(ms / 1000) * 1000, tz);
  return Date.UTC(z.y, z.m - 1, z.d, z.h, z.min, z.s) - Math.floor(ms / 1000) * 1000;
}

/** The instant (UTC ms) when a zone's wall clock shows y-m-d h:min. Handles DST changes. */
export function zonedToUtc(y, m, d, h, min, tz) {
  const guess = Date.UTC(y, m - 1, d, h, min);
  let t = guess - offsetMs(guess, tz);
  t = guess - offsetMs(t, tz);       // second pass fixes instants next to a DST switch
  return t;
}

// ---------- Kenya time ----------
export function eatParts(ms) {
  const z = zoned(ms, DISPLAY_TZ);
  const pad = (n) => String(n).padStart(2, "0");
  return { clock: `${pad(z.h)}:${pad(z.min)}:${pad(z.s)}`, hm: `${pad(z.h)}:${pad(z.min)}`, date: `${pad(z.d)}/${pad(z.m)}/${z.y}`, wd: z.wd };
}
const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const monNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function eatLabel(ms) {
  const z = zoned(ms, DISPLAY_TZ);
  const pad = (n) => String(n).padStart(2, "0");
  return `${dayNames[z.wd]} ${pad(z.d)} ${monNames[z.m - 1]} ${pad(z.h)}:${pad(z.min)} EAT`;
}

// ---------- market open / closed ----------
export function marketClosed(ms) {
  const z = zoned(ms, "America/New_York");
  return z.wd === 6 || (z.wd === 5 && z.h >= 17) || (z.wd === 0 && z.h < 17);
}

/** When the weekly market reopens (Sunday 17:00 New York time) after `ms`. */
export function nextMarketOpen(ms) {
  let z = zoned(ms, "America/New_York");
  for (let i = 0; i < 8; i++) {
    const day = new Date(Date.UTC(z.y, z.m - 1, z.d + i));
    const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
    if (day.getUTCDay() !== 0) continue;
    const t = zonedToUtc(y, m, d, 17, 0, "America/New_York");
    if (t > ms) return t;
  }
  return null;
}

// ---------- one session ----------
const isWorkday = (wd) => wd >= 1 && wd <= 5;

function windowOnLocalDate(def, y, m, d) {
  return { open: zonedToUtc(y, m, d, def.open, 0, def.tz), close: zonedToUtc(y, m, d, def.close, 0, def.tz) };
}

/** Is this session inside its hours right now, and when does it next open/close? */
export function sessionState(key, ms) {
  const def = SESSIONS[key];
  const z = zoned(ms, def.tz);
  const today = windowOnLocalDate(def, z.y, z.m, z.d);
  const closed = marketClosed(ms);
  const active = !closed && isWorkday(z.wd) && ms >= today.open && ms < today.close;

  let nextOpen = null, nextClose = null;
  if (active) nextClose = today.close;
  for (let i = 0; i < 8 && !nextOpen; i++) {
    const day = new Date(Date.UTC(z.y, z.m - 1, z.d + i));
    const wd = day.getUTCDay();
    if (!isWorkday(wd)) continue;
    const w = windowOnLocalDate(def, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate());
    if (w.open > ms) nextOpen = w.open;
  }
  return {
    key, name: def.name, tz: def.tz, active,
    localOpen: def.open, localClose: def.close,
    opensAt: active ? today.open : nextOpen,       // the opening that applies (current or next)
    closesAt: active ? today.close : null,
    nextOpen,
    minutesToClose: active ? Math.round((today.close - ms) / 60000) : null,
    minutesToOpen: !active && nextOpen ? Math.round((nextOpen - ms) / 60000) : null,
    minutesOpen: active ? Math.round((ms - today.open) / 60000) : null
  };
}

// ---------- overlaps ----------
function overlapWindow(a, b, ms) {
  const defA = SESSIONS[a], defB = SESSIONS[b];
  const za = zoned(ms, defA.tz), zb = zoned(ms, defB.tz);
  let best = null;
  for (let i = -1; i < 5; i++) {
    const da = new Date(Date.UTC(za.y, za.m - 1, za.d + i)), db = new Date(Date.UTC(zb.y, zb.m - 1, zb.d + i));
    if (!isWorkday(da.getUTCDay()) || !isWorkday(db.getUTCDay())) continue;
    const wa = windowOnLocalDate(defA, da.getUTCFullYear(), da.getUTCMonth() + 1, da.getUTCDate());
    const wb = windowOnLocalDate(defB, db.getUTCFullYear(), db.getUTCMonth() + 1, db.getUTCDate());
    const start = Math.max(wa.open, wb.open), end = Math.min(wa.close, wb.close);
    if (end > start && end > ms && (!best || start < best.start)) best = { start, end };
  }
  return best;
}

// ---------- everything the dashboard and the engine need ----------
export function sessionSummary(ms = Date.now()) {
  const closed = marketClosed(ms);
  const sessions = ORDER.map((k) => sessionState(k, ms));
  const active = sessions.filter((s) => s.active).map((s) => s.key);

  const overlaps = OVERLAPS.map((o) => {
    const w = closed ? null : overlapWindow(o.a, o.b, ms);
    const on = !!w && ms >= w.start && ms < w.end;
    return { key: o.key, name: o.name, note: o.note, active: on, start: w?.start ?? null, end: w?.end ?? null,
      minutesLeft: on ? Math.round((w.end - ms) / 60000) : null, minutesToStart: w && !on ? Math.round((w.start - ms) / 60000) : null };
  });
  const overlap = overlaps.find((o) => o.active) || null;

  const upcoming = sessions.filter((s) => !s.active && s.nextOpen)
    .sort((a, b) => a.nextOpen - b.nextOpen).map((s) => ({ key: s.key, name: s.name, opensAt: s.nextOpen, minutesToOpen: s.minutesToOpen }));

  // quiet hand-over period: nothing from London / New York / Tokyo running (e.g. after the New York close)
  const quietPrior = !closed && !active.includes("LONDON") && !active.includes("NEW_YORK") && !active.includes("TOKYO");

  let headline;
  if (closed) headline = "Forex market closed (weekend)";
  else if (overlap) headline = overlap.name;
  else if (active.length) headline = active.map((k) => SESSIONS[k].name).join(" + ") + " session";
  else headline = "Between sessions";

  return {
    now: ms, eat: eatParts(ms), closed, nextMarketOpen: closed ? nextMarketOpen(ms) : null,
    headline, active, overlap, overlaps, sessions, upcoming, quietPrior,
    primary: active.includes("NEW_YORK") ? "NEW_YORK" : active.includes("LONDON") ? "LONDON" : active.includes("TOKYO") ? "TOKYO" : active.includes("SYDNEY") ? "SYDNEY" : null
  };
}

// ---------- pair relevance (priority, never a restriction) ----------
export function priorityPairs(sessionKeys) {
  const out = [];
  for (const k of sessionKeys) for (const p of SESSIONS[k].priority) if (!out.includes(p)) out.push(p);
  return out;
}

/** 0..1 : how much attention this pair deserves in the sessions that are open. Only used for ranking. */
export function sessionRelevance(symbol, summary) {
  if (summary.closed || !summary.active.length) return 0;
  let best = 0.35;                                           // open session, but not a priority pair
  for (const k of summary.active) if (SESSIONS[k].priority.includes(symbol)) best = Math.max(best, 0.8);
  if (summary.overlap && best >= 0.8) best = 1;
  return best;
}

/** Context for the engine's session gate. */
export function sessionContext(ms, symbol) {
  const s = sessionSummary(ms);
  const priorityActive = s.active.some((k) => SESSIONS[k].priority.includes(symbol));
  const main = s.active.includes("LONDON") || s.active.includes("NEW_YORK");
  return {
    summary: s, weekday: !s.closed, active: s.active, main, priorityActive,
    tradable: !s.closed && (main || ((s.active.includes("TOKYO") || s.active.includes("SYDNEY")) && priorityActive)),
    relevance: sessionRelevance(symbol, s),
    label: s.headline
  };
}
