// Run: node tests/counter.test.js   (Node 22+)
// /counter find: every eligible member listed, one embed per page, button paging, limits respected.
const assert = require('assert');
const path = require('path');
const { EventEmitter } = require('events');
const { world, freshDb, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 5).join('\n      ')); }
}
const len = e => req('src/utils/embedPaging.js').embedLength(e);

async function runFind(memberCount, { longNames = true, linked = true, invoker = 'u1' } = {}) {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
  const attacker = nation({ id: 9000, nation_name: 'Attacker', alliance_id: 99, score: 1500, num_cities: 28, soldiers: 250000, tanks: 14000, aircraft: 1400, ships: 60 });
  world.nations = [attacker];
  for (let i = 0; i < memberCount; i++) {
    const id = 100 + i;
    world.nations.push(nation({
      id, alliance_id: 1, score: 1000 + (i * 7) % 1000, num_cities: 10 + (i % 30), soldiers: 12345 * (1 + i % 20), tanks: 1234 * (1 + i % 15), aircraft: 123 * (1 + i % 25), ships: 12 * (1 + i % 10),
      nation_name: longNames ? `Long Nation Name Number ${i} ${'x'.repeat(30)}` : `N${i}`, offensive_wars_count: i % 3,
    }));
    if (linked) db.run(`INSERT INTO nation_links (guild_id, nation_id, nation_name, discord_user_id) VALUES ('g1', ?, 'n', ?)`, [id, '123456789012345' + String(i).padStart(3, '0')]);
  }
  const replies = [];
  const collector = new EventEmitter();
  const message = { createMessageComponentCollector: () => collector };
  const interaction = {
    guildId: 'g1', user: { id: invoker },
    options: { getSubcommand: () => 'find', getString: () => 'Attacker' },
    deferReply: async () => {}, editReply: async m => { replies.push(m); return message; }, followUp: async () => { throw new Error('followUp must not be used any more'); },
  };
  await req('src/commands/military/counter.js').execute(interaction);
  const click = async (customId, userId = invoker) => {
    const out = { updated: null, replied: null };
    collector.emit('collect', { customId, user: { id: userId }, update: async m => { out.updated = m; replies.push(m); }, reply: async m => { out.replied = m; } });
    await new Promise(r => setImmediate(r));
    return out;
  };
  const expected = world.nations.filter(n => n.alliance_id === 1 && n.score >= 1500 / 2.5 && n.score <= 1500 / 0.75 && n.offensive_wars_count < 5);
  const first = replies.find(r => r && typeof r === 'object' && r.embeds);   // (the command first posts a plain "looking up…" text)
  return { replies, first, collector, click, expected };
}
const btn = (msg, id) => msg.components[0].components.find(c => c.data.custom_id === id).data;

(async () => {
  console.log('\n/counter find — paging with buttons');

  await test('200 eligible members: ONE embed per page, all listed exactly once, every page within Discord limits', async () => {
    const { replies, first, click, expected } = await runFind(200);
    assert.ok(expected.length > 100);
    assert.strictEqual(first.embeds.length, 1, 'a single embed per message');
    const seen = [];
    let msg = first;
    for (let guard = 0; guard < 60; guard++) {
      const e = msg.embeds[0];
      assert.ok(len(e) <= 6000, 'embed total ' + len(e)); assert.ok((e.data.description || '').length <= 4096);
      for (const f of e.data.fields) assert.ok(f.value.length <= 1024 && f.name.length <= 256);
      seen.push(...[...e.data.description.matchAll(/id=(\d+)\)/g)].map(m => m[1]));
      if (btn(msg, 'cfind_next').disabled) break;
      msg = (await click('cfind_next')).updated;
    }
    assert.strictEqual(seen.length, expected.length); assert.strictEqual(new Set(seen).size, expected.length, 'no duplicates / omissions');
    for (const n of expected) assert.ok(seen.includes(String(n.id)), `member ${n.id} missing`);
    console.log(`      ${expected.length} members over ${msg.components[0].components[2].data.label.split('/')[1]} pages`);
  });

  await test('buttons: first page has Prev/First disabled; last page has Next/Last disabled; page indicator; Prev/First work', async () => {
    const { first, click } = await runFind(120);
    assert.ok(btn(first, 'cfind_prev').disabled && btn(first, 'cfind_first').disabled && !btn(first, 'cfind_next').disabled);
    assert.ok(/^1\/\d+$/.test(btn(first, 'cfind_page').label) && btn(first, 'cfind_page').disabled);
    const last = (await click('cfind_last')).updated;
    assert.ok(btn(last, 'cfind_next').disabled && btn(last, 'cfind_last').disabled && !btn(last, 'cfind_prev').disabled);
    const back = (await click('cfind_prev')).updated;
    assert.ok(!btn(back, 'cfind_next').disabled);
    const home = (await click('cfind_first')).updated;
    assert.strictEqual(btn(home, 'cfind_page').label.split('/')[0], '1');
    assert.ok(home.embeds[0].data.title.includes('page 1/'));
  });

  await test('only the person who ran the command can turn pages', async () => {
    const { replies, click } = await runFind(120);
    const before = replies.length;
    const r = await click('cfind_next', 'someoneElse');
    assert.strictEqual(r.updated, null); assert.ok(String(r.replied.content).includes('Only the person who ran')); assert.strictEqual(r.replied.flags, 64);
    assert.strictEqual(replies.length, before);
  });

  await test('buttons are removed when the paging session ends', async () => {
    const { replies, collector } = await runFind(120);
    collector.emit('end'); await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(replies.at(-1).components, []);
  });

  await test('small lists have no buttons; zero eligible shows the empty message', async () => {
    let r = await runFind(6, { longNames: false, linked: false });
    assert.strictEqual(r.replies.filter(x => x && x.embeds).length, 1); assert.deepStrictEqual(r.first.components, []);
    const db = await freshDb(); db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
    world.nations = [nation({ id: 9000, nation_name: 'Attacker', alliance_id: 99, score: 1500 })];
    const out = [];
    await req('src/commands/military/counter.js').execute({ guildId: 'g1', user: { id: 'u' },
      options: { getSubcommand: () => 'find', getString: () => 'Attacker' }, deferReply: async () => {}, editReply: async m => { out.push(m); } });
    assert.ok(JSON.stringify(out.at(-1).embeds[0].data).includes('No alliance members'));
  });

  console.log('\n/counter find — what each entry shows');

  await test('city count is shown for every counter and for the enemy', async () => {
    const { first, expected } = await runFind(8, { longNames: false });
    const e = first.embeds[0].data;
    const lines = e.description.split('\n').filter(l => l.startsWith('└') && l.includes('🎯'));
    assert.strictEqual(lines.length, expected.length);
    for (const l of lines) assert.ok(/🏙️ \d+/.test(l), l);
    assert.ok(e.fields.some(f => f.name.includes('Cities') && f.value.includes('28')), 'enemy city count');
  });

  await test('units are always in the order: soldiers, tanks, planes, ships (counters and enemy)', async () => {
    const { first } = await runFind(8, { longNames: false });
    const e = first.embeds[0].data;
    const order = l => ['👮', '🚗', '✈️', '🚢'].map(x => l.indexOf(x));
    const lines = e.description.split('\n').filter(l => l.startsWith('└') && l.includes('🎯'));
    for (const l of lines) { const o = order(l); assert.ok(o.every(i => i >= 0) && [...o].sort((a, b) => a - b).join() === o.join(), l); }
    const mil = e.fields.find(f => f.name.includes('Military')).value; const o = order(mil);
    assert.ok([...o].sort((a, b) => a - b).join() === o.join(), mil);
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
