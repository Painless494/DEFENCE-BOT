// ============================================================
// src/commands/intelligence/coalition.js
// /coalition — Track coalition partners and compare combined
// military strength against enemy coalitions
//
// NOTE: coalition sides are stored in alliance_watchlist. Beige alert
// tracking does NOT read that table any more (it has its own beige_targets
// list, managed through /watch), so nothing done here can change which
// nations are beige-tracked.
// ============================================================

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { query, run, queryOne } = require('../../utils/database');
const { resolveAlliance, getAllianceMembers } = require('../../utils/pwApi');
const { compareCoalitions, renderHeadToHead, renderBands } = require('../../utils/coalitionCompare');
const { WAR_RANGE_LABEL } = require('../../utils/warRange');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('coalition')
    .setDescription('Manage coalition partners and compare combined strength')

    .addSubcommand(sub =>
      sub.setName('add')
        .setDescription('Add an alliance to your coalition')
        .addStringOption(opt =>
          opt.setName('alliance')
            .setDescription('Alliance name, ID, or P&W link')
            .setRequired(true)
        )
        .addStringOption(opt =>
          opt.setName('side')
            .setDescription('Which side is this alliance on?')
            .setRequired(true)
            .addChoices(
              { name: '🤝 Our side (friendly)', value: 'friendly' },
              { name: '⚔️ Enemy side', value: 'enemy' },
            )
        )
        .addStringOption(opt =>
          opt.setName('notes')
            .setDescription('Optional notes e.g. "Treaty partner" or "Co-belligerent"')
        )
    )

    .addSubcommand(sub =>
      sub.setName('remove')
        .setDescription('Remove an alliance from the coalition list')
        .addStringOption(opt =>
          opt.setName('alliance')
            .setDescription('Alliance name, ID, or P&W link')
            .setRequired(true)
        )
    )

    .addSubcommand(sub =>
      sub.setName('list')
        .setDescription('Show all coalition members and enemies')
    )

    .addSubcommand(sub =>
      sub.setName('compare')
        .setDescription('Compare coalitions — only nations that are in war range of each other')
    ),

  requiredRole: 'government',

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    // ── ADD ─────────────────────────────────────────────────
    if (sub === 'add') {
      await interaction.deferReply({ flags: 64 });
      const input = interaction.options.getString('alliance');
      const side  = interaction.options.getString('side');
      const notes = interaction.options.getString('notes') || null;

      await interaction.editReply(`🔍 Looking up **${input}**...`);

      const alliance = await resolveAlliance(input);
      if (!alliance) {
        return interaction.editReply(
          `❌ Could not find alliance **"${input}"**.\nTry their exact name, ID, or P&W link.`
        );
      }

      // Check if already on the alliance_watchlist — update it to include coalition flag
      const existing = queryOne(
        'SELECT * FROM alliance_watchlist WHERE guild_id = ? AND alliance_id = ?',
        [interaction.guildId, alliance.id]
      );

      if (existing) {
        run(
          `UPDATE alliance_watchlist SET watchlist_type = ?, notes = ? WHERE guild_id = ? AND alliance_id = ?`,
          [side, notes || existing.notes, interaction.guildId, alliance.id]
        );
      } else {
        run(
          `INSERT INTO alliance_watchlist (guild_id, alliance_id, alliance_name, watchlist_type, added_by, notes)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [interaction.guildId, alliance.id, alliance.name, side, interaction.user.id, notes]
        );
      }

      const sideEmoji = side === 'friendly' ? '🤝' : '⚔️';
      return interaction.editReply(
        `✅ Added **${alliance.name}** to the coalition as ${sideEmoji} **${side}**.\n` +
        (notes ? `Notes: _${notes}_` : '')
      );
    }

    // ── REMOVE ───────────────────────────────────────────────
    if (sub === 'remove') {
      await interaction.deferReply({ flags: 64 });
      const input = interaction.options.getString('alliance');

      // Try local DB first by name
      let entry = queryOne(
        'SELECT * FROM alliance_watchlist WHERE guild_id = ? AND LOWER(alliance_name) = LOWER(?)',
        [interaction.guildId, input.trim()]
      );

      // Try by ID
      if (!entry && /^\d+$/.test(input.trim())) {
        entry = queryOne(
          'SELECT * FROM alliance_watchlist WHERE guild_id = ? AND alliance_id = ?',
          [interaction.guildId, parseInt(input)]
        );
      }

      // Fall back to API lookup
      if (!entry) {
        await interaction.editReply(`🔍 Looking up **${input}**...`);
        const alliance = await resolveAlliance(input);
        if (alliance) {
          entry = queryOne(
            'SELECT * FROM alliance_watchlist WHERE guild_id = ? AND alliance_id = ?',
            [interaction.guildId, alliance.id]
          );
        }
      }

      if (!entry) {
        return interaction.editReply(`❌ **"${input}"** is not in the coalition list.`);
      }

      run('DELETE FROM alliance_watchlist WHERE guild_id = ? AND alliance_id = ?',
        [interaction.guildId, entry.alliance_id]);
      return interaction.editReply(`✅ Removed **${entry.alliance_name}** from the coalition list.`);
    }

    // ── LIST ─────────────────────────────────────────────────
    if (sub === 'list') {
      const alliances = query(
        'SELECT * FROM alliance_watchlist WHERE guild_id = ? ORDER BY watchlist_type, alliance_name',
        [interaction.guildId]
      ).rows;

      if (alliances.length === 0) {
        return interaction.reply({
          content: '📋 No alliances in the coalition list yet.\nUse `/coalition add` to add allies and enemies.',
          flags: 64,
        });
      }

      const friendly = alliances.filter(a => a.watchlist_type === 'friendly');
      const enemy    = alliances.filter(a => a.watchlist_type === 'enemy');
      const neutral  = alliances.filter(a => a.watchlist_type === 'neutral');

      const embed = new EmbedBuilder()
        .setTitle('🌐 Coalition Overview')
        .setColor(0x3498db)
        .setTimestamp();

      if (friendly.length > 0) {
        embed.addFields({
          name: `🤝 Our Coalition (${friendly.length})`,
          value: friendly.map(a =>
            `**[${a.alliance_name}](https://politicsandwar.com/alliance/id=${a.alliance_id})**` +
            (a.notes ? ` — _${a.notes}_` : '')
          ).join('\n'),
        });
      }

      if (enemy.length > 0) {
        embed.addFields({
          name: `⚔️ Enemy Coalition (${enemy.length})`,
          value: enemy.map(a =>
            `**[${a.alliance_name}](https://politicsandwar.com/alliance/id=${a.alliance_id})**` +
            (a.notes ? ` — _${a.notes}_` : '')
          ).join('\n'),
        });
      }

      if (neutral.length > 0) {
        embed.addFields({
          name: `⚪ Neutral (${neutral.length})`,
          value: neutral.map(a => `**${a.alliance_name}**`).join('\n'),
        });
      }

      embed.setFooter({ text: 'Use /coalition compare to see combined military strength' });
      return interaction.reply({ embeds: [embed], flags: 64 });
    }

    // ── COMPARE ──────────────────────────────────────────────
    // Only nations that could actually fight each other are compared
    // (war range: -25% to +150% of score). See utils/coalitionCompare.js.
    if (sub === 'compare') {
      await interaction.deferReply();
      await interaction.editReply('⏳ Fetching military data for all coalition members...');

      const guildRow = queryOne('SELECT alliance_id FROM guilds WHERE guild_id = ?', [interaction.guildId]);
      const friendly = query(`SELECT * FROM alliance_watchlist WHERE guild_id = ? AND watchlist_type = 'friendly'`, [interaction.guildId]).rows;
      const enemies  = query(`SELECT * FROM alliance_watchlist WHERE guild_id = ? AND watchlist_type = 'enemy'`, [interaction.guildId]).rows;

      if (enemies.length === 0) {
        return interaction.editReply('❌ No enemy alliances in the coalition list. Add some with `/coalition add … side:Enemy side`.');
      }

      const failed = [];
      async function collect(ids) {
        const out = [];
        for (const id of ids) {
          try { out.push(...await getAllianceMembers(id)); }
          catch { failed.push(id); }
        }
        return out;
      }
      const ourIds = [...friendly.map(a => a.alliance_id)];
      if (guildRow?.alliance_id) ourIds.push(guildRow.alliance_id);
      const [ours, theirs] = await Promise.all([collect(ourIds), collect(enemies.map(a => a.alliance_id))]);

      const c = compareCoalitions(ours, theirs);
      const x = c.excluded;

      const embed = new EmbedBuilder()
        .setTitle('⚖️ Coalition Comparison — war-range matched')
        .setColor(0x8e44ad)
        .setDescription(
          `Only nations that could actually fight each other are compared (war range ${WAR_RANGE_LABEL}). ` +
          'Nations out of range of every opponent are left out, because their units can never meet.')
        .addFields(
          {
            name: '🏳️ Our side — in range',
            value: `**${c.ours.members}** of ${x.oursTotal - x.oursVacation} active members
` +
                   `${x.oursOutOfRange} out of range · ${x.oursVacation} on vacation`,
            inline: true,
          },
          {
            name: '🏴 Enemy — in range',
            value: `**${c.theirs.members}** of ${x.theirsTotal - x.theirsVacation} active members
` +
                   `${x.theirsOutOfRange} out of range · ${x.theirsVacation} on vacation`,
            inline: true,
          },
        )
        .setTimestamp();

      if (!c.hasOverlap) {
        embed.addFields({
          name: '⚠️ No overlap',
          value: 'None of the two coalitions\' active members are in war range of each other, so there is nothing meaningful to compare. ' +
                 'They are on different score levels.',
        });
      } else {
        embed.addFields(
          { name: '⚔️ Head-to-head (in-range forces only) — bar = our share', value: '```\n' + renderHeadToHead(c) + '\n```' },
          { name: '📊 By score band — members ours v theirs · bar = our aircraft share', value: '```\n' + renderBands(c) + '\n```' },
          {
            name: '🚀 Strategic & wars (in range)',
            value: `Missiles **${c.ours.missiles}** vs **${c.theirs.missiles}** · Nukes **${c.ours.nukes}** vs **${c.theirs.nukes}**\n` +
                   `Wars — ours attacking **${c.ours.offWars}** / defending **${c.ours.defWars}** · theirs attacking **${c.theirs.offWars}** / defending **${c.theirs.defWars}**`,
          },
        );
      }
      embed.setFooter({ text: failed.length ? `⚠️ ${failed.length} alliance(s) could not be fetched — results are partial` : 'Add more alliances with /coalition add' });

      return interaction.editReply({ content: '', embeds: [embed] });
    }
  },
};
