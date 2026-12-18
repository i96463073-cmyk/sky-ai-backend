import test from "node:test";
import assert from "node:assert/strict";
import { analyzeStructure } from "../src/smc/structure.js";
import { analyze } from "../src/smc/analyze.js";
import { synthCandles } from "./synth.js";

const FILL = 105;

// Candles. Swings are written into the candles so every swing price equals
// its candle's real high (or low). Explicit wicks are applied afterwards.
const bars = (n, over = {}, wicks = {}, swings = []) => {
  const out = Array.from({ length: n }, (_, i) => {
    const c = over[i] ?? FILL;
    return { open: c, high: c + 0.2, low: c - 0.2, close: c, iso: `t${i}` };
  });
  for (const s of swings) {
    const c = s && out[s.index];
    if (!c) continue;
    if (s.type === "high") c.high = s.price;
    else if (s.type === "low") c.low = s.price;
  }
  for (const [i, [h, l]] of Object.entries(wicks)) {
    if (out[i]) { out[i].high = h; out[i].low = l; }
  }
  return out;
};

const S = (type, index, price, confirmIndex) => ({ type, index, price, confirmIndex, time: `t${index}` });
const kinds = (r) => r.events.map((e) => `${e.type}:${e.direction}`);
const key = (e) => `${e.type}:${e.direction}:${e.index}:${e.level}`;

// bullish: L100 H110 HL104 HH115
const bull = () => [S("low", 2, 100, 3), S("high", 4, 110, 5), S("low", 7, 104, 8), S("high", 10, 115, 11)];
// bearish: H110 L100 LH106 LL95
const bear = () => [S("high", 2, 110, 3), S("low", 4, 100, 5), S("high", 7, 106, 8), S("low", 10, 95, 11)];

// Fixture integrity: every in-range swing matches its candle and is a local pivot.
function assertFixture(c, sw) {
  for (const x of c) {
    assert.ok(x.low <= Math.min(x.open, x.close) && x.high >= Math.max(x.open, x.close), `bad candle ${x.iso}`);
  }
  for (const s of sw) {
    const x = s && c[s.index];
    if (!x) continue;
    const f = s.type === "high" ? "high" : "low";
    assert.equal(x[f], s.price, `swing ${s.type}@${s.index} does not match candle`);
    for (const j of [s.index - 1, s.index + 1]) {
      if (!c[j]) continue;
      assert.ok(s.type === "high" ? c[j].high < s.price : c[j].low > s.price, `swing @${s.index} is not a pivot vs ${j}`);
    }
  }
}

// No look-ahead: an event can only use a swing that was already confirmed,
// and one candle produces at most one external event.
function assertNoLookAhead(r, sw) {
  for (const e of [...r.events, ...(r.internalEvents || [])]) {
    const s = sw.find((x) => x && x.index === e.swingIndex);
    if (s) assert.ok(e.index >= s.confirmIndex, `event @${e.index} uses swing confirmed @${s.confirmIndex}`);
  }
  const idx = r.events.map((e) => e.index);
  assert.equal(new Set(idx).size, idx.length, "two external events on one candle");
}

function run(n, over = {}, wicks = {}, sw = []) {
  const c = bars(n, over, wicks, sw);
  assertFixture(c, sw);
  const r = analyzeStructure(c, sw);
  assertNoLookAhead(r, sw);
  return r;
}

test("1 bullish BOS", () => {
  const r = run(16, { 13: 116 }, {}, bull());
  assert.deepEqual(kinds(r), ["BOS:bullish"]);
  assert.equal(r.events[0].level, 115);
  assert.equal(r.events[0].scope, "external");
  assert.equal(r.state, "established");
});

test("2 bearish BOS", () => {
  const r = run(16, { 13: 94 }, {}, bear());
  assert.deepEqual(kinds(r), ["BOS:bearish"]);
  assert.equal(r.events[0].level, 95);
});

test("3 bullish CHoCH", () => {
  const r = run(16, { 13: 107 }, {}, bear());
  assert.deepEqual(kinds(r), ["CHOCH:bullish"]);
  assert.equal(r.events[0].level, 106);
  assert.equal(r.state, "transition");
});

test("4 bearish CHoCH", () => {
  const r = run(16, { 13: 103 }, {}, bull());
  assert.deepEqual(kinds(r), ["CHOCH:bearish"]);
  assert.equal(r.events[0].level, 104);
  assert.equal(r.events[0].swingIndex, 7);
  assert.equal(r.trend, "bearish");
  assert.equal(r.state, "transition");
});

test("5 wick-only penetration: no BOS", () => {
  const r = run(16, { 13: 114 }, { 13: [116, 113.8] }, bull());
  assert.equal(r.events.length, 0);
  assert.equal(r.trend, "bullish");
});

test("6 wick-only penetration: no CHoCH (sweep then close back inside)", () => {
  const r = run(16, {}, { 13: [105.2, 102] }, bull());
  assert.equal(r.events.length, 0);
  assert.equal(r.trend, "bullish");
  assert.equal(r.protectedLow.price, 104);
  const b = run(16, {}, { 13: [108, 104.8] }, bear());
  assert.equal(b.events.length, 0);
  assert.equal(b.trend, "bearish");
});

test("7 bullish consecutive BOS", () => {
  const sw = [...bull(), S("low", 15, 111, 16), S("high", 18, 120, 19)];
  const over = { 13: 116, 14: 114, 15: 112, 16: 113, 17: 115, 18: 118, 19: 117, 20: 118, 21: 121, 22: 121, 23: 121 };
  const r = run(24, over, {}, sw);
  assert.deepEqual(kinds(r), ["BOS:bullish", "BOS:bullish"]);
  assert.deepEqual(r.events.map((e) => e.level), [115, 120]);
  assert.equal(r.protectedLow.price, 111);
});

test("8 bearish consecutive BOS", () => {
  const sw = [...bear(), S("high", 15, 99, 16), S("low", 18, 90, 19)];
  const over = { 13: 94, 14: 96, 15: 98, 16: 97, 17: 94, 18: 91, 19: 92, 20: 91, 21: 89, 22: 89, 23: 89 };
  const r = run(24, over, {}, sw);
  assert.deepEqual(kinds(r), ["BOS:bearish", "BOS:bearish"]);
  assert.deepEqual(r.events.map((e) => e.level), [95, 90]);
  assert.equal(r.protectedHigh.price, 99);
});

test("9 neutral initial structure", () => {
  for (const sw of [[], [S("high", 2, 110, 3), S("low", 4, 100, 5)]]) {
    const r = run(10, {}, {}, sw);
    assert.equal(r.trend, "neutral");
    assert.equal(r.events.length, 0);
  }
  const r = run(14, {}, {}, [S("high", 2, 110, 3), S("high", 6, 115, 7)]);
  assert.equal(r.trend, "neutral");
  assert.equal(r.events.length, 0);
});

test("10 initial trend establishment (sequence and first break)", () => {
  const seq = run(16, {}, {}, bull());
  assert.equal(seq.trend, "bullish");
  assert.equal(seq.state, "established");
  assert.equal(seq.events.length, 0);
  assert.deepEqual(seq.swings.map((s) => s.label), [null, null, "HL", "HH"]);
  const brk = run(10, { 8: 111 }, {}, [S("high", 2, 110, 3), S("low", 4, 100, 5)]);
  assert.deepEqual(kinds(brk), ["BOS:bullish"]);
  assert.equal(brk.events[0].initial, true);
  assert.equal(brk.state, "transition");
  assert.equal(brk.protectedLow.price, 100);
});

test("11 protected HL preserved against internal higher lows", () => {
  const sw = [...bull(), S("low", 12, 108, 13)];
  const r = run(16, { 11: 109, 12: 108.5, 13: 109.5, 14: 109, 15: 109 }, {}, sw);
  assert.equal(r.protectedLow.price, 104);
  assert.equal(r.trend, "bullish");
  assert.equal(r.events.length, 0);
});

test("12 protected LH preserved against internal lower highs", () => {
  const sw = [...bear(), S("high", 12, 103, 13)];
  const r = run(16, { 11: 100.5, 12: 102.5, 13: 101, 14: 104 }, {}, sw);
  assert.equal(r.protectedHigh.price, 106);
  assert.equal(r.events.length, 0);
  assert.equal(r.trend, "bearish");
});

test("13 internal swing break without external CHoCH", () => {
  const sw = [...bull(), S("low", 12, 108, 13)];
  const r = run(16, { 11: 109, 12: 108.5, 13: 110, 14: 107 }, {}, sw);
  assert.equal(r.events.length, 0);
  assert.equal(r.internalEvents.length, 1);
  assert.equal(r.internalEvents[0].scope, "internal");
  assert.equal(r.internalEvents[0].direction, "bearish");
  assert.equal(r.trend, "bullish");
  assert.equal(r.protectedLow.price, 104);
});

test("14 duplicate break prevention", () => {
  assert.equal(run(20, { 13: 116, 14: 116, 15: 117, 16: 116 }, {}, bull()).events.length, 1);
  assert.equal(run(20, { 13: 103, 14: 102, 15: 103, 16: 102 }, {}, bull()).events.length, 1);
});

test("15 reversal after CHoCH confirms new trend with BOS", () => {
  const sw = [...bull(), S("high", 15, 108, 16), S("low", 18, 98, 19)];
  const over = { 13: 103, 14: 102, 15: 106, 16: 104, 17: 102, 18: 100.5, 19: 101, 20: 100.5, 21: 97 };
  const full = bars(24, over, {}, sw);
  assertFixture(full, sw);
  const early = analyzeStructure(full.slice(0, 14), sw); // later swings are not in range yet
  assert.equal(early.state, "transition");
  const r = run(24, over, {}, sw);
  assert.deepEqual(kinds(r), ["CHOCH:bearish", "BOS:bearish"]);
  assert.equal(r.trend, "bearish");
  assert.equal(r.state, "established");
  assert.equal(r.protectedLow, null); // obsolete bullish protection dropped
});

test("16 insufficient history and invalid input: neutral, zero events, no throw", () => {
  for (const c of [[], bars(1), bars(2), null, undefined, "x"]) {
    const r = analyzeStructure(c, bull());
    assert.equal(r.trend, "neutral");
    assert.equal(r.events.length, 0);
  }
  for (const sw of [null, undefined, []]) {
    const r = analyzeStructure(bars(10), sw);
    assert.equal(r.trend, "neutral");
    assert.equal(r.events.length, 0);
  }
  const sw = [...bull(), S("high", NaN, 1, 2), null, { type: "x" }];
  const bad = bars(16, { 13: 116 }, {}, bull());
  bad[12] = null;
  bad[14] = { ...bad[14], close: NaN };
  const r = analyzeStructure(bad, sw);
  assert.deepEqual(kinds(r), ["BOS:bullish"]);
});

test("17 equal highs and equal lows; close equal to a level is not a break", () => {
  const sw = [S("low", 2, 100, 3), S("high", 4, 110, 5), S("low", 7, 100, 8), S("high", 10, 110, 11)];
  const r = run(16, { 13: 110 }, {}, sw);
  assert.deepEqual(r.swings.map((s) => s.label), [null, null, "EQL", "EQH"]);
  assert.equal(r.trend, "neutral");
  assert.equal(r.events.length, 0);
});

test("18 outside candles and ambiguous swing formations", () => {
  const sw = [S("high", 2, 110, 3), S("low", 4, 100, 5)];
  assert.equal(run(12, { 8: 105 }, { 8: [120, 90] }, sw).events.length, 0);
  const up = run(12, { 8: 111 }, { 8: [112, 99] }, sw); // closes above, wicks below: one bullish event only
  assert.deepEqual(kinds(up), ["BOS:bullish"]);
  const same = [S("high", 5, 110, 6), S("low", 5, 100, 6)]; // pivot high and low on one bar
  assert.equal(run(12, { 8: 105 }, { 8: [111, 99] }, same).events.length, 0);
  assert.deepEqual(kinds(run(12, { 8: 111 }, {}, same)), ["BOS:bullish"]);
});

test("19 return shape stays compatible", () => {
  const r = run(16, { 13: 116 }, {}, bull());
  for (const k of ["trend", "events", "swings", "lastSwingHigh", "lastSwingLow"]) assert.ok(k in r, k);
  for (const k of ["type", "direction", "index", "time", "level", "swingIndex", "swingTime", "why"]) assert.ok(k in r.events[0], k);
});

/* ---------- additional coverage (your item 7) ---------- */

test("20 out-of-range swing indices are ignored", () => {
  const sw = [...bull(), S("high", 99, 200, 100), S("low", -3, 1, 0), S("high", 16, 999, 17)];
  const r = run(16, { 13: 116 }, {}, sw);
  assert.deepEqual(kinds(r), ["BOS:bullish"]);
  assert.equal(r.events[0].level, 115);
  assert.equal(r.trend, "bullish");
});

test("21 invalid confirmation indices never create a swing", () => {
  const base = [S("high", 2, 110, 3), S("low", 4, 100, 5)];
  for (const confirm of [NaN, undefined, 3, 40]) {
    // a bogus 200 high at index 6: if it were used, a close of 111 would not break
    const r = run(12, { 8: 111 }, {}, [...base, S("high", 6, 200, confirm)]);
    assert.deepEqual(kinds(r), ["BOS:bullish"], `confirm=${confirm}`);
    assert.equal(r.events[0].level, 110, `confirm=${confirm}`);
  }
});

test("22 duplicate swing inputs behave like a single copy", () => {
  const one = run(16, { 13: 116 }, {}, bull());
  const dup = run(16, { 13: 116 }, {}, [...bull(), ...bull(), bull()[3]]);
  assert.deepEqual(dup.events.map(key), one.events.map(key));
  assert.deepEqual(dup.swings.map((s) => s.label), one.swings.map((s) => s.label));
  assert.equal(dup.protectedLow.price, one.protectedLow.price);
});

test("23 swing confirmed long after its candle only breaks after confirmation", () => {
  const sw = [S("low", 2, 100, 3), S("high", 4, 110, 12)];
  const early = run(12, { 8: 111 }, {}, sw); // 111 closes at 8, swing not confirmed until 12
  assert.equal(early.events.length, 0);
  const r = run(16, { 8: 111, 14: 111 }, {}, sw);
  assert.deepEqual(kinds(r), ["BOS:bullish"]);
  assert.equal(r.events[0].index, 14);
});

test("24 several swings confirmed on one candle: result is order independent", () => {
  const a = S("low", 2, 100, 6);
  const b = S("high", 4, 110, 6);
  const r1 = run(12, { 9: 111 }, {}, [a, b]);
  const r2 = run(12, { 9: 111 }, {}, [b, a]);
  assert.deepEqual(kinds(r1), ["BOS:bullish"]);
  assert.equal(r1.events[0].index, 9);
  assert.deepEqual(r2.events.map(key), r1.events.map(key));
});

test("25 close exactly on a structural level is not a break", () => {
  assert.equal(run(16, { 13: 115 }, {}, bull()).events.length, 0); // equals protected high
  assert.equal(run(16, { 13: 104 }, {}, bull()).events.length, 0); // equals protected low
  assert.equal(run(16, { 13: 95 }, {}, bear()).events.length, 0);
  assert.equal(run(16, { 13: 106 }, {}, bear()).events.length, 0);
  // one tick beyond is a break
  assert.deepEqual(kinds(run(16, { 13: 115.01 }, {}, bull())), ["BOS:bullish"]);
  assert.deepEqual(kinds(run(16, { 13: 103.99 }, {}, bull())), ["CHOCH:bearish"]);
});

test("26 no look-ahead: truncated history gives the same events", () => {
  const sw = [...bull(), S("low", 15, 111, 16), S("high", 18, 120, 19)];
  const over = { 13: 116, 14: 114, 15: 112, 16: 113, 17: 115, 18: 118, 19: 117, 20: 118, 21: 121, 22: 121, 23: 121 };
  const c = bars(24, over, {}, sw);
  assertFixture(c, sw);
  const full = analyzeStructure(c, sw);
  assert.equal(full.events.length, 2);
  for (const k of [14, 19, 22]) {
    const part = analyzeStructure(c.slice(0, k), sw.filter((s) => s.confirmIndex < k));
    assert.deepEqual(part.events.map(key), full.events.filter((e) => e.index < k).map(key), `@${k}`);
  }
});

test("27 analyze() exposes structure consistently", () => {
  const candles = synthCandles(300, { seed: 7 });
  const r = analyze(candles, "M15");
  assert.equal(r.ok, true);
  assert.ok(["bullish", "bearish", "neutral"].includes(r.trend));
  for (const e of r.structureEvents) {
    for (const k of ["type", "direction", "index", "level", "why"]) assert.ok(k in e, k);
  }
  const short = analyze(candles.slice(0, 10), "M15");
  assert.equal(short.code, "INSUFFICIENT_DATA");
});
