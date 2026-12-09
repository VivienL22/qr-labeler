// Barcode Labeler billing worker (Cloudflare Workers, free plan).
//
// Stripe calls POST /webhook whenever a subscription changes. This worker checks that the
// request really came from Stripe, then records the company's subscription in Firestore at
// billing/{companyId}. The app and firestore.rules read that document; only this worker writes it.
//
// Payments themselves happen on Stripe Payment Links. The app opens a link with
// ?client_reference_id=<companyId>, which Stripe hands back to us in checkout.session.completed.
//
// Secrets (set with `npx wrangler secret put NAME`; never stored in this repo):
//   STRIPE_WEBHOOK_SECRET    whsec_... from the Stripe webhook endpoint
//   GOOGLE_SERVICE_ACCOUNT   the Firebase service account key (JSON) used to write Firestore
// Vars (wrangler.toml): FIREBASE_PROJECT_ID
// Test-only: FIRESTORE_EMULATOR_HOST makes it talk to the local Firestore emulator.

const ACTIVE = ['active', 'trialing', 'past_due'];
const TOLERANCE_SECONDS = 300;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/webhook') return new Response('Barcode Labeler billing', { status: 404 });
    if (request.method !== 'POST') return new Response('POST only', { status: 405 });
    const body = await request.text();
    let event;
    try {
      event = await verifyStripeEvent(body, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET);
    } catch (e) {
      return new Response('Bad signature', { status: 400 });
    }
    try {
      const result = await handleEvent(event, firestore(env));
      return Response.json({ received: true, result });
    } catch (e) {
      // Stripe retries failed deliveries for up to 3 days.
      console.error('webhook failed', event.type, e && e.message);
      return new Response('Failed; Stripe will retry.', { status: 500 });
    }
  }
};

// ---------- Stripe signature (https://docs.stripe.com/webhooks#verify-manually) ----------
export async function verifyStripeEvent(body, header, secret, now = Math.floor(Date.now() / 1000)) {
  if (!header || !secret) throw new Error('missing signature');
  let t = null;
  const sigs = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = Number(v);
    if (k === 'v1') sigs.push(v);
  }
  if (!Number.isFinite(t) || !sigs.length) throw new Error('malformed signature');
  if (Math.abs(now - t) > TOLERANCE_SECONDS) throw new Error('signature too old');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(t + '.' + body)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  if (!sigs.some((s) => safeEqual(s, expected))) throw new Error('signature mismatch');
  return JSON.parse(body);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- What each Stripe event means for a company ----------
export async function handleEvent(event, fs) {
  const obj = event.data && event.data.object;
  switch (event.type) {
    case 'checkout.session.completed':
      return checkoutCompleted(obj, event.created, fs);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
    case 'customer.subscription.paused':
    case 'customer.subscription.resumed':
      return subscriptionChanged(obj, event.created, fs);
    default:
      return 'ignored';
  }
}

const idOf = (v) => (typeof v === 'string' ? v : v && v.id) || null;
const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

async function checkoutCompleted(session, created, fs) {
  if (!session || session.mode !== 'subscription') return 'not a subscription';
  const cid = session.client_reference_id;
  const customerId = idOf(session.customer), subscriptionId = idOf(session.subscription);
  if (!validId(cid) || !customerId || !subscriptionId) return 'missing company';
  if (!(await fs.get(`companies/${cid}`))) return 'unknown company';
  await fs.set(`stripeCustomers/${customerId}`, { companyId: cid });
  const cur = (await fs.get(`billing/${cid}`)) || {};
  // Subscription events carry the full details; don't overwrite them if they arrived first.
  if (cur.subscriptionId === subscriptionId && cur.status) {
    await fs.set(`billing/${cid}`, { customerId }, true);
    return 'already recorded';
  }
  if (cur.subscriptionId && cur.subscriptionId !== subscriptionId && ACTIVE.includes(cur.status)) {
    console.warn('company already has an active subscription', cid);
  }
  const status = session.payment_status === 'paid' ? 'active'
    : session.payment_status === 'no_payment_required' ? 'trialing' : 'incomplete';
  await fs.set(`billing/${cid}`, {
    status, subscriptionId, customerId, plan: null, currentPeriodEnd: null, trialEnd: null,
    // eventCreated 0: any subscription event, even one Stripe retries later, may add the details.
    cancelAtPeriodEnd: false, eventCreated: 0, updatedAt: new Date()
  }, true);
  return 'recorded checkout';
}

async function subscriptionChanged(sub, created, fs) {
  const customerId = idOf(sub && sub.customer);
  if (!customerId) return 'no customer';
  const map = await fs.get(`stripeCustomers/${customerId}`);
  // The checkout event links the customer to a company. If this event beat it here,
  // fail so Stripe retries it shortly.
  if (!map || !validId(map.companyId)) throw new Error('customer not linked to a company yet');
  const cid = map.companyId;
  const cur = (await fs.get(`billing/${cid}`)) || {};
  if (cur.subscriptionId === sub.id && (cur.eventCreated || 0) > created) return 'stale';
  if (cur.subscriptionId && cur.subscriptionId !== sub.id && ACTIVE.includes(cur.status) && !ACTIVE.includes(sub.status)) {
    return 'older subscription ignored';
  }
  const item = sub.items && sub.items.data && sub.items.data[0];
  const periodEnd = (item && item.current_period_end) || sub.current_period_end || null;
  const interval = item && item.price && item.price.recurring ? item.price.recurring.interval : null;
  await fs.set(`billing/${cid}`, {
    status: sub.status,
    plan: interval === 'year' ? 'yearly' : interval === 'month' ? 'monthly' : null,
    subscriptionId: sub.id,
    customerId,
    currentPeriodEnd: periodEnd ? new Date(periodEnd * 1000) : null,
    trialEnd: sub.trial_end ? new Date(sub.trial_end * 1000) : null,
    cancelAtPeriodEnd: !!sub.cancel_at_period_end || !!sub.cancel_at,
    eventCreated: created,
    updatedAt: new Date()
  }, true);
  return 'recorded ' + sub.status;
}

// ---------- Minimal Firestore REST client ----------
export function firestore(env) {
  const project = env.FIREBASE_PROJECT_ID;
  const emulator = env.FIRESTORE_EMULATOR_HOST;
  const base = (emulator ? `http://${emulator}` : 'https://firestore.googleapis.com')
    + `/v1/projects/${project}/databases/(default)/documents/`;
  const headers = async () => ({
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + (emulator ? 'owner' : await googleToken(env.GOOGLE_SERVICE_ACCOUNT))
  });
  return {
    async get(path) {
      const r = await fetch(base + path, { headers: await headers() });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('Firestore get ' + r.status + ' ' + (await r.text()).slice(0, 200));
      return fromFields((await r.json()).fields || {});
    },
    async set(path, data, merge = false) {
      const qs = merge ? '?' + Object.keys(data).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&') : '';
      const r = await fetch(base + path + qs, { method: 'PATCH', headers: await headers(), body: JSON.stringify({ fields: toFields(data) }) });
      if (!r.ok) throw new Error('Firestore set ' + r.status + ' ' + (await r.text()).slice(0, 200));
    }
  };
}
function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v) };
}
function toFields(o) { return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, toValue(v)])); }
function fromValue(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return new Date(v.timestampValue);
  return null;
}
function fromFields(f) { return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, fromValue(v)])); }

// ---------- Google access token from a service account key ----------
let cachedToken = null;
export async function googleToken(serviceAccountJson, now = Date.now()) {
  if (cachedToken && cachedToken.expires > now + 60000) return cachedToken.token;
  if (!serviceAccountJson) throw new Error('GOOGLE_SERVICE_ACCOUNT is not set');
  const sa = JSON.parse(serviceAccountJson);
  const jwt = await signJwt(sa, Math.floor(now / 1000));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + jwt
  });
  if (!r.ok) throw new Error('Google token ' + r.status);
  const j = await r.json();
  cachedToken = { token: j.access_token, expires: now + (j.expires_in || 3600) * 1000 };
  return cachedToken.token;
}
export async function signJwt(sa, iat) {
  const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ alg: 'RS256', typ: 'JWT', kid: sa.private_key_id }) + '.' + enc({
    iss: sa.client_email, sub: sa.client_email, aud: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/datastore', iat, exp: iat + 3600
  });
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  return unsigned + '.' + b64url(sig);
}
