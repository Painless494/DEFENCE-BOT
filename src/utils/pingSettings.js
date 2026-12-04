// ============================================================
// src/utils/pingSettings.js
// Per-server switch for the role pings that go with alliance alerts.
// ON by default (so nothing changes until leadership turns it off).
// Alerts are still posted when pings are off — only the @role mention is dropped.
//
//   beige   = alliance beige alerts (military role is pinged)
//   buildup = enemy alliance build-up alerts (HIGH / CRITICAL only)
// ============================================================

const { queryOne, run } = require('./database');

const PING_TYPES = Object.freeze({
  beige:   'Beige alerts',
  buildup: 'Enemy build-up alerts',
});

function isPingEnabled(guildId, type) {
  const row = queryOne(
    `SELECT setting_value FROM alert_settings WHERE guild_id = ? AND alert_type = ? AND setting_key = 'ping_role'`,
    [guildId, type]);
  return row?.setting_value !== 'false';
}

function setPingEnabled(guildId, type, enabled) {
  if (!PING_TYPES[type]) throw new Error(`Unknown ping type: ${type}`);
  const v = enabled ? 'true' : 'false';
  run(
    `INSERT INTO alert_settings (guild_id, alert_type, setting_key, setting_value)
     VALUES (?, ?, 'ping_role', ?)
     ON CONFLICT(guild_id, alert_type, setting_key) DO UPDATE SET setting_value = ?, updated_at = datetime('now')`,
    [guildId, type, v, v]);
}

module.exports = { PING_TYPES, isPingEnabled, setPingEnabled };
