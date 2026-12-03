// ============================================================
// src/utils/embedPaging.js
// Helpers to show long lists in Discord embeds without ever hitting the
// API limits that make a reply fail:
//   - description         <= 4096 chars   (we stay well under)
//   - ALL embeds in ONE message combined <= 6000 chars, max 10 embeds
// ============================================================

const DESC_SAFE_LIMIT = 2800;      // per list embed; two fit in one 6000-char message (hard limit is 4096)
const MESSAGE_SAFE_LIMIT = 5800;   // all embeds of one message (hard limit is 6000)
const MAX_EMBEDS_PER_MESSAGE = 10;

// Total characters Discord counts toward the 6000 cap
function embedLength(embed) {
  const d = embed.data || (embed.toJSON ? embed.toJSON() : embed) || {};
  let n = (d.title || '').length + (d.description || '').length +
          (d.footer?.text || '').length + (d.author?.name || '').length;
  for (const f of d.fields || []) n += (f.name || '').length + (f.value || '').length;
  return n;
}

// Splits entries into chunks whose joined text fits in `limit` chars.
// An entry is never split; one longer than the limit is cut with an ellipsis.
function paginateLines(entries, limit = DESC_SAFE_LIMIT, sep = '\n') {
  const pages = [];
  let cur = [];
  let len = 0;
  for (let e of entries) {
    if (e.length > limit) e = e.slice(0, limit - 1) + '…';
    const add = (cur.length ? sep.length : 0) + e.length;
    if (cur.length && len + add > limit) { pages.push(cur.join(sep)); cur = []; len = 0; }
    len += (cur.length ? sep.length : 0) + e.length;
    cur.push(e);
  }
  if (cur.length) pages.push(cur.join(sep));
  return pages;
}

// Groups embeds into as few messages as the limits allow (order preserved)
function packEmbedMessages(embeds) {
  const messages = [];
  let cur = [];
  let curLen = 0;
  for (const e of embeds) {
    const l = embedLength(e);
    if (cur.length && (cur.length >= MAX_EMBEDS_PER_MESSAGE || curLen + l > MESSAGE_SAFE_LIMIT)) {
      messages.push(cur); cur = []; curLen = 0;
    }
    cur.push(e); curLen += l;
  }
  if (cur.length) messages.push(cur);
  return messages;
}

module.exports = { embedLength, paginateLines, packEmbedMessages, DESC_SAFE_LIMIT, MESSAGE_SAFE_LIMIT, MAX_EMBEDS_PER_MESSAGE };
