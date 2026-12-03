// ============================================================
// src/systems/beige/beigeTracker.js
// Fetches watched nations and works out beige timing.
// Keeps every export the rest of the bot already uses
// (getBeigeTargets, formatTimeRemaining, enrichBeigeData, ...).
//
// What changed:
//   - Exit time is computed from the real turn schedule instead of
//     turns × 120 min (which made 60/30/15/5-minute warnings
//     impossible to ever trigger)
//   - ALL watched nations are fetched, not only the ones in beige,
//     so the job can notice when one LEAVES beige
//   - Watched alliances of type 'enemy' AND 'neutral' are included
//   - Pages through big rosters; falls back to a plain query if the
//     paged one is ever rejected
//   - Eligible attackers use the real war range (75%–250%)
// ============================================================

const { pwQuery, getAllianceMembers, MEMBER_POSITIONS } = require('../../utils/pwApi');
const { query, run, queryOne } = require('../../utils/database');
const { beigeExitTime } = require('../../utils/pwTurns');
const { inWarRange } = require('../../utils/warRange');
const logger = require('../../utils/logger');
const sources = require('./beigeSources');

const WATCHED_ALLIANCE_TYPES = ['enemy', 'neutral'];

const NATION_FIELDS = `
  id nation_name leader_name alliance_id alliance_position
  alliance { name }
  score num_cities beige_turns vacation_mode_turns
  soldiers tanks aircraft ships missiles nukes
  offensive_wars_count defensive_wars_count
`;

async function safeQuery(q, vars) {
  try { return await pwQuery(q, vars); } catch (err) {
    logger.warn(`Beige: P&W query failed: ${err.message}`);
    return null;
  }
}

// All members of the watched alliances (paged), with a plain-query fallback
async function fetchAllianceNations(allianceIds) {
  const out = [];
  const MAX_PAGES = 12;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const d = await safeQuery(
      `query BeigeAlliances($ids:[Int], $page:Int) {
         nations(alliance_id:$ids, first:500, page:$page) {
           data { ${NATION_FIELDS} }
           paginatorInfo { hasMorePages }
         }
       }`, { ids: allianceIds, page });

    if (!d?.nations) {
      if (page === 1) {
        // Paged form rejected — fall back to the plain single-page query
        const plain = await safeQuery(
          `query BeigeAlliancesPlain($ids:[Int]) {
             nations(alliance_id:$ids, first:500) { data { ${NATION_FIELDS} } }
           }`, { ids: allianceIds });
        if (!plain?.nations) throw new Error('P&W API returned no nation data');
        return plain.nations.data || [];
      }
      break;
    }
    out.push(...(d.nations.data || []));
    if (!d.nations.paginatorInfo?.hasMorePages) break;
    if (page === MAX_PAGES) logger.warn(`Beige: tracked alliances have more than ${MAX_PAGES * 500} nations — some were not fetched this cycle`);
  }
  return out;
}

// Fetches every nation in the given alliances (paged) plus the individually
// listed nations. Throws if the API gives nothing back, so callers never
// mistake an API outage for "everybody left beige". Returns Map(id -> nation).
// NOTE: alliance results can include applicants — callers decide who counts
// (see isMember) because "individually tracked" nations are always kept.
async function fetchNationsByIds(allianceIds, nationIds) {
  const aIds = [...allianceIds].map(v => parseInt(v)).filter(Boolean);
  const nIds = [...nationIds].map(v => parseInt(v)).filter(Boolean);
  const byId = new Map();

  if (aIds.length > 0) {
    for (const n of await fetchAllianceNations(aIds)) byId.set(String(n.id), n);
  }
  for (let i = 0; i < nIds.length; i += 100) {
    const chunk = nIds.slice(i, i + 100);
    const d = await safeQuery(
      `query BeigeNations($ids:[Int]) { nations(id:$ids, first:100) { data { ${NATION_FIELDS} } } }`,
      { ids: chunk });
    if (!d?.nations) throw new Error('P&W API returned no nation data');
    for (const n of d.nations.data || []) byId.set(String(n.id), n);
  }
  return byId;
}

const isMember = n => MEMBER_POSITIONS.includes((n.alliance_position || '').toUpperCase());

// Does the nation fall under a set of tracked alliances / nations?
// (alliance route = actual members only; a nation listed by ID is always kept)
function matchesSet(n, allianceIds, nationIds) {
  return nationIds.has(String(n.id)) || (allianceIds.has(String(n.alliance_id)) && isMember(n));
}

// ALLIANCE-WIDE tracking only (beige_targets). Same output as before, so
// /beige, /hq, the daily report and /gov-dashboard are unaffected by
// anyone's personal subscriptions.
async function fetchWatchedNations(guildId) {
  const { allianceIds, nationIds } = sources.getAllianceTargetSets(guildId);
  if (allianceIds.size === 0 && nationIds.size === 0) return [];
  const byId = await fetchNationsByIds(allianceIds, nationIds);
  return [...byId.values()].filter(n => matchesSet(n, allianceIds, nationIds));
}

// The shared engine's view: ONE fetch covering both sources.
// Each entry says who is tracking the nation:
//   allianceTracked : on the leadership list (directly or via an alliance)
//   personal        : Map(userId -> [subscription rows that matched])
// A nation tracked by many people (or both sources) is fetched once.
async function fetchTrackedNations(guildId) {
  const alliance = sources.getAllianceTargetSets(guildId);
  const subs = sources.getGuildSubscriptions(guildId);

  const pAlliances = new Set(subs.filter(s => s.target_type === 'alliance').map(s => String(s.target_id)));
  const pNations   = new Set(subs.filter(s => s.target_type === 'nation').map(s => String(s.target_id)));

  const allAlliances = new Set([...alliance.allianceIds, ...pAlliances]);
  const allNations   = new Set([...alliance.nationIds, ...pNations]);
  if (allAlliances.size === 0 && allNations.size === 0) return [];

  const byId = await fetchNationsByIds(allAlliances, allNations);
  const entries = [];

  for (const n of byId.values()) {
    const allianceTracked = matchesSet(n, alliance.allianceIds, alliance.nationIds);
    const personal = new Map();
    for (const s of subs) {
      const hit = s.target_type === 'nation'
        ? String(s.target_id) === String(n.id)
        : String(s.target_id) === String(n.alliance_id) && isMember(n);
      if (!hit) continue;
      const key = String(s.discord_user_id);
      if (!personal.has(key)) personal.set(key, []);
      personal.get(key).push(s);
    }
    if (allianceTracked || personal.size > 0) entries.push({ nation: n, allianceTracked, personal });
  }
  return entries;
}

// Adds exit timing. Same field names as before so other commands keep working.
function enrichBeigeData(nation, now = Date.now()) {
  const exitAt = beigeExitTime(nation.beige_turns, now);
  const minutesRemaining = Math.max(0, (exitAt - now) / 60000);
  return {
    ...nation,
    hoursRemaining: minutesRemaining / 60,
    minutesRemaining,
    expiryDate: new Date(exitAt),
    expiryTimestamp: Math.floor(exitAt / 1000),
    allianceName: nation.alliance?.name || 'None',
  };
}

// Used by /beige, /hq, dashboards, the daily report: nations in beige right now
async function getBeigeTargets(guildId) {
  try {
    const nations = await fetchWatchedNations(guildId);
    const now = Date.now();
    return nations
      .filter(n => (Number(n.beige_turns) || 0) > 0 && (Number(n.vacation_mode_turns) || 0) === 0)
      .map(n => enrichBeigeData(n, now))
      .sort((a, b) => a.minutesRemaining - b.minutesRemaining);
  } catch (error) {
    logger.error(`Error fetching beige targets: ${error.message}`);
    return [];
  }
}

// Our members who could legally declare on a target of this score
async function getEligibleAttackers(guildId, targetScore) {
  try {
    const guildRow = queryOne('SELECT alliance_id FROM guilds WHERE guild_id = ?', [guildId]);
    if (!guildRow?.alliance_id) return [];
    const members = await getAllianceMembers(guildRow.alliance_id);
    return members
      .filter(m =>
        inWarRange(m.score, targetScore) &&
        (Number(m.vacation_mode_turns) || 0) === 0 &&
        (Number(m.offensive_wars_count) || 0) < 5)
      .map(m => ({ ...m, openSlots: 5 - (Number(m.offensive_wars_count) || 0) }))
      .sort((a, b) => b.openSlots - a.openSlots || (Number(b.aircraft) || 0) - (Number(a.aircraft) || 0));
  } catch (error) {
    logger.error(`Error finding eligible attackers: ${error.message}`);
    return [];
  }
}

// ── Legacy helpers (kept so nothing else breaks) ─────────────
function getAlertsDue(nation, intervals) {
  return intervals.filter(i => nation.minutesRemaining <= i);
}
function wasAlertSent(guildId, nationId, interval) {
  return !!queryOne(
    'SELECT id FROM beige_alerts_sent WHERE guild_id = ? AND nation_id = ? AND alert_interval = ?',
    [guildId, parseInt(nationId), interval]);
}
function markAlertSent(guildId, nationId, interval) {
  run(`INSERT OR IGNORE INTO beige_alerts_sent (guild_id, nation_id, alert_interval) VALUES (?, ?, ?)`,
    [guildId, parseInt(nationId), interval]);
}
function cleanOldAlerts(guildId, activeNationIds) {
  if (!activeNationIds || activeNationIds.length === 0) {
    run('DELETE FROM beige_alerts_sent WHERE guild_id = ?', [guildId]);
    return;
  }
  const ph = activeNationIds.map(() => '?').join(',');
  run(`DELETE FROM beige_alerts_sent WHERE guild_id = ? AND nation_id NOT IN (${ph})`,
    [guildId, ...activeNationIds.map(n => parseInt(n))]);
}

function formatTimeRemaining(minutes) {
  if (minutes < 1) return 'Less than 1 minute';
  if (minutes < 60) return `${Math.floor(minutes)}m`;
  const h = Math.floor(minutes / 60);
  const m = Math.floor(minutes % 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

module.exports = {
  fetchWatchedNations, fetchTrackedNations, fetchNationsByIds, isMember, getBeigeTargets, getEligibleAttackers, enrichBeigeData,
  getAlertsDue, wasAlertSent, markAlertSent, cleanOldAlerts, formatTimeRemaining,
  WATCHED_ALLIANCE_TYPES,
};
