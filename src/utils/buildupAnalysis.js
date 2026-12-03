// ============================================================
// src/utils/buildupAnalysis.js
// "Is this ENEMY ALLIANCE preparing for war?" — pure logic, no Discord,
// no database, no API. Easy to read, easy to test.
//
// THE IDEA (kept deliberately simple):
//   1. Every nation gets ONE number: MMR FILL (0–100%) = how full its
//      soldiers / tanks / aircraft / ships are for its number of cities
//      (the standard 5/5/5/3 capacity model used across the bot).
//   2. Compare each member's fill now vs ~24 hours ago.
//      A member "BUILT UP" if its fill rose by >= RAMP_POINTS.
//   3. Only when MANY members do that together is it a signal:
//
//        🟡 ELEVATED  >= 25% of members AND at least 5 of them
//        🟠 HIGH      >= 40% of members AND at least 8 of them
//        🔴 CRITICAL  >= 60% of members AND at least 12 of them
//
//      1–4 members rebuying is normal day-to-day noise and is ignored.
//   The same rule, reversed, detects a MASS LOSS (members whose fill
//   DROPPED by >= RAMP_POINTS).
// ============================================================

const { PER_CITY } = require('./mmrCalculator');

const FILL_UNITS = ['soldiers', 'tanks', 'aircraft', 'ships'];

const RAMP_POINTS = 3;            // a member counts as "building up" at +3 fill points in ~24h
const MIN_COVERAGE = 0.5;         // need history for at least half the members to judge
const TARGET_WINDOW_HOURS = 24;
const MIN_WINDOW_HOURS = 6;       // shortest history we will compare against

const TIERS = Object.freeze([
  { level: 1, key: 'ELEVATED', emoji: '🟡', minShare: 0.25, minCount: 5 },
  { level: 2, key: 'HIGH',     emoji: '🟠', minShare: 0.40, minCount: 8 },
  { level: 3, key: 'CRITICAL', emoji: '🔴', minShare: 0.60, minCount: 12 },
]);

const num = v => Number(v) || 0;

// 0–100: how full the four unit types are for this many cities
function fillPct(units, cities) {
  const c = Math.max(1, num(cities));
  let sum = 0;
  for (const u of FILL_UNITS) sum += Math.min(num(units[u]) / (c * PER_CITY[u]), 1);
  return (sum / FILL_UNITS.length) * 100;
}

// Highest tier whose BOTH conditions (share and head-count) are met
function tierFor(count, active) {
  let level = 0;
  for (const t of TIERS) {
    if (count >= t.minCount && active > 0 && count / active >= t.minShare) level = t.level;
  }
  return level;
}
const tierInfo = level => TIERS.find(t => t.level === level) || null;

// members      : current nations [{id, nation_name, num_cities, soldiers.., missiles, nukes, vacation_mode_turns}]
// baselineById : Map(String(id) -> {soldiers.., missiles, nukes, ageHours})  (snapshot from ~24h ago)
function analyzeBuildup(members, baselineById) {
  const active = members.filter(m => num(m.vacation_mode_turns) === 0);
  const rows = [];
  for (const m of active) {
    const b = baselineById.get(String(m.id));
    if (!b) continue;
    // Same city count for both ends so buying a city isn't mistaken for units leaving
    const now = fillPct(m, m.num_cities);
    const before = fillPct(b, m.num_cities);
    rows.push({ m, b, now, before, delta: now - before });
  }

  const measured = rows.length;
  const coverage = active.length ? measured / active.length : 0;
  const up = rows.filter(r => r.delta >= RAMP_POINTS);
  const down = rows.filter(r => r.delta <= -RAMP_POINTS);

  const avg = key => (measured ? rows.reduce((s, r) => s + r[key], 0) / measured : 0);

  // Unit totals added/lost across everyone measured, plus capacity for scaling the bars
  const deltas = {};
  for (const u of [...FILL_UNITS, 'missiles', 'nukes']) {
    deltas[u] = rows.reduce((s, r) => s + (num(r.m[u]) - num(r.b[u])), 0);
  }
  const capacity = {};
  for (const u of FILL_UNITS) capacity[u] = rows.reduce((s, r) => s + num(r.m.num_cities) * PER_CITY[u], 0);

  const ages = rows.map(r => num(r.b.ageHours)).sort((a, b) => a - b);
  const windowHours = ages.length ? ages[Math.floor(ages.length / 2)] : 0;

  const sortBy = (list, dir) => [...list]
    .sort((a, b) => dir * (b.delta - a.delta)).slice(0, 3)
    .map(r => ({ id: r.m.id, name: r.m.nation_name, delta: r.delta }));

  return {
    activeCount: active.length,
    vacationCount: members.length - active.length,
    measured,
    coverage,
    enoughData: coverage >= MIN_COVERAGE && measured >= 1,
    upCount: up.length,
    downCount: down.length,
    tierUp: tierFor(up.length, active.length),
    tierDown: tierFor(down.length, active.length),
    avgFillNow: avg('now'),
    avgFillBefore: avg('before'),
    deltas,
    capacity,
    windowHours,
    topUp: sortBy(up, 1),
    topDown: sortBy(down, -1),
  };
}

// ── Text graphics ─────────────────────────────────────────────
function bar(fraction, width = 10) {
  const f = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  const filled = Math.round(f * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

// One character per value, scaled between the lowest and highest
function sparkline(values) {
  const v = values.filter(Number.isFinite);
  if (v.length === 0) return '';
  const chars = '▁▂▃▄▅▆▇█';
  const lo = Math.min(...v), hi = Math.max(...v);
  if (hi - lo < 0.05) return chars[0].repeat(v.length);   // flat line
  return v.map(x => chars[Math.min(chars.length - 1, Math.floor(((x - lo) / (hi - lo)) * chars.length))]).join('');
}

const signed = (n, digits = 0) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toLocaleString(undefined, { maximumFractionDigits: digits })}`;

const UNIT_LABEL = { soldiers: '👮 Soldiers', tanks: '🚗 Tanks   ', aircraft: '✈️ Aircraft', ships: '🚢 Ships   ' };

// The "graph" shown in alerts and in /enemy view:buildup.
// direction: 'up' | 'down' (which side of the picture is the headline)
function renderBuildupGraph(a, { history = [], direction = 'up' } = {}) {
  const share = a.activeCount ? (direction === 'up' ? a.upCount : a.downCount) / a.activeCount : 0;
  const count = direction === 'up' ? a.upCount : a.downCount;
  const tier = tierInfo(direction === 'up' ? a.tierUp : a.tierDown);
  const word = direction === 'up' ? 'building up' : 'losing units';
  const lines = [];

  lines.push(`Members ${word}`);
  lines.push(`${bar(share)} ${count}/${a.activeCount} (${Math.round(share * 100)}%)${tier ? ` ${tier.emoji} ${tier.key}` : ''}`);
  lines.push('');
  const d = a.avgFillNow - a.avgFillBefore;
  lines.push(`Alliance MMR fill  ${a.avgFillBefore.toFixed(1)}% ➜ ${a.avgFillNow.toFixed(1)}%  (${signed(d, 1)} pts)`);
  if (history.length >= 2) lines.push(`Last 24h trend     ${sparkline(history)}`);
  lines.push('');
  lines.push('Units added / lost (bar = share of full capacity)');

  const pct = {};
  for (const u of FILL_UNITS) pct[u] = a.capacity[u] ? (a.deltas[u] / a.capacity[u]) * 100 : 0;
  const scale = Math.max(5, ...FILL_UNITS.map(u => Math.abs(pct[u])));
  for (const u of FILL_UNITS) {
    lines.push(`${UNIT_LABEL[u]} ${bar(Math.abs(pct[u]) / scale, 8)} ${signed(a.deltas[u])}`);
  }
  if (a.deltas.missiles || a.deltas.nukes) {
    lines.push(`🚀 Missiles ${signed(a.deltas.missiles)}   ☢️ Nukes ${signed(a.deltas.nukes)}`);
  }
  return lines.join('\n');
}

module.exports = {
  FILL_UNITS, RAMP_POINTS, MIN_COVERAGE, TARGET_WINDOW_HOURS, MIN_WINDOW_HOURS, TIERS,
  fillPct, tierFor, tierInfo, analyzeBuildup, bar, sparkline, renderBuildupGraph, signed,
};
