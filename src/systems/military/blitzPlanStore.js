// ============================================================
// src/systems/military/blitzPlanStore.js
// Saved, EDITABLE blitz plans.
//
// /blitzplan generate saves the bot's smart plan as a DRAFT. Leadership can then
// change it — move an attacker to another target, add, remove, swap — and
// /blitzplan convert turns exactly that edited draft into assignments and
// planned war rooms.
//
// Every edit is checked against the real game rules so a hand-edited plan can
// never contain something that cannot actually be declared:
//   - war range: the target must be within -25%..+150% of the attacker's score
//   - a target can only be in 3 defensive wars  -> max 3 attackers per target
//   - an attacker has 5 offensive slots          -> max 5 targets per attacker
//   - no duplicate attacker/target pair
// Two kinds of limits are kept apart:
//   GAME limits   (3 defensive / 5 offensive slots) — can never be exceeded
//   PLAN limits   the generate settings saved with the draft (attackers per
//                 target, max targets per member) — an authorised officer can
//                 deliberately exceed them with override, up to the game limits
// ============================================================

const { query, queryOne, run } = require('../../utils/database');
const { inWarRange } = require('../../utils/warRange');

const MAX_ATTACKERS_PER_TARGET = 3;
const MAX_TARGETS_PER_ATTACKER = 5;

const num = v => Number(v) || 0;
const nat = n => ({ id: n.id, name: n.nation_name || n.name, score: num(n.score), cities: num(n.num_cities ?? n.cities) });

// ── Saving the generated plan ────────────────────────────────
function saveDraft(guildId, enemy, plan, createdBy) {
  // one draft per enemy: generating again replaces the previous draft
  const old = query(`SELECT id FROM blitz_plans WHERE guild_id = ? AND enemy_alliance_id = ? AND status = 'draft'`, [guildId, enemy.id]).rows;
  for (const o of old) { run('DELETE FROM blitz_plan_pairs WHERE plan_id = ?', [o.id]); run('DELETE FROM blitz_plans WHERE id = ?', [o.id]); }

  run(`INSERT INTO blitz_plans (guild_id, enemy_alliance_id, enemy_alliance_name, created_by, opts) VALUES (?, ?, ?, ?, ?)`,
    [guildId, enemy.id, enemy.name, createdBy, JSON.stringify(plan.options || {})]);
  const planId = queryOne(`SELECT id FROM blitz_plans WHERE guild_id = ? ORDER BY id DESC LIMIT 1`, [guildId]).id;

  plan.assignments.forEach((a, order) => {
    for (const att of a.attackers) {
      run(`INSERT OR IGNORE INTO blitz_plan_pairs
           (plan_id, target_id, target_name, target_score, target_cities, target_order, attacker_id, attacker_name, attacker_score, attacker_cities, source,
            match_class, match_index, match_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?, ?)`,
        [planId, a.target.id, a.target.nation_name, num(a.target.score), num(a.target.num_cities), order,
         att.id, att.nation_name, num(att.score), num(att.num_cities),
         att.matchup?.class || null, att.matchup?.index ?? null, att.matchup?.summary || null]);
    }
  });
  return planId;
}

// Latest draft (optionally for one enemy alliance)
function getDraft(guildId, enemyAllianceId = null) {
  const plan = enemyAllianceId
    ? queryOne(`SELECT * FROM blitz_plans WHERE guild_id = ? AND status = 'draft' AND enemy_alliance_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1`, [guildId, enemyAllianceId])
    : queryOne(`SELECT * FROM blitz_plans WHERE guild_id = ? AND status = 'draft' ORDER BY updated_at DESC, id DESC LIMIT 1`, [guildId]);
  if (!plan) return null;
  return { plan: withOpts(plan), pairs: getPairs(plan.id) };
}

// The generate settings saved with a plan (attackers per target, max per member, ...)
function parseOpts(plan) { try { return JSON.parse(plan.opts || '{}') || {}; } catch { return {}; } }
const withOpts = plan => ({ ...plan, options: parseOpts(plan) });

// limits that apply to edits: the plan's own settings (never above the game limits),
// or just the game limits when an officer overrides
function limitsFor(planId, override = false) {
  const plan = queryOne('SELECT opts FROM blitz_plans WHERE id = ?', [planId]);
  const o = plan ? parseOpts(plan) : {};
  const perTarget = Math.min(MAX_ATTACKERS_PER_TARGET, parseInt(o.attackersPerTarget) || MAX_ATTACKERS_PER_TARGET);
  const perAttacker = Math.min(MAX_TARGETS_PER_ATTACKER, parseInt(o.maxPerMember) || MAX_TARGETS_PER_ATTACKER);
  return override
    ? { perTarget: MAX_ATTACKERS_PER_TARGET, perAttacker: MAX_TARGETS_PER_ATTACKER, planPerTarget: perTarget, planPerAttacker: perAttacker, override: true }
    : { perTarget, perAttacker, planPerTarget: perTarget, planPerAttacker: perAttacker, override: false };
}

const getPairs = planId => query('SELECT * FROM blitz_plan_pairs WHERE plan_id = ? ORDER BY target_order, target_id, id', [planId]).rows;
const touch = planId => run(`UPDATE blitz_plans SET updated_at = datetime('now') WHERE id = ?`, [planId]);

// ── Views of the pairs ───────────────────────────────────────
function groupByTarget(pairs) {
  const map = new Map();
  for (const p of pairs) {
    if (!map.has(p.target_id)) map.set(p.target_id, {
      target: { id: p.target_id, name: p.target_name, score: p.target_score, cities: p.target_cities, order: p.target_order }, attackers: [] });
    map.get(p.target_id).attackers.push({ id: p.attacker_id, name: p.attacker_name, score: p.attacker_score, cities: p.attacker_cities, source: p.source, matchClass: p.match_class, matchIndex: p.match_index, matchReason: p.match_reason });
  }
  return [...map.values()].sort((a, b) => a.target.order - b.target.order);
}

function groupByAttacker(pairs) {
  const map = new Map();
  for (const p of pairs) {
    if (!map.has(p.attacker_id)) map.set(p.attacker_id, {
      attacker: { id: p.attacker_id, name: p.attacker_name, score: p.attacker_score, cities: p.attacker_cities }, targets: [] });
    map.get(p.attacker_id).targets.push({ id: p.target_id, name: p.target_name, score: p.target_score, cities: p.target_cities, source: p.source, matchClass: p.match_class });
  }
  return [...map.values()].sort((a, b) => b.targets.length - a.targets.length || (b.attacker.score - a.attacker.score));
}

const summarize = pairs => ({
  targets: new Set(pairs.map(p => p.target_id)).size,
  assignments: pairs.length,
  attackers: new Set(pairs.map(p => p.attacker_id)).size,
  manual: pairs.filter(p => p.source === 'manual').length,
});

// ── Validation (pure, over the current pairs) ────────────────
function validatePair(pairs, target, attacker, { ignore, limits } = {}) {
  const perTarget = limits?.perTarget ?? MAX_ATTACKERS_PER_TARGET;
  const perAttacker = limits?.perAttacker ?? MAX_TARGETS_PER_ATTACKER;
  const hint = (cfg, game) => (cfg < game ? ` This plan was generated with a limit of ${cfg}; an authorised officer can exceed it deliberately with \`override:true\` (up to ${game}).` : '');
  const live = ignore ? pairs.filter(p => !(String(p.target_id) === String(ignore.targetId) && String(p.attacker_id) === String(ignore.attackerId))) : pairs;
  if (live.some(p => String(p.target_id) === String(target.id) && String(p.attacker_id) === String(attacker.id))) {
    return `${attacker.name} is already assigned to ${target.name}.`;
  }
  if (!inWarRange(attacker.score, target.score)) {
    return `${attacker.name} (⭐ ${Math.round(attacker.score).toLocaleString()}) cannot declare on ${target.name} (⭐ ${Math.round(target.score).toLocaleString()}) — ` +
           `out of war range (−25% to +150%: ${Math.round(attacker.score * 0.75).toLocaleString()}–${Math.round(attacker.score * 2.5).toLocaleString()}).`;
  }
  if (live.filter(p => String(p.target_id) === String(target.id)).length >= perTarget) {
    return perTarget >= MAX_ATTACKERS_PER_TARGET
      ? `${target.name} already has ${MAX_ATTACKERS_PER_TARGET} attackers — a nation can only be in ${MAX_ATTACKERS_PER_TARGET} defensive wars. Remove or move one first.`
      : `${target.name} already has the ${perTarget} attacker(s) this plan allows per target.${hint(perTarget, MAX_ATTACKERS_PER_TARGET)}`;
  }
  if (live.filter(p => String(p.attacker_id) === String(attacker.id)).length >= perAttacker) {
    return perAttacker >= MAX_TARGETS_PER_ATTACKER
      ? `${attacker.name} already has ${MAX_TARGETS_PER_ATTACKER} targets — the maximum number of offensive wars.`
      : `${attacker.name} already has the ${perAttacker} target(s) this plan allows per member.${hint(perAttacker, MAX_TARGETS_PER_ATTACKER)}`;
  }
  return null;
}

function nextTargetOrder(pairs, targetId) {
  const existing = pairs.find(p => String(p.target_id) === String(targetId));
  return existing ? existing.target_order : Math.max(-1, ...pairs.map(p => p.target_order)) + 1;
}

function insertPair(planId, pairs, target, attacker, source = 'manual', order = null) {
  run(`INSERT INTO blitz_plan_pairs
       (plan_id, target_id, target_name, target_score, target_cities, target_order, attacker_id, attacker_name, attacker_score, attacker_cities, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [planId, target.id, target.name, target.score, target.cities, order ?? nextTargetOrder(pairs, target.id),
     attacker.id, attacker.name, attacker.score, attacker.cities, source]);
}

// ── Edits. Each returns { ok:true } or { ok:false, error } ───
function addPair(planId, targetIn, attackerIn, { override = false } = {}) {
  const target = nat(targetIn), attacker = nat(attackerIn);
  const pairs = getPairs(planId);
  const error = validatePair(pairs, target, attacker, { limits: limitsFor(planId, override) });
  if (error) return { ok: false, error };
  insertPair(planId, pairs, target, attacker);
  touch(planId);
  return { ok: true };
}

function removePair(planId, targetId, attackerId) {
  const hit = queryOne('SELECT id FROM blitz_plan_pairs WHERE plan_id = ? AND target_id = ? AND attacker_id = ?', [planId, targetId, attackerId]);
  if (!hit) return { ok: false, error: 'That attacker is not assigned to that target in this plan.' };
  run('DELETE FROM blitz_plan_pairs WHERE id = ?', [hit.id]);
  touch(planId);
  return { ok: true };
}

// Moves one attacker from one of their current targets to another target
function movePair(planId, attackerId, fromTargetId, toTargetIn, { override = false } = {}) {
  const pairs = getPairs(planId);
  const cur = pairs.find(p => String(p.attacker_id) === String(attackerId) && String(p.target_id) === String(fromTargetId));
  if (!cur) return { ok: false, error: 'That attacker is not assigned to that target in this plan.' };
  const to = nat(toTargetIn);
  if (String(to.id) === String(fromTargetId)) return { ok: false, error: 'They are already on that target.' };
  const attacker = { id: cur.attacker_id, name: cur.attacker_name, score: cur.attacker_score, cities: cur.attacker_cities };
  const error = validatePair(pairs, to, attacker, { ignore: { targetId: fromTargetId, attackerId }, limits: limitsFor(planId, override) });
  if (error) return { ok: false, error };
  run('DELETE FROM blitz_plan_pairs WHERE id = ?', [cur.id]);
  insertPair(planId, pairs.filter(p => p.id !== cur.id), to, attacker);
  touch(planId);
  return { ok: true };
}

// Two attackers trade targets. Each must have exactly one target (otherwise use move).
function swapAttackers(planId, attackerAId, attackerBId, { override = false } = {}) {
  const pairs = getPairs(planId);
  const a = pairs.filter(p => String(p.attacker_id) === String(attackerAId));
  const b = pairs.filter(p => String(p.attacker_id) === String(attackerBId));
  if (a.length !== 1 || b.length !== 1) return { ok: false, error: 'Swap works when each attacker has exactly one target. Use `/blitzplan move` for attackers with several.' };
  const [pa] = a, [pb] = b;
  const A = { id: pa.attacker_id, name: pa.attacker_name, score: pa.attacker_score, cities: pa.attacker_cities };
  const B = { id: pb.attacker_id, name: pb.attacker_name, score: pb.attacker_score, cities: pb.attacker_cities };
  const TA = { id: pa.target_id, name: pa.target_name, score: pa.target_score, cities: pa.target_cities };
  const TB = { id: pb.target_id, name: pb.target_name, score: pb.target_score, cities: pb.target_cities };
  if (String(TA.id) === String(TB.id)) return { ok: false, error: 'Both are on the same target already.' };

  const without = pairs.filter(p => p.id !== pa.id && p.id !== pb.id);
  const lim = limitsFor(planId, override);
  const e1 = validatePair(without, TB, A, { limits: lim }), e2 = validatePair(without, TA, B, { limits: lim });
  if (e1 || e2) return { ok: false, error: e1 || e2 };
  run('DELETE FROM blitz_plan_pairs WHERE id IN (?, ?)', [pa.id, pb.id]);
  insertPair(planId, without, TB, A, 'manual', pb.target_order);   // each target keeps its place in the list
  insertPair(planId, without, TA, B, 'manual', pa.target_order);
  touch(planId);
  return { ok: true };
}

// Matchup class/index/explanation for a pair (set from the generator or recomputed after an edit)
function setMatch(planId, targetId, attackerId, m) {
  run('UPDATE blitz_plan_pairs SET match_class = ?, match_index = ?, match_reason = ? WHERE plan_id = ? AND target_id = ? AND attacker_id = ?',
    [m?.class || null, m?.index ?? null, m?.summary || null, planId, targetId, attackerId]);
}

function markConverted(planId, blitzId) {
  run(`UPDATE blitz_plans SET status = 'converted', blitz_id = ?, updated_at = datetime('now') WHERE id = ?`, [blitzId, planId]);
}

module.exports = {
  MAX_ATTACKERS_PER_TARGET, MAX_TARGETS_PER_ATTACKER,
  saveDraft, getDraft, getPairs, groupByTarget, groupByAttacker, summarize,
  validatePair, limitsFor, parseOpts, addPair, removePair, movePair, swapAttackers, setMatch, markConverted,
};
