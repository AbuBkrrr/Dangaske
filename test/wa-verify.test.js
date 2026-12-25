// Live WhatsApp without an approved code template: members verify by sending the code to the business number.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dangida-wa-'));
process.env.NODE_ENV = 'test';
process.env.WHATSAPP_TOKEN = 'test-token';
process.env.WHATSAPP_PHONE_ID = '111';
process.env.WHATSAPP_NUMBER = '';
for (const k of ['WHATSAPP_OTP_TEMPLATE', 'WHATSAPP_APP_SECRET', 'ADMIN_PHONES']) delete process.env[k];

const sent = [];
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  if (String(url).startsWith('https://graph.facebook.com')) {
    if (/\/111\?fields=display_phone_number/.test(url)) return new Response(JSON.stringify({ display_phone_number: '+234 706 200 0527' }));
    sent.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ messages: [{ id: 'x' }] }));
  }
  return realFetch(url, opts);
};

const app = require('../server/index');
let base, server, cookie = '';
const call = async (method, url, body, extra = {}) => {
  const res = await realFetch(base + url, { method, body: body ? JSON.stringify(body) : undefined,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...extra } });
  const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const inbound = (from, text) => call('POST', '/api/whatsapp/webhook', { entry: [{ changes: [{ value: {
  messages: [{ from, id: 'wamid.' + Math.random(), type: 'text', text: { body: text } }] } }] }] });

test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
test.after(() => { server.close(); fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); });

test('sign-up verifies by the member sending the code from their WhatsApp', async () => {
  const s = await call('POST', '/api/auth/signup-code', { phone: '0803 000 1111' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.mode, 'inbound');
  assert.match(s.body.wa_link, /^https:\/\/wa\.me\/2347062000527\?text=/);
  assert.ok(decodeURIComponent(s.body.wa_link).includes(s.body.code));
  assert.equal(sent.length, 0);                                            // nothing sent: no template needed

  const early = await call('POST', '/api/auth/register', { phone: '08030001111', name: 'Musa', role: 'buyer', code: s.body.code });
  assert.equal(early.status, 400);                                          // message not received yet
  assert.equal((await call('POST', '/api/auth/wa-status', { phone: '08030001111' })).body.confirmed, false);

  await inbound('2348099999999', `Verify my number: ${s.body.code}`);       // someone else sending the code: no
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await call('POST', '/api/auth/wa-status', { phone: '08030001111' })).body.confirmed, false);

  await inbound('2348030001111', `Verify my number for Dangaske: ${s.body.code}`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await call('POST', '/api/auth/wa-status', { phone: '08030001111' })).body.confirmed, true);
  assert.ok(sent.some((m) => m.to === '2348030001111' && /verified/.test(m.text.body)));  // free reply inside the chat

  const done = await call('POST', '/api/auth/register', { phone: '08030001111', name: 'Musa', role: 'buyer', code: s.body.code });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.user.phone, '2348030001111');
});

test('sign-in with WhatsApp works the same way', async () => {
  cookie = '';
  const r = await call('POST', '/api/auth/request-otp', { phone: '08030001111' });
  assert.equal(r.body.mode, 'inbound');
  await inbound('2348030001111', `Verify my number for Dangaske: ${r.body.code}`);
  await new Promise((res) => setTimeout(res, 100));
  const v = await call('POST', '/api/auth/verify', { phone: '08030001111', code: r.body.code });
  assert.equal(v.status, 200, JSON.stringify(v.body));
});
