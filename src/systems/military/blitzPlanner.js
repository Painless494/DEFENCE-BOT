// ============================================================
// src/systems/military/blitzPlanner.js
//
// Blitz planner: decides who attacks whom, using the WHOLE enemy alliance and
// OUR WHOLE available roster at once.
//
//  1. LEGAL pairings only (pairingProblems): valid scores, war range
//     (75%-250%), vacation, beige (setting), open offensive/defensive slots.
//  2. Every legal pairing gets a documented-mechanics assessment
//     (combatModel.js): aircraft first, tanks under air superiority, soldiers
//     at their documented worth, ships as a small adjustment -> a CLASS:
//     EXCELLENT / GOOD / ACCEPTABLE / WEAK / UNFAVOURABLE.
//  3. Only pairings at or above the quality floor (default ACCEPTABLE) may be
//     used. A target is left with FEWER attackers rather than filled with
//     unsuitable ones, and the reason is recorded.
//  4. A global min-cost flow maximises total value over ALL attackers and
//     ALL targets together (not layer by layer):
//        value = (class band + position inside the band + small margin) x (1 + target threat)
//     - first attacker on a target earns a coverage bonus (dangerous targets are
//       covered first, never by weak hitters: threat scales value, it does not
//       lower the quality floor)
//     - an attacker's 2nd, 3rd... target costs a SMALL workload step: it can
//       swap equally-capable hitters, but a better class always wins
//     - a 3rd attacker on one target must be GOOD or better
//  5. MAP stage: every attacker's attacks share ONE MAP pool; an attacker whose
//     core attacks cannot fit the first 24h loses its lowest-value assignment,
//     and the vacated slot is offered to the next-best suitable hitter.
//  6. Every choice is explained (selected / not selected / why fewer).
// ============================================================

const { getAllianceMembers } = require('../../utils/pwApi');
const { inWarRange, attackerRange, targetRange, WAR_RANGE } = require('../../utils/warRange');
const Model = require('./combatModel');
const { attacksFor, scheduleAttacker } = require('./blitzSchedule');

const MAX_OFFENSIVE_SLOTS = 5;
const MAX_DEFENSIVE_SLOTS = 3;
const INACTIVE_DAYS       = 7;

// Objective constants (units: "class bands"; one band = one quality class)
const LAMBDA        = 0.3;     // workload step per extra target; < 1 band, so class always dominates
const COVER_BONUS   = 0.5;     // first attacker on a target (coverage of dangerous targets first)
const FRAC_SPAN     = 0.25;    // how much position inside a class can matter
const MARGIN_W      = 0.05;    // tie-break by margin of superiority
const THIRD_SLOT_TIER = Model.classByKey('GOOD').tier;
const DEFAULT_MIN_QUALITY = 'ACCEPTABLE';

const num = v => Number(v) || 0;

// ── Legality ─────────────────────────────────────────────────
// Reasons a pairing is not allowed. Empty array = legal.
// plannedAttackerLoad / plannedTargetLoad: assignments already planned on top of current wars.
function pairingProblems(att, tgt, { includeBeige = false, plannedAttackerLoad = 0, plannedTargetLoad = 0 } = {}) {
  const p = [];
  const as = num(att.score), ts = num(tgt.score);
  if (!(as > 0)) p.push('attacker score is missing or invalid');
  if (!(ts > 0)) p.push('target score is missing or invalid');
  if (as > 0 && ts > 0 && !inWarRange(as, ts)) {
    const r = targetRange(as);
    p.push(`out of war range (${Math.round(as).toLocaleString()} can only declare on ${Math.round(r.min).toLocaleString()}–${Math.round(r.max).toLocaleString()})`);
  }
  if (att.id !== undefined && att.id === tgt.id) p.push('attacker and target are the same nation');
  if (num(att.vacation_mode_turns) > 0) p.push('attacker is in vacation mode');
  if (num(tgt.vacation_mode_turns) > 0) p.push('target is in vacation mode');
  if (!includeBeige && num(tgt.beige_turns) > 0) p.push(`target is in beige (${num(tgt.beige_turns) * 2}h left)`);
  if (num(att.offensive_wars_count) + plannedAttackerLoad >= MAX_OFFENSIVE_SLOTS) p.push('attacker has no open offensive war slot');
  if (num(tgt.defensive_wars_count) + plannedTargetLoad >= MAX_DEFENSIVE_SLOTS) p.push('target has no open defensive war slot');
  return p;
}

// ── Combat maths (kept for compatibility) ────────────────────
const groundPower = n => Model.groundValue(n);
// Overall matchup index 0..1 (see combatModel.js — NOT a victory probability)
const advantage = (att, tgt) => Model.assessMatchup(att, tgt).index;

// ── Target threat: how much MILITARY DANGER the nation is ────
// Priority order of the doctrine: aircraft, then tanks, then soldiers, then ships;
// plus missiles/nukes. City count is NOT danger — it is reported as importance.
function computeThreats(targets) {
  const mx = f => Math.max(1, ...targets.map(f));
  const max = { air: mx(t => Model.airValue(t)), tank: mx(t => num(t.tanks) * Model.VALUE.tank), sold: mx(t => num(t.soldiers) * Model.VALUE.soldierArmed),
    ship: mx(t => Model.navalValue(t)), cities: mx(t => num(t.num_cities)), score: mx(t => num(t.score)) };
  for (const t of targets) {
    const strategic = Math.min(1, 0.5 * Math.min(num(t.missiles) / 10, 1) + 0.5 * Math.min(num(t.nukes) / 3, 1));
    const raw = 0.45 * (Model.airValue(t) / max.air) + 0.30 * (num(t.tanks) * Model.VALUE.tank / max.tank) +
                0.10 * (num(t.soldiers) * Model.VALUE.soldierArmed / max.sold) + 0.05 * (Model.navalValue(t) / max.ship) + 0.10 * strategic;
    t.threatRaw = Math.max(0, Math.min(1, raw));
    t.threat = Math.round(t.threatRaw * 100);
    t.importance = Math.round((0.5 * num(t.num_cities) / max.cities + 0.5 * num(t.score) / max.score) * 100) / 100;
  }
}

// Plain label combining danger, importance and how hard the target is for US
function targetProfile(t, bestIndex) {
  if (t.threat >= 60) return 'DANGEROUS';
  if (bestIndex >= 0.8 && t.threat < 40) return 'EASY';
  if (t.importance >= 0.7 && bestIndex < 0.65) return 'STRATEGIC — HARD';
  if (t.threat < 20 && t.importance < 0.4) return 'LIMITED';
  return 'STANDARD';
}

// ── Min-cost flow (successive shortest paths, SPFA) ──────────
// Maximises VALUE (edge costs are negative): stops when no path improves the total.
class MinCostFlow {
  constructor(n) { this.n = n; this.g = Array.from({ length: n }, () => []); this.e = []; }
  addEdge(u, v, cap, cost) {
    this.g[u].push(this.e.length); this.e.push({ to: v, cap, cost });
    this.g[v].push(this.e.length); this.e.push({ to: u, cap: 0, cost: -cost });
    return this.e.length - 2;
  }
  run(s, t) {
    let flow = 0, total = 0;
    for (;;) {
      const dist = new Array(this.n).fill(Infinity), inq = new Array(this.n).fill(false), prev = new Array(this.n).fill(-1);
      dist[s] = 0;
      const q = [s];
      for (let qi = 0; qi < q.length; qi++) {
        const u = q[qi]; inq[u] = false;
        for (const id of this.g[u]) {
          const ed = this.e[id];
          if (ed.cap > 0 && dist[u] + ed.cost < dist[ed.to] - 1e-12) {
            dist[ed.to] = dist[u] + ed.cost; prev[ed.to] = id;
            if (!inq[ed.to]) { inq[ed.to] = true; q.push(ed.to); }
          }
        }
      }
      if (dist[t] === Infinity || dist[t] >= -1e-9) break;       // no path improves the total value
      let f = Infinity;
      for (let v = t; v !== s; v = this.e[prev[v] ^ 1].to) f = Math.min(f, this.e[prev[v]].cap);
      for (let v = t; v !== s; v = this.e[prev[v] ^ 1].to) { this.e[prev[v]].cap -= f; this.e[prev[v] ^ 1].cap += f; }
      flow += f; total += f * dist[t];
    }
    return { flow, total };
  }
}

function daysSince(lastActive, now) {
  if (!lastActive) return 0;
  let s = String(lastActive).trim().replace(' ', 'T');
  if (!/(Z|[+-]\d\d:?\d\d)$/.test(s)) s += 'Z';
  const t = Date.parse(s);
  return isNaN(t) ? 0 : (now - t) / 86400000;
}

const pairValue = (as, threatRaw) => (as.band + FRAC_SPAN * as.frac + MARGIN_W * as.margin) * (1 + threatRaw);

function matchupSummary(att, tgt, as) {
  const ex = Model.explainMatchup(att, tgt, as);
  return {
    class: as.class, tier: as.tier, index: as.index, margin: as.margin,
    air: { relevant: as.air.relevant, ratio: as.air.ratio, win: as.air.offenseWin, superiority: as.air.superiority, enemySuperiority: as.air.enemySuperiority },
    ground: { relevant: as.ground.relevant, score: as.ground.score, exploit: as.ground.exploit, attacking: as.ground.offenseWin, holding: 1 - as.ground.counterWin, soldiersDecisive: as.ground.soldiersDecisive },
    naval: { relevant: as.naval.relevant, score: as.naval.score },
    why: ex.why, concerns: ex.concerns,
    summary: (ex.why.join(' ') + (ex.concerns.length ? ` Watch: ${ex.concerns.join(' ')}` : '')).trim(),
  };
}

// ============================================================
// PURE PLANNER — no API calls, easy to test
// ============================================================
function buildPlan(ourMembers, enemyMembers, attackersPerTarget = 3, options = {}) {
  const opts = { maxPerMember: MAX_OFFENSIVE_SLOTS, includeBeige: false, minQuality: DEFAULT_MIN_QUALITY, now: Date.now(), ...options };
  const k        = Math.max(1, Math.min(MAX_DEFENSIVE_SLOTS, parseInt(attackersPerTarget) || 3));
  const capLimit = Math.max(1, Math.min(MAX_OFFENSIVE_SLOTS, parseInt(opts.maxPerMember) || MAX_OFFENSIVE_SLOTS));
  const minCls   = Model.classByKey(opts.minQuality) || Model.classByKey(DEFAULT_MIN_QUALITY);
  const minTier  = minCls.tier;

  // ── Our attacker pool ──────────────────────────────────────
  const pool = [], excludedMembers = [];
  for (const m of ourMembers) {
    const reason =
      !(num(m.score) > 0) ? 'Nation score is missing or invalid' :
      num(m.vacation_mode_turns) > 0 ? 'On vacation mode' :
      daysSince(m.last_active, opts.now) > INACTIVE_DAYS ? `Inactive for more than ${INACTIVE_DAYS} days` :
      (num(m.soldiers) + num(m.tanks) + num(m.aircraft) + num(m.ships)) === 0 ? 'No military units' :
      num(m.offensive_wars_count) >= MAX_OFFENSIVE_SLOTS ? 'No open offensive slots' : null;
    if (reason) { excludedMembers.push({ member: m, reason }); continue; }
    const openSlots = MAX_OFFENSIVE_SLOTS - num(m.offensive_wars_count);
    pool.push({ ...m, openSlots, cap: Math.min(openSlots, capLimit), load: 0, matches: [], assigned: [] });
  }

  // ── Enemy targets ──────────────────────────────────────────
  const targets = [], skippedTargets = [];
  for (const m of enemyMembers) {
    const reason =
      !(num(m.score) > 0) ? 'Nation score is missing or invalid' :
      num(m.vacation_mode_turns) > 0 ? 'On vacation mode' :
      (!opts.includeBeige && num(m.beige_turns) > 0) ? `In beige (${num(m.beige_turns) * 2}h left)` :
      num(m.defensive_wars_count) >= MAX_DEFENSIVE_SLOTS ? 'Already has 3 defensive wars' : null;
    if (reason) { skippedTargets.push({ target: m, reason }); continue; }
    const openDefSlots = MAX_DEFENSIVE_SLOTS - num(m.defensive_wars_count);
    targets.push({ ...m, openDefSlots, need: Math.min(k, openDefSlots), assigned: [], assignedIds: new Set() });
  }
  computeThreats(targets);
  targets.sort((a, b) => b.threat - a.threat || num(b.score) - num(a.score));
  targets.forEach((t, i) => { t.priority = i + 1; });

  // ── Every LEGAL pairing, assessed ──────────────────────────
  const cand = new Map();                 // target.id -> [{ a, as, ok }]
  const asOf = new Map();                 // `${a.id}:${t.id}` -> assessment
  for (const t of targets) {
    const list = [];
    for (const a of pool) {
      if (pairingProblems(a, t, { includeBeige: opts.includeBeige }).length) continue;
      const as = Model.assessMatchup(a, t);
      asOf.set(`${a.id}:${t.id}`, as);
      list.push({ a, as, ok: as.tier >= minTier });
    }
    list.sort((x, y) => y.as.index - x.as.index || y.as.margin - x.as.margin);
    cand.set(t.id, list);
  }

  // ── Global optimisation ────────────────────────────────────
  const S = 0, T = 1;
  let nid = 2;
  const aNode = new Map(pool.map(a => [a.id, nid++]));
  const pairs = [];
  for (const t of targets) for (const c of cand.get(t.id)) if (c.ok) pairs.push({ t, ...c, node: nid++ });
  const layerNode = new Map();
  for (const t of targets) for (let L = 1; L <= t.need; L++) layerNode.set(`${t.id}:${L}`, nid++);
  const net = new MinCostFlow(nid);

  for (const a of pool) for (let j = 0; j < a.cap; j++) net.addEdge(S, aNode.get(a.id), 1, LAMBDA * j);
  const pairEdges = [];
  for (const p of pairs) {
    net.addEdge(aNode.get(p.a.id), p.node, 1, 0);
    const base = pairValue(p.as, p.t.threatRaw);
    for (let L = 1; L <= p.t.need; L++) {
      const gain = base + (L === 1 ? COVER_BONUS * (1 + p.t.threatRaw) : 0);
      pairEdges.push({ id: net.addEdge(p.node, layerNode.get(`${p.t.id}:${L}`), 1, -gain), p, L, gain });
    }
  }
  for (const t of targets) for (let L = 1; L <= t.need; L++) net.addEdge(layerNode.get(`${t.id}:${L}`), T, 1, 0);
  net.run(S, T);

  const place = (p, gain) => {
    p.t.assigned.push({ a: p.a, as: p.as, gain });
    p.t.assignedIds.add(p.a.id);
    p.a.load++;
    p.a.assigned.push({ t: p.t, as: p.as, gain });
  };
  const unplace = (a, t) => {
    t.assigned = t.assigned.filter(x => x.a.id !== a.id);
    t.assignedIds.delete(a.id);
    a.load--;
    a.assigned = a.assigned.filter(x => x.t.id !== t.id);
  };
  for (const pe of pairEdges) if (net.e[pe.id].cap === 0) place(pe.p, pe.gain);

  // ── Rank rule: a target's 3rd attacker must be GOOD or better ──
  // (applied to the target's RANKED team, so a weak hitter can never end up as the unnecessary third)
  const thirdMin = Math.max(minTier, THIRD_SLOT_TIER);
  const pruneThird = () => {
    for (const t of targets) {
      t.assigned.sort((x, y) => y.as.index - x.as.index || y.as.margin - x.as.margin);
      while (t.assigned.length >= 3 && t.assigned[2].as.tier < thirdMin) unplace(t.assigned[2].a, t);
    }
  };

  // ── MAP stage: one shared pool per attacker ────────────────
  const droppedForMap = [];
  const jobsOf = a => [...a.assigned].sort((x, y) => x.t.priority - y.t.priority)
    .map(x => ({ target: { id: x.t.id, name: x.t.nation_name }, attacks: attacksFor(a, x.t, x.as) }));
  const enforceMap = () => {
    for (const a of pool) {
      while (a.assigned.length && !scheduleAttacker(a, jobsOf(a)).feasible) {
        const worst = [...a.assigned].sort((x, y) => x.gain - y.gain)[0];
        droppedForMap.push({ attacker: a, target: worst.t, as: worst.as });
        unplace(a, worst.t);
      }
    }
  };
  // offer open slots to the best suitable free hitter (legal, quality, rank rule, limits, MAP still fits)
  const refill = () => {
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const t of targets) {
        while (t.assigned.length < t.need) {
          let placed = false;
          for (const c of cand.get(t.id)) {
            if (!c.ok || t.assignedIds.has(c.a.id) || c.a.load >= c.a.cap) continue;
            if (t.assigned.length >= 2 && c.as.tier < thirdMin) continue;
            const wasDropped = droppedForMap.some(d => d.attacker.id === c.a.id && d.target.id === t.id);
            if (wasDropped) continue;
            c.a.assigned.push({ t, as: c.as, gain: 0 });
            const ok = scheduleAttacker(c.a, jobsOf(c.a)).feasible;
            c.a.assigned.pop();
            if (ok) { place({ a: c.a, t, as: c.as }, pairValue(c.as, t.threatRaw)); placed = changed = true; break; }
          }
          if (!placed) break;
        }
      }
      if (!changed) break;
    }
  };
  pruneThird();
  enforceMap();
  refill();
  pruneThird();

  // ── Results ────────────────────────────────────────────────
  const assignments = targets.map(t => {
    t.assigned.sort((x, y) => y.as.index - x.as.index || y.as.margin - x.as.margin);
    const best = (cand.get(t.id)[0]?.as.index) || 0;
    t.profile = targetProfile(t, best);
    t.bestIndex = best;
    return {
      target: t,
      attackers: t.assigned.map(x => ({ ...x.a, assigned: undefined, matches: undefined, advantage: x.as.index, load: x.a.load, matchup: matchupSummary(x.a, t, x.as) })),
      neededAttackers: t.need,
      fullySlotted: t.assigned.length >= t.need,
    };
  });

  // Why fewer attackers / nobody
  const unmatched = [], uncovered = [], notSelected = [];
  for (const asg of assignments) {
    const t = asg.target;
    const list = cand.get(t.id);
    // rejected-but-legal candidates, best first — "not selected because ..."
    const rejected = list.filter(c => !c.ok).slice(0, 3).map(c => ({
      attacker: c.a, class: c.as.class, index: c.as.index, summary: matchupSummary(c.a, t, c.as).concerns.join(' ') || 'Matchup below the quality floor.' }));
    if (rejected.length) notSelected.push({ target: t, candidates: rejected });

    if (asg.attackers.length >= asg.neededAttackers) continue;
    const inRange = pool.filter(p => pairingProblems(p, t, { includeBeige: opts.includeBeige }).length === 0);
    const rng = attackerRange(t.score);
    const qualified = list.filter(c => c.ok);
    let reason;
    if (inRange.length === 0) reason = `No active member in range (needs NS ${Math.round(rng.min).toLocaleString()}–${Math.round(rng.max).toLocaleString()})`;
    else if (qualified.length === 0) {
      const b = list[0];
      reason = `${inRange.length} member(s) in range but none reach ${minCls.key}: best is ${b.a.nation_name} (${b.as.class}) — ${matchupSummary(b.a, t, b.as).concerns[0] || 'matchup too weak'}`;
    } else {
      const free = qualified.filter(c => !t.assignedIds.has(c.a.id));
      const weaker = list.filter(c => !c.ok);
      if (free.length === 0) {
        reason = `Only ${asg.attackers.length} member(s) reach ${minCls.key} against it (${asg.attackers.map(x => x.nation_name).join(', ') || 'none'})` +
          (weaker.length ? `; ${weaker.length} more in range are weaker — best of them: ${weaker[0].a.nation_name} (${weaker[0].as.class}) — ${matchupSummary(weaker[0].a, t, weaker[0].as).concerns[0] || 'matchup too weak'}` : '');
      } else if (t.assigned.length >= 2 && free.every(c => c.as.tier < Math.max(minTier, THIRD_SLOT_TIER))) {
        reason = 'Further attackers would be below GOOD — a 3rd attacker is only added when the matchup is GOOD or better';
      } else {
        reason = `Suitable hitters (${free.slice(0, 3).map(c => c.a.nation_name).join(', ')}) are committed to stronger uses or at their assignment limit`;
      }
    }
    asg.shortReason = reason;
    unmatched.push({ target: t, assigned: asg.attackers.length, needed: asg.neededAttackers, reason });
    if (asg.attackers.length === 0) uncovered.push({ target: t, reason });
  }

  const unusedMembers = pool.filter(p => p.load === 0).map(p => {
    const legal = targets.filter(t => pairingProblems(p, t, { includeBeige: opts.includeBeige }).length === 0);
    let reason;
    if (legal.length === 0) reason = 'No enemy target in war range';
    else {
      const best = legal.map(t => ({ t, as: asOf.get(`${p.id}:${t.id}`) })).sort((x, y) => y.as.index - x.as.index)[0];
      reason = best.as.tier < minTier
        ? `No acceptable matchup (best: ${best.t.nation_name} — ${best.as.class})`
        : 'Surplus — every target already has its best-suited attackers';
    }
    return { ...p, assigned: undefined, matches: undefined, reason };
  });

  // Attackers with several targets: say why
  const byMember = pool.filter(p => p.load > 0).map(p => {
    const targetsOf = [...p.assigned].sort((x, y) => x.t.priority - y.t.priority);
    let why = null;
    if (targetsOf.length > 1) {
      why = targetsOf.slice(1).map(x => {
        const alt = cand.get(x.t.id).find(c => c.ok && c.a.id !== p.id && !x.t.assignedIds.has(c.a.id) && c.a.load < c.a.cap);
        return alt
          ? `${x.t.nation_name}: also covered because no other free hitter beats ${alt.as.class} there (${x.as.class} here)`
          : `${x.t.nation_name}: no other suitable hitter in range, so ${p.nation_name} also covers it (${x.as.class})`;
      }).join('; ');
    }
    const schedule = scheduleAttacker(p, jobsOf(p));
    return { member: { ...p, assigned: undefined, matches: undefined }, targets: targetsOf.map(x => ({ target: x.t, advantage: x.as.index, class: x.as.class })), why, schedule };
  }).sort((x, y) => y.member.load - x.member.load || num(y.member.score) - num(x.member.score));

  const loads = pool.map(p => p.load);
  const totalAssignments = loads.reduce((s, v) => s + v, 0);
  const fullySlottedCount = assignments.filter(a => a.fullySlotted).length;
  const coveredCount = assignments.filter(a => a.attackers.length > 0).length;
  const classCounts = {};
  for (const a of assignments) for (const at of a.attackers) classCounts[at.matchup.class] = (classCounts[at.matchup.class] || 0) + 1;

  return {
    options: { attackersPerTarget: k, maxPerMember: capLimit, includeBeige: opts.includeBeige, minQuality: minCls.key },
    warRange: { min: WAR_RANGE.MIN_RATIO, max: WAR_RANGE.MAX_RATIO },
    ourMemberCount: pool.length, enemyMemberCount: targets.length, totalTargets: targets.length,
    assignments, unmatched, uncovered, notSelected, unusedMembers, excludedMembers, skippedTargets, byMember,
    droppedForMap: droppedForMap.map(d => ({ attacker: d.attacker.nation_name, target: d.target.nation_name })),
    classCounts, totalAssignments, fullySlottedCount, coveredCount,
    coverage:    targets.length ? Math.round((fullySlottedCount / targets.length) * 100) : 0,
    coverageAny: targets.length ? Math.round((coveredCount / targets.length) * 100) : 0,
    loadStats: {
      used: loads.filter(v => v > 0).length, idle: loads.filter(v => v === 0).length,
      max: loads.length ? Math.max(...loads) : 0, min: loads.length ? Math.min(...loads) : 0,
      avgUsed: loads.filter(v => v > 0).length ? totalAssignments / loads.filter(v => v > 0).length : 0,
    },
    attackersPerTarget: k,
    model: 'Relative military assessment from documented P&W combat rules — not a war-win probability',
  };
}

// ============================================================
// Public entry point — fetches both rosters, then plans
// ============================================================
async function planBlitz(guildId, ourAllianceId, enemyAllianceId, attackersPerTarget = 3, options = {}) {
  const [ourMembers, enemyMembers] = await Promise.all([
    getAllianceMembers(ourAllianceId),
    getAllianceMembers(enemyAllianceId),
  ]);
  return buildPlan(ourMembers, enemyMembers, attackersPerTarget, options);
}

module.exports = { planBlitz, buildPlan, advantage, groundPower, pairingProblems, computeThreats, MAX_OFFENSIVE_SLOTS, MAX_DEFENSIVE_SLOTS, DEFAULT_MIN_QUALITY };
