// ============================================================
// src/utils/pwTurns.js
// Politics & War turn timing.
//   - A turn lasts 2 hours (12 per day); day change is 00:00 UTC,
//     so turns tick on every even UTC hour.
//   - beige_turns = N means beige ends at the N-th turn change from
//     now: next change + (N-1) more turns.
// If your server ever observes ticks at odd hours, set the env var
// PW_TURN_OFFSET_MINUTES (e.g. 60) — the bot also warns in the log
// when observed ticks don't line up with this schedule.
// ============================================================

const TURN_MS   = 2 * 60 * 60 * 1000;
const OFFSET_MS = (parseInt(process.env.PW_TURN_OFFSET_MINUTES, 10) || 0) * 60 * 1000;

// The next turn change strictly after `now`
function nextTurnChange(now = Date.now()) {
  return Math.floor((now - OFFSET_MS) / TURN_MS) * TURN_MS + OFFSET_MS + TURN_MS;
}

// The most recent turn change at or before `now`
function lastTurnChange(now = Date.now()) {
  return nextTurnChange(now) - TURN_MS;
}

// Exact moment (ms) a nation with `turns` beige turns left leaves beige
function beigeExitTime(turns, now = Date.now()) {
  const n = Math.max(1, Number(turns) || 1);
  return nextTurnChange(now) + (n - 1) * TURN_MS;
}

// Did a turn change happen in the window (fromMs, toMs] ?
function turnChangedBetween(fromMs, toMs) {
  return nextTurnChange(fromMs) <= toMs;
}

module.exports = { TURN_MS, nextTurnChange, lastTurnChange, beigeExitTime, turnChangedBetween };
