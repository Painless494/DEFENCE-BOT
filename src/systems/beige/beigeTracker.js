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
  for (let page = 1; page <= 6; page++) {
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
  }
  return out;
}

// Every nation the guild is watching, in ANY state (beige or not).
// Throws if the API gives nothing back, so callers never mistake an
// API outage for "everybody left beige".
async function fetchWatchedNations(guildId) {
  const allianceIds = query(
    `SELECT alliance_id FROM alliance_watchlist
     WHERE guild_id = ? AND watchlist_type IN (${WATCHED_ALLIANCE_TYPES.map(() => '?').join(',')})`,
    [guildId, ...WATCHED_ALLIANCE_TYPES]
  ).rows.map(r => parseInt(r.alliance_id)).filter(Boolean);

  const nationIds = query('SELECT nation_id FROM nation_watchlist WHERE guild_id = ?', [guildId])
    .rows.map(r => parseInt(r.nation_id)).filter(Boolean);

  const byId = new Map();

  if (allianceIds.length > 0) {
    const nations = await fetchAllianceNations(allianceIds);
    for (const n of nations) {
      // Applicants aren't real members — skip them
      if (!MEMBER_POSITIONS.includes((n.alliance_position || '').toUpperCase())) continue;
      byId.set(String(n.id), n);
    }
  }

  for (let i = 0; i < nationIds.length; i += 100) {
    const chunk = nationIds.slice(i, i + 100);
    const d = await safeQuery(
      `query BeigeNations($ids:[Int]) { nations(id:$ids, first:100) { data { ${NATION_FIELDS} } } }`,
      { ids: chunk });
    if (!d?.nations) throw new Error('P&W API returned no nation data');
    for (const n of d.nations.data || []) byId.set(String(n.id), n); // individually watched: always kept
  }

  return [...byId.values()];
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
  fetchWatchedNations, getBeigeTargets, getEligibleAttackers, enrichBeigeData,
  getAlertsDue, wasAlertSent, markAlertSent, cleanOldAlerts, formatTimeRemaining,
  WATCHED_ALLIANCE_TYPES,
};
