// Run: node tests/counterRanking.test.js   (Node 22+)
const assert = require('assert');
const path = require('path');
const { world, freshDb, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));
const R = req('src/utils/counterRanking.js');

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}
const ENEMY = { aircraft: 1400, tanks: 14000, soldiers: 250000, ships: 60 };
const mem = (name, score, cities, a, t, s, sh, slots = 3) => ({ id: name, nation_name: name, score, num_cities: cities, aircraft: a, tanks: t, soldiers: s, ships: sh, openSlots: slots });
const order = list => R.rankCounters(ENEMY, list).map(r => r.member.nation_name);

(async () => {
  console.log('\nCounter ranking — military first, score is not a factor');

  await test('a huge-score nation with no army ranks BELOW a small-score nation with a real army', async () => {
    const o = order([mem('BigNoArmy', 3900, 36, 40, 300, 20000, 2), mem('SmallStrong', 1300, 14, 1500, 15000, 210000, 210)]);
    assert.deepStrictEqual(o, ['SmallStrong', 'BigNoArmy']);
  });

  await test('planes and tanks beat soldiers and ships', async () => {
    const o = order([
      mem('SoldiersShips', 2000, 20, 300, 2000, 900000, 400),          // lots of soldiers/ships, weak air+tanks
      mem('AirTanks',      2000, 20, 1500, 15000, 100000, 10),         // out-guns on planes and tanks
    ]);
    assert.strictEqual(o[0], 'AirTanks');
  });

  await test('tiers: out-guns > competitive > can-scale > weaker', async () => {
    const ranked = R.rankCounters(ENEMY, [
      mem('Weak',     3000, 12, 20, 100, 10000, 1),
      mem('OneOfTwo', 2500, 22, 1600, 3000, 100000, 10),                  // beats planes only
      mem('Both',     2600, 25, 1500, 15000, 100000, 10),                 // beats planes and tanks
      mem('Scaler',   2400, 40, 600, 6000, 100000, 10),                   // weaker now, 40 cities of capacity
    ]);
    assert.deepStrictEqual(ranked.map(r => [r.member.nation_name, r.tier]), [['Both', 1], ['OneOfTwo', 2], ['Scaler', 3], ['Weak', 4]]);
  });

  await test('recruit capacity breaks ties: same units, more cities ranks higher', async () => {
    const o = order([mem('SmallCity', 1500, 10, 800, 8000, 100000, 20), mem('BigCity', 1500, 35, 800, 8000, 100000, 20)]);
    assert.strictEqual(o[0], 'BigCity');
  });

  await test('deterministic tie-breakers: open slots, then score', async () => {
    const o = order([mem('A', 1000, 20, 1500, 15000, 250000, 60, 1), mem('B', 1000, 20, 1500, 15000, 250000, 60, 4), mem('C', 2000, 20, 1500, 15000, 250000, 60, 4)]);
    assert.deepStrictEqual(o, ['C', 'B', 'A']);
  });

  await test('/counter find lists the real military order and puts weak nations last (full command)', async () => {
    const db = await freshDb(); db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
    const enemy = nation({ id: 9000, nation_name: 'ENEMY', alliance_id: 99, score: 3000, num_cities: 28, ...ENEMY });
    const rows = [['BigCityNoArmy', 3900, 36, 40, 300, 20000, 2], ['Rebuilding', 3300, 31, 200, 1000, 90000, 10],
      ['StrongAirTank', 2700, 26, 1900, 16000, 220000, 40], ['LowScoreMaxed', 1300, 14, 1050, 10500, 210000, 210]];
    world.nations = [enemy, ...rows.map((r, i) => nation({ id: 100 + i, nation_name: r[0], alliance_id: 1, score: r[1], num_cities: r[2], aircraft: r[3], tanks: r[4], soldiers: r[5], ships: r[6] }))];
    const out = [];
    await req('src/commands/military/counter.js').execute({ guildId: 'g1', user: { id: 'u' },
      options: { getSubcommand: () => 'find', getString: () => 'ENEMY' }, deferReply: async () => {}, editReply: async m => out.push(m), followUp: async () => {} });
    const txt = out.at(-1).embeds.map(e => e.data.description || '').join('\n');
    const names = [...txt.matchAll(/\[([A-Za-z]+)\]/g)].map(m => m[1]).filter(n => rows.some(r => r[0] === n));
    assert.strictEqual(names[0], 'StrongAirTank'); assert.ok(names.indexOf('LowScoreMaxed') < names.indexOf('BigCityNoArmy'));
    assert.deepStrictEqual(names.slice(-2), ['Rebuilding', 'BigCityNoArmy'].sort((a, b) => names.indexOf(a) - names.indexOf(b)));
    assert.ok(txt.includes('Match') && txt.includes('▲') && txt.includes('▼'));
  });

  await test('every counter list uses the shared ranking (no score-only / aircraft-only / slots-only sorts left)', async () => {
    const { execSync } = require('child_process');
    for (const f of ['src/commands/military/counter.js', 'src/systems/defense/warMonitor.js', 'src/events/interactionCreate.js']) {
      assert.ok(require('fs').readFileSync(path.join(ROOT, f), 'utf8').includes('rankCounters'), f);
    }
    const bad = execSync(`grep -nE "sort\\(\\(a, b\\) => (b\\.score - a\\.score|\\(b\\.aircraft|\\(5-)" ${ROOT}/src/commands/military/counter.js ${ROOT}/src/systems/defense/warMonitor.js ${ROOT}/src/events/interactionCreate.js || true`).toString().trim();
    assert.strictEqual(bad, '');
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
