// Run: node tests/ranges.test.js   (Node 22+)
// War range = -25%..+150% of YOUR score (0.75x..2.5x). Spy range = -60%..+150% (0.4x..2.5x).
const assert = require('assert');
const path = require('path');
const { world, freshDb, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));
const R = req('src/utils/warRange.js');

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}

(async () => {
  console.log('\nWar / spy range rules');

  await test('helpers: war 0.75x-2.5x, spy 0.4x-2.5x, both directions', async () => {
    assert.ok(R.inWarRange(1000, 750) && R.inWarRange(1000, 2500) && !R.inWarRange(1000, 740) && !R.inWarRange(1000, 2510));
    assert.ok(R.inSpyRange(1000, 400) && R.inSpyRange(1000, 2500) && !R.inSpyRange(1000, 390));
    assert.deepStrictEqual(R.targetRange(1000), { min: 750, max: 2500 });
    assert.deepStrictEqual(R.attackerRange(3000), { min: 1200, max: 4000 });     // who can hit a 3,000 nation
    assert.deepStrictEqual(R.spyAttackerRange(1000), { min: 400, max: 2500 });
    // consistency: attackerRange and inWarRange must agree
    for (const a of [500, 1000, 1200, 4000, 4100]) assert.strictEqual(R.inWarRange(a, 3000), a >= 1200 && a <= 4000, 'attacker ' + a);
  });

  await test('/counter find uses the correct range (members at 1,200 and 4,000 vs a 3,000-score enemy are included)', async () => {
    const db = await freshDb(); db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
    const scores = [1100, 1200, 2000, 3900, 4000, 4100];
    world.nations = [nation({ id: 9000, nation_name: 'Attacker', alliance_id: 99, score: 3000 }),
      ...scores.map((s, i) => nation({ id: 100 + i, alliance_id: 1, score: s, nation_name: 'M' + s }))];
    const out = [];
    await req('src/commands/military/counter.js').execute({ guildId: 'g1', user: { id: 'u' },
      options: { getSubcommand: () => 'find', getString: () => 'Attacker' }, deferReply: async () => {}, editReply: async m => out.push(m), followUp: async () => {} });
    const text = JSON.stringify(out.at(-1).embeds.map(e => e.data));
    for (const s of [1200, 2000, 3900, 4000]) assert.ok(text.includes('M' + s), `M${s} should be eligible`);
    for (const s of [1100, 4100]) assert.ok(!text.includes('M' + s), `M${s} should be out of range`);
  });

  await test('no leftover 75%-150% maths anywhere in the code base', async () => {
    const { execSync } = require('child_process');
    const hits = execSync(`grep -rnE "/ ?1\\.5\\b|\\* ?1\\.5\\b" ${ROOT}/src --include=*.js || true`).toString()
      .split('\n').filter(l => l && !l.includes('blitzPlanner'));
    assert.deepStrictEqual(hits, []);
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
