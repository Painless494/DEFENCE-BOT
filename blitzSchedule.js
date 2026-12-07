// ============================================================
// src/systems/military/blitzSchedule.js
// MAP and attack-order planning for ONE attacker.
//
// A nation has ONE pool of Military Action Points shared by ALL its wars:
//   starts at 6 (documented declaration value; override with member.map),
//   +1 every 2-hour turn, never above 12.
// Costs: airstrike 4, ground battle 3, naval battle 4.
//
// Recommended order (P&W-pedia doctrine: neutralise aircraft first, then
// ground, then navy): per target in priority order -> airstrike (win air
// control) then ground attack; optional naval attacks only after every
// target's core attacks. Core attacks must fit the horizon (default 24h);
// anything that does not fit is reported, never silently scheduled.
// ============================================================

const { MAP, MIN_SOLDIERS_FOR_GROUND_ATTACK } = require('./combatModel');

const num = v => Number(v) || 0;
const HORIZON_TURNS = 12;                       // 24 hours

// Attacks recommended for one assignment, from its assessment
function attacksFor(attacker, target, a) {
  const list = [];
  if (a.air.relevant && num(attacker.aircraft) > 0 && num(target.aircraft) > 0) {
    list.push({ type: 'air', cost: MAP.air, core: true, note: 'Dogfight — win air control (enemy tanks drop to 50%)' });
  }
  if (a.ground.relevant && num(attacker.soldiers) >= MIN_SOLDIERS_FOR_GROUND_ATTACK) {
    list.push({ type: 'ground', cost: MAP.ground, core: true, note: 'Ground attack — exploit the air control' });
  }
  if (a.naval.relevant && num(attacker.ships) > 0 && a.naval.offenseWin >= 0.5) {
    list.push({ type: 'naval', cost: MAP.naval, core: false, note: 'Naval attack — blockade / infrastructure (optional)' });
  }
  return list;
}

// jobs: [{ target:{id,name}, attacks:[{type,cost,core,note}] }] in priority order
function scheduleAttacker(attacker, jobs, { horizonTurns = HORIZON_TURNS } = {}) {
  const start = Math.min(MAP.cap, Math.max(0, num(attacker.map) || MAP.start));
  const queue = [];
  for (const j of jobs) for (const at of j.attacks.filter(x => x.core)) queue.push({ ...at, target: j.target });
  for (const j of jobs) for (const at of j.attacks.filter(x => !x.core)) queue.push({ ...at, target: j.target });

  const sequence = [];
  let map = start, i = 0;
  for (let turn = 0; turn <= horizonTurns && i < queue.length; turn++) {
    while (i < queue.length && queue[i].cost <= map) {
      const q = queue[i++];
      sequence.push({ turn, hour: turn * MAP.turnHours, type: q.type, target: q.target, cost: q.cost, mapBefore: map, mapAfter: map - q.cost, core: q.core, note: q.note });
      map -= q.cost;
    }
    map = Math.min(MAP.cap, map + MAP.perTurn);
  }
  const unscheduled = queue.slice(i);
  const coreNeeded = queue.filter(x => x.core).reduce((s, x) => s + x.cost, 0);
  const coreMissed = unscheduled.filter(x => x.core);
  return {
    startMap: start, horizonHours: horizonTurns * MAP.turnHours,
    sequence, unscheduled, coreNeeded,
    feasible: coreMissed.length === 0,
    coreMissed,
  };
}

module.exports = { attacksFor, scheduleAttacker, HORIZON_TURNS };
