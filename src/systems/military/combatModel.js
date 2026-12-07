// ============================================================
// src/systems/military/combatModel.js
// A relative military assessment built ONLY from documented Politics & War
// combat rules (P&W-pedia / wiki "War", "Ground Battles", "Airstrike",
// "Naval Battle"). Pure functions — no API, no database.
//
// DOCUMENTED RULES USED
//   Army values      ground = soldiers*1 (armed: *1.75) + tanks*40
//                    air    = aircraft*3          naval = ships*4
//   Battle rolls     each side makes THREE rolls, each between 40% and 100% of
//                    its value; a roll is won by the higher number.
//                    3/3 = Immense Triumph, 2/3 Moderate Success,
//                    1/3 Pyrrhic Victory, 0/3 Utter Failure.
//   Air superiority  an Immense Triumph with an airstrike; while held, the
//                    opponent's TANKS fight at 50% (only tanks are affected).
//   Ground attack    needs at least 50 soldiers.
//   Naval attack     one ship beats an enemy with none with certainty.
//   MAP              6 at declaration (shared pool), +1 per 2h turn, max 12;
//                    ground 3, airstrike 4, naval 4.
//
// WHAT THE NUMBERS ARE (and are not)
//   Every percentage here is "the chance that ONE attack wins >= 2 of 3 rolls"
//   (or 3 of 3 for air superiority) under the rules above, assuming full
//   munitions/fuel and all units committed. It is NOT the probability of
//   winning a war — wars are decided over many attacks, MAP, resistance,
//   policies and player skill, which this model does not simulate.
//
// HOW THE PIECES FIT (priority: aircraft > tanks > soldiers/ships)
//   AIR     decides who gets air superiority.
//   GROUND  is evaluated under that: if we win the air, enemy tanks count
//           half; if they win it, ours do. Soldiers sit inside the ground
//           value at their documented worth (so they matter, but a tank is
//           worth 40 of them).
//   NAVAL   is secondary: it can shift the result by at most +/-NAVAL_SPAN/2
//           and only when a ship is involved.
//   For each branch: score = average of (our chance when WE attack) and (our
//   chance of holding when THEY attack). The matchup INDEX is the weaker of
//   air and ground (aircraft superiority alone is not enough — tank support is
//   needed to exploit it), plus the small naval adjustment.
// ============================================================

const num = v => Number(v) || 0;

const ROLL_MIN = 0.4;
const VALUE = Object.freeze({ soldierArmed: 1.75, soldierUnarmed: 1, tank: 40, aircraft: 3, ship: 4 });
const AIR_SUPERIORITY_TANK_FACTOR = 0.5;
const MIN_SOLDIERS_FOR_GROUND_ATTACK = 50;
const NAVAL_SPAN = 0.2;                       // naval can move the index by at most +/-0.1
const MAP = Object.freeze({ ground: 3, air: 4, naval: 4, start: 6, cap: 12, perTurn: 1, turnHours: 2 });

// Index bands. They are probability levels of the per-attack model above:
// 80% (4:1 odds), 65%, even odds, 35%. See forceRatioForOdds() for the unit ratios they mean.
const CLASSES = Object.freeze([
  { key: 'EXCELLENT',    min: 0.80, tier: 4, band: 3, emoji: '🟢' },
  { key: 'GOOD',         min: 0.65, tier: 3, band: 2, emoji: '🟩' },
  { key: 'ACCEPTABLE',   min: 0.50, tier: 2, band: 1, emoji: '🟨' },
  { key: 'WEAK',         min: 0.35, tier: 1, band: 0, emoji: '🟧' },
  { key: 'UNFAVOURABLE', min: 0,    tier: 0, band: 0, emoji: '🟥' },
]);
const classOf = index => CLASSES.find(c => index >= c.min) || CLASSES[CLASSES.length - 1];
const classByKey = key => CLASSES.find(c => c.key === String(key).toUpperCase()) || null;

// ── Roll mathematics ─────────────────────────────────────────
// Chance that one roll of a side worth `r` times the opponent beats the opponent's roll,
// both uniform on [40%,100%] of their value. Numerical integration, deterministic.
const memo = new Map();
function rollWinProb(r) {
  if (!(r > 0)) return 0;
  if (r >= 1 / ROLL_MIN) return 1;           // even its worst roll beats the opponent's best
  if (r <= ROLL_MIN) return 0;
  const key = Math.round(r * 2000);
  if (memo.has(key)) return memo.get(key);
  const N = 600;
  let sum = 0;
  for (let i = 0; i < N; i++) {
    const v = ROLL_MIN + (1 - ROLL_MIN) * (i + 0.5) / N;   // opponent's roll (fraction of its value)
    const x = v / r;                                       // our roll must exceed this fraction
    sum += x <= ROLL_MIN ? 1 : x >= 1 ? 0 : (1 - x) / (1 - ROLL_MIN);
  }
  const p = sum / N;
  memo.set(key, p);
  return p;
}

// One attack: attacker value vs defender value
function battleOdds(attackerValue, defenderValue) {
  const a = num(attackerValue), d = num(defenderValue);
  if (a <= 0) return { possible: false, p: 0, win: 0, triumph: 0 };
  const p = d <= 0 ? 1 : rollWinProb(a / d);
  return { possible: true, p, win: 3 * p * p - 2 * p * p * p, triumph: p * p * p };
}

// The unit-count ratio (A/D) at which one attack wins >= 2 of 3 rolls with the given chance
function forceRatioForOdds(target) {
  let lo = 0.4, hi = 2.5;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    const p = rollWinProb(mid);
    (3 * p * p - 2 * p * p * p < target) ? (lo = mid) : (hi = mid);
  }
  return (lo + hi) / 2;
}

// ── Army values ──────────────────────────────────────────────
const groundValue = (n, tankFactor = 1) => num(n.soldiers) * VALUE.soldierArmed + num(n.tanks) * VALUE.tank * tankFactor;
const airValue    = n => num(n.aircraft) * VALUE.aircraft;
const navalValue  = n => num(n.ships) * VALUE.ship;

// Ground attack of `att` against `def` when `holder` has air superiority
// ('attacker' | 'defender' | 'none'). Only tanks are affected.
function groundBattle(att, def, holder) {
  const canAttack = num(att.soldiers) >= MIN_SOLDIERS_FOR_GROUND_ATTACK;
  const o = battleOdds(
    canAttack ? groundValue(att, holder === 'defender' ? AIR_SUPERIORITY_TANK_FACTOR : 1) : 0,
    groundValue(def, holder === 'attacker' ? AIR_SUPERIORITY_TANK_FACTOR : 1));
  return o;
}

// Probability of each air-control state when WE attack first (documented opening:
// we try an airstrike first; if it is not an Immense Triumph they may take control)
function airStates(ourTriumph, theirTriumph) {
  return { ours: ourTriumph, theirs: (1 - ourTriumph) * theirTriumph, neutral: (1 - ourTriumph) * (1 - theirTriumph) };
}

// ── The assessment ───────────────────────────────────────────
function assessMatchup(att, def) {
  // AIR
  const aA = airValue(att), dA = airValue(def);
  const airRelevant = aA > 0 || dA > 0;
  const airOff = battleOdds(aA, dA);                       // our airstrike
  const airDef = battleOdds(dA, aA);                       // their airstrike on us
  const air = {
    relevant: airRelevant, ours: aA, theirs: dA,
    ratio: dA > 0 ? aA / dA : (aA > 0 ? Infinity : 0),
    offenseWin: airOff.win, superiority: airOff.triumph,   // chance of air superiority per airstrike
    counterWin: airDef.win, enemySuperiority: airDef.triumph,
    score: airRelevant ? (airOff.win + (1 - airDef.win)) / 2 : null,
  };
  const st = airStates(air.superiority, air.enemySuperiority);

  // GROUND, conditioned on who holds the air
  const gRelevant = groundValue(att) > 0 || groundValue(def) > 0;
  const off = { ours: groundBattle(att, def, 'attacker'), theirs: groundBattle(att, def, 'defender'), none: groundBattle(att, def, 'none') };
  const ctr = { ours: groundBattle(def, att, 'defender'), theirs: groundBattle(def, att, 'attacker'), none: groundBattle(def, att, 'none') };
  const offenseWin = st.ours * off.ours.win + st.theirs * off.theirs.win + st.neutral * off.none.win;
  const counterWin = st.ours * ctr.ours.win + st.theirs * ctr.theirs.win + st.neutral * ctr.none.win;
  const ground = {
    relevant: gRelevant,
    attValue: groundValue(att), defValue: groundValue(def), defEffValue: groundValue(def, AIR_SUPERIORITY_TANK_FACTOR),
    offenseWin, counterWin,
    exploit: off.ours.win,                       // our ground odds IF we hold air superiority
    noAirOdds: off.none.win,
    score: gRelevant ? (offenseWin + (1 - counterWin)) / 2 : null,
  };

  // Are the soldiers decisive? Re-score with our soldiers equal to theirs.
  let soldiersDecisive = false, scoreIfEqualSoldiers = ground.score;
  if (gRelevant && num(att.soldiers) !== num(def.soldiers)) {
    const eq = { ...att, soldiers: num(def.soldiers) };
    const o2 = st.ours * groundBattle(eq, def, 'attacker').win + st.theirs * groundBattle(eq, def, 'defender').win + st.neutral * groundBattle(eq, def, 'none').win;
    const c2 = st.ours * groundBattle(def, eq, 'defender').win + st.theirs * groundBattle(def, eq, 'attacker').win + st.neutral * groundBattle(def, eq, 'none').win;
    scoreIfEqualSoldiers = (o2 + (1 - c2)) / 2;
    soldiersDecisive = (ground.score >= 0.5) !== (scoreIfEqualSoldiers >= 0.5);   // flips the even-odds line
  }
  ground.soldiersDecisive = soldiersDecisive;
  ground.scoreIfEqualSoldiers = scoreIfEqualSoldiers;

  // NAVAL (secondary)
  const nA = navalValue(att), nD = navalValue(def);
  const nRelevant = nA > 0 || nD > 0;
  const nOff = battleOdds(nA, nD), nCtr = battleOdds(nD, nA);
  const naval = { relevant: nRelevant, ours: nA, theirs: nD, offenseWin: nOff.win, counterWin: nCtr.win,
    score: nRelevant ? (nOff.win + (1 - nCtr.win)) / 2 : null };
  naval.adjust = nRelevant ? (naval.score - 0.5) * NAVAL_SPAN : 0;

  // INDEX: weakest of the decisive branches (+ small naval adjustment)
  const decisive = [air.score, ground.score].filter(s => s !== null);
  const base = decisive.length ? Math.min(...decisive) : 0.5;
  const index = Math.max(0, Math.min(1, base + naval.adjust));
  const cls = classOf(index);
  const band = CLASSES.find(c => c.key === cls.key);
  const hi = cls.key === 'EXCELLENT' ? 1 : CLASSES[CLASSES.indexOf(cls) - 1].min;
  const frac = Math.max(0, Math.min(1, (index - cls.min) / (hi - cls.min || 1)));

  // MARGIN: a smooth 0..1 "by how much" (odds saturate at 0/1 once forces differ by ~1.5x, so
  // this only breaks ties between matchups of the same class)
  const lr = (x, y) => Math.max(-3, Math.min(3, Math.log2((num(x) + 1) / (num(y) + 1))));
  const margins = [];
  if (air.relevant) margins.push(lr(aA, dA));
  if (gRelevant) margins.push(lr(ground.attValue, st.ours >= 0.5 ? ground.defEffValue : ground.defValue));
  const margin = margins.length ? (margins.reduce((x, y) => x + y, 0) / margins.length + 3) / 6 : 0.5;

  return { air, ground, naval, base, index, margin, class: cls.key, tier: cls.tier, band: band.band, frac, states: st };
}

// ── Plain-language explanation ───────────────────────────────
const pct = v => `${Math.round(num(v) * 100)}%`;
const k = v => { const n = num(v); return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n.toLocaleString('en-US'); };
const times = r => (r === Infinity ? '∞×' : `${r.toFixed(2)}×`);

function explainMatchup(att, def, a) {
  const why = [], concerns = [];
  const aA = num(att.aircraft), dA = num(def.aircraft);

  if (!a.air.relevant) why.push('Neither side has aircraft.');
  else if (aA === 0) concerns.push(`No aircraft: cannot contest the air (enemy has ${k(dA)}); enemy air superiority would halve our tanks.`);
  else if (a.air.offenseWin >= 0.5) {
    why.push(`Aircraft ${k(aA)} vs ${k(dA)} (${times(a.air.ratio)}): wins an air battle ${pct(a.air.offenseWin)} of the time` +
      (a.air.superiority >= 0.5 ? `, air superiority is realistic (${pct(a.air.superiority)} per airstrike).` : `; air superiority is possible but not certain (${pct(a.air.superiority)} per airstrike).`));
  } else {
    concerns.push(`Aircraft ${k(aA)} vs ${k(dA)} (${times(a.air.ratio)}): wins an air battle only ${pct(a.air.offenseWin)}; the enemy is likelier to take air superiority (${pct(a.air.enemySuperiority)} per airstrike).`);
  }

  const g = a.ground;
  if (g.relevant) {
    if (a.air.superiority >= 0.5) {
      const line = `With air superiority the enemy's ${k(def.tanks)} tanks count as ${k(num(def.tanks) / 2)}: our ground power ${k(g.attValue)} vs ${k(g.defEffValue)} gives ${pct(g.exploit)} ground odds.`;
      if (g.exploit >= 0.5) why.push(`Tank support can exploit the air advantage. ${line}`);
      else concerns.push(`Air advantage is NOT exploitable — insufficient tank support. ${line}`);
    } else {
      const line = `Ground ${k(g.attValue)} vs ${k(g.defValue)} (tanks ${k(att.tanks)} vs ${k(def.tanks)}): ${pct(g.offenseWin)} attacking, ${pct(1 - g.counterWin)} holding.`;
      (g.score >= 0.5 ? why : concerns).push(line);
    }
    if (num(att.soldiers) < num(def.soldiers)) {
      if (g.soldiersDecisive) concerns.push(`Soldier deficit (${k(att.soldiers)} vs ${k(def.soldiers)}) is decisive: ground score ${pct(g.score)} would be ${pct(g.scoreIfEqualSoldiers)} with equal soldiers.`);
      else why.push(`Enemy soldier advantage (${k(def.soldiers)} vs ${k(att.soldiers)}) is not decisive.`);
    }
  }

  if (a.naval.relevant) {
    if (a.naval.score >= 0.65) why.push(`Naval edge (${k(att.ships)} vs ${k(def.ships)} ships) adds a small bonus (blockade / naval damage).`);
    else if (a.naval.score <= 0.35) concerns.push(`Naval disadvantage (${k(att.ships)} vs ${k(def.ships)} ships): blockade risk, small penalty.`);
  }
  return { why, concerns };
}

module.exports = {
  VALUE, MAP, CLASSES, ROLL_MIN, NAVAL_SPAN, AIR_SUPERIORITY_TANK_FACTOR, MIN_SOLDIERS_FOR_GROUND_ATTACK,
  rollWinProb, battleOdds, forceRatioForOdds, groundValue, airValue, navalValue,
  assessMatchup, explainMatchup, classOf, classByKey, pct, k,
};
