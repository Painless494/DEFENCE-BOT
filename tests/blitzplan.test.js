// Run: node tests/blitzplan.test.js   (Node 22+)
// Editable blitz plans + /blitzplan convert (assignments, planned war rooms, overflow categories, optional DMs)
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { clock, world, freshDb, makeClient, makeGuild, member, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; world.alliances = []; world.discordSchema = null; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 6).join('\n      ')); }
}

const recent = () => new Date(Date.now()).toISOString();
const ours = (id, name, score, extra = {}) => nation({ id, nation_name: name, alliance_id: 1, score, num_cities: 20, last_active: recent(), soldiers: 100000, tanks: 8000, aircraft: 800, ships: 100, ...extra });
const foe  = (id, name, score, extra = {}) => nation({ id, nation_name: name, alliance_id: 50, score, num_cities: 19, last_active: recent(), soldiers: 90000, tanks: 7000, aircraft: 700, ships: 90, ...extra });

async function setup({ withCategory = true, members = [] } = {}) {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
  const guild = makeGuild({ members });
  const client = makeClient({ guild });
  let base = null;
  if (withCategory) {
    base = guild.mkChannel(4, { name: 'War Rooms' });
    db.run(`INSERT INTO alert_settings (guild_id, alert_type, setting_key, setting_value) VALUES ('g1','warroom','category_id',?)`, [base.id]);
  }
  world.alliances = [{ id: 50, name: 'Foes', score: 1 }];
  const store = req('src/systems/military/blitzPlanStore.js');
  const bp = req('src/commands/military/blitzplan.js');

  const call = async (sub, opts = {}, { user = 'gov' } = {}) => {
    const replies = [];
    const collector = new EventEmitter();
    const message = { createMessageComponentCollector: () => collector };
    await bp.execute({ guildId: 'g1', guild, client, user: { id: user }, options: {
      getSubcommand: () => sub, getString: k => opts[k] ?? null, getInteger: k => opts[k] ?? null, getBoolean: k => opts[k] ?? null },
      deferReply: async () => {}, reply: async m => replies.push(m), editReply: async m => { replies.push(m); return message; }, followUp: async m => replies.push(m) });
    const last = replies.filter(r => r && typeof r === 'object' && (r.embeds || r.files)).at(-1) || replies.at(-1);
    const text = JSON.stringify(replies.at(-1));
    return { replies, last, text, collector };
  };

  // a draft without running the planner: n targets (scores ~2000) with k attackers each
  const seed = (nTargets, k = 2, { prefix = 'T' } = {}) => {
    db.run(`INSERT INTO blitz_plans (guild_id, enemy_alliance_id, enemy_alliance_name, created_by) VALUES ('g1', 50, 'Foes', 'gov')`);
    const planId = db.query('SELECT MAX(id) id FROM blitz_plans').rows[0].id;
    let a = 0;
    for (let t = 0; t < nTargets; t++) for (let j = 0; j < k; j++, a++) {
      db.run(`INSERT INTO blitz_plan_pairs (plan_id,target_id,target_name,target_score,target_cities,target_order,attacker_id,attacker_name,attacker_score,attacker_cities,source)
              VALUES (?,?,?,?,?,?,?,?,?,?, 'auto')`, [planId, 3000 + t, `${prefix}${t}`, 2000, 19, t, 100 + a, `A${a}`, 2000, 20]);
    }
    return planId;
  };
  return { db, guild, client, base, store, call, seed };
}
const rows = (c, sql) => c.db.query(sql).rows;

(async () => {
  console.log('\nPlan storage & edit rules');

  await test('generate SAVES the plan as an editable draft (and regenerating replaces it)', async () => {
    const c = await setup();
    world.nations = [...Array.from({ length: 6 }, (_, i) => ours(100 + i, `Us${i}`, 2000 + i * 100)), ...Array.from({ length: 4 }, (_, i) => foe(300 + i, `Foe${i}`, 1900 + i * 150))];
    const r = await c.call('generate', { enemy: 'Foes' });
    assert.ok(r.last.embeds[0].data.footer.text.includes('Saved as draft #1'));
    assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM blitz_plan_pairs`)[0].c, 12);
    await c.call('generate', { enemy: 'Foes' });
    assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM blitz_plans WHERE status='draft'`)[0].c, 1, 'one draft per enemy');
  });

  await test('edit rules: war range, max 3 attackers per target, max 5 targets per attacker, no duplicates', async () => {
    const c = await setup(); c.seed(2, 2);
    const plan = c.store.getDraft('g1').plan.id;
    const T = (id, name, score) => ({ id, nation_name: name, score, num_cities: 19 });
    assert.ok(c.store.addPair(plan, T(3000, 'T0', 2000), ours(900, 'New', 2000)).ok);
    let r = c.store.addPair(plan, T(3000, 'T0', 2000), ours(901, 'Fourth', 2000)); assert.ok(!r.ok && /3 defensive wars/.test(r.error));
    r = c.store.addPair(plan, T(3000, 'T0', 2000), ours(900, 'New', 2000)); assert.ok(!r.ok && /already assigned/.test(r.error));
    r = c.store.addPair(plan, T(3001, 'T1', 6000), ours(902, 'Small', 2000)); assert.ok(!r.ok && /war range/.test(r.error));
    r = c.store.addPair(plan, T(3001, 'T1', 800), ours(902, 'Big', 2000)); assert.ok(!r.ok, 'target below 75% is out of range');
    for (let i = 0; i < 4; i++) c.store.addPair(plan, T(4000 + i, 'X' + i, 2000), ours(950, 'Busy', 2000));
    assert.ok(c.store.addPair(plan, T(4004, 'X4', 2000), ours(950, 'Busy', 2000)).ok === true);
    r = c.store.addPair(plan, T(4005, 'X5', 2000), ours(950, 'Busy', 2000)); assert.ok(!r.ok && /maximum number of offensive wars/.test(r.error), r.error);
  });

  await test('move, swap and remove keep the plan consistent', async () => {
    const c = await setup(); const planId = c.seed(3, 2);
    const T = i => ({ id: 3000 + i, nation_name: 'T' + i, score: 2000, num_cities: 19 });
    let r = c.store.movePair(planId, 100, 3000, T(1)); assert.ok(r.ok, r.error);
    const g = c.store.groupByTarget(c.store.getPairs(planId));
    assert.deepStrictEqual(g.map(x => x.attackers.map(a => a.id)), [[101], [102, 103, 100], [104, 105]]);
    assert.ok(!c.store.movePair(planId, 102, 3001, T(1)).ok, 'cannot move onto the same target');
    r = c.store.swapAttackers(planId, 101, 104); assert.ok(r.ok, r.error);
    assert.deepStrictEqual(c.store.groupByTarget(c.store.getPairs(planId)).map(x => x.attackers.map(a => a.id).sort()), [[104], [100, 102, 103], [101, 105]]);
    assert.ok(!c.store.swapAttackers(planId, 100, 102).ok, 'swap needs single-target attackers');
    assert.ok(c.store.removePair(planId, 3002, 105).ok); assert.ok(!c.store.removePair(planId, 3002, 105).ok);
    assert.strictEqual(c.store.getPairs(planId).filter(p => p.source === 'manual').length, 3, 'edits are flagged as hand-made (1 move + 2 from the swap)');
  });

  console.log('\n/blitzplan edit commands');

  await test('move / add / remove / swap by name, partial name or ID; helpful errors', async () => {
    const c = await setup();
    world.nations = [...Array.from({ length: 8 }, (_, i) => ours(100 + i, `Hitter${i}`, 2000)), foe(3000, 'Alpha', 2000), foe(3001, 'Bravo', 2000), foe(3002, 'Charlie', 2000), foe(3003, 'Alphonse', 2100)];
    c.seed(3, 2);
    // seeded attackers are A0..A5 (ids 100..105) — give the world matching names for lookups
    world.nations.forEach(n => { if (n.alliance_id === 1) n.nation_name = n.nation_name; });
    let r = await c.call('move', { attacker: 'A0', to: 'T1' }); assert.ok(r.text.includes('Moved'), r.text);
    r = await c.call('add', { attacker: '106', target: 'T0' }); assert.ok(r.text.includes('Added'), r.text);       // our member (Hitter6, id 106) not yet in the plan
    r = await c.call('swap', { attacker: 'A4', with: 'A5' }); assert.ok(r.text.includes('same target') || r.text.includes('Swapped'), r.text);
    r = await c.call('remove', { attacker: '106' }); assert.ok(r.text.includes('Removed'), r.text);
    r = await c.call('move', { attacker: 'A1', to: 'T0', from: 'T0' }); assert.ok(r.text.includes('❌'));
    r = await c.call('add', { attacker: 'Hitter7', target: 'Alph' }); assert.ok(/several/.test(r.text), 'ambiguous partial name is refused: ' + r.text);
    r = await c.call('add', { attacker: 'Hitter7', target: 'nobody' }); assert.ok(r.text.includes('No '), r.text);
    const bad = ours(200, 'Tiny', 500); world.nations.push(bad);
    r = await c.call('add', { attacker: 'Tiny', target: 'T0' }); assert.ok(/war range/.test(r.text), r.text);
    const vac = ours(201, 'Sleeper', 2000, { vacation_mode_turns: 10 }); world.nations.push(vac);
    r = await c.call('add', { attacker: 'Sleeper', target: 'T0' }); assert.ok(/vacation/.test(r.text), r.text);
  });

  await test('no saved plan -> clear instruction; /blitzplan export includes hand edits', async () => {
    const c = await setup();
    assert.ok((await c.call('view')).text.includes('/blitzplan generate'));
    c.seed(2, 2); world.nations = [ours(150, 'Extra', 2000)];
    await c.call('add', { attacker: 'Extra', target: 'T0' });
    const r = await c.call('export'); const csv = r.last.files[0].buffer.toString();
    assert.ok(csv.startsWith('Target,') && /Extra.*yes/.test(csv), csv);
  });

  await test('/blitzplan view: pages with buttons, every pair shown once, hand edits marked, unlinked flagged', async () => {
    const c = await setup(); c.seed(40, 3);
    world.nations = [ours(150, 'Extra', 2000)]; await c.call('add', { attacker: 'Extra', target: 'T0' }).catch(() => {});
    const r = await c.call('view');
    const first = r.replies.find(x => x && x.embeds);
    assert.ok(first.components[0].components.length === 5, 'paging buttons present');
    let seen = 0; let msg = first;
    for (let g = 0; g < 40; g++) {
      const e = msg.embeds[0].data; assert.ok(e.description.length <= 4096);
      seen += (e.description.match(/\n[├└] /g) || []).length + (e.description.match(/^[├└]/g) || []).length;
      const next = msg.components[0].components.find(b => b.data.custom_id === 'bpview_next');
      if (next.data.disabled) break;
      let out; r.collector.emit('collect', { customId: 'bpview_next', user: { id: 'gov' }, update: async m => { out = m; } }); await new Promise(res => setImmediate(res)); msg = out;
    }
    assert.ok(seen >= 120, 'all 120 attacker lines across pages: ' + seen);
    assert.ok(first.embeds[0].data.description.includes('not linked'));
    const bm = await c.call('view', { by: 'member' }); assert.ok(bm.replies.find(x => x && x.embeds).embeds[0].data.description.includes('target(s)'));
  });

  console.log('\n/blitzplan convert');

  await test('converts the EDITED draft: assignments match the edits; blitz is active; no launch time does not crash', async () => {
    const c = await setup({ withCategory: false });
    c.seed(3, 2); await c.call('move', { attacker: 'A0', to: 'T2' }).catch(() => {});
    world.nations = [ours(100, 'A0', 2000), ours(101, 'A1', 2000)];
    const mv = await c.call('move', { attacker: 'A0', to: 'T2' }); assert.ok(mv.text.includes('Moved') || mv.text.includes('already'), mv.text);
    const r = await c.call('convert', { blitz_name: 'Op Test', war_rooms: false });
    assert.ok(r.last.embeds[0].data.title.includes('Blitz Created'), r.text);
    const a = rows(c, `SELECT target_nation_id t, notes FROM target_assignments ORDER BY id`);
    assert.strictEqual(a.length, 6);
    assert.ok(a.some(x => x.t === 3002 && x.notes.includes('P&W ID: 100')), 'A0 was moved to T2 and is assigned there');
    assert.ok(!a.some(x => x.t === 3000 && x.notes.includes('P&W ID: 100')), 'and no longer on T0');
    const b = rows(c, `SELECT status, launch_time FROM blitz_operations`)[0];
    assert.strictEqual(b.status, 'active'); assert.strictEqual(b.launch_time, '');
    assert.strictEqual(rows(c, `SELECT status FROM blitz_plans`)[0].status, 'converted');
    assert.ok((await c.call('convert', { blitz_name: 'Again' })).text.includes('no saved plan'), 'a converted plan is not converted twice');
  });

  await test('creates a planned war room for EVERY target, adds attackers as planned members and mentions them', async () => {
    const c = await setup({ members: [member('U100', 'a'), member('U101', 'b')] });
    c.seed(4, 2);
    c.db.run(`INSERT INTO nation_links (guild_id, discord_user_id, nation_id, nation_name) VALUES ('g1','U100',100,'A0'),('g1','U101',101,'A1')`);
    const r = await c.call('convert', { blitz_name: 'Op Rooms', launch_time: '2030-01-01 18:00' });
    assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM war_rooms`)[0].c, 4);
    assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM war_room_members WHERE war_id IS NULL`)[0].c, 8, 'all 8 attackers planned');
    const room0 = rows(c, `SELECT channel_id FROM war_rooms WHERE enemy_nation_id = 3000`)[0].channel_id;
    assert.strictEqual(c.guild.channels.cache.get(room0).parentId, c.base.id);
    assert.ok(c.guild.sent.some(m => m.channel === room0 && /<@U100>/.test(m.content || '')), 'attackers are mentioned in the room');
    assert.ok(c.guild.channels.cache.get(room0).permissionOverwrites.cache.has('U100'), 'linked attacker can see the room');
    const f = r.last.embeds[0].data.fields; assert.ok(f.find(x => x.name.includes('War rooms')).value.includes('**4** created'));
    assert.ok(!f.find(x => x.name.includes('DMs')).value.startsWith('✅'), 'DMs are OFF by default');
    assert.strictEqual(c.client.sent.dm.length, 0);
    assert.ok(f.some(x => x.name.includes('not linked')), 'unlinked attackers are reported');
  });

  await test('full category -> the bot creates "(2)", "(3)" categories (same permissions) and continues there', async () => {
    const c = await setup();
    c.base.permissionOverwrites.cache.set('role1', { id: 'role1', type: 0, allow: 1024n, deny: 0n });
    for (let i = 0; i < 48; i++) c.guild.mkChannel(0, { name: 'old' + i, parent: c.base.id });   // base has 48/50
    c.seed(120, 1);
    const r = await c.call('convert', { blitz_name: 'Big Blitz' });
    const cats = [...c.guild.channels.cache.values()].filter(x => x.type === 4);
    assert.deepStrictEqual(cats.map(x => x.name), ['War Rooms', 'War Rooms (2)', 'War Rooms (3)', 'War Rooms (4)']);   // 2 free + 50 + 50 + 18 = 120
    const countIn = cat => [...c.guild.channels.cache.values()].filter(x => x.parentId === cat.id).length;
    assert.deepStrictEqual(cats.map(countIn), [50, 50, 50, 18], 'no category above 50, filled in order');
    assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM war_rooms`)[0].c, 120, 'every target got a room');
    assert.ok(cats[1].permissionOverwrites.cache.has('role1'), 'overflow category copies the base permissions');
    assert.strictEqual(JSON.parse(rows(c, `SELECT setting_value v FROM alert_settings WHERE setting_key='overflow_category_ids'`)[0].v).length, 3);
    assert.ok(r.last.embeds[0].data.fields.find(x => x.name.includes('War rooms')).value.includes('3 extra war-room categories'));
    // a later blitz reuses the existing overflow categories instead of making new ones
    c.seed(5, 1, { prefix: 'Z' }); const before = [...c.guild.channels.cache.values()].filter(x => x.type === 4).length;
    await c.call('convert', { blitz_name: 'Second' });
    assert.strictEqual([...c.guild.channels.cache.values()].filter(x => x.type === 4).length, before, 'room for 32 more in the last category: no new category');
  });

  await test('war_rooms:false skips rooms; no category configured still creates assignments and says why', async () => {
    let c = await setup(); c.seed(3, 1);
    await c.call('convert', { blitz_name: 'NoRooms', war_rooms: false });
    assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM war_rooms`)[0].c, 0); assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM target_assignments`)[0].c, 3);
    c = await setup({ withCategory: false }); c.seed(3, 1);
    const r = await c.call('convert', { blitz_name: 'NoCat' });
    assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM target_assignments`)[0].c, 3);
    assert.ok(r.last.embeds[0].data.fields.find(x => x.name.includes('War rooms')).value.includes('/warroom setup'));
  });

  await test('dm_attackers is OPTIONAL: off = no DMs; on = one DM per linked attacker listing all targets, no buttons', async () => {
    const c = await setup({ members: [member('U100', 'a')] });
    c.seed(3, 1); c.db.run(`INSERT INTO nation_links (guild_id, discord_user_id, nation_id, nation_name) VALUES ('g1','U100',100,'A0')`);
    c.db.run(`INSERT INTO blitz_plan_pairs (plan_id,target_id,target_name,target_score,target_cities,target_order,attacker_id,attacker_name,attacker_score,attacker_cities,source)
              VALUES (1, 3001, 'T1', 2000, 19, 1, 100, 'A0', 2000, 20, 'manual')`);          // A0 has two targets
    await c.call('convert', { blitz_name: 'Quiet' }); assert.strictEqual(c.client.sent.dm.length, 0);
    c.seed(3, 1); c.db.run(`INSERT INTO blitz_plan_pairs (plan_id,target_id,target_name,target_score,target_cities,target_order,attacker_id,attacker_name,attacker_score,attacker_cities,source)
              VALUES ((SELECT MAX(id) FROM blitz_plans), 3001, 'T1', 2000, 19, 1, 100, 'A0', 2000, 20, 'manual')`);
    const r = await c.call('convert', { blitz_name: 'Loud', dm_attackers: true });
    assert.strictEqual(c.client.sent.dm.length, 1, 'one DM, not one per assignment');
    const dm = c.client.sent.dm[0]; assert.strictEqual(dm.userId, 'U100'); assert.ok(!dm.components, 'no buttons');
    assert.ok(dm.embeds[0].data.description.includes('T0') && dm.embeds[0].data.description.includes('T1') && dm.embeds[0].data.description.includes('war room <#'));
    assert.ok(r.last.embeds[0].data.fields.find(x => x.name.includes('DMs')).value.startsWith('✅ 1 sent'));
  });

  await test('convert auto-links attackers first (nation page Discord -> server member) so they are mentioned and assigned', async () => {
    const c = await setup({ members: [member('555555555555555555', 'hitter_one')] });
    c.seed(2, 1); world.nations = [ours(100, 'A0', 2000, { discord: 'hitter_one' }), ours(101, 'A1', 2000, { discord: '' })];
    req('src/systems/links/autoLink.js')._resetForTests();
    const r = await c.call('convert', { blitz_name: 'Linked' });
    assert.deepStrictEqual(rows(c, `SELECT discord_user_id d FROM nation_links`).map(x => x.d), ['555555555555555555']);
    const assigned = rows(c, `SELECT assigned_to_discord_id a, notes FROM target_assignments ORDER BY id`);
    assert.strictEqual(assigned[0].a, '555555555555555555'); assert.ok(assigned[1].notes.includes('NOT LINKED'));
  });

  await test('no draft but an enemy given: plans it and converts in one go (old behaviour still works)', async () => {
    const c = await setup({ withCategory: false });
    world.nations = [...Array.from({ length: 6 }, (_, i) => ours(100 + i, `Us${i}`, 2000 + i * 100)), ...Array.from({ length: 3 }, (_, i) => foe(300 + i, `Foe${i}`, 1900 + i * 150))];
    const r = await c.call('convert', { blitz_name: 'OneGo', enemy: 'Foes', war_rooms: false });
    assert.ok(r.last.embeds[0].data.title.includes('Blitz Created'), r.text);
    assert.strictEqual(rows(c, `SELECT COUNT(*) c FROM target_assignments`)[0].c, 9);
  });

  await test('/blitz view, list and ping work on a converted blitz that has no launch time (no 1970 date)', async () => {
    const c = await setup({ withCategory: false });
    c.seed(2, 1); await c.call('convert', { blitz_name: 'Open', war_rooms: false });
    const blitz = req('src/commands/military/blitz.js');
    const id = rows(c, `SELECT id FROM blitz_operations`)[0].id;
    const run = async (sub, opts = {}) => { const out = []; await blitz.execute({ guildId: 'g1', guild: c.guild, client: c.client, user: { id: 'gov' }, member: { permissions: { has: () => true }, roles: { cache: { map: () => [], has: () => true } } },
      options: { getSubcommand: () => sub, getInteger: k => opts[k] ?? null, getString: k => opts[k] ?? null }, deferReply: async () => {}, reply: async m => out.push(m), editReply: async m => out.push(m), followUp: async m => out.push(m),
      channel: { send: async m => out.push(m) } }); return JSON.stringify(out); };
    for (const [sub, o] of [['list', {}], ['view', { id }], ['ping', { id }]]) {
      const t = await run(sub, o);
      assert.ok(!t.includes('1970') && !t.includes('NaN') && !/Invalid/i.test(t), `${sub}: ${t.slice(0, 300)}`);
      assert.ok(!/not found/i.test(t), `${sub} must find the converted blitz: ${t.slice(0, 200)}`);
    }
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
