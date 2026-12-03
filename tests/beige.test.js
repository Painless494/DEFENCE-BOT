// Run:  node tests/beige.test.js      (Node 22+; no npm install needed)
const assert = require('assert');
const { clock, world, freshDb, makeClient, nation, ROOT } = require('./harness');
const path = require('path');
const req = p => require(path.join(ROOT, p));

const G = 'g1';
const T0 = Date.UTC(2026, 11, 2, 10, 0, 0);              // 10:00 — a turn boundary
const at = (h, m = 0, s = 0) => Date.UTC(2026, 11, 2, h, m, s);
const results = [];
async function test(name, fn) {
  try { clock.set(T0); world.nations = []; world.alliances = []; world.failNext = false; await fn(); results.push([true, name]); console.log('  ✓', name); }
  catch (e) { results.push([false, name]); console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 4).join('\n      ')); }
}

async function setup({ legacy } = {}) {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES (?, 1)`, [G]);
  db.run(`INSERT INTO guild_channels (guild_id, channel_type, discord_channel_id) VALUES (?, 'beige', 'chan1')`, [G]);
  const ctx = {
    db,
    sources: req('src/systems/beige/beigeSources.js'),
    engine: req('src/jobs/beigeJob.js'),
    tracker: req('src/systems/beige/beigeTracker.js'),
    client: makeClient(),
  };
  ctx.tick = () => ctx.engine.processGuildBeige(ctx.client, G);
  ctx.dms = u => ctx.client.sent.dm.filter(d => d.userId === u);
  ctx.assign = (user, nationId, status = 'assigned', extra = {}) => db.run(
    `INSERT INTO target_assignments (guild_id, target_nation_id, target_nation_name, assigned_to_discord_id, assigned_by_discord_id, status, expires_at, notes)
     VALUES (?, ?, 'x', ?, 'boss', ?, ?, ?)`,
    [G, nationId, user, status, extra.expires || new Date(at(23)).toISOString(), extra.notes || null]);
  return ctx;
}
const title = d => d.embeds[0].data.title;
const reasons = d => d.embeds[0].data.fields.find(f => f.name.includes('Why'))?.value || '';

(async () => {
  console.log('\nMigration');
  await test('legacy watchlists + old DM toggles are imported once, then never again', async () => {
    const c = await setup();
    const { db } = c;
    db.run(`INSERT INTO alliance_watchlist (guild_id, alliance_id, alliance_name, watchlist_type) VALUES (?,50,'Enemy','enemy'),(?,51,'Neutral','neutral'),(?,52,'Friend','friendly')`, [G, G, G]);
    db.run(`INSERT INTO nation_watchlist (guild_id, nation_id, nation_name) VALUES (?,7001,'Watched')`, [G]);
    db.run(`INSERT INTO user_alert_preferences (guild_id, discord_user_id, alert_type, dm_enabled) VALUES (?, 'old_on','beige',1),(?, 'old_off','beige',0)`, [G, G]);
    db.run(`DELETE FROM beige_migrations`); db.run(`DELETE FROM beige_targets`);
    db.addBeigeSourceTables();
    const t = db.query('SELECT target_type, target_id FROM beige_targets ORDER BY target_id').rows.map(r => `${r.target_type}:${r.target_id}`);
    assert.deepStrictEqual(t, ['alliance:50', 'alliance:51', 'nation:7001'], 'friendly must not be imported');
    assert.strictEqual(c.sources.getDmMode(G, 'old_on'), 'all', 'old ON keeps full firehose');
    assert.strictEqual(c.sources.getDmMode(G, 'old_off'), 'off');
    assert.strictEqual(c.sources.getDmMode(G, 'brand_new'), 'assigned', 'default for new members');
    // later watchlist edits must not leak in on restart
    db.run(`INSERT INTO alliance_watchlist (guild_id, alliance_id, alliance_name, watchlist_type) VALUES (?,60,'LaterEnemy','enemy')`, [G]);
    db.addBeigeSourceTables();
    assert.strictEqual(db.query('SELECT COUNT(*) c FROM beige_targets').rows[0].c, 3);
  });

  console.log('\nRouting (pure)');
  await test('modes, assignment and personal sources resolve independently with merged reasons', async () => {
    const { resolveRecipients } = require(path.join(ROOT, 'src/systems/beige/beigeSources.js'));
    const modes = new Map([['all1', 'all'], ['off1', 'off'], ['both', 'all']]);
    const personal = new Map([['p1', [{ target_type: 'nation', target_name: 'N' }]], ['off1', [{ target_type: 'nation', target_name: 'N' }]],
      ['both', [{ target_type: 'alliance', target_name: 'Enemy' }]]]);
    const r = resolveRecipients({ allianceTracked: true, assignedUsers: new Set(['a1', 'off1', 'both']), dmModes: modes, personal });
    assert.deepStrictEqual([...r.keys()].sort(), ['a1', 'all1', 'both', 'off1', 'p1']);
    assert.strictEqual(r.get('off1').length, 1, 'OFF blocks alliance reasons only; personal still notifies');
    assert.ok(r.get('off1')[0].label.includes('personal'));
    assert.strictEqual(r.get('both').length, 3, 'assigned + ALL + personal alliance -> one entry, three reasons');
    const none = resolveRecipients({ allianceTracked: false, assignedUsers: new Set(['a1']), dmModes: modes, personal: new Map() });
    assert.strictEqual(none.size, 0, 'non-alliance-tracked nations never use assignment/ALL');
  });

  console.log('\nEngine — shared monitoring, two sources');
  await test('full lifecycle: one channel post, one DM per person per event, reasons shown, exit handled, no repeats', async () => {
    const c = await setup();
    const A = nation({ id: 2001, alliance_id: 50, beige_turns: 1 });
    world.nations = [A];
    c.sources.addAllianceTarget(G, 'alliance', 50, 'Enemy Alliance', 'gov');
    c.assign('U1', 2001);                                  // assigned, default mode
    c.assign('U3', 2001); c.sources.setDmMode(G, 'U3', 'off');
    c.assign('U5', 2001); c.sources.addSubscription(G, 'U5', 'alliance', 50, 'Enemy Alliance');   // assigned + personal alliance
    c.sources.setDmMode(G, 'U2', 'all');                   // ALL, no assignment
    c.sources.setDmMode(G, 'U6', 'all'); c.sources.addSubscription(G, 'U6', 'nation', 2001, 'Nation2001');
    c.sources.addSubscription(G, 'U4', 'nation', 2001, 'Nation2001');
    c.sources.setDmMode(G, 'U7', 'off'); c.sources.addSubscription(G, 'U7', 'nation', 2001, 'Nation2001'); // OFF + personal

    await c.tick();                                        // 10:00, 120 min left
    assert.strictEqual(c.client.sent.channel.length, 0); assert.strictEqual(c.client.sent.dm.length, 0);

    clock.set(at(11, 5)); await c.tick();                  // 55 min left -> 60-min warning
    assert.strictEqual(c.client.sent.channel.length, 1, 'exactly one channel post');
    const got = [...new Set(c.client.sent.dm.map(d => d.userId))].sort();
    assert.deepStrictEqual(got, ['U1', 'U2', 'U4', 'U5', 'U6', 'U7'], 'U3 (OFF, no personal) gets nothing');
    assert.strictEqual(c.client.sent.dm.length, 6, 'one DM per person');
    assert.ok(reasons(c.dms('U1')[0]).includes('Assigned'));
    assert.ok(reasons(c.dms('U2')[0]).includes('ALL'));
    assert.ok(reasons(c.dms('U7')[0]).includes('personal'), 'personal works while alliance DMs are OFF');
    const u5 = reasons(c.dms('U5')[0]); assert.ok(u5.includes('Assigned') && u5.includes('personal'), 'overlap merged into one DM with both reasons');
    const u6 = reasons(c.dms('U6')[0]); assert.ok(u6.includes('ALL') && u6.includes('personal'));

    await c.tick(); await c.tick();                        // re-runs: nothing new
    assert.strictEqual(c.client.sent.channel.length, 1); assert.strictEqual(c.client.sent.dm.length, 6);

    clock.set(at(11, 46)); await c.tick();                 // 14 min -> 15-min warning
    assert.strictEqual(c.client.sent.channel.length, 2); assert.strictEqual(c.client.sent.dm.length, 12);
    await c.tick(); assert.strictEqual(c.client.sent.dm.length, 12, 'no duplicate for same interval');

    clock.set(at(12, 0, 30)); A.beige_turns = 0; await c.tick();   // exit
    const exitDms = c.client.sent.dm.filter(d => title(d).includes('BEIGE ENDED'));
    assert.strictEqual(exitDms.length, 6, 'each person gets one exit alert'); assert.strictEqual(c.client.sent.channel.length, 3);
    await c.tick(); await c.tick();
    assert.strictEqual(c.client.sent.channel.length, 3); assert.strictEqual(c.client.sent.dm.length, 18, 'exit announced once');
    assert.strictEqual(c.db.query('SELECT COUNT(*) c FROM beige_watch_state').rows[0].c, 0, 'state cleaned');
    assert.strictEqual(c.db.query('SELECT COUNT(*) c FROM beige_dm_sent').rows[0].c, 0, 'dedupe log cleaned');
  });

  await test('personal-only nation: DM to owner, NO channel post, no alliance involvement', async () => {
    const c = await setup();
    world.nations = [nation({ id: 3001, alliance_id: 77, beige_turns: 1, alliance: { name: 'Elsewhere' } })];
    c.sources.addSubscription(G, 'P1', 'nation', 3001, 'Nation3001');
    clock.set(at(11, 10)); await c.tick();
    assert.strictEqual(c.client.sent.channel.length, 0); assert.strictEqual(c.dms('P1').length, 1);
  });

  await test('personal alliance subscription monitors its members (applicants skipped)', async () => {
    const c = await setup();
    world.nations = [nation({ id: 1, alliance_id: 88, beige_turns: 1 }), nation({ id: 2, alliance_id: 88, beige_turns: 1, alliance_position: 'APPLICANT' })];
    c.sources.addSubscription(G, 'P1', 'alliance', 88, 'Alli88');
    clock.set(at(11, 10)); await c.tick();
    assert.strictEqual(c.dms('P1').length, 1); assert.ok(!JSON.stringify(c.dms('P1')[0].embeds[0].data).includes('Nation2'));
  });

  await test('/mybeige add on a nation already in a warning window: confirmation covers it, no duplicate, next window still fires', async () => {
    const c = await setup();
    world.nations = [nation({ id: 4001, alliance_id: 90, beige_turns: 1, nation_name: 'Soon' })];
    clock.set(at(11, 50));
    const cmd = req('src/commands/intelligence/mybeige.js');
    const replies = [];
    await cmd.execute({
      guildId: G, user: { id: 'L1' },
      options: { getSubcommandGroup: () => 'nation', getSubcommand: () => 'add', getString: () => 'Soon' },
      deferReply: async () => {}, editReply: async m => replies.push(m),
    });
    assert.ok(String(replies[0]).includes('leaves beige'), 'confirmation shows exit time');
    await c.tick(); assert.strictEqual(c.dms('L1').length, 0, 'no instant duplicate of the warning just confirmed');
    clock.set(at(11, 56)); await c.tick(); assert.strictEqual(c.dms('L1').length, 1, 'the 5-minute warning still arrives');
  });

  await test('assignment removed -> assignment-based DMs stop; completed/expired/placeholder rows never alert', async () => {
    const c = await setup();
    world.nations = [nation({ id: 5001, alliance_id: 50, beige_turns: 2 })];
    c.sources.addAllianceTarget(G, 'alliance', 50, 'E', 'gov');
    c.assign('A', 5001, 'cancelled'); c.assign('B', 5001, 'completed'); c.assign('C', 5001, 'assigned', { expires: new Date(at(9)).toISOString() });
    c.assign('D', 5001, 'assigned', { notes: '[Blitz: X] — NOT LINKED, reassign manually' });
    c.assign('LIVE', 5001);
    await c.tick();                                        // 10:00: first sight, exit at 14:00
    clock.set(at(13, 5)); await c.tick();                  // 55 min left
    assert.deepStrictEqual([...new Set(c.client.sent.dm.map(d => d.userId))], ['LIVE']);
    c.db.run(`UPDATE target_assignments SET status='cancelled' WHERE assigned_to_discord_id='LIVE'`);
    clock.set(at(13, 46)); await c.tick();
    assert.strictEqual(c.dms('LIVE').length, 1, 'no further alerts after cancellation');
  });

  await test('unsubscribing stops personal alerts but never touches alliance tracking', async () => {
    const c = await setup();
    world.nations = [nation({ id: 6001, alliance_id: 50, beige_turns: 2 })];
    c.sources.addAllianceTarget(G, 'nation', 6001, 'N', 'gov');
    c.sources.addSubscription(G, 'M', 'nation', 6001, 'N');
    c.sources.removeSubscription(G, 'M', 'nation', 6001);
    await c.tick();
    clock.set(at(13, 5)); await c.tick();
    assert.strictEqual(c.client.sent.dm.length, 0); assert.strictEqual(c.client.sent.channel.length, 1);
  });

  await test('API outage: nothing sent, nothing lost; alerts resume afterwards', async () => {
    const c = await setup();
    world.nations = [nation({ id: 6101, alliance_id: 50, beige_turns: 1 })];
    c.sources.addAllianceTarget(G, 'alliance', 50, 'E', 'gov'); c.sources.addSubscription(G, 'M', 'nation', 6101, 'N');
    await c.tick();                                        // 10:00 first sight
    clock.set(at(11, 5)); world.failNext = true; await c.tick();
    assert.strictEqual(c.client.sent.dm.length + c.client.sent.channel.length, 0);
    world.failNext = false; await c.tick(); assert.strictEqual(c.client.sent.channel.length, 1); assert.strictEqual(c.dms('M').length, 1);
  });

  await test('closed DMs are not retried forever, and do not block the exit cleanup', async () => {
    const c = await setup(); c.client = makeClient({ blockedDmUsers: ['M'] });
    world.nations = [nation({ id: 6201, alliance_id: 90, beige_turns: 1 })];
    c.sources.addSubscription(G, 'M', 'nation', 6201, 'N');
    clock.set(at(11, 5)); await c.tick(); await c.tick();
    assert.strictEqual(c.db.query('SELECT COUNT(*) c FROM beige_dm_sent').rows[0].c > 0, true, 'recorded as handled');
    clock.set(at(12, 0, 30)); world.nations[0].beige_turns = 0; await c.tick();
    assert.strictEqual(c.db.query('SELECT COUNT(*) c FROM beige_watch_state').rows[0].c, 0);
  });

  await test('migrated ALL user keeps getting every alliance-tracked target without any assignment', async () => {
    const c = await setup();
    c.db.run(`INSERT INTO user_alert_preferences (guild_id, discord_user_id, alert_type, dm_enabled) VALUES (?, 'veteran','beige',1)`, [G]);
    c.db.run(`DELETE FROM beige_migrations`); c.db.run(`DELETE FROM beige_dm_mode`); c.db.addBeigeSourceTables();
    world.nations = [nation({ id: 6301, alliance_id: 50, beige_turns: 1 })];
    c.sources.addAllianceTarget(G, 'alliance', 50, 'E', 'gov');
    clock.set(at(11, 5)); await c.tick();
    assert.strictEqual(c.dms('veteran').length, 1);
  });

  console.log('\nIndependence & permissions');
  await test('fetchWatchedNations (used by /beige, /hq, reports) stays alliance-only', async () => {
    const c = await setup();
    world.nations = [nation({ id: 1, alliance_id: 50 }), nation({ id: 2, alliance_id: 77 }), nation({ id: 3, alliance_id: 50, alliance_position: 'APPLICANT' })];
    c.sources.addAllianceTarget(G, 'alliance', 50, 'E', 'gov'); c.sources.addSubscription(G, 'M', 'nation', 2, 'N2');
    assert.deepStrictEqual((await c.tracker.fetchWatchedNations(G)).map(n => n.id), [1]);
    const tr = await c.tracker.fetchTrackedNations(G);
    assert.deepStrictEqual(tr.map(e => `${e.nation.id}:${e.allianceTracked}:${e.personal.size}`).sort(), ['1:true:0', '2:false:1']);
  });

  await test('/coalition add / remove cannot change beige tracking (real command executed)', async () => {
    const c = await setup();
    world.alliances = [{ id: 60, name: 'NewEnemy' }, { id: 50, name: 'Enemy Alliance' }];
    c.sources.addAllianceTarget(G, 'alliance', 50, 'Enemy Alliance', 'gov');
    c.db.run(`INSERT INTO alliance_watchlist (guild_id, alliance_id, alliance_name, watchlist_type) VALUES (?,50,'Enemy Alliance','enemy')`, [G]);
    const coalition = req('src/commands/intelligence/coalition.js');
    const run = (sub, vals) => coalition.execute({ guildId: G, user: { id: 'gov' }, deferReply: async () => {}, editReply: async () => {},
      options: { getSubcommand: () => sub, getString: k => vals[k] ?? null } });
    await run('add', { alliance: 'NewEnemy', side: 'enemy' });          // brand-new enemy via coalition
    await run('add', { alliance: 'Enemy Alliance', side: 'friendly' });  // flips existing one to friendly
    await run('remove', { alliance: 'Enemy Alliance' });                 // deletes the watchlist row
    const rows = c.db.query('SELECT target_type, target_id FROM beige_targets').rows;
    assert.deepStrictEqual(rows.map(r => `${r.target_type}:${r.target_id}`), ['alliance:50'], 'beige list untouched by coalition');
    world.nations = [nation({ id: 9, alliance_id: 60 }), nation({ id: 8, alliance_id: 50 })];
    assert.deepStrictEqual((await c.tracker.fetchWatchedNations(G)).map(n => n.id), [8]);
  });

  await test('/watch is the leadership interface: enemy/neutral enable beige, friendly does not, remove disables', async () => {
    const c = await setup();
    world.alliances = [{ id: 71, name: 'Foe', score: 1 }, { id: 72, name: 'Pal', score: 1 }, { id: 73, name: 'Mid', score: 1 }];
    const watch = req('src/commands/intelligence/watch.js');
    const run = (grp, sub, vals) => watch.execute({ guildId: G, user: { id: 'gov' }, deferReply: async () => {}, editReply: async () => {},
      options: { getSubcommandGroup: () => grp, getSubcommand: () => sub, getString: k => vals[k] ?? null } });
    await run('alliance', 'add', { alliance: 'Foe', type: 'enemy' });
    await run('alliance', 'add', { alliance: 'Pal', type: 'friendly' });
    await run('alliance', 'add', { alliance: 'Mid', type: 'neutral' });
    let ids = c.db.query('SELECT target_id FROM beige_targets ORDER BY target_id').rows.map(r => r.target_id);
    assert.deepStrictEqual(ids, [71, 73]);
    await run('alliance', 'remove', { alliance: 'Foe' });
    ids = c.db.query('SELECT target_id FROM beige_targets').rows.map(r => r.target_id);
    assert.deepStrictEqual(ids, [73]);
  });

  await test('/alerts beige mode: ALL needs Military+, ASSIGNED/OFF open to all; personal list unaffected', async () => {
    const c = await setup();
    const alerts = req('src/commands/admin/configAlerts.js');
    const mk = (user, mode, mil) => { const out = []; return { out, i: {
      guildId: G, user: { id: user }, member: { permissions: { has: () => false }, roles: { cache: { map: f => (mil ? ['MILROLE'] : []).map(id => f({ id })) } } },
      options: { getSubcommandGroup: () => 'beige', getSubcommand: () => 'mode', getString: () => mode }, reply: async m => out.push(m) } }; };
    c.db.run(`INSERT INTO guild_roles (guild_id, role_type, discord_role_id) VALUES (?, 'military', 'MILROLE')`, [G]);
    c.sources.addSubscription(G, 'm1', 'nation', 1, 'N');
    let r = mk('m1', 'all', false); await alerts.execute(r.i);
    assert.ok(r.out[0].content.startsWith('❌')); assert.strictEqual(c.sources.getDmMode(G, 'm1'), 'assigned');
    r = mk('m1', 'off', false); await alerts.execute(r.i); assert.strictEqual(c.sources.getDmMode(G, 'm1'), 'off');
    r = mk('o1', 'all', true); await alerts.execute(r.i); assert.strictEqual(c.sources.getDmMode(G, 'o1'), 'all');
    assert.strictEqual(c.sources.getUserSubscriptions(G, 'm1').length, 1, 'mode change leaves personal list alone');
  });

  await test('limits (25 nations / 5 alliances), duplicates, and privacy of backups', async () => {
    const c = await setup();
    for (let i = 1; i <= 25; i++) assert.ok(c.sources.addSubscription(G, 'M', 'nation', i, 'n' + i).ok);
    assert.ok(!c.sources.addSubscription(G, 'M', 'nation', 26, 'n26').ok);
    assert.ok(c.sources.addSubscription(G, 'M', 'nation', 1, 'n1').duplicate);
    for (let i = 1; i <= 5; i++) assert.ok(c.sources.addSubscription(G, 'M', 'alliance', i, 'a' + i).ok);
    assert.ok(!c.sources.addSubscription(G, 'M', 'alliance', 6, 'a6').ok);
    assert.ok(c.sources.addSubscription(G, 'Other', 'nation', 26, 'n26').ok, 'limits are per member');
    c.sources.setDmMode(G, 'M', 'all'); c.sources.addAllianceTarget(G, 'alliance', 50, 'E', 'gov');
    const b = JSON.stringify(req('src/commands/admin/backup.js').buildBackup(G));
    assert.ok(b.includes('beigeTargets') && !b.includes('beige_subscriptions') && !b.includes('"discord_user_id":"M"'), 'personal data never exported');
  });

  const failed = results.filter(r => !r[0]).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
