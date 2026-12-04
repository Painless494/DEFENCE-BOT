// ============================================================
// src/systems/intelligence/militaryMonitor.js
// Enemy military intelligence — two clearly separated jobs:
//
//   1. ALLIANCE build-up / mass-loss  (enemy alliances on the watchlist)
//      Alerts ONLY when MANY members move together. A handful of members
//      rebuying is ignored. See utils/buildupAnalysis.js for the rules.
//
//   2. NATION changes  (only nations watched INDIVIDUALLY via /watch nation)
//      Same per-unit thresholds as before, but only for those nations.
//
// Snapshots are taken every cycle (15 min) so /enemy view:buildup can draw
// the 24h trend even for a quiet alliance.
// ============================================================

const { EmbedBuilder } = require('discord.js');
const { query, run, queryOne } = require('../../utils/database');
const { pwQuery, MEMBER_POSITIONS } = require('../../utils/pwApi');
const A = require('../../utils/buildupAnalysis');
const { isPingEnabled } = require('../../utils/pingSettings');
const logger = require('../../utils/logger');

// Per-nation thresholds (individually watched nations only)
const NATION_THRESHOLDS = {
  soldiers: 10000,
  tanks:    500,
  aircraft: 50,
  ships:    10,
  missiles: 1,
  nukes:    1,
};

const HOUR = 3600000;
const REMINDER_MS = 12 * HOUR;   // re-announce a still-elevated build-up at most this often
const HOLD_MS = 6 * HOUR;        // a build-up must be gone this long before it can "re-trigger"

const sqlTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const parseSql = s => Date.parse(String(s).replace(' ', 'T') + 'Z');

// ── API ──────────────────────────────────────────────────────
const MIL_FIELDS = `id nation_name num_cities alliance_id alliance_position alliance { name }
  soldiers tanks aircraft ships missiles nukes score vacation_mode_turns`;

// Nations queried directly — nested nations inside alliances do NOT return missiles/nukes.
async function fetchAllianceMembersMulti(allianceIds) {
  const out = [];
  for (let page = 1; page <= 6; page++) {
    const d = await pwQuery(`
      query EnemyMilitary($ids: [Int], $page: Int) {
        nations(alliance_id: $ids, first: 500, page: $page) {
          data { ${MIL_FIELDS} }
          paginatorInfo { hasMorePages }
        }
      }`, { ids: allianceIds.map(Number), page });
    if (!d?.nations) { if (page === 1) return null; break; }
    out.push(...(d.nations.data || []));
    if (!d.nations.paginatorInfo?.hasMorePages) break;
  }
  return out.filter(n => MEMBER_POSITIONS.includes((n.alliance_position || '').toUpperCase()));
}

async function fetchNationsByIdList(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const d = await pwQuery(`
      query WatchedMilitary($ids: [Int]) { nations(id: $ids, first: 100) { data { ${MIL_FIELDS} } } }`,
      { ids: ids.slice(i, i + 100).map(Number) });
    if (d?.nations?.data) out.push(...d.nations.data);
  }
  return out;
}

// ── Snapshots ────────────────────────────────────────────────
function saveSnapshots(nations, ts) {
  for (const n of nations) {
    run(
      `INSERT INTO military_snapshots (nation_id, soldiers, tanks, aircraft, ships, missiles, nukes, score, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [n.id, n.soldiers || 0, n.tanks || 0, n.aircraft || 0, n.ships || 0, n.missiles || 0, n.nukes || 0, n.score || 0, ts]
    );
    run(
      `INSERT OR REPLACE INTO nation_cache (nation_id, nation_name, alliance_name, num_cities, score, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`,
      [n.id, n.nation_name || '', n.alliance?.name || '', n.num_cities || 0, n.score || 0]
    );
  }
  run(`DELETE FROM military_snapshots WHERE recorded_at < datetime('now', '-7 days')`);
}

// Snapshot from ~24h ago for each nation. If history is shorter, the oldest
// row that is at least 6h old is used. Nations without enough history are
// simply not measured (never guessed).
function loadBaselines(nationIds, nowMs) {
  const map = new Map();
  const target = sqlTime(nowMs - A.TARGET_WINDOW_HOURS * HOUR);
  const floor  = sqlTime(nowMs - 48 * HOUR);
  const minAge = sqlTime(nowMs - A.MIN_WINDOW_HOURS * HOUR);
  for (const id of nationIds) {
    let row = queryOne(
      `SELECT * FROM military_snapshots WHERE nation_id = ? AND recorded_at <= ? AND recorded_at >= ?
       ORDER BY recorded_at DESC LIMIT 1`, [id, target, floor]);
    if (!row) {
      row = queryOne(
        `SELECT * FROM military_snapshots WHERE nation_id = ? AND recorded_at <= ? AND recorded_at >= ?
         ORDER BY recorded_at ASC LIMIT 1`, [id, minAge, floor]);
    }
    if (row) map.set(String(id), { ...row, ageHours: (nowMs - parseSql(row.recorded_at)) / HOUR });
  }
  return map;
}

// Average MMR fill of the alliance at each hour of the last 24h (for the sparkline)
function loadFillHistory(members, nowMs) {
  const since = sqlTime(nowMs - 24 * HOUR);
  const cities = new Map(members.map(m => [String(m.id), m.num_cities]));
  const byTime = new Map();
  const ids = members.map(m => m.id);
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const rows = query(
      `SELECT nation_id, recorded_at, soldiers, tanks, aircraft, ships FROM military_snapshots
       WHERE recorded_at >= ? AND nation_id IN (${chunk.map(() => '?').join(',')})`, [since, ...chunk]).rows;
    for (const r of rows) {
      if (!byTime.has(r.recorded_at)) byTime.set(r.recorded_at, []);
      byTime.get(r.recorded_at).push(A.fillPct(r, cities.get(String(r.nation_id))));
    }
  }
  // keep the latest cycle of each hour
  const perHour = new Map();
  for (const t of [...byTime.keys()].sort()) perHour.set(t.slice(0, 13), t);
  return [...perHour.values()].map(t => {
    const v = byTime.get(t);
    return v.reduce((a, b) => a + b, 0) / v.length;
  });
}

// ── Alert state (announce once, then only on escalation / reminder) ──
function decideAlert(guildId, allianceId, direction, level, nowMs) {
  const st = queryOne(
    'SELECT * FROM buildup_alert_state WHERE guild_id = ? AND alliance_id = ? AND direction = ?',
    [guildId, allianceId, direction]) || {};
  const prev = st.level || 0;
  const lastAlert = st.last_alert_at || 0;
  let lastHigh = st.last_high_at || 0;
  if (level > 0) lastHigh = nowMs;

  let action = null;
  if (level > prev) action = 'escalate';
  else if (level > 0 && level === prev && nowMs - lastAlert >= REMINDER_MS) action = 'reminder';

  let newLevel = prev;
  if (level > 0) newLevel = level;
  else if (prev > 0 && nowMs - lastHigh >= HOLD_MS) newLevel = 0;   // quiet long enough: reset

  run(
    `INSERT INTO buildup_alert_state (guild_id, alliance_id, direction, level, last_alert_at, last_high_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, alliance_id, direction) DO UPDATE SET
       level = excluded.level, last_alert_at = excluded.last_alert_at, last_high_at = excluded.last_high_at`,
    [guildId, allianceId, direction, newLevel, action ? nowMs : lastAlert, lastHigh]);
  return action;
}

// ── Embeds ───────────────────────────────────────────────────
const moverLine = (r, dir) =>
  `• [${r.name}](https://politicsandwar.com/nation/id=${r.id}) ${A.signed(dir * Math.abs(r.delta), 1)} pts`;

function buildupEmbed({ allianceId, allianceName, analysis, history, direction, level, reminder }) {
  const tier = A.tierInfo(level);
  const isUp = direction === 'up';
  const colors = { 1: 0xf1c40f, 2: 0xe67e22, 3: 0xe74c3c };
  const title = isUp
    ? `${reminder ? '🔁 Still ' : ''}${tier.emoji} Enemy Alliance Build-up — ${tier.key}`
    : `${reminder ? '🔁 Still ' : ''}📉 Enemy Alliance Mass Loss — ${tier.key}`;

  const movers = isUp ? analysis.topUp : analysis.topDown;
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(isUp ? colors[level] : 0x2ecc71)
    .setDescription(
      `**[${allianceName}](https://politicsandwar.com/alliance/id=${allianceId})** — ` +
      (isUp ? 'many members are arming at the same time.' : 'many members have lost military at the same time.') +
      '\n```\n' + A.renderBuildupGraph(analysis, { history, direction }) + '\n```')
    .setFooter({ text: `Compared with ~${Math.round(analysis.windowHours)}h ago · ${analysis.measured}/${analysis.activeCount} active members measured · single-member changes are ignored` })
    .setTimestamp();
  if (movers.length) {
    embed.addFields({ name: isUp ? '🔝 Biggest builders' : '🔻 Biggest losses', value: movers.map(r => moverLine(r, isUp ? 1 : -1)).join('\n') });
  }
  return embed;
}

// Used by /enemy view:buildup — a calm status picture even when nothing is alarming
function buildStatusEmbed({ allianceId, allianceName, analysis, history }) {
  const embed = new EmbedBuilder().setColor(0x3498db)
    .setTitle(`📈 Build-up Check — ${allianceName}`)
    .setTimestamp();
  if (!analysis.enoughData) {
    return embed.setDescription(
      `Not enough history yet (${analysis.measured}/${analysis.activeCount} members have a snapshot at least ${A.MIN_WINDOW_HOURS}h old).\n` +
      'The bot only records alliances that are on the **enemy** watchlist (`/watch alliance add … enemy`). Check back after a few hours.');
  }
  const upTier = A.tierInfo(analysis.tierUp), downTier = A.tierInfo(analysis.tierDown);
  const verdict = upTier
    ? `${upTier.emoji} **${upTier.key} build-up** — ${analysis.upCount} of ${analysis.activeCount} members armed up.`
    : downTier
      ? `📉 **Mass loss (${downTier.key})** — ${analysis.downCount} of ${analysis.activeCount} members lost units.`
      : `✅ **No alliance-wide build-up.** ${analysis.upCount} member(s) built up — below the alert level (needs ${A.TIERS[0].minCount}+ and ${A.TIERS[0].minShare * 100}% of members).`;
  embed.setDescription(`[${allianceName}](https://politicsandwar.com/alliance/id=${allianceId})\n${verdict}\n` +
    '```\n' + A.renderBuildupGraph(analysis, { history, direction: downTier && !upTier ? 'down' : 'up' }) + '\n```')
    .setFooter({ text: `Compared with ~${Math.round(analysis.windowHours)}h ago · ${analysis.measured}/${analysis.activeCount} active members measured` });
  if (analysis.topUp.length) embed.addFields({ name: '🔝 Biggest builders', value: analysis.topUp.map(r => moverLine(r, 1)).join('\n') });
  return embed;
}

// Shared by the monitor and /enemy: analysis from live members + stored snapshots
function buildAllianceReport(members, nowMs = Date.now()) {
  const baselines = loadBaselines(members.map(m => m.id), nowMs);
  return { analysis: A.analyzeBuildup(members, baselines), history: loadFillHistory(members, nowMs) };
}

// ── Per-guild processing ─────────────────────────────────────
async function processGuildMilitaryChanges(client, guildId) {
  try {
    const enemies = query(
      `SELECT alliance_id, alliance_name FROM alliance_watchlist WHERE guild_id = ? AND watchlist_type = 'enemy'`,
      [guildId]).rows;
    const watchedIds = query('SELECT nation_id FROM nation_watchlist WHERE guild_id = ?', [guildId]).rows.map(r => r.nation_id);
    if (enemies.length === 0 && watchedIds.length === 0) return;

    const allianceNations = enemies.length ? await fetchAllianceMembersMulti(enemies.map(e => e.alliance_id)) : [];
    if (allianceNations === null) {
      logger.warn(`Military monitor: P&W returned no data for guild ${guildId} — skipping this cycle`);
      return;
    }
    const watched = watchedIds.length ? await fetchNationsByIdList(watchedIds) : [];

    const nowMs = Date.now();
    const ts = sqlTime(nowMs);
    const toSave = new Map();
    for (const n of [...allianceNations, ...watched]) toSave.set(String(n.id), n);
    saveSnapshots([...toSave.values()], ts);   // one shared timestamp per cycle

    const channelRow = queryOne(
      `SELECT discord_channel_id FROM guild_channels WHERE guild_id = ? AND channel_type = 'intel'`, [guildId]);
    const channel = channelRow ? client.channels.cache.get(channelRow.discord_channel_id) : null;
    if (!channel) return;   // snapshots are still collected so the graphs are ready when a channel is set

    const roleRow = queryOne(`SELECT discord_role_id FROM guild_roles WHERE guild_id = ? AND role_type = 'military'`, [guildId]);
    const ping = roleRow && isPingEnabled(guildId, 'buildup') ? `<@&${roleRow.discord_role_id}>` : '';

    // 1) ALLIANCE-wide
    for (const e of enemies) {
      const members = allianceNations.filter(n => String(n.alliance_id) === String(e.alliance_id));
      if (members.length === 0) continue;
      const { analysis, history } = buildAllianceReport(members, nowMs);
      if (!analysis.enoughData) continue;

      for (const [direction, level] of [['up', analysis.tierUp], ['down', analysis.tierDown]]) {
        const action = decideAlert(guildId, e.alliance_id, direction, level, nowMs);
        if (!action) continue;
        const name = e.alliance_name || members[0].alliance?.name || `Alliance ${e.alliance_id}`;
        const embed = buildupEmbed({ allianceId: e.alliance_id, allianceName: name, analysis, history, direction, level, reminder: action === 'reminder' });
        await channel.send({ content: direction === 'up' && level >= 2 ? ping || undefined : undefined, embeds: [embed] });
        logger.info(`Alliance ${direction === 'up' ? 'build-up' : 'mass-loss'} alert (level ${level}, ${action}) for ${name} in guild ${guildId}`);
      }
    }

    // 2) INDIVIDUALLY watched nations only
    for (const n of watched) {
      const rows = query('SELECT * FROM military_snapshots WHERE nation_id = ? ORDER BY recorded_at DESC LIMIT 2', [n.id]).rows;
      if (rows.length < 2) continue;
      const [latest, previous] = rows;
      const emoji = { soldiers: '👮', tanks: '🚗', aircraft: '✈️', ships: '🚢', missiles: '🚀', nukes: '☢️' };
      const changes = [];
      for (const field of Object.keys(NATION_THRESHOLDS)) {
        const diff = (latest[field] || 0) - (previous[field] || 0);
        if (Math.abs(diff) >= NATION_THRESHOLDS[field]) changes.push({ field, diff, from: previous[field] || 0, to: latest[field] || 0 });
      }
      if (changes.length === 0) continue;

      const isRebuy = changes.every(c => c.diff > 0), isLoss = changes.every(c => c.diff < 0);
      const embed = new EmbedBuilder()
        .setTitle(isRebuy ? '📈 Watched Nation — Military Buildup' : isLoss ? '📉 Watched Nation — Military Loss' : '🔄 Watched Nation — Military Change')
        .setColor(isRebuy ? 0xe74c3c : isLoss ? 0x2ecc71 : 0xf39c12)
        .setDescription(
          `**[${n.nation_name}](https://politicsandwar.com/nation/id=${n.id})** — ${n.alliance?.name || 'No alliance'} | Cities: ${n.num_cities || '?'} | Score: ${Number(n.score || 0).toLocaleString()}\n\n` +
          changes.map(c => `${emoji[c.field]} **${c.field}**: ${c.from.toLocaleString()} → ${c.to.toLocaleString()} (${c.diff > 0 ? '+' : ''}${c.diff.toLocaleString()})`).join('\n'))
        .setFooter({ text: 'Individually watched nation · alliance-wide checks ignore single members' })
        .setTimestamp();
      await channel.send({ embeds: [embed] });
    }
  } catch (err) {
    logger.error(`Military monitor error for guild ${guildId}: ${err.stack || err.message}`);
  }
}

async function checkMilitaryChanges(client) {
  const guilds = query('SELECT guild_id FROM guilds WHERE alliance_id IS NOT NULL', []).rows;
  for (const guild of guilds) await processGuildMilitaryChanges(client, guild.guild_id);
}

module.exports = {
  checkMilitaryChanges, processGuildMilitaryChanges,
  buildAllianceReport, buildStatusEmbed, buildupEmbed, decideAlert, NATION_THRESHOLDS,
  snapshotEnemyMilitary: g => processGuildMilitaryChanges({ channels: { cache: new Map() } }, g),   // legacy name
};
