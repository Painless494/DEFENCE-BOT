// ============================================================
// src/commands/admin/googledocs.js
// /googledocs status | test   (admin)
// Checks the Google Docs connection and explains, in plain words, anything
// that still needs setting up. Documents the bot makes (blitz plans, enemy
// lists, war lists) are Google Docs once this works; until then the bot keeps
// sending CSV files, so nothing is lost.
// ============================================================

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const googleDocs = require('../../utils/googleDocs');
const { publishDoc, docLinkRow } = require('../../utils/docDelivery');
const { testDoc } = require('../../utils/docTemplates');

const SETUP = [
  '1. Google Cloud → create a project → enable **Google Drive API**',
  '2. IAM → Service Accounts → create one → **Keys → Add key → JSON**',
  '3. Make a Drive folder, **share it with the service account email as Editor**, copy the folder ID (the end of the folder URL)',
  '4. In Railway add: `GOOGLE_SERVICE_ACCOUNT_B64` (base64 of the JSON key) and `GOOGLE_DRIVE_FOLDER_ID`',
  '5. Redeploy, then run `/googledocs test`',
].join('\n');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('googledocs')
    .setDescription('(Admin) Check the Google Docs connection used for bot documents')
    .addSubcommand(sub => sub.setName('status').setDescription('Is Google Docs set up?'))
    .addSubcommand(sub => sub.setName('test').setDescription('Create a small test document and report any problem')),

  requiredRole: 'admin',

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const d = googleDocs.describe();

    if (sub === 'status') {
      const embed = new EmbedBuilder().setTitle('📄 Google Docs for bot documents').setTimestamp();
      if (!d.configured) {
        return interaction.reply({ flags: 64, embeds: [embed.setColor(0xf1c40f).setDescription(
          `**Not set up yet** — ${d.reason}.\nUntil then the bot sends CSV files, exactly as before.\n\n**Setup (about 10 minutes):**\n${SETUP}`)] });
      }
      return interaction.reply({ flags: 64, embeds: [embed.setColor(0x2ecc71).addFields(
        { name: 'Service account', value: `\`${d.email}\`` },
        { name: 'Drive folder', value: d.folderId ? `\`${d.folderId}\`` : 'Not set — documents go to the service account\'s own Drive (set `GOOGLE_DRIVE_FOLDER_ID` to keep them in a folder you can see)' },
        { name: 'Sharing', value: d.sharing === 'anyone' ? 'Anyone with the link can **view** (the link is what you share in Discord)' : 'Private (only people you share each document with)' },
      ).setDescription('Connected configuration found. Run `/googledocs test` to confirm it works.')] });
    }

    // test
    if (!d.configured) {
      return interaction.reply({ flags: 64, content: `❌ Not set up — ${d.reason}.\n\n**Setup:**\n${SETUP}` });
    }
    await interaction.deferReply({ flags: 64 });
    const doc = await publishDoc('PW Defence Bot — connection test', () => testDoc({ serverName: interaction.guild?.name || 'Your server' }));
    if (!doc.ok) return interaction.editReply(`❌ Google said: **${doc.error}**\n\nRun \`/googledocs status\` to review the setup steps.`);
    return interaction.editReply({
      content: `✅ **Google Docs works.** A test document was created${doc.shared ? '' : ' (but could not be shared — check GOOGLE_DOC_SHARING and the folder permissions)'}. Open it to check the formatting:`,
      components: [docLinkRow(doc.url, '📄 Open test document')],
    });
  },
};
