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
    if (/\/111\?fields=display_phone_number/.test(url)) return new Response(JSON.stringify({ display_phone_number: '+234 800 000 0000' }));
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

test('sign-up: name, phone, password, WhatsApp number; one message verifies and signs in', async () => {
  const s = await call('POST', '/api/auth/wa-signup', { name: 'Abubakar', phone: '0803 000 2222', password: 'secret-pass-1',
    whatsapp: '0809 000 3333', role: 'agent' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.match(s.body.wa_link, /^https:\/\/wa\.me\/2348000000000\?text=/);
  assert.equal(sent.length, 0);                                               // nothing sent first: no template needed
  assert.equal((await call('POST', '/api/auth/wa-poll', { pending: s.body.pending })).body.waiting, true);

  await inbound('2348030002222', `Verify my number for Dangaske: ${s.body.code}`);  // from the phone, not the WhatsApp given: no
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await call('POST', '/api/auth/wa-poll', { pending: s.body.pending })).body.waiting, true);

  await inbound('2348090003333', `Verify my number for Dangaske: ${s.body.code}`);
  await new Promise((r) => setTimeout(r, 100));
  const welcome = sent.find((m) => m.to === '2348090003333').text.body;
  assert.match(welcome, /^Welcome to Dangaske Real Estate\.\nBrowse properties, easy-buy plans and other plans\./);
  const token = welcome.match(/\?login=([\w-]+)/)[1];
  assert.equal(sent.filter((m) => m.to === '2348090003333').length, 1);       // only the welcome, no second message

  assert.equal((await call('POST', '/api/auth/wa-poll', { pending: 'not-it' })).body.expired, true);  // others can't poll in
  const done = await call('POST', '/api/auth/wa-poll', { pending: s.body.pending });
  assert.equal(done.body.user.phone, '2348030002222');
  assert.equal((await call('GET', '/api/me')).body.user.name, 'Abubakar');   // the waiting page is signed in

  cookie = '';
  assert.equal((await call('POST', '/api/auth/magic', { token })).status, 200);  // the WhatsApp link opens the account
  assert.equal((await call('GET', '/api/me')).body.user.phone, '2348030002222');
  cookie = '';
  assert.equal((await call('POST', '/api/auth/magic', { token })).status, 400);  // only once
  assert.equal((await call('POST', '/api/auth/login', { phone: '08030002222', password: 'secret-pass-1' })).status, 200);  // password works

  sent.length = 0;                                                             // the agent lists from that WhatsApp
  await inbound('2348090003333', 'LIST');
  await new Promise((r) => setTimeout(r, 100));
  assert.match(sent[0].text.body, /No listings yet/);
});

test('sign-in with WhatsApp: one message, then the page and the link both sign in', async () => {
  cookie = ''; sent.length = 0;
  const r = await call('POST', '/api/auth/request-otp', { phone: '08030002222' });
  assert.equal(r.body.mode, 'inbound');
  await inbound('2348090003333', `Verify my number for Dangaske: ${r.body.code}`);
  await new Promise((res) => setTimeout(res, 100));
  assert.match(sent[0].text.body, /^Welcome back to Dangaske Real Estate/);
  const v = await call('POST', '/api/auth/wa-poll', { pending: r.body.pending });
  assert.equal(v.body.user.phone, '2348030002222');
});
