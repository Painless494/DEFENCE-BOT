// ============================================================
// tests/harness.js — lets the beige feature run WITHOUT discord.js, the
// P&W API, winston or sql.js installed.  Needs Node 22+ (uses node:sqlite).
//
//   - sql.js      -> thin shim over node:sqlite, so the REAL database.js
//                    (tables + migration) is what gets tested
//   - discord.js  -> chainable fakes
//   - logger      -> silent
//   - pwApi       -> a fake "game world" you mutate from the test
// ============================================================
const Module = require('module');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

process.removeAllListeners('warning');
const ROOT = path.join(__dirname, '..');

// ── clock ──
const realNow = Date.now;
let fakeNow = Date.UTC(2026, 11, 2, 10, 0, 0);   // 2026-12-02 10:00 UTC (a turn boundary)
Date.now = () => fakeNow;
const clock = { set: ms => { fakeNow = ms; }, advance: ms => { fakeNow += ms; }, now: () => fakeNow, real: realNow };

// ── sql.js shim ──
class FakeSqlDb {
  constructor() { this.d = new DatabaseSync(':memory:'); }
  run(sql, params) { if (params && params.length) this.d.prepare(sql).run(...params); else this.d.exec(sql); }
  exec(sql) {
    const rows = this.d.prepare(sql).all();
    if (!rows.length) return [];
    return [{ columns: Object.keys(rows[0]), values: rows.map(r => Object.values(r)) }];
  }
  prepare(sql) {
    const st = this.d.prepare(sql); let rows = null, i = 0, params = [];
    return {
      bind: p => { params = p || []; },
      step: () => { if (!rows) rows = st.all(...params); return i < rows.length ? (i++, true) : false; },
      getAsObject: () => ({ ...rows[i - 1] }),
      free: () => {},
    };
  }
  export() { return new Uint8Array(0); }
}
const fakeSqlJs = async () => ({ Database: FakeSqlDb });

// ── discord.js fakes ──
class FakeEmbed {
  constructor() { this.data = { fields: [] }; }
  setTitle(v) { this.data.title = v; return this; }
  setColor(v) { this.data.color = v; return this; }
  setDescription(v) { this.data.description = v; return this; }
  addFields(...f) { this.data.fields.push(...f.flat()); return this; }
  setFooter(v) { this.data.footer = v; return this; }
  setTimestamp() { return this; }
  setImage() { return this; }
}
const chain = () => new Proxy(function () {}, {
  get: (t, prop) => {
    if (prop === 'toJSON') return () => ({});
    if (prop === 'then') return undefined;
    return (...args) => { args.forEach(a => { if (typeof a === 'function') a(chain()); }); return chain(); };
  },
});
const fakeDiscord = {
  EmbedBuilder: FakeEmbed, SlashCommandBuilder: function () { return chain(); },
  PermissionFlagsBits: { Administrator: 8n }, Events: {},
};

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const fakeStubs = { 'sql.js': fakeSqlJs, 'discord.js': fakeDiscord, winston: {}, axios: {}, dotenv: { config() {} } };

// ── fake P&W world ──
const world = { nations: [], failNext: false };
const matchAlliance = (n, ids) => ids.map(String).includes(String(n.alliance_id));
async function fakePwQuery(q, vars) {
  if (world.failNext) return undefined;   // stays failing until the test clears it
  const wrap = list => ({ nations: { data: list, paginatorInfo: { hasMorePages: false } } });
  if (q.includes('BeigeAlliances')) return wrap(world.nations.filter(n => matchAlliance(n, vars.ids)));
  if (q.includes('BeigeNations')) return wrap(world.nations.filter(n => vars.ids.map(String).includes(String(n.id))));
  if (q.includes('query T(')) {
    if (world.treatiesDown) return undefined;
    if (q.includes('approved') && world.rejectApproved) throw new Error('Cannot query field "approved" on type "Treaty"');
    return { alliances: { data: [{ treaties: world.treaties || [] }] } };
  }
  if (q.includes('EnemyMilitary')) {
    const all = world.nations.filter(n => matchAlliance(n, vars.ids));
    const start = ((vars.page || 1) - 1) * 500, data = all.slice(start, start + 500);
    return { nations: { data, paginatorInfo: { hasMorePages: start + 500 < all.length } } };
  }
  if (q.includes('WatchedMilitary')) return { nations: { data: world.nations.filter(n => vars.ids.map(String).includes(String(n.id))) } };
  throw new Error('unexpected query in fake pwQuery: ' + q.slice(0, 60));
}
const fakePwApi = {
  pwQuery: fakePwQuery,
  MEMBER_POSITIONS: ['MEMBER', 'OFFICER', 'HEIR', 'LEADER'],
  resolveNation: async input => world.nations.find(n => String(n.id) === String(input) || n.nation_name.toLowerCase() === String(input).toLowerCase()) || null,
  resolveAlliance: async input => world.alliances?.find(a => String(a.id) === String(input) || a.name.toLowerCase() === String(input).toLowerCase()) || null,
  getAllianceMembers: async id => world.nations.filter(n => String(n.alliance_id) === String(id) && ['MEMBER', 'OFFICER', 'HEIR', 'LEADER'].includes(n.alliance_position)),
  getNation: async id => world.nations.find(n => String(n.id) === String(id)) || null,
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (fakeStubs[request]) return fakeStubs[request];
  const resolved = request.startsWith('.') && parent ? path.resolve(path.dirname(parent.filename), request) : request;
  if (typeof resolved === 'string') {
    if (resolved.endsWith(path.join('utils', 'logger'))) return silent;
    if (resolved.endsWith(path.join('utils', 'pwApi'))) return fakePwApi;
  }
  return origLoad.apply(this, arguments);
};

// real database.js on the shim, writing its file to a temp dir
async function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beigetest-'));
  process.env.RAILWAY_VOLUME_MOUNT_PATH = dir;
  for (const k of Object.keys(require.cache)) if (k.startsWith(ROOT) && !k.includes('/tests/')) delete require.cache[k];
  const db = require(path.join(ROOT, 'src/utils/database.js'));
  await db.connectDatabase();
  return db;
}

// ── fake Discord client that records everything sent ──
function makeClient({ channelId = 'chan1', blockedDmUsers = [] } = {}) {
  const sent = { channel: [], dm: [] };
  const channel = { id: channelId, send: async m => { sent.channel.push(m); } };
  return {
    sent,
    channels: { cache: new Map([[channelId, channel]]) },
    users: { fetch: async id => ({ id, send: async m => { if (blockedDmUsers.includes(id)) { const e = new Error('Cannot send messages to this user'); e.code = 50007; throw e; } sent.dm.push({ userId: id, ...m }); } }) },
  };
}

// ── nation factory ──
let nextId = 1000;
function nation(over = {}) {
  const id = over.id || nextId++;
  return {
    id, nation_name: over.nation_name || `Nation${id}`, leader_name: 'L', alliance_id: 50, alliance_position: 'MEMBER',
    alliance: { name: 'Enemy Alliance' }, score: 1500, num_cities: 15, beige_turns: 0, vacation_mode_turns: 0,
    soldiers: 1000, tanks: 100, aircraft: 50, ships: 5, missiles: 0, nukes: 0, offensive_wars_count: 0, defensive_wars_count: 0,
    ...over,
  };
}

module.exports = { clock, world, freshDb, makeClient, nation, ROOT };
