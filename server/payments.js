// Payments (Paystack) for: pay-to-view unlocks, escrow funding and easy-buy instalments.
// Without PAYSTACK_SECRET_KEY the site runs in demo mode: a "simulate payment" page stands in
// for the checkout so every flow can be tried end to end. Demo mode is disabled in production.
const crypto = require('crypto');
const config = require('./config');
const { db, getSetting } = require('./db');
const { HttpError } = require('./auth');
const listings = require('./listings');
const push = require('./push');
const payscrow = require('./payscrow');

const DEMO = !config.PAYMENTS_LIVE;
/** Extra payment purposes register here: purpose -> (payment, alreadyPaid, afterCommit[]) => { redirect, message } */
const handlers = {};

async function paystack(method, path, body) {
  const res = await fetch(`https://api.paystack.co${path}`, {
    method,
    headers: { Authorization: `Bearer ${config.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.status) throw new HttpError(502, `Payment provider error: ${json.message || res.status}`);
  return json.data;
}

/** The company account customers pay into. Set in Admin > Settings; when present, bank transfer is the payment method. */
function bankDetails() {
  const number = String(getSetting('bank_account_number') || '').replace(/\D/g, '');
  const name = String(getSetting('bank_account_name') || '').trim();
  return number && name ? { bank: String(getSetting('bank_name') || '').trim(), number, name } : null;
}

/** Start a payment. Returns { reference, url } - the browser is sent to url. */
async function start(user, purpose, targetId, amount) {
  if (!(amount > 0)) throw new HttpError(400, 'Nothing to pay.');
  if (bankDetails()) {
    // Bank transfer: the customer pays into the company account quoting this reference; an admin confirms receipt.
    const reference = `DG-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    db.prepare('INSERT INTO payments(reference, user_id, purpose, target_id, amount, provider) VALUES(?,?,?,?,?,?)')
      .run(reference, user.id, purpose, targetId, amount, 'transfer');
    return { reference, url: `/pay/transfer?reference=${reference}` };
  }
  if (DEMO && !config.DEMO_PAYMENTS_OK) throw new HttpError(503, 'Payments are not configured yet. Please contact support.');
  const reference = `DG-${purpose.slice(0, 3).toUpperCase()}-${crypto.randomBytes(9).toString('hex')}`;
  db.prepare('INSERT INTO payments(reference, user_id, purpose, target_id, amount, provider) VALUES(?,?,?,?,?,?)')
    .run(reference, user.id, purpose, targetId, amount, DEMO ? 'demo' : 'paystack');
  if (DEMO) return { reference, url: `/pay/demo?reference=${reference}` };
  const data = await paystack('POST', '/transaction/initialize', {
    email: `${user.phone}@members.${new URL(config.BASE_URL).hostname.replace(/^localhost$/, 'dangida.local')}`,
    amount: amount * 100, // kobo
    currency: 'NGN',
    reference,
    callback_url: `${config.BASE_URL}/pay/return`,
    metadata: { purpose, target_id: targetId, phone: user.phone },
  });
  return { reference, url: data.authorization_url };
}

const escrowEvent = (escrowId, actorId, event, note = '') =>
  db.prepare('INSERT INTO escrow_events(escrow_id, actor_id, event, note) VALUES(?,?,?,?)').run(escrowId, actorId, event, note);

/** Total the buyer must pay into an escrow: price + fee - fees already credited. */
const escrowDue = (e) => e.amount + e.fee - e.credit;
const HELD = "('funded','partially_funded','disputed')";
const partialEnabled = () => getSetting('partial_escrow_enabled') === '1';

/** Admin-set risk rules. Returns a score and the reasons for it. */
function assessRisk(e) {
  if (getSetting('aml_enabled') !== '1') return { score: 0, flags: [] };
  const flags = [];
  let score = 0;
  const buyer = db.prepare('SELECT created_at, kyc_status FROM users WHERE id = ?').get(e.buyer_id);
  const highValue = Number(getSetting('aml_high_value')) || 0;
  if (highValue && escrowDue(e) >= highValue) { score += 40; flags.push('High-value amount'); }
  const days = Number(getSetting('aml_new_account_days')) || 0;
  const ageDays = (Date.now() - Date.parse(String(buyer.created_at).replace(' ', 'T') + 'Z')) / 86400000;
  if (days && ageDays < days) { score += 30; flags.push(`Buyer account under ${days} days old`); }
  if (buyer.kyc_status !== 'approved') { score += 20; flags.push('Buyer not identity-verified'); }
  const open = db.prepare(`SELECT COUNT(*) AS n FROM escrows WHERE buyer_id = ? AND id != ? AND status IN ('awaiting_payment','partially_funded','funded','disputed')`).get(e.buyer_id, e.id).n;
  const maxOpen = Number(getSetting('aml_max_open_escrows')) || 0;
  if (maxOpen && open >= maxOpen) { score += 20; flags.push(`${open + 1} open escrows for this buyer`); }
  return { score, flags };
}
const reviewNeeded = (e) => getSetting('aml_enabled') === '1' && e.risk_score >= (Number(getSetting('aml_review_score')) || 0) && !e.risk_cleared;

/** Apply a successful payment exactly once. Returns where to send the payer next. */
function fulfil(payment) {
  const after = [];
  const result = db.transaction(() => {
    const fresh = db.prepare('SELECT * FROM payments WHERE id = ?').get(payment.id);
    const already = fresh.status === 'paid';
    if (!already) db.prepare("UPDATE payments SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(fresh.id);

    if (fresh.purpose === 'unlock') {
      if (!already) db.prepare('INSERT OR IGNORE INTO unlocks(user_id, property_id, payment_id) VALUES(?,?,?)').run(fresh.user_id, fresh.target_id, fresh.id);
      return { redirect: `/p/${fresh.target_id}`, message: 'Full details unlocked.' };
    }

    if (fresh.purpose === 'escrow') {
      const e = db.prepare('SELECT * FROM escrows WHERE id = ?').get(fresh.target_id);
      if (!already && e && ['awaiting_payment', 'partially_funded'].includes(e.status)) {
        const paid = e.paid + fresh.amount;
        const due = escrowDue(e);
        // PayScrow collects the whole amount in one go; bank and card payments may be partial when admin allows it.
        const full = fresh.provider === 'payscrow' || paid >= due;
        const status = full ? 'funded' : 'partially_funded';
        db.prepare("UPDATE escrows SET status = ?, paid = ?, updated_at = datetime('now') WHERE id = ?").run(status, paid, e.id);
        escrowEvent(e.id, fresh.user_id, full ? 'funded' : 'part-funded', `Payment ${fresh.reference}: ${listings.naira(fresh.amount)} of ${listings.naira(due)}`);
        const p = listings.getProperty(e.property_id);
        after.push(() => {
          if (full) {
            push.notify({ userId: e.seller_id, title: 'Escrow funded', body: `A buyer has paid into escrow for ${p.title}.`, url: '/dashboard' });
            push.notifyAdmins({ title: 'Escrow funded', body: `${listings.naira(e.amount)} held for ${p.title}`, url: '/admin' });
          } else {
            push.notify({ userId: e.seller_id, title: 'Part-payment into escrow', body: `${listings.naira(paid)} of ${listings.naira(due)} paid for ${p.title}.`, url: '/dashboard' });
            push.notifyAdmins({ title: 'Escrow part-funded', body: `${listings.naira(paid)} of ${listings.naira(due)} held for ${p.title}`, url: '/admin' });
          }
        });
      }
      return { redirect: '/dashboard?tab=escrow', message: 'Escrow funded. Your money is held safely until you confirm.' };
    }

    if (fresh.purpose === 'installment') {
      const inst = db.prepare('SELECT * FROM installments WHERE id = ?').get(fresh.target_id);
      if (!already && inst && inst.status !== 'paid') {
        db.prepare("UPDATE installments SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(inst.id);
        const left = db.prepare("SELECT COUNT(*) AS n FROM installments WHERE subscription_id = ? AND status != 'paid'").get(inst.subscription_id).n;
        db.prepare('UPDATE subscriptions SET status = ? WHERE id = ?').run(left === 0 ? 'completed' : 'active', inst.subscription_id);
        const sub = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(inst.subscription_id);
        const p = listings.getProperty(sub.property_id);
        after.push(() => {
          push.notifyAdmins({
            title: left === 0 ? 'Easy-buy plan completed' : inst.seq === 0 ? 'Easy-buy deposit paid' : 'Easy-buy instalment paid',
            body: `${listings.naira(inst.amount)} for ${p.title}`, url: '/admin',
          });
        });
      }
      return { redirect: '/dashboard?tab=plans', message: 'Payment received. Thank you!' };
    }
    if (fresh.purpose === 'investment') {
      const inv = db.prepare('SELECT * FROM investments WHERE id = ?').get(fresh.target_id);
      if (!already && inv && inv.status === 'pending') {
        db.prepare("UPDATE investments SET status = 'active' WHERE id = ?").run(inv.id);
        const s = db.prepare('SELECT * FROM spvs WHERE id = ?').get(inv.spv_id);
        const units = db.prepare("SELECT COALESCE(SUM(units),0) AS n FROM investments WHERE spv_id = ? AND status = 'active'").get(s.id).n;
        if (units >= s.total_units && s.status === 'open') db.prepare("UPDATE spvs SET status = 'funded' WHERE id = ?").run(s.id);
        after.push(() => {
          push.notifyAdmins({
            title: units > s.total_units ? 'Investment offer OVERSUBSCRIBED - review' : units >= s.total_units ? 'Investment offer fully funded' : 'New investment',
            body: `${inv.units} unit(s), ${listings.naira(inv.amount)} in ${s.title}`, url: '/admin?tab=invest',
          });
        });
      }
      return { redirect: '/invest?step=4', message: 'Investment confirmed. Your units are in your portfolio.' };
    }
    if (handlers[fresh.purpose]) return handlers[fresh.purpose](fresh, already, after);
    return { redirect: '/dashboard', message: 'Payment received.' };
  })();
  for (const fn of after) fn();
  return result;
}

/** Confirm a payment with the provider (used by the return page and the webhook). */
async function verify(reference) {
  const payment = db.prepare('SELECT * FROM payments WHERE reference = ?').get(String(reference || ''));
  if (!payment) throw new HttpError(404, 'Payment not found.');
  if (payment.status === 'paid') return { paid: true, ...fulfil(payment) };
  if (payment.provider !== 'paystack') return { paid: false };
  const data = await paystack('GET', `/transaction/verify/${encodeURIComponent(payment.reference)}`);
  if (data.status === 'success' && data.amount >= payment.amount * 100 && data.currency === 'NGN') {
    return { paid: true, ...fulfil(payment) };
  }
  if (data.status === 'failed' || data.status === 'abandoned') db.prepare("UPDATE payments SET status = 'failed' WHERE id = ?").run(payment.id);
  return { paid: false, status: data.status };
}

/** Demo checkout confirmation - only the payer, only when no payment provider is configured. */
function demoConfirm(user, reference) {
  if (!DEMO || !config.DEMO_PAYMENTS_OK) throw new HttpError(404, 'Not available.');
  const payment = db.prepare("SELECT * FROM payments WHERE reference = ? AND provider = 'demo'").get(String(reference || ''));
  if (!payment || payment.user_id !== user.id) throw new HttpError(404, 'Payment not found.');
  return { paid: true, ...fulfil(payment) };
}

function demoInfo(user, reference) {
  if (!DEMO || !config.DEMO_PAYMENTS_OK) throw new HttpError(404, 'Not available.');
  const payment = db.prepare("SELECT reference, amount, purpose, status, user_id FROM payments WHERE reference = ? AND provider = 'demo'").get(String(reference || ''));
  if (!payment || payment.user_id !== user.id) throw new HttpError(404, 'Payment not found.');
  return payment;
}

/** Paystack webhook: verify the signature, then re-verify the transaction with the API. */
async function webhook(rawBody, signature) {
  if (!config.PAYMENTS_LIVE) return false;
  const expected = crypto.createHmac('sha512', config.PAYSTACK_SECRET_KEY).update(rawBody).digest('hex');
  const given = String(signature || '');
  if (given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return false;
  const event = JSON.parse(rawBody.toString('utf8'));
  if (event.event === 'charge.success' && event.data && event.data.reference) {
    await verify(event.data.reference).catch((e) => console.error('Webhook verify failed:', e.message));
  }
  return true;
}

// ---------- Easy-buy plans ----------

function quote(price, plan) {
  const total = Math.round(price * (1 + plan.markup_pct / 100));
  const deposit = Math.round((total * plan.deposit_pct) / 100);
  const monthly = Math.ceil((total - deposit) / plan.months);
  return { plan_id: plan.id, name: plan.name, months: plan.months, deposit_pct: plan.deposit_pct, markup_pct: plan.markup_pct, total, deposit, monthly };
}

function subscribe(user, property, planId) {
  if (property.status !== 'active') throw new HttpError(409, 'This property is no longer available.');
  if (!property.easy_buy) throw new HttpError(400, 'Easy-buy is not available on this property.');
  const plan = db.prepare('SELECT * FROM plans WHERE id = ? AND active = 1').get(Number(planId) || 0);
  if (!plan) throw new HttpError(404, 'Plan not found.');
  const open = db.prepare("SELECT id FROM subscriptions WHERE user_id = ? AND property_id = ? AND status IN ('pending','active')").get(user.id, property.id);
  if (open) throw new HttpError(409, 'You already have a plan on this property. See your dashboard.');
  const q = quote(property.price, plan);
  return db.transaction(() => {
    const id = db
      .prepare('INSERT INTO subscriptions(user_id, property_id, plan_id, plan_name, total) VALUES(?,?,?,?,?)')
      .run(user.id, property.id, plan.id, plan.name, q.total).lastInsertRowid;
    const ins = db.prepare("INSERT INTO installments(subscription_id, seq, due_date, amount) VALUES(?,?,date('now', ?),?)");
    ins.run(id, 0, '+0 months', q.deposit);
    let remaining = q.total - q.deposit;
    for (let i = 1; i <= plan.months; i++) {
      const amount = i === plan.months ? remaining : Math.min(q.monthly, remaining);
      remaining -= amount;
      ins.run(id, i, `+${i} months`, amount);
    }
    return id;
  })();
}

function subscriptionsFor(where, ...args) {
  const subs = db
    .prepare(
      `SELECT s.*, p.title AS property_title, u.name AS user_name, u.phone AS user_phone
         FROM subscriptions s JOIN properties p ON p.id = s.property_id JOIN users u ON u.id = s.user_id
        WHERE ${where} ORDER BY s.id DESC LIMIT 100`
    )
    .all(...args);
  for (const s of subs) {
    s.installments = db.prepare('SELECT id, seq, due_date, amount, status, paid_at FROM installments WHERE subscription_id = ? ORDER BY seq').all(s.id);
    s.paid = s.installments.filter((i) => i.status === 'paid').reduce((a, i) => a + i.amount, 0);
  }
  return subs;
}

async function payInstallment(user, installmentId) {
  const inst = db
    .prepare('SELECT i.*, s.user_id, s.status AS sub_status FROM installments i JOIN subscriptions s ON s.id = i.subscription_id WHERE i.id = ?')
    .get(Number(installmentId) || 0);
  if (!inst || inst.user_id !== user.id) throw new HttpError(404, 'Instalment not found.');
  if (inst.status === 'paid') throw new HttpError(409, 'This instalment is already paid.');
  if (inst.sub_status === 'cancelled') throw new HttpError(409, 'This plan was cancelled.');
  const earlier = db.prepare("SELECT 1 FROM installments WHERE subscription_id = ? AND seq < ? AND status != 'paid'").get(inst.subscription_id, inst.seq);
  if (earlier) throw new HttpError(409, 'Please pay earlier instalments first.');
  return start(user, 'installment', inst.id, inst.amount);
}

// ---------- Escrow ----------

function createEscrow(user, property, { amount, note }) {
  if (property.status !== 'active') throw new HttpError(409, 'This property is no longer available.');
  if (property.owner_id === user.id) throw new HttpError(400, 'You cannot open escrow on your own listing.');
  const held = db.prepare(`SELECT 1 FROM escrows WHERE property_id = ? AND status IN ${HELD}`).get(property.id);
  if (held) throw new HttpError(409, 'Another buyer already has this property in escrow.');
  const mine = db.prepare("SELECT id FROM escrows WHERE property_id = ? AND buyer_id = ? AND status = 'awaiting_payment'").get(property.id, user.id);
  if (mine) return mine.id;
  const amt = listings.int(amount) || property.price;
  // With PayScrow the escrow provider's own charge applies instead of ours.
  const fee = payscrow.enabled() ? 0 : Math.round((amt * Number(getSetting('escrow_fee_pct') || 0)) / 100);
  // Fees already paid to view or inspect this property are credited towards the purchase.
  const credit = Math.min(fee + amt - 1, db
    .prepare(`SELECT COALESCE(SUM(amount),0) AS n FROM payments WHERE user_id = ? AND status = 'paid' AND (
                (purpose = 'unlock' AND target_id = ?) OR (purpose = 'inspection' AND target_id IN (SELECT id FROM inspections WHERE property_id = ?)))`)
    .get(user.id, property.id, property.id).n);
  const id = db
    .prepare('INSERT INTO escrows(property_id, buyer_id, seller_id, amount, fee, note, credit) VALUES(?,?,?,?,?,?,?)')
    .run(property.id, user.id, property.owner_id, amt, fee, listings.str(note, 500), credit).lastInsertRowid;
  const risk = assessRisk(mustEscrow(id));
  db.prepare('UPDATE escrows SET risk_score = ?, risk_flags = ? WHERE id = ?').run(risk.score, risk.flags.join('; '), id);
  if (risk.score >= (Number(getSetting('aml_review_score')) || 0) && getSetting('aml_enabled') === '1') {
    escrowEvent(id, user.id, 'flagged', risk.flags.join('; '));
    push.notifyAdmins({ title: 'Escrow flagged for review', body: `${property.title}: ${risk.flags.join(', ')}`, url: '/admin' });
  }
  escrowEvent(id, user.id, 'opened', listings.str(note, 500));
  push.notify({ userId: property.owner_id, title: 'Escrow opened', body: `A buyer opened escrow for ${property.title} (${listings.naira(amt)}).`, url: '/dashboard' });
  return id;
}

function escrowsFor(where, ...args) {
  const rows = db
    .prepare(
      `SELECT e.*, p.title AS property_title, b.name AS buyer_name, b.phone AS buyer_phone, s.name AS seller_name, s.phone AS seller_phone
         FROM escrows e JOIN properties p ON p.id = e.property_id JOIN users b ON b.id = e.buyer_id JOIN users s ON s.id = e.seller_id
        WHERE ${where} ORDER BY e.id DESC LIMIT 100`
    )
    .all(...args);
  for (const e of rows) e.events = db.prepare('SELECT event, note, created_at FROM escrow_events WHERE escrow_id = ? ORDER BY id').all(e.id);
  return rows;
}

function mustEscrow(id) {
  const e = db.prepare('SELECT * FROM escrows WHERE id = ?').get(Number(id) || 0);
  if (!e) throw new HttpError(404, 'Escrow not found.');
  return e;
}

async function payEscrow(user, id, amount) {
  const e = mustEscrow(id);
  if (e.buyer_id !== user.id) throw new HttpError(404, 'Escrow not found.');
  if (!['awaiting_payment', 'partially_funded'].includes(e.status)) throw new HttpError(409, 'This escrow is not awaiting payment.');
  const held = db.prepare(`SELECT 1 FROM escrows WHERE property_id = ? AND id != ? AND status IN ${HELD}`).get(e.property_id, e.id);
  if (held) throw new HttpError(409, 'Another buyer already has this property in escrow.');

  // Risk review: a flagged escrow waits for admin when admin has switched blocking on.
  const risk = assessRisk(e);
  db.prepare('UPDATE escrows SET risk_score = ?, risk_flags = ? WHERE id = ?').run(risk.score, risk.flags.join('; '), e.id);
  const fresh = mustEscrow(id);
  if (reviewNeeded(fresh) && getSetting('aml_block') === '1') {
    throw new HttpError(409, 'This escrow is under review. Our team will contact you before payment.');
  }

  // Amount to pay now. Partial payments only when admin allows them.
  const due = escrowDue(e);
  const remaining = due - e.paid;
  let pay = remaining;
  if (listings.int(amount, 1e12) && listings.int(amount, 1e12) < remaining) {
    if (!partialEnabled()) throw new HttpError(409, 'Part payments are not enabled. Pay the full amount.');
    if (payscrow.enabled()) throw new HttpError(409, 'Part payments are not available through PayScrow yet. Pay the full amount.');
    const min = Math.ceil((due * (Number(getSetting('partial_escrow_min_pct')) || 0)) / 100);
    pay = listings.int(amount, 1e12);
    if (pay < min) throw new HttpError(400, `The smallest part payment is ${listings.naira(min)}.`);
  }

  if (payscrow.enabled() && e.paid > 0) throw new HttpError(409, 'Part payments were made by bank transfer or card. Ask admin to settle this escrow.');
  if (payscrow.enabled()) {
    // Reuse the payment page if one was already created for this escrow.
    if (e.ps_link) {
      const open = db.prepare("SELECT reference FROM payments WHERE reference = ? AND status = 'pending'").get(e.ps_ref);
      if (open) return { reference: open.reference, url: e.ps_link };
    }
    const buyer = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    const seller = db.prepare('SELECT * FROM users WHERE id = ?').get(e.seller_id);
    const t = await payscrow.startTransaction({ escrow: e, property: listings.getProperty(e.property_id), buyer, seller, amount: e.amount - e.credit });
    db.prepare("UPDATE escrows SET ps_number = ?, ps_ref = ?, ps_link = ?, fee = 0, updated_at = datetime('now') WHERE id = ?").run(t.number, t.reference, t.link, e.id);
    db.prepare('INSERT INTO payments(reference, user_id, purpose, target_id, amount, provider) VALUES(?,?,?,?,?,?)').run(t.reference, user.id, 'escrow', e.id, Math.round(t.total), 'payscrow');
    escrowEvent(e.id, user.id, 'payment started', `PayScrow ${t.number}`);
    return { reference: t.reference, url: t.link };
  }
  return start(user, 'escrow', e.id, pay);
}

/** Admin has reviewed a flagged escrow and allows it to continue. */
function clearRisk(admin, id, note) {
  const e = mustEscrow(id);
  db.prepare('UPDATE escrows SET risk_cleared = 1, updated_at = datetime(\'now\') WHERE id = ?').run(e.id);
  escrowEvent(e.id, admin.id, 'review cleared', listings.str(note, 300) || 'Cleared by admin');
}

const setEscrow = (id, status) => db.prepare("UPDATE escrows SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);

/** Funds go to the seller and the property is marked sold. */
function completeRelease(e, actorId, note) {
  if (e.status === 'released') return;
  setEscrow(e.id, 'released');
  escrowEvent(e.id, actorId, 'released', note);
  const p = listings.getProperty(e.property_id);
  listings.markSold(p);
  push.notify({ userId: e.seller_id, title: 'Escrow released', body: `Funds for ${p.title} have been released to you.`, url: '/dashboard' });
  push.notify({ userId: e.buyer_id, title: 'Purchase complete', body: `Escrow for ${p.title} is complete. Congratulations!`, url: '/dashboard' });
  push.notifyAdmins({ title: e.ps_number ? 'Escrow released via PayScrow' : 'Escrow released - pay out seller', body: `${listings.naira(e.amount)} for ${p.title}`, url: '/admin' });
}

function completeRefund(e, actorId, note) {
  if (e.status === 'refunded') return;
  setEscrow(e.id, 'refunded');
  escrowEvent(e.id, actorId, 'refunded', listings.str(note, 500));
  push.notify({ userId: e.buyer_id, title: 'Escrow refunded', body: 'Your escrow payment is being refunded.', url: '/dashboard' });
  push.notify({ userId: e.seller_id, title: 'Escrow refunded', body: 'The escrow was refunded to the buyer.', url: '/dashboard' });
}

/** Buyer confirms (or admin settles a dispute). Funds held by PayScrow are released with the buyer's escrow code. */
async function releaseEscrow(user, id, code) {
  let e = mustEscrow(id);
  const admin = user.role === 'admin';
  if (e.ps_number) {
    if (e.buyer_id !== user.id) throw new HttpError(403, 'Only the buyer can release funds held by PayScrow, using the escrow code PayScrow gave them.');
    if (e.status !== 'funded') throw new HttpError(409, 'This escrow cannot be released right now.');
    const c = String(code || '').trim();
    if (!c) throw new HttpError(400, 'Enter the escrow code that PayScrow showed you after payment.');
    if (!e.ps_guid) { await payscrow.sync(e); e = mustEscrow(id); }
    if (!e.ps_guid) throw new HttpError(409, 'We are still waiting for PayScrow to confirm your payment details. Please try again in a few minutes.');
    await payscrow.applyCode(e.ps_guid, c);
    completeRelease(e, user.id, 'Buyer confirmed handover with the escrow code');
    return;
  }
  if (!admin && e.buyer_id !== user.id) throw new HttpError(404, 'Escrow not found.');
  // Partly funded escrows are settled by admin only.
  if (!(e.status === 'funded' || (admin && ['disputed', 'partially_funded'].includes(e.status)))) throw new HttpError(409, 'This escrow cannot be released right now.');
  completeRelease(e, user.id, admin && e.buyer_id !== user.id ? 'Released by admin' : 'Buyer confirmed handover');
}

/** Seller (or admin) tells PayScrow the handover is done; the buyer then approves or disputes, or the review period runs out. */
async function submitDelivery(user, id, notes) {
  const e = mustEscrow(id);
  if (e.seller_id !== user.id && user.role !== 'admin') throw new HttpError(404, 'Escrow not found.');
  if (!e.ps_number) throw new HttpError(409, 'This escrow is not held by PayScrow.');
  if (e.status !== 'funded') throw new HttpError(409, 'Delivery details can be submitted once the buyer has paid.');
  if (e.ps_fulfilled_at) throw new HttpError(409, 'Delivery details were already submitted.');
  const text = listings.str(notes, 4000);
  if (text.length < 10) throw new HttpError(400, 'Describe what was handed over (at least 10 characters).');
  await payscrow.submitDelivery(e.ps_number, text, [`${config.BASE_URL}/p/${e.property_id}`]);
  db.prepare("UPDATE escrows SET ps_fulfilled_at = datetime('now') WHERE id = ?").run(e.id);
  escrowEvent(e.id, user.id, 'delivery details submitted', text.slice(0, 200));
  push.notify({ userId: e.buyer_id, title: 'Handover reported', body: 'The seller says the handover is complete. Check your email from PayScrow to approve or raise a dispute.', url: '/dashboard?tab=escrow' });
}

async function disputeEscrow(user, id, note) {
  const e = mustEscrow(id);
  if (![e.buyer_id, e.seller_id].includes(user.id)) throw new HttpError(404, 'Escrow not found.');
  if (e.status !== 'funded') throw new HttpError(409, 'Only a funded escrow can be disputed.');
  if (e.ps_number) {
    const complaint = listings.str(note, 1000);
    if (complaint.length < 10) throw new HttpError(400, 'Describe the problem in at least 10 characters.');
    await payscrow.raiseDispute(e.ps_number, user.id === e.buyer_id ? 'customer' : 'merchant', complaint);
  }
  setEscrow(e.id, 'disputed');
  escrowEvent(e.id, user.id, 'disputed', listings.str(note, 500));
  const other = user.id === e.buyer_id ? e.seller_id : e.buyer_id;
  push.notify({ userId: other, title: 'Escrow disputed', body: 'The other party raised a dispute. Our team will contact you.', url: '/dashboard' });
  push.notifyAdmins({ title: 'Escrow dispute', body: `Escrow #${e.id} needs review`, url: '/admin' });
}

function refundEscrow(admin, id, note) {
  const e = mustEscrow(id);
  if (e.ps_number) throw new HttpError(409, 'Funds are held by PayScrow; refunds follow its dispute process.');
  if (!['funded', 'partially_funded', 'disputed'].includes(e.status)) throw new HttpError(409, 'This escrow cannot be refunded.');
  setEscrow(e.id, 'refunded');
  escrowEvent(e.id, admin.id, 'refunded', listings.str(note, 500));
  push.notify({ userId: e.buyer_id, title: 'Escrow refunded', body: 'Your escrow payment is being refunded.', url: '/dashboard' });
  push.notify({ userId: e.seller_id, title: 'Escrow refunded', body: 'The escrow was refunded to the buyer.', url: '/dashboard' });
}

function cancelEscrow(user, id) {
  const e = mustEscrow(id);
  if (e.buyer_id !== user.id && user.role !== 'admin') throw new HttpError(404, 'Escrow not found.');
  if (e.status !== 'awaiting_payment') throw new HttpError(409, 'Only unpaid escrows can be cancelled.');
  setEscrow(e.id, 'cancelled');
  escrowEvent(e.id, user.id, 'cancelled');
}

module.exports = {
  DEMO, handlers, bankDetails, fulfil, start, verify, demoConfirm, demoInfo, webhook,
  quote, subscribe, subscriptionsFor, payInstallment,
  createEscrow, escrowsFor, payEscrow, clearRisk, assessRisk, releaseEscrow, submitDelivery, completeRelease, completeRefund, disputeEscrow, refundEscrow, cancelEscrow,
};
