// ============================================================
// src/systems/beige/beigeAlerts.js
// Sends beige warnings and "beige ended" alerts.
//
// What changed:
//   - Falls back beige channel -> intel channel -> wars channel
//     (before: no beige channel = silently nothing)
//   - "Beige ENDED" alerts (never existed before)
//   - Personal DM alerts for members who ran /alerts beige on
//     (the setting was saved but nothing ever read it)
//   - Several nations on the same warning/exit = ONE message,
//     one role ping, instead of a ping storm
//   - Full military shown (soldiers/tanks/aircraft/ships/missiles/nukes)
//
// Two delivery paths share the same embeds:
//   sendBeigeAlerts — ALLIANCE channel post + military ping
//   sendBeigeDms    — per-recipient DMs (assigned / ALL mode / personal)
// ============================================================

const { EmbedBuilder } = require('discord.js');
const { queryOne } = require('../../utils/database');
const sources = require('./beigeSources');
const { isPingEnabled } = require('../../utils/pingSettings');
const { getEligibleAttackers, formatTimeRemaining } = require('./beigeTracker');
const { buildNationToDiscordMap } = require('../../utils/nationLink');
const logger = require('../../utils/logger');

const DEFAULT_INTERVALS = [60, 30, 15, 5];
const CHANNEL_ORDER     = ['beige', 'intel', 'wars'];

// ── Settings ─────────────────────────────────────────────────
function getAlertIntervals(guildId) {
  const row = queryOne(
    `SELECT setting_value FROM alert_settings
     WHERE guild_id = ? AND alert_type = 'beige' AND setting_key = 'intervals'`,
    [guildId]
  );
  if (row?.setting_value) {
    try {
      const arr = JSON.parse(row.setting_value);
      const clean = [...new Set(arr.map(Number).filter(n => n > 0))].sort((a, b) => b - a);
      if (clean.length) return clean;
    } catch { /* fall through */ }
  }
  return DEFAULT_INTERVALS;
}

const warnedNoChannel = new Map();
function getAlertChannel(client, guildId, { quiet = false } = {}) {
  for (const type of CHANNEL_ORDER) {
    const row = queryOne(
      'SELECT discord_channel_id FROM guild_channels WHERE guild_id = ? AND channel_type = ?',
      [guildId, type]
    );
    const channel = row ? client.channels.cache.get(row.discord_channel_id) : null;
    if (channel) return { channel, type };
  }
  if (!quiet && Date.now() - (warnedNoChannel.get(guildId) || 0) > 60 * 60 * 1000) {
    warnedNoChannel.set(guildId, Date.now());
    logger.warn(`Beige alerts: no usable channel for guild ${guildId}. Run /config channel beige #channel (falls back to intel/wars channels).`);
  }
  return null;
}
// Legacy name
const getBeigeChannel = (client, guildId) => getAlertChannel(client, guildId, { quiet: true })?.channel || null;

// How many members have an explicit DM mode (for /beigestatus)
function getDmModeCounts(guildId) {
  const counts = { off: 0, assigned: 0, all: 0 };
  for (const mode of sources.getDmModes(guildId).values()) counts[mode]++;
  return counts;
}

// ── Formatting ───────────────────────────────────────────────
const nat = v => Number(v) || 0;
const fmt = v => nat(v).toLocaleString('en-US');
const compact = v => {
  const n = nat(v);
  return n >= 1e4 ? (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'k' : String(Math.round(n));
};
const milLine = n =>
  `👮${compact(n.soldiers)} 🚗${compact(n.tanks)} ✈️${compact(n.aircraft)} ` +
  `🚢${compact(n.ships)} 🚀${compact(n.missiles)} ☢️${compact(n.nukes)}`;
const nationUrl = id => `https://politicsandwar.com/nation/id=${id}`;

async function singleEmbed(item, discordMap, { includeAttackers = true } = {}) {
  const n = item.nation;
  const exitTs = Math.floor(item.exitAt / 1000);
  const isExit = item.kind === 'exit';
  const mins   = Math.max(0, (item.exitAt - Date.now()) / 60000);

  const color = isExit ? 0x2ecc71 : mins <= 5 ? 0xff0000 : mins <= 15 ? 0xff9900 : 0xf1c40f;
  const title = isExit
    ? `🟢 BEIGE ENDED — ${n.nation_name}`
    : `${mins <= 5 ? '🚨' : mins <= 15 ? '⚠️' : '🟡'} Beige ending in ~${formatTimeRemaining(mins)} — ${n.nation_name}`;

  const defOpen = 3 - nat(n.defensive_wars_count);
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .setDescription(isExit
      ? `**[${n.nation_name}](${nationUrl(n.id)})** has left beige and can be declared on **now**.` +
        (defOpen <= 0 ? '\n⚠️ It already has 3 defensive wars — no open defensive slot.' : '')
      : `**[${n.nation_name}](${nationUrl(n.id)})** leaves beige <t:${exitTs}:R> (at <t:${exitTs}:t>).`)
    .addFields(
      { name: '🏛️ Alliance', value: n.alliance?.name || 'None', inline: true },
      { name: '⭐ Score',    value: fmt(Math.round(nat(n.score))), inline: true },
      { name: '🏙️ Cities',  value: `${nat(n.num_cities)}`, inline: true },
      { name: '⚔️ Wars',    value: `${nat(n.offensive_wars_count)} off / ${nat(n.defensive_wars_count)} def`, inline: true },
      { name: isExit ? '⏰ Ended' : '⏰ Exits', value: `<t:${exitTs}:R> · <t:${exitTs}:f>`, inline: true },
      { name: '🪖 Military', value: `${milLine(n)}\n_👮 soldiers 🚗 tanks ✈️ aircraft 🚢 ships 🚀 missiles ☢️ nukes_` },
    )
    .setFooter({ text: `Nation ID: ${n.id} • PW Defense Bot` })
    .setTimestamp();

  if (item.reasons?.length) {
    embed.addFields({ name: '📬 Why you got this', value: item.reasons.map(r => r.label).join('\n').slice(0, 1000) });
  }
  if (!includeAttackers) return embed;

  const attackers = (await getEligibleAttackers(item.guildId, n.score)).slice(0, 8);
  if (attackers.length) {
    const lines = attackers.map(a => {
      const d = discordMap.get(a.id) || discordMap.get(String(a.id));
      return `• ${d ? `<@${d}> ` : ''}**${a.nation_name}** · NS ${fmt(Math.round(a.score))} · ✈️${compact(a.aircraft)} · ${a.openSlots} slot(s)`;
    });
    embed.addFields({ name: `✅ Members in war range (${attackers.length}+)`, value: lines.join('\n').slice(0, 1020) });
  } else {
    embed.addFields({ name: '❌ Members in war range', value: 'No member with an open slot is in range.' });
  }
  return embed;
}

// Several nations at once: compact list, chunked to fit Discord limits
function groupEmbeds(items, title, color) {
  const lines = items.map(it => {
    const n = it.nation;
    const ts = Math.floor(it.exitAt / 1000);
    return `**[${n.nation_name}](${nationUrl(n.id)})** · ${n.alliance?.name || 'None'} · NS ${fmt(Math.round(nat(n.score)))} · 🏙️${nat(n.num_cities)}\n` +
           `${milLine(n)} · ${it.kind === 'exit' ? 'ended' : 'exits'} <t:${ts}:R>` +
           (it.reasons?.length ? `\n_${it.reasons.map(r => r.label).join(' · ')}_` : '');
  });
  const pages = [];
  let cur = '';
  for (const l of lines) {
    if (cur && cur.length + l.length + 2 > 3800) { pages.push(cur); cur = ''; }
    cur += (cur ? '\n\n' : '') + l;
  }
  if (cur) pages.push(cur);
  return pages.map((p, i) => new EmbedBuilder()
    .setTitle(pages.length > 1 ? `${title} (${i + 1}/${pages.length})` : title)
    .setColor(color)
    .setDescription(p)
    .setFooter({ text: '👮 soldiers 🚗 tanks ✈️ aircraft 🚢 ships 🚀 missiles ☢️ nukes · Use /nation for full details' })
    .setTimestamp());
}

// ── Sending ──────────────────────────────────────────────────
// items: [{ kind:'warning'|'exit', interval, nation, exitAt }]
// Returns the items that were actually delivered to the channel.
async function sendBeigeAlerts(client, guildId, items) {
  const target = getAlertChannel(client, guildId);
  if (!target) return [];
  const { channel } = target;

  const role = queryOne(
    `SELECT discord_role_id FROM guild_roles WHERE guild_id = ? AND role_type = 'military'`, [guildId]);
  // Leadership can switch the role ping off (/alerts pings); the alert is still posted
  const ping = role && isPingEnabled(guildId, 'beige') ? `<@&${role.discord_role_id}> ` : '';
  const discordMap = buildNationToDiscordMap(guildId);

  // group: all exits together; warnings per interval
  const groups = new Map();
  for (const it of items) {
    it.guildId = guildId;
    const key = it.kind === 'exit' ? 'exit' : `warn:${it.interval}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }

  const delivered = [];
  for (const [key, group] of groups) {
    try {
      const isExit = key === 'exit';
      let embeds;
      let content;

      if (group.length === 1) {
        embeds  = [await singleEmbed(group[0], discordMap)];
        content = isExit
          ? `${ping}🟢 **${group[0].nation.nation_name} just left beige!**`
          : `${ping}**${formatTimeRemaining(Math.max(0, (group[0].exitAt - Date.now()) / 60000))} until beige ends**`;
      } else {
        embeds = groupEmbeds(
          group,
          isExit ? `🟢 ${group.length} nations just left beige` : `⏳ ${group.length} nations leave beige soon`,
          isExit ? 0x2ecc71 : 0xf1c40f
        );
        content = isExit
          ? `${ping}🟢 **${group.length} nations just left beige!**`
          : `${ping}⏳ **${group.length} nations leave beige within ~${key.split(':')[1]} min**`;
      }

      for (let i = 0; i < embeds.length; i++) {
        await channel.send({ content: i === 0 ? content : undefined, embeds: [embeds[i]] });
      }
      delivered.push(...group);
      logger.info(`✅ Beige ${isExit ? 'exit' : `${key.split(':')[1]}min warning`} sent for ${group.map(g => g.nation.nation_name).join(', ')} (guild ${guildId})`);

    } catch (err) {
      logger.error(`Failed to send beige alert (${key}) in guild ${guildId}: ${err.message}`);
    }
  }
  return delivered;
}

// ── Per-recipient DMs ────────────────────────────────────────
// items: [{ userId, kind, interval, nation, exitAt, reasons:[{code,label}] }]
// Each person gets ONE message per event type, even if several of their
// sources match; the reasons say which ones did. Returns delivered items.
// A closed-DM error (50007) counts as delivered — retrying would never help.
async function sendBeigeDms(client, guildId, items) {
  const delivered = [];
  const byUser = new Map();
  for (const it of items) {
    it.guildId = guildId;
    if (!byUser.has(it.userId)) byUser.set(it.userId, []);
    byUser.get(it.userId).push(it);
  }

  for (const [userId, userItems] of byUser) {
    let user;
    try {
      user = await client.users.fetch(userId);
    } catch (err) {
      logger.debug(`Beige DM: cannot fetch user ${userId}: ${err.message}`);
      if (err.code === 10013) delivered.push(...userItems);   // unknown user — never retry
      continue;
    }

    const groups = new Map();
    for (const it of userItems) {
      const key = it.kind === 'exit' ? 'exit' : `warn:${it.interval}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(it);
    }

    for (const [key, group] of groups) {
      try {
        const isExit = key === 'exit';
        let embeds, content;
        if (group.length === 1) {
          embeds = [await singleEmbed(group[0], new Map(), { includeAttackers: false })];
          content = isExit
            ? `🟢 **${group[0].nation.nation_name} just left beige!**`
            : `⏳ **${formatTimeRemaining(Math.max(0, (group[0].exitAt - Date.now()) / 60000))} until ${group[0].nation.nation_name}'s beige ends**`;
        } else {
          embeds = groupEmbeds(group,
            isExit ? `🟢 ${group.length} nations just left beige` : `⏳ ${group.length} nations leave beige soon`,
            isExit ? 0x2ecc71 : 0xf1c40f);
          content = isExit
            ? `🟢 **${group.length} nations just left beige!**`
            : `⏳ **${group.length} nations leave beige within ~${key.split(':')[1]} min**`;
        }
        for (let i = 0; i < embeds.length; i++) {
          if (i === embeds.length - 1) embeds[i].setFooter({ text: 'Change alliance DMs: /alerts beige mode · Your own list: /mybeige list' });
          await user.send({ content: i === 0 ? content : undefined, embeds: [embeds[i]] });
        }
        delivered.push(...group);
      } catch (err) {
        if (err.code === 50007) {
          logger.debug(`Beige DM: ${userId} has DMs closed`);
          delivered.push(...group);
        } else {
          logger.warn(`Beige DM to ${userId} failed (${key}): ${err.message} — will retry next check`);
        }
      }
    }
  }
  if (delivered.length) logger.info(`✅ Beige DMs delivered: ${delivered.length} alert(s) to ${new Set(delivered.map(d => d.userId)).size} member(s) (guild ${guildId})`);
  return delivered;
}

// Legacy single-alert entry point
async function sendBeigeAlert(client, guildId, nation, interval) {
  const exitAt = nation.expiryTimestamp ? nation.expiryTimestamp * 1000 : Date.now() + (nation.minutesRemaining || 0) * 60000;
  const sent = await sendBeigeAlerts(client, guildId, [{ kind: interval === 0 ? 'exit' : 'warning', interval, nation, exitAt }]);
  return sent.length > 0;
}

module.exports = {
  sendBeigeAlerts, sendBeigeDms, sendBeigeAlert, getAlertIntervals, getBeigeChannel,
  getAlertChannel, getDmModeCounts, DEFAULT_INTERVALS,
};
