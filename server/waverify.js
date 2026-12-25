// WhatsApp verification without a Meta template: the member sends a code FROM their WhatsApp to the
// business number. When it arrives, the account is created (or signed in), the member gets a welcome
// message with a one-time link that opens their account, and the waiting web page signs in by itself.
const crypto = require('crypto');
const config = require('./config');
const { db } = require('./db');
const auth = require('./auth');

const TTL = 15 * 60 * 1000;          // the code must be sent within 15 minutes
const LINK_TTL = 60 * 60 * 1000;     // the welcome link works once, within an hour
const hooks = { createUser: null }; // set by index.js: makes the account the same way the website does
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** Start: returns { pending (secret for this browser only), code, wa_link }. */
async function start(kind, phone, whatsapp, data, linkFor) {
  const pending = crypto.randomBytes(24).toString('base64url');
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  db.prepare('DELETE FROM wa_pending WHERE whatsapp = ? OR expires_at < ?').run(whatsapp, Date.now());
  db.prepare('INSERT INTO wa_pending(id_hash, kind, phone, whatsapp, code_hash, data, expires_at) VALUES(?,?,?,?,?,?,?)')
    .run(sha(pending), kind, phone, whatsapp, sha(`${whatsapp}:${code}`), JSON.stringify(data || {}), Date.now() + TTL);
  return { ok: true, mode: 'inbound', pending, code, wa_link: await linkFor(code) };
}

function magicLink(userId) {
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO magic_links(token_hash, user_id, expires_at) VALUES(?,?,?)').run(sha(token), userId, Date.now() + LINK_TTL);
  return `${config.BASE_URL}/?login=${token}`;
}

/** A WhatsApp message with a code arrived from `from`. Returns the reply text, or null if no match. */
function confirm(from, code, createUser = hooks.createUser) {
  const row = db.prepare('SELECT * FROM wa_pending WHERE whatsapp = ? AND code_hash = ? AND expires_at > ?')
    .get(from, sha(`${from}:${code}`), Date.now());
  if (!row) return null;
  let userId = row.user_id;
  if (!userId) {
    const data = JSON.parse(row.data || '{}');
    if (row.kind === 'signup') {
      const taken = db.prepare('SELECT id FROM users WHERE phone = ?').get(row.phone);
      userId = taken ? null : createUser(row.phone, row.whatsapp, data);
      if (!userId) return 'This phone number already has an account. Go back to the website and sign in.';
    } else {
      userId = data.user_id;
    }
    db.prepare('UPDATE wa_pending SET user_id = ? WHERE id_hash = ?').run(userId, row.id_hash);
    db.prepare('UPDATE users SET phone_verified = 1, whatsapp = ? WHERE id = ?').run(row.whatsapp, userId);
  }
  const back = row.kind === 'signup' ? 'Welcome to' : 'Welcome back to';
  return `${back} ${config.SITE_NAME}.\nBrowse properties, easy-buy plans and other plans.\n\nTap the link to open your account (no login needed):\n${magicLink(userId)}\n\nThe link works once, within 1 hour. Do not share it.`;
}

/** The waiting page asks with its secret; once confirmed it is signed in. */
function poll(pending, res) {
  const row = pending && db.prepare('SELECT * FROM wa_pending WHERE id_hash = ?').get(sha(pending));
  if (!row) return { expired: true };
  if (!row.user_id) return { waiting: row.expires_at > Date.now(), expired: row.expires_at <= Date.now() };
  db.prepare('DELETE FROM wa_pending WHERE id_hash = ?').run(row.id_hash);
  auth.createSession(res, row.user_id);
  return { user_id: row.user_id, kind: row.kind };
}

/** The welcome link: sign in once, no password. */
function useLink(token, res) {
  const row = token && db.prepare('SELECT * FROM magic_links WHERE token_hash = ?').get(sha(token));
  if (!row || row.expires_at < Date.now()) throw new auth.HttpError(400, 'This link has expired. Sign in again on the website.');
  db.prepare('DELETE FROM magic_links WHERE token_hash = ?').run(row.token_hash);
  auth.createSession(res, row.user_id);
  return row.user_id;
}

setInterval(() => {
  db.prepare('DELETE FROM wa_pending WHERE expires_at < ?').run(Date.now() - TTL);
  db.prepare('DELETE FROM magic_links WHERE expires_at < ?').run(Date.now());
}, 30 * 60 * 1000).unref();

module.exports = { hooks, start, confirm, poll, useLink, magicLink };
