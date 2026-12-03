// ============================================================
// src/jobs/beigeJob.js
// Watches every watched nation and fires:
//   - warnings at your intervals before beige ends (default 60/30/15/5 min)
//   - a "BEIGE ENDED" alert the moment a nation leaves beige
//
// It remembers each nation between checks (beige_watch_state table),
// which is what makes exit detection possible. Exits are never
// guessed from an API outage or from vacation mode.
//
// ONE engine, TWO independent tracking sources:
//   - ALLIANCE list (leadership, /watch)   -> channel post + military ping,
//                                             plus DMs to assigned members /
//                                             members in ALL mode
//   - PERSONAL lists (members, /mybeige)   -> DM to the owner only
// A nation is fetched and timed once however many sources track it.
// Each person gets at most ONE DM per nation per event; if several
// sources match, the DM lists every reason. Per-person "already sent"
// state lives in beige_dm_sent, so a late subscriber or newly assigned
// member never causes anyone else to be re-alerted.
// ============================================================

const { query, run } = require('../utils/database');
const { fetchTrackedNations, enrichBeigeData } = require('../systems/beige/beigeTracker');
const { sendBeigeAlerts, sendBeigeDms, getAlertIntervals } = require('../systems/beige/beigeAlerts');
const sources = require('../systems/beige/beigeSources');
const { beigeExitTime, lastTurnChange } = require('../utils/pwTurns');
const logger = require('../utils/logger');

const TOLERANCE_MIN  = 1;                  // a warning counts as due 1 min early
const EXIT_MAX_AGE   = 6 * 60 * 60 * 1000; // don't announce exits older than 6h
const STALE_MS       = 60 * 60 * 1000;     // forget nations not seen for 1h
const TOUCH_EVERY_MS = 10 * 60 * 1000;

const running   = new Set();   // guilds currently being processed
const scheduled = new Set();   // pending follow-up timers
const lastPoll  = new Map();   // guildId -> ms

let tableReady = false;
function ensureTable() {
  if (tableReady) return;
  run(`CREATE TABLE IF NOT EXISTS beige_watch_state (
    guild_id TEXT NOT NULL,
    nation_id INTEGER NOT NULL,
    nation_name TEXT,
    alliance_name TEXT,
    last_turns INTEGER NOT NULL,
    exit_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (guild_id, nation_id)
  )`);
  tableReady = true;
}

const num = v => Number(v) || 0;

function upsertState(guildId, n, turns, exitAt, now) {
  run(
    `INSERT INTO beige_watch_state (guild_id, nation_id, nation_name, alliance_name, last_turns, exit_at, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, nation_id) DO UPDATE SET
       nation_name = excluded.nation_name, alliance_name = excluded.alliance_name,
       last_turns = excluded.last_turns, exit_at = excluded.exit_at, last_seen = excluded.last_seen`,
    [guildId, parseInt(n.id), n.nation_name || '', n.alliance?.name || '', turns, exitAt, now]
  );
}
const touch = (guildId, id, now) =>
  run('UPDATE beige_watch_state SET last_seen = ? WHERE guild_id = ? AND nation_id = ?', [now, guildId, parseInt(id)]);
const deleteState = (guildId, id) =>
  run('DELETE FROM beige_watch_state WHERE guild_id = ? AND nation_id = ?', [guildId, parseInt(id)]);
const clearSent = (guildId, id) =>
  run('DELETE FROM beige_alerts_sent WHERE guild_id = ? AND nation_id = ?', [guildId, parseInt(id)]);
// Forget everything we sent about a nation (channel + every recipient)
const clearAll = (guildId, id) => { clearSent(guildId, id); sources.clearDmSent(guildId, id); };
const getSent = (guildId, id) => new Set(
  query('SELECT alert_interval FROM beige_alerts_sent WHERE guild_id = ? AND nation_id = ?',
    [guildId, parseInt(id)]).rows.map(r => r.alert_interval));
const markSent = (guildId, id, interval) =>
  run('INSERT OR IGNORE INTO beige_alerts_sent (guild_id, nation_id, alert_interval) VALUES (?, ?, ?)',
    [guildId, parseInt(id), interval]);

async function checkBeigeExits(client) {
  logger.debug('Running beige exit check...');
  try {
    const guilds = query('SELECT guild_id FROM guilds WHERE alliance_id IS NOT NULL', []).rows;
    for (const g of guilds) await processGuildBeige(client, g.guild_id);
  } catch (error) {
    logger.error(`Beige job error: ${error.message}`);
  }
}

async function processGuildBeige(client, guildId) {
  if (running.has(guildId)) return;
  running.add(guildId);
  try {
    ensureTable();

    let tracked;
    try {
      tracked = await fetchTrackedNations(guildId);
    } catch (err) {
      logger.error(`Beige: could not fetch tracked nations for guild ${guildId} (${err.message}) — skipping this check, no alerts lost`);
      return;
    }

    const now       = Date.now();
    const intervals = getAlertIntervals(guildId);
    const rows      = new Map(query('SELECT * FROM beige_watch_state WHERE guild_id = ?', [guildId])
      .rows.map(r => [String(r.nation_id), r]));
    const seen      = new Set();
    const channelOut = [];   // alliance channel alerts
    const dmOut      = [];   // per-recipient DMs
    const exits      = [];   // exit bookkeeping, finalised after delivery
    let inBeige = 0;
    let nextExit = Infinity;

    // Loaded once per cycle (cheap local queries)
    const modes    = sources.getDmModes(guildId);
    const assigned = sources.getAssignedUsersByNation(guildId, new Date(now).toISOString());
    const recipientsFor = (entry, id) => sources.resolveRecipients({
      allianceTracked: entry.allianceTracked,
      assignedUsers:   assigned.get(id),
      dmModes:         modes,
      personal:        entry.personal,
    });

    for (const entry of tracked) {
      const n     = entry.nation;
      const id    = String(n.id);
      const turns = num(n.beige_turns);
      const vac   = num(n.vacation_mode_turns);
      const row   = rows.get(id);
      seen.add(id);

      if (turns > 0 && vac === 0) {
        inBeige++;
        let exitAt;

        if (!row || num(row.last_turns) <= 0) {
          // New beige period. (Per-recipient DM markers are deliberately NOT
          // cleared here: a member who subscribed a moment ago already has
          // their "you're covered up to now" marker, and every path that
          // ends a period clears them.)
          exitAt = beigeExitTime(turns, now);
          clearSent(guildId, id);
          upsertState(guildId, n, turns, exitAt, now);
        } else if (turns !== num(row.last_turns)) {
          if (turns < num(row.last_turns)) {
            const prev = lastPoll.get(guildId);
            // A real tick shows up within minutes of an expected turn change.
            // Only complain if checks were continuous yet the drop is seen >10 min after one.
            const sinceTick = now - lastTurnChange(now);
            if (prev && now - prev < 15 * 60000 && sinceTick > 10 * 60000) {
              logger.warn(`Beige: ${n.nation_name} dropped to ${turns} turn(s) ${Math.round(sinceTick / 60000)} min after the expected turn change — turn timing may be off (set PW_TURN_OFFSET_MINUTES)`);
            }
          } else {
            clearAll(guildId, id); // beige was extended / re-applied
          }
          exitAt = beigeExitTime(turns, now);
          upsertState(guildId, n, turns, exitAt, now);
        } else {
          exitAt = num(row.exit_at);
          if (now - num(row.last_seen) > TOUCH_EVERY_MS) touch(guildId, id, now);
        }

        nextExit = Math.min(nextExit, exitAt);
        const minsLeft = (exitAt - now) / 60000;

        if (minsLeft >= 1) {
          // ── ALLIANCE channel (unchanged behaviour) ──
          if (entry.allianceTracked) {
            const sent = getSent(guildId, id);
            const due  = intervals.filter(i => minsLeft <= i + TOLERANCE_MIN).sort((a, b) => a - b);
            if (due.length && due.some(i => !sent.has(i))) {
              // send only the tightest due warning; mark the looser ones as covered
              channelOut.push({
                kind: 'warning', interval: due[0], nation: enrichBeigeData(n, now), exitAt,
                commit: () => due.forEach(i => markSent(guildId, id, i)),
              });
            }
          }
          // ── DMs: same rule, tracked separately for every recipient ──
          const due = intervals.filter(i => minsLeft <= i + TOLERANCE_MIN).sort((a, b) => a - b);
          if (due.length) {
            for (const [userId, reasons] of recipientsFor(entry, id)) {
              const sentU = sources.getDmSent(guildId, id, userId);
              if (!due.some(i => !sentU.has(i))) continue;
              dmOut.push({
                userId, reasons, kind: 'warning', interval: due[0], nation: enrichBeigeData(n, now), exitAt,
                commit: () => sources.markDmSent(guildId, id, userId, due),
              });
            }
          }
        } else if (minsLeft < -15) {
          logger.warn(`Beige: ${n.nation_name} is still beige ${Math.round(-minsLeft)} min after its calculated exit — turn timing may be off (set PW_TURN_OFFSET_MINUTES)`);
        }

      } else if (row && num(row.last_turns) > 0) {
        // No longer in beige
        if (vac > 0) {
          deleteState(guildId, id); clearAll(guildId, id);       // went on vacation — not an exit
        } else if (now - num(row.exit_at) <= EXIT_MAX_AGE) {
          const endedAt    = Math.min(num(row.exit_at), now);
          const nationObj  = { ...n, allianceName: n.alliance?.name || 'None' };
          const part = { id, channelNeeded: entry.allianceTracked, channelItem: null, dmItems: [] };

          if (entry.allianceTracked && !getSent(guildId, id).has(0)) {
            part.channelItem = {
              kind: 'exit', interval: 0, nation: nationObj, exitAt: endedAt,
              commit: () => markSent(guildId, id, 0),
            };
            channelOut.push(part.channelItem);
          } else if (entry.allianceTracked) {
            part.channelNeeded = false;                           // already announced earlier
          }

          for (const [userId, reasons] of recipientsFor(entry, id)) {
            if (sources.getDmSent(guildId, id, userId).has(0)) continue;
            const item = {
              userId, reasons, kind: 'exit', interval: 0, nation: nationObj, exitAt: endedAt,
              commit: () => sources.markDmSent(guildId, id, userId, [0]),
            };
            part.dmItems.push(item);
            dmOut.push(item);
          }
          exits.push(part);
        } else {
          deleteState(guildId, id); clearAll(guildId, id);       // too old to announce
        }
      }
    }

    // Forget nations that vanished from tracking for over an hour
    for (const [id, row] of rows) {
      if (!seen.has(id) && now - num(row.last_seen) > STALE_MS) {
        deleteState(guildId, id); clearAll(guildId, id);
      }
    }

    logger.debug(`Beige guild ${guildId}: ${tracked.length} tracked, ${inBeige} in beige` +
      (nextExit < Infinity ? `, next exit in ${Math.round((nextExit - now) / 60000)} min` : '') +
      `, ${channelOut.length} channel alert(s), ${dmOut.length} DM(s) to send`);

    // ── Deliver ──
    let channelDelivered = new Set();
    if (channelOut.length) {
      channelDelivered = new Set(await sendBeigeAlerts(client, guildId, channelOut));
      for (const it of channelDelivered) it.commit();
    }
    let dmDelivered = new Set();
    if (dmOut.length) {
      dmDelivered = new Set(await sendBeigeDms(client, guildId, dmOut));
      for (const it of dmDelivered) it.commit();
    }

    // ── Finish exits once every audience has been told ──
    for (const part of exits) {
      const channelDone = !part.channelNeeded || (part.channelItem && channelDelivered.has(part.channelItem));
      const dmsDone = part.dmItems.every(d => dmDelivered.has(d));
      if (channelDone && dmsDone) { deleteState(guildId, part.id); clearAll(guildId, part.id); }
    }

    lastPoll.set(guildId, now);

    // Re-check right after an imminent turn change so exits are announced within ~30s
    if (nextExit < Infinity && nextExit - now <= 6 * 60000 && nextExit - now > -2 * 60000) {
      for (const delay of [20000, 70000]) {
        const at = nextExit + delay;
        const key = `${guildId}:${at}`;
        const wait = at - now;
        if (wait <= 0 || scheduled.has(key)) continue;
        scheduled.add(key);
        setTimeout(() => {
          scheduled.delete(key);
          processGuildBeige(client, guildId).catch(e => logger.error(`Beige follow-up error: ${e.message}`));
        }, wait);
      }
    }
  } catch (error) {
    logger.error(`Beige error for guild ${guildId}: ${error.stack || error.message}`);
  } finally {
    running.delete(guildId);
  }
}

const getLastPoll = guildId => lastPoll.get(guildId) || null;

module.exports = { checkBeigeExits, processGuildBeige, getLastPoll };
