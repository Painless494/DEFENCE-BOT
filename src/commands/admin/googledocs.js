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
  '**Use your own Google account** (a free Gmail works; documents use your own Drive space):',
  '1. console.cloud.google.com → create a project → **APIs & Services → Library → Google Drive API → Enable**',
  '2. **OAuth consent screen** → External → fill in an app name and your email → Save. Then click **Publish app** (so it is "In production", not "Testing")',
  '3. **Credentials → Create credentials → OAuth client ID → Web application**. Under "Authorized redirect URIs" add `https://developers.google.com/oauthplayground`. Copy the **Client ID** and **Client secret**',
  '4. Open **developers.google.com/oauthplayground** → ⚙ (top right) → tick **Use your own OAuth credentials** → paste both. In the scope box type `https://www.googleapis.com/auth/drive.file` → **Authorize APIs** → sign in and Continue → **Exchange authorization code for tokens** → copy the **Refresh token**',
  '5. In Railway → Variables add `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REFRESH_TOKEN`, then run `/googledocs test`',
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
          `**Not set up yet** — ${d.reason}.\nUntil then the bot sends CSV files, exactly as before.\n\n**Setup (about 15 minutes, once):**\n${SETUP}`)] });
      }
      if (d.mode === 'oauth') {
        return interaction.reply({ flags: 64, embeds: [embed.setColor(0x2ecc71).setDescription('Connected using **your own Google account**. Run `/googledocs test` to confirm it works.').addFields(
          { name: 'Where documents go', value: `A folder called **${d.folderName}** in your Google Drive (the bot makes it automatically; it can only see files it created itself)` },
          { name: 'Sharing', value: d.sharing === 'anyone' ? 'Anyone with the link can **view** (the link is what you share in Discord)' : 'Private (only people you share each document with)' },
        )] });
      }
      return interaction.reply({ flags: 64, embeds: [embed.setColor(0xf1c40f).setDescription(
        'Connected using a **service account**. ⚠️ A service account has **no storage of its own**, so on a normal Google Drive it usually fails with "storage is full". If `/googledocs test` says that, switch to your own Google account:\n\n' + SETUP).addFields(
        { name: 'Service account', value: `\`${d.email}\`` },
        { name: 'Sharing', value: d.sharing === 'anyone' ? 'Anyone with the link can **view**' : 'Private' },
      )] });
    }

    // test
    if (!d.configured) {
      return interaction.reply({ flags: 64, content: `❌ Not set up — ${d.reason}.\n\n**Setup:**\n${SETUP}` });
    }
    await interaction.deferReply({ flags: 64 });
    const doc = await publishDoc('PW Defence Bot — connection test', () => testDoc({ serverName: interaction.guild?.name || 'Your server' }));
    if (!doc.ok) return interaction.editReply(`❌ Google said: **${doc.error}**\n\nRun \`/googledocs status\` to see the setup steps.`);
    return interaction.editReply({
      content: `✅ **Google Docs works.** A test document was created${doc.sharing === 'anyone' && !doc.shared ? ' (but could not be shared — check the sign-in was approved for Google Drive)' : ''}. Open it to check the formatting:`,
      components: [docLinkRow(doc.url, '📄 Open test document')],
    });
  },
};
