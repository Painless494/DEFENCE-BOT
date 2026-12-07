// ============================================================
// src/utils/docDelivery.js
// Shared glue between a command and Google Docs:
//   const doc = await publishDoc('Title', () => someDocHtml(...));
//   doc.ok            -> doc.url is the link (show it with docLinkRow / docField)
//   doc.notConfigured -> Google isn't set up: use the old CSV file, say nothing
//   otherwise         -> Google failed: use the CSV and show doc.error
// A document problem can therefore never break the command that asked for it.
// ============================================================

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const googleDocs = require('./googleDocs');
const logger = require('./logger');

async function publishDoc(title, buildHtml) {
  if (!googleDocs.isConfigured()) return { ok: false, notConfigured: true };
  let html;
  try { html = buildHtml(); }
  catch (err) { logger.error(`Document template error (${title}): ${err.stack || err.message}`); return { ok: false, error: 'the document could not be built' }; }
  return googleDocs.createDocFromHtml(title, html);
}

// A "📄 Open Google Doc" link button
const docLinkRow = (url, label = '📄 Open Google Doc') => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url));

// Embed field describing the outcome (null when nothing to say)
function docField(doc, { fallback = 'CSV file attached instead.' } = {}) {
  if (doc.ok) {
    return { name: '📄 Google Doc', value: `[**Open the document**](${doc.url})` + (doc.sharing === 'anyone' && !doc.shared ? '\n⚠️ Created, but sharing failed — open it from the Drive folder and share it, or check the folder permissions.' : '') };
  }
  if (doc.notConfigured) return null;
  return { name: '⚠️ Google Doc unavailable', value: `${String(doc.error).slice(0, 900)}\n${fallback}` };
}

module.exports = { publishDoc, docLinkRow, docField };
