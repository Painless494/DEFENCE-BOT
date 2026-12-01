// ============================================================
// src/commands/military/warroom.js — fixed: no att_map/def_map
// ============================================================

const { SlashCommandBuilder, EmbedBuilder, ChannelType } = require('discord.js');
const { run, queryOne, query } = require('../../utils/database');
const { isInactiveNation, sendUnifiedWarCard, runWarRoomSync, createPlannedWarRoom, recoverWarRoomChannel, createWatchWarRoom, sendWatchRoomCard } = require('../../systems/military/warRoomManager');
const { resolveNation, getAllianceMembers } = require('../../utils/pwApi');
const { getLinkedNation, buildNationToDiscordMap } = require('../../utils/nationLink');
const { addExclusion, clearExclusion } = require('../../utils/warRoomExclusions');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('warroom')
    .setDescription('Configure and manage war rooms')
    .addSubcommand(sub =>
      sub.setName('setup')
        .setDescription('Set the category where war rooms will be created')
        .addChannelOption(opt => opt.setName('category').setDescription('Discord category for war rooms').setRequired(true))
    )
    .addSubcommand(sub => sub.setName('status').setDescription('Show current war room config and active rooms'))
    .addSubcommand(sub =>
      sub.setName('sync')
        .setDescription('Force-create war rooms for ALL currently active wars (including old ones)')
        .addBooleanOption(opt => opt.setName('offensive').setDescription('Also create rooms for offensive wars (default: true)'))
    )
    .addSubcommand(sub =>
      sub.setName('card')
        .setDescription('Regenerate this war room\'s card — use if it was accidentally deleted')
    )
    .addSubcommand(sub =>
      sub.setName('autosync')
        .setDescription('Turn the automatic background sync on or off')
        .addBooleanOption(opt => opt.setName('enabled').setDescription('On or off').setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName('create')
        .setDescription('Set up a war room ahead of time for a planned target, before anyone declares')
        .addStringOption(opt => opt.setName('target').setDescription('Enemy nation name, profile link, or ID').setRequired(true))
        .addStringOption(opt => opt.setName('attackers').setDescription('Comma-separated: @mentions, Discord names, or nation names').setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName('addmember')
        .setDescription('Manually add a member to THIS war room — protected from being removed until they declare')
        .addStringOption(opt => opt.setName('member').setDescription('@mention, Discord name, or nation name').setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName('watch')
        .setDescription('Track ALL active wars of any nation in the game, even non-members')
        .addStringOption(opt => opt.setName('target').setDescription('Nation name, profile link, or ID to watch').setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName('removemember')
        .setDescription('Remove a member from THIS war room (they will not be re-added automatically)')
        .addStringOption(opt => opt.setName('member').setDescription('@mention, Discord name, nation name, or nation ID').setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName('unwatch')
        .setDescription('Stop watching a nation and delete its watch room')
        .addStringOption(opt => opt.setName('target').setDescription('Watched nation name, link, or ID (leave blank inside a watch room to remove that room)'))
    ),

  requiredRole: 'military',

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    // ── SETUP ─────────────────────────────────────────────────
    if (sub === 'setup') {
      if (!interaction.member.permissions.has('Administrator')) {
        return interaction.reply({ content: '❌ Only Administrators can configure the war room category.', flags: 64 });
      }
      const category = interaction.options.getChannel('category');
      if (category.type !== ChannelType.GuildCategory) {
        return interaction.reply({ content: '❌ Please select a **Category**, not a text channel.', flags: 64 });
      }
      run(`INSERT INTO alert_settings (guild_id,alert_type,setting_key,setting_value) VALUES(?,'warroom','category_id',?) ON CONFLICT(guild_id,alert_type,setting_key) DO UPDATE SET setting_value=excluded.setting_value`,
        [interaction.guildId, category.id]);
      return interaction.reply({
        embeds: [new EmbedBuilder().setTitle('✅ War Room Category Set').setColor(0x2ecc71)
          .setDescription(`War rooms will be created in **${category.name}**.\n\n**Bot needs:**\n• Manage Channels\n• Manage Permissions\n• View Channel\n• Send Messages\n\nRun \`/warroom sync\` to create rooms for all active wars now.`).setTimestamp()],
        flags: 64,
      });
    }

    // ── STATUS ────────────────────────────────────────────────
    if (sub === 'status') {
      const catRow      = queryOne(`SELECT setting_value FROM alert_settings WHERE guild_id=? AND alert_type='warroom' AND setting_key='category_id'`, [interaction.guildId]);
      const activeRooms = query(`SELECT * FROM war_rooms WHERE guild_id=? AND status='active' ORDER BY created_at DESC`, [interaction.guildId]).rows;
      const category    = catRow ? interaction.guild.channels.cache.get(catRow.setting_value) : null;

      const roomLines = activeRooms.slice(0, 10).map(r => {
        const ch = interaction.guild.channels.cache.get(r.channel_id);
        const mc = query('SELECT COUNT(*) as c FROM war_room_members WHERE war_room_id=?', [r.id]).rows[0]?.c || 0;
        return `• ${ch ? ch.toString() : '#deleted'} — vs **${r.enemy_nation_name}** (${r.enemy_alliance_name}) | ${mc} member(s)`;
      });

      return interaction.reply({
        embeds: [new EmbedBuilder().setTitle('⚙️ War Room Configuration').setColor(0x3498db)
          .addFields(
            { name: '📁 Category', value: category ? `**${category.name}**` : catRow ? '❌ Not found — reconfigure' : '❌ Not configured — run `/warroom setup`' },
            { name: `⚔️ Active War Rooms (${activeRooms.length})`, value: roomLines.length > 0 ? roomLines.join('\n') + (activeRooms.length > 10 ? `\n_+${activeRooms.length - 10} more_` : '') : '_None_' },
          ).setFooter({ text: 'Use /warroom sync to create rooms for missing active wars' }).setTimestamp()],
        flags: 64,
      });
    }

    // ── SYNC ──────────────────────────────────────────────────
    // ── CARD — regenerate a lost/deleted war card ────────────
    if (sub === 'card') {
      await interaction.deferReply({ flags: 64 });

      let room = queryOne(`SELECT * FROM war_rooms WHERE guild_id=? AND channel_id=? AND status='active'`, [interaction.guildId, interaction.channelId]);

      if (!room) {
        // Not tracked — try to recover it directly rather than just saying
        // "not a war room". This covers the case where the database was
        // reset (new hosting, etc.) and a duplicate channel got created and
        // was manually deleted afterward, leaving the original channel
        // untracked even though it's clearly still a real war room.
        const guildRow = queryOne('SELECT alliance_id FROM guilds WHERE guild_id=?', [interaction.guildId]);
        if (!guildRow?.alliance_id) {
          return interaction.editReply('❌ This channel isn\'t an active war room, and no alliance is configured to try recovering it.');
        }

        await interaction.editReply('🔍 Not tracked yet — checking if this channel matches an active war...');
        const recovery = await recoverWarRoomChannel(interaction.client, interaction.guild, interaction.guildId, interaction.channel, guildRow.alliance_id);
        if (recovery.error) {
          return interaction.editReply(`❌ ${recovery.error}`);
        }

        room = queryOne(`SELECT * FROM war_rooms WHERE guild_id=? AND channel_id=? AND status='active'`, [interaction.guildId, interaction.channelId]);
        if (!room) {
          return interaction.editReply(`⚠️ Found **${recovery.enemyName}** with an active war, but couldn't attach it to this exact channel — it may have created a separate room instead. Check the category for a duplicate.`);
        }
        // Room was just recovered and its card already sent by the recovery
        // path itself — no need to build a second one below.
        return interaction.editReply(`✅ Recovered tracking for this room (matched **${recovery.enemyName}**, ${recovery.warsFound} active war(s)) — card posted above.`);
      }

      // Watch rooms have no members and use a different card format.
      if (room.room_type === 'watch') {
        const watchCard = await sendWatchRoomCard(interaction.channel, room);
        if (!watchCard) return interaction.editReply('❌ Something went wrong building the watch card. Check the bot logs.');
        return interaction.editReply('✅ Watch card regenerated — check the bottom of the channel (it\'s pinned).');
      }

      const memberCount = query('SELECT COUNT(*) as c FROM war_room_members WHERE war_room_id=?', [room.id]).rows[0]?.c || 0;
      if (memberCount === 0) {
        return interaction.editReply('❌ This war room has no tracked members to build a card from — nothing to regenerate.');
      }

      const newCard = await sendUnifiedWarCard(interaction.channel, room);
      if (!newCard) {
        return interaction.editReply('❌ Something went wrong building the card. Check the bot logs for details.');
      }

      return interaction.editReply(`✅ War card regenerated for **${memberCount} member${memberCount===1?'':'s'}** — check the bottom of the channel (it's pinned).`);
    }

    if (sub === 'sync') {
      await interaction.deferReply({ flags: 64 });

      const catRow = queryOne(`SELECT setting_value FROM alert_settings WHERE guild_id=? AND alert_type='warroom' AND setting_key='category_id'`, [interaction.guildId]);
      if (!catRow) return interaction.editReply('❌ No war room category configured. Run `/warroom setup` first.');

      const guildRow = queryOne('SELECT alliance_id FROM guilds WHERE guild_id=?', [interaction.guildId]);
      if (!guildRow?.alliance_id) return interaction.editReply('❌ No alliance configured.');

      const includeOff = interaction.options.getBoolean('offensive') ?? true;
      await interaction.editReply('⏳ Syncing wars, members, and permissions...');

      const summary = await runWarRoomSync(interaction.client, interaction.guild, interaction.guildId, guildRow.alliance_id, { includeOffensive: includeOff });

      const embed = new EmbedBuilder()
        .setTitle('✅ War Room Sync Complete')
        .setColor((summary.created + summary.adopted + summary.addedToExisting + summary.relinked) > 0 ? 0x2ecc71 : 0x95a5a6)
        .addFields(
          { name: '🆕 New Rooms',        value: `${summary.created}`,  inline: true },
          { name: '🔄 Adopted (recovered)', value: `${summary.adopted}`, inline: true },
          { name: '➕ Added as Member',  value: `${summary.addedToExisting}`, inline: true },
          { name: '🔗 Retroactively Linked', value: `${summary.relinked}`, inline: true },
          { name: '✅ Already Tracked',  value: `${summary.existing}`, inline: true },
          { name: '💤 Skipped (inactive 5d+)', value: `${summary.inactive}`, inline: true },
          { name: '⏭️ Skipped (other)',   value: `${summary.skipped}`,  inline: true },
          { name: '🔧 Rooms w/ Permission Fixes', value: `${summary.permissionsFixed}`, inline: true },
          { name: '📊 Wars Scanned',     value: `${summary.defWarsCount} def + ${summary.offWarsCount} off = **${summary.defWarsCount + summary.offWarsCount}**`, inline: false },
        ).setTimestamp();
      if (summary.errors.length > 0) embed.addFields({ name: '⚠️ Errors', value: summary.errors.slice(0, 5).join('\n').slice(0, 1020) });

      return interaction.editReply({ content: '', embeds: [embed] });
    }

    // ── AUTOSYNC — toggle the scheduled background sync ──────
    if (sub === 'autosync') {
      const enabled = interaction.options.getBoolean('enabled');
      run(`INSERT INTO alert_settings (guild_id,alert_type,setting_key,setting_value) VALUES(?,'warroom','autosync',?) ON CONFLICT(guild_id,alert_type,setting_key) DO UPDATE SET setting_value=excluded.setting_value`,
        [interaction.guildId, enabled ? 'true' : 'false']);
      return interaction.reply({
        content: enabled
          ? '✅ Auto-sync is now **ON** — war rooms, members, and permissions will be synced automatically in the background.'
          : '✅ Auto-sync is now **OFF** — you\'ll need to run `/warroom sync` manually.',
        flags: 64,
      });
    }

    // ── CREATE — set up a room ahead of time for a planned target ─
    if (sub === 'create') {
      await interaction.deferReply({ flags: 64 });

      const targetInput = interaction.options.getString('target');
      const attackersInput = interaction.options.getString('attackers');

      const targetNation = await resolveNation(targetInput);
      if (!targetNation) return interaction.editReply(`❌ Could not find a nation matching "${targetInput}".`);

      const guildRow = queryOne('SELECT alliance_id FROM guilds WHERE guild_id=?', [interaction.guildId]);
      const allianceMembers = guildRow?.alliance_id ? await getAllianceMembers(guildRow.alliance_id) : [];

      const tokens = attackersInput.split(',').map(t => t.trim()).filter(Boolean);
      if (tokens.length === 0) return interaction.editReply('❌ No attackers provided.');

      const resolved = [], unresolved = [];
      for (const token of tokens) {
        const result = await resolveAttackerToken(token, interaction.guild, interaction.guildId, allianceMembers);
        if (result.error) unresolved.push(`**${token}**: ${result.error}`);
        else resolved.push(result);
      }

      if (resolved.length === 0) {
        return interaction.editReply(`❌ Could not resolve any attackers.\n${unresolved.join('\n')}`);
      }

      const result = await createPlannedWarRoom(interaction.client, interaction.guild, interaction.guildId, targetNation, resolved);
      if (result.error) return interaction.editReply(`❌ ${result.error}`);

      const embed = new EmbedBuilder()
        .setTitle(result.merged ? '📋 Added to Existing War Room' : '📋 War Room Planned')
        .setColor(0x3498db)
        .setDescription(`Target: **${targetNation.nation_name}**\nRoom: <#${result.channel_id}>`)
        .addFields({ name: '✅ Added', value: result.added.length ? result.added.join('\n') : 'None', inline: true });
      if (result.skipped.length > 0) embed.addFields({ name: '⏭️ Skipped', value: result.skipped.join('\n'), inline: true });
      if (unresolved.length > 0) embed.addFields({ name: '⚠️ Unresolved', value: unresolved.join('\n').slice(0, 1020), inline: false });

      return interaction.editReply({ embeds: [embed] });
    }

    // ── ADDMEMBER — manually add a protected member to THIS room ─
    if (sub === 'addmember') {
      await interaction.deferReply({ flags: 64 });

      const room = queryOne(`SELECT * FROM war_rooms WHERE guild_id=? AND channel_id=? AND status='active'`, [interaction.guildId, interaction.channelId]);
      if (!room) {
        return interaction.editReply('❌ This channel isn\'t an active war room. Run this inside the war room channel itself.');
      }

      const guildRow = queryOne('SELECT alliance_id FROM guilds WHERE guild_id=?', [interaction.guildId]);
      const allianceMembers = guildRow?.alliance_id ? await getAllianceMembers(guildRow.alliance_id) : [];

      const token = interaction.options.getString('member');
      const resolved = await resolveAttackerToken(token, interaction.guild, interaction.guildId, allianceMembers);
      if (resolved.error) {
        return interaction.editReply(`❌ Could not resolve **${token}**: ${resolved.error}`);
      }

      const alreadyPlanned = queryOne('SELECT id FROM war_room_members WHERE war_room_id=? AND nation_id=? AND war_id IS NULL', [room.id, resolved.nationId]);
      const alreadyAtWar = queryOne('SELECT id FROM war_room_members WHERE war_room_id=? AND nation_id=? AND war_id IS NOT NULL', [room.id, resolved.nationId]);
      if (alreadyPlanned || alreadyAtWar) {
        return interaction.editReply(`⏭️ **${resolved.nationName}** is already tracked in this room.`);
      }

      // war_id left NULL — this is the exact same mechanic that protects
      // /warroom create's planned attackers from being auto-removed by
      // sync's ended-war cleanup, reused here so a manually added member
      // in a regular (non-planned) room gets the same protection without
      // needing an actual declared war.
      clearExclusion(room.id, resolved.nationId); // adding someone back cancels an earlier removal
      run(`INSERT OR IGNORE INTO war_room_members (war_room_id,discord_user_id,nation_id,nation_name,war_id) VALUES(?,?,?,?,NULL)`,
        [room.id, resolved.discordUserId, resolved.nationId, resolved.nationName]);

      if (resolved.discordUserId) {
        await interaction.channel.permissionOverwrites.create(resolved.discordUserId, { ViewChannel:true, SendMessages:true }).catch(()=>{});
      }

      await interaction.channel.send({ content: `📌 ${resolved.discordUserId ? `<@${resolved.discordUserId}>` : `**${resolved.nationName}**`} was manually added to this room — protected from auto-removal until they declare (or are removed manually).` }).catch(()=>{});
      await sendUnifiedWarCard(interaction.channel, room);

      return interaction.editReply(`✅ Added **${resolved.nationName}** to this room.`);
    }

    // ── REMOVEMEMBER — take a member out of THIS room ─────────
    if (sub === 'removemember') {
      await interaction.deferReply({ flags: 64 });

      const room = queryOne(`SELECT * FROM war_rooms WHERE guild_id=? AND channel_id=? AND status='active'`, [interaction.guildId, interaction.channelId]);
      if (!room) {
        return interaction.editReply('❌ This channel isn\'t an active war room. Run this inside the war room channel itself.');
      }
      if (room.room_type === 'watch') {
        return interaction.editReply('❌ Watch rooms have no members. Use `/warroom unwatch` to stop watching this nation.');
      }

      const token = interaction.options.getString('member');
      const found = await findRoomMember(token, room, interaction.guild);
      if (found.error) return interaction.editReply(`❌ ${found.error}`);

      const { nationId, name, discordUserId, rows } = found;
      const remaining = query('SELECT id FROM war_room_members WHERE war_room_id=? AND nation_id!=?', [room.id, nationId]).rows.length;
      const hasActiveWar = rows.some(r => r.war_id);

      // Removing the LAST member of a room whose war is still running would just
      // get the room re-created by auto-sync within minutes — say so instead.
      if (remaining === 0 && hasActiveWar) {
        return interaction.editReply(
          `❌ **${name}** is the last member here and is still in an active war with this enemy, so auto-sync would re-create this room straight away.\n` +
          `Let the war end (the room then closes itself), or turn off auto-sync first with \`/warroom autosync enabled:false\`.`
        );
      }

      run('DELETE FROM war_room_members WHERE war_room_id=? AND nation_id=?', [room.id, nationId]);
      addExclusion(room.id, nationId, interaction.user.id);

      if (discordUserId) {
        const stillHere = queryOne('SELECT id FROM war_room_members WHERE war_room_id=? AND discord_user_id=?', [room.id, discordUserId]);
        if (!stillHere) await interaction.channel.permissionOverwrites.delete(discordUserId).catch(() => {});
      }

      const who = discordUserId ? `<@${discordUserId}>` : `**${name}**`;

      if (remaining === 0) {
        run(`UPDATE war_rooms SET status='closed' WHERE id=?`, [room.id]);
        await interaction.channel.send({ content: `🚪 ${who} was removed by <@${interaction.user.id}>.\n🏁 No members left — this room will be deleted in 10 seconds.` }).catch(() => {});
        const ch = interaction.channel;
        setTimeout(() => ch.delete().catch(() => {}), 10000);
        return interaction.editReply(`✅ Removed **${name}**. Nobody was left in the room, so it is being deleted.`);
      }

      await interaction.channel.send({ content: `🚪 ${who} was removed from this room by <@${interaction.user.id}>.` }).catch(() => {});
      await sendUnifiedWarCard(interaction.channel, room);
      return interaction.editReply(
        `✅ Removed **${name}** from this room. They won't be re-added automatically — use \`/warroom addmember\` if you change your mind.`
      );
    }

    // ── UNWATCH — stop watching a nation and delete its watch room ─
    if (sub === 'unwatch') {
      await interaction.deferReply({ flags: 64 });

      const targetInput = interaction.options.getString('target');
      let room = null;

      if (targetInput) {
        const nation = await resolveNation(targetInput);
        if (!nation) return interaction.editReply(`❌ Could not find a nation matching "${targetInput}".`);
        room = queryOne(`SELECT * FROM war_rooms WHERE guild_id=? AND room_type='watch' AND enemy_nation_id=? AND status='active'`,
          [interaction.guildId, parseInt(nation.id)]);
      } else {
        room = queryOne(`SELECT * FROM war_rooms WHERE guild_id=? AND channel_id=? AND room_type='watch' AND status='active'`,
          [interaction.guildId, interaction.channelId]);
      }

      if (!room) {
        const open = query(`SELECT * FROM war_rooms WHERE guild_id=? AND room_type='watch' AND status='active'`, [interaction.guildId]).rows;
        const list = open.length
          ? '\n\n**Active watch rooms:**\n' + open.slice(0, 15).map(r => `• <#${r.channel_id}> — ${r.enemy_nation_name}`).join('\n')
          : '\n\nThere are no active watch rooms.';
        return interaction.editReply(
          (targetInput ? `❌ Not watching "${targetInput}".` : '❌ This isn\'t a watch room — run this inside one, or give a nation with `target:`.') + list
        );
      }

      run(`UPDATE war_rooms SET status='closed' WHERE id=?`, [room.id]);
      const ch = interaction.guild.channels.cache.get(room.channel_id);
      if (ch) {
        await ch.send({ content: `🔭 Watch on **${room.enemy_nation_name}** was ended by <@${interaction.user.id}> — this channel will be deleted in 10 seconds.` }).catch(() => {});
        setTimeout(() => ch.delete().catch(() => {}), 10000);
      }
      return interaction.editReply(`✅ Stopped watching **${room.enemy_nation_name}**. The watch room is being deleted (you can watch them again anytime with \`/warroom watch\`).`);
    }

    // ── WATCH — surveillance room for any nation's wars ──────
    if (sub === 'watch') {
      await interaction.deferReply({ flags: 64 });

      const targetInput = interaction.options.getString('target');
      const targetNation = await resolveNation(targetInput);
      if (!targetNation) return interaction.editReply(`❌ Could not find a nation matching "${targetInput}".`);

      const result = await createWatchWarRoom(interaction.client, interaction.guild, interaction.guildId, targetNation);
      if (result.error) return interaction.editReply(`❌ ${result.error}`);

      return interaction.editReply(
        `✅ Watch room created: <#${result.channel_id}>\n` +
        `Tracking **${targetNation.nation_name}** — currently in **${result.warsTracked}** active war(s). ` +
        `Every attack in any of their wars will be reported there automatically.`
      );
    }
  },
};

// Resolves one comma-separated "attackers" token to a Discord user + P&W
// nation. Accepts a @mention, a plain Discord username/display name, or a
// P&W nation name (matched against the alliance's own roster). A nation_id
// is required to track the planned attacker (it's what later links their
// real declaration back to this row), so an unlinked Discord mention with
// no nation is reported as an error rather than silently added broken.
async function resolveAttackerToken(token, guild, guildId, allianceMembers) {
  token = token.trim();
  if (!token) return { error: 'empty' };

  const mentionMatch = token.match(/^<@!?(\d+)>$/);
  let discordUserId = mentionMatch ? mentionMatch[1] : null;

  if (!discordUserId) {
    const lower = token.toLowerCase();
    const member = guild.members.cache.find(m =>
      m.user.username.toLowerCase() === lower || (m.nickname && m.nickname.toLowerCase() === lower) || m.displayName.toLowerCase() === lower
    );
    if (member) discordUserId = member.id;
  }

  if (discordUserId) {
    const link = getLinkedNation(guildId, discordUserId);
    if (link) {
      return { discordUserId, nationId: link.nation_id, nationName: link.nation_name || `Nation #${link.nation_id}` };
    }
    return { error: `<@${discordUserId}> is not linked to a nation — use \`/link\` first` };
  }

  const lowerToken = token.toLowerCase();
  let match = allianceMembers.find(m => m.nation_name.toLowerCase() === lowerToken);
  if (!match) match = allianceMembers.find(m => m.nation_name.toLowerCase().includes(lowerToken));
  if (match) {
    const map = buildNationToDiscordMap(guildId);
    const dId = map.get(match.id) || map.get(String(match.id)) || null;
    return { discordUserId: dId, nationId: match.id, nationName: match.nation_name };
  }

  // Not one of our own members — could be an ally from a treaty partner
  // (e.g. sent to counter under a defensive pact). Fall back to resolving
  // ANY nation in the game by name/link/ID.
  const anyNation = await resolveNation(token);
  if (anyNation) {
    const map = buildNationToDiscordMap(guildId);
    const dId = map.get(anyNation.id) || map.get(String(anyNation.id)) || null;
    return { discordUserId: dId, nationId: anyNation.id, nationName: anyNation.nation_name };
  }

  return { error: 'could not match to a Discord member, alliance nation, or any nation in the game' };
}


// Finds which member of THIS room a /warroom removemember token points to.
// Accepts a @mention, a Discord user ID, a nation ID, a nation name (exact,
// then partial), or a Discord username/display name — searched only among
// the room's own members, so there's nothing to look up from the game API.
async function findRoomMember(token, room, guild) {
  token = (token || '').trim();
  if (!token) return { error: 'Give a @mention, nation name, or nation ID.' };

  const members = query('SELECT * FROM war_room_members WHERE war_room_id=?', [room.id]).rows;
  if (members.length === 0) return { error: 'This room has no members to remove.' };

  const mention = token.match(/^<@!?(\d+)>$/);
  let matches = [];

  if (mention) {
    matches = members.filter(m => String(m.discord_user_id) === mention[1]);
  } else if (/^\d+$/.test(token)) {
    matches = members.filter(m => String(m.nation_id) === token || String(m.discord_user_id) === token);
  } else {
    const t = token.toLowerCase();
    matches = members.filter(m => (m.nation_name || '').toLowerCase() === t);
    if (!matches.length) matches = members.filter(m => (m.nation_name || '').toLowerCase().includes(t));
    if (!matches.length) {
      for (const m of members) {
        if (!m.discord_user_id) continue;
        const gm = guild.members.cache.get(m.discord_user_id) || await guild.members.fetch(m.discord_user_id).catch(() => null);
        const names = [gm?.displayName, gm?.user?.username].filter(Boolean).map(x => x.toLowerCase());
        if (names.some(x => x === t || x.includes(t))) matches.push(m);
      }
    }
  }

  const roster = [...new Set(members.map(m => m.nation_name))].join(', ');
  if (!matches.length) return { error: `Nobody matching **${token}** is in this room. Members here: ${roster}` };

  const nationIds = [...new Set(matches.map(m => String(m.nation_id)))];
  if (nationIds.length > 1) {
    return { error: `**${token}** matches more than one member (${[...new Set(matches.map(m => m.nation_name))].join(', ')}). Use their @mention or nation ID.` };
  }

  const nationId = matches[0].nation_id;
  const rows = members.filter(m => String(m.nation_id) === nationIds[0]);
  return {
    nationId,
    name: matches[0].nation_name,
    discordUserId: rows.map(r => r.discord_user_id).find(Boolean) || null,
    rows,
  };
}
