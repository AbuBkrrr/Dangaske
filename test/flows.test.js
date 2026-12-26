// End-to-end checks of the main flows against a throwaway database (demo integrations).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dangida-'));
process.env.ADMIN_PHONES = '2348011111111';
process.env.NODE_ENV = 'test';
for (const k of ['WHATSAPP_TOKEN', 'PAYSTACK_SECRET_KEY', 'WHATSAPP_APP_SECRET']) delete process.env[k];

const sharp = require('sharp');
const app = require('../server/index');
const { db } = require('../server/db');
const whatsapp = require('../server/whatsapp');
const media = require('../server/media');

let base, server;
const client = () => {
  let cookie = '';
  return async (method, url, body, form) => {
    const res = await fetch(base + url, {
      method, body: form || (body ? JSON.stringify(body) : undefined),
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
};
// Sign up the way the site does: ask for a WhatsApp code (shown in demo mode), then register with it.
async function signup(c, fields) {
  const sc = await c('POST', '/api/auth/signup-code', { phone: fields.phone });
  if (sc.status !== 200) return sc;
  return c('POST', '/api/auth/register', { ...fields, code: sc.body.demo_code });
}
async function login(c, phone, extra = {}) {
  const pw = 'test-password-1';
  const r = await signup(c, { phone, password: pw, name: extra.name || 'Test User', role: extra.role || 'buyer', ref: extra.ref });
  if (r.status === 409) {
    const l = await c('POST', '/api/auth/login', { phone, password: pw });
    assert.equal(l.status, 200, JSON.stringify(l.body));
    return l.body.user;
  }
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // Agents are accepted by an admin before they can post; the helper stands in for that approval.
  if (['agent', 'agency', 'developer', 'service'].includes(extra.role)) db.prepare('UPDATE users SET verified = 1 WHERE id = ?').run(r.body.user.id);
  return r.body.user;
}
const png = (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 30, g: 120, b: 90 }, noise: { type: 'gaussian', mean: 128, sigma: 40 } } }).png().toBuffer();

async function kycFormData(extra = {}, skip = []) {
  const f = new FormData();
  const base = { full_name: 'Ada Okafor', dob: '1990-05-04', nationality: 'Nigerian', address: '12 Zaria Rd, Kano', occupation: 'Estate agent', source_of_funds: 'Business income', id_type: 'NIN slip', id_number: '12345678901', business_name: 'Ada Homes', rc_number: '1234567', consent: 'on', ...extra };
  for (const [k, v] of Object.entries(base)) f.append(k, v);
  for (const k of ['id_front', 'photo', 'address_proof', 'cac']) if (!skip.includes(k)) f.append(k, new Blob([await png(300, 200)], { type: 'image/png' }), `${k}.png`);
  return f;
}

test.before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
test.after(() => { server.close(); fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); });

const admin = client(), buyer = client(), agent = client(), anon = client();
let propId;

test('phone sign-up with WhatsApp code', async () => {
  const bad = await anon('POST', '/api/auth/login', { phone: '08022222222', password: 'wrong-password' });
  assert.equal(bad.status, 400);
  assert.equal((await login(admin, '08011111111', { name: 'Boss' })).role, 'admin');
  const b = await login(buyer, '0802 222 2222', { name: 'Bala', role: 'admin' });
  assert.equal(b.role, 'buyer'); // cannot self-assign admin
  assert.equal(b.phone, '2348022222222');
  assert.equal((await login(agent, '+2348033333333', { name: 'Ada', role: 'agent' })).role, 'agent');
  db.prepare("UPDATE users SET verified = 1, kyc_status = 'approved' WHERE phone = '2348033333333'").run(); // verification itself is tested below
});

test('listing, automatic compression, publish + notifications', async () => {
  assert.equal((await buyer('POST', '/api/properties', { title: 'x', price: 1 })).status, 403);
  const p = await admin('POST', '/api/properties', { title: 'Test duplex', price: '50,000,000', state: 'Kano', city: 'Kano', bedrooms: 4, easy_buy: true, address: '1 Secret Road', description: 'd'.repeat(300) });
  assert.equal(p.status, 201);
  propId = p.body.id;
  const form = new FormData();
  for (let i = 0; i < 3; i++) form.append('files', new Blob([await png(2400, 1800)], { type: 'image/png' }), `a${i}.png`);
  const up = await admin('POST', `/api/properties/${propId}/media`, null, form);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.media.length, 3);
  for (const m of up.body.media) assert.ok(m.bytes < m.orig_bytes / 2, 'image should be much smaller after compression');
  assert.ok(up.body.media[0].is_cover);
  assert.deepEqual(fs.readdirSync(path.join(process.env.DATA_DIR, 'tmp')), []); // originals removed
  assert.equal((await anon('GET', `/api/properties/${propId}`)).status, 404); // draft hidden
  const pub = await admin('POST', `/api/properties/${propId}/submit`);
  assert.equal(pub.body.status, 'active');
  const n = await buyer('GET', '/api/notifications');
  assert.ok(n.body.items.some((x) => x.title === 'New listing'));
});

test('pay to view full information', async () => {
  await admin('PUT', '/api/admin/settings', { default_unlock_fee: 1000 }); // the fee is off by default; switch it on for this check
  const teaser = await buyer('GET', `/api/properties/${propId}`);
  assert.equal(teaser.body.locked, true);
  for (const k of ['address', 'contact_phone', 'media', 'description']) assert.equal(teaser.body[k], undefined);
  assert.equal((await anon('POST', `/api/properties/${propId}/unlock`)).status, 401);
  const pay = await buyer('POST', `/api/properties/${propId}/unlock`);
  assert.match(pay.body.url, /^\/pay\/demo/);
  assert.equal((await agent('POST', `/api/payments/demo/${pay.body.reference}`)).status, 404); // someone else's payment
  assert.equal((await buyer('POST', `/api/payments/demo/${pay.body.reference}`)).body.paid, true);
  const full = await buyer('GET', `/api/properties/${propId}`);
  assert.equal(full.body.locked, false);
  assert.equal(full.body.address, '1 Secret Road');
  assert.equal(full.body.media.length, 3);
});

test('easy-buy plan and instalments', async () => {
  const page = await buyer('GET', `/api/properties/${propId}`);
  const plan = page.body.plans[0];
  const sub = await buyer('POST', `/api/properties/${propId}/subscribe`, { plan_id: plan.plan_id });
  assert.equal(sub.status, 201);
  assert.equal(sub.body.installments.length, plan.months + 1);
  assert.equal(sub.body.installments.reduce((a, i) => a + i.amount, 0), plan.total);
  assert.equal((await buyer('POST', `/api/installments/${sub.body.installments[1].id}/pay`)).status, 409); // deposit first
  const pay = await buyer('POST', `/api/installments/${sub.body.installments[0].id}/pay`);
  await buyer('POST', `/api/payments/demo/${pay.body.reference}`);
  await buyer('POST', `/api/payments/demo/${pay.body.reference}`); // idempotent
  const mine = await buyer('GET', '/api/my/subscriptions');
  assert.equal(mine.body[0].status, 'active');
  assert.equal(mine.body[0].paid, plan.deposit);
});

test('agent listing needs approval; property requests', async () => {
  const p = await agent('POST', '/api/properties', { title: 'Agent land', price: 5000000, type: 'land', state: 'Kano' });
  assert.equal((await agent('POST', `/api/properties/${p.body.id}/submit`)).body.status, 'active'); // verified agents publish at once
  assert.equal((await agent('PATCH', `/api/properties/${propId}`, { price: 1 })).status, 403);
  const req = await buyer('POST', '/api/requests', { purpose: 'sale', type: 'land', state: 'Kano', max_price: 6000000, details: 'Need a dry plot' });
  assert.equal(req.status, 201);
  assert.match(req.body.url, /pay\/demo/); // a request is paid for first
  assert.equal((await anon('GET', '/api/requests')).body.length, 0); // unpaid requests stay hidden
  await buyer('POST', `/api/payments/demo/${req.body.reference}`);
  assert.equal((await anon('GET', '/api/requests')).body[0].contact_phone, undefined);
  assert.equal((await agent('GET', '/api/requests')).body[0].contact_phone, undefined); // agents message Dangaske instead
  assert.equal((await admin('GET', '/api/requests')).body[0].contact_phone, '2348022222222');
  assert.equal((await agent('POST', `/api/admin/properties/${p.body.id}/approve`)).status, 403);
  assert.equal((await admin('POST', `/api/admin/properties/${p.body.id}/approve`)).status, 409); // already live: verified agents publish at once
  const late = await admin('POST', '/api/properties', { title: 'Late dry land', price: 5000000, type: 'land', state: 'Kano' });
  await admin('POST', `/api/properties/${late.body.id}/submit`); // publishes now, after the request exists
  const n = await buyer('GET', '/api/notifications');
  assert.ok(n.body.items.some((x) => x.title === 'A property matches your request'));
});

test('escrow: fund, release -> sold, media purged except cover', async () => {
  assert.equal((await admin('POST', `/api/properties/${propId}/escrow`, {})).status, 400); // own listing
  const e = await buyer('POST', `/api/properties/${propId}/escrow`, { amount: 48000000, note: 'agreed' });
  assert.equal(e.body.status, 'awaiting_payment');
  assert.equal(e.body.fee, 720000);
  assert.equal((await buyer('POST', `/api/escrows/${e.body.id}/release`)).status, 409); // not funded
  const pay = await buyer('POST', `/api/escrows/${e.body.id}/pay`);
  await buyer('POST', `/api/payments/demo/${pay.body.reference}`);
  assert.equal((await agent('POST', `/api/properties/${propId}/escrow`, {})).status, 409); // already held
  assert.equal((await agent('POST', `/api/escrows/${e.body.id}/release`)).status, 404);
  const before = fs.readdirSync(path.join(process.env.DATA_DIR, 'media')).length;
  assert.equal((await buyer('POST', `/api/escrows/${e.body.id}/release`)).status, 200);
  const p = await buyer('GET', `/api/properties/${propId}`);
  assert.equal(p.body.status, 'sold');
  assert.equal(p.body.media.length, 1);
  assert.ok(p.body.media[0].is_cover);
  assert.equal(fs.readdirSync(path.join(process.env.DATA_DIR, 'media')).length, before - 4); // 2 photos x (file+thumb)
  assert.ok((await agent('GET', '/api/notifications')).body.items.some((x) => x.title === 'Just sold'));
});

test('WhatsApp bot manages listings', async () => {
  const boss = db.prepare("SELECT * FROM users WHERE role = 'admin'").get();
  assert.match(whatsapp.handleText(boss, 'help'), /NEW/);
  const r = whatsapp.handleText(boss, 'NEW\nTitle: Bot bungalow\nPrice: 12,500,000\nState: Kano\nBeds: 3\nEasyBuy: yes\nDescription: Nice place\nsecond line');
  const id = Number(r.match(/#(\d+)/)[1]);
  let p = db.prepare('SELECT * FROM properties WHERE id = ?').get(id);
  assert.deepEqual([p.price, p.bedrooms, p.easy_buy, p.status, p.source], [12500000, 3, 1, 'draft', 'whatsapp']);
  assert.equal(p.description, 'Nice place\nsecond line');
  const tmp = path.join(process.env.DATA_DIR, 'tmp', 'wa1'); fs.writeFileSync(tmp, await png(1200, 900));
  await media.addMedia(id, tmp, 'image/png');
  assert.match(whatsapp.handleText(boss, 'publish'), /is live/);
  assert.match(whatsapp.handleText(boss, `price ${id} 13000000`), /13,000,000/);
  assert.match(whatsapp.handleText(boss, `SOLD ${id}`), /SOLD/);
  assert.equal(db.prepare('SELECT status FROM properties WHERE id = ?').get(id).status, 'sold');
  const buyerUser = db.prepare("SELECT * FROM users WHERE role = 'agent'").get();
  assert.match(whatsapp.handleText(buyerUser, `delete ${id}`), /could not find/); // not theirs
  const bad = await anon('POST', '/api/whatsapp/webhook', { entry: [] });
  assert.equal(bad.status, 200); // unsigned accepted only outside production with no secret
});

test('share pages carry preview tags; push + admin', async () => {
  const html = await anon('GET', `/p/${propId}`);
  assert.match(html.body, /og:title" content="Test duplex/);
  assert.match(html.body, /og:image" content="http[^"]+\/media\/[a-f0-9]+\.webp/);
  assert.equal((await buyer('POST', '/api/push/subscribe', { endpoint: 'https://push.example/abc', keys: { p256dh: 'x', auth: 'y' } })).status, 200);
  assert.equal((await buyer('GET', '/api/admin/overview')).status, 403);
  const o = await admin('GET', '/api/admin/overview');
  assert.equal(o.body.stats.sold, 2);
  assert.ok(o.body.stats.storage_saved > 0);
  assert.equal((await admin('PUT', '/api/admin/settings', { default_unlock_fee: 0 })).body.default_unlock_fee, '0');
});

test('video upload is compressed in the background', { skip: !media.HAS_FFMPEG }, async () => {
  const { execFileSync } = require('child_process');
  const src = path.join(process.env.DATA_DIR, 'tmp', 'clip.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=3', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', src]);
  const orig = fs.statSync(src).size;
  const p = await admin('POST', '/api/properties', { title: 'Video house', price: 9000000 });
  const form = new FormData();
  form.append('files', new Blob([fs.readFileSync(src)], { type: 'video/mp4' }), 'clip.mp4');
  fs.unlinkSync(src);
  const up = await admin('POST', `/api/properties/${p.body.id}/media`, null, form);
  assert.equal(up.body.media[0].status, 'processing');
  await media.whenIdle();
  const done = (await admin('GET', `/api/properties/${p.body.id}`)).body.media[0];
  assert.equal(done.status, 'ready');
  assert.ok(done.bytes < orig / 2, `video should shrink (${orig} -> ${done.bytes})`);
  assert.match(done.thumb, /\.webp$/);
  assert.deepEqual(fs.readdirSync(path.join(process.env.DATA_DIR, 'tmp')), []);
});

test('verification, flags, directory, reports, suspension, audit', async () => {
  const p = await admin('POST', '/api/properties', { title: 'Flag house', price: 7000000, city: 'Kano', state: 'Kano', new_dev: true });
  await admin('POST', `/api/properties/${p.body.id}/submit`);
  assert.equal((await agent('POST', `/api/admin/properties/${p.body.id}/flags`, { verified: true })).status, 403);
  const f = await admin('POST', `/api/admin/properties/${p.body.id}/flags`, { verified: true, featured: true });
  assert.deepEqual([f.body.verified, f.body.featured, f.body.new_dev], [true, true, true]);
  assert.equal((await anon('GET', '/api/properties?featured=1&verified=1&new_dev=1')).body.total, 1);
  assert.ok((await anon('GET', '/api/markets')).body.featured.find((c) => c.city === 'Kano').n >= 1);

  await agent('PATCH', '/api/me', { name: 'Ada', company: 'Ada Homes', account_type: 'agency', bio: 'We sell land' });
  const dir = await anon('GET', '/api/agents?type=agency');
  assert.equal(dir.body[0].name, 'Ada Homes');
  assert.equal(dir.body[0].phone, undefined); // no contact leak around pay-to-view
  assert.equal((await buyer('PATCH', '/api/me', { name: 'Bala', account_type: 'developer' })).body.user.account_type, 'individual');

  const agentId = (await agent('GET', '/api/me')).body.user.id;
  db.prepare("UPDATE users SET verified = 0, kyc_status = 'none' WHERE id = ?").run(agentId);
  const blocked = await agent('POST', '/api/properties', { title: 'Blocked', price: 1000000 });
  assert.equal(blocked.status, 403); // unaccepted agents cannot post until admin accepts them
  assert.equal((await agent('PATCH', `/api/properties/${propId}`, { price: 1 })).status, 403);
  assert.equal((await agent('POST', '/api/me/kyc', null, await kycFormData({}, ['cac']))).status, 400); // agency needs the CAC certificate
  assert.equal((await agent('POST', '/api/me/kyc', null, await kycFormData({ dob: '2015-01-01' }))).status, 400); // under 18
  assert.equal((await agent('POST', '/api/me/kyc', null, await kycFormData({ id_type: 'Library card' }))).status, 400);
  const k = await agent('POST', '/api/me/kyc', null, await kycFormData());
  assert.equal(k.status, 200, JSON.stringify(k.body));
  assert.equal(k.body.user.kyc_status, 'pending');
  assert.equal(k.body.user.kyc_data.rc_number, '1234567');
  assert.equal((await agent('POST', '/api/properties', { title: 'Still unverified', price: 1000000 })).status, 403);
  assert.equal((await buyer('GET', `/api/admin/kyc/${agentId}/file`)).status, 403);
  assert.equal((await admin('GET', `/api/admin/kyc/${agentId}/file?doc=cac`)).status, 200);
  assert.equal((await admin('GET', `/api/admin/kyc/${agentId}/file?doc=nope`)).status, 404);
  assert.equal(fs.readdirSync(path.join(process.env.DATA_DIR, 'kyc')).length, 4); // id, photo, address, CAC
  await admin('POST', `/api/admin/users/${agentId}/kyc`, { approve: true });
  assert.equal((await anon('GET', `/api/agents/${agentId}`)).body.verified, true);
  assert.equal((await agent('POST', '/api/properties', { title: 'Allowed after KYC', price: 1000000 })).status, 201);

  assert.equal((await anon('POST', '/api/reports', { kind: 'listing', property_id: p.body.id, message: 'short' })).status, 400);
  assert.equal((await anon('POST', '/api/reports', { kind: 'listing', property_id: p.body.id, message: 'This listing looks fake to me' })).status, 201);
  const slug = (await admin('POST', '/api/admin/posts', { title: 'Buying land safely', body: 'Check the title.', category: 'guide' })).body.slug;
  assert.equal((await anon('GET', `/api/posts/${slug}`)).body.title, 'Buying land safely');
  const t = await admin('GET', '/api/admin/trust');
  assert.equal(t.body.reports[0].property_id, p.body.id);
  assert.ok(t.body.audit.some((a) => a.action.includes('/flags')) && t.body.audit.some((a) => a.action === 'signup'));

  const before = (await anon('GET', '/api/properties?type=land')).body.total;
  await admin('POST', `/api/admin/users/${agentId}/suspend`, { suspended: true });
  assert.equal((await agent('GET', '/api/my/properties')).status, 401); // signed out everywhere
  assert.equal((await anon('GET', '/api/properties?type=land')).body.total, before - 1); // listings hidden
  assert.equal((await anon('GET', `/api/agents/${agentId}`)).status, 404);
  await admin('POST', `/api/admin/users/${agentId}/suspend`, { suspended: false });
});

test('SPV investment: KYC gate, units, funding, payouts', async () => {
  const c = await admin('POST', '/api/admin/spvs', { title: 'Kano Terrace SPV', unit_price: 50000, total_units: 10, min_units: 2, projected_return_pct: 12, status: 'open' });
  const id = c.body.id;
  assert.equal((await buyer('POST', '/api/admin/spvs', { title: 'x', unit_price: 1, total_units: 1 })).status, 403);
  assert.equal((await buyer('POST', `/api/spvs/${id}/invest`, { units: 2, accept_risk: true })).status, 403); // not KYC verified
  const buyerId = db.prepare("SELECT id FROM users WHERE phone = '2348022222222'").get().id;
  await admin('POST', `/api/admin/users/${buyerId}/kyc`, { approve: true });
  assert.equal((await buyer('POST', `/api/spvs/${id}/invest`, { units: 1, accept_risk: true })).status, 400); // below minimum
  assert.equal((await buyer('POST', `/api/spvs/${id}/invest`, { units: 4 })).status, 400); // risk notice
  assert.equal((await buyer('POST', `/api/spvs/${id}/invest`, { units: 11, accept_risk: true })).status, 409);
  const pay = await buyer('POST', `/api/spvs/${id}/invest`, { units: 4, accept_risk: true });
  assert.equal((await anon('GET', `/api/spvs/${id}`)).body.sold_units, 0); // unpaid units are not counted
  await buyer('POST', `/api/payments/demo/${pay.body.reference}`);
  await buyer('POST', `/api/payments/demo/${pay.body.reference}`);
  let s = (await buyer('GET', `/api/spvs/${id}`)).body;
  assert.deepEqual([s.sold_units, s.raised, s.my_units, s.status], [4, 200000, 4, 'open']);
  assert.equal((await admin('PUT', `/api/admin/spvs/${id}`, { title: 'Kano Terrace SPV', unit_price: 60000, total_units: 10, status: 'open' })).status, 409);
  await admin('POST', `/api/admin/spvs/${id}/distribute`, { amount_per_unit: 1500, note: 'Q1 rent' });
  const mine = (await buyer('GET', '/api/my/investments')).body;
  assert.deepEqual([mine[0].units, mine[0].amount, mine[0].distributed], [4, 200000, 6000]);
  const rest = await buyer('POST', `/api/spvs/${id}/invest`, { units: 6, accept_risk: true });
  await buyer('POST', `/api/payments/demo/${rest.body.reference}`);
  s = (await anon('GET', `/api/spvs/${id}`)).body;
  assert.equal(s.status, 'funded');
  assert.equal((await buyer('POST', `/api/spvs/${id}/invest`, { units: 2, accept_risk: true })).status, 409);
});

test('customer experience: paid inspection, chat, saved search, receipts, reviews, credit, reminders', async () => {
  const experience = require('../server/experience');
  const cust = client();
  await login(agent, '08033333333'); // signed out by the suspension test
  await admin('PUT', '/api/admin/settings', { default_unlock_fee: 1000 }); // an earlier test made viewing free
  const me = await login(cust, '08055555555', { name: 'Chidi Buyer', ref: experience.refCode(db.prepare("SELECT id FROM users WHERE phone = '2348033333333'").get().id) });
  assert.equal((await agent('GET', '/api/my/referrals')).body.referred[0].name, 'Chidi');

  await cust('POST', '/api/saved-searches', { name: 'Kano land', query: { type: 'land', state: 'Kano', max: '9000000' } });
  const p = await agent('POST', '/api/properties', { title: 'Saved-search plot', price: 8000000, type: 'land', state: 'Kano', city: 'Kano', address: '9 Hidden Close', lat: 12.00234, lng: 8.59123, nearby: 'School, market' });
  const pid = p.body.id;
  await agent('POST', `/api/properties/${pid}/submit`);
  await admin('POST', `/api/admin/properties/${pid}/approve`);
  assert.ok((await cust('GET', '/api/notifications')).body.items.some((n) => n.title === 'New match: Kano land'));
  const teaser = (await cust('GET', `/api/properties/${pid}`)).body;
  assert.deepEqual([teaser.locked, teaser.lat, teaser.approx[0], teaser.nearby], [true, undefined, 12, 'School, market']); // exact pin hidden
  assert.equal((await cust('POST', `/api/properties/${pid}/favourite`)).body.fav, true);
  assert.equal((await cust('GET', '/api/my/favourites')).body.length, 1);

  assert.equal((await cust('POST', `/api/properties/${pid}/chat`)).status, 403); // locked listing: no chat
  const slot = new Date(Date.now() + 20 * 3600 * 1000); slot.setHours(10, 0, 0, 0); if (slot.getTime() < Date.now() + 3 * 3600 * 1000) slot.setDate(slot.getDate() + 1);
  const iso = new Date(slot.getTime() - slot.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  assert.equal((await cust('POST', `/api/properties/${pid}/inspections`, { slot: '2020-01-01T10:00' })).status, 400);
  const book = await cust('POST', `/api/properties/${pid}/inspections`, { slot: iso, note: 'Coming with my surveyor' });
  assert.match(book.body.url, /pay\/demo/);
  assert.equal((await agent('GET', '/api/my/inspections')).body.length, 0); // agent is not bothered until the fee is paid
  await cust('POST', `/api/payments/demo/${book.body.reference}`);
  const mineI = (await agent('GET', '/api/my/inspections')).body;
  assert.deepEqual([mineI[0].status, mineI[0].fee, mineI[0].role], ['confirmed', 3000, 'agent']);
  assert.equal((await cust('GET', `/api/properties/${pid}`)).body.address, '9 Hidden Close'); // paying to inspect unlocks details
  assert.equal((await buyer('POST', `/api/properties/${pid}/inspections`, { slot: iso })).status, 409); // slot taken
  assert.equal((await cust('POST', `/api/inspections/${mineI[0].id}/status`, { status: 'completed' })).status, 403);

  const th = (await cust('POST', `/api/properties/${pid}/chat`)).body.id;
  await cust('POST', `/api/threads/${th}/messages`, { body: 'Is the price negotiable?' });
  assert.equal((await buyer('GET', `/api/threads/${th}`)).status, 404); // private
  assert.equal((await agent('GET', `/api/threads/${th}`)).status, 404); // members never talk to each other
  assert.equal((await admin('GET', '/api/my/threads')).body[0].unread, true);
  assert.equal((await admin('GET', `/api/threads/${th}`)).body.messages[0].body, 'Is the price negotiable?');
  assert.equal((await admin('GET', '/api/my/threads')).body[0].unread, false);

  db.prepare('UPDATE inspections SET slot = ? WHERE id = ?').run(iso, mineI[0].id);
  assert.equal(experience.remind().inspections, slot.getTime() - Date.now() <= 24 * 3600 * 1000 ? 1 : 0);
  await agent('POST', `/api/inspections/${mineI[0].id}/status`, { status: 'completed' });
  const agentId = mineI[0].agent_id;
  assert.equal((await buyer('POST', `/api/agents/${agentId}/reviews`, { property_id: pid, rating: 5 })).status, 403); // no transaction
  assert.equal((await cust('POST', `/api/agents/${agentId}/reviews`, { property_id: pid, rating: 4, comment: 'Punctual' })).status, 201);
  assert.equal((await cust('POST', `/api/agents/${agentId}/reviews`, { property_id: pid, rating: 1 })).status, 403); // once only
  assert.deepEqual([(await anon('GET', `/api/agents/${agentId}/reviews`)).body.avg, (await anon('GET', `/api/properties/${pid}`)).body.agent.rating], [4, 4]);

  const e = (await cust('POST', `/api/properties/${pid}/escrow`, {})).body;
  assert.equal(e.credit, 3000); // inspection fee credited to the purchase
  const pay = await cust('POST', `/api/escrows/${e.id}/pay`);
  assert.equal(db.prepare('SELECT amount FROM payments WHERE reference = ?').get(pay.body.reference).amount, 8000000 + 120000 - 3000);

  const tc = await cust('POST', `/api/properties/${pid}/title-check`);
  await cust('POST', `/api/payments/demo/${tc.body.reference}`);
  const tid = (await cust('GET', '/api/my/title-checks')).body[0].id;
  await admin('POST', `/api/admin/title-checks/${tid}/complete`, { result: 'Searched at the registry: title is clean, no encumbrance.' });
  assert.match((await cust('GET', '/api/my/title-checks')).body[0].result, /clean/);

  const pays = (await cust('GET', '/api/my/payments')).body;
  assert.deepEqual(pays.map((x) => x.label).sort(), ['Inspection fee', 'Title verification report']);
  const rc = await cust('GET', `/api/payments/${pays[0].reference}/receipt`);
  assert.match(rc.body, /PAID/);
  assert.equal((await buyer('GET', `/api/payments/${pays[0].reference}/receipt`)).status, 404);

  const form = new FormData(); form.append('title', 'Offer letter'); form.append('user_id', String(me.id));
  form.append('file', new Blob([await png(300, 300)], { type: 'image/png' }), 'offer.png');
  assert.equal((await admin('POST', '/api/documents', null, form)).status, 201);
  const doc = (await cust('GET', '/api/my/documents')).body[0];
  assert.equal(doc.title, 'Offer letter');
  assert.equal((await buyer('GET', `/api/documents/${doc.id}/file`)).status, 404);
  assert.equal((await cust('DELETE', `/api/documents/${doc.id}`)).status, 403); // company documents stay

  const sub = db.prepare("SELECT s.id FROM subscriptions s WHERE s.status = 'active'").get();
  db.prepare("UPDATE installments SET due_date = date('now', '+1 day') WHERE subscription_id = ? AND seq = 1").run(sub.id);
  assert.equal(experience.remind().instalments, 1);
  assert.equal(experience.remind().instalments, 0); // not nagged twice
  const desk = (await admin('GET', '/api/admin/desk')).body;
  assert.ok(desk.inspections.length >= 1 && desk.referrals.length === 1 && desk.fees.collected === 3000);
});

test('SPV unit resale between verified members', async () => {
  const s = db.prepare("SELECT id FROM spvs WHERE status = 'funded'").get().id; // buyer holds all 10 units
  assert.equal((await buyer('POST', `/api/spvs/${s}/market`, { units: 3, price_per_unit: 55000 })).status, 404); // off by default
  await admin('PUT', '/api/admin/settings', { secondary_market: '1' });
  assert.equal((await buyer('POST', `/api/spvs/${s}/market`, { units: 11, price_per_unit: 55000 })).status, 409);
  assert.equal((await buyer('POST', `/api/spvs/${s}/market`, { units: 3, price_per_unit: 55000 })).status, 201);
  assert.equal((await buyer('POST', `/api/spvs/${s}/market`, { units: 8, price_per_unit: 55000 })).status, 409); // 3 already on offer
  const l = (await agent('GET', `/api/spvs/${s}/market`)).body.listings[0];
  assert.equal((await buyer('POST', `/api/unit-listings/${l.id}/buy`, { accept_risk: true })).status, 400); // own units
  const pay = await agent('POST', `/api/unit-listings/${l.id}/buy`, { accept_risk: true }); // agent was KYC-approved earlier
  assert.equal(pay.status, 200, JSON.stringify(pay.body));
  await agent('POST', `/api/payments/demo/${pay.body.reference}`);
  assert.equal((await agent('GET', '/api/my/investments')).body[0].units, 3);
  assert.equal((await buyer('GET', '/api/my/investments')).body[0].units, 7);
  const spv = (await anon('GET', `/api/spvs/${s}`)).body;
  assert.deepEqual([spv.sold_units, spv.investors], [10, 2]); // total unchanged
});

test('email alongside WhatsApp; cron endpoint', async () => {
  assert.equal((await buyer('POST', '/api/me/email', { email: 'not-an-email' })).status, 400);
  const set = await buyer('POST', '/api/me/email', { email: 'Bala@Example.com' });
  assert.deepEqual([set.body.user.email, set.body.user.email_verified], ['bala@example.com', false]);
  assert.equal((await buyer('POST', '/api/me/email/verify', { code: '000000' })).status, 400);
  assert.equal((await buyer('POST', '/api/me/email/verify', { code: set.body.demo_code })).body.user.email_verified, true);
  assert.equal((await anon('GET', '/api/cron?key=x')).status, 404); // disabled without CRON_KEY
  assert.equal(typeof app.start, 'function');
});

test('request fee is set by admin', async () => {
  await admin('PUT', '/api/admin/settings', { request_fee: 0 });
  const free = await buyer('POST', '/api/requests', { type: 'house', state: 'Kano', details: 'Free request' });
  assert.equal(free.body.url, undefined);
  assert.ok((await anon('GET', '/api/requests')).body.some((r) => r.details === 'Free request'));
  await admin('PUT', '/api/admin/settings', { request_fee: 3500 });
  assert.equal((await anon('GET', '/api/me')).body.config.request_fee, 3500);
  const paid = await buyer('POST', '/api/requests', { type: 'land', details: 'Paid request' });
  assert.equal(db.prepare('SELECT amount FROM payments WHERE reference = ?').get(paid.body.reference).amount, 3500);
  const adminReq = await admin('POST', '/api/requests', { type: 'land', details: 'Admin request' });
  assert.equal(adminReq.body.url, undefined); // admins are not charged
});

test('contact form forwards to the company email', async () => {
  const mail = require('../server/mail');
  const sent = []; const orig = mail.send; mail.send = async (...a) => { sent.push(a); return true; };
  await admin('PUT', '/api/admin/settings', { contact_email: 'info@dangaskerealestate.com.ng' });
  assert.equal((await anon('POST', '/api/reports', { kind: 'contact', name: 'Aisha', contact: '08031112222', message: 'I want to list my estate.' })).status, 201);
  mail.send = orig;
  assert.ok(sent.some(([to, subject]) => to === 'info@dangaskerealestate.com.ng' && /Aisha/.test(subject)));
});

test('inspection fee bands, land by distance, calendar slots', async () => {
  await admin('PUT', '/api/admin/settings', { default_unlock_fee: 0 });
  const fee = async (b) => { const p = await admin('POST', '/api/properties', { title: 'Fee test', ...b }); return (await admin('GET', `/api/properties/${p.body.id}`)).body.inspection_fee; };
  assert.equal((await anon('GET', '/api/properties/1')).body.locked, false); // view-details fee is gone
  assert.deepEqual([await fee({ purpose: 'rent', price: 1900000 }), await fee({ purpose: 'rent', price: 2000000 }), await fee({ purpose: 'shortlet', price: 500000 })], [3000, 5000, 3000]);
  assert.deepEqual([await fee({ purpose: 'sale', price: 4900000 }), await fee({ purpose: 'sale', price: 5000000 }), await fee({ purpose: 'sale', price: 47000000 }), await fee({ purpose: 'sale', price: 50000000 })], [3000, 5000, 5000, 10000]);
  assert.equal(await fee({ type: 'land', price: 3000000, city: 'Kano', state: 'Kano', lat: 12.0022, lng: 8.592 }), 3000); // in the city
  const far = await fee({ type: 'land', price: 3000000, city: 'Kano', state: 'Kano', lat: 12.2022, lng: 8.592 }); // about 22 km out
  assert.ok(far > 7000 && far < 8000, `far land fee ${far}`);
  assert.equal(await fee({ type: 'land', price: 3000000, city: 'Kano', distance_km: 500 }), 25000); // capped
  assert.equal(await fee({ type: 'land', price: 3000000, city: 'Nowhere' }), 3000); // no distance known: base fee
  await admin('PUT', '/api/admin/settings', { insp_rent_high: 7500 });
  assert.equal(await fee({ purpose: 'rent', price: 3000000 }), 7500); // admin can change a band
  await admin('PUT', '/api/admin/settings', { insp_rent_high: 5000 });

  const c = buyer;
  const p = await admin('POST', '/api/properties', { title: 'Slot house', price: 2500000, purpose: 'rent', state: 'Kano' });
  await admin('POST', `/api/properties/${p.body.id}/submit`);
  const day = new Date(Date.now() + 5 * 86400e3).toISOString().slice(0, 10);
  const pay = await c('POST', `/api/properties/${p.body.id}/inspections`, { slot: `${day}T10:00` });
  assert.equal(db.prepare('SELECT amount FROM payments WHERE reference = ?').get(pay.body.reference).amount, 5000);
  assert.deepEqual((await anon('GET', `/api/properties/${p.body.id}/slots?date=${day}`)).body.booked, []); // unpaid does not block
  await c('POST', `/api/payments/demo/${pay.body.reference}`);
  assert.deepEqual((await anon('GET', `/api/properties/${p.body.id}/slots?date=${day}`)).body.booked, ['10:00']);
  const other = await admin('POST', '/api/properties', { title: 'Same agent, other house', price: 2500000, purpose: 'rent', state: 'Kano' });
  await admin('POST', `/api/properties/${other.body.id}/submit`);
  const c2 = agent;
  assert.equal((await c2('POST', `/api/properties/${other.body.id}/inspections`, { slot: `${day}T10:00` })).status, 409); // the agent is busy then
  assert.equal((await c2('POST', `/api/properties/${other.body.id}/inspections`, { slot: `${day}T11:00` })).status, 200);
  assert.equal((await anon('GET', '/api/properties/1/slots?date=nonsense')).status, 400);
});

test('services directory lists only verified providers, by category', async () => {
  db.prepare("UPDATE users SET account_type = 'service', service_category = 'legal' WHERE phone = '2348033333333'").run();
  const rows = (await anon('GET', '/api/agents?type=service&category=legal')).body;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].phone, undefined); // no personal numbers: members message Dangaske
  assert.equal((await anon('GET', '/api/agents?type=service&category=surveying')).body.length, 0);
  db.prepare("UPDATE users SET verified = 0 WHERE phone = '2348033333333'").run();
  assert.equal((await anon('GET', '/api/agents?type=service')).body.length, 0); // unverified providers stay hidden
  db.prepare("UPDATE users SET verified = 1, account_type = 'agency' WHERE phone = '2348033333333'").run();
});

test('bank transfer payments: pay into the company account, admin confirms', async () => {
  assert.equal((await anon('GET', '/api/me')).body.config.pay_by_transfer, false);
  await admin('PUT', '/api/admin/settings', { bank_name: 'Test MFB', bank_account_number: '0123 456 789', bank_account_name: 'Test Account' });
  assert.equal((await anon('GET', '/api/me')).body.config.pay_by_transfer, true);
  const c = buyer;
  const p = await admin('POST', '/api/properties', { title: 'Transfer house', price: 3000000, purpose: 'rent', state: 'Kano' });
  await admin('POST', `/api/properties/${p.body.id}/submit`);
  const day = new Date(Date.now() + 9 * 86400e3).toISOString().slice(0, 10);
  const pay = await c('POST', `/api/properties/${p.body.id}/inspections`, { slot: `${day}T14:00` });
  assert.match(pay.body.url, /^\/pay\/transfer\?reference=DG-[0-9A-F]{8}$/);
  const info = (await c('GET', `/api/payments/transfer/${pay.body.reference}`)).body;
  assert.deepEqual([info.amount, info.bank.number, info.bank.name, info.status, info.label], [5000, '0123456789', 'Test Account', 'pending', 'Inspection fee']);
  assert.equal((await agent('GET', `/api/payments/transfer/${pay.body.reference}`)).status, 404); // someone else's payment
  assert.equal((await admin('GET', '/api/admin/transfers')).body.length, 0); // unclaimed ones are not listed
  assert.equal((await c('GET', '/api/my/pending-payments')).body.length, 1);
  const receipt = async (sender = 'Musa Ready') => { const f = new FormData(); f.append('sender', sender); f.append('receipt', new Blob([await png(200, 300)], { type: 'image/png' }), 'receipt.png'); return f; };
  assert.equal((await c('POST', `/api/payments/transfer/${pay.body.reference}/claim`, null, (() => { const f = new FormData(); f.append('sender', 'No file'); return f; })())).status, 400); // a receipt is required
  assert.equal((await agent('POST', `/api/payments/transfer/${pay.body.reference}/claim`, null, await receipt())).status, 404); // not their payment
  assert.equal((await c('POST', `/api/payments/transfer/${pay.body.reference}/claim`, null, await receipt())).status, 200);
  const list = (await admin('GET', '/api/admin/transfers')).body;
  assert.deepEqual([list.length, list[0].sender, list[0].amount], [1, 'Musa Ready', 5000]);
  assert.equal(list[0].has_proof, true);
  assert.equal((await admin('GET', `/api/admin/transfers/${list[0].id}/proof`)).status, 200);
  assert.equal((await c('GET', `/api/admin/transfers/${list[0].id}/proof`)).status, 403); // receipts are private
  assert.equal((await c('POST', `/api/admin/transfers/${list[0].id}/confirm`)).status, 403); // members cannot confirm their own
  assert.equal((await anon('GET', `/api/properties/${p.body.id}/slots?date=${day}`)).body.booked.length, 0); // not confirmed yet
  assert.equal((await admin('POST', `/api/admin/transfers/${list[0].id}/confirm`)).status, 200);
  assert.equal((await admin('POST', `/api/admin/transfers/${list[0].id}/confirm`)).status, 409); // only once
  assert.deepEqual((await anon('GET', `/api/properties/${p.body.id}/slots?date=${day}`)).body.booked, ['14:00']); // booking confirmed by the payment
  assert.equal((await c('GET', `/api/payments/${pay.body.reference}/receipt`)).body.includes('Bank transfer'), true);
  assert.equal((await c('GET', '/api/my/pending-payments')).body.length, 0);
  const pay2 = await c('POST', `/api/properties/${p.body.id}/title-check`);
  await c('POST', `/api/payments/transfer/${pay2.body.reference}/claim`, null, await receipt('Someone'));
  const l2 = (await admin('GET', '/api/admin/transfers')).body.find((x) => x.reference === pay2.body.reference);
  assert.equal((await admin('POST', `/api/admin/transfers/${l2.id}/reject`, { reason: 'No matching credit' })).status, 200);
  assert.equal((await c('GET', `/api/payments/transfer/${pay2.body.reference}`)).body.status, 'failed');
  await admin('PUT', '/api/admin/settings', { bank_account_number: '' }); // back to card/demo for any later checks
});

test('PayScrow escrow: pay, webhook funds it, release by code, delivery review, disputes', async () => {
  const crypto = require('crypto');
  const config = require('../server/config');
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if (!String(url).startsWith('https://api.payscrow.net')) return realFetch(url, opts);
    const path = String(url).replace('https://api.payscrow.net', '');
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ method: opts.method || 'GET', path, body, key: opts.headers.BrokerApiKey });
    const ok = (o, status = 200) => new Response(JSON.stringify(o), { status });
    if (path.endsWith('/transactions/start')) return ok({ success: true, data: { transactionNumber: `MKT-${calls.length}`, paymentLink: `https://payscrow.net/MarketPlace/Pay?transId=T${calls.length}`, totalPayable: 20150000, isSuccessful: true } });
    if (path.endsWith('/fulfilment')) return ok({ isSuccessful: true, errors: [] });
    if (path.endsWith('/applycode')) return ok(body.code === 'BAD' ? { success: false, message: 'Invalid code. Please ensure you have entered the correct code!', errors: ['Invalid code'] } : { message: 'Escrow Code applied successfully!', errors: [], isSuccessful: true }, body.code === 'BAD' ? 400 : 200);
    if (path.endsWith('/raise-dispute')) return ok({ success: true, data: { isSuccessful: true } });
    return ok({ success: true, data: { status: 'In Progress', inEscrow: true, inDispute: false } });
  };
  config.PAYSCROW_API_KEY = 'test-key';
  config.PAYSCROW_WEBHOOK_SECRET = 'whsec_test';
  try {
    await admin('PUT', '/api/admin/settings', { contact_email: 'info@dangaskerealestate.com.ng', payscrow_merchant_charge_pct: 50 });
    const buyerId = db.prepare("SELECT id FROM users WHERE phone = '2348022222222'").get().id;
    db.prepare('UPDATE users SET email = ?, email_verified = 0 WHERE id = ?').run('buyer@example.com', buyerId);
    const newEscrow = async (title) => {
      const p = await admin('POST', '/api/properties', { title, price: 20000000, state: 'Kano', city: 'Kano' });
      await admin('POST', `/api/properties/${p.body.id}/submit`);
      const e = await buyer('POST', `/api/properties/${p.body.id}/escrow`, {});
      assert.equal(e.status, 201, JSON.stringify(e.body));
      assert.equal(e.body.fee, 0); // PayScrow's own charge applies, not ours
      return { property: p.body.id, escrow: e.body.id };
    };
    const hook = async (payload, id) => {
      const ts = Math.floor(Date.now() / 1000), raw = JSON.stringify(payload);
      const sig = 'sha256=' + crypto.createHmac('sha256', 'whsec_test').update(`${ts}.${raw}`).digest('hex');
      return fetch(`${base}/api/payscrow/webhook`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-PayScrow-Timestamp': String(ts), 'X-PayScrow-Signature': sig, 'X-PayScrow-Delivery-Id': id } });
    };
    const ref = (id) => db.prepare('SELECT ps_ref, ps_number FROM escrows WHERE id = ?').get(id);
    const fund = async (id, guid, did) => {
      const r = ref(id);
      assert.equal((await hook({ transactionId: guid, transactionNumber: r.ps_number, externalReference: r.ps_ref, paymentStatus: 'Paid', escrowStatus: 'InEscrow', status: 'InProgress' }, did)).status, 200);
    };
    const state = (id) => db.prepare('SELECT status, ps_guid FROM escrows WHERE id = ?').get(id);

    // --- pay
    const a = await newEscrow('PayScrow house A');
    assert.equal((await buyer('POST', `/api/escrows/${a.escrow}/pay`)).status, 400); // buyer's email is not confirmed
    db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(buyerId);
    const pay = await buyer('POST', `/api/escrows/${a.escrow}/pay`);
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    assert.match(pay.body.url, /^https:\/\/payscrow\.net\/MarketPlace\/Pay/);
    const start = calls.find((c) => c.path.endsWith('/transactions/start'));
    assert.equal(start.key, 'test-key');
    assert.deepEqual([start.body.items[0].price, start.body.customerPhoneNo, start.body.merchantEmailAddress, start.body.merchantChargePercentage, start.body.currencyCode], [20000000, '08022222222', 'info@dangaskerealestate.com.ng', 50, 'NGN']);
    assert.equal(db.prepare('SELECT amount, provider FROM payments WHERE reference = ?').get(ref(a.escrow).ps_ref).provider, 'payscrow');
    assert.equal((await buyer('POST', `/api/escrows/${a.escrow}/pay`)).body.url, pay.body.url); // same payment page, no second transaction
    assert.equal(calls.filter((c) => c.path.endsWith('/transactions/start')).length, 1);

    // --- webhook funds the escrow
    const forged = await fetch(`${base}/api/payscrow/webhook`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'X-PayScrow-Timestamp': String(Math.floor(Date.now() / 1000)), 'X-PayScrow-Signature': 'sha256=00' } });
    assert.equal(forged.status, 401);
    assert.equal((await buyer('POST', `/api/escrows/${a.escrow}/release`, { code: 'ABC123' })).status, 409); // not funded yet
    await fund(a.escrow, 'guid-A', 'del-1');
    assert.deepEqual(state(a.escrow), { status: 'funded', ps_guid: 'guid-A' });
    assert.equal((await (await hook({ transactionId: 'x', transactionNumber: ref(a.escrow).ps_number, externalReference: ref(a.escrow).ps_ref, paymentStatus: 'Paid' }, 'del-1')).json()).duplicate, true); // retries are ignored

    // --- seller reports delivery; buyer releases with the code
    assert.equal((await admin('POST', `/api/escrows/${a.escrow}/delivery`, { notes: 'short' })).status, 400);
    assert.equal((await buyer('POST', `/api/escrows/${a.escrow}/delivery`, { notes: 'Keys and documents handed over' })).status, 404); // not the seller
    assert.equal((await admin('POST', `/api/escrows/${a.escrow}/delivery`, { notes: 'Keys and documents handed over on site' })).status, 200);
    const fulfil = calls.find((c) => c.path.endsWith('/fulfilment'));
    assert.deepEqual(fulfil.body.evidenceLinks, [`${config.BASE_URL}/p/${a.property}`]);
    assert.equal((await admin('POST', `/api/escrows/${a.escrow}/delivery`, { notes: 'Keys and documents handed over on site' })).status, 409);
    assert.equal((await admin('POST', `/api/escrows/${a.escrow}/release`, { code: 'ABC123' })).status, 403); // only the buyer holds the code
    assert.equal((await buyer('POST', `/api/escrows/${a.escrow}/release`, {})).status, 400); // code required
    assert.equal((await buyer('POST', `/api/escrows/${a.escrow}/release`, { code: 'BAD' })).status, 400);
    assert.equal(state(a.escrow).status, 'funded'); // a wrong code releases nothing
    assert.equal((await buyer('POST', `/api/escrows/${a.escrow}/release`, { code: 'ABC123' })).status, 200);
    assert.deepEqual(calls.find((c) => c.path.endsWith('/applycode') && c.body.code === 'ABC123').body, { transactionId: 'guid-A', code: 'ABC123' });
    assert.equal(state(a.escrow).status, 'released');
    assert.equal((await anon('GET', `/api/properties/${a.property}`)).body.status, 'sold');

    // --- dispute, resolved by PayScrow as a refund
    const b = await newEscrow('PayScrow house B');
    await buyer('POST', `/api/escrows/${b.escrow}/pay`); await fund(b.escrow, 'guid-B', 'del-2');
    assert.equal((await buyer('POST', `/api/escrows/${b.escrow}/dispute`, { note: 'no' })).status, 400);
    assert.equal((await buyer('POST', `/api/escrows/${b.escrow}/dispute`, { note: 'The seller never showed up with the keys.' })).status, 200);
    assert.equal(calls.find((c) => c.path.endsWith('/raise-dispute')).body.requestedBy, 'customer');
    assert.equal(state(b.escrow).status, 'disputed');
    assert.equal((await admin('POST', `/api/escrows/${b.escrow}/refund`, { note: 'x' })).status, 409); // PayScrow decides
    await hook({ event: 'dispute.status_changed', eventId: 'e1', transactionNumber: ref(b.escrow).ps_number, externalReference: ref(b.escrow).ps_ref, disputeStage: 'Resolved', resolutionType: 'Refund', disputeReference: 'DIS-1' }, 'del-3');
    assert.equal(state(b.escrow).status, 'refunded');
    assert.equal((await anon('GET', `/api/properties/${b.property}`)).body.status, 'active'); // back on the market

    // --- automatic release after the customer review period
    const c = await newEscrow('PayScrow house C');
    await buyer('POST', `/api/escrows/${c.escrow}/pay`); await fund(c.escrow, 'guid-C', 'del-4');
    await hook({ event: 'transaction.review_started', eventId: 'e2', transactionNumber: ref(c.escrow).ps_number, externalReference: ref(c.escrow).ps_ref, reviewDueUtc: '2026-12-01T10:00:00Z' }, 'del-5');
    assert.equal(db.prepare('SELECT ps_review_due FROM escrows WHERE id = ?').get(c.escrow).ps_review_due, '2026-12-01 10:00:00');
    await hook({ event: 'transaction.release_authorized', eventId: 'e3', transactionNumber: ref(c.escrow).ps_number, externalReference: ref(c.escrow).ps_ref }, 'del-6');
    assert.equal(state(c.escrow).status, 'released');
    assert.equal((await anon('GET', `/api/properties/${c.property}`)).body.status, 'sold');
  } finally {
    global.fetch = realFetch;
    config.PAYSCROW_API_KEY = '';
    config.PAYSCROW_WEBHOOK_SECRET = '';
  }
});

test('studio: photo order, views, Google Maps pins, WhatsApp location, test email', async () => {
  const listings = require('../server/listings');
  const whatsapp = require('../server/whatsapp');
  assert.deepEqual(listings.coordsFromLink('https://www.google.com/maps/place/Kano/data=!3d12.0022!4d8.5920'), { lat: 12.0022, lng: 8.592 });
  assert.deepEqual(listings.coordsFromLink('https://maps.app.goo.gl/x?q=6.5244,3.3792'), { lat: 6.5244, lng: 3.3792 });
  assert.deepEqual(listings.coordsFromLink('11.7469, 9.0'), { lat: 11.7469, lng: 9 });
  assert.equal(listings.coordsFromLink('https://example.com/nothing'), null);

  const made = await agent('POST', '/api/properties', { title: 'Studio house', price: 9000000, state: 'Kano', city: 'Kano', map_url: 'https://www.google.com/maps/place/Kano/@12.0022,8.5920,17z' });
  assert.equal(made.status, 201);
  const id = made.body.id;
  const full = (await admin('GET', `/api/properties/${id}`)).body;
  assert.deepEqual([full.lat, full.lng], [12.0022, 8.592]); // pin read from the link

  const form = new FormData();
  for (const n of ['one', 'two', 'three']) form.append('files', new Blob([await png(800, 600)], { type: 'image/png' }), `${n}.png`);
  const up = await agent('POST', `/api/properties/${id}/media`, null, form);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const ids = up.body.media.map((m) => m.id);
  assert.equal(up.body.media[0].is_cover, true);
  assert.equal((await agent('POST', `/api/properties/${id}/media/order`, { ids: [999999] })).status, 400);
  const reversed = [...ids].reverse();
  const re = await agent('POST', `/api/properties/${id}/media/order`, { ids: reversed });
  assert.deepEqual(re.body.media.map((m) => m.id), reversed);
  assert.equal(re.body.media[0].is_cover, true); // first in the new order is the cover

  assert.equal((await agent('POST', `/api/properties/${id}/submit`)).body.status, 'active'); // verified agents publish at once
  await admin('POST', `/api/admin/properties/${id}/approve`);
  await buyer('GET', `/api/properties/${id}`);
  await buyer('GET', `/api/properties/${id}`); // same viewer, same day: counted once per view
  assert.equal((await agent('GET', `/api/properties/${id}`)).body.views, 2);
  assert.ok((await agent('GET', '/api/notifications')).body.items.some((n) => n.title === 'Listing viewed' && /viewed/.test(n.body)));

  const agentRow = db.prepare("SELECT * FROM users WHERE phone = '2348033333333'").get();
  whatsapp.handleText(agentRow, 'NEW\nTitle: Pinned plot\nPrice: 2000000');
  const draftId = Number(whatsapp.handleText(agentRow, 'NEW\nTitle: Pinned plot 2\nPrice: 2000000').match(/#(\d+)/)[1]);
  assert.match(whatsapp.handleLocation(agentRow, { latitude: 11.7469, longitude: 9 }), /pinned/i);
  const row = db.prepare('SELECT lat, lng FROM properties WHERE id = ?').get(draftId);
  assert.deepEqual([row.lat, row.lng], [11.7469, 9]);

  const t = await admin('POST', '/api/admin/test-email', { to: 'owner@example.com' });
  assert.equal(t.body.ok, true);
  assert.equal(t.body.live, false); // no SMTP in tests: reported as demo, not sent
});

test('password sign-in replaces WhatsApp codes; admin verifies agents', async () => {
  const c = client();
  assert.equal((await c('POST', '/api/auth/register', { phone: '08066660009', password: 'short', name: 'Short Pw' })).status, 400);
  assert.equal((await signup(c, { phone: '08066660009', password: 'long-enough-1', name: 'Ola Trader' })).status, 200);
  assert.equal((await c('POST', '/api/auth/signup-code', { phone: '08066660009' })).status, 409); // number already registered
  assert.equal((await c('POST', '/api/auth/register', { phone: '08066660009', password: 'long-enough-1', name: 'Dup' })).status, 409);
  assert.equal((await c('POST', '/api/auth/login', { phone: '08066660009', password: 'nope-nope' })).status, 400);
  assert.equal((await c('POST', '/api/auth/login', { phone: '08066660009', password: 'long-enough-1' })).status, 200);
  const w = await client();
  const reg = await signup(w, { phone: '08066661111', password: 'agent-pass-1', name: 'New Agent', role: 'agent' });
  assert.equal(reg.status, 200);
  const made = await w('POST', '/api/properties', { title: 'Waiting listing', price: 4000000, state: 'Kano', city: 'Kano' });
  assert.equal(made.status, 403); // no posting until an admin accepts the agent
  const agentId = reg.body.user.id;
  assert.equal((await admin('POST', `/api/admin/users/${agentId}/verify`, {})).status, 200); // admin accepts the agent
  const made2 = await w('POST', '/api/properties', { title: 'Accepted agent listing', price: 4000000, state: 'Kano', city: 'Kano' });
  assert.equal(made2.status, 201);
  await w('POST', `/api/properties/${made2.body.id}/submit`);
  assert.equal((await anon('GET', `/api/properties/${made2.body.id}`)).body.status, 'active');
  assert.equal((await admin('POST', '/api/admin/users/999999/verify', {})).status, 404);
});

test('password reset by emailed code', async () => {
  const phone = '08077779999';
  await login(client(), phone, { name: 'Reset Person' });
  db.prepare("UPDATE users SET email = 'reset@example.com', email_verified = 1 WHERE phone = '2348077779999'").run();
  const req = await anon('POST', '/api/auth/reset-request', { phone });
  assert.equal(req.status, 200);
  assert.ok(req.body.demo_code, 'demo mode returns the code');
  assert.equal((await anon('POST', '/api/auth/reset-confirm', { phone, code: '000000', password: 'brand-new-pass' })).status, 400);
  assert.equal((await anon('POST', '/api/auth/reset-confirm', { phone, code: req.body.demo_code, password: 'brand-new-pass' })).status, 200);
  assert.equal((await anon('POST', '/api/auth/login', { phone, password: 'test-password-1' })).status, 400); // old password refused
  assert.equal((await anon('POST', '/api/auth/login', { phone, password: 'brand-new-pass' })).status, 200);
  assert.equal((await anon('POST', '/api/auth/reset-request', { phone: '08000000000' })).status, 200); // unknown numbers get the same answer
});

test('admin reset, member reset request and change password', async () => {
  const phone = '08088880001';
  await login(client(), phone, { name: 'No Email Person' });
  assert.equal((await anon('POST', '/api/auth/reset-request-admin', { phone })).status, 200);
  const list = (await admin('GET', '/api/admin/reset-requests')).body;
  const row = list.find((x) => x.phone === '2348088880001');
  assert.ok(row, 'request appears for admin');
  const r = await admin('POST', `/api/admin/users/${row.id}/reset-password`, {});
  assert.equal(r.status, 200);
  assert.ok(r.body.password.length >= 8);
  assert.equal((await anon('POST', '/api/auth/login', { phone, password: r.body.password })).status, 200);
  assert.equal((await admin('GET', '/api/admin/reset-requests')).body.some((x) => x.id === row.id), false); // closed
  const me = client(); await anon('POST', '/api/auth/login', { phone, password: r.body.password });
  const ok = await anon('POST', '/api/auth/login', { phone, password: r.body.password });
  assert.equal(ok.status, 200);
  const c2 = client();
  const sign = await c2('POST', '/api/auth/login', { phone, password: r.body.password });
  assert.equal((await c2('POST', '/api/me/password', { current: 'wrong-current', password: 'another-pass-1' })).status, 400);
  assert.equal((await c2('POST', '/api/me/password', { current: r.body.password, password: 'another-pass-1' })).status, 200);
  assert.equal((await anon('POST', '/api/auth/login', { phone, password: 'another-pass-1' })).status, 200);
  assert.equal((await buyer('POST', `/api/admin/users/${row.id}/reset-password`, {})).status, 403);
});

test('city market counts listings by state too', async () => {
  const p = await admin('POST', '/api/properties', { title: 'Tarauni plot', price: 2000000, state: 'Kano', city: 'Tarauni' });
  await admin('POST', `/api/properties/${p.body.id}/submit`);
  const kano = (await anon('GET', '/api/markets')).body.featured.find((c) => c.city === 'Kano');
  assert.ok(kano.n >= 1, 'Kano card counts the Tarauni listing');
  assert.ok((await anon('GET', '/api/properties?city=Kano&limit=50')).body.items.some((x) => x.title === 'Tarauni plot'));
});

test('markets page lists every state, counting listings by state', async () => {
  const m = (await anon('GET', '/api/markets')).body;
  assert.equal(m.states.length, 37);
  assert.ok(m.states.find((s) => s.city === 'Kano').n >= 1);
  assert.equal(m.states.find((s) => s.city === 'Yobe').n, 0);
});

test('password login promotes a configured admin phone that was created as an agent', async () => {
  const c = client();
  await signup(c, { phone: '2348011111111', password: 'test-password-1', name: 'Boss', role: 'agent' });
  const { db: d } = require('../server/db');
  d.prepare("UPDATE users SET role = 'agent' WHERE phone = '2348011111111'").run();
  const r = await c('POST', '/api/auth/login', { phone: '2348011111111', password: 'test-password-1' });
  assert.equal(r.body.user.role, 'admin');
});

test('public and members only ever see Dangaske contacts on listings and profiles', async () => {
  const { setSetting } = require('../server/db');
  setSetting('support_whatsapp', '2348000099999');
  const agentPhone = '08044440001', buyerPhone = '08044440002';
  const agentC = client(), buyerC = client(), pub = client(), otherAgentC = client();
  await login(otherAgentC, '08044440003', { name: 'Other Agent', role: 'agent' });
  const agentUser = await login(agentC, agentPhone, { name: 'Leak Agent', role: 'agent' });
  await login(buyerC, buyerPhone, { name: 'Leak Buyer' });
  db.prepare("UPDATE users SET verified = 1, kyc_status = 'approved' WHERE id = ?").run(agentUser.id);
  const created = await agentC('POST', '/api/properties', { title: 'Leak test house', purpose: 'sale', type: 'house', price: 45000000, city: 'Kano', state: 'Kano', bedrooms: 3, contact_phone: agentPhone, address: '1 Test Rd' });
  const pid = created.body.id;
  await agentC('POST', `/api/properties/${pid}/submit`);
  assert.equal(db.prepare('SELECT status FROM properties WHERE id = ?').get(pid).status, 'active');
  await agentC('POST', '/api/requests', { type: 'house', purpose: 'buy', state: 'Kano', details: 'Leak test request', contact_phone: buyerPhone });

  const leaks = (body) => ['2348044440001', '2348044440002', '08044440001', '08044440002'].filter((n) => JSON.stringify(body).includes(n));
  const urls = [
    '/api/properties', `/api/properties/${pid}`, `/api/properties?limit=8`, '/api/agents', '/api/agents?type=service',
    `/api/agents/${agentUser.id}`, '/api/requests', '/api/markets', '/api/spvs', '/api/stats', '/api/meta', `/api/properties?owner=${agentUser.id}`,
  ];
  for (const [who, c] of [['public', pub], ['buyer', buyerC], ['another agent', otherAgentC]]) {
    for (const url of urls) {
      const r = await c('GET', url);
      assert.deepEqual(leaks(r.body), [], `${who} sees a member number on ${url}`);
    }
    const page = await fetch(`${base}/p/${pid}`).then((x) => x.text());
    assert.equal(['2348044440001', '08044440001'].some((n) => page.includes(n)), false, `${who} page leaks agent number`);
  }
  // Public listing contact is always Dangaske's number.
  const full = await agentC('GET', `/api/properties/${pid}`);
  assert.equal(full.body.contact_phone, '08044440001'); // the owner sees the number they entered
  const listed = (await pub('GET', '/api/properties?limit=8')).body.items.find((p) => p.id === pid);
  if (listed.contact_phone !== undefined) assert.equal(listed.contact_phone, '2348000099999'); // any contact shown is Dangaske's
  const shown = await buyerC('GET', `/api/properties/${pid}`);
  if (shown.body.contact_phone !== undefined) assert.equal(shown.body.contact_phone, '2348000099999');
});

test('sign-up needs the WhatsApp code sent to that number', async () => {
  const c = client();
  const phone = '08077770001';
  const fields = { phone, password: 'whatsapp-pass-1', name: 'Code Checker' };
  // No code, or a code that was never requested: refused.
  assert.equal((await c('POST', '/api/auth/register', fields)).status, 400);
  assert.equal((await c('POST', '/api/auth/register', { ...fields, code: '123456' })).status, 400);
  const sc = await c('POST', '/api/auth/signup-code', { phone });
  assert.equal(sc.status, 200);
  assert.equal(sc.body.needs_code, true);
  assert.match(sc.body.demo_code, /^\d{6}$/);
  const wrong = sc.body.demo_code === '000000' ? '111111' : '000000';
  assert.equal((await c('POST', '/api/auth/register', { ...fields, code: wrong })).status, 400);
  assert.equal((await c('POST', '/api/auth/signup-code', { phone })).status, 429); // one code a minute
  const ok = await c('POST', '/api/auth/register', { ...fields, code: sc.body.demo_code });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const { db: d } = require('../server/db');
  assert.equal(d.prepare("SELECT phone_verified FROM users WHERE phone = '2348077770001'").get().phone_verified, 1);
  // The code is single-use.
  assert.equal((await client()('POST', '/api/auth/register', { phone: '08077770001', password: 'x-pass-1234', name: 'Again', code: sc.body.demo_code })).status, 409);
  assert.equal((await anon('GET', '/api/me')).body.config.signup_code, true);
});

test('sign-up needs only role, name and phone; password and email come later', async () => {
  const c = client();
  const phone = '08077770002';
  const sc = await c('POST', '/api/auth/signup-code', { phone });
  const reg = await c('POST', '/api/auth/register', { phone, name: 'Quick Signup', role: 'agency', code: sc.body.demo_code });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal(reg.body.user.has_password, false);
  assert.equal(reg.body.user.email, '');
  assert.equal(reg.body.user.account_type, 'agency');
  // No password yet: password sign-in explains what to do, a WhatsApp code works.
  const other = client();
  const pw = await other('POST', '/api/auth/login', { phone, password: 'anything-123' });
  assert.equal(pw.status, 400);
  assert.match(pw.body.error, /WhatsApp code/);
  const otp = await other('POST', '/api/auth/request-otp', { phone });
  assert.equal(otp.status, 200);
  const v = await other('POST', '/api/auth/verify', { phone, code: otp.body.demo_code });
  assert.equal(v.status, 200);
  assert.equal(v.body.user.name, 'Quick Signup');
  // First password needs no current one; after that the current one is required.
  assert.equal((await other('POST', '/api/me/password', { password: 'first-pass-1' })).status, 200);
  assert.equal((await other('POST', '/api/me/password', { password: 'second-pass-1' })).status, 400);
  assert.equal((await client()('POST', '/api/auth/login', { phone, password: 'first-pass-1' })).status, 200);
  assert.equal((await other('GET', '/api/me')).body.user.has_password, true);
  // Codes are only for existing accounts; new numbers must sign up.
  assert.equal((await client()('POST', '/api/auth/request-otp', { phone: '08077770003' })).status, 404);
  assert.equal((await client()('POST', '/api/auth/verify', { phone: '08077770003', code: '123456' })).status, 404);
});

test('public API lists active listings without contacts, exact addresses or private media', async () => {
  const agentPhone = '08055550001';
  const agentC = client(), pub = client();
  const agentUser = await login(agentC, agentPhone, { name: 'API Agent', role: 'agent' });
  db.prepare("UPDATE users SET verified = 1, kyc_status = 'approved' WHERE id = ?").run(agentUser.id);
  const created = await agentC('POST', '/api/properties', { title: 'API test house', purpose: 'sale', type: 'house', price: 30000000, city: 'Kano', state: 'Kano', bedrooms: 2, contact_phone: agentPhone, address: '9 Secret Close', description: 'A lovely house.' });
  const pid = created.body.id;
  await agentC('POST', `/api/properties/${pid}/submit`);

  const list = await pub('GET', '/api/v1/listings?city=Kano&limit=48');
  assert.equal(list.status, 200);
  const item = list.body.items.find((p) => p.id === pid);
  assert.ok(item, 'active listing is in the public API');
  const text = JSON.stringify(list.body);
  assert.equal(text.includes('9 Secret Close'), false, 'exact address is not public');
  assert.equal(text.includes(agentPhone), false, 'agent number is not public');
  assert.equal('contact_phone' in item, false);
  assert.equal('lat' in item || 'map_url' in item, false);
  assert.equal(item.url, `${require('../server/config').BASE_URL}/p/${pid}`);

  const one = await pub('GET', `/api/v1/listings/${pid}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.title, 'API test house');

  // Drafts are not public.
  const draft = await agentC('POST', '/api/properties', { title: 'API draft', purpose: 'sale', type: 'house', price: 1000000, city: 'Kano', state: 'Kano', bedrooms: 1, contact_phone: agentPhone });
  assert.equal((await pub('GET', `/api/v1/listings/${draft.body.id}`)).status, 404);

  const docs = await pub('GET', '/api/v1');
  assert.equal(docs.body.read_only, true);
});

test('admin-set rules: part payments and risk review hold escrows until admin clears them', async () => {
  const { setSetting } = require('../server/db');
  const newAgent = async (phone) => {
    const c = client();
    const u = await login(c, phone, { name: `Rules agent ${phone}`, role: 'agent' });
    db.prepare("UPDATE users SET verified = 1, kyc_status = 'approved' WHERE id = ?").run(u.id);
    return c;
  };
  const listing = async (c, phone, price) => {
    const r = await c('POST', '/api/properties', { title: `Rules house ${price}`, purpose: 'sale', type: 'house', price, city: 'Kano', state: 'Kano', bedrooms: 2, contact_phone: phone });
    await c('POST', `/api/properties/${r.body.id}/submit`);
    return r.body.id;
  };
  const verifiedBuyer = async (phone) => {
    const c = client();
    const u = await login(c, phone, { name: `Rules buyer ${phone}` });
    db.prepare("UPDATE users SET kyc_status = 'approved', created_at = datetime('now','-400 days') WHERE id = ?").run(u.id);
    return c;
  };

  // Part payments: off by default, then on with a 30% minimum.
  setSetting('aml_enabled', '0');
  setSetting('partial_escrow_enabled', '0');
  const ag1 = await newAgent('08066660001');
  const pid1 = await listing(ag1, '08066660001', 10000000);
  const b1 = await verifiedBuyer('08066660002');
  const e1 = await b1('POST', `/api/properties/${pid1}/escrow`, { amount: 10000000 });
  const due = e1.body.amount + e1.body.fee - e1.body.credit;
  assert.equal((await b1('POST', `/api/escrows/${e1.body.id}/pay`, { amount: 3500000 })).status, 409); // partial off
  setSetting('partial_escrow_enabled', '1');
  setSetting('partial_escrow_min_pct', '30');
  assert.equal((await b1('POST', `/api/escrows/${e1.body.id}/pay`, { amount: 1000000 })).status, 400); // below minimum
  const part = await b1('POST', `/api/escrows/${e1.body.id}/pay`, { amount: 3500000 });
  assert.ok(part.body.reference);
  await b1('POST', `/api/payments/demo/${part.body.reference}`);
  let row = db.prepare('SELECT status, paid FROM escrows WHERE id = ?').get(e1.body.id);
  assert.equal(row.status, 'partially_funded');
  assert.equal(row.paid, 3500000);
  // The property stays held while part-funded, so another buyer cannot open escrow.
  const other = await verifiedBuyer('08066660003');
  assert.equal((await other('POST', `/api/properties/${pid1}/escrow`, { amount: 10000000 })).status, 409);
  // The buyer pays the balance (no amount sent), and the escrow becomes funded.
  const balance = await b1('POST', `/api/escrows/${e1.body.id}/pay`);
  await b1('POST', `/api/payments/demo/${balance.body.reference}`);
  row = db.prepare('SELECT status, paid FROM escrows WHERE id = ?').get(e1.body.id);
  assert.equal(row.status, 'funded');
  assert.equal(row.paid, due);
  setSetting('partial_escrow_enabled', '0');

  // Risk checks: a large escrow from a new, unverified buyer is held until admin clears it.
  setSetting('aml_enabled', '1');
  setSetting('aml_block', '1');
  setSetting('aml_review_score', '50');
  setSetting('aml_high_value', '5000000');
  setSetting('aml_new_account_days', '7');
  const ag2 = await newAgent('08066660004');
  const pid2 = await listing(ag2, '08066660004', 20000000);
  const newBuyer = client();
  await login(newBuyer, '08066660005', { name: 'Risky buyer' });
  const e2 = await newBuyer('POST', `/api/properties/${pid2}/escrow`, { amount: 20000000 });
  const flagged = db.prepare('SELECT risk_score, risk_flags, risk_cleared FROM escrows WHERE id = ?').get(e2.body.id);
  assert.ok(flagged.risk_score >= 50, `score ${flagged.risk_score}`);
  assert.match(flagged.risk_flags, /High-value/);
  assert.match(flagged.risk_flags, /not identity-verified/);
  assert.equal((await newBuyer('POST', `/api/escrows/${e2.body.id}/pay`)).status, 409); // held
  assert.equal((await newBuyer('POST', `/api/escrows/${e2.body.id}/pay`)).status, 409);
  assert.equal((await admin('POST', `/api/admin/escrows/${e2.body.id}/risk-clear`, { note: 'Checked ID' })).status, 200);
  assert.ok((await newBuyer('POST', `/api/escrows/${e2.body.id}/pay`)).body.reference);

  // Turning risk checks off leaves escrows alone.
  setSetting('aml_enabled', '0');
  setSetting('aml_block', '0');
  setSetting('partial_escrow_enabled', '0');
});

test('WhatsApp webhook is passed on, unchanged and signed, to a second system on the same number', async () => {
  const http = require('http');
  const crypto = require('crypto');
  const config = require('../server/config');
  const received = [];
  const sink = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => { received.push({ body: data, sig: req.headers['x-hub-signature-256'] }); res.end('ok'); });
  });
  await new Promise((r) => sink.listen(0, '127.0.0.1', r));
  const oldSecret = config.WHATSAPP_APP_SECRET, oldCrm = config.WHATSAPP_CRM_WEBHOOK;
  config.WHATSAPP_APP_SECRET = 'fwd-test-secret';
  try {
    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const sig = 'sha256=' + crypto.createHmac('sha256', 'fwd-test-secret').update(payload).digest('hex');
    const post = () => fetch(`${base}/api/whatsapp/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig }, body: payload });

    config.WHATSAPP_CRM_WEBHOOK = '';
    assert.equal((await post()).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(received.length, 0, 'nothing forwarded when no CRM URL is set');

    config.WHATSAPP_CRM_WEBHOOK = `http://127.0.0.1:${sink.address().port}/webhook`;
    assert.equal((await post()).status, 200);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(received.length, 1);
    assert.equal(received[0].body, payload);
    assert.equal(received[0].sig, sig);
  } finally {
    config.WHATSAPP_APP_SECRET = oldSecret;
    config.WHATSAPP_CRM_WEBHOOK = oldCrm;
    sink.close();
  }
});

test('an agent who has not been accepted by admin cannot post, including by WhatsApp', async () => {
  const listings = require('../server/listings');
  db.prepare("INSERT INTO users(phone, name, role, account_type, verified) VALUES('2348099990002', 'New Agent', 'agent', 'agent', 0)").run();
  const newAgent = db.prepare('SELECT * FROM users WHERE phone = ?').get('2348099990002');
  // The WhatsApp bot and the website both create listings through createProperty, so the gate lives there.
  assert.throws(() => listings.createProperty(newAgent, { title: 'Bot draft', price: 1000000 }), /waiting for admin approval/);
  assert.throws(() => listings.submit({ id: 0, status: 'draft' }, newAgent), /waiting for admin approval/);
  // Admin accepts the agent, then posting works.
  assert.equal((await admin('POST', `/api/admin/users/${newAgent.id}/verify`, {})).status, 200);
  const made = listings.createProperty(db.prepare('SELECT * FROM users WHERE id = ?').get(newAgent.id), { title: 'Accepted bot draft', price: 1000000, city: 'Kano', state: 'Kano' });
  assert.ok(made.id);
});

test('WhatsApp bot will not change listings for an agent who is not yet accepted', async () => {
  const listingsMod = require('../server/listings');
  const whatsapp = require('../server/whatsapp');
  const agentRow = db.prepare("SELECT * FROM users WHERE phone = '2348099990002'").get();
  db.prepare("UPDATE users SET verified = 1 WHERE id = ?").run(agentRow.id);
  const p = listingsMod.createProperty(agentRow, { title: 'Bot guarded house', price: 5000000, city: 'Kano', state: 'Kano' });
  db.prepare("UPDATE users SET verified = 0 WHERE id = ?").run(agentRow.id);
  whatsapp.handleWebhook({ entry: [{ changes: [{ value: { messages: [{ from: agentRow.phone, id: 'wamid.gate1', type: 'text', text: { body: `PRICE ${p.id} 1` } }] } }] }] });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(db.prepare('SELECT price FROM properties WHERE id = ?').get(p.id).price, 5000000);
  db.prepare("UPDATE users SET verified = 1 WHERE id = ?").run(agentRow.id);
});
