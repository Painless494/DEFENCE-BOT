// ============================================================
// src/utils/buttonPager.js
// One embed per page with ⏮ ◀ [n/N] ▶ ⏭ buttons (instead of a stack of embeds).
// Only the person who ran the command can turn pages; buttons are removed
// when the session ends.
// ============================================================

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } = require('discord.js');
const logger = require('./logger');

// pages: array of strings. renderPage(text, index, total) -> EmbedBuilder
// The interaction must already be deferred/replied (uses editReply).
async function sendPaged(interaction, pages, renderPage, { prefix = 'pg', timeMs = 14 * 60 * 1000 } = {}) {
  let current = 0;
  const last = pages.length - 1;
  const row = () => new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${prefix}_first`).setEmoji('⏮️').setStyle(ButtonStyle.Secondary).setDisabled(current === 0),
    new ButtonBuilder().setCustomId(`${prefix}_prev`).setEmoji('◀️').setLabel('Prev').setStyle(ButtonStyle.Primary).setDisabled(current === 0),
    new ButtonBuilder().setCustomId(`${prefix}_page`).setLabel(`${current + 1}/${pages.length}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
    new ButtonBuilder().setCustomId(`${prefix}_next`).setLabel('Next').setEmoji('▶️').setStyle(ButtonStyle.Primary).setDisabled(current === last),
    new ButtonBuilder().setCustomId(`${prefix}_last`).setEmoji('⏭️').setStyle(ButtonStyle.Secondary).setDisabled(current === last),
  );
  const view = () => ({ content: '', embeds: [renderPage(pages[current], current, pages.length)], components: pages.length > 1 ? [row()] : [] });

  const message = await interaction.editReply(view());
  if (pages.length <= 1 || !message?.createMessageComponentCollector) return;

  const collector = message.createMessageComponentCollector({ componentType: ComponentType.Button, time: timeMs });
  collector.on('collect', async btn => {
    try {
      if (btn.user.id !== interaction.user.id) {
        return btn.reply({ content: 'Only the person who ran this command can turn the pages — run it yourself to get your own copy.', flags: 64 });
      }
      const id = btn.customId.replace(`${prefix}_`, '');
      if (id === 'first') current = 0;
      else if (id === 'prev') current = Math.max(0, current - 1);
      else if (id === 'next') current = Math.min(last, current + 1);
      else if (id === 'last') current = last;
      await btn.update(view());
    } catch (err) { logger.error(`Pager error: ${err.message}`); }
  });
  collector.on('end', () => { interaction.editReply({ components: [] }).catch(() => {}); });
}

module.exports = { sendPaged };
