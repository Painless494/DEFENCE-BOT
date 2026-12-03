// ============================================================
// src/commands/intelligence/treaty.js
// /treaty — Treaties with other alliances
//
// IN-GAME TREATIES ARE SYNCED AUTOMATICALLY from Politics & War and are the
// source of truth: /treaty list and /treaty check refresh from the game, and a
// treaty that was cancelled in-game disappears from the list.
// /treaty add records a MANUAL note/agreement (e.g. a trade deal) — those are
// shown in their own section and are never presented as in-game treaties.
// ============================================================

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { query, run, queryOne } = require('../../utils/database');
const { resolveAlliance } = require('../../utils/pwApi');
const { syncTreatiesFromPW, GAME_SOURCE } = require('../../utils/counterDetector');
const { paginateLines, packEmbedMessages } = require('../../utils/embedPaging');

const TREATY_TYPES = {
  MDP:           { emoji: '🛡️', label: 'Mutual Defense Pact' },
  ODP:           { emoji: '⚔️', label: 'Optional Defense Pact' },
  MDOAP:         { emoji: '🤝', label: 'Mutual Defense & Optional Aggression Pact' },
  ODOAP:         { emoji: '⚔️', label: 'Optional Defense & Optional Aggression Pact' },
  PIAT:          { emoji: '🕵️', label: 'Peace, Intelligence & Aid Treaty' },
  NPT:           { emoji: '☮️', label: 'Non-Proliferation Treaty' },
  PROTECTORATE:  { emoji: '👑', label: 'Protectorate' },
  NAP:           { emoji: '🕊️', label: 'Non-Aggression Pact' },
  EXTENDED_NAP:  { emoji: '🕊️', label: 'Extended Non-Aggression Pact' },
  TRADE:         { emoji: '💰', label: 'Trade Agreement' },
  INTELLIGENCE:  { emoji: '🕵️', label: 'Intelligence Sharing' },
};

// Refreshes from the game; returns { ok, ourAllianceId }
async function refreshFromGame(guildId) {
  const g = queryOne('SELECT alliance_id FROM guilds WHERE guild_id = ?', [guildId]);
  if (!g?.alliance_id) return { ok: false, ourAllianceId: null, noAlliance: true };
  const res = await syncTreatiesFromPW(guildId, g.alliance_id);
  return { ok: res.ok, ourAllianceId: g.alliance_id, removed: res.removed || 0 };
}

const isGame = t => t.added_by === GAME_SOURCE;

function treatyLine(t, withNotes = true) {
  const expiryNote = t.expires_at ? ` (expires ${new Date(t.expires_at).toDateString()})` : '';
  const note = withNotes && t.notes && t.notes !== 'Auto-synced from P&W' ? `\n  └ _${t.notes}_` : '';
  return `**[${t.alliance_name}](https://politicsandwar.com/alliance/id=${t.alliance_id})**${expiryNote}${note}`;
}

// Builds embeds for a long list without ever exceeding Discord limits
function buildListEmbeds({ gameRows, manualRows, syncOk, title }) {
  const fields = [];
  const group = rows => {
    const g = {};
    for (const t of rows) (g[t.treaty_type] ||= []).push(t);
    return g;
  };
  for (const [type, list] of Object.entries(group(gameRows))) {
    const info = TREATY_TYPES[type] || { emoji: '📄', label: type };
    paginateLines(list.map(t => treatyLine(t)), 1000).forEach((text, i) =>
      fields.push({ name: `${info.emoji} ${info.label} (${list.length})${i ? ' — cont.' : ''}`, value: text }));
  }
  if (manualRows.length) {
    paginateLines(manualRows.map(t => `${(TREATY_TYPES[t.treaty_type] || { emoji: '📄' }).emoji} ${(TREATY_TYPES[t.treaty_type] || { label: t.treaty_type }).label} — ${treatyLine(t)}`), 1000)
      .forEach((text, i) => fields.push({ name: `📝 Manual records — NOT in-game${i ? ' — cont.' : ''}`, value: text }));
  }

  const embeds = [];
  for (let i = 0; i < fields.length; i += 10) {
    const e = new EmbedBuilder().setColor(0x3498db).addFields(fields.slice(i, i + 10));
    if (i === 0) e.setTitle(title);
    embeds.push(e);
  }
  if (embeds.length === 0) embeds.push(new EmbedBuilder().setColor(0x3498db).setTitle(title));
  embeds[embeds.length - 1]
    .setFooter({ text: syncOk ? '✅ Live from the game' : '⚠️ Could not reach P&W — showing the last synced data' })
    .setTimestamp();
  return embeds;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('treaty')
    .setDescription('Track treaties with other alliances')

    .addSubcommand(sub =>
      sub.setName('add')
        .setDescription('Record a MANUAL note/agreement (in-game treaties sync automatically)')
        .addStringOption(opt =>
          opt.setName('alliance')
            .setDescription('Alliance name, ID, or P&W link')
            .setRequired(true)
        )
        .addStringOption(opt =>
          opt.setName('type')
            .setDescription('Type of treaty')
            .setRequired(true)
            .addChoices(
              { name: '🛡️ MDP — Mutual Defense Pact', value: 'MDP' },
              { name: '⚔️ ODP — Optional Defense Pact', value: 'ODP' },
              { name: '🤝 MDoAP — Mutual Defense & Optional Aggression', value: 'MDOAP' },
              { name: '⚔️ ODoAP — Optional Defense & Optional Aggression', value: 'ODOAP' },
              { name: '👑 Protectorate', value: 'PROTECTORATE' },
              { name: '🕵️ PIAT — Peace, Intelligence & Aid', value: 'PIAT' },
              { name: '🕊️ NAP — Non-Aggression Pact', value: 'NAP' },
              { name: '🕊️ Extended NAP', value: 'EXTENDED_NAP' },
              { name: '💰 Trade Agreement', value: 'TRADE' },
              { name: '🕵️ Intelligence Sharing', value: 'INTELLIGENCE' },
            )
        )
        .addStringOption(opt =>
          opt.setName('notes')
            .setDescription('Notes about this treaty (optional)')
        )
        .addStringOption(opt =>
          opt.setName('expires')
            .setDescription('Expiry date YYYY-MM-DD (optional — leave blank for permanent)')
        )
    )

    .addSubcommand(sub =>
      sub.setName('remove')
        .setDescription('Remove a manual record (in-game treaties are ended in-game)')
        .addStringOption(opt =>
          opt.setName('alliance')
            .setDescription('Alliance name, ID, or P&W link')
            .setRequired(true)
        )
        .addStringOption(opt =>
          opt.setName('type')
            .setDescription('Type of treaty to remove')
            .setRequired(true)
            .addChoices(
              { name: 'MDP', value: 'MDP' },
              { name: 'ODP', value: 'ODP' },
              { name: 'MDoAP', value: 'MDOAP' },
              { name: 'Protectorate', value: 'PROTECTORATE' },
              { name: 'NAP', value: 'NAP' },
              { name: 'Extended NAP', value: 'EXTENDED_NAP' },
              { name: 'Trade', value: 'TRADE' },
              { name: 'Intelligence', value: 'INTELLIGENCE' },
            )
        )
    )

    .addSubcommand(sub =>
      sub.setName('list')
        .setDescription('Show our in-game treaties (live) plus any manual records')
        .addStringOption(opt =>
          opt.setName('type')
            .setDescription('Filter by treaty type')
            .addChoices(
              { name: 'MDP', value: 'MDP' },
              { name: 'ODP', value: 'ODP' },
              { name: 'MDoAP', value: 'MDOAP' },
              { name: 'Protectorate', value: 'PROTECTORATE' },
              { name: 'NAP', value: 'NAP' },
              { name: 'All', value: 'all' },
            )
        )
    )

    .addSubcommand(sub =>
      sub.setName('check')
        .setDescription('Check what treaties we have with a specific alliance')
        .addStringOption(opt =>
          opt.setName('alliance')
            .setDescription('Alliance name, ID, or P&W link')
            .setRequired(true)
        )
    )

    .addSubcommand(sub =>
      sub.setName('cleanup')
        .setDescription('Delete manual records that are NOT active treaties in-game')
    ),

  requiredRole: 'government',

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    // ── ADD ─────────────────────────────────────────────────
    if (sub === 'add') {
      await interaction.deferReply({ flags: 64 });
      const input   = interaction.options.getString('alliance');
      const type    = interaction.options.getString('type');
      const notes   = interaction.options.getString('notes') || null;
      const expires = interaction.options.getString('expires') || null;

      await interaction.editReply(`🔍 Looking up **${input}**...`);

      const alliance = await resolveAlliance(input);
      if (!alliance) {
        return interaction.editReply(`❌ Could not find alliance **"${input}"**. Try name, ID, or P&W link.`);
      }

      let expiresAt = null;
      if (expires) {
        const parsed = new Date(expires);
        if (isNaN(parsed.getTime())) {
          return interaction.editReply(`❌ Invalid date format. Use YYYY-MM-DD e.g. 2026-12-31.`);
        }
        expiresAt = parsed.toISOString();
      }

      const existing = queryOne(
        'SELECT id FROM treaties WHERE guild_id = ? AND alliance_id = ? AND treaty_type = ?',
        [interaction.guildId, alliance.id, type]
      );

      if (existing) {
        run(
          `UPDATE treaties SET notes = ?, expires_at = ? WHERE id = ?`,
          [notes, expiresAt, existing.id]
        );
        return interaction.editReply(`✅ Updated **${TREATY_TYPES[type].label}** with **${alliance.name}**.`);
      }

      run(
        `INSERT INTO treaties (guild_id, alliance_id, alliance_name, treaty_type, notes, added_by, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [interaction.guildId, alliance.id, alliance.name, type, notes, interaction.user.id, expiresAt]
      );

      const t = TREATY_TYPES[type];
      return interaction.editReply(
        `✅ Recorded ${t.emoji} **${t.label}** with **${alliance.name}**.` +
        (notes ? `\nNotes: _${notes}_` : '') +
        (expiresAt ? `\nExpires: ${new Date(expiresAt).toDateString()}` : '')
      );
    }

    // ── REMOVE ───────────────────────────────────────────────
    if (sub === 'remove') {
      await interaction.deferReply({ flags: 64 });
      const input = interaction.options.getString('alliance');
      const type  = interaction.options.getString('type');

      let allianceId = null;
      let allianceName = input;

      if (/^\d+$/.test(input.trim())) {
        allianceId = parseInt(input.trim());
      } else {
        const existing = queryOne(
          'SELECT alliance_id, alliance_name FROM treaties WHERE guild_id = ? AND LOWER(alliance_name) = LOWER(?) AND treaty_type = ?',
          [interaction.guildId, input.trim(), type]
        );
        if (existing) {
          allianceId = existing.alliance_id;
          allianceName = existing.alliance_name;
        } else {
          await interaction.editReply(`🔍 Looking up **${input}**...`);
          const alliance = await resolveAlliance(input);
          if (alliance) {
            allianceId = alliance.id;
            allianceName = alliance.name;
          }
        }
      }

      if (!allianceId) {
        return interaction.editReply(`❌ Could not find alliance **"${input}"**.`);
      }

      const existing = queryOne(
        'SELECT * FROM treaties WHERE guild_id = ? AND alliance_id = ? AND treaty_type = ?',
        [interaction.guildId, allianceId, type]
      );

      if (!existing) {
        return interaction.editReply(`❌ No **${TREATY_TYPES[type].label}** found with **${allianceName}**.`);
      }
      if (isGame(existing)) {
        return interaction.editReply(
          `ℹ️ The **${TREATY_TYPES[type].label}** with **${existing.alliance_name}** is an **active in-game treaty**, so it can only be ended in-game. ` +
          `Once it is cancelled there, it disappears from this list on its own.`);
      }

      run('DELETE FROM treaties WHERE id = ?', [existing.id]);
      return interaction.editReply(`✅ Removed **${TREATY_TYPES[type].label}** with **${existing.alliance_name}**.`);
    }

    // ── LIST ─────────────────────────────────────────────────
    if (sub === 'list') {
      await interaction.deferReply({ flags: 64 });
      const filter = interaction.options.getString('type') || 'all';
      const sync = await refreshFromGame(interaction.guildId);

      const all = query('SELECT * FROM treaties WHERE guild_id = ? ORDER BY treaty_type, alliance_name', [interaction.guildId]).rows;
      const rows = filter === 'all' ? all : all.filter(t => t.treaty_type === filter);
      const gameRows = rows.filter(isGame);
      const manualRows = rows.filter(t => !isGame(t));

      if (rows.length === 0) {
        return interaction.editReply(
          (sync.ok ? '📋 No treaties with other alliances in-game' : '📋 No treaties on record (and P&W could not be reached to check)') +
          (filter === 'all' ? '.' : ` of type **${filter}**.`));
      }

      const embeds = buildListEmbeds({
        gameRows, manualRows, syncOk: sync.ok,
        title: `🤝 Our Treaties — ${gameRows.length} in-game${manualRows.length ? ` · ${manualRows.length} manual` : ''}`,
      });
      const messages = packEmbedMessages(embeds);
      await interaction.editReply({ content: '', embeds: messages[0] });
      for (const m of messages.slice(1)) await interaction.followUp({ embeds: m, flags: 64 });
      return;
    }

    // ── CLEANUP ──────────────────────────────────────────────
    if (sub === 'cleanup') {
      await interaction.deferReply({ flags: 64 });
      const sync = await refreshFromGame(interaction.guildId);
      if (!sync.ok) {
        return interaction.editReply('❌ Could not reach P&W to verify treaties, so nothing was deleted. Try again shortly.');
      }
      const manual = query('SELECT id, alliance_name, treaty_type FROM treaties WHERE guild_id = ? AND (added_by IS NULL OR added_by != ?)', [interaction.guildId, GAME_SOURCE]).rows;
      if (manual.length === 0) return interaction.editReply('✅ Nothing to clean up — every record matches an in-game treaty.');
      for (const m of manual) run('DELETE FROM treaties WHERE id = ?', [m.id]);
      return interaction.editReply(
        `🧹 Removed **${manual.length}** manual record(s) that are not active treaties in-game:\n` +
        manual.slice(0, 20).map(m => `• ${m.alliance_name} — ${(TREATY_TYPES[m.treaty_type] || { label: m.treaty_type }).label}`).join('\n'));
    }

    // ── CHECK ────────────────────────────────────────────────
    if (sub === 'check') {
      await interaction.deferReply({ flags: 64 });
      const input = interaction.options.getString('alliance');

      await interaction.editReply(`🔍 Looking up **${input}**...`);

      const alliance = await resolveAlliance(input);
      if (!alliance) {
        return interaction.editReply(`❌ Could not find alliance **"${input}"**.`);
      }

      const sync = await refreshFromGame(interaction.guildId);
      const treaties = query(
        'SELECT * FROM treaties WHERE guild_id = ? AND alliance_id = ?',
        [interaction.guildId, alliance.id]
      ).rows;

      if (treaties.length === 0) {
        return interaction.editReply(`📋 No treaties with **${alliance.name}**${sync.ok ? ' in-game' : ' on record (P&W could not be reached to double-check)'}.`);
      }

      const lines = treaties.map(t => {
        const info = TREATY_TYPES[t.treaty_type] || { emoji: '📄', label: t.treaty_type };
        const tag = isGame(t) ? '✅ in-game' : '📝 manual — not in-game';
        const expiryNote = t.expires_at ? ` — expires ${new Date(t.expires_at).toDateString()}` : '';
        const note = t.notes && t.notes !== 'Auto-synced from P&W' ? `\n  └ _${t.notes}_` : '';
        return `${info.emoji} **${info.label}** (${tag})${expiryNote}${note}`;
      });

      const embed = new EmbedBuilder()
        .setTitle(`🤝 Treaties with ${alliance.name}`)
        .setColor(0x3498db)
        .setDescription(lines.join('\n\n'))
        .setTimestamp();

      return interaction.editReply({ content: '', embeds: [embed] });
    }
  },
};
