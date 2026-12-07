// ============================================================
// src/systems/military/warRoomCategories.js
// War rooms live in a Discord category, and Discord caps a category at
// 50 channels. When the configured category is full, the bot creates
// "<name> (2)", "<name> (3)", ... itself (copying the base category's
// permissions) and carries on there, so big blitzes never fail half way.
//
//   base category   alert_settings warroom/category_id         (set by /warroom setup)
//   overflow ones   alert_settings warroom/overflow_category_ids (JSON array, managed here)
// ============================================================

const { ChannelType } = require('discord.js');
const { queryOne, run } = require('../../utils/database');
const logger = require('../../utils/logger');

const MAX_PER_CATEGORY = 50;
const MAX_PER_GUILD = 500;

const getSetting = (guildId, key) => queryOne(
  `SELECT setting_value FROM alert_settings WHERE guild_id = ? AND alert_type = 'warroom' AND setting_key = ?`,
  [guildId, key])?.setting_value;

function setSetting(guildId, key, value) {
  run(`INSERT INTO alert_settings (guild_id, alert_type, setting_key, setting_value) VALUES (?, 'warroom', ?, ?)
       ON CONFLICT(guild_id, alert_type, setting_key) DO UPDATE SET setting_value = ?, updated_at = datetime('now')`,
    [guildId, key, value, value]);
}

function overflowIds(guildId) {
  try { return JSON.parse(getSetting(guildId, 'overflow_category_ids') || '[]'); } catch { return []; }
}

// Every war-room category of this server (base first), as ids
function allCategoryIds(guildId) {
  const base = getSetting(guildId, 'category_id');
  return base ? [base, ...overflowIds(guildId)] : [];
}

const childCount = (guild, category) => guild.channels.cache.filter(c => c.parentId === category.id).size;

// Returns { category } with at least one free slot, or { error }
async function resolveWarRoomCategory(guild, guildId) {
  const baseId = getSetting(guildId, 'category_id');
  if (!baseId) return { error: 'No war room category configured. Run `/warroom setup` first.' };
  const base = guild.channels.cache.get(baseId);
  if (!base) return { error: 'Configured war room category no longer exists.' };

  if (guild.channels.cache.size >= MAX_PER_GUILD - 2) {
    return { error: `This server is at Discord's ${MAX_PER_GUILD}-channel limit — archive or delete old channels.` };
  }

  // Use the first category (base, then overflow in order) that still has room
  const known = overflowIds(guildId).map(id => guild.channels.cache.get(id)).filter(Boolean);
  for (const cat of [base, ...known]) {
    if (childCount(guild, cat) < MAX_PER_CATEGORY) return { category: cat };
  }

  // All full: create the next one, with the same permissions as the base category
  const n = known.length + 2;
  const baseName = base.name.replace(/\s*\(\d+\)\s*$/, '');
  try {
    const created = await guild.channels.create({
      name: `${baseName} (${n})`.slice(0, 100),
      type: ChannelType.GuildCategory,
      permissionOverwrites: [...base.permissionOverwrites.cache.values()].map(o => ({ id: o.id, type: o.type, allow: o.allow, deny: o.deny })),
      position: (known.at(-1) || base).position + 1,
    });
    setSetting(guildId, 'overflow_category_ids', JSON.stringify([...known.map(c => c.id), created.id]));
    logger.info(`War room category "${base.name}" is full — created overflow category "${created.name}"`);
    return { category: created, created: true };
  } catch (err) {
    return { error: `War room categories are full and a new one could not be created: ${err.message}` };
  }
}

module.exports = { resolveWarRoomCategory, allCategoryIds, overflowIds, MAX_PER_CATEGORY };
