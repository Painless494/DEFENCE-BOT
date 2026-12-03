// Run: node tests/buildup.test.js   (Node 22+)
const assert = require('assert');
const path = require('path');
const { clock, world, freshDb, makeClient, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; world.alliances = []; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}

const HOUR = 3600000;
const T = Date.UTC(2026, 11, 2, 12, 0, 0);
const sqlTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const BASE = { soldiers: 150000, tanks: 12000, aircraft: 750, ships: 150, missiles: 0, nukes: 0 };   // 50% fill at 20 cities

(async () => {
  console.log('\nPure analysis');
  const A = req('src/utils/buildupAnalysis.js');

  await test('tier rules: single members and small groups are ignored, mass build-up is caught', async () => {
    assert.strictEqual(A.tierFor(3, 40), 0, '2-3 members never alert');
    assert.strictEqual(A.tierFor(4, 12), 0, 'even 33% of a tiny alliance needs 5+ members');
    assert.strictEqual(A.tierFor(9, 40), 0, '22% is below 25%');
    assert.strictEqual(A.tierFor(10, 40), 1); assert.strictEqual(A.tierFor(16, 40), 2); assert.strictEqual(A.tierFor(24, 40), 3);
    assert.strictEqual(A.tierFor(5, 10), 1, 'half of a 10-member alliance counts');
    assert.strictEqual(A.tierFor(11, 40), 1, 'share AND count must both be met for higher tiers');
  });

  const mk = (n, bumped, bump = { aircraft: 300 }, vac = 0) => {
    const members = [], base = new Map();
    for (let i = 0; i < n; i++) {
      const b = { ...BASE, ageHours: 24 };
      const m = { id: i + 1, nation_name: `N${i + 1}`, num_cities: 20, vacation_mode_turns: i < vac ? 5 : 0, ...BASE };
      if (i >= vac && i < vac + bumped) for (const [k, v] of Object.entries(bump)) m[k] = BASE[k] + v;
      members.push(m); base.set(String(m.id), b);
    }
    return A.analyzeBuildup(members, base);
  };

  await test('analysis counts only members whose fill rose by 3+ points; vacation excluded', async () => {
    let a = mk(40, 3); assert.strictEqual(a.upCount, 3); assert.strictEqual(a.tierUp, 0);
    a = mk(40, 12); assert.strictEqual(a.upCount, 12); assert.strictEqual(a.tierUp, 1);
    a = mk(40, 20); assert.strictEqual(a.tierUp, 2);
    a = mk(40, 30); assert.strictEqual(a.tierUp, 3);
    a = mk(40, 12, { aircraft: 20 }); assert.strictEqual(a.upCount, 0, 'tiny purchases are below the 3-point ramp');
    a = mk(40, 10, { aircraft: 300 }, 10); assert.strictEqual(a.activeCount, 30); assert.strictEqual(a.vacationCount, 10);
    a = mk(40, 12, { aircraft: -300 }); assert.strictEqual(a.downCount, 12); assert.strictEqual(a.tierDown, 1); assert.strictEqual(a.tierUp, 0);
  });

  await test('not enough history -> no judgement', async () => {
    const members = Array.from({ length: 10 }, (_, i) => ({ id: i, nation_name: 'x', num_cities: 20, vacation_mode_turns: 0, ...BASE }));
    const a = A.analyzeBuildup(members, new Map([['0', { ...BASE, ageHours: 24 }]]));
    assert.strictEqual(a.enoughData, false);
  });

  await test('graphics render within embed limits', async () => {
    const a = mk(40, 20);
    const g = A.renderBuildupGraph(a, { history: [50, 50.5, 51, 52, 54, 56, 58, 59], direction: 'up' });
    assert.ok(g.includes('20/40') && g.includes('HIGH') && g.includes('░') && g.includes('█') && /[▁-█]{4,}/.test(g));
    assert.ok(g.length < 1200);
    assert.strictEqual(A.sparkline([5, 5, 5]), '▁▁▁'); assert.strictEqual(A.bar(0.5, 10), '█████░░░░░');
  });

  console.log('\nMonitor (real DB, fake API/Discord)');
  async function setup(memberCount = 40) {
    clock.set(T);
    const db = await freshDb();
    db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
    db.run(`INSERT INTO guild_channels (guild_id, channel_type, discord_channel_id) VALUES ('g1','intel','chan1')`);
    db.run(`INSERT INTO guild_roles (guild_id, role_type, discord_role_id) VALUES ('g1','military','MIL')`);
    db.run(`INSERT INTO alliance_watchlist (guild_id, alliance_id, alliance_name, watchlist_type) VALUES ('g1',50,'Foes','enemy')`);
    world.nations = Array.from({ length: memberCount }, (_, i) => nation({ id: 100 + i, nation_name: `Foe${i}`, alliance_id: 50, num_cities: 20, ...BASE }));
    // history: a snapshot taken 24h ago for everyone
    const ts = sqlTime(T - 24 * HOUR);
    for (const n of world.nations) db.run(
      `INSERT INTO military_snapshots (nation_id, soldiers, tanks, aircraft, ships, missiles, nukes, score, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      [n.id, BASE.soldiers, BASE.tanks, BASE.aircraft, BASE.ships, 0, 0, 1500, ts]);
    const mon = req('src/systems/intelligence/militaryMonitor.js');
    const client = makeClient({ channelId: 'chan1' });
    const bump = (count, aircraft = 300) => world.nations.forEach((n, i) => { n.aircraft = BASE.aircraft + (i < count ? aircraft : 0); });
    const cycle = async (advanceMin = 15) => { clock.advance(advanceMin * 60000); await mon.processGuildMilitaryChanges(client, 'g1'); };
    return { db, mon, client, bump, cycle };
  }
  const alerts = c => c.client.sent.channel;

  await test('2–3 members arming: NO alert; 12 of 40 arming: ONE alert; not repeated every cycle', async () => {
    const c = await setup();
    c.bump(3); await c.cycle(); await c.cycle();
    assert.strictEqual(alerts(c).length, 0, 'a few members arming is ignored');
    c.bump(12); await c.cycle();
    assert.strictEqual(alerts(c).length, 1);
    const e = alerts(c)[0].embeds[0].data;
    assert.ok(e.title.includes('ELEVATED') && e.description.includes('12/40') && e.description.includes('█'));
    assert.strictEqual(alerts(c)[0].content, undefined, 'no role ping at ELEVATED');
    await c.cycle(); await c.cycle(); await c.cycle();
    assert.strictEqual(alerts(c).length, 1, 'no repeat while the situation is unchanged');
  });

  await test('escalation alerts again (HIGH pings the military role); a reminder only after 12h of persistence', async () => {
    const c = await setup();
    c.bump(12); await c.cycle(); assert.strictEqual(alerts(c).length, 1);
    c.bump(20); await c.cycle(); assert.strictEqual(alerts(c).length, 2);
    assert.ok(alerts(c)[1].embeds[0].data.title.includes('HIGH')); assert.strictEqual(alerts(c)[1].content, '<@&MIL>');
    for (let i = 0; i < 10; i++) await c.cycle(60);        // ~10h later, still HIGH
    assert.strictEqual(alerts(c).length, 2, 'no spam while it persists');
    await c.cycle(180);                                       // 12h+ since last alert
    assert.ok(alerts(c).length >= 3 && alerts(c).at(-1).embeds[0].data.title.includes('Still'));
  });

  await test('mass LOSS is detected too, and never pings', async () => {
    const c = await setup();
    c.bump(14, -300); await c.cycle();
    assert.strictEqual(alerts(c).length, 1);
    assert.ok(alerts(c)[0].embeds[0].data.title.includes('Mass Loss')); assert.strictEqual(alerts(c)[0].content, undefined);
  });

  await test('individually watched nations still get nation-level alerts; unwatched members do not', async () => {
    const c = await setup();
    c.db.run(`INSERT INTO nation_watchlist (guild_id, nation_id, nation_name) VALUES ('g1', 9999, 'Lone Wolf')`);
    world.nations.push(nation({ id: 9999, nation_name: 'Lone Wolf', alliance_id: 77, num_cities: 20, ...BASE }));
    await c.cycle();                                           // first snapshot for the watched nation
    world.nations.find(n => n.id === 100).aircraft += 400;     // unwatched enemy member: big change, ignored
    world.nations.find(n => n.id === 9999).aircraft += 400;    // watched nation
    await c.cycle();
    assert.strictEqual(alerts(c).length, 1);
    assert.ok(alerts(c)[0].embeds[0].data.title.includes('Watched Nation') && alerts(c)[0].embeds[0].data.description.includes('Lone Wolf'));
  });

  await test('no history yet -> silent (no guessing)', async () => {
    const c = await setup(); c.db.run('DELETE FROM military_snapshots'); c.bump(30);
    await c.cycle(); assert.strictEqual(alerts(c).length, 0);
  });

  await test('/enemy view:buildup draws the status graph', async () => {
    const c = await setup(); c.bump(12); await c.cycle();
    const { buildAllianceReport, buildStatusEmbed } = c.mon;
    const r = buildAllianceReport(world.nations.filter(n => n.alliance_id === 50), clock.now());
    const e = buildStatusEmbed({ allianceId: 50, allianceName: 'Foes', ...r }).data;
    assert.ok(e.description.includes('ELEVATED') && e.description.includes('Members building up'));
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
