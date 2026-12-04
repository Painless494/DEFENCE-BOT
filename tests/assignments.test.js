// Run: node tests/assignments.test.js   (Node 22+)
// Assignments: no Accept/Decline buttons; auto-accepted when the attacker declares on the target.
const assert = require('assert');
const path = require('path');
const { clock, world, freshDb, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; world.wars = []; world.warsDown = false; world.warQueries = 0; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}
const FUTURE = new Date(Date.now() + 6 * 3600e3).toISOString(), PAST = new Date(Date.now() - 3600e3).toISOString();

async function setup() {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
  db.run(`INSERT INTO nation_links (guild_id, discord_user_id, nation_id, nation_name) VALUES ('g1','U1',101,'Hitter'),('g1','BOSS',500,'BossNation')`);
  const add = (assignee, target, { status = 'assigned', notes = null, expires = FUTURE } = {}) => {
    db.run(`INSERT INTO target_assignments (guild_id, target_nation_id, target_nation_name, assigned_to_discord_id, assigned_by_discord_id, status, notes, expires_at)
            VALUES ('g1', ?, 'T', ?, 'BOSS', ?, ?, ?)`, [target, assignee, status, notes, expires]);
    return db.query('SELECT MAX(id) id FROM target_assignments').rows[0].id;
  };
  const status = id => db.query('SELECT status FROM target_assignments WHERE id = ?', [id]).rows[0].status;
  const tracker = req('src/systems/military/assignmentTracker.js');
  return { db, add, status, check: () => tracker.checkAssignmentDeclarations() };
}

(async () => {
  console.log('\nAssignments — automatic acceptance');

  await test('stays "assigned" until the attacker really declares on THAT target, then becomes "accepted"', async () => {
    const c = await setup(); const id = c.add('U1', 900);
    await c.check(); assert.strictEqual(c.status(id), 'assigned');
    world.wars = [{ id: 1, attid: 101, defid: 777 }];                       // declared on someone else
    await c.check(); assert.strictEqual(c.status(id), 'assigned');
    world.wars = [{ id: 2, attid: 900, defid: 101 }];                       // the TARGET declared on them (wrong direction)
    await c.check(); assert.strictEqual(c.status(id), 'assigned');
    world.wars = [{ id: 3, attid: 101, defid: 900 }];                       // the assigned attacker declared on the target
    await c.check(); assert.strictEqual(c.status(id), 'accepted');
  });

  await test('blitz-style rows are matched by the attacker nation in their notes (even when "NOT LINKED")', async () => {
    const c = await setup();
    const linked = c.add('U1', 900, { notes: '[Blitz: X] Attacker: Hitter (P&W ID: 101)' });
    const unlinked = c.add('BOSS', 901, { notes: '[Blitz: X] Attacker: Ghost (P&W ID: 202) — NOT LINKED, reassign manually' });
    world.wars = [{ id: 1, attid: 500, defid: 901 }];                       // the BOSS's own nation declares on 901: must NOT count
    await c.check(); assert.strictEqual(c.status(unlinked), 'assigned', "the plan creator's own wars must not accept someone else's row");
    world.wars = [{ id: 2, attid: 202, defid: 901 }, { id: 3, attid: 101, defid: 900 }];
    await c.check(); assert.strictEqual(c.status(unlinked), 'accepted'); assert.strictEqual(c.status(linked), 'accepted');
  });

  await test('only open ("assigned") rows change: completed, cancelled and expired ones are left alone', async () => {
    const c = await setup();
    const done = c.add('U1', 900, { status: 'completed' }), gone = c.add('U1', 900, { status: 'cancelled' }), old = c.add('U1', 900, { expires: PAST });
    world.wars = [{ id: 1, attid: 101, defid: 900 }];
    await c.check();
    assert.deepStrictEqual([c.status(done), c.status(gone), c.status(old)], ['completed', 'cancelled', 'assigned']);
  });

  await test('no open assignments -> zero API calls; API outage -> nothing changes', async () => {
    const c = await setup();
    await c.check(); assert.strictEqual(world.warQueries, 0, 'no API calls when nothing is open');
    const id = c.add('U1', 900); world.wars = [{ id: 1, attid: 101, defid: 900 }]; world.warsDown = true;
    await c.check(); assert.strictEqual(c.status(id), 'assigned');
    world.warsDown = false; await c.check(); assert.strictEqual(c.status(id), 'accepted');
  });

  await test('one query covers many assignments (batched by attacker nation)', async () => {
    const c = await setup();
    for (let i = 0; i < 30; i++) c.add('U1', 1000 + i);
    world.wars = [{ id: 1, attid: 101, defid: 1007 }];
    await c.check(); assert.strictEqual(world.warQueries, 1);
    assert.strictEqual(c.db.query(`SELECT COUNT(*) c FROM target_assignments WHERE status='accepted'`).rows[0].c, 1);
  });

  console.log('\nAssignments — no Accept / Decline buttons');

  await test('/counter assign and /assign create send only a link button (no accept/decline), with the auto-accept note', async () => {
    const c = await setup();
    world.nations = [nation({ id: 800, nation_name: 'Enemy', alliance_id: 99, score: 2000 }), nation({ id: 101, nation_name: 'Hitter', alliance_id: 1, score: 2000 })];
    const sentDms = [], replies = [];
    const user = { id: 'U1', send: async m => sentDms.push(m), toString: () => '<@U1>' };
    const base = { guildId: 'g1', guild: { name: 'G' }, user: { id: 'BOSS' }, member: { permissions: { has: () => true }, roles: { cache: { map: () => [] } } },
      deferReply: async () => {}, reply: async m => replies.push(m), editReply: async m => replies.push(m), followUp: async m => replies.push(m) };
    await req('src/commands/military/counter.js').execute({ ...base, options: { getSubcommand: () => 'assign',
      getString: k => ({ attacker: 'Enemy', notes: null })[k] ?? null, getUser: () => user, getMember: () => ({ id: 'U1', send: user.send }), getInteger: () => null } }).catch(() => {});
    await req('src/commands/military/assign.js').execute({ ...base, options: { getSubcommand: () => 'create',
      getString: k => ({ target: 'Enemy' })[k] ?? null, getUser: () => user, getInteger: () => null } }).catch(() => {});
    const all = [...replies, ...sentDms].flatMap(m => (m.components || []).flatMap(r => r.components || []));
    assert.ok(replies.length + sentDms.length > 0, 'something was sent');
    assert.ok(all.every(b => !/accept|decline/i.test(b.data.custom_id || '') && !/accept|decline/i.test(b.data.label || '')), 'no accept/decline buttons');
    const text = JSON.stringify([...replies, ...sentDms]);
    assert.ok(!/Click Accept|accept or decline|Click a button below/i.test(text), 'no stale "click a button" wording');
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
