// Tests for the Cloudflare billing worker, against the Firestore emulator.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, createVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import worker, { verifyStripeEvent, signJwt } from '../billing-worker/src/index.js';

const SECRET = 'whsec_test_only';
const ENV = { STRIPE_WEBHOOK_SECRET: SECRET, FIREBASE_PROJECT_ID: 'demo-barcode-labeler', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' };

let env;
before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-barcode-labeler',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: 8080 }
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled((c) => setDoc(doc(c.firestore(), 'companies', 'acme'), { name: 'Acme', createdBy: 'u', createdAt: new Date() }));
});

async function read(path) {
  let out = null;
  await env.withSecurityRulesDisabled(async (c) => { const s = await getDoc(doc(c.firestore(), path)); out = s.exists() ? s.data() : null; });
  return out;
}
function sign(payload, secret = SECRET, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex')}`;
}
let n = 0;
async function send(type, object, created, { secret = SECRET, t } = {}) {
  const payload = JSON.stringify({ id: 'evt_' + (++n), object: 'event', type, created, data: { object } });
  const req = new Request('https://billing.example/webhook', { method: 'POST', headers: { 'Stripe-Signature': sign(payload, secret, t) }, body: payload });
  return worker.fetch(req, ENV);
}
const session = (extra = {}) => ({ object: 'checkout.session', mode: 'subscription', client_reference_id: 'acme', customer: 'cus_1', subscription: 'sub_1', payment_status: 'paid', ...extra });
const sub = (status, extra = {}) => ({
  id: 'sub_1', object: 'subscription', status, customer: 'cus_1', cancel_at_period_end: false, cancel_at: null, trial_end: null,
  items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, price: { recurring: { interval: 'month' } } }] }, ...extra
});

test('rejects unsigned, wrongly signed and replayed requests', async () => {
  assert.equal((await send('checkout.session.completed', session(), 1, { secret: 'whsec_wrong' })).status, 400);
  assert.equal((await send('checkout.session.completed', session(), 1, { t: Math.floor(Date.now() / 1000) - 3600 })).status, 400);
  const r = await worker.fetch(new Request('https://billing.example/webhook', { method: 'POST', body: '{}' }), ENV);
  assert.equal(r.status, 400);
  assert.equal((await worker.fetch(new Request('https://billing.example/webhook'), ENV)).status, 405);
  assert.equal((await worker.fetch(new Request('https://billing.example/other'), ENV)).status, 404);
  assert.equal(await read('billing/acme'), null);
});

test('signature check matches Stripe\u2019s scheme, including multiple v1 signatures', async () => {
  const body = '{"id":"evt","type":"x","data":{"object":{}}}';
  const t = Math.floor(Date.now() / 1000);
  const good = createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
  await verifyStripeEvent(body, `t=${t},v1=${'0'.repeat(64)},v1=${good}`, SECRET);
  await assert.rejects(verifyStripeEvent(body + ' ', `t=${t},v1=${good}`, SECRET));
});

test('checkout then subscription events unlock, update and cancel the company', async () => {
  assert.equal((await send('checkout.session.completed', session(), 1000)).status, 200);
  let b = await read('billing/acme');
  assert.equal(b.status, 'active');
  assert.equal(b.customerId, 'cus_1');
  assert.equal((await read('stripeCustomers/cus_1')).companyId, 'acme');

  await send('customer.subscription.created', sub('active'), 1001);
  b = await read('billing/acme');
  assert.equal(b.plan, 'monthly');
  assert.ok(b.currentPeriodEnd.toMillis() > Date.now());

  await send('customer.subscription.updated', sub('incomplete'), 900); // late, older event
  assert.equal((await read('billing/acme')).status, 'active');

  await send('customer.subscription.updated', sub('past_due'), 1100);
  assert.equal((await read('billing/acme')).status, 'past_due');
  await send('customer.subscription.updated', sub('active', { cancel_at_period_end: true }), 1200);
  b = await read('billing/acme');
  assert.equal(b.status, 'active');
  assert.equal(b.cancelAtPeriodEnd, true);
  await send('customer.subscription.deleted', sub('canceled'), 1300);
  assert.equal((await read('billing/acme')).status, 'canceled');
});

test('a subscription event before the checkout event is retried, not lost', async () => {
  const r = await send('customer.subscription.created', sub('active'), 1000);
  assert.equal(r.status, 500); // Stripe will retry
  await send('checkout.session.completed', session(), 1001);
  assert.equal((await send('customer.subscription.created', sub('active'), 1000)).status, 200);
  const b = await read('billing/acme');
  assert.equal(b.status, 'active');
  assert.equal(b.plan, 'monthly');
});

test('checkout for a company that doesn\u2019t exist, or with a bad id, changes nothing', async () => {
  await send('checkout.session.completed', session({ client_reference_id: 'nope' }), 1);
  await send('checkout.session.completed', session({ client_reference_id: '../companies/acme' }), 1);
  await send('checkout.session.completed', session({ client_reference_id: null }), 1);
  assert.equal(await read('billing/nope'), null);
  assert.equal(await read('billing/acme'), null);
  assert.equal(await read('stripeCustomers/cus_1'), null);
});

test('an old subscription ending does not cancel a newer active one', async () => {
  await send('checkout.session.completed', session({ subscription: 'sub_new' }), 2000);
  await send('customer.subscription.created', sub('active', { id: 'sub_new' }), 2001);
  await send('customer.subscription.deleted', sub('canceled', { id: 'sub_old' }), 2100);
  const b = await read('billing/acme');
  assert.equal(b.status, 'active');
  assert.equal(b.subscriptionId, 'sub_new');
});

test('the Google sign-in token is a correctly signed RS256 JWT', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sa = { client_email: 'bot@p.iam.gserviceaccount.com', private_key_id: 'k1', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const jwt = await signJwt(sa, 1000);
  const [h, p, s] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(claims.iss, sa.client_email);
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/datastore');
  assert.equal(claims.exp, 4600);
  assert.ok(createVerify('RSA-SHA256').update(h + '.' + p).verify(publicKey, Buffer.from(s, 'base64url')));
});
