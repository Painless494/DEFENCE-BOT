// ============================================================
// src/commands/admin/configAlerts.js
// /alerts — Configure beige alert preferences (DM mode, intervals)
// /config-alerts — Configure guild-wide alert settings (admin)
// ============================================================

const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { run, query, queryOne } = require('../../utils/database');
const { checkPermission } = require('../../utils/permissions');
const sources = require('../../systems/beige/beigeSources');
const { PING_TYPES, isPingEnabled, setPingEnabled } = require('../../utils/pingSettings');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('alerts')
    .setDescription('Configure alert settings')

    // /alerts beige mode — how you are DM'd about ALLIANCE-tracked targets
    .addSubcommandGroup(group =>
      group.setName('beige')
        .setDescription('Beige alert preferences')
        .addSubcommand(sub =>
          sub.setName('mode')
            .setDescription('Choose your DMs for alliance-tracked beige targets (personal /mybeige lists are separate)')
            .addStringOption(opt =>
              opt.setName('mode')
                .setDescription('Which alliance-tracked targets should DM you?')
                .setRequired(true)
                .addChoices(
                  { name: 'ASSIGNED — only targets assigned to me (default)', value: 'assigned' },
                  { name: 'ALL — every alliance-tracked target (officers)', value: 'all' },
                  { name: 'OFF — no DMs for alliance-tracked targets', value: 'off' },
                )
            )
        )
    )

    // /alerts intervals — admin sets timing
    .addSubcommand(sub =>
      sub.setName('intervals')
        .setDescription('(Admin) Set beige alert intervals in minutes')
        .addStringOption(opt =>
          opt.setName('minutes')
            .setDescription('Comma-separated minutes before beige expires. Example: 60,30,15,5')
            .setRequired(true)
        )
    )

    // /alerts pings — leadership switch for @role mentions
    .addSubcommand(sub =>
      sub.setName('pings')
        .setDescription('(Leadership) Turn the @military-role ping on or off for alliance alerts')
        .addStringOption(opt =>
          opt.setName('alert')
            .setDescription('Which alerts?')
            .setRequired(true)
            .addChoices(
              { name: 'Beige alerts', value: 'beige' },
              { name: 'Enemy build-up alerts', value: 'buildup' },
            )
        )
        .addBooleanOption(opt =>
          opt.setName('enabled')
            .setDescription('true = ping the military role · false = post the alert without pinging')
            .setRequired(true)
        )
    )

    // /alerts view
    .addSubcommand(sub =>
      sub.setName('view')
        .setDescription('View current alert configuration')
    ),

  requiredRole: null, // Handled per-subcommand below

  async execute(interaction) {
    const group = interaction.options.getSubcommandGroup(false);
    const sub = interaction.options.getSubcommand();

    // Alliance DM mode — anyone can set ASSIGNED/OFF; ALL needs Military+
    if (group === 'beige') {
      const mode = interaction.options.getString('mode');
      if (mode === 'all' && !checkPermission(interaction, 'military')) {
        return interaction.reply({
          content: '❌ **ALL** mode is for Military Officers (it DMs you every alliance-tracked target). You can use **ASSIGNED** (only your assigned targets) or **OFF**.\nYour personal `/mybeige` list is separate and always available.',
          flags: 64,
        });
      }
      sources.setDmMode(interaction.guildId, interaction.user.id, mode);
      const text = {
        assigned: '**ASSIGNED** — you\'ll be DM\'d when a target **assigned to you** that the alliance tracks is about to leave beige (and when it does). Stops automatically when the assignment is completed, cancelled or expires.',
        all:      '**ALL** — you\'ll be DM\'d about **every** alliance-tracked target, regardless of assignment.',
        off:      '**OFF** — no DMs for alliance-tracked targets.',
      }[mode];
      return interaction.reply({
        content: `✅ Alliance beige DMs set to ${text}\n\n⭐ Your personal \`/mybeige\` subscriptions are **not** affected — they always DM you.`,
        flags: 64,
      });
    }

    // Leadership: switch the role ping on/off per alert type
    if (sub === 'pings') {
      if (!checkPermission(interaction, 'government')) {
        return interaction.reply({ content: '❌ Only government / admin roles can change ping settings.', flags: 64 });
      }
      const type = interaction.options.getString('alert');
      const enabled = interaction.options.getBoolean('enabled');
      setPingEnabled(interaction.guildId, type, enabled);
      return interaction.reply({
        content: enabled
          ? `🔔 **${PING_TYPES[type]}** will ping the military role again.`
          : `🔕 **${PING_TYPES[type]}** will no longer ping the military role. The alerts are still posted in the channel` +
            `${type === 'beige' ? ', and members who chose DMs (/alerts beige mode, /mybeige) still get them' : ''}.`,
        flags: 64,
      });
    }

    // Admin-only: set intervals
    if (sub === 'intervals') {
      if (!interaction.member.permissions.has('Administrator')) {
        return interaction.reply({ content: '❌ Only administrators can change alert intervals.', flags: 64 });
      }

      const raw = interaction.options.getString('minutes');
      const intervals = raw.split(',')
        .map(s => parseInt(s.trim()))
        .filter(n => !isNaN(n) && n > 0)
        .sort((a, b) => b - a); // Highest first

      if (intervals.length === 0) {
        return interaction.reply({ content: '❌ No valid intervals found. Example: `60,30,15,5`', flags: 64 });
      }

      run(
        `INSERT INTO alert_settings (guild_id, alert_type, setting_key, setting_value)
         VALUES (?, 'beige', 'intervals', ?)
         ON CONFLICT(guild_id, alert_type, setting_key) DO UPDATE SET setting_value = ?`,
        [interaction.guildId, JSON.stringify(intervals), JSON.stringify(intervals)]
      );

      return interaction.reply({
        content: `✅ Beige alert intervals set to: **${intervals.join(', ')} minutes** before expiry.`,
        flags: 64,
      });
    }

    // View current settings
    if (sub === 'view') {
      const intervalRow = queryOne(
        `SELECT setting_value FROM alert_settings WHERE guild_id = ? AND alert_type = 'beige' AND setting_key = 'intervals'`,
        [interaction.guildId]
      );
      const intervals = intervalRow ? JSON.parse(intervalRow.setting_value) : [60, 30, 15, 5];
      const mode   = sources.getDmMode(interaction.guildId, interaction.user.id);
      const counts = sources.countUserSubscriptions(interaction.guildId, interaction.user.id);

      const embed = new EmbedBuilder()
        .setTitle('🔔 Alert Configuration')
        .setColor(0x3498db)
        .addFields(
          {
            name: '⏰ Beige Alert Intervals',
            value: intervals.map(i => `• ${i} minutes before expiry`).join('\n'),
          },
          {
            name: '🛡️ Your DMs for alliance-tracked targets',
            value: `Mode: **${mode.toUpperCase()}**\n` +
                   '`ASSIGNED` = only targets assigned to you · `ALL` = every alliance-tracked target (officers) · `OFF` = none\n' +
                   'Change with `/alerts beige mode`.',
          },
          {
            name: '⭐ Your personal beige list',
            value: `${counts.nations}/${sources.LIMITS.nations} nations · ${counts.alliances}/${sources.LIMITS.alliances} alliances — always DMs you, independent of the mode above.\nManage with \`/mybeige\`.`,
          },
          {
            name: '🔔 Role pings (server setting)',
            value: Object.entries(PING_TYPES).map(([k, label]) => `${label}: **${isPingEnabled(interaction.guildId, k) ? 'ON' : 'OFF'}**`).join(' · ') +
                   '\nLeadership can change this with `/alerts pings`.',
          },
          {
            name: '💡 Admins',
            value: 'Use `/alerts intervals 60,30,15,5` to set the warning times.',
          }
        )
        .setTimestamp();

      return interaction.reply({ embeds: [embed], flags: 64 });
    }
  },
};
