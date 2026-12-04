// ============================================================
// src/utils/counterRanking.js
// Ranks our members as COUNTERS to one enemy nation by MILITARY strength
// against THAT enemy — not by score (score is cities/infrastructure; a huge
// nation with no army is a terrible counter, a small fully-built one is a
// great one).
//
// Priority order (as leadership wants it):
//    ✈️ aircraft  >  🚗 tanks  >  👮 soldiers  >  🚢 ships
// plus a smaller bonus for RECRUIT CAPACITY: how much more a member could
// field soon, because its cities allow far more than it currently has.
//
// Tiers (always shown best-first; weaker nations sink to the bottom):
//   1 💪 Out-guns     — has at least as many planes AND tanks as the enemy
//   2 ⚖️ Competitive  — matches the enemy in planes OR tanks
//   3 🌱 Can scale    — weaker now, but its capacity would overtake the enemy
//   4 ⬇️ Weaker       — everyone else
// Inside a tier: higher MATCH RATING first, then more open war slots, then score.
// ============================================================

const { PER_CITY } = require('./mmrCalculator');

const WEIGHTS = Object.freeze({ aircraft: 0.40, tanks: 0.30, soldiers: 0.20, ships: 0.10 });
const UNITS = Object.keys(WEIGHTS);
const NOW_WEIGHT = 0.75;          // rating = 75% what they have now ...
const POTENTIAL_WEIGHT = 0.25;    // ... + 25% what they could soon have
const POTENTIAL_SHARE = 0.35;     // assume 35% of unused MMR capacity gets recruited in the first days

const TIERS = Object.freeze({
  1: { emoji: '💪', label: 'Out-gun the enemy (planes & tanks)' },
  2: { emoji: '⚖️', label: 'Competitive (match planes or tanks)' },
  3: { emoji: '🌱', label: 'Can out-build the enemy (big recruit capacity)' },
  4: { emoji: '⬇️', label: 'Weaker than the enemy' },
});

const num = v => Number(v) || 0;

// -1 .. +1 ; 0 = equal, +1 = 4x the enemy or more, -1 = a quarter or less
const edge = (mine, theirs) => Math.max(-1, Math.min(1, Math.log2((mine + 1) / (theirs + 1)) / 2));

// What a member could field soon: current + a share of the unused capacity
function potentialUnits(m) {
  const cities = Math.max(1, num(m.num_cities));
  const p = {};
  for (const u of UNITS) {
    const cap = cities * PER_CITY[u];
    p[u] = num(m[u]) + POTENTIAL_SHARE * Math.max(0, cap - num(m[u]));
  }
  return p;
}

function rankCounters(enemy, members) {
  const e = {};
  for (const u of UNITS) e[u] = num(enemy[u]);

  const ranked = members.map(m => {
    const pot = potentialUnits(m);
    let now = 0, soon = 0;
    for (const u of UNITS) {
      now += WEIGHTS[u] * edge(num(m[u]), e[u]);
      soon += WEIGHTS[u] * edge(pot[u], e[u]);
    }
    const airOk = num(m.aircraft) >= e.aircraft;
    const tankOk = num(m.tanks) >= e.tanks;
    let tier = 4;
    if (airOk && tankOk) tier = 1;
    else if (airOk || tankOk) tier = 2;
    else if (pot.aircraft >= e.aircraft && pot.tanks >= e.tanks) tier = 3;

    const rating = Math.round(((NOW_WEIGHT * now + POTENTIAL_WEIGHT * soon) + 1) / 2 * 100);
    const flags = {};
    for (const u of UNITS) flags[u] = num(m[u]) >= e[u];
    const headroom = {};
    for (const u of UNITS) headroom[u] = Math.max(0, Math.round(pot[u] - num(m[u])));

    return { member: m, tier, rating, flags, headroom };
  });

  ranked.sort((a, b) =>
    a.tier - b.tier ||
    b.rating - a.rating ||
    (b.member.openSlots ?? 0) - (a.member.openSlots ?? 0) ||
    num(b.member.score) - num(a.member.score));
  return ranked;
}

// ── Display helpers ───────────────────────────────────────────
const short = n => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n.toLocaleString());
const arrow = ok => (ok ? '▲' : '▼');

// Units in the order leadership reads them: 👮 soldiers · 🚗 tanks · ✈️ planes · 🚢 ships
// (▲ = at least the enemy's amount, ▼ = below). Display order only — the RANKING
// still weighs planes and tanks first.
function militaryLine(r) {
  const m = r.member;
  return `👮 ${short(num(m.soldiers))}${arrow(r.flags.soldiers)} | 🚗 ${short(num(m.tanks))}${arrow(r.flags.tanks)} | ` +
         `✈️ ${short(num(m.aircraft))}${arrow(r.flags.aircraft)} | 🚢 ${short(num(m.ships))}${arrow(r.flags.ships)}`;
}

// City count + units, e.g. "🏙️ 28 | 👮 220k▲ | 🚗 16k▲ | ✈️ 1.9k▲ | 🚢 40▼"
const cityTag = m => `🏙️ ${num(m.num_cities) || '?'}`;
const statsLine = r => `${cityTag(r.member)} | ${militaryLine(r)}`;

// Entries ready for paginateLines; the first member of each tier carries its header
function rankedEntries(ranked, formatMember) {
  const out = [];
  let lastTier = 0;
  for (const r of ranked) {
    let text = formatMember(r);
    if (r.tier !== lastTier) {
      const count = ranked.filter(x => x.tier === r.tier).length;
      text = `**${TIERS[r.tier].emoji} ${TIERS[r.tier].label} — ${count}**\n${text}`;
      lastTier = r.tier;
    }
    out.push(text);
  }
  return out;
}

// Splits the ranked list into pages of at most `limit` characters (one embed
// description each). A page that starts in the middle of a tier is given a
// "(cont.)" header so the reader always knows which group they are looking at.
function paginateRanked(ranked, formatMember, limit = 2800) {
  const counts = {};
  for (const r of ranked) counts[r.tier] = (counts[r.tier] || 0) + 1;

  const pages = [];
  let cur = '';
  let lastTier = 0;
  for (const r of ranked) {
    const text = formatMember(r);
    const head = tier => `**${TIERS[tier].emoji} ${TIERS[tier].label}`;
    const first = r.tier !== lastTier;
    let chunk = (first ? `${head(r.tier)} — ${counts[r.tier]}**\n` : '') + text;
    if (cur && cur.length + 1 + chunk.length > limit) {
      pages.push(cur);
      cur = '';
      if (!first) chunk = `${head(r.tier)} (cont.)**\n` + text;
    }
    cur = cur ? `${cur}\n${chunk}` : chunk;
    lastTier = r.tier;
  }
  if (cur) pages.push(cur);
  return pages;
}

module.exports = { rankCounters, rankedEntries, paginateRanked, militaryLine, statsLine, cityTag, potentialUnits, WEIGHTS, TIERS, POTENTIAL_SHARE };
