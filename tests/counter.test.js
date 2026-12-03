// Run: node tests/counter.test.js   (Node 22+)
const assert = require('assert');
const path = require('path');
const { clock, world, freshDb, nation, ROOT } = require('./harness');
const req = p => require(path.join(ROOT, p));

let failed = 0;
async function test(name, fn) {
  try { world.nations = []; await fn(); console.log('  ✓', name); }
  catch (e) { failed++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 4).join('\n      ')); }
}
const len = e => req('src/utils/embedPaging.js').embedLength(e);

async function runFind(memberCount, { longNames = true, linked = true } = {}) {
  const db = await freshDb();
  db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
  const attacker = nation({ id: 9000, nation_name: 'Attacker', alliance_id: 99, score: 1500 });
  world.nations = [attacker];
  for (let i = 0; i < memberCount; i++) {
    const id = 100 + i;
    world.nations.push(nation({
      id, alliance_id: 1, score: 1000 + (i * 7) % 1000, soldiers: 1234567, tanks: 123456, aircraft: 12345, ships: 1234,
      nation_name: longNames ? `Long Nation Name Number ${i} ${'x'.repeat(30)}` : `N${i}`,
      offensive_wars_count: i % 3,
    }));
    if (linked) db.run(`INSERT INTO nation_links (guild_id, nation_id, nation_name, discord_user_id) VALUES ('g1', ?, 'n', ?)`, [id, '123456789012345' + String(i).padStart(3, '0')]);
  }
  const counter = req('src/commands/military/counter.js');
  const messages = [];
  const interaction = {
    guildId: 'g1', user: { id: 'u' },
    options: { getSubcommand: () => 'find', getString: () => 'Attacker' },
    deferReply: async () => {}, editReply: async m => { messages.length = Math.max(messages.length, 1); messages[0] = m; },
    followUp: async m => { messages.push(m); },
  };
  await counter.execute(interaction);
  return { messages, expected: world.nations.filter(n => n.alliance_id === 1 && n.score >= 1500 / 1.5 && n.score <= 1500 / 0.75 && n.offensive_wars_count < 5) };
}

(async () => {
  console.log('\n/counter find — embed limits');
  await test('pager never exceeds limits and keeps every entry', async () => {
    const { paginateLines, packEmbedMessages } = req('src/utils/embedPaging.js');
    const { EmbedBuilder } = require('discord.js');
    const entries = Array.from({ length: 500 }, (_, i) => `entry ${i} ` + 'y'.repeat(150));
    const pages = paginateLines(entries);
    assert.ok(pages.every(p => p.length <= 2800));
    assert.strictEqual(pages.join('\n').split('\n').length, 500);
    const embeds = pages.map(p => new EmbedBuilder().setDescription(p));
    const msgs = packEmbedMessages(embeds);
    assert.ok(msgs.every(m => m.length <= 10 && m.reduce((a, e) => a + len(e), 0) <= 6000));
    assert.strictEqual(paginateLines(['z'.repeat(5000)])[0].length, 2800, 'an oversized single entry is cut, never overflows');
  });

  await test('200 eligible members with long names + Discord mentions: all listed, all messages within limits', async () => {
    const { messages, expected } = await runFind(200);
    assert.ok(expected.length > 100);
    const allEmbeds = messages.flatMap(m => m.embeds);
    for (const m of messages) {
      assert.ok(m.embeds.length <= 10, 'max 10 embeds per message');
      assert.ok(m.embeds.reduce((a, e) => a + len(e), 0) <= 6000, 'max 6000 chars per message');
    }
    for (const e of allEmbeds) {
      assert.ok((e.data.description || '').length <= 4096);
      for (const f of e.data.fields) { assert.ok(f.value.length <= 1024); assert.ok(f.name.length <= 256); }
      assert.ok((e.data.title || '').length <= 256);
    }
    const text = allEmbeds.map(e => e.data.description || '').join('\n');
    for (const n of expected) assert.ok(text.includes(`id=${n.id})`), `member ${n.id} missing`);
    assert.strictEqual((text.match(/nation\/id=/g) || []).length, expected.length, 'no duplicates / no omissions');
    assert.ok(allEmbeds.some(e => e.data.fields.some(f => String(f.value).includes(`**${expected.length}**`))), 'count shown');
    console.log(`      ${expected.length} members -> ${messages.length} message(s), ${allEmbeds.length} embed(s)`);
  });

  await test('small result still fits in one message; zero and one eligible handled', async () => {
    let r = await runFind(8, { longNames: false, linked: false });
    assert.strictEqual(r.messages.length, 1);
    r = await runFind(1); assert.strictEqual(r.messages.length, 1);
    assert.ok(!(r.messages[0].embeds[1].data.title || '').includes('page'), 'no page title for one page');
    const db = await freshDb(); db.run(`INSERT INTO guilds (guild_id, alliance_id) VALUES ('g1', 1)`);
    world.nations = [nation({ id: 9000, nation_name: 'Attacker', alliance_id: 99, score: 1500 })];
    const out = [];
    await req('src/commands/military/counter.js').execute({ guildId: 'g1', user: { id: 'u' },
      options: { getSubcommand: () => 'find', getString: () => 'Attacker' }, deferReply: async () => {}, editReply: async m => out.push(m), followUp: async () => {} });
    assert.ok(JSON.stringify(out.at(-1).embeds[0].data).includes('No alliance members'));
  });

  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
