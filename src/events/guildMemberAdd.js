// ============================================================
// src/events/guildMemberAdd.js
// A new member joined: try to link them to their nation right away
// (the nation page's Discord field is matched to their username).
// ============================================================

const { Events } = require('discord.js');
const { scheduleSyncAfterJoin } = require('../systems/links/autoLink');

module.exports = {
  name: Events.GuildMemberAdd,
  async execute(member, client) {
    if (member.user?.bot) return;
    scheduleSyncAfterJoin(client || member.client, member.guild.id);
  },
};
