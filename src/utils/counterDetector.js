const { pwQuery } = require('./pwApi');
const { query, run, queryOne } = require('./database');
const logger = require('./logger');
// Treaty types that mean "an attack on them is an attack we may answer"
const COUNTER_TREATY_TYPES = ['MDP', 'MDOAP', 'ODP', 'ODOAP', 'PROTECTORATE'];
const GAME_SOURCE = 'auto-sync';   // rows written by the in-game sync (everything else was typed in by hand)

// The API spells types like "MDoAP" / "Protectorate"; store one canonical form.
function normalizeTreatyType(raw) {
  const k = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const known = ['MDP', 'MDOAP', 'ODP', 'ODOAP', 'PROTECTORATE', 'NAP', 'PIAT', 'NPT'];
  return known.includes(k) ? k : (k || 'UNKNOWN');
}

// Live treaties of an alliance straight from the game.
// Returns null when the game could not be reached (so callers never treat an
// outage as "all treaties were cancelled"), otherwise [{ type, partnerId, partnerName }].
async function fetchLiveTreaties(allianceId) {
  const shape = extra => `query T($id:[Int]){alliances(id:$id,first:1){data{treaties{id alliance1_id alliance2_id treaty_type ${extra} alliance1{id name}alliance2{id name}}}}}`;
  let data = null;
  // 'approved' filters out pending proposals; fall back to the original, known-good query if the API rejects it
  for (const extra of ['approved', '']) {
    try { data = await pwQuery(shape(extra), { id: [parseInt(allianceId)] }); if (data?.alliances) break; }
    catch (err) { logger.debug(`Treaty query variant failed (${extra || 'base'}): ${err.message}`); data = null; }
  }
  const alliance = data?.alliances?.data?.[0];
  if (!alliance || !Array.isArray(alliance.treaties)) return null;

  const out = [];
  for (const t of alliance.treaties) {
    if (t.approved === false) continue;                      // proposal, not a treaty yet
    const mine = String(t.alliance1_id) === String(allianceId);
    const partnerId = mine ? t.alliance2_id : t.alliance1_id;
    const partnerName = mine ? t.alliance2?.name : t.alliance1?.name;
    if (!partnerId || !partnerName) continue;
    out.push({ type: normalizeTreatyType(t.treaty_type), partnerId: parseInt(partnerId), partnerName });
  }
  return out;
}

// Makes the treaties table MATCH the game:
//   - adds / refreshes every live treaty
//   - REMOVES rows this sync created earlier that are no longer in the game
//     (this was the bug: ended treaties used to stay on the list forever)
//   - never touches rows a person typed in (they only get their notes kept)
// Does nothing at all if the game could not be reached.
async function syncTreatiesFromPW(guildId, allianceId) {
  try {
    const live = await fetchLiveTreaties(allianceId);
    if (live === null) return { ok: false, live: 0, removed: 0 };

    const liveKeys = new Set(live.map(t => `${t.partnerId}|${t.type}`));
    for (const t of live) {
      run(`INSERT INTO treaties (guild_id,alliance_id,alliance_name,treaty_type,notes,added_by) VALUES(?,?,?,?,?,?)
           ON CONFLICT(guild_id,alliance_id,treaty_type) DO UPDATE SET
             alliance_name = excluded.alliance_name,
             added_by = ?,
             notes = COALESCE(treaties.notes, 'Auto-synced from P&W')`,
        [guildId, t.partnerId, t.partnerName, t.type, 'Auto-synced from P&W', GAME_SOURCE, GAME_SOURCE]);
    }

    let removed = 0;
    const synced = query('SELECT id, alliance_id, treaty_type FROM treaties WHERE guild_id = ? AND added_by = ?', [guildId, GAME_SOURCE]).rows;
    for (const row of synced) {
      if (!liveKeys.has(`${row.alliance_id}|${row.treaty_type}`)) {
        run('DELETE FROM treaties WHERE id = ?', [row.id]);
        removed++;
      }
    }
    if (removed) logger.info(`Treaty sync: removed ${removed} treaty/treaties that no longer exist in-game (guild ${guildId})`);
    logger.debug(`Treaty sync: ${live.length} live treaties for ${allianceId}`);
    return { ok: true, live: live.length, removed };
  } catch (err) {
    logger.error(`Treaty sync error: ${err.message}`);
    return { ok: false, live: 0, removed: 0 };
  }
}

function getTreatyPartnerIds(guildId) {
  const rows = query(`SELECT alliance_id FROM treaties WHERE guild_id=? AND treaty_type IN (${COUNTER_TREATY_TYPES.map(()=>'?').join(',')})`, [guildId,...COUNTER_TREATY_TYPES]).rows;
  return new Set(rows.map(r => String(r.alliance_id)));
}

async function isLegitimateCounter(guildId, allianceId, targetNationId, targetNationAllianceId) {
  try {
    const data = await pwQuery(`query W($id:[Int]){wars(nation_id:$id,active:true,first:10){data{id attid defid att_alliance_id def_alliance_id}}}`, { id: [parseInt(targetNationId)] });
    const wars = data?.wars?.data || [];
    const ourId = String(allianceId);
    const treatyIds = getTreatyPartnerIds(guildId);
    for (const war of wars) {
      if (String(war.attid) !== String(targetNationId)) continue;
      const defId = String(war.def_alliance_id);
      if (defId === ourId) return { isCounter:true, reason:'direct', detail:'Target is actively attacking one of our members' };
      if (treatyIds.has(defId)) {
        const t = queryOne('SELECT alliance_name,treaty_type FROM treaties WHERE guild_id=? AND alliance_id=?', [guildId, parseInt(defId)]);
        return { isCounter:true, reason:'treaty', detail:`Target is attacking ${t?.alliance_name||'a treaty ally'} (${t?.treaty_type||'Treaty'})` };
      }
    }
    return { isCounter:false, reason:null, detail:null };
  } catch (err) { logger.error(`Counter detection error: ${err.message}`); return { isCounter:false, reason:null, detail:null }; }
}

module.exports = { syncTreatiesFromPW, fetchLiveTreaties, normalizeTreatyType, isLegitimateCounter, getTreatyPartnerIds, COUNTER_TREATY_TYPES, GAME_SOURCE };
