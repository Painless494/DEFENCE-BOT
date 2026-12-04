// ============================================================
// src/commands/intelligence/beigestatus.js
// /beigestatus — shows exactly what the beige alert system is
// doing, flags anything that would stop alerts from arriving,
// and can send a test alert to prove delivery works.
// ============================================================

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { query } = require('../../utils/database');
const { fetchWatchedNations, enrichBeigeData } = require('../../systems/beige/beigeTracker');
const { getAlertChannel, getAlertIntervals, getDmModeCounts } = require('../../systems/beige/beigeAlerts');
const { isPingEnabled } = require('../../utils/pingSettings');
const { getLastPoll } = require('../../jobs/beigeJob');
const { nextTurnChange } = require('../../utils/pwTurns');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('beigestatus')
    .setDescription('Check the beige alert system and find out why alerts might not be arriving')
    .addBooleanOption(opt =>
      opt.setName('test').setDescription('Also send a test alert to the alert channel')
    ),

  requiredRole: 'military',

  async execute(interaction) {
    await interaction.deferReply({ flags: 64 });
    const guildId = interaction.guildId;
    const problems = [];

    // ── Channel ──────────────────────────────────────────────
    const target = getAlertChannel(interaction.client, guildId, { quiet: true });
    let channelText;
    if (!target) {
      channelText = '❌ None configured';
      problems.push('No alert channel — run `/config channel beige #channel`. (Beige alerts fall back to the intel or wars channel if one is set.)');
    } else {
      channelText = `<#${target.channel.id}> (${target.type} channel${target.type !== 'beige' ? ' — fallback' : ''})`;
      const me = interaction.guild.members.me;
      const perms = me ? target.channel.permissionsFor(me) : null;
      if (perms) {
        const missing = ['ViewChannel', 'SendMessages', 'EmbedLinks'].filter(p => !perms.has(p));
        if (missing.length) problems.push(`Bot is missing **${missing.join(', ')}** in <#${target.channel.id}>.`);
      }
    }

    // ── Alliance-wide tracking (leadership list) ─────────────
    const aCount = query('SELECT COUNT(*) AS c FROM beige_targets WHERE guild_id = ? AND target_type = ?', [guildId, 'alliance']).rows[0]?.c || 0;
    const nCount = query('SELECT COUNT(*) AS c FROM beige_targets WHERE guild_id = ? AND target_type = ?', [guildId, 'nation']).rows[0]?.c || 0;
    // Personal lists are private: only a total is shown, never who tracks what.
    const personalTotal = query('SELECT COUNT(*) AS c FROM beige_subscriptions WHERE guild_id = ?', [guildId]).rows[0]?.c || 0;
    if (aCount + nCount === 0 && personalTotal === 0) {
      problems.push('Nothing is being tracked — leadership can use `/watch alliance add` (enemy or neutral) or `/watch nation add`; members can use `/mybeige`.');
    } else if (aCount + nCount === 0) {
      problems.push('No alliance-wide targets are set (members\' personal lists still work). Leadership can add them with `/watch`.');
    }

    // ── Live data ────────────────────────────────────────────
    let live = '⚠️ Could not reach the P&W API right now.';
    let exitsText = '_none_';
    try {
      const nations = await fetchWatchedNations(guildId);
      const now = Date.now();
      const beige = nations
        .filter(n => (Number(n.beige_turns) || 0) > 0 && (Number(n.vacation_mode_turns) || 0) === 0)
        .map(n => enrichBeigeData(n, now))
        .sort((a, b) => a.expiryTimestamp - b.expiryTimestamp);
      live = `Watching **${nations.length}** nation(s) · **${beige.length}** in beige right now`;
      if (beige.length) {
        exitsText = beige.slice(0, 8).map(n =>
          `• **${n.nation_name}** (${n.allianceName}) — exits <t:${n.expiryTimestamp}:R> (<t:${n.expiryTimestamp}:t>)`).join('\n');
        if (beige.length > 8) exitsText += `\n_...and ${beige.length - 8} more (see /beige)_`;
      }
    } catch (err) {
      problems.push(`P&W lookup failed: ${err.message}`);
    }

    const intervals = getAlertIntervals(guildId);
    const last = getLastPoll(guildId);
    const nextTick = Math.floor(nextTurnChange() / 1000);
    const modes = getDmModeCounts(guildId);
    if (!last) problems.push('The beige check has not run since the bot started (it runs every 5 minutes). Wait a few minutes and run this again.');

    const embed = new EmbedBuilder()
      .setTitle(problems.length ? '🟠 Beige Alert Status — needs attention' : '🟢 Beige Alert Status — healthy')
      .setColor(problems.length ? 0xe67e22 : 0x2ecc71)
      .addFields(
        { name: '📺 Alert channel', value: channelText, inline: false },
        { name: '⏱️ Warning times', value: intervals.map(i => `${i} min`).join(' · ') + '\n+ an alert the moment beige **ends**', inline: false },
        { name: '👁️ Alliance-wide tracking', value: `${aCount} alliance(s) · ${nCount} nation(s)\n${live}`, inline: false },
        { name: '⭐ Personal lists', value: `${personalTotal} subscription(s) across all members (private)`, inline: false },
        { name: '🔔 Next beige exits', value: exitsText.slice(0, 1020), inline: false },
        { name: '🔔 Role pings', value: isPingEnabled(guildId, 'beige') ? 'ON (change: `/alerts pings`)' : 'OFF — alerts post without pinging', inline: true },
        { name: '📬 Alliance DM modes', value: `ALL: ${modes.all} · OFF: ${modes.off} · others default to ASSIGNED`, inline: true },
        { name: '🕒 Last check', value: last ? `<t:${Math.floor(last / 1000)}:R>` : 'not yet', inline: true },
        { name: '🔄 Next turn change', value: `<t:${nextTick}:t> (<t:${nextTick}:R>)`, inline: true },
      )
      .setTimestamp();

    if (problems.length) embed.addFields({ name: '⚠️ Problems found', value: problems.map(p => `• ${p}`).join('\n').slice(0, 1020) });

    // ── Optional test alert ──────────────────────────────────
    if (interaction.options.getBoolean('test')) {
      if (!target) {
        embed.addFields({ name: '🧪 Test alert', value: '❌ Not sent — there is no channel to send it to.' });
      } else {
        try {
          await target.channel.send({
            embeds: [new EmbedBuilder()
              .setTitle('🧪 Beige alert test')
              .setColor(0x3498db)
              .setDescription(`Test requested by <@${interaction.user.id}>. If you can read this, beige alerts can be delivered to this channel.`)
              .setTimestamp()],
          });
          embed.addFields({ name: '🧪 Test alert', value: `✅ Sent to <#${target.channel.id}>.` });
        } catch (err) {
          embed.addFields({ name: '🧪 Test alert', value: `❌ Failed: ${err.message}` });
        }
      }
    }

    return interaction.editReply({ embeds: [embed] });
  },
};
