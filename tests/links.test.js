// Run: node tests/links.test.js   (Node 22+)
// Automatic Discord <-> nation linking from the nation page's Discord field.
const assert = require('assert');
const path = require('path');
const { world, freshDb, makeClient, makeGuild, member, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; world.discordSchema = null; world.autoLinkCalls = 0; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}

async function setup(members) {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
  const guild = makeGuild({ members });
  const client = makeClient({ guild });
  const auto = req('src/systems/links/autoLink.js'); auto._resetForTests();
  const links = () => db.query('SELECT nation_id, discord_user_id, nation_name FROM nation_links ORDER BY nation_id').rows.map(r => `${r.nation_id}:${r.discord_user_id}`);
  return { db, client, auto, links, sync: () => auto.syncGuildLinks(client, 'g1') };
}
const N = (id, discord, extra = {}) => nation({ id, alliance_id: 1, discord, num_cities: 10, ...extra });

(async () => {
  console.log('\nAutomatic linking');

  await test('links by username (case-insensitive, @ prefix), by numeric Discord ID, and legacy "name#0"', async () => {
    const A = '111111111111111111', B = '222222222222222222', C = '333333333333333333', D = '444444444444444444';
    const c = await setup([member(A, 'Alice'), member(B, 'bob_x'), member(C, 'carol'), member(D, 'dave')]);
    world.nations = [N(1, '@ALICE'), N(2, 'bob_x'), N(3, undefined, { discord_id: C }), N(4, 'dave#0')];
    const r = await c.sync();
    assert.ok(r.ok && r.linked === 4, JSON.stringify(r));
    assert.deepStrictEqual(c.links(), [`1:${A}`, `2:${B}`, `3:${C}`, `4:${D}`]);
  });

  await test('a player who moves to a NEW Discord account is re-linked automatically', async () => {
    const c = await setup([member('111', 'old_acct'), member('999', 'new_acct')]);
    world.nations = [N(1, 'old_acct')];
    await c.sync(); assert.deepStrictEqual(c.links(), ['1:111']);
    world.nations[0].discord = 'new_acct';                       // player edits their nation page
    const r = await c.sync();
    assert.strictEqual(r.updated, 1); assert.deepStrictEqual(c.links(), ['1:999']);
  });

  await test('the nation page beats a wrong manual link', async () => {
    const c = await setup([member('111', 'real_owner'), member('222', 'someone_else')]);
    c.db.run(`INSERT INTO nation_links (guild_id, discord_user_id, nation_id, nation_name) VALUES ('g1','222',1,'N1')`);
    world.nations = [N(1, 'real_owner')];
    await c.sync(); assert.deepStrictEqual(c.links(), ['1:111']);
  });

  await test('no Discord on the page, or one that matches nobody here: existing (manual) links are left alone and reported', async () => {
    const c = await setup([member('111', 'alice'), member('222', 'bob')]);
    c.db.run(`INSERT INTO nation_links (guild_id, discord_user_id, nation_id, nation_name) VALUES ('g1','111',1,'N1'),('g1','222',2,'N2')`);
    world.nations = [N(1, ''), N(2, 'not_in_this_server'), N(3, '')];
    const r = await c.sync();
    assert.deepStrictEqual(c.links(), ['1:111', '2:222']);
    assert.strictEqual(r.noDiscord.length, 2); assert.strictEqual(r.unmatched.length, 1); assert.strictEqual(r.unmatched[0].id, 2);
  });

  await test('one nation per Discord user: keeps the current link if it is one of theirs, else the biggest nation', async () => {
    let c = await setup([member('111', 'multi')]);
    world.nations = [N(1, 'multi', { num_cities: 8 }), N(2, 'multi', { num_cities: 25 })];
    await c.sync(); assert.deepStrictEqual(c.links(), ['2:111'], 'biggest wins');
    await c.sync(); assert.deepStrictEqual(c.links(), ['2:111'], 'stable on re-sync');
    c = await setup([member('111', 'multi')]);
    c.db.run(`INSERT INTO nation_links (guild_id, discord_user_id, nation_id, nation_name) VALUES ('g1','111',1,'N1')`);
    world.nations = [N(1, 'multi', { num_cities: 8 }), N(2, 'multi', { num_cities: 25 })];
    await c.sync(); assert.deepStrictEqual(c.links(), ['1:111'], 'existing link is not flipped');
  });

  await test('bots and non-matching discriminators are never linked', async () => {
    const c = await setup([{ id: '5', user: { username: 'robot', discriminator: '0', bot: true } }, { id: '6', user: { username: 'zed', discriminator: '1234', bot: false } }]);
    world.nations = [N(1, 'robot'), N(2, 'zed#9999'), N(3, 'zed#1234')];
    await c.sync(); assert.deepStrictEqual(c.links(), ['3:6']);
  });

  console.log('\nAPI field handling');

  await test('falls back to whichever Discord field the API actually has', async () => {
    const c = await setup([member('111', 'alice')]);
    world.discordSchema = ['discord']; world.nations = [N(1, 'alice')];
    const r = await c.sync(); assert.ok(r.ok); assert.deepStrictEqual(c.links(), ['1:111']);
  });

  await test('no Discord field at all: clear message, short back-off (no API hammering), manual links untouched', async () => {
    const c = await setup([member('111', 'alice')]);
    world.discordSchema = []; world.nations = [N(1, 'alice')];
    let r = await c.sync(); assert.strictEqual(r.ok, false); assert.ok(/Discord field/.test(r.reason));
    const calls = world.autoLinkCalls;
    r = await c.sync(); assert.strictEqual(world.autoLinkCalls, calls, 'no further API calls during back-off');
    assert.deepStrictEqual(c.links(), []);
  });

  await test('a temporary API outage after it was working changes nothing and does NOT pause auto-linking', async () => {
    const c = await setup([member('111', 'alice'), member('222', 'bob')]);
    world.nations = [N(1, 'alice')]; await c.sync();
    world.discordSchema = [];                                  // simulate outage / no data
    let r = await c.sync(); assert.strictEqual(r.ok, false); assert.ok(/not responding/.test(r.reason));
    assert.deepStrictEqual(c.links(), ['1:111']);
    world.discordSchema = null; world.nations.push(N(2, 'bob'));
    r = await c.sync(); assert.ok(r.ok); assert.deepStrictEqual(c.links(), ['1:111', '2:222']);
  });

  console.log('\nTriggers & command');

  await test('a member joining triggers one (debounced) sync, even for several joins', async () => {
    const c = await setup([member('111', 'newbie')]);
    world.nations = [N(1, 'newbie')];
    c.auto.scheduleSyncAfterJoin(c.client, 'g1', 10); c.auto.scheduleSyncAfterJoin(c.client, 'g1', 10); c.auto.scheduleSyncAfterJoin(c.client, 'g1', 10);
    await new Promise(r => setTimeout(r, 120));
    assert.strictEqual(world.autoLinkCalls, 1); assert.deepStrictEqual(c.links(), ['1:111']);
    const ev = req('src/events/guildMemberAdd.js'); assert.strictEqual(ev.name, 'guildMemberAdd');
  });

  await test('/link sync: Military+ only; reports newly linked, unmatched and missing-Discord nations', async () => {
    const c = await setup([member('111', 'alice')]);
    world.nations = [N(1, 'alice'), N(2, 'ghost'), N(3, '')];
    const link = req('src/commands/utility/link.js');
    const mk = (perm) => { const out = []; return { out, i: { guildId: 'g1', client: c.client, user: { id: 'u' },
      member: { permissions: { has: () => perm }, roles: { cache: { map: () => [] } } },
      options: { getSubcommand: () => 'sync' }, deferReply: async () => {}, reply: async m => out.push(m), editReply: async m => out.push(m) } }; };
    let x = mk(false); await link.execute(x.i); assert.ok(String(x.out[0].content).startsWith('❌'));
    x = mk(true); await link.execute(x.i);
    const e = x.out.at(-1).embeds[0].data;
    assert.ok(e.description.includes('**1** newly linked'));
    assert.ok(e.fields.some(f => f.name.includes('not in this server') && f.value.includes('ghost')));
    assert.ok(e.fields.some(f => f.name.includes('No Discord on their nation page')));
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
