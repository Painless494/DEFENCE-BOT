// Run: node tests/treaty.test.js   (Node 22+)
const assert = require('assert');
const path = require('path');
const { world, freshDb, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.treaties = []; world.treatiesDown = false; world.rejectApproved = false; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}
const OURS = 14124;
const live = (partnerId, partnerName, type, extra = {}) => ({ id: partnerId, alliance1_id: OURS, alliance2_id: partnerId, treaty_type: type,
  alliance1: { id: OURS, name: 'Us' }, alliance2: { id: partnerId, name: partnerName }, ...extra });

async function setup() {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', ?)`, [OURS]);
  const ins = (id, name, type, by, notes = null) => db.run(
    `INSERT INTO treaties (guild_id, alliance_id, alliance_name, treaty_type, notes, added_by) VALUES ('g1',?,?,?,?,?)`, [id, name, type, notes, by]);
  const treaty = req('src/commands/intelligence/treaty.js');
  const run = async (sub, vals = {}) => {
    const replies = [], follow = [];
    await treaty.execute({ guildId: 'g1', user: { id: 'gov' },
      options: { getSubcommand: () => sub, getString: k => vals[k] ?? null },
      deferReply: async () => {}, reply: async m => replies.push(m), editReply: async m => replies.push(m), followUp: async m => follow.push(m) });
    return { replies, follow, last: replies.at(-1) };
  };
  const rows = () => db.query('SELECT alliance_id, treaty_type, added_by, notes FROM treaties ORDER BY alliance_id').rows;
  return { db, ins, run, rows };
}
const text = r => JSON.stringify(r.last);

(async () => {
  console.log('\n/treaty — in-game is the source of truth');

  await test('a treaty cancelled in-game disappears from /treaty list; live ones stay; MDoAP is normalised', async () => {
    const c = await setup();
    c.ins(1, 'StillAllied', 'MDP', 'auto-sync'); c.ins(2, 'CancelledAlly', 'ODP', 'auto-sync');
    world.treaties = [live(1, 'StillAllied', 'MDP'), live(5, 'NewPartner', 'MDoAP')];
    const r = await c.run('list');
    const t = text(r);
    assert.ok(t.includes('StillAllied') && t.includes('NewPartner') && !t.includes('CancelledAlly'));
    assert.deepStrictEqual(c.rows().map(x => `${x.alliance_id}:${x.treaty_type}`), ['1:MDP', '5:MDOAP']);
    assert.ok(t.includes('Live from the game'));
  });

  await test('manual records are kept but clearly labelled "NOT in-game"; /treaty cleanup removes them', async () => {
    const c = await setup();
    c.ins(7, 'OldPal', 'MDP', 'someUser', 'typed by hand'); c.ins(8, 'TradePartner', 'TRADE', 'someUser');
    world.treaties = [live(1, 'RealAlly', 'MDP')];
    let t = text(await c.run('list'));
    assert.ok(t.includes('RealAlly') && t.includes('Manual records') && t.includes('NOT in-game') && t.includes('OldPal'));
    const out = await c.run('cleanup');
    assert.ok(text(out).includes('Removed **2**'));
    assert.deepStrictEqual(c.rows().map(x => x.alliance_id), [1]);
  });

  await test('a hand-typed record that matches a live treaty is adopted as in-game and keeps its notes', async () => {
    const c = await setup(); c.ins(5, 'NewPartner', 'MDOAP', 'someUser', 'Signed at summit');
    world.treaties = [live(5, 'NewPartner', 'MDoAP')];
    await c.run('list');
    const r = c.rows()[0]; assert.strictEqual(r.added_by, 'auto-sync'); assert.strictEqual(r.notes, 'Signed at summit');
  });

  await test('P&W unreachable: nothing is deleted and the list says so', async () => {
    const c = await setup(); c.ins(2, 'KeepMe', 'ODP', 'auto-sync');
    world.treatiesDown = true;
    const r = await c.run('list');
    assert.strictEqual(c.rows().length, 1); assert.ok(text(r).includes('Could not reach P&W'));
    assert.ok(text(await c.run('cleanup')).includes('nothing was deleted'));
  });

  await test('works when the API rejects the "approved" field; pending proposals are ignored', async () => {
    const c = await setup(); world.rejectApproved = true; world.treaties = [live(1, 'A', 'MDP')];
    await c.run('list'); assert.strictEqual(c.rows().length, 1);
    world.rejectApproved = false; world.treaties = [live(1, 'A', 'MDP'), live(9, 'Proposal', 'MDP', { approved: false })];
    await c.run('list'); assert.deepStrictEqual(c.rows().map(x => x.alliance_id), [1]);
  });

  await test('in-game treaties cannot be "removed" by hand (they would just re-sync); manual ones can', async () => {
    const c = await setup(); c.ins(1, 'RealAlly', 'MDP', 'auto-sync'); c.ins(3, 'ManualOne', 'NAP', 'someUser');
    let r = await c.run('remove', { alliance: '1', type: 'MDP' }); assert.ok(text(r).includes('only be ended in-game')); assert.strictEqual(c.rows().length, 2);
    r = await c.run('remove', { alliance: '3', type: 'NAP' }); assert.strictEqual(c.rows().length, 1);
  });

  await test('/treaty check shows live status per treaty with that alliance', async () => {
    const c = await setup(); world.alliances = [{ id: 5, name: 'NewPartner' }]; world.treaties = [live(5, 'NewPartner', 'MDoAP'), live(5, 'NewPartner', 'PIAT')];
    const t = text(await c.run('check', { alliance: 'NewPartner' }));
    assert.ok(t.includes('in-game') && t.includes('Mutual Defense') && t.includes('Peace, Intelligence'));
  });

  await test('MDoAP partners are recognised for counter-detection', async () => {
    const c = await setup(); world.treaties = [live(5, 'P', 'MDoAP'), live(6, 'Q', 'ODoAP'), live(7, 'R', 'PIAT')];
    await c.run('list');
    const ids = req('src/utils/counterDetector.js').getTreatyPartnerIds('g1');
    assert.ok(ids.has('5') && ids.has('6') && !ids.has('7'));
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
