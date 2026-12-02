import { SYMBOLS, TIMEFRAMES } from "./market/symbols.js";
import { getMarketData, assessFreshness, isMarketClosed } from "./market/biquote.js";
import { analyze } from "./smc/analyze.js";
import { ENGINE_VERSION, getClosedCandles, getSignal } from "./engine.js";
import { loadMemory, exportBrain } from "./memory.js";
import { renderExplainSvg } from "./chartimage.js";
import { plainReason } from "./analyst.js";
import { sessionSummary, eatLabel, priorityPairs, SESSIONS } from "./marketclock.js";

export const API_VERSION = "signals-api-1.0.0";

// "Signals today" counter. Must match the engine's daily target and day boundary (EAT).
const DAILY_TARGET = 3;
const DAY_TZ = "Africa/Nairobi";
function dayKey(ms) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: DAY_TZ, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day}`;
}

const MIN_CLOSED_CANDLES = 30;

// Picture requests are heavy (they fetch candles and run the analysis), so cap them per Worker instance.
const imageHits = [];
function allowImage() {
  const now = Date.now();
  while (imageHits.length && now - imageHits[0] > 60000) imageHits.shift();
  if (imageHits.length >= 12) return false;
  imageHits.push(now);
  return true;
}

// Set an ALLOWED_ORIGIN variable (e.g. https://your-dashboard.pages.dev) to stop other
// websites from reading your signals. If it is not set, any site can read them ("*").
function corsHeaders(env) {
  return {
    "Content-Type": "application/json; charset=UTF-8",
    "Access-Control-Allow-Origin": env?.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}

// Every pair in market/symbols.js (same list the cron job scans).
const LIVE_SYMBOLS = Object.keys(SYMBOLS);

// Fetches the newest M15 candle close for every pair straight from the market-data
// connector (which caches for 60s per Worker instance and de-duplicates requests).
// Never invents prices: if nothing can be fetched it falls back to the last stored
// values and says so in prices_meta.status.
async function getLivePrices(env) {
  const now = Date.now();

  const rows = await Promise.all(
    LIVE_SYMBOLS.map(async (symbol) => {
      try {
        const d = await getMarketData(env, symbol, "M15", 1);
        if (!d || !d.ok || !d.candles || d.candles.length === 0) return { symbol, ok: false };
        const last = d.candles[d.candles.length - 1];
        return {
          symbol,
          ok: true,
          price: last.close,
          fetchedAt: d.fetchedAt,
          freshness: assessFreshness(d.candles, "M15", now).status,
        };
      } catch (e) {
        return { symbol, ok: false };
      }
    })
  );

  const prices = {};
  const missing = [];
  let newest = 0;
  let anyStale = false;
  for (const r of rows) {
    if (!r.ok) {
      missing.push(r.symbol);
      continue;
    }
    prices[r.symbol] = r.price;
    if (r.fetchedAt > newest) newest = r.fetchedAt;
    if (r.freshness === "stale") anyStale = true;
  }

  if (Object.keys(prices).length > 0) {
    const status = isMarketClosed(now) ? "market_closed" : anyStale ? "stale" : "fresh";
    return {
      prices,
      meta: {
        source: "biquote",
        status,
        updated_at: new Date(newest).toISOString(),
        age_seconds: Math.max(0, Math.round((now - newest) / 1000)),
        missing,
      },
    };
  }

  // Fallback 1: price cache written by the cron job (only visible in the same data centre).
  try {
    const cached = await caches.default.match(
      new Request("https://sky-ai-backend.i96463073.workers.dev/api/prices-cache", { method: "GET" })
    );
    if (cached) {
      const p = await cached.json();
      if (p && Object.keys(p).length > 0) {
        return { prices: p, meta: { source: "fallback-cache", status: "stale", updated_at: null, age_seconds: null, missing: LIVE_SYMBOLS } };
      }
    }
  } catch (e) {}

  // Fallback 2: old KV value (may be very old; flagged stale).
  try {
    const kv = JSON.parse((await env.SKY_MEMORY.get("live_prices")) || "{}");
    if (kv && Object.keys(kv).length > 0) {
      return { prices: kv, meta: { source: "fallback-kv", status: "stale", updated_at: null, age_seconds: null, missing: LIVE_SYMBOLS } };
    }
  } catch (e) {}

  return { prices: {}, meta: { source: "none", status: "unavailable", updated_at: null, age_seconds: null, missing: LIVE_SYMBOLS } };
}

export async function handleApi(request, env = {}) {
  const HEADERS = corsHeaders(env);
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });
  const fail = (status, code, message) => reply({ ok: false, error: { code, message } }, status);

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: HEADERS });

  const url = new URL(request.url);

  if (url.pathname === "/api/signals" || url.pathname === "/api/live") {
    if (!env.SKY_MEMORY) return fail(500, "NO_DB", "Database not configured");

    // 1 KV READ: everything stored by the cron job lives in one key.
    // A corrupt value must not take the dashboard down, so parsing is guarded.
    let appState = {};
    try {
      appState = JSON.parse((await env.SKY_MEMORY.get("app_state")) || "{}") || {};
    } catch (e) {
      console.error("Corrupt app_state in /api/signals:", e);
    }

    const pendingRaw = Array.isArray(appState.pending) ? appState.pending : [];
    const completed = Array.isArray(appState.completed) ? appState.completed : [];
    const news = Array.isArray(appState.news) ? appState.news : [];

    // Filter out trades older than 12 hours
    const now = Date.now();
    const pending = pendingRaw.filter((sig) => {
      const timeStr = sig.created_at || sig.time;
      if (!timeStr) return true;
      const ageMs = now - new Date(timeStr).getTime();
      return ageMs < 12 * 60 * 60 * 1000;
    });

    // Sort newest first
    pending.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
    completed.sort((a, b) => (b.closed_at || "").localeCompare(a.closed_at || ""));

    // Fresh prices (max ~60s old) plus an honest freshness report
    const { prices: live_prices, meta: prices_meta } = await getLivePrices(env);

    const dk = dayKey(now);
    const daily = { date: dk, count: Number(appState.tracker?.daily?.[dk] ?? 0), target: DAILY_TARGET };

    return reply({
      ok: true,
      api_version: API_VERSION,
      engine_version: ENGINE_VERSION,
      daily,
      live_prices,
      prices_meta,
      pending,
      completed,
      news
    });
  }

  // Chart data for the app (same payload as /test-signal, but always public so you can lock /test-* with ADMIN_KEY).
  if (url.pathname === "/api/chart") {
    const symbol = String(url.searchParams.get("symbol") || "XAUUSD").toUpperCase();
    const tfKey = String(url.searchParams.get("timeframe") || url.searchParams.get("tf") || "M15").toUpperCase();
    if (!SYMBOLS[symbol] || !TIMEFRAMES[tfKey]) return fail(400, "BAD_PARAMS", "Invalid symbol or timeframe");
    try {
      return reply(await getSignal(env, symbol, tfKey));
    } catch (e) {
      return fail(500, "CHART_FAIL", String(e?.message || e));
    }
  }

  // Everything the dashboard needs: DST-correct sessions (Kenya time), overlaps, market activity, dead zone,
  // pair ranking, best opportunity, scanner status and the economic calendar. Cheap: one KV read.
  if (url.pathname === "/api/market") {
    if (!env.SKY_MEMORY) return fail(500, "NO_DB", "Database not configured");
    let m = null;
    try { m = JSON.parse((await env.SKY_MEMORY.get("market_state")) || "null"); } catch (_) { /* not written yet */ }
    const now = Date.now();
    const sess = sessionSummary(now);
    const supportedOnly = (list) => list.filter((p) => SYMBOLS[p]);
    const sessions = sess.sessions.map((x) => ({
      key: x.key, name: x.name, active: x.active, local_open: x.localOpen, local_close: x.localClose, tz: x.tz,
      opens_at: x.nextOpen, opens_label: x.nextOpen ? eatLabel(x.nextOpen) : null,
      opened_label: x.active && x.opensAt ? eatLabel(x.opensAt) : null,
      closes_at: x.closesAt, closes_label: x.closesAt ? eatLabel(x.closesAt) : null,
      minutes_to_open: x.minutesToOpen, minutes_to_close: x.minutesToClose,
      priority_pairs: supportedOnly(SESSIONS[x.key].priority), priority_not_enabled: SESSIONS[x.key].priority.filter((p) => !SYMBOLS[p])
    }));
    const overlaps = sess.overlaps.map((o) => ({
      key: o.key, name: o.name, note: o.note, active: o.active,
      start_label: o.start ? eatLabel(o.start) : null, end_label: o.end ? eatLabel(o.end) : null,
      minutes_left: o.minutesLeft, minutes_to_start: o.minutesToStart
    }));
    return reply({
      ok: true, api_version: API_VERSION, engine_version: ENGINE_VERSION,
      now_ms: now, eat: { clock: sess.eat.clock, date: sess.eat.date },
      headline: sess.headline, closed: sess.closed,
      next_market_open_label: sess.nextMarketOpen ? eatLabel(sess.nextMarketOpen) : null,
      active: sess.active, sessions, overlaps,
      overlap: sess.overlap ? overlaps.find((o) => o.key === sess.overlap.key) : null,
      upcoming: sess.upcoming.map((u) => ({ key: u.key, name: u.name, opens_label: eatLabel(u.opensAt), minutes_to_open: u.minutesToOpen })),
      quiet_prior: sess.quietPrior,
      priority_pairs: supportedOnly(priorityPairs(sess.active)),
      market: m?.condition ?? null, pairs: m?.pairs ?? {}, ranking: m?.ranking ?? [], best: m?.best ?? null,
      scan: m?.scan ?? null, warning: m?.warning ?? { active: false, text: null, events: [] },
      news: m?.news ?? [], calendar: m?.calendar ?? null, state_at: m?.at ?? null,
      no_trade_text: "NO TRADE — WAITING FOR A VALID SETUP.",
      notes: ["Spread is not measured: the data feed has no bid/ask.", "News 'actual' values appear only when the calendar feed provides them."]
    });
  }

  // Marked-up, explained trade picture (SVG). /api/explain-image?id=<trade id>  or  ?symbol=EURUSD&tf=M15 for a market map.
  if (url.pathname === "/api/explain-image") {
    if (!env.SKY_MEMORY) return fail(500, "NO_DB", "Database not configured");
    if (!allowImage()) return fail(429, "RATE_LIMIT", "Too many pictures requested. Please wait a minute.");
    const id = url.searchParams.get("id");
    let trade = null;
    if (id) {
      let st = {};
      try { st = JSON.parse((await env.SKY_MEMORY.get("app_state")) || "{}") || {}; } catch (_) { /* ignore */ }
      trade = [...(st.pending || []), ...(st.completed || [])].find((t) => t.id === id) || null;
      if (!trade) return fail(404, "NO_TRADE", "That trade is no longer stored (only the latest closed trades are kept).");
    }
    const symbol = String(trade?.symbol || url.searchParams.get("symbol") || "").toUpperCase();
    const tfKey = String(trade?.timeframe || url.searchParams.get("tf") || url.searchParams.get("timeframe") || "M15").toUpperCase();
    if (!SYMBOLS[symbol] || !TIMEFRAMES[tfKey]) return fail(400, "BAD_PARAMS", "Invalid symbol or timeframe");
    let payload;
    try {
      payload = await getSignal(env, symbol, tfKey);
    } catch (e) {
      return fail(500, "IMAGE_FAIL", String(e?.message || e));
    }
    if (!payload?.ok || !payload.market?.candles?.length) {
      const why = typeof payload?.error === "string" ? payload.error : payload?.error?.message || "market data unavailable";
      return fail(502, "DATA_FAIL", `Could not load candles: ${why}`);
    }
    const sg = payload.signal || {};
    const verdict = (sg.decision === "BUY" || sg.decision === "SELL") ? `Sky sees a ${sg.decision} setup (score ${sg.score}). `
      : sg.watch ? "A setup is forming. " : "NO TRADE. ";
    const svg = renderExplainSvg({
      symbol, tf: tfKey, candles: payload.market.candles, analysis: payload.analysis, trade, now: Date.now(),
      verdict: verdict + plainReason((sg.reasons || []).at(-1)), htf: payload.htf?.trend || null
    });
    return new Response(svg, { status: 200, headers: { ...HEADERS, "Content-Type": "image/svg+xml; charset=UTF-8", "Cache-Control": "no-store" } });
  }

  // Read-only snapshot of what the brain has learned. The app saves a copy on the phone.
  if (url.pathname === "/api/brain") {
    if (!env.SKY_MEMORY) return fail(500, "NO_DB", "Database not configured");
    return reply(exportBrain(await loadMemory(env)));
  }

  if (url.pathname === "/api/analysis") {
    const symbol = String(url.searchParams.get("symbol") || "XAUUSD").toUpperCase();
    const tfKey = String(url.searchParams.get("tf") || "M15").toUpperCase();
    if (!SYMBOLS[symbol] || !TIMEFRAMES[tfKey]) return fail(400, "BAD_PARAMS", "Invalid symbol or timeframe");

    const data = await getMarketData(env, symbol, tfKey, 300);
    if (!data || !data.ok) return fail(502, "DATA_FAIL", "Data fetch failed");

    // Use CLOSED candles only, exactly like the signal engine, so charts match the signals.
    const closed = getClosedCandles(data.candles);
    if (closed.length < MIN_CLOSED_CANDLES) {
      return fail(422, "NOT_ENOUGH_DATA", `Only ${closed.length} closed candles available; need ${MIN_CLOSED_CANDLES}.`);
    }

    const result = analyze(closed, tfKey);
    if (!result.ok) return fail(422, result.code, result.message);

    return reply({ ok: true, engine_version: ENGINE_VERSION, symbol, timeframe: tfKey, analysis: result });
  }

  return fail(404, "NOT_FOUND", "Unknown API route");
}
