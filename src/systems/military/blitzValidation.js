// ============================================================
// src/systems/military/blitzValidation.js
// Final check of a saved plan against LIVE data, run before it becomes real
// (assignments + war rooms). Plans can be hours old: scores move, members
// leave, targets go to beige or vacation, war slots fill up.
//
// Re-checks every pairing: both nations still in the expected alliances,
// current scores in war range, offensive/defensive slots (current wars + the
// planned ones), beige (per the plan's setting), vacation, activity.
// Returns the exact problems so an officer can fix or regenerate — a stale
// plan is never converted silently.
// ============================================================

const { getAllianceMembers } = require('../../utils/pwApi');
const { pairingProblems } = require('./blitzPlanner');
const Model = require('./combatModel');

const INACTIVE_DAYS = 7;

async function revalidateDraft({ plan, pairs, ourAllianceId, now = Date.now() }) {
  const [ours, enemy] = await Promise.all([
    getAllianceMembers(ourAllianceId, { fresh: true }),
    getAllianceMembers(plan.enemy_alliance_id, { fresh: true }),
  ]);
  const ourById = new Map(ours.map(n => [String(n.id), n]));
  const enemyById = new Map(enemy.map(n => [String(n.id), n]));
  const opts = plan.options || {};
  const includeBeige = !!opts.includeBeige;
  const minTier = (Model.classByKey(opts.minQuality) || Model.classByKey('ACCEPTABLE')).tier;

  const perAttacker = new Map(), perTarget = new Map();
  for (const p of pairs) {
    perAttacker.set(String(p.attacker_id), (perAttacker.get(String(p.attacker_id)) || 0) + 1);
    perTarget.set(String(p.target_id), (perTarget.get(String(p.target_id)) || 0) + 1);
  }

  const problems = [], warnings = [];
  for (const p of pairs) {
    const att = ourById.get(String(p.attacker_id)), tgt = enemyById.get(String(p.target_id));
    const issues = [];
    if (!att) issues.push(`${p.attacker_name} is no longer a member of our alliance`);
    if (!tgt) issues.push(`${p.target_name} is no longer a member of ${plan.enemy_alliance_name || 'the enemy alliance'}`);
    if (att && tgt) {
      issues.push(...pairingProblems(att, tgt, {
        includeBeige,
        plannedAttackerLoad: perAttacker.get(String(p.attacker_id)) - 1,
        plannedTargetLoad: perTarget.get(String(p.target_id)) - 1,
      }).map(t => t.replace(/^attacker /, `${att.nation_name} `).replace(/^target /, `${tgt.nation_name} `)));
      if (att.last_active && (now - Date.parse(String(att.last_active).replace(' ', 'T') + (/(Z|[+-]\d\d:?\d\d)$/.test(att.last_active) ? '' : 'Z'))) / 86400000 > INACTIVE_DAYS) {
        issues.push(`${att.nation_name} has been inactive for more than ${INACTIVE_DAYS} days`);
      }
      const as = Model.assessMatchup(att, tgt);
      if (!issues.length && as.tier < minTier) {
        warnings.push({ pair: p, text: `${att.nation_name} → ${tgt.nation_name} is now ${as.class} (below the plan's ${opts.minQuality || 'ACCEPTABLE'} floor)` });
      }
    }
    if (issues.length) problems.push({ pair: p, issues });
  }
  return { ok: problems.length === 0, problems, warnings, checked: pairs.length };
}

module.exports = { revalidateDraft };
