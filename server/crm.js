// Link to Sir's CRM (wacrm, S.A.F.E. edition): one shared WhatsApp inbox for all his businesses.
//
// 1. Every WhatsApp webhook Meta sends to Dangaske is forwarded UNCHANGED (same body, same
//    X-Hub-Signature-256) to the CRM's /api/whatsapp/webhook. The CRM checks the signature with the
//    same Meta App Secret, so it trusts the copy exactly as if Meta had sent it. Dangaske keeps doing
//    its own work (login codes, listing bot); the CRM shows every chat in the shared inbox.
// 2. New members are added to the CRM as contacts tagged "Dangaske".
//
// Both are off unless configured, and never slow down or break Dangaske: failures are only logged.
//   CRM_WEBHOOK_URL=https://crm.example.com/api/whatsapp/webhook
//   CRM_URL=https://crm.example.com          CRM_API_KEY=wacrm_live_...  (scope: contacts:write)
//   CRM_TAG=Dangaske
const config = require('./config');

const TIMEOUT_MS = 8000;

function forwardWebhook(rawBody, signature) {
  if (!config.CRM_WEBHOOK_URL || !rawBody || !rawBody.length) return Promise.resolve(false);
  return fetch(config.CRM_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(signature ? { 'X-Hub-Signature-256': signature } : {}) },
    body: rawBody,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
    .then((r) => {
      if (!r.ok) console.warn(`[crm] webhook copy refused: HTTP ${r.status}`);
      return r.ok;
    })
    .catch((e) => {
      console.warn(`[crm] webhook copy failed: ${e.message}`);
      return false;
    });
}

function e164(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits ? `+${digits}` : '';
}

function addContact(phone, name) {
  if (!config.CRM_URL || !config.CRM_API_KEY || !e164(phone)) return Promise.resolve(false);
  return fetch(`${config.CRM_URL.replace(/\/+$/, '')}/api/v1/contacts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.CRM_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: e164(phone), ...(name ? { name: String(name).slice(0, 80) } : {}), tags: [config.CRM_TAG] }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
    .then((r) => {
      if (!r.ok) console.warn(`[crm] contact not added: HTTP ${r.status}`);
      return r.ok;
    })
    .catch((e) => {
      console.warn(`[crm] contact not added: ${e.message}`);
      return false;
    });
}

module.exports = { forwardWebhook, addContact, e164 };
