// ============================================================
// src/commands/intelligence/mybeige.js
// /mybeige — PERSONAL beige tracking. Every member manages their own
// list; no leadership permission needed and nobody else can see it.
//
//   /mybeige nation add|remove <nation>
//   /mybeige alliance add|remove <alliance>
//   /mybeige list
//
// These lists are completely separate from the alliance-wide beige
// tracking (/watch) and from /alerts beige mode. A personal subscription
// always DMs its owner, whatever their alliance DM mode is.
// ============================================================

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { resolveNation, resolveAlliance, getAllianceMembers } = require('../../utils/pwApi');
const { fetchNationsByIds, isMember } = require('../../systems/beige/beigeTracker');
const { getAlertIntervals } = require('../../systems/beige/beigeAlerts');
const { beigeExitTime } = require('../../utils/pwTurns');
const sources = require('../../systems/beige/beigeSources');
const logger = require('../../utils/logger');

const TOLERANCE_MIN = 1;   // keep identical to the engine's tolerance (beigeJob.js)

// Late subscription: if the nation is already inside a warning window,
// the confirmation message IS the alert for those windows — mark them as
// delivered so the engine does not send the same warning a second time.
function coverCurrentWindows(guildId, userId, nation, now = Date.now()) {
  const turns = Number(nation.beige_turns) || 0;
  if (turns <= 0 || (Number(nation.vacation_mode_turns) || 0) > 0) return null;
  const exitAt = beigeExitTime(turns, now);
  const minsLeft = (exitAt - now) / 60000;
  if (minsLeft >= 1) {
    const due = getAlertIntervals(guildId).filter(i => minsLeft <= i + TOLERANCE_MIN);
    if (due.length) sources.markDmSent(guildId, nation.id, userId, due, now);
  }
  return exitAt;
}

const ts = ms => Math.floor(ms / 1000);
const nationLink = (id, name) => `[${name}](https://politicsandwar.com/nation/id=${id})`;

module.exports = {
  data: new SlashCommandBuilder()
    .setName('mybeige')
    .setDescription('Your personal beige tracking list (private — separate from alliance tracking)')
    .addSubcommandGroup(group =>
      group.setName('nation')
        .setDescription('Track individual nations')
        .addSubcommand(sub =>
          sub.setName('add').setDescription('Track a nation — name, ID, or P&W link')
            .addStringOption(o => o.setName('nation').setDescription('Nation name, ID, or P&W link').setRequired(true)))
        .addSubcommand(sub =>
          sub.setName('remove').setDescription('Stop tracking a nation')
            .addStringOption(o => o.setName('nation').setDescription('Nation name, ID, or P&W link').setRequired(true)))
    )
    .addSubcommandGroup(group =>
      group.setName('alliance')
        .setDescription('Track every member of an alliance')
        .addSubcommand(sub =>
          sub.setName('add').setDescription('Track an alliance — name, ID, or P&W link')
            .addStringOption(o => o.setName('alliance').setDescription('Alliance name, ID, or P&W link').setRequired(true)))
        .addSubcommand(sub =>
          sub.setName('remove').setDescription('Stop tracking an alliance')
            .addStringOption(o => o.setName('alliance').setDescription('Alliance name, ID, or P&W link').setRequired(true)))
    )
    .addSubcommand(sub =>
      sub.setName('list').setDescription('Show your personal tracking list and what is in beige right now')
    ),

  requiredRole: null,   // every member

  async execute(interaction) {
    const guildId = interaction.guildId;
    const userId  = interaction.user.id;
    const group   = interaction.options.getSubcommandGroup(false);
    const sub     = interaction.options.getSubcommand();

    await interaction.deferReply({ flags: 64 });   // always private

    // ── NATION ───────────────────────────────────────────────
    if (group === 'nation' && sub === 'add') {
      const input  = interaction.options.getString('nation');
      const nation = await resolveNation(input);
      if (!nation) return interaction.editReply(`❌ Could not find a nation matching **"${input}"**. Try the exact name, ID, or profile link.`);

      const res = sources.addSubscription(guildId, userId, 'nation', nation.id, nation.nation_name);
      if (!res.ok) {
        return interaction.editReply(res.duplicate
          ? `⚠️ **${nation.nation_name}** is already on your list.`
          : `❌ Couldn't add **${nation.nation_name}** — ${res.reason}. Remove one with \`/mybeige nation remove\`.`);
      }

      const exitAt = coverCurrentWindows(guildId, userId, nation);
      const counts = sources.countUserSubscriptions(guildId, userId);
      let msg = `✅ Now tracking ${nationLink(nation.id, nation.nation_name)} (${nation.alliance?.name || 'no alliance'}).\n`;
      if (exitAt) msg += `🟡 It's in beige right now — leaves beige <t:${ts(exitAt)}:R> (<t:${ts(exitAt)}:t>). You'll get a DM as it gets close and when it ends.`;
      else if ((Number(nation.vacation_mode_turns) || 0) > 0) msg += `🏖️ It's in vacation mode right now. You'll be alerted once it is in beige and getting close to ending.`;
      else msg += `⚪ Not in beige at the moment. You'll get DMs shortly before its beige ends and when it ends.`;
      msg += `\n\n📊 ${counts.nations}/${sources.LIMITS.nations} nations · ${counts.alliances}/${sources.LIMITS.alliances} alliances used. Keep your server DMs open so the bot can reach you.`;
      return interaction.editReply(msg);
    }

    if (group === 'nation' && sub === 'remove') {
      const input = interaction.options.getString('nation').trim();
      const mine  = sources.getUserSubscriptions(guildId, userId).filter(r => r.target_type === 'nation');
      let hit = /^\d+$/.test(input) ? mine.find(r => String(r.target_id) === input) : null;
      if (!hit) hit = mine.find(r => (r.target_name || '').toLowerCase() === input.toLowerCase());
      if (!hit) {
        const nation = await resolveNation(input);
        if (nation) hit = mine.find(r => String(r.target_id) === String(nation.id));
      }
      if (!hit) return interaction.editReply(`❌ **"${input}"** isn't on your personal list. See \`/mybeige list\`.`);
      sources.removeSubscription(guildId, userId, 'nation', hit.target_id);
      return interaction.editReply(`✅ Stopped tracking **${hit.target_name}**. (Alliance tracking of this nation, if any, is unaffected.)`);
    }

    // ── ALLIANCE ─────────────────────────────────────────────
    if (group === 'alliance' && sub === 'add') {
      const input    = interaction.options.getString('alliance');
      const alliance = await resolveAlliance(input);
      if (!alliance) return interaction.editReply(`❌ Could not find an alliance matching **"${input}"**. Try the exact name, ID, or profile link.`);

      const res = sources.addSubscription(guildId, userId, 'alliance', alliance.id, alliance.name);
      if (!res.ok) {
        return interaction.editReply(res.duplicate
          ? `⚠️ **${alliance.name}** is already on your list.`
          : `❌ Couldn't add **${alliance.name}** — ${res.reason}. Remove one with \`/mybeige alliance remove\`.`);
      }

      let members = [];
      try { members = await getAllianceMembers(alliance.id); } catch (err) { logger.warn(`/mybeige alliance add: member lookup failed: ${err.message}`); }
      const now = Date.now();
      const inBeige = [];
      for (const m of members) {
        const exitAt = coverCurrentWindows(guildId, userId, m, now);
        if (exitAt) inBeige.push({ m, exitAt });
      }
      inBeige.sort((a, b) => a.exitAt - b.exitAt);

      const counts = sources.countUserSubscriptions(guildId, userId);
      let msg = `✅ Now tracking **${alliance.name}** — all of its members are monitored (applicants are skipped).\n`;
      if (members.length) msg += `👥 ${members.length} members · 🟡 ${inBeige.length} in beige right now.`;
      if (inBeige.length) {
        msg += '\n' + inBeige.slice(0, 8).map(x => `• ${nationLink(x.m.id, x.m.nation_name)} — <t:${ts(x.exitAt)}:R>`).join('\n');
        if (inBeige.length > 8) msg += `\n_...and ${inBeige.length - 8} more_`;
      }
      msg += `\n\n📊 ${counts.nations}/${sources.LIMITS.nations} nations · ${counts.alliances}/${sources.LIMITS.alliances} alliances used. Large alliances can mean many DMs — remove it anytime with \`/mybeige alliance remove\`.`;
      return interaction.editReply(msg.slice(0, 1990));
    }

    if (group === 'alliance' && sub === 'remove') {
      const input = interaction.options.getString('alliance').trim();
      const mine  = sources.getUserSubscriptions(guildId, userId).filter(r => r.target_type === 'alliance');
      let hit = /^\d+$/.test(input) ? mine.find(r => String(r.target_id) === input) : null;
      if (!hit) hit = mine.find(r => (r.target_name || '').toLowerCase() === input.toLowerCase());
      if (!hit) {
        const alliance = await resolveAlliance(input);
        if (alliance) hit = mine.find(r => String(r.target_id) === String(alliance.id));
      }
      if (!hit) return interaction.editReply(`❌ **"${input}"** isn't on your personal list. See \`/mybeige list\`.`);
      sources.removeSubscription(guildId, userId, 'alliance', hit.target_id);
      return interaction.editReply(`✅ Stopped tracking **${hit.target_name}**. (Alliance-wide tracking, if any, is unaffected.)`);
    }

    // ── LIST ─────────────────────────────────────────────────
    if (sub === 'list') {
      const mine = sources.getUserSubscriptions(guildId, userId);
      const mode = sources.getDmMode(guildId, userId);
      const counts = sources.countUserSubscriptions(guildId, userId);

      if (mine.length === 0) {
        return interaction.editReply(
          '📋 Your personal beige list is empty.\n' +
          'Add nations with `/mybeige nation add` or whole alliances with `/mybeige alliance add`.\n' +
          `_Separately, your DM mode for alliance-tracked targets is **${mode.toUpperCase()}** (change with \`/alerts beige mode\`)._`);
      }

      const nIds = mine.filter(r => r.target_type === 'nation').map(r => r.target_id);
      const aIds = mine.filter(r => r.target_type === 'alliance').map(r => r.target_id);
      let live = null;
      try { live = await fetchNationsByIds(aIds, nIds); }
      catch (err) { logger.warn(`/mybeige list: live lookup failed: ${err.message}`); }

      const now = Date.now();
      const status = n => {
        if (!n) return '⚠️ not found';
        if ((Number(n.vacation_mode_turns) || 0) > 0) return '🏖️ vacation mode';
        if ((Number(n.beige_turns) || 0) > 0) { const t = ts(beigeExitTime(n.beige_turns, now)); return `🟡 beige — exits <t:${t}:R>`; }
        return '⚪ not in beige';
      };

      const nationLines = mine.filter(r => r.target_type === 'nation').map(r =>
        `• ${nationLink(r.target_id, r.target_name || r.target_id)} — ${live ? status(live.get(String(r.target_id))) : '_status unavailable_'}`);

      const allianceLines = mine.filter(r => r.target_type === 'alliance').map(r => {
        if (!live) return `• **${r.target_name}** — _status unavailable_`;
        const members = [...live.values()].filter(n => String(n.alliance_id) === String(r.target_id) && isMember(n));
        const beige = members.filter(n => (Number(n.beige_turns) || 0) > 0 && (Number(n.vacation_mode_turns) || 0) === 0);
        const next = beige.length ? Math.min(...beige.map(n => beigeExitTime(n.beige_turns, now))) : null;
        return `• [${r.target_name}](https://politicsandwar.com/alliance/id=${r.target_id}) — ${members.length} members, 🟡 ${beige.length} in beige` +
               (next ? ` (next exit <t:${ts(next)}:R>)` : '');
      });

      const embed = new EmbedBuilder()
        .setTitle('⭐ Your Personal Beige Tracking')
        .setColor(0x9b59b6)
        .addFields(
          { name: `🏴 Nations (${counts.nations}/${sources.LIMITS.nations})`, value: (nationLines.join('\n') || '_none_').slice(0, 1020) },
          { name: `🏛️ Alliances (${counts.alliances}/${sources.LIMITS.alliances})`, value: (allianceLines.join('\n') || '_none_').slice(0, 1020) },
          { name: '🛡️ Alliance-tracked targets', value: `Your DM mode: **${mode.toUpperCase()}** — change with \`/alerts beige mode\`. This does not affect the list above.` },
        )
        .setFooter({ text: 'Only you can see this list' })
        .setTimestamp();
      return interaction.editReply({ embeds: [embed] });
    }
  },
};
