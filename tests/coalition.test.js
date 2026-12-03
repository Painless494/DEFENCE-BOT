// Run: node tests/coalition.test.js   (Node 22+)
const assert = require('assert');
const path = require('path');
const { world, freshDb, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}
const C = req('src/utils/coalitionCompare.js');
const N = (id, alliance, score, extra = {}) => nation({ id, alliance_id: alliance, score, aircraft: 100, tanks: 1000, soldiers: 50000, ships: 10, ...extra });

async function runCompare(ours, theirs) {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
  db.run(`INSERT INTO alliance_watchlist (guild_id, alliance_id, alliance_name, watchlist_type) VALUES ('g1',50,'Foes','enemy')`);
  world.nations = [...ours, ...theirs];
  const out = [];
  await req('src/commands/intelligence/coalition.js').execute({ guildId: 'g1', user: { id: 'u' },
    options: { getSubcommand: () => 'compare' }, deferReply: async () => {}, editReply: async m => out.push(m) });
  return out.at(-1).embeds[0].data;
}

(async () => {
  console.log('\nCoalition compare — war-range matched');

  await test('boundaries: 0.4x..2.5x can fight (either may declare); beyond cannot', async () => {
    const a = { score: 1000 };
    assert.ok(C.canFight(a, { score: 2500 })); assert.ok(!C.canFight(a, { score: 2600 }));
    assert.ok(C.canFight(a, { score: 400 }));  assert.ok(!C.canFight(a, { score: 390 }));
    assert.ok(C.canFight(a, { score: 750 }) && C.canFight(a, { score: 1300 }));
  });

  await test('enemies on a different score level are excluded and do NOT distort the totals', async () => {
    const ours = Array.from({ length: 10 }, (_, i) => N(100 + i, 1, 800 + i * 70));            // 800..1430
    const near = Array.from({ length: 8 }, (_, i) => N(200 + i, 50, 1000 + i * 120));          // 1000..1840  (in range)
    const far  = Array.from({ length: 10 }, (_, i) => N(300 + i, 50, 6000 + i * 200, { aircraft: 5000 })); // 6000..7800 (out of range)
    const e = await runCompare(ours, [...near, ...far]);
    const f = Object.fromEntries(e.fields.map(x => [x.name, x.value]));
    const theirs = e.fields.find(x => x.name.startsWith('🏴')).value;
    assert.ok(theirs.includes('**8** of 18') && theirs.includes('10 out of range'), theirs);
    const h2h = Object.entries(f).find(([k]) => k.startsWith('⚔️ Head'))[1];
    assert.ok(h2h.includes('1.0k vs 800') || h2h.includes('1.0k vs 0.8k') || /✈️ Aircraft .* 1\.0k vs 800/.test(h2h), 'far-away aircraft (50,000) must not be counted:\n' + h2h);
    assert.ok(!h2h.includes('50k'), h2h);
  });

  await test('no overlap at all -> clear message instead of a meaningless comparison', async () => {
    const e = await runCompare([N(1, 1, 800), N(2, 1, 900)], [N(10, 50, 9000), N(11, 50, 9500)]);
    assert.ok(e.fields.some(f => f.name.includes('No overlap')));
    assert.ok(!e.fields.some(f => f.name.includes('Head-to-head')));
  });

  await test('vacation members are never counted; each side reports who was left out', async () => {
    const ours = [N(1, 1, 1000), N(2, 1, 1000, { vacation_mode_turns: 20 })];
    const e = await runCompare(ours, [N(10, 50, 1100), N(11, 50, 1100, { vacation_mode_turns: 5 })]);
    const o = e.fields.find(x => x.name.startsWith('🏳️')).value, t = e.fields.find(x => x.name.startsWith('🏴')).value;
    assert.ok(o.includes('**1** of 1') && o.includes('1 on vacation'), o); assert.ok(t.includes('**1** of 1') && t.includes('1 on vacation'), t);
  });

  await test('score bands + bars render and stay inside Discord field limits (200 v 200 members)', async () => {
    const ours = Array.from({ length: 200 }, (_, i) => N(1000 + i, 1, 600 + i * 25));
    const theirs = Array.from({ length: 200 }, (_, i) => N(5000 + i, 50, 700 + i * 30));
    const e = await runCompare(ours, theirs);
    for (const f of e.fields) { assert.ok(f.value.length <= 1024, `${f.name} is ${f.value.length}`); assert.ok(f.name.length <= 256); }
    const total = (e.title + e.description + e.fields.map(f => f.name + f.value).join('') + e.footer.text).length;
    assert.ok(total < 6000, 'embed total ' + total);
    const bands = e.fields.find(f => f.name.includes('score band')).value;
    assert.ok(/█|░/.test(bands) && bands.split('\n').length <= 12, bands);
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
