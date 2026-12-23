// The CRM link: webhook copies are forwarded byte-for-byte with Meta's signature; new members become contacts.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

test('forwards WhatsApp webhooks unchanged and adds new members to the CRM', async () => {
  const got = [];
  const crmServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ url: req.url, sig: req.headers['x-hub-signature-256'], auth: req.headers.authorization, body });
      res.writeHead(req.url.endsWith('/contacts') ? 201 : 200, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  await new Promise((r) => crmServer.listen(0, '127.0.0.1', r));
  const crmBase = `http://127.0.0.1:${crmServer.address().port}`;

  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dangida-crm-'));
  process.env.NODE_ENV = 'test';
  process.env.CRM_WEBHOOK_URL = `${crmBase}/api/whatsapp/webhook`;
  process.env.CRM_URL = crmBase;
  process.env.CRM_API_KEY = 'wacrm_live_test';
  delete process.env.WHATSAPP_APP_SECRET;
  const app = require('../server/index');
  const appServer = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${appServer.address().port}`;

  const raw = '{"object":"whatsapp_business_account","entry":[{"id":"1","changes":[{"field":"messages","value":{"messaging_product":"whatsapp","metadata":{"phone_number_id":"99"},"contacts":[{"wa_id":"2348030000001","profile":{"name":"Musa"}}],"messages":[{"from":"2348030000001","id":"wamid.X","timestamp":"1","type":"text","text":{"body":"Hello, is the duplex still available?"}}]}}]}]}';
  const r = await fetch(`${base}/api/whatsapp/webhook`, {
    method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=abc' },
  });
  assert.strictEqual(r.status, 200);

  const crm = require('../server/crm');
  await crm.addContact('2348030000002', 'Aisha');
  for (let i = 0; i < 50 && got.length < 2; i++) await new Promise((res) => setTimeout(res, 50));

  const hook = got.find((g) => g.url === '/api/whatsapp/webhook');
  assert.ok(hook, 'webhook copy reached the CRM');
  assert.strictEqual(hook.body, raw, 'body forwarded byte-for-byte (signature stays valid)');
  assert.strictEqual(hook.sig, 'sha256=abc');
  const contact = got.find((g) => g.url === '/api/v1/contacts');
  assert.strictEqual(contact.auth, 'Bearer wacrm_live_test');
  assert.deepStrictEqual(JSON.parse(contact.body), { phone: '+2348030000002', name: 'Aisha', tags: ['Dangaske'] });

  appServer.close();
  crmServer.close();
});
