// ============================================================
// src/systems/links/autoLink.js
// Links Discord members to their P&W nations AUTOMATICALLY.
//
// Every nation page shows the player's Discord. The bot reads that field for
// every member of our alliance and matches it to a member of THIS server:
//   1. exact Discord ID  (when the API/page gives a numeric ID)
//   2. exact username    (case-insensitive; "@name" and legacy "name#1234" handled)
// Because only the nation's owner can edit that field, it is proof of
// ownership — so it also corrects wrong/stale links:
//   - a player moves to a new Discord account  -> the link follows the nation page
//   - a nation page and an old manual link disagree -> the page wins
// A nation with no Discord on its page (or one that matches nobody here) is left
// exactly as it is, so manual /link set links keep working as a fallback.
//
// Runs on startup, every 30 minutes, when someone joins the server, before a
// blitz is converted, and on demand with /link sync.
// ============================================================

const { pwQuery, MEMBER_POSITIONS } = require('../../utils/pwApi');
const { query, queryOne, run } = require('../../utils/database');
const logger = require('../../utils/logger');

// The exact API field names have changed over time, so try them in order and
// remember the first set that works (an unknown field returns no data).
const FIELD_VARIANTS = ['discord discord_id', 'discord', 'discord_id'];
let workingFields = null;
let disabledUntil = 0;                       // back off if no variant works (saves API quota)
const RETRY_AFTER_MS = 3600 * 1000;      // 1h: only used when the Discord field has NEVER worked

async function fetchAllianceNations(allianceId) {
  for (const fields of workingFields ? [workingFields] : FIELD_VARIANTS) {
    const out = [];
    let ok = true;
    for (let page = 1; page <= 6; page++) {
      const d = await pwQuery(
        `query AutoLink($id:[Int],$page:Int){ nations(alliance_id:$id, first:500, page:$page){
           data { id nation_name num_cities alliance_id alliance_position ${fields} } paginatorInfo { hasMorePages } } }`,
        { id: [parseInt(allianceId)], page });
      if (!d?.nations) { ok = false; break; }
      out.push(...(d.nations.data || []));
      if (!d.nations.paginatorInfo?.hasMorePages) break;
    }
    if (ok) {
      if (workingFields !== fields) logger.info(`Auto-link: using nation fields "${fields}"`);
      workingFields = fields;
      return out.filter(n => MEMBER_POSITIONS.includes((n.alliance_position || '').toUpperCase()));
    }
  }
  return null;
}

// ── Matching ─────────────────────────────────────────────────
const norm = v => String(v ?? '').trim().replace(/^@/, '').toLowerCase();
const isSnowflake = v => /^\d{17,20}$/.test(String(v ?? '').trim());

function indexMembers(guild) {
  const byId = new Map(), byName = new Map();
  for (const m of guild.members.cache.values()) {
    if (m.user?.bot) continue;
    byId.set(m.id, m);
    const names = new Set([norm(m.user.username)]);
    if (m.user.discriminator && m.user.discriminator !== '0') names.add(`${norm(m.user.username)}#${m.user.discriminator}`);
    for (const n of names) { if (!byName.has(n)) byName.set(n, []); byName.get(n).push(m); }
  }
  return { byId, byName };
}

// Returns the single matching guild member, or null (also null when ambiguous)
function matchNation(nation, idx) {
  for (const v of [nation.discord_id, nation.discord]) {
    if (isSnowflake(v) && idx.byId.has(String(v).trim())) return idx.byId.get(String(v).trim());
  }
  const raw = norm(nation.discord);
  if (!raw || isSnowflake(raw)) return null;
  let hits = idx.byName.get(raw);
  if (!hits && raw.includes('#')) {
    // "name#0" / "name#0000" is the new username system written the old way; a REAL
    // discriminator (name#1234) must match that exact tag, never just the name.
    const [name, disc] = raw.split('#');
    if (/^0+$/.test(disc)) hits = idx.byName.get(name);
  }
  return hits && hits.length === 1 ? hits[0] : null;
}

// ── Applying (one nation per Discord user — the table allows only one) ──
function applyMatches(guildId, matches) {
  const sum = { linked: 0, updated: 0, unchanged: 0, skippedExtra: 0 };
  const byUser = new Map();
  for (const m of matches) {
    if (!byUser.has(m.member.id)) byUser.set(m.member.id, []);
    byUser.get(m.member.id).push(m.nation);
  }

  for (const [userId, nations] of byUser) {
    const existing = queryOne('SELECT * FROM nation_links WHERE guild_id = ? AND discord_user_id = ?', [guildId, userId]);
    // several nations on one account: keep the current link if it is one of them, else the biggest
    let chosen = nations.find(n => existing && String(n.id) === String(existing.nation_id))
      || [...nations].sort((a, b) => (b.num_cities || 0) - (a.num_cities || 0))[0];
    sum.skippedExtra += nations.length - 1;

    const holder = queryOne('SELECT * FROM nation_links WHERE guild_id = ? AND nation_id = ?', [guildId, chosen.id]);
    const name = chosen.nation_name || String(chosen.id);

    if (holder && holder.discord_user_id === userId) {            // already correct — just refresh the details
      run(`UPDATE nation_links SET nation_name = ?, alliance_id = ?, updated_at = datetime('now') WHERE id = ?`,
        [name, chosen.alliance_id || null, holder.id]);
      sum.unchanged++;
      continue;
    }
    // The page says this account owns the nation: drop the account's other link and take over the nation's
    if (existing && String(existing.nation_id) !== String(chosen.id)) run('DELETE FROM nation_links WHERE id = ?', [existing.id]);
    if (holder) {
      run(`UPDATE nation_links SET discord_user_id = ?, nation_name = ?, alliance_id = ?, updated_at = datetime('now') WHERE id = ?`,
        [userId, name, chosen.alliance_id || null, holder.id]);
      sum.updated++;
      logger.info(`Auto-link: ${name} now linked to <@${userId}> (was <@${holder.discord_user_id}>)`);
    } else {
      run(`INSERT INTO nation_links (guild_id, discord_user_id, nation_id, nation_name, alliance_id) VALUES (?, ?, ?, ?, ?)`,
        [guildId, userId, chosen.id, name, chosen.alliance_id || null]);
      sum.linked++;
    }
  }
  return sum;
}

async function ensureMembers(guild) {
  if (guild.members.cache.size >= Math.max(1, (guild.memberCount || 0) * 0.9)) return;
  try { await guild.members.fetch(); }
  catch (err) { logger.warn(`Auto-link: could not fetch the full member list (${err.message}) — using cached members only`); }
}

// ── Public API ───────────────────────────────────────────────
// Returns { ok, reason?, linked, updated, unchanged, total, withDiscord, noDiscord:[], unmatched:[] }
async function syncGuildLinks(client, guildId) {
  const guild = client.guilds?.cache?.get(guildId);
  const g = queryOne('SELECT alliance_id FROM guilds WHERE guild_id = ?', [guildId]);
  if (!guild || !g?.alliance_id) return { ok: false, reason: 'no alliance configured' };
  if (Date.now() < disabledUntil) return { ok: false, reason: 'the Discord field is not available from the P&W API (will retry within the hour)' };

  const nations = await fetchAllianceNations(g.alliance_id);
  if (nations === null) {
    // The field has worked before -> this is just an outage: change nothing, try again next time
    if (workingFields) return { ok: false, reason: 'the P&W API is not responding right now (nothing was changed)' };
    disabledUntil = Date.now() + RETRY_AFTER_MS;
    logger.warn('Auto-link: the P&W API did not return a Discord field for nations — auto-linking paused for 1h (manual /link set still works)');
    return { ok: false, reason: 'the P&W API did not return a Discord field for nations' };
  }

  await ensureMembers(guild);
  const idx = indexMembers(guild);
  const matches = [], noDiscord = [], unmatched = [];
  for (const n of nations) {
    const has = norm(n.discord) || isSnowflake(n.discord_id);
    if (!has) { noDiscord.push(n); continue; }
    const member = matchNation(n, idx);
    if (member) matches.push({ nation: n, member });
    else unmatched.push(n);
  }

  const sum = applyMatches(guildId, matches);
  if (sum.linked || sum.updated) logger.info(`Auto-link (guild ${guildId}): ${sum.linked} new, ${sum.updated} updated, ${sum.unchanged} already correct, ${unmatched.length} not in server, ${noDiscord.length} with no Discord on their page`);
  return { ok: true, ...sum, total: nations.length, withDiscord: nations.length - noDiscord.length, noDiscord, unmatched };
}

// Debounced re-sync when someone joins (several joins = one sync)
const timers = new Map();
function scheduleSyncAfterJoin(client, guildId, delayMs = 20000) {
  clearTimeout(timers.get(guildId));
  timers.set(guildId, setTimeout(() => {
    timers.delete(guildId);
    syncGuildLinks(client, guildId).catch(e => logger.error(`Auto-link after join failed: ${e.message}`));
  }, delayMs));
}

async function syncAllGuilds(client) {
  for (const row of query('SELECT guild_id FROM guilds WHERE alliance_id IS NOT NULL', []).rows) {
    try { await syncGuildLinks(client, row.guild_id); }
    catch (err) { logger.error(`Auto-link error for guild ${row.guild_id}: ${err.message}`); }
  }
}

module.exports = { syncGuildLinks, syncAllGuilds, scheduleSyncAfterJoin, matchNation, indexMembers, applyMatches, _resetForTests: () => { workingFields = null; disabledUntil = 0; } };
