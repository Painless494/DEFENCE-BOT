// ============================================================
// src/systems/military/assignmentTracker.js
// Assignments no longer need Accept / Decline buttons. The bot watches for
// the declaration itself: the moment an assigned attacker has an ACTIVE war
// against the nation they were assigned, the assignment becomes "accepted".
//
//   - checked every minute, but only when open assignments exist (no API
//     calls otherwise), by the attacker's NATION (so it works for any
//     alliance and doesn't depend on a war room or alert channel)
//   - which nation is "the attacker" for an assignment:
//       1. blitz assignments carry it in their notes: "(P&W ID: 12345)"
//       2. otherwise the nation linked to the assigned Discord user
//     (a "NOT LINKED" blitz row is attributed to whoever ran the command, so
//      it is matched ONLY by the nation in its notes — never by that person)
//   - only 'assigned' rows move to 'accepted'; completed / cancelled stay put
// ============================================================

const { pwQuery } = require('../../utils/pwApi');
const { query, run } = require('../../utils/database');
const logger = require('../../utils/logger');

const OPEN_STATUS = 'assigned';

function attackerNationIds(assignment, linkByDiscord) {
  const fromNotes = /P&W ID:\s*(\d+)/i.exec(assignment.notes || '');
  if (fromNotes) return [fromNotes[1]];
  const linked = linkByDiscord.get(String(assignment.assigned_to_discord_id));
  return linked ? [String(linked)] : [];
}

async function fetchActiveWarsOf(nationIds) {
  const wars = [];
  for (let i = 0; i < nationIds.length; i += 100) {
    const chunk = nationIds.slice(i, i + 100).map(Number);
    for (let page = 1; page <= 5; page++) {
      const d = await pwQuery(
        `query AssignmentWars($ids:[Int],$page:Int){ wars(nation_id:$ids, active:true, first:100, page:$page){
           data { id attid defid } paginatorInfo { hasMorePages } } }`, { ids: chunk, page });
      if (!d?.wars) return null;                         // API problem: change nothing
      wars.push(...(d.wars.data || []));
      if (!d.wars.paginatorInfo?.hasMorePages) break;
    }
  }
  return wars;
}

// Marks assignments accepted for one guild; returns how many were accepted
async function acceptDeclaredAssignments(guildId, nowIso = new Date(Date.now()).toISOString()) {
  const open = query(
    `SELECT * FROM target_assignments WHERE guild_id = ? AND status = ? AND (expires_at IS NULL OR expires_at > ?)`,
    [guildId, OPEN_STATUS, nowIso]).rows;
  if (open.length === 0) return 0;

  const linkByDiscord = new Map(query('SELECT discord_user_id, nation_id FROM nation_links WHERE guild_id = ?', [guildId])
    .rows.map(r => [String(r.discord_user_id), r.nation_id]));
  const wanted = open.map(a => ({ a, ids: attackerNationIds(a, linkByDiscord) })).filter(x => x.ids.length);
  if (wanted.length === 0) return 0;

  const wars = await fetchActiveWarsOf([...new Set(wanted.flatMap(x => x.ids))]);
  if (!wars) return 0;
  const declared = new Set(wars.map(w => `${w.attid}>${w.defid}`));

  let accepted = 0;
  for (const { a, ids } of wanted) {
    if (ids.some(id => declared.has(`${id}>${a.target_nation_id}`))) {
      run(`UPDATE target_assignments SET status = 'accepted', updated_at = datetime('now') WHERE id = ? AND status = ?`, [a.id, OPEN_STATUS]);
      accepted++;
      logger.info(`Assignment #${a.id} auto-accepted: attacker declared war on ${a.target_nation_name || a.target_nation_id}`);
    }
  }
  return accepted;
}

async function checkAssignmentDeclarations() {
  for (const g of query('SELECT DISTINCT guild_id FROM target_assignments WHERE status = ?', [OPEN_STATUS]).rows) {
    try { await acceptDeclaredAssignments(g.guild_id); }
    catch (err) { logger.error(`Assignment auto-accept error (guild ${g.guild_id}): ${err.message}`); }
  }
}

module.exports = { acceptDeclaredAssignments, checkAssignmentDeclarations, attackerNationIds };
