// Tests for the billing Cloud Functions, run in the Functions emulator with fake Stripe events.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';

const require = createRequire(import.meta.url);
const StripeMod = require('../functions/node_modules/stripe');
const Stripe = StripeMod.default || StripeMod;
const stripe = new Stripe('sk_test_emulator_only_not_a_real_key');
const WHSEC = 'whsec_emulator_only';
const BASE = 'http://127.0.0.1:5001/demo-barcode-labeler/us-central1/';

let env;
before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-barcode-labeler',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: 8080 }
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

const admin = (fn) => env.withSecurityRulesDisabled((c) => fn(c.firestore()));
async function billing() {
  let out = null;
  await admin(async (db) => { const s = await getDoc(doc(db, 'billing', 'acme')); out = s.exists() ? s.data() : null; });
  return out;
}

function sub(status, extra = {}) {
  return {
    id: 'sub_1', object: 'subscription', status, customer: 'cus_1', metadata: { companyId: 'acme' },
    cancel_at_period_end: false, cancel_at: null, trial_end: null,
    items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, price: { recurring: { interval: 'month' } } }] },
    ...extra
  };
}
async function send(type, object, created, secret = WHSEC) {
  const payload = JSON.stringify({ id: 'evt_' + Math.random().toString(36).slice(2), object: 'event', type, created, data: { object } });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
  return fetch(BASE + 'stripeWebhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header }, body: payload });
}

test('webhook: rejects requests not signed by Stripe', async () => {
  const r = await send('customer.subscription.created', sub('active'), 100, 'whsec_wrong');
  assert.equal(r.status, 400);
  assert.equal(await billing(), null);
  const r2 = await fetch(BASE + 'stripeWebhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r2.status, 400);
});

test('webhook: records a new subscription, ignores stale events, records cancellation', async () => {
  let r = await send('customer.subscription.created', sub('active'), 1000);
  assert.equal(r.status, 200);
  let b = await billing();
  assert.equal(b.status, 'active');
  assert.equal(b.plan, 'monthly');
  assert.equal(b.subscriptionId, 'sub_1');
  assert.equal(b.customerId, 'cus_1');
  assert.ok(b.currentPeriodEnd.toMillis() > Date.now());

  r = await send('customer.subscription.updated', sub('incomplete'), 900); // older event arriving late
  assert.equal(r.status, 200);
  assert.equal((await billing()).status, 'active');

  r = await send('customer.subscription.updated', sub('active', { cancel_at_period_end: true }), 1100);
  b = await billing();
  assert.equal(b.status, 'active');
  assert.equal(b.cancelAtPeriodEnd, true);

  r = await send('customer.subscription.deleted', sub('canceled'), 1200);
  assert.equal((await billing()).status, 'canceled');
});

test('webhook: an old subscription ending does not cancel a newer active one', async () => {
  await send('customer.subscription.created', sub('active', { id: 'sub_new' }), 2000);
  await send('customer.subscription.deleted', sub('canceled', { id: 'sub_old' }), 2100);
  const b = await billing();
  assert.equal(b.status, 'active');
  assert.equal(b.subscriptionId, 'sub_new');
});

test('webhook: other event types are acknowledged and ignored', async () => {
  const r = await send('invoice.paid', { id: 'in_1', object: 'invoice' }, 3000);
  assert.equal(r.status, 200);
  assert.equal(await billing(), null);
});

async function signUp(email) {
  const r = await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'password123', returnSecureToken: true })
  });
  const j = await r.json();
  return { uid: j.localId, token: j.idToken };
}
async function call(name, data, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + name, { method: 'POST', headers, body: JSON.stringify({ data }) });
  return r.json();
}

test('checkout: only signed-in admins of the company, with a known plan and return address', async () => {
  const a = await signUp('admin' + Date.now() + '@example.com');
  const m = await signUp('member' + Date.now() + '@example.com');
  await admin(async (db) => {
    await setDoc(doc(db, 'companies', 'acme'), { name: 'Acme', createdBy: a.uid, createdAt: new Date() });
    await setDoc(doc(db, 'companies', 'acme', 'members', a.uid), { role: 'admin' });
    await setDoc(doc(db, 'companies', 'acme', 'members', m.uid), { role: 'member' });
    await setDoc(doc(db, 'users', a.uid), { companyId: 'acme' });
    await setDoc(doc(db, 'users', m.uid), { companyId: 'acme' });
  });
  const back = 'https://vivienl22.github.io/qr-labeler/';
  assert.equal((await call('createCheckout', { plan: 'monthly', returnUrl: back })).error.status, 'UNAUTHENTICATED');
  assert.equal((await call('createCheckout', { plan: 'monthly', returnUrl: back }, m.token)).error.status, 'PERMISSION_DENIED');
  assert.equal((await call('createPortal', { returnUrl: back }, m.token)).error.status, 'PERMISSION_DENIED');
  assert.equal((await call('createCheckout', { plan: 'lifetime', returnUrl: back }, a.token)).error.status, 'INVALID_ARGUMENT');
  assert.equal((await call('createCheckout', { plan: 'monthly', returnUrl: 'https://evil.example/' }, a.token)).error.status, 'INVALID_ARGUMENT');
  await admin((db) => setDoc(doc(db, 'billing', 'acme'), { status: 'active', customerId: 'cus_1' }));
  assert.equal((await call('createCheckout', { plan: 'monthly', returnUrl: back }, a.token)).error.status, 'ALREADY_EXISTS');
  assert.equal((await call('getPlans', {})).error.status, 'UNAUTHENTICATED');
});
