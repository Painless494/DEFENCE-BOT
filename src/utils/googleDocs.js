// ============================================================
// src/utils/googleDocs.js
// Publishes bot documents as real Google Docs and returns a link.
//
// How: the bot builds a designed HTML page (see docTemplates.js) and uploads it
// to Google Drive asking Drive to CONVERT it into a Google Doc — tables, colours,
// headings and links all carry over. Then it sets "anyone with the link can view".
//
// Setup (once, ~10 minutes — see PATCH-NOTES / the setup guide):
//   1. Google Cloud project -> enable "Google Drive API"
//   2. Create a SERVICE ACCOUNT, make a JSON key
//   3. (recommended) make a Drive folder, share it with the service account's
//      email as EDITOR, copy the folder ID from its URL
//   4. Railway variables:
//        GOOGLE_SERVICE_ACCOUNT_B64   base64 of the JSON key   (or GOOGLE_SERVICE_ACCOUNT_JSON = the raw JSON)
//        GOOGLE_DRIVE_FOLDER_ID       optional folder for the docs
//        GOOGLE_DOC_SHARING           'anyone' (default: link works for anyone who has it) | 'private'
//   5. /googledocs test   (admin) — creates a test document and reports any problem
//
// No extra npm packages: uses Node's built-in crypto and fetch.
// If Google is not configured, or a call fails, every caller falls back to the
// old CSV attachment — nothing breaks.
// ============================================================

const crypto = require('crypto');
const logger = require('./logger');

const SCOPE = 'https://www.googleapis.com/auth/drive';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

let tokenCache = { token: null, expiresAt: 0, key: null };

// ── Configuration ────────────────────────────────────────────
function loadConfig() {
  const b64 = process.env.GOOGLE_SERVICE_ACCOUNT_B64;
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!b64 && !raw) return { configured: false, reason: 'GOOGLE_SERVICE_ACCOUNT_B64 (or _JSON) is not set' };

  let creds;
  try {
    creds = JSON.parse(b64 ? Buffer.from(b64.trim(), 'base64').toString('utf8') : raw);
  } catch {
    return { configured: false, reason: `${b64 ? 'GOOGLE_SERVICE_ACCOUNT_B64' : 'GOOGLE_SERVICE_ACCOUNT_JSON'} is not valid (could not read the JSON key)` };
  }
  if (!creds.client_email || !creds.private_key) {
    return { configured: false, reason: 'the key is missing client_email / private_key — use a SERVICE ACCOUNT JSON key' };
  }
  const sharing = (process.env.GOOGLE_DOC_SHARING || 'anyone').toLowerCase() === 'private' ? 'private' : 'anyone';
  return {
    configured: true,
    email: creds.client_email,
    privateKey: String(creds.private_key).replace(/\\n/g, '\n'),
    tokenUri: creds.token_uri || DEFAULT_TOKEN_URI,
    folderId: (process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim() || null,
    sharing,
  };
}

const isConfigured = () => loadConfig().configured;

function describe() {
  const c = loadConfig();
  return c.configured
    ? { configured: true, email: c.email, folderId: c.folderId, sharing: c.sharing }
    : { configured: false, reason: c.reason };
}

// ── Auth (service account -> access token) ───────────────────
const b64url = v => Buffer.from(v).toString('base64url');

async function getAccessToken(cfg) {
  if (tokenCache.token && tokenCache.key === cfg.email && Date.now() < tokenCache.expiresAt - 60000) return tokenCache.token;

  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({
    iss: cfg.email, scope: SCOPE, aud: cfg.tokenUri, iat: now, exp: now + 3600 }))}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(cfg.privateKey).toString('base64url');

  const res = await fetch(cfg.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    const err = new Error(body.error_description || body.error || `token request failed (${res.status})`);
    err.status = res.status; err.code = body.error;
    throw err;
  }
  tokenCache = { token: body.access_token, expiresAt: Date.now() + (body.expires_in || 3600) * 1000, key: cfg.email };
  return body.access_token;
}

// One retry for rate limits / temporary Google errors
async function call(url, options, tries = 2) {
  for (let i = 1; ; i++) {
    const res = await fetch(url, options);
    if (res.ok) return res;
    if ((res.status === 429 || res.status >= 500) && i < tries) { await new Promise(r => setTimeout(r, 800)); continue; }
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.error?.message || `Google returned ${res.status}`);
    err.status = res.status; err.reason = body.error?.errors?.[0]?.reason || body.error?.status;
    throw err;
  }
}

// Turns Google's errors into something an admin can act on
function explain(err) {
  const msg = String(err.message || '');
  if (err.code === 'invalid_grant' || err.code === 'invalid_client' || /Invalid JWT|invalid_grant/i.test(msg)) return 'Google rejected the service-account key — re-create the JSON key and update the variable.';
  if (/has not been used|is disabled|accessNotConfigured/i.test(msg) || err.reason === 'accessNotConfigured') return 'The Google Drive API is not enabled for the project — enable "Google Drive API" in Google Cloud.';
  if (err.status === 404) return 'The Drive folder was not found — check GOOGLE_DRIVE_FOLDER_ID and share the folder with the service account email as Editor.';
  if (/storage quota|quotaExceeded|storageQuotaExceeded/i.test(msg) || err.reason === 'storageQuotaExceeded') return 'The Drive storage is full — free some space, or create docs inside a folder owned by a normal Google account that is shared with the service account.';
  if (err.status === 403) return 'Permission denied — share the Drive folder with the service account email as Editor.';
  if (err.status === 401) return 'Google did not accept the credentials — check the key.';
  return msg;
}

// ── Create a Google Doc from designed HTML ───────────────────
// Returns { ok:true, id, url, shared } or { ok:false, error }
async function createDocFromHtml(title, html) {
  const cfg = loadConfig();
  if (!cfg.configured) return { ok: false, notConfigured: true, error: cfg.reason };

  try {
    const token = await getAccessToken(cfg);
    const boundary = `pwbot${crypto.randomBytes(8).toString('hex')}`;
    const metadata = { name: String(title).slice(0, 200), mimeType: 'application/vnd.google-apps.document', ...(cfg.folderId ? { parents: [cfg.folderId] } : {}) };
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${html}\r\n--${boundary}--`;

    const res = await call('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id',
      { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    const { id } = await res.json();
    if (!id) return { ok: false, error: 'Google did not return a document ID' };

    let shared = false;
    if (cfg.sharing === 'anyone') {
      try {
        await call(`https://www.googleapis.com/drive/v3/files/${id}/permissions?supportsAllDrives=true`,
          { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone' }) });
        shared = true;
      } catch (err) { logger.warn(`Google Docs: created ${id} but could not share it: ${err.message}`); }
    }
    return { ok: true, id, shared, sharing: cfg.sharing, url: `https://docs.google.com/document/d/${id}/edit?usp=sharing` };
  } catch (err) {
    logger.error(`Google Docs error: ${err.message}`);
    return { ok: false, error: explain(err) };
  }
}

module.exports = { isConfigured, describe, createDocFromHtml, _resetForTests: () => { tokenCache = { token: null, expiresAt: 0, key: null }; } };
