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
class FakeButton {
  constructor() { this.data = {}; }
  setCustomId(v) { this.data.custom_id = v; return this; } setLabel(v) { this.data.label = v; return this; }
  setEmoji(v) { this.data.emoji = v; return this; } setStyle(v) { this.data.style = v; return this; }
  setDisabled(v = true) { this.data.disabled = v; return this; } setURL(v) { this.data.url = v; return this; }
}
class FakeRow { constructor() { this.components = []; } addComponents(...c) { this.components.push(...c.flat()); return this; } }
class FakeAttachment { constructor(buf, opts) { this.buffer = buf; this.name = opts?.name; } }
const fakeDiscord = {
  AttachmentBuilder: FakeAttachment, ButtonBuilder: FakeButton, ActionRowBuilder: FakeRow,
  ButtonStyle: { Primary: 1, Secondary: 2, Success: 3, Danger: 4, Link: 5 }, ComponentType: { Button: 2 },
  EmbedBuilder: FakeEmbed, SlashCommandBuilder: function () { return chain(); },
  PermissionFlagsBits: { Administrator: 8n, ViewChannel: 1024n, SendMessages: 2048n, ManageChannels: 16n }, ChannelType: { GuildText: 0, GuildCategory: 4 }, Events: { GuildMemberAdd: 'guildMemberAdd', ClientReady: 'clientReady', InteractionCreate: 'interactionCreate' },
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
  if (q.includes('AutoLink')) {
    world.autoLinkCalls = (world.autoLinkCalls || 0) + 1;
    const wanted = (/alliance_position\s+([a-z_ ]+)\}/.exec(q)?.[1] || '').trim().split(/\s+/).filter(Boolean);
    const schema = world.discordSchema || ['discord', 'discord_id'];
    if (wanted.some(f => !schema.includes(f))) return undefined;        // unknown field -> no data
    const all = world.nations.filter(n => matchAlliance(n, vars.id));
    return { nations: { data: all.map(n => ({ id: n.id, nation_name: n.nation_name, num_cities: n.num_cities, alliance_id: n.alliance_id, alliance_position: n.alliance_position,
      ...(wanted.includes('discord') ? { discord: n.discord } : {}), ...(wanted.includes('discord_id') ? { discord_id: n.discord_id } : {}) })), paginatorInfo: { hasMorePages: false } } };
  }
  if (q.includes('AssignmentWars')) {
    world.warQueries = (world.warQueries || 0) + 1;
    if (world.warsDown) return undefined;
    const ids = vars.ids.map(String);
    return { wars: { data: (world.wars || []).filter(w => ids.includes(String(w.attid)) || ids.includes(String(w.defid))), paginatorInfo: { hasMorePages: false } } };
  }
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

// ── fake guild (channels, categories, members) ──
class Coll extends Map {
  filter(fn) { const o = new Coll(); for (const [k, v] of this) if (fn(v, k)) o.set(k, v); return o; }
  find(fn) { for (const v of this.values()) if (fn(v)) return v; }
  map(fn) { return [...this.values()].map(fn); }
  some(fn) { for (const v of this.values()) if (fn(v)) return true; return false; }
}
const member = (id, username, extra = {}) => ({ id, user: { username, discriminator: '0', bot: false }, ...extra });
function makeGuild({ id = 'g1', name = 'Test', members = [] } = {}) {
  let n = 5000; const sent = [];
  const guild = { id, name, sent, memberCount: members.length };
  const mk = (type, opts = {}) => {
    const ch = { id: String(n++), name: opts.name, type, parentId: opts.parent || null, position: opts.position || 0, topic: opts.topic,
      permissionOverwrites: { cache: new Coll((opts.permissionOverwrites || []).map(o => [o.id, o])),
        create: async (uid, perms) => { ch.permissionOverwrites.cache.set(uid, { id: uid, type: 1, allow: perms, deny: {} }); }, edit: async () => {}, delete: async () => {} },
      send: async m => { sent.push({ channel: ch.id, ...m }); return { id: 'm' + (n++), pin: async () => {}, delete: async () => {} }; },
      messages: { fetch: async () => null }, toString() { return `<#${ch.id}>`; }, setParent: async () => {}, delete: async () => {} };
    guild.channels.cache.set(ch.id, ch); return ch;
  };
  guild.channels = { cache: new Coll(), create: async opts => mk(opts.type, opts) };
  guild.roles = { everyone: { id: 'everyone' }, cache: new Coll() };
  guild.members = { cache: new Coll(members.map(m => [m.id, m])), fetch: async () => guild.members.cache };
  guild.mkChannel = (type, opts) => mk(type, opts);
  return guild;
}

// ── fake Discord client that records everything sent ──
function makeClient({ channelId = 'chan1', blockedDmUsers = [], guild = null } = {}) {
  const sent = { channel: [], dm: [] };
  const channel = { id: channelId, send: async m => { sent.channel.push(m); } };
  return {
    sent,
    guilds: { cache: new Map(guild ? [[guild.id, guild]] : []) },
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

module.exports = { clock, world, freshDb, makeClient, makeGuild, member, nation, ROOT };
