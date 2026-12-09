// Barcode Labeler billing: one Stripe subscription per company.
//
//   getPlans        (callable)  prices to show on the Subscribe buttons
//   createCheckout  (callable)  admin only: a Stripe Checkout page for the monthly or yearly plan
//   createPortal    (callable)  admin only: Stripe's page to change card, see invoices or cancel
//   stripeWebhook   (https)     Stripe tells us about subscription changes; we record them in billing/{cid}
//
// billing/{cid} is read by the app and by firestore.rules (which lock labels when a company
// has neither a trial nor an active subscription). Only this code writes it.
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { logger } from 'firebase-functions';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import Stripe from 'stripe';

initializeApp();
const db = getFirestore();

const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');

// Starting prices, created in Stripe the first time they're needed. To change a price later,
// add a new price to the "Barcode Labeler" product in Stripe and move the lookup key to it.
const PLANS = {
  monthly: { lookupKey: 'barcode_labeler_monthly', amount: 1200, interval: 'month' },
  yearly: { lookupKey: 'barcode_labeler_yearly', amount: 12000, interval: 'year' }
};
const CURRENCY = 'usd';
const TRIAL_DAYS = 14;
const ACTIVE = ['active', 'trialing', 'past_due'];

// Where Stripe may send people back to after checkout or the billing page.
const RETURN_PREFIXES = [
  'https://vivienl22.github.io/qr-labeler/',
  'http://localhost:8766/',
  'http://127.0.0.1:8766/'
];

let stripeClient = null;
function stripe() {
  if (!stripeClient) stripeClient = new Stripe(STRIPE_SECRET_KEY.value());
  return stripeClient;
}

function returnUrl(raw) {
  const url = typeof raw === 'string' ? raw : '';
  if (!RETURN_PREFIXES.some((p) => url.startsWith(p))) {
    throw new HttpsError('invalid-argument', 'Unrecognized return address.');
  }
  return url.split('?')[0].split('#')[0];
}

// The caller must be signed in and an admin of their company. Returns the company's details.
async function requireAdmin(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const uid = request.auth.uid;
  const user = await db.doc(`users/${uid}`).get();
  const cid = user.exists ? user.get('companyId') : null;
  if (!cid) throw new HttpsError('failed-precondition', 'Join or start a company first.');
  const [member, company, billing] = await Promise.all([
    db.doc(`companies/${cid}/members/${uid}`).get(),
    db.doc(`companies/${cid}`).get(),
    db.doc(`billing/${cid}`).get()
  ]);
  if (!member.exists || !company.exists) throw new HttpsError('permission-denied', 'You’re not in that company.');
  if (member.get('role') !== 'admin') throw new HttpsError('permission-denied', 'Only an admin can manage billing.');
  return { cid, uid, company: company.data(), billing: billing.exists ? billing.data() : {}, email: request.auth.token.email || '' };
}

let pricesCache = null;
async function prices() {
  if (pricesCache) return pricesCache;
  const s = stripe();
  const keys = Object.values(PLANS).map((p) => p.lookupKey);
  const found = await s.prices.list({ lookup_keys: keys, active: true, limit: 10 });
  const byKey = Object.fromEntries(found.data.map((p) => [p.lookup_key, p]));
  if (keys.some((k) => !byKey[k])) {
    const products = await s.products.list({ active: true, limit: 100 });
    let product = products.data.find((p) => p.metadata && p.metadata.app === 'barcode-labeler');
    if (!product) {
      product = await s.products.create({ name: 'Barcode Labeler', metadata: { app: 'barcode-labeler' } });
    }
    for (const plan of Object.values(PLANS)) {
      if (byKey[plan.lookupKey]) continue;
      byKey[plan.lookupKey] = await s.prices.create({
        product: product.id, currency: CURRENCY, unit_amount: plan.amount,
        recurring: { interval: plan.interval }, lookup_key: plan.lookupKey, transfer_lookup_key: true
      });
    }
  }
  pricesCache = Object.fromEntries(Object.entries(PLANS).map(([name, plan]) => [name, byKey[plan.lookupKey]]));
  return pricesCache;
}

const callOpts = { secrets: [STRIPE_SECRET_KEY], cors: true };

export const getPlans = onCall(callOpts, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const p = await prices();
  return Object.fromEntries(Object.entries(p).map(([name, price]) => [name, {
    amount: price.unit_amount, currency: price.currency, interval: price.recurring && price.recurring.interval
  }]));
});

export const createCheckout = onCall(callOpts, async (request) => {
  const { cid, uid, company, billing, email } = await requireAdmin(request);
  const plan = request.data && request.data.plan;
  if (!PLANS[plan]) throw new HttpsError('invalid-argument', 'Choose monthly or yearly.');
  const back = returnUrl(request.data.returnUrl);
  if (ACTIVE.includes(billing.status)) {
    throw new HttpsError('already-exists', 'This company already has a subscription. Use Manage billing to change it.');
  }
  const s = stripe();
  let customerId = billing.customerId;
  if (!customerId) {
    const customer = await s.customers.create({
      email: email || undefined, name: company.name, metadata: { companyId: cid, createdBy: uid }
    });
    customerId = customer.id;
    await db.doc(`billing/${cid}`).set({ customerId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  }
  const price = (await prices())[plan];

  // Keep whatever is left of the app's free trial (Stripe needs at least 2 days).
  const subscription_data = { metadata: { companyId: cid } };
  const created = company.createdAt && company.createdAt.toMillis ? company.createdAt.toMillis() : 0;
  const trialEnd = Math.floor((created + TRIAL_DAYS * 86400000) / 1000);
  if (!billing.subscriptionId && trialEnd > Math.floor(Date.now() / 1000) + 2 * 86400 + 600) {
    subscription_data.trial_end = trialEnd;
  }

  const session = await s.checkout.sessions.create({
    mode: 'subscription',
    customer: customerId,
    client_reference_id: cid,
    line_items: [{ price: price.id, quantity: 1 }],
    subscription_data,
    allow_promotion_codes: true,
    success_url: back + '?billing=success',
    cancel_url: back + '?billing=cancel'
  });
  return { url: session.url };
});

let portalConfigId = null;
async function portalConfiguration() {
  if (portalConfigId) return portalConfigId;
  const s = stripe();
  const list = await s.billingPortal.configurations.list({ active: true, limit: 100 });
  const mine = list.data.find((c) => c.metadata && c.metadata.app === 'barcode-labeler');
  const config = mine || await s.billingPortal.configurations.create({
    business_profile: { headline: 'Barcode Labeler billing' },
    features: {
      payment_method_update: { enabled: true },
      invoice_history: { enabled: true },
      customer_update: { enabled: true, allowed_updates: ['email', 'name', 'address', 'tax_id'] },
      subscription_cancel: { enabled: true, mode: 'at_period_end' }
    },
    metadata: { app: 'barcode-labeler' }
  });
  portalConfigId = config.id;
  return portalConfigId;
}

export const createPortal = onCall(callOpts, async (request) => {
  const { billing } = await requireAdmin(request);
  const back = returnUrl(request.data && request.data.returnUrl);
  if (!billing.customerId) throw new HttpsError('failed-precondition', 'This company hasn’t subscribed yet.');
  const session = await stripe().billingPortal.sessions.create({
    customer: billing.customerId, return_url: back, configuration: await portalConfiguration()
  });
  return { url: session.url };
});

// Writes a subscription's current state to billing/{cid}. Events can arrive out of order,
// so an older event never overwrites a newer one.
async function recordSubscription(sub, eventCreated) {
  const cid = sub.metadata && sub.metadata.companyId;
  if (!cid) { logger.warn('Subscription without companyId', { id: sub.id }); return; }
  const ref = db.doc(`billing/${cid}`);
  await db.runTransaction(async (tx) => {
    const cur = (await tx.get(ref)).data() || {};
    if (cur.subscriptionId === sub.id && (cur.eventCreated || 0) > eventCreated) return;
    // A different, still-active subscription wins over an old one that ended.
    if (cur.subscriptionId && cur.subscriptionId !== sub.id && ACTIVE.includes(cur.status) && !ACTIVE.includes(sub.status)) return;
    const item = sub.items && sub.items.data && sub.items.data[0];
    const periodEnd = (item && item.current_period_end) || sub.current_period_end || null;
    const interval = item && item.price && item.price.recurring ? item.price.recurring.interval : null;
    tx.set(ref, {
      status: sub.status,
      plan: interval === 'year' ? 'yearly' : interval === 'month' ? 'monthly' : null,
      subscriptionId: sub.id,
      customerId: typeof sub.customer === 'string' ? sub.customer : sub.customer && sub.customer.id,
      currentPeriodEnd: periodEnd ? Timestamp.fromMillis(periodEnd * 1000) : null,
      trialEnd: sub.trial_end ? Timestamp.fromMillis(sub.trial_end * 1000) : null,
      cancelAtPeriodEnd: !!sub.cancel_at_period_end || !!sub.cancel_at,
      eventCreated,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });
}

export const stripeWebhook = onRequest({ secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET] }, async (req, res) => {
  if (req.method !== 'POST') { res.status(405).send('POST only'); return; }
  let event;
  try {
    event = stripe().webhooks.constructEvent(req.rawBody, req.get('stripe-signature'), STRIPE_WEBHOOK_SECRET.value());
  } catch (e) {
    logger.warn('Rejected webhook with a bad signature');
    res.status(400).send('Bad signature');
    return;
  }
  try {
    const obj = event.data.object;
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
      case 'customer.subscription.paused':
      case 'customer.subscription.resumed':
        await recordSubscription(obj, event.created);
        break;
      case 'checkout.session.completed':
        if (obj.mode === 'subscription' && obj.subscription) {
          const sub = await stripe().subscriptions.retrieve(typeof obj.subscription === 'string' ? obj.subscription : obj.subscription.id);
          await recordSubscription(sub, event.created);
        }
        break;
      default:
        break;
    }
    res.json({ received: true });
  } catch (e) {
    logger.error('Webhook handling failed', { type: event.type, message: e.message });
    res.status(500).send('Failed; Stripe will retry.');
  }
});
