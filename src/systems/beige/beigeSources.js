// ============================================================
// src/systems/beige/beigeSources.js
// The two INDEPENDENT sources that feed the one beige engine:
//
//   1. ALLIANCE tracking  (beige_targets)        — leadership, via /watch
//   2. PERSONAL tracking  (beige_subscriptions)  — each member, via /mybeige
//
// Plus the per-member DM mode for alliance-tracked targets
// (beige_dm_mode: off | assigned | all) and the per-recipient
// "already sent" log (beige_dm_sent) used for de-duplication.
//
// Nothing in here talks to Discord or the P&W API, and the routing
// function (resolveRecipients) is pure so it can be unit-tested.
// ============================================================

const { query, queryOne, run } = require('../../utils/database');

const LIMITS = Object.freeze({ nations: 25, alliances: 5 });
const DM_MODES = Object.freeze(['off', 'assigned', 'all']);
const DEFAULT_DM_MODE = 'assigned';

// Assignment states that still count as "assigned to me"
const ACTIVE_ASSIGNMENT_STATUSES = ['assigned', 'accepted', 'in_progress'];

const sid = v => String(v);

// ── ALLIANCE-WIDE TARGETS (leadership) ───────────────────────
function addAllianceTarget(guildId, type, targetId, name, addedBy) {
  run(
    `INSERT OR IGNORE INTO beige_targets (guild_id, target_type, target_id, target_name, added_by)
     VALUES (?, ?, ?, ?, ?)`,
    [guildId, type, parseInt(targetId), name || null, addedBy || null]
  );
}

function removeAllianceTarget(guildId, type, targetId) {
  run('DELETE FROM beige_targets WHERE guild_id = ? AND target_type = ? AND target_id = ?',
    [guildId, type, parseInt(targetId)]);
}

function getAllianceTargets(guildId) {
  return query('SELECT * FROM beige_targets WHERE guild_id = ?', [guildId]).rows;
}

function getAllianceTargetSets(guildId) {
  const allianceIds = new Set();
  const nationIds = new Set();
  for (const r of getAllianceTargets(guildId)) {
    (r.target_type === 'alliance' ? allianceIds : nationIds).add(sid(r.target_id));
  }
  return { allianceIds, nationIds };
}

// ── PERSONAL SUBSCRIPTIONS (members) ─────────────────────────
function getUserSubscriptions(guildId, userId) {
  return query(
    `SELECT * FROM beige_subscriptions WHERE guild_id = ? AND discord_user_id = ?
     ORDER BY target_type, target_name`,
    [guildId, userId]
  ).rows;
}

// Engine-side only. Never exposed through a command.
function getGuildSubscriptions(guildId) {
  return query('SELECT * FROM beige_subscriptions WHERE guild_id = ?', [guildId]).rows;
}

function countUserSubscriptions(guildId, userId) {
  const rows = getUserSubscriptions(guildId, userId);
  return {
    nations: rows.filter(r => r.target_type === 'nation').length,
    alliances: rows.filter(r => r.target_type === 'alliance').length,
  };
}

// Returns { ok, reason, duplicate }
function addSubscription(guildId, userId, type, targetId, name) {
  const existing = queryOne(
    `SELECT id FROM beige_subscriptions
     WHERE guild_id = ? AND discord_user_id = ? AND target_type = ? AND target_id = ?`,
    [guildId, userId, type, parseInt(targetId)]
  );
  if (existing) return { ok: false, duplicate: true, reason: 'already on your list' };

  const counts = countUserSubscriptions(guildId, userId);
  const limit = type === 'nation' ? LIMITS.nations : LIMITS.alliances;
  if (counts[type === 'nation' ? 'nations' : 'alliances'] >= limit) {
    return { ok: false, reason: `you've reached the limit of ${limit} ${type === 'nation' ? 'nations' : 'alliances'}` };
  }

  run(
    `INSERT INTO beige_subscriptions (guild_id, discord_user_id, target_type, target_id, target_name)
     VALUES (?, ?, ?, ?, ?)`,
    [guildId, userId, type, parseInt(targetId), name || null]
  );
  return { ok: true };
}

function removeSubscription(guildId, userId, type, targetId) {
  const existing = queryOne(
    `SELECT id FROM beige_subscriptions
     WHERE guild_id = ? AND discord_user_id = ? AND target_type = ? AND target_id = ?`,
    [guildId, userId, type, parseInt(targetId)]
  );
  if (!existing) return false;
  run('DELETE FROM beige_subscriptions WHERE id = ?', [existing.id]);
  return true;
}

// ── DM MODE FOR ALLIANCE-TRACKED TARGETS ─────────────────────
function getDmMode(guildId, userId) {
  const row = queryOne(
    'SELECT mode FROM beige_dm_mode WHERE guild_id = ? AND discord_user_id = ?',
    [guildId, userId]
  );
  return DM_MODES.includes(row?.mode) ? row.mode : DEFAULT_DM_MODE;
}

function setDmMode(guildId, userId, mode) {
  if (!DM_MODES.includes(mode)) throw new Error(`Invalid beige DM mode: ${mode}`);
  run(
    `INSERT INTO beige_dm_mode (guild_id, discord_user_id, mode, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(guild_id, discord_user_id) DO UPDATE SET mode = excluded.mode, updated_at = datetime('now')`,
    [guildId, userId, mode]
  );
}

// Explicit rows only — members without a row are on the default ('assigned')
function getDmModes(guildId) {
  const map = new Map();
  for (const r of query('SELECT discord_user_id, mode FROM beige_dm_mode WHERE guild_id = ?', [guildId]).rows) {
    if (DM_MODES.includes(r.mode)) map.set(sid(r.discord_user_id), r.mode);
  }
  return map;
}

// ── ASSIGNMENTS ──────────────────────────────────────────────
// nationId -> Set(discordUserId) for assignments that are still live.
// A cancelled / completed assignment, or one past its expiry, is NOT live,
// so assignment-based alerts stop as soon as the assignment does.
// Blitz-convert rows for attackers with no linked Discord account are
// attributed to the plan's creator and tagged "NOT LINKED"; those are
// placeholders, not real assignments, so they are skipped here.
function getAssignedUsersByNation(guildId, nowIso = new Date(Date.now()).toISOString()) {
  const ph = ACTIVE_ASSIGNMENT_STATUSES.map(() => '?').join(',');
  const rows = query(
    `SELECT target_nation_id, assigned_to_discord_id FROM target_assignments
     WHERE guild_id = ? AND status IN (${ph})
       AND (expires_at IS NULL OR expires_at > ?)
       AND (notes IS NULL OR notes NOT LIKE '%NOT LINKED%')`,
    [guildId, ...ACTIVE_ASSIGNMENT_STATUSES, nowIso]
  ).rows;
  const map = new Map();
  for (const r of rows) {
    if (!r.assigned_to_discord_id) continue;
    const key = sid(r.target_nation_id);
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(sid(r.assigned_to_discord_id));
  }
  return map;
}

// ── PER-RECIPIENT DE-DUPLICATION LOG ─────────────────────────
// alert_interval: minutes-before-exit for warnings, 0 for the "ended" alert
function getDmSent(guildId, nationId, userId) {
  return new Set(query(
    `SELECT alert_interval FROM beige_dm_sent
     WHERE guild_id = ? AND nation_id = ? AND discord_user_id = ?`,
    [guildId, parseInt(nationId), userId]
  ).rows.map(r => r.alert_interval));
}

function markDmSent(guildId, nationId, userId, intervals, now = Date.now()) {
  for (const i of intervals) {
    run(
      `INSERT OR IGNORE INTO beige_dm_sent (guild_id, nation_id, discord_user_id, alert_interval, sent_at)
       VALUES (?, ?, ?, ?, ?)`,
      [guildId, parseInt(nationId), userId, i, now]
    );
  }
}

function clearDmSent(guildId, nationId) {
  run('DELETE FROM beige_dm_sent WHERE guild_id = ? AND nation_id = ?', [guildId, parseInt(nationId)]);
}

// ── ROUTING (pure) ───────────────────────────────────────────
// Why a person is hearing about a nation. Labels are shown to the
// recipient so they always know which list / setting caused the alert.
const REASON = {
  assigned: { code: 'assigned', label: '📌 Assigned to you (alliance target)' },
  all:      { code: 'all',      label: '🛡️ Alliance-tracked — your ALL mode' },
  personalNation:   () => ({ code: 'personal', label: '⭐ On your personal list' }),
  personalAlliance: name => ({ code: 'personal', label: `⭐ Your personal list — via alliance ${name || 'tracking'}` }),
};

// Decides who is DM'd about ONE nation. One entry per person, no matter
// how many sources match — reasons are merged so they get a single message.
//
//   allianceTracked : is the nation on the alliance-wide tracking list?
//   assignedUsers   : Set of users with a live assignment on this nation
//   dmModes         : Map(userId -> 'off'|'assigned'|'all') explicit rows
//   personal        : Map(userId -> [subscription rows that matched])
//
// Alliance sources obey the member's DM mode; PERSONAL subscriptions never
// do — they always notify their owner.
function resolveRecipients({ allianceTracked, assignedUsers, dmModes, personal }) {
  const out = new Map();
  const add = (userId, reason) => {
    const key = sid(userId);
    if (!out.has(key)) out.set(key, []);
    const list = out.get(key);
    if (!list.some(r => r.label === reason.label)) list.push(reason);
  };

  if (allianceTracked) {
    const modeOf = u => dmModes?.get(sid(u)) || DEFAULT_DM_MODE;
    for (const u of assignedUsers || []) {
      if (modeOf(u) !== 'off') add(u, REASON.assigned);          // 'assigned' and 'all'
    }
    for (const [u, mode] of dmModes || []) {
      if (mode === 'all') add(u, REASON.all);
    }
  }

  for (const [u, subs] of personal || []) {
    for (const s of subs) {
      add(u, s.target_type === 'alliance' ? REASON.personalAlliance(s.target_name) : REASON.personalNation());
    }
  }
  return out;
}

module.exports = {
  LIMITS, DM_MODES, DEFAULT_DM_MODE,
  addAllianceTarget, removeAllianceTarget, getAllianceTargets, getAllianceTargetSets,
  getUserSubscriptions, getGuildSubscriptions, countUserSubscriptions, addSubscription, removeSubscription,
  getDmMode, setDmMode, getDmModes,
  getAssignedUsersByNation,
  getDmSent, markDmSent, clearDmSent,
  resolveRecipients,
};
