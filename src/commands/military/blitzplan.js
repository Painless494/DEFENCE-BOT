// ============================================================
// src/commands/military/blitzplan.js
//
//   /blitzplan generate  — the bot's smart plan, SAVED as an editable draft
//   /blitzplan view      — browse the draft (by target or by attacker), with page buttons
//   /blitzplan move | add | remove | swap — edit the draft (war range + slot rules enforced)
//   /blitzplan export    — CSV of the draft as it is now
//   /blitzplan convert   — turn the (edited) draft into a blitz operation,
//                          assignments, planned WAR ROOMS for every target and,
//                          optionally, a DM to each attacker
// ============================================================

const { SlashCommandBuilder, EmbedBuilder, AttachmentBuilder } = require('discord.js');
const { queryOne, run } = require('../../utils/database');
const { resolveAlliance, getAllianceMembers } = require('../../utils/pwApi');
const { planBlitz } = require('../../systems/military/blitzPlanner');
const { buildNationToDiscordMap } = require('../../utils/nationLink');
const store = require('../../systems/military/blitzPlanStore');
const { createPlannedWarRoom } = require('../../systems/military/warRoomManager');
const { overflowIds } = require('../../systems/military/warRoomCategories');
const { syncGuildLinks } = require('../../systems/links/autoLink');
const { sendPaged } = require('../../utils/buttonPager');
const { paginateLines } = require('../../utils/embedPaging');
const logger = require('../../utils/logger');
const {
  fmt, buildByTargetCsv, buildByMemberCsv, buildTargetCards, paginate, describeProblems,
} = require('../../systems/military/blitzFormat');

// Options used when a plan has to be (re)generated
function addPlanOptions(sub) {
  return sub
    .addIntegerOption(opt =>
      opt.setName('attackers')
        .setDescription('Attackers to assign per enemy member (default: 3)')
        .addChoices(
          { name: '1 attacker per target', value: 1 },
          { name: '2 attackers per target', value: 2 },
          { name: '3 attackers per target (recommended)', value: 3 },
        )
    )
    .addIntegerOption(opt =>
      opt.setName('max_per_member')
        .setDescription('Most enemies any one of our members may be given (default: all their open slots)')
        .setMinValue(1).setMaxValue(5)
    )
    .addBooleanOption(opt =>
      opt.setName('include_beige')
        .setDescription('Also plan for enemies currently in beige (default: no — they cannot be declared on yet)')
    );
}

const planOpts = interaction => ({
  attackers:    interaction.options.getInteger('attackers') || 3,
  maxPerMember: interaction.options.getInteger('max_per_member') || 5,
  includeBeige: interaction.options.getBoolean('include_beige') ?? false,
});

const enemyOpt = o => o.setName('enemy').setDescription('Which draft (enemy alliance). Blank = your most recent draft');
const attackerOpt = (o, d = 'Attacker — one of our members (name or nation ID)') => o.setName('attacker').setDescription(d).setRequired(true);

// ── Name / ID lookups ────────────────────────────────────────
// id, P&W link, exact name, or a unique part of a name
function pickByInput(list, input, nameOf, idOf, what) {
  const q = String(input).trim();
  const id = (/id=(\d+)/i.exec(q) || /^(\d+)$/.exec(q))?.[1];
  if (id) {
    const hit = list.find(x => String(idOf(x)) === id);
    return hit ? { item: hit } : { error: `No ${what} with ID ${id} here.` };
  }
  const lower = q.toLowerCase();
  const exact = list.filter(x => nameOf(x).toLowerCase() === lower);
  if (exact.length === 1) return { item: exact[0] };
  const part = list.filter(x => nameOf(x).toLowerCase().includes(lower));
  if (part.length === 1) return { item: part[0] };
  if (part.length > 1) return { error: `"${q}" matches several ${what}s: ${part.slice(0, 6).map(nameOf).join(', ')}${part.length > 6 ? '…' : ''} — use the nation ID.` };
  return { error: `No ${what} matching "${q}".` };
}

const planAttackers = pairs => [...new Map(pairs.map(p => [p.attacker_id, { id: p.attacker_id, nation_name: p.attacker_name, score: p.attacker_score, num_cities: p.attacker_cities }])).values()];
const planTargets = pairs => [...new Map(pairs.map(p => [p.target_id, { id: p.target_id, nation_name: p.target_name, score: p.target_score, num_cities: p.target_cities }])).values()];

// An attacker: from the plan, otherwise any member of OUR alliance
async function resolveAttacker(ourAllianceId, pairs, input) {
  const inPlan = pickByInput(planAttackers(pairs), input, x => x.nation_name, x => x.id, 'attacker');
  if (inPlan.item) return inPlan;
  const members = await getAllianceMembers(ourAllianceId);
  const r = pickByInput(members, input, x => x.nation_name, x => x.id, 'member of our alliance');
  if (r.error) return { error: inPlan.error && /several/.test(inPlan.error) ? inPlan.error : r.error };
  if ((Number(r.item.vacation_mode_turns) || 0) > 0) return { error: `${r.item.nation_name} is in vacation mode.` };
  return r;
}

// A target: from the plan, otherwise any member of the ENEMY alliance
async function resolveTarget(plan, pairs, input) {
  const inPlan = pickByInput(planTargets(pairs), input, x => x.nation_name, x => x.id, 'target');
  if (inPlan.item) return inPlan;
  const members = await getAllianceMembers(plan.enemy_alliance_id);
  const r = pickByInput(members, input, x => x.nation_name, x => x.id, `member of ${plan.enemy_alliance_name || 'the enemy alliance'}`);
  if (r.error) return { error: inPlan.error && /several/.test(inPlan.error) ? inPlan.error : r.error };
  if ((Number(r.item.vacation_mode_turns) || 0) > 0) return { error: `${r.item.nation_name} is in vacation mode.` };
  return r;
}

// Which draft is being edited
async function loadDraft(interaction, enemyInput) {
  let enemyId = null;
  if (enemyInput) {
    const enemy = await resolveAlliance(enemyInput);
    if (!enemy) return { error: `Could not find alliance **"${enemyInput}"**.` };
    enemyId = enemy.id;
  }
  const draft = store.getDraft(interaction.guildId, enemyId);
  if (!draft) return { error: 'There is no saved blitz plan to work with. Run `/blitzplan generate` first.' };
  return { draft };
}

// "which of their targets?" when an attacker has more than one
function pickAttackerTarget(pairs, attackerId, fromInput) {
  const mine = pairs.filter(p => String(p.attacker_id) === String(attackerId));
  if (mine.length === 0) return { error: 'That attacker is not in the plan.' };
  if (!fromInput) {
    if (mine.length === 1) return { pair: mine[0] };
    return { error: `They have ${mine.length} targets (${mine.map(p => p.target_name).join(', ')}) — say which with the \`from\` option.` };
  }
  const r = pickByInput(mine, fromInput, p => p.target_name, p => p.target_id, 'target of theirs');
  return r.error ? { error: r.error } : { pair: r.item };
}

// ── Rendering the draft ──────────────────────────────────────
const sc = n => Math.round(Number(n) || 0).toLocaleString();
function renderTargetEntries(pairs, discordMap) {
  return store.groupByTarget(pairs).map((g, i) => {
    const lines = g.attackers.map((a, j) => {
      const linked = discordMap.get(a.id) || discordMap.get(String(a.id));
      return `${j === g.attackers.length - 1 ? '└' : '├'} ${a.source === 'manual' ? '✏️ ' : ''}**${a.name}** · 🏙️ ${a.cities} · ⭐ ${sc(a.score)}${linked ? ` <@${linked}>` : ' ⚠️ not linked'}`;
    });
    return `**${g.target.order + 1}. [${g.target.name}](https://politicsandwar.com/nation/id=${g.target.id})** · 🏙️ ${g.target.cities} · ⭐ ${sc(g.target.score)} · ${g.attackers.length}/${store.MAX_ATTACKERS_PER_TARGET}\n${lines.join('\n')}`;
  });
}
function renderMemberEntries(pairs, discordMap) {
  return store.groupByAttacker(pairs).map(g => {
    const linked = discordMap.get(g.attacker.id) || discordMap.get(String(g.attacker.id));
    const lines = g.targets.map((t, j) => `${j === g.targets.length - 1 ? '└' : '├'} ${t.source === 'manual' ? '✏️ ' : ''}${t.name} · 🏙️ ${t.cities} · ⭐ ${sc(t.score)}`);
    return `**${g.attacker.name}** · 🏙️ ${g.attacker.cities} · ⭐ ${sc(g.attacker.score)}${linked ? ` <@${linked}>` : ' ⚠️ not linked'} — ${g.targets.length} target(s)\n${lines.join('\n')}`;
  });
}

// What changed, shown after every edit
function editEmbed(title, plan, pairs, targetIds) {
  const s = store.summarize(pairs);
  const groups = store.groupByTarget(pairs).filter(g => targetIds.some(id => String(id) === String(g.target.id)));
  return new EmbedBuilder().setTitle(title).setColor(0x3498db)
    .setDescription(groups.map(g => `**${g.target.name}** now: ${g.attackers.map(a => a.name).join(', ') || '_nobody_'}`).join('\n') || '_target now has no attackers_')
    .setFooter({ text: `Draft #${plan.id} vs ${plan.enemy_alliance_name} · ${s.assignments} assignments · ${s.targets} targets · ${s.manual} hand-edited · /blitzplan view to review` });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('blitzplan')
    .setDescription('Smart blitz planning: generate a plan, edit it, then convert it into assignments and war rooms')

    .addSubcommand(sub => addPlanOptions(
      sub.setName('generate')
        .setDescription('Generate a blitz plan against an enemy alliance (saved as an editable draft)')
        .addStringOption(opt =>
          opt.setName('enemy').setDescription('Enemy alliance name, ID, or P&W link').setRequired(true)
        )
        .addStringOption(opt =>
          opt.setName('output')
            .setDescription('How to show the plan')
            .addChoices(
              { name: '📊 Summary + CSV files (default)', value: 'csv' },
              { name: '📋 Summary + CSV + target cards in Discord', value: 'embed' },
            )
        )
    ))

    .addSubcommand(sub => sub.setName('view')
      .setDescription('Browse the draft plan (use the buttons to turn pages)')
      .addStringOption(enemyOpt)
      .addStringOption(o => o.setName('by').setDescription('Group by').addChoices(
        { name: 'Enemy target (default)', value: 'target' }, { name: 'Our attacker', value: 'member' })))

    .addSubcommand(sub => sub.setName('move')
      .setDescription('Move an attacker to a different enemy')
      .addStringOption(o => attackerOpt(o))
      .addStringOption(o => o.setName('to').setDescription('New target — enemy nation name or ID').setRequired(true))
      .addStringOption(o => o.setName('from').setDescription('Which current target (only needed if they have several)'))
      .addStringOption(enemyOpt))

    .addSubcommand(sub => sub.setName('add')
      .setDescription('Add an attacker to an enemy target')
      .addStringOption(o => attackerOpt(o))
      .addStringOption(o => o.setName('target').setDescription('Enemy nation name or ID').setRequired(true))
      .addStringOption(enemyOpt))

    .addSubcommand(sub => sub.setName('remove')
      .setDescription('Take an attacker off a target')
      .addStringOption(o => attackerOpt(o))
      .addStringOption(o => o.setName('target').setDescription('Which target (only needed if they have several)'))
      .addStringOption(enemyOpt))

    .addSubcommand(sub => sub.setName('swap')
      .setDescription('Two attackers trade targets')
      .addStringOption(o => attackerOpt(o, 'First attacker'))
      .addStringOption(o => o.setName('with').setDescription('Second attacker').setRequired(true))
      .addStringOption(enemyOpt))

    .addSubcommand(sub => sub.setName('export')
      .setDescription('Download the draft as it is now (CSV)')
      .addStringOption(enemyOpt))

    .addSubcommand(sub => addPlanOptions(
      sub.setName('convert')
        .setDescription('Turn the (edited) draft into assignments + planned war rooms for every target')
        .addStringOption(opt =>
          opt.setName('blitz_name').setDescription('Name for this blitz e.g. "Operation Sunrise"').setRequired(true)
        )
        .addStringOption(enemyOpt)
        .addStringOption(opt =>
          opt.setName('launch_time').setDescription('Launch time UTC e.g. 2026-06-30 18:00 (optional)')
        )
        .addBooleanOption(opt =>
          opt.setName('war_rooms').setDescription('Create a planned war room for every target (default: yes)')
        )
        .addBooleanOption(opt =>
          opt.setName('dm_attackers').setDescription('Also DM each attacker their targets (default: no)')
        )
    )),

  requiredRole: 'military',

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    const guildRow = queryOne('SELECT alliance_id FROM guilds WHERE guild_id = ?', [interaction.guildId]);
    if (!guildRow?.alliance_id) {
      return interaction.reply({ content: '❌ No alliance configured. Use `/config alliance` first.', flags: 64 });
    }

    // ── GENERATE ─────────────────────────────────────────────
    if (sub === 'generate') {
      await interaction.deferReply();
      const enemyInput = interaction.options.getString('enemy');
      const output     = interaction.options.getString('output') || 'csv';
      const o          = planOpts(interaction);

      await interaction.editReply(`🔍 Looking up **${enemyInput}**...`);
      const enemy = await resolveAlliance(enemyInput);
      if (!enemy) {
        return interaction.editReply(`❌ Could not find alliance **"${enemyInput}"**. Try name, ID, or P&W link.`);
      }

      await interaction.editReply(`⏳ Planning the blitz against **${enemy.name}**...`);
      let plan;
      try {
        plan = await planBlitz(interaction.guildId, guildRow.alliance_id, enemy.id, o.attackers,
          { maxPerMember: o.maxPerMember, includeBeige: o.includeBeige });
      } catch (err) {
        return interaction.editReply(`❌ Failed to generate plan: ${err.message}`);
      }

      if (plan.ourMemberCount === 0) {
        return interaction.editReply('❌ None of our members are available to attack (all on vacation, inactive, out of slots, or without military).');
      }
      if (plan.totalTargets === 0) {
        return interaction.editReply(`❌ **${enemy.name}** has no members that can be targeted right now (vacation, beige, or already triple-slotted).`);
      }

      // Save the plan as an editable DRAFT (move / add / remove / swap, then convert)
      const planId = store.saveDraft(interaction.guildId, { id: enemy.id, name: enemy.name }, plan, interaction.user.id);

      const discordMap = buildNationToDiscordMap(interaction.guildId);
      const ls  = plan.loadStats;
      const exc = {};
      plan.excludedMembers.forEach(e => { exc[e.reason] = (exc[e.reason] || 0) + 1; });
      const skip = {};
      plan.skippedTargets.forEach(s => { const k = s.reason.replace(/\s*\(.*\)/, ''); skip[k] = (skip[k] || 0) + 1; });
      const list = obj => Object.entries(obj).map(([k, v]) => `${k}: **${v}**`).join(' · ') || 'none';

      const color = plan.coverage >= 90 ? 0x2ecc71 : plan.coverage >= 70 ? 0xf1c40f : plan.coverage >= 50 ? 0xe67e22 : 0xe74c3c;

      const summary = new EmbedBuilder()
        .setTitle(`💥 Blitz Plan — vs ${enemy.name}`)
        .setColor(color)
        .setDescription(
          `**${plan.attackersPerTarget} attacker(s) per enemy** · enemies ranked by threat (most dangerous first) · ` +
          `strongest members go to the most dangerous enemies.\n` +
          `📏 War range rule applied: targets must be **75%–250%** of the attacker's score.`
        )
        .addFields(
          {
            name: '🎯 Coverage',
            value:
              `Enemies with at least one attacker: **${plan.coveredCount} / ${plan.totalTargets}** (${plan.coverageAny}%)\n` +
              `Fully staffed: **${plan.fullySlottedCount} / ${plan.totalTargets}** (${plan.coverage}%)\n` +
              `Total assignments: **${plan.totalAssignments}**`,
          },
          {
            name: '⚖️ How evenly the work is spread',
            value:
              `Members used: **${ls.used} / ${plan.ourMemberCount}** · idle: **${ls.idle}**\n` +
              `Average targets per used member: **${ls.avgUsed.toFixed(1)}** · busiest member: **${ls.max}**`,
          },
          {
            name: '👥 Our side',
            value: `Available attackers: **${plan.ourMemberCount}**\nExcluded — ${list(exc)}`.slice(0, 1020),
            inline: true,
          },
          {
            name: '⚔️ Enemy side',
            value: `Targetable: **${plan.totalTargets}**\nNot planned — ${list(skip)}`.slice(0, 1020),
            inline: true,
          },
        )
        .setTimestamp();

      if (plan.unmatched.length > 0) {
        summary.addFields({
          name: `⚠️ Enemies without a full team (${plan.unmatched.length})`,
          value: describeProblems(plan, 5).slice(0, 1020),
        });
      }
      summary.setFooter({
        text: `Saved as draft #${planId} · Edit it: /blitzplan view · move · add · remove · swap · Then: /blitzplan convert blitz_name:"Operation X"`.slice(0, 2000),
      });

      const safe = (enemy.name || 'enemy').replace(/[^a-z0-9]/gi, '_').slice(0, 40);
      const files = [
        new AttachmentBuilder(Buffer.from(buildByTargetCsv(plan, discordMap), 'utf8'), { name: `blitz_${safe}_by_target.csv` }),
        new AttachmentBuilder(Buffer.from(buildByMemberCsv(plan, discordMap), 'utf8'), { name: `blitz_${safe}_by_member.csv` }),
      ];

      await interaction.editReply({ content: '', embeds: [summary], files });

      // ── Target cards in Discord (full military for both sides) ──
      if (output === 'embed') {
        const { pages, hidden } = paginate(buildTargetCards(plan, discordMap), 3800, 8);
        for (let i = 0; i < pages.length; i++) {
          const card = new EmbedBuilder()
            .setTitle(i === 0 ? `📋 Blitz Plan vs ${enemy.name} — target cards` : `📋 Blitz Plan (page ${i + 1}/${pages.length})`)
            .setColor(color)
            .setDescription(pages[i])
            .setFooter({
              text: `👮 soldiers 🚗 tanks ✈️ aircraft 🚢 ships 🚀 missiles ☢️ nukes` +
                    (i === pages.length - 1 && hidden > 0 ? ` · ${hidden} more target(s) in the CSV` : ` · page ${i + 1}/${pages.length}`),
            });
          await interaction.followUp({ embeds: [card] });
        }
      }
      return;
    }

    // ── VIEW ─────────────────────────────────────────────────
    if (sub === 'view') {
      await interaction.deferReply();
      const r = await loadDraft(interaction, interaction.options.getString('enemy'));
      if (r.error) return interaction.editReply(r.error);
      const { plan, pairs } = r.draft;
      if (pairs.length === 0) return interaction.editReply('📋 The draft has no assignments left.');

      const by = interaction.options.getString('by') || 'target';
      const discordMap = buildNationToDiscordMap(interaction.guildId);
      const entries = by === 'member' ? renderMemberEntries(pairs, discordMap) : renderTargetEntries(pairs, discordMap);
      const pages = paginateLines(entries, 2800, '\n\n');
      const s = store.summarize(pairs);
      const unlinked = planAttackers(pairs).filter(a => !(discordMap.get(a.id) || discordMap.get(String(a.id)))).length;

      return sendPaged(interaction, pages, (text, i, total) => new EmbedBuilder()
        .setTitle(`📋 Blitz Plan #${plan.id} vs ${plan.enemy_alliance_name} — draft${total > 1 ? ` (page ${i + 1}/${total})` : ''}`)
        .setColor(0x3498db)
        .setDescription(text)
        .setFooter({ text: `${s.targets} targets · ${s.assignments} assignments · ${s.attackers} attackers${s.manual ? ` · ✏️ ${s.manual} hand-edited` : ''}${unlinked ? ` · ⚠️ ${unlinked} not linked` : ''} · Edit: move/add/remove/swap → convert` }),
      { prefix: 'bpview' });
    }

    // ── EXPORT ───────────────────────────────────────────────
    if (sub === 'export') {
      await interaction.deferReply();
      const r = await loadDraft(interaction, interaction.options.getString('enemy'));
      if (r.error) return interaction.editReply(r.error);
      const { plan, pairs } = r.draft;
      const discordMap = buildNationToDiscordMap(interaction.guildId);
      const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const byTarget = ['Target,Target ID,Target Score,Target Cities,Attacker,Attacker ID,Attacker Score,Attacker Cities,Discord ID,Edited'];
      for (const p of pairs) byTarget.push([esc(p.target_name), p.target_id, Math.round(p.target_score), p.target_cities, esc(p.attacker_name), p.attacker_id,
        Math.round(p.attacker_score), p.attacker_cities, discordMap.get(p.attacker_id) || '', p.source === 'manual' ? 'yes' : ''].join(','));
      const safe = (plan.enemy_alliance_name || 'enemy').replace(/[^a-z0-9]/gi, '_').slice(0, 40);
      return interaction.editReply({ content: `📄 Draft #${plan.id} vs **${plan.enemy_alliance_name}** — ${pairs.length} assignments (including your edits).`,
        files: [new AttachmentBuilder(Buffer.from(byTarget.join('\n'), 'utf8'), { name: `blitz_${safe}_draft.csv` })] });
    }

    // ── EDITS: move / add / remove / swap ────────────────────
    if (['move', 'add', 'remove', 'swap'].includes(sub)) {
      await interaction.deferReply();
      const r = await loadDraft(interaction, interaction.options.getString('enemy'));
      if (r.error) return interaction.editReply(r.error);
      const { plan } = r.draft;
      const pairs = r.draft.pairs;
      const fail = msg => interaction.editReply(`❌ ${msg}`);
      const done = (title, ids) => interaction.editReply({ content: '', embeds: [editEmbed(title, plan, store.getPairs(plan.id), ids)] });

      try {
        if (sub === 'swap') {
          const a = pickByInput(planAttackers(pairs), interaction.options.getString('attacker'), x => x.nation_name, x => x.id, 'attacker in the plan');
          const b = pickByInput(planAttackers(pairs), interaction.options.getString('with'), x => x.nation_name, x => x.id, 'attacker in the plan');
          if (a.error || b.error) return fail(a.error || b.error);
          const ta = pairs.find(p => p.attacker_id === a.item.id)?.target_id, tb = pairs.find(p => p.attacker_id === b.item.id)?.target_id;
          const res = store.swapAttackers(plan.id, a.item.id, b.item.id);
          return res.ok ? done(`🔄 Swapped ${a.item.nation_name} ↔ ${b.item.nation_name}`, [ta, tb]) : fail(res.error);
        }

        const att = await resolveAttacker(guildRow.alliance_id, pairs, interaction.options.getString('attacker'));
        if (att.error) return fail(att.error);
        const attacker = att.item;

        if (sub === 'add') {
          const tgt = await resolveTarget(plan, pairs, interaction.options.getString('target'));
          if (tgt.error) return fail(tgt.error);
          const res = store.addPair(plan.id, tgt.item, attacker);
          return res.ok ? done(`➕ Added ${attacker.nation_name} → ${tgt.item.nation_name}`, [tgt.item.id]) : fail(res.error);
        }

        if (sub === 'remove') {
          const pick = pickAttackerTarget(pairs, attacker.id, interaction.options.getString('target'));
          if (pick.error) return fail(pick.error);
          const res = store.removePair(plan.id, pick.pair.target_id, attacker.id);
          return res.ok ? done(`➖ Removed ${attacker.nation_name} from ${pick.pair.target_name}`, [pick.pair.target_id]) : fail(res.error);
        }

        if (sub === 'move') {
          const pick = pickAttackerTarget(pairs, attacker.id, interaction.options.getString('from'));
          if (pick.error) return fail(pick.error);
          const tgt = await resolveTarget(plan, pairs, interaction.options.getString('to'));
          if (tgt.error) return fail(tgt.error);
          const res = store.movePair(plan.id, attacker.id, pick.pair.target_id, tgt.item);
          return res.ok ? done(`↪️ Moved ${attacker.nation_name}: ${pick.pair.target_name} → ${tgt.item.nation_name}`, [pick.pair.target_id, tgt.item.id]) : fail(res.error);
        }
      } catch (err) {
        logger.error(`/blitzplan ${sub} error: ${err.message}`);
        return fail(`Something went wrong: ${err.message}`);
      }
    }

    // ── CONVERT ──────────────────────────────────────────────
    if (sub === 'convert') {
      await interaction.deferReply();
      const blitzName   = interaction.options.getString('blitz_name');
      const enemyInput  = interaction.options.getString('enemy');
      const launchStr   = interaction.options.getString('launch_time') || null;
      const wantRooms   = interaction.options.getBoolean('war_rooms') ?? true;
      const wantDms     = interaction.options.getBoolean('dm_attackers') ?? false;
      const o           = planOpts(interaction);

      // 1) the plan to convert: the saved (possibly edited) draft
      let enemyId = null;
      if (enemyInput) {
        const e = await resolveAlliance(enemyInput);
        if (!e) return interaction.editReply(`❌ Could not find **"${enemyInput}"**.`);
        enemyId = e.id;
      }
      let draft = store.getDraft(interaction.guildId, enemyId);
      if (!draft) {
        if (!enemyInput) return interaction.editReply('❌ There is no saved plan to convert. Run `/blitzplan generate` first (or give the `enemy` option to plan and convert in one go).');
        await interaction.editReply(`⏳ No saved plan — planning against **${enemyInput}** first...`);
        const enemy = await resolveAlliance(enemyInput);
        try {
          const plan = await planBlitz(interaction.guildId, guildRow.alliance_id, enemy.id, o.attackers, { maxPerMember: o.maxPerMember, includeBeige: o.includeBeige });
          if (plan.totalAssignments === 0) return interaction.editReply('❌ The plan has no assignments (nobody available or nobody in range).');
          store.saveDraft(interaction.guildId, { id: enemy.id, name: enemy.name }, plan, interaction.user.id);
        } catch (err) { return interaction.editReply(`❌ Failed to generate plan: ${err.message}`); }
        draft = store.getDraft(interaction.guildId, enemy.id);
      }
      const { plan: planRow, pairs } = draft;
      if (pairs.length === 0) return interaction.editReply('❌ The draft has no assignments left to create.');

      // 2) link as many attackers as possible (nation pages -> Discord), best effort
      await interaction.editReply('🔗 Matching attackers to Discord accounts...');
      try { await Promise.race([syncGuildLinks(interaction.client, interaction.guildId), new Promise(res => setTimeout(res, 25000))]); }
      catch (err) { logger.warn(`/blitzplan convert: auto-link failed: ${err.message}`); }
      const discordMap = buildNationToDiscordMap(interaction.guildId);
      const didOf = id => discordMap.get(id) || discordMap.get(String(id)) || null;

      let launchTime = null;
      if (launchStr) {
        const parsed = new Date(launchStr + ' UTC');
        if (!isNaN(parsed.getTime())) launchTime = parsed.toISOString();
      }
      const s = store.summarize(pairs);

      // 3) the blitz operation (active, so /blitz ping, ready and list work)
      run(
        `INSERT INTO blitz_operations (guild_id, name, description, launch_time, created_by, status)
         VALUES (?, ?, ?, ?, ?, 'active')`,
        [interaction.guildId, blitzName, `From blitz plan #${planRow.id} vs ${planRow.enemy_alliance_name} | ${s.assignments} assignments`,
         launchTime || '', interaction.user.id]   // launch_time is NOT NULL in the table: '' = not set
      );
      const blitzId = queryOne('SELECT id FROM blitz_operations WHERE guild_id = ? ORDER BY id DESC LIMIT 1', [interaction.guildId])?.id;

      // 4) assignments
      const expiresAt = launchTime
        ? new Date(new Date(launchTime).getTime() + 2 * 60 * 60 * 1000).toISOString()
        : new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const unlinked = new Map();
      for (const p of pairs) {
        const did = didOf(p.attacker_id);
        if (!did) unlinked.set(p.attacker_id, p.attacker_name);
        run(
          `INSERT INTO target_assignments
           (guild_id, target_nation_id, target_nation_name, assigned_to_discord_id, assigned_by_discord_id, status, priority, notes, expires_at)
           VALUES (?, ?, ?, ?, ?, 'assigned', 'high', ?, ?)`,
          [interaction.guildId, p.target_id, p.target_name, did || interaction.user.id, interaction.user.id,
           `[Blitz: ${blitzName}] Attacker: ${p.attacker_name} (P&W ID: ${p.attacker_id})${did ? '' : ' — NOT LINKED, reassign manually'}`, expiresAt]);
      }

      // 5) planned war rooms (one per target; categories overflow automatically)
      const rooms = { created: 0, merged: 0, failed: 0, note: null };
      const roomOf = new Map();            // target id -> channel id
      const categoriesBefore = overflowIds(interaction.guildId).length;
      if (wantRooms) {
        const groups = store.groupByTarget(pairs);
        for (let i = 0; i < groups.length; i++) {
          if (i % 3 === 0) await interaction.editReply(`🏗️ Creating war rooms... ${i}/${groups.length}`).catch(() => {});
          const g = groups[i];
          try {
            const res = await createPlannedWarRoom(interaction.client, interaction.guild, interaction.guildId,
              { id: g.target.id, nation_name: g.target.name, alliance: { name: planRow.enemy_alliance_name } },
              g.attackers.map(a => ({ nationId: a.id, nationName: a.name, discordUserId: didOf(a.id) })));
            if (res.error) {
              rooms.failed++;
              if (!rooms.note) rooms.note = res.error;
              if (/No war room category/.test(res.error) || /channel limit/.test(res.error)) { rooms.failed += groups.length - i - 1; break; }
            } else {
              (res.merged ? rooms.merged++ : rooms.created++);
              roomOf.set(g.target.id, res.channel_id);
            }
          } catch (err) {
            rooms.failed++;
            if (!rooms.note) rooms.note = err.message;
            logger.error(`/blitzplan convert: war room for ${g.target.name} failed: ${err.message}`);
          }
        }
      }
      const extraCategories = overflowIds(interaction.guildId).length - categoriesBefore;

      // 6) optional DMs (one per attacker, listing all their targets; no buttons)
      const dm = { sent: 0, failed: 0 };
      if (wantDms) {
        const launchTs = launchTime ? Math.floor(new Date(launchTime).getTime() / 1000) : null;
        for (const m of store.groupByAttacker(pairs)) {
          const did = didOf(m.attacker.id);
          if (!did) continue;
          try {
            const user = await interaction.client.users.fetch(did);
            await user.send({ embeds: [new EmbedBuilder()
              .setTitle(`⚔️ Blitz assignment — ${blitzName}`).setColor(0xe74c3c)
              .setDescription(`Your attacker nation: **${m.attacker.name}**\nTargets:\n` + m.targets.map(t =>
                `• [${t.name}](https://politicsandwar.com/nation/id=${t.id}) · 🏙️ ${t.cities} · ⭐ ${sc(t.score)}${roomOf.get(t.id) ? ` — war room <#${roomOf.get(t.id)}>` : ''}`).join('\n'))
              .addFields({ name: '⏰ Launch', value: launchTs ? `<t:${launchTs}:F> (<t:${launchTs}:R>)` : 'Not set yet — watch for the ping' })
              .setFooter({ text: 'Your assignment is marked accepted automatically when you declare on the target.' })] });
            dm.sent++;
          } catch { dm.failed++; }
        }
      }

      store.markConverted(planRow.id, blitzId);

      // 7) the summary (says exactly what happened)
      const launchTs = launchTime ? Math.floor(new Date(launchTime).getTime() / 1000) : null;
      const roomLine = !wantRooms ? 'Skipped (`war_rooms:false`).'
        : rooms.note && rooms.created + rooms.merged === 0 ? `❌ None created — ${rooms.note}`
        : `✅ **${rooms.created}** created${rooms.merged ? ` · ${rooms.merged} added to existing rooms` : ''}${rooms.failed ? ` · ⚠️ ${rooms.failed} failed${rooms.note ? ` (${rooms.note})` : ''}` : ''}` +
          `${extraCategories > 0 ? `\n📁 ${extraCategories} extra war-room categor${extraCategories === 1 ? 'y was' : 'ies were'} created automatically (50 channels each).` : ''}`;
      const embed = new EmbedBuilder()
        .setTitle(`💥 Blitz Created — ${blitzName}`)
        .setColor(0xe74c3c)
        .setDescription(
          `Converted draft **#${planRow.id}** vs **${planRow.enemy_alliance_name}** (including your edits).\n` +
          'Attackers are @mentioned in their target\'s war room, and each assignment is marked accepted by the bot when the attacker declares.')
        .addFields(
          { name: '🆔 Blitz ID', value: `#${blitzId}`, inline: true },
          { name: '🎯 Targets · Attackers', value: `${s.targets} · ${s.attackers}`, inline: true },
          { name: '📋 Assignments created', value: `${pairs.length}`, inline: true },
          { name: '🏠 War rooms', value: roomLine.slice(0, 1020) },
          { name: '📨 DMs to attackers', value: wantDms ? `✅ ${dm.sent} sent${dm.failed ? ` · ${dm.failed} could not be reached` : ''}` : 'Off (use `dm_attackers:true` to send them)', inline: true },
          { name: '⏰ Launch time', value: launchTs ? `<t:${launchTs}:F> (<t:${launchTs}:R>)` : 'Not set — use `/blitz ping` when ready', inline: true },
        )
        .setFooter({ text: `/blitz view ${blitzId} · /blitz ping ${blitzId} to alert members · /assign list` })
        .setTimestamp();
      if (unlinked.size > 0) {
        embed.addFields({
          name: `⚠️ ${unlinked.size} attacker(s) not linked to a Discord account`,
          value: ([...unlinked.values()].slice(0, 12).map(n => `• ${n}`).join('\n') +
            (unlinked.size > 12 ? `\n_...and ${unlinked.size - 12} more_` : '') +
            '\nThey can\'t be mentioned in their war room. Their nation page needs their Discord username (links are automatic), or use `/link set`.').slice(0, 1020),
        });
      }
      return interaction.editReply({ content: '', embeds: [embed] });
    }
  },
};
