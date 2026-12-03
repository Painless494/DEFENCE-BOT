// ============================================================
// src/utils/coalitionCompare.js
// War-range-aware comparison of two coalitions. Pure logic.
//
// WHY: adding up every unit of both sides is meaningless when part of one
// side can never fight the other (score 800 nations vs score 6,000
// nations are in different "dimensions"). So we only compare nations that
// could actually be in a war together:
//
//   A and B "can fight" if EITHER can declare on the other, using the
//   official war range (-25% to +150% of the declarer's score):
//        inWarRange(A,B)  or  inWarRange(B,A)
//
//   - our in-range force   = our active members who can fight >= 1 enemy
//   - their in-range force = enemy active members who can fight >= 1 of ours
//   - everyone else is listed as "out of range" (and vacation separately)
// ============================================================

const { inWarRange } = require('./warRange');
const { bar } = require('./buildupAnalysis');

const num = v => Number(v) || 0;
const UNITS = ['soldiers', 'tanks', 'aircraft', 'ships'];

const canFight = (a, b) => inWarRange(a.score, b.score) || inWarRange(b.score, a.score);

function totalsOf(list) {
  const t = { members: list.length, score: 0, cities: 0, soldiers: 0, tanks: 0, aircraft: 0, ships: 0, missiles: 0, nukes: 0, offWars: 0, defWars: 0 };
  for (const m of list) {
    t.score += num(m.score); t.cities += num(m.num_cities);
    for (const u of [...UNITS, 'missiles', 'nukes']) t[u] += num(m[u]);
    t.offWars += num(m.offensive_wars_count); t.defWars += num(m.defensive_wars_count);
  }
  return t;
}

// Score bands (geometric) covering the nations that are in range
function makeBands(allInRange) {
  if (allInRange.length === 0) return [];
  const scores = allInRange.map(m => num(m.score));
  const lo = Math.min(...scores), hi = Math.max(...scores);
  let factor = 1.5;
  const count = f => Math.ceil(Math.log(Math.max(hi / lo, 1.0001)) / Math.log(f));
  while (count(factor) > 8) factor += 0.25;
  const bands = [];
  for (let start = lo; start <= hi * 1.0001; start *= factor) bands.push({ from: start, to: start * factor });
  return bands;
}

// ours / theirs: arrays of nation objects (score, units, vacation_mode_turns ...)
function compareCoalitions(ours, theirs) {
  const dedupe = list => [...new Map(list.map(m => [String(m.id), m])).values()];
  const O = dedupe(ours), T = dedupe(theirs);
  const oActive = O.filter(m => num(m.vacation_mode_turns) === 0 && num(m.score) > 0);
  const tActive = T.filter(m => num(m.vacation_mode_turns) === 0 && num(m.score) > 0);

  const oIn = oActive.filter(o => tActive.some(t => canFight(o, t)));
  const tIn = tActive.filter(t => oActive.some(o => canFight(o, t)));

  const bands = makeBands([...oIn, ...tIn]).map((b, i, arr) => {
    const inBand = m => num(m.score) >= b.from && (i === arr.length - 1 ? num(m.score) <= b.to : num(m.score) < b.to);
    const o = oIn.filter(inBand), t = tIn.filter(inBand);
    return { ...b, ours: totalsOf(o), theirs: totalsOf(t) };
  }).filter(b => b.ours.members + b.theirs.members > 0);

  return {
    ours: totalsOf(oIn), theirs: totalsOf(tIn),
    excluded: {
      oursOutOfRange: oActive.length - oIn.length, oursVacation: O.length - oActive.length, oursTotal: O.length,
      theirsOutOfRange: tActive.length - tIn.length, theirsVacation: T.length - tActive.length, theirsTotal: T.length,
    },
    bands,
    hasOverlap: oIn.length > 0 && tIn.length > 0,
  };
}

// ── Rendering ─────────────────────────────────────────────────
const short = n => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n)));
const pct = (a, b) => (a + b > 0 ? a / (a + b) : 0.5);
const ICON = { soldiers: '👮', tanks: '🚗', aircraft: '✈️', ships: '🚢' };
const NAME = { soldiers: 'Soldiers', tanks: 'Tanks   ', aircraft: 'Aircraft', ships: 'Ships   ' };

// "bar = OUR share" so the picture reads left=us. 50% = even.
function renderHeadToHead(c) {
  return UNITS.map(u => {
    const p = pct(c.ours[u], c.theirs[u]);
    return `${ICON[u]} ${NAME[u]} ${bar(p)} ${Math.round(p * 100)}%  ${short(c.ours[u])} vs ${short(c.theirs[u])}`;
  }).join('\n');
}

function renderBands(c) {
  return c.bands.map(b => {
    const label = `${Math.round(b.from).toLocaleString()}–${Math.round(b.to).toLocaleString()}`;
    const air = pct(b.ours.aircraft, b.theirs.aircraft);
    const verdict = b.ours.members === 0 ? 'no one of ours' : b.theirs.members === 0 ? 'no enemy here' : `${Math.round(air * 100)}% ✈️`;
    return `${label.padEnd(13)}${String(b.ours.members).padStart(3)} v ${String(b.theirs.members).padEnd(3)} ${b.ours.members && b.theirs.members ? bar(air, 8) + ' ' : ''}${verdict}`;
  }).join('\n');
}

module.exports = { compareCoalitions, canFight, renderHeadToHead, renderBands, totalsOf, short, pct };
