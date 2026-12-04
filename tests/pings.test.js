// Run: node tests/pings.test.js   (Node 22+)
// Leadership switch for the @military-role ping: /alerts pings
const assert = require('assert');
const path = require('path');
const { clock, world, freshDb, makeClient, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; clock.set(T0); await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}
const T0 = Date.UTC(2026, 11, 2, 10, 0, 0);
const at = (h, m = 0) => Date.UTC(2026, 11, 2, h, m, 0);
const HOUR = 3600000, sqlTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

const asAdmin = (extra = {}) => ({ guildId: 'g1', user: { id: 'boss' }, member: { permissions: { has: () => true }, roles: { cache: { map: () => [] } } }, ...extra });
const asMember = (extra = {}) => ({ guildId: 'g1', user: { id: 'rando' }, member: { permissions: { has: () => false }, roles: { cache: { map: () => [] } } }, ...extra });

async function setupBeige() {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
  db.run(`INSERT INTO guild_channels (guild_id, channel_type, discord_channel_id) VALUES ('g1','beige','chan1')`);
  db.run(`INSERT INTO guild_roles (guild_id, role_type, discord_role_id) VALUES ('g1','military','MIL')`);
  const sources = req('src/systems/beige/beigeSources.js');
  sources.addAllianceTarget('g1', 'alliance', 50, 'Foes', 'gov');
  world.nations = [nation({ id: 7001, alliance_id: 50, beige_turns: 1 })];
  const client = makeClient();
  const engine = req('src/jobs/beigeJob.js');
  const alerts = req('src/commands/admin/configAlerts.js');
  const setPings = (who, type, enabled) => { const out = []; return alerts.execute(who({ options: {
    getSubcommandGroup: () => null, getSubcommand: () => 'pings', getString: () => type, getBoolean: () => enabled }, reply: async m => out.push(m) })).then(() => out[0]); };
  return { db, sources, client, setPings, tick: () => engine.processGuildBeige(client, 'g1') };
}

(async () => {
  console.log('\n/alerts pings — role mention on/off');

  await test('beige: pings by default; OFF posts the alert WITHOUT the role mention; ON restores it', async () => {
    const c = await setupBeige();
    await c.tick(); clock.set(at(11, 5)); await c.tick();
    assert.ok(c.client.sent.channel[0].content.includes('<@&MIL>'), 'default = ping');

    const r = await c.setPings(asAdmin, 'beige', false); assert.ok(r.content.includes('no longer ping'));
    clock.set(at(11, 46)); await c.tick();
    const off = c.client.sent.channel[1];
    assert.ok(off && !off.content.includes('<@&'), 'alert still posted, but no ping: ' + off?.content);
    assert.ok(off.embeds.length >= 1);

    await c.setPings(asAdmin, 'beige', true);
    clock.set(at(11, 56)); await c.tick();
    assert.ok(c.client.sent.channel[2].content.includes('<@&MIL>'));
  });

  await test('turning pings off does not touch DMs (assigned / ALL / personal still arrive)', async () => {
    const c = await setupBeige();
    c.sources.setDmMode('g1', 'officer', 'all'); c.sources.addSubscription('g1', 'me', 'nation', 7001, 'N');
    await c.setPings(asAdmin, 'beige', false);
    await c.tick(); clock.set(at(11, 5)); await c.tick();
    assert.ok(!c.client.sent.channel[0].content.includes('<@&'));
    assert.deepStrictEqual([...new Set(c.client.sent.dm.map(d => d.userId))].sort(), ['me', 'officer']);
  });

  await test('ordinary members cannot change ping settings', async () => {
    const c = await setupBeige();
    const r = await c.setPings(asMember, 'beige', false);
    assert.ok(r.content.startsWith('❌'));
    await c.tick(); clock.set(at(11, 5)); await c.tick();
    assert.ok(c.client.sent.channel[0].content.includes('<@&MIL>'), 'setting unchanged');
  });

  await test('the two alert types are independent; /alerts view shows the state', async () => {
    const c = await setupBeige();
    await c.setPings(asAdmin, 'buildup', false);
    const { isPingEnabled } = req('src/utils/pingSettings.js');
    assert.strictEqual(isPingEnabled('g1', 'buildup'), false); assert.strictEqual(isPingEnabled('g1', 'beige'), true);
    const out = [];
    await req('src/commands/admin/configAlerts.js').execute(asMember({ options: { getSubcommandGroup: () => null, getSubcommand: () => 'view' }, reply: async m => out.push(m) }));
    const f = out[0].embeds[0].data.fields.find(x => x.name.includes('Role pings')).value;
    assert.ok(f.includes('Beige alerts: **ON**') && f.includes('Enemy build-up alerts: **OFF**'), f);
  });

  await test('build-up alerts: HIGH pings by default; OFF posts without a ping', async () => {
    const BASE = { soldiers: 150000, tanks: 12000, aircraft: 750, ships: 150, missiles: 0, nukes: 0 };
    async function scenario(pingsOn) {
      clock.set(at(12, 0));
      const db = await freshDb();
      db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
      db.run(`INSERT INTO guild_channels (guild_id, channel_type, discord_channel_id) VALUES ('g1','intel','chan1')`);
      db.run(`INSERT INTO guild_roles (guild_id, role_type, discord_role_id) VALUES ('g1','military','MIL')`);
      db.run(`INSERT INTO alliance_watchlist (guild_id, alliance_id, alliance_name, watchlist_type) VALUES ('g1',50,'Foes','enemy')`);
      if (!pingsOn) req('src/utils/pingSettings.js').setPingEnabled('g1', 'buildup', false);
      world.nations = Array.from({ length: 40 }, (_, i) => nation({ id: 100 + i, alliance_id: 50, num_cities: 20, ...BASE }));
      for (const n of world.nations) db.run(`INSERT INTO military_snapshots (nation_id, soldiers, tanks, aircraft, ships, missiles, nukes, score, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        [n.id, BASE.soldiers, BASE.tanks, BASE.aircraft, BASE.ships, 0, 0, 1500, sqlTime(at(12, 0) - 24 * HOUR)]);
      world.nations.forEach((n, i) => { if (i < 20) n.aircraft += 300; });   // 50% of members -> HIGH
      const client = makeClient({ channelId: 'chan1' });
      clock.advance(15 * 60000);
      await req('src/systems/intelligence/militaryMonitor.js').processGuildMilitaryChanges(client, 'g1');
      return client.sent.channel;
    }
    let sent = await scenario(true);
    assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].content, '<@&MIL>');
    sent = await scenario(false);
    assert.strictEqual(sent.length, 1, 'alert still posted'); assert.ok(!sent[0].content, 'no ping when switched off');
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
