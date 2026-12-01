// ============================================================
// src/utils/warRoomExclusions.js
// Remembers members who were removed from a war room on purpose
// (/warroom removemember) so the 15-minute auto-sync and the live
// war monitor don't quietly add them back while they're still at
// war with that enemy.
// ============================================================

const { queryOne, run } = require('./database');

let ready = false;
function ensure() {
  if (ready) return;
  run(`CREATE TABLE IF NOT EXISTS war_room_exclusions (
    war_room_id INTEGER NOT NULL,
    nation_id   INTEGER NOT NULL,
    removed_by  TEXT,
    removed_at  TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (war_room_id, nation_id)
  )`);
  ready = true;
}

// Never throws — if anything is off, behave as "not excluded"
function isExcluded(roomId, nationId) {
  try {
    ensure();
    return !!queryOne(
      'SELECT 1 AS x FROM war_room_exclusions WHERE war_room_id = ? AND nation_id = ?',
      [roomId, parseInt(nationId)]
    );
  } catch { return false; }
}

function addExclusion(roomId, nationId, removedBy) {
  ensure();
  run('INSERT OR REPLACE INTO war_room_exclusions (war_room_id, nation_id, removed_by) VALUES (?, ?, ?)',
    [roomId, parseInt(nationId), removedBy || null]);
}

function clearExclusion(roomId, nationId) {
  try {
    ensure();
    run('DELETE FROM war_room_exclusions WHERE war_room_id = ? AND nation_id = ?', [roomId, parseInt(nationId)]);
  } catch { /* nothing to clear */ }
}

module.exports = { isExcluded, addExclusion, clearExclusion };
