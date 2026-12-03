// ============================================================
// src/utils/warRange.js
// Politics & War war range rule (P&W wiki "Nation Formulas"):
//   WAR range  = -25% to +150% of YOUR score  ->  0.75x to 2.5x
//   SPY range  = -60% to +150% of YOUR score  ->  0.40x to 2.5x
//   (official PWPedia "Espionage" page for spy range).
// "+150%" means 150% ABOVE your score, i.e. 250% of it — NOT 1.5x.
// Keep this in ONE place so every feature uses the same rule:
//   attackerRange(target)  = scores of nations that can hit `target`
//   targetRange(attacker)  = scores `attacker` can hit
// ============================================================

const WAR_RANGE = Object.freeze({ MIN_RATIO: 0.75, MAX_RATIO: 2.5 });
const SPY_RANGE = Object.freeze({ MIN_RATIO: 0.4, MAX_RATIO: 2.5 });

// Can an attacker with `attackerScore` declare on `targetScore`?
function inWarRange(attackerScore, targetScore) {
  const a = Number(attackerScore) || 0;
  const t = Number(targetScore) || 0;
  return t >= a * WAR_RANGE.MIN_RATIO && t <= a * WAR_RANGE.MAX_RATIO;
}

// Targets an attacker can hit
function targetRange(attackerScore) {
  const a = Number(attackerScore) || 0;
  return { min: a * WAR_RANGE.MIN_RATIO, max: a * WAR_RANGE.MAX_RATIO };
}

// Attackers that can hit a given target
function attackerRange(targetScore) {
  const t = Number(targetScore) || 0;
  return { min: t / WAR_RANGE.MAX_RATIO, max: t / WAR_RANGE.MIN_RATIO };
}

// Espionage: can a spy from `attackerScore` operate on `targetScore`?
function inSpyRange(attackerScore, targetScore) {
  const a = Number(attackerScore) || 0;
  const t = Number(targetScore) || 0;
  return t >= a * SPY_RANGE.MIN_RATIO && t <= a * SPY_RANGE.MAX_RATIO;
}

// Spies that can operate on a given target
function spyAttackerRange(targetScore) {
  const t = Number(targetScore) || 0;
  return { min: t / SPY_RANGE.MAX_RATIO, max: t / SPY_RANGE.MIN_RATIO };
}

// Human-readable label used in embeds
const WAR_RANGE_LABEL = '−25% to +150% of your score (0.75×–2.5×)';

module.exports = { WAR_RANGE, SPY_RANGE, WAR_RANGE_LABEL, inWarRange, targetRange, attackerRange, inSpyRange, spyAttackerRange };
