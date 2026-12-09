// Barcode Labeler: scan barcodes and share labels with your company.
// Sign-in and storage use Firebase. Security is enforced by firestore.rules on the server.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import {
  getAuth, connectAuthEmulator, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, updateProfile, sendPasswordResetEmail, signOut,
  deleteUser, reauthenticateWithCredential, EmailAuthProvider
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import {
  getFirestore, connectFirestoreEmulator, doc, collection, getDoc, getDocs, setDoc, updateDoc,
  deleteDoc, writeBatch, onSnapshot, query, where, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';
import { billingConfig } from './billing-config.js';

window.__appStarted = true;

// ---------- Helpers ----------
const $ = (id) => document.getElementById(id);
const LOCAL_KEY = 'qrlabeler.v1';              // labels saved by the earlier, sign-in-free version
const LOCAL_DONE_KEY = 'barcodelabeler.localImportDone';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0 or 1

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
}
function setMsg(id, msg, kind) {
  const el = $(id);
  el.textContent = msg || '';
  el.classList.toggle('error', kind === 'error');
  el.classList.toggle('ok', kind === 'ok');
}
function setStatus(msg, isError) {
  const s = $('scan-status');
  s.textContent = msg || '';
  s.classList.toggle('error', !!isError);
}
function setSync(msg, isError) {
  $('sync').textContent = msg || '';
  $('sync').classList.toggle('error', !!isError);
}
function fmtDate(ms) { try { return ms ? new Date(ms).toLocaleString() : ''; } catch (e) { return ''; } }
function safeHttpsUrl(text) {
  try { const u = new URL(text.trim()); return u.protocol === 'https:' ? u.href : null; } catch (e) { return null; }
}
function codeKind(format) {
  if (format === 'QR code') return 'QR code';
  return format ? 'Barcode · ' + format : 'Barcode';
}
function busyButton(btn, busyText) {
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = busyText;
  return () => { btn.disabled = false; btn.textContent = old; };
}
function newInviteCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}
function normalizeCode(raw) { return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function tsMillis(v) { return v && typeof v.toMillis === 'function' ? v.toMillis() : (typeof v === 'number' ? v : 0); }

function authError(e) {
  switch (e && e.code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-login-credentials': return 'That email and password don’t match an account. Check them and try again.';
    case 'auth/email-already-in-use': return 'An account with that email already exists. Sign in instead.';
    case 'auth/invalid-email': return 'That email address doesn’t look right.';
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements': return 'Choose a longer password (at least 8 characters).';
    case 'auth/too-many-requests': return 'Too many attempts. Wait a few minutes and try again.';
    case 'auth/network-request-failed': return 'Can’t reach the server. Check your connection and try again.';
    case 'auth/missing-email': return 'Enter your email address.';
    case 'auth/operation-not-allowed': return 'Email sign-in isn’t turned on for this site yet.';
    default: return 'Something went wrong (' + ((e && e.code) || 'unknown') + '). Try again.';
  }
}
function dbError(e) {
  switch (e && e.code) {
    case 'permission-denied': return 'You don’t have permission to do that.';
    case 'unavailable': return 'Can’t reach the server. Check your connection and try again.';
    case 'resource-exhausted': return 'The server is busy. Try again in a minute.';
    default: return 'Something went wrong (' + ((e && e.code) || 'unknown') + '). Try again.';
  }
}

// ---------- Firebase ----------
const params = new URLSearchParams(location.search);
const useEmulator = ['localhost', '127.0.0.1'].includes(location.hostname) && params.has('emulator');
const configured = useEmulator || (firebaseConfig && typeof firebaseConfig.apiKey === 'string' && !/^PASTE/.test(firebaseConfig.apiKey));

let auth = null, db = null;
if (configured) {
  const app = initializeApp(useEmulator
    ? { apiKey: 'demo-key', authDomain: 'demo-barcode-labeler.firebaseapp.com', projectId: 'demo-barcode-labeler', appId: 'demo-app' }
    : firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
  if (useEmulator) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }
}

// ---------- Screens ----------
const SCREENS = ['screen-loading', 'screen-setup', 'screen-auth', 'screen-company', 'screen-app'];
function showScreen(id) {
  SCREENS.forEach((s) => { $(s).hidden = s !== id; });
  $('delete-account').hidden = true;
  if (id !== 'screen-app') stopCamera();
  window.scrollTo(0, 0);
}

// ---------- Session state ----------
const S = {
  user: null,            // Firebase user
  name: '',              // display name
  companyId: null,
  companyName: '',
  role: null,            // 'admin' | 'member'
  members: [],           // [{ id, email, name, role }]
  labels: new Map(),     // content -> label record
  unsubs: [],
  leaving: false,
  companyCreated: 0,     // ms; the free trial runs 14 days from here
  companyLoaded: false,
  billing: null,         // billing/{cid}, written by the server from Stripe
  billingLoaded: false,
  serverLocked: false,   // the server refused labels (trial over, no subscription)
  labelsUnsub: null
};
const TRIAL_DAYS = 14;
const ACTIVE_STATUSES = ['active', 'trialing', 'past_due'];
function myName() { return (S.name || (S.user && S.user.displayName) || (S.user && S.user.email ? S.user.email.split('@')[0] : '') || 'Someone').slice(0, 80); }
function myEmail() { return S.user ? S.user.email : ''; }
function isAdmin() { return S.role === 'admin'; }

function stopListeners() {
  S.unsubs.forEach((u) => { try { u(); } catch (e) { /* already stopped */ } });
  S.unsubs = [];
  stopLabels();
}
function resetCompanyState() {
  stopListeners();
  S.companyId = null; S.companyName = ''; S.role = null; S.members = []; S.labels = new Map();
  S.companyCreated = 0; S.companyLoaded = false; S.billing = null; S.billingLoaded = false; S.serverLocked = false;
  $('billing-banner').hidden = true;
  // Don't leave the previous person's data in the page (shared devices).
  ['show-name', 'show-loc', 'show-content', 'show-meta', 'edit-content', 'list', 'members', 'invite-code'].forEach((id) => { $(id).textContent = ''; });
  $('show-table').querySelector('tbody').textContent = '';
  $('rows').textContent = '';
  $('search').value = '';
  $('company-name').textContent = '';
  updateCount();
}

// ---------- Auth screen ----------
function showAuthForm(which) {
  $('form-signin').hidden = which !== 'signin';
  $('form-signup').hidden = which !== 'signup';
  $('form-reset').hidden = which !== 'reset';
  $('auth-tabs').hidden = which === 'reset';
  $('tab-signin').setAttribute('aria-selected', String(which === 'signin'));
  $('tab-signup').setAttribute('aria-selected', String(which === 'signup'));
  setMsg('auth-msg', '');
}
$('tab-signin').addEventListener('click', () => showAuthForm('signin'));
$('tab-signup').addEventListener('click', () => showAuthForm('signup'));
$('btn-forgot').addEventListener('click', () => { $('rs-email').value = $('si-email').value; showAuthForm('reset'); });
$('btn-back-signin').addEventListener('click', () => showAuthForm('signin'));

$('form-signin').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const email = $('si-email').value.trim(), password = $('si-password').value;
  if (!email || !password) { setMsg('auth-msg', 'Enter your email and password.', 'error'); return; }
  const done = busyButton($('si-submit'), 'Signing in…');
  setMsg('auth-msg', '');
  try {
    await signInWithEmailAndPassword(auth, email, password);
    $('si-password').value = '';
  } catch (e) {
    setMsg('auth-msg', authError(e), 'error');
  } finally { done(); }
});

let signingUp = false;
$('form-signup').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const name = $('su-name').value.trim(), email = $('su-email').value.trim(), password = $('su-password').value;
  if (!name) { setMsg('auth-msg', 'Enter your name.', 'error'); return; }
  if (!email) { setMsg('auth-msg', 'Enter your email address.', 'error'); return; }
  if (password.length < 8) { setMsg('auth-msg', 'Choose a password with at least 8 characters.', 'error'); return; }
  const done = busyButton($('su-submit'), 'Creating account…');
  setMsg('auth-msg', '');
  signingUp = true;
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    S.name = name.slice(0, 80);
    try { await updateProfile(cred.user, { displayName: S.name }); } catch (e) { /* name is also kept in the profile doc */ }
    try {
      await setDoc(doc(db, 'users', cred.user.uid), { email: cred.user.email, name: S.name, companyId: null });
    } catch (e) { /* created again when they join or start a company */ }
    $('su-password').value = '';
    signingUp = false;
    await loadSession(cred.user);
  } catch (e) {
    signingUp = false;
    setMsg('auth-msg', authError(e), 'error');
  } finally { done(); }
});

$('form-reset').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const email = $('rs-email').value.trim();
  if (!email) { setMsg('auth-msg', 'Enter your email address.', 'error'); return; }
  const done = busyButton($('rs-submit'), 'Sending…');
  try {
    await sendPasswordResetEmail(auth, email);
    setMsg('auth-msg', 'If an account uses that email, a reset link is on its way. Check your inbox and spam folder.', 'ok');
  } catch (e) {
    // Don't reveal whether an account exists.
    if (e && (e.code === 'auth/user-not-found' || e.code === 'auth/invalid-credential')) {
      setMsg('auth-msg', 'If an account uses that email, a reset link is on its way. Check your inbox and spam folder.', 'ok');
    } else {
      setMsg('auth-msg', authError(e), 'error');
    }
  } finally { done(); }
});

$('btn-signout').addEventListener('click', async () => {
  resetCompanyState();
  try { await signOut(auth); } catch (e) { toast('Couldn’t sign out. Try again.'); }
});

// ---------- Session: who is signed in, and which company ----------
let sessionToken = 0;
async function loadSession(user) {
  const token = ++sessionToken;
  resetCompanyState();
  S.user = user;
  $('account').hidden = false;
  $('account-name').textContent = user.displayName || user.email;
  showScreen('screen-loading');
  $('loading-text').textContent = 'Loading your company…';

  let profile = null;
  try {
    const snap = await getDoc(doc(db, 'users', user.uid));
    profile = snap.exists() ? snap.data() : null;
  } catch (e) {
    if (token !== sessionToken) return;
    $('loading-text').textContent = 'Couldn’t load your account. ' + dbError(e) + ' Reload the page to try again.';
    return;
  }
  if (token !== sessionToken) return;
  if (profile && profile.name) S.name = profile.name;
  $('account-name').textContent = myName();
  $('account-email').textContent = 'Signed in as ' + (user.email || '') + '.';
  if (!profile || !profile.companyId) { showCompanyScreen(''); return; }
  enterCompany(profile.companyId, token);
}

// ---------- Join or create a company ----------
function showCompanyScreen(notice) {
  resetCompanyState();
  $('company-notice').textContent = notice || '';
  $('company-notice').hidden = !notice;
  setMsg('join-msg', ''); setMsg('create-msg', '');
  showScreen('screen-company');
}

$('form-join').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const code = normalizeCode($('join-code').value);
  if (!/^[A-HJ-NP-Z2-9]{8}$/.test(code)) {
    setMsg('join-msg', 'Invite codes are 8 letters and numbers, like ABCD2345.', 'error');
    return;
  }
  const done = busyButton($('join-submit'), 'Joining…');
  setMsg('join-msg', '');
  try {
    const inv = await getDoc(doc(db, 'invites', code));
    if (!inv.exists()) {
      setMsg('join-msg', 'That code doesn’t match a company. Check it with your admin; they may have made a new one.', 'error');
      return;
    }
    const cid = inv.data().companyId;
    const uid = S.user.uid;
    const b = writeBatch(db);
    b.set(doc(db, 'companies', cid, 'members', uid), {
      email: myEmail(), name: myName(), role: 'member', joinedAt: serverTimestamp(), inviteCode: code
    });
    b.set(doc(db, 'users', uid), { email: myEmail(), name: myName(), companyId: cid });
    try {
      await b.commit();
    } catch (e) {
      if (e && e.code !== 'permission-denied') throw e;
      // Already a member (e.g. the profile lost its company): just point the profile at it.
      await setDoc(doc(db, 'users', uid), { email: myEmail(), name: myName(), companyId: cid });
    }
    $('join-code').value = '';
    enterCompany(cid, sessionToken);
  } catch (e) {
    setMsg('join-msg', dbError(e), 'error');
  } finally { done(); }
});

$('form-create').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const name = $('create-name').value.trim();
  if (!name) { setMsg('create-msg', 'Enter your company’s name.', 'error'); return; }
  const done = busyButton($('create-submit'), 'Creating…');
  setMsg('create-msg', '');
  try {
    const uid = S.user.uid;
    const cid = doc(collection(db, 'companies')).id;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const b = writeBatch(db);
      b.set(doc(db, 'companies', cid), { name: name.slice(0, 80), createdBy: uid, createdAt: serverTimestamp() });
      b.set(doc(db, 'companies', cid, 'members', uid), { email: myEmail(), name: myName(), role: 'admin', joinedAt: serverTimestamp() });
      b.set(doc(db, 'invites', newInviteCode()), { companyId: cid, createdAt: serverTimestamp() });
      b.set(doc(db, 'users', uid), { email: myEmail(), name: myName(), companyId: cid });
      try { await b.commit(); lastErr = null; break; } catch (e) { lastErr = e; if (e.code !== 'permission-denied') break; }
    }
    if (lastErr) throw lastErr;
    $('create-name').value = '';
    enterCompany(cid, sessionToken, { openTeam: true });
  } catch (e) {
    setMsg('create-msg', dbError(e), 'error');
  } finally { done(); }
});

// ---------- Inside a company ----------
function enterCompany(cid, token, opts) {
  stopListeners();
  S.companyId = cid;
  S.labels = new Map();
  S.companyLoaded = false; S.billingLoaded = false; S.serverLocked = false; S.billing = null;
  let first = true;
  setSync('Loading labels…');

  // My membership: drives my role, and notices if I'm removed.
  S.unsubs.push(onSnapshot(doc(db, 'companies', cid, 'members', S.user.uid), (snap) => {
    if (token !== sessionToken) return;
    if (!snap.exists()) { removedFromCompany(); return; }
    S.role = snap.data().role === 'admin' ? 'admin' : 'member';
    applyRole();
    if (first) {
      first = false;
      startCompanyListeners(cid, token);
      showScreen('screen-app');
      showView(opts && opts.openTeam ? 'team' : 'scan');
    }
  }, (e) => {
    if (token !== sessionToken) return;
    if (e && e.code === 'permission-denied') removedFromCompany();
    else { showScreen('screen-loading'); $('loading-text').textContent = 'Couldn’t load your company. ' + dbError(e) + ' Reload the page to try again.'; }
  }));
}

function startCompanyListeners(cid, token) {
  S.unsubs.push(onSnapshot(doc(db, 'companies', cid), (snap) => {
    if (token !== sessionToken) return;
    const d = snap.exists() ? snap.data({ serverTimestamps: 'estimate' }) : {};
    S.companyName = d.name || '';
    S.companyCreated = tsMillis(d.createdAt);
    S.companyLoaded = true;
    $('company-name').textContent = S.companyName;
    $('leave-company-name').textContent = S.companyName;
    document.querySelectorAll('.dc-name').forEach((el) => { el.textContent = S.companyName; });
    renderRoleText();
    refreshAccess(token);
  }, () => {}));

  S.unsubs.push(onSnapshot(doc(db, 'billing', cid), (snap) => {
    if (token !== sessionToken) return;
    S.billing = snap.exists() ? snap.data({ serverTimestamps: 'estimate' }) : null;
    S.billingLoaded = true;
    S.serverLocked = false; // billing changed: let the server decide again
    refreshAccess(token);
  }, () => { S.billingLoaded = true; refreshAccess(token); }));

  S.unsubs.push(onSnapshot(collection(db, 'companies', cid, 'members'), (snap) => {
    if (token !== sessionToken) return;
    S.members = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.role === b.role ? String(a.name).localeCompare(String(b.name)) : a.role === 'admin' ? -1 : 1));
    renderMembers();
    renderBilling();
  }, () => {}));
}

function startLabels(cid, token) {
  if (S.labelsUnsub) return;
  let loaded = false;
  setSync('Loading labels…');
  const timer = setTimeout(() => { if (!loaded) setSync('Can\u2019t reach the server right now. Labels may be out of date.', true); }, 10000);
  const unsub = onSnapshot(collection(db, 'companies', cid, 'labels'), { includeMetadataChanges: true }, (snap) => {
    if (token !== sessionToken) return;
    const next = new Map();
    snap.docs.forEach((d) => {
      const rec = fromDoc(d.data({ serverTimestamps: 'estimate' }));
      if (rec) next.set(rec.content, rec);
    });
    S.labels = next;
    if (!snap.metadata.fromCache && !loaded) {
      loaded = true; clearTimeout(timer);
      setSync('Labels are shared with everyone in ' + (S.companyName || 'your company') + '.');
    }
    updateCount();
    if (currentView === 'list') renderList();
    checkLocalImport();
  }, (e) => {
    if (token !== sessionToken) return;
    clearTimeout(timer);
    S.labelsUnsub = null;
    if (e && e.code === 'permission-denied') {
      // The server says this company has no trial or subscription right now.
      S.serverLocked = true;
      setSync('');
      refreshAccess(token);
    } else {
      setSync('Labels stopped updating. ' + dbError(e) + ' Reload the page to reconnect.', true);
    }
  });
  S.labelsUnsub = () => { clearTimeout(timer); unsub(); };
}
function stopLabels() {
  if (S.labelsUnsub) { try { S.labelsUnsub(); } catch (e) { /* already stopped */ } }
  S.labelsUnsub = null;
}

// ---------- Subscription ----------
function accessState() {
  const b = S.billing || {};
  const trialEnd = S.companyCreated + TRIAL_DAYS * 86400000;
  if (ACTIVE_STATUSES.includes(b.status)) return { state: 'subscribed', trialEnd };
  const msLeft = trialEnd - Date.now();
  if (S.companyCreated && msLeft > 0 && !S.serverLocked) return { state: 'trial', trialEnd, daysLeft: Math.max(1, Math.ceil(msLeft / 86400000)) };
  return { state: 'locked', trialEnd };
}
function isLocked() { return S.companyLoaded && S.billingLoaded && accessState().state === 'locked'; }

let accessToken = 0;
function refreshAccess(token) {
  if (token !== undefined) accessToken = token;
  if (!S.companyId || !S.companyLoaded || !S.billingLoaded || accessToken !== sessionToken) return;
  const locked = isLocked();
  if (!locked && !S.labelsUnsub) startLabels(S.companyId, accessToken);
  if (locked && S.labelsUnsub) { stopLabels(); S.labels = new Map(); updateCount(); setSync(''); }
  renderBilling();
  if (!$('screen-app').hidden) {
    if (locked && ['scan', 'list', 'detail'].includes(currentView)) showView(currentView);
    else if (!locked && currentView === 'paywall') showView('scan');
  }
}
setInterval(() => refreshAccess(), 60000); // a trial can run out while the page is open

function fmtDay(ms) { try { return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); } catch (e) { return ''; } }
function adminNames() {
  return S.members.filter((m) => m.role === 'admin').map((m) => m.name || m.email).join(', ') || 'your admin';
}

function renderBilling() {
  if (!S.companyId || !S.companyLoaded || !S.billingLoaded) return;
  const a = accessState(), b = S.billing || {}, admin = isAdmin();
  const planName = b.plan === 'yearly' ? 'Yearly' : b.plan === 'monthly' ? 'Monthly' : '';
  let text = '', banner = '', warn = false;
  if (a.state === 'subscribed') {
    const end = tsMillis(b.currentPeriodEnd), trialEnd = tsMillis(b.trialEnd);
    if (b.status === 'past_due') {
      text = 'The last payment didn\u2019t go through. ' + (admin ? 'Update the card in Manage billing so the team keeps access.' : 'Ask ' + adminNames() + ' to update the card.');
      banner = 'Payment problem: ' + (admin ? 'update your card in Team \u2192 Subscription.' : 'ask ' + adminNames() + ' to update the card.');
      warn = true;
    } else if (b.cancelAtPeriodEnd) {
      text = (planName ? planName + ' plan, ' : '') + 'canceled. Access continues until ' + fmtDay(end) + '.' + (admin ? ' You can turn it back on in Manage billing.' : '');
    } else if (b.status === 'trialing' && trialEnd) {
      text = 'Subscribed' + (planName ? ' (' + planName + ')' : '') + '. The first payment is on ' + fmtDay(trialEnd) + '.';
    } else {
      text = 'Subscribed' + (planName ? ' (' + planName + ')' : '') + '.' + (end ? ' Renews ' + fmtDay(end) + '.' : '');
    }
  } else if (a.state === 'trial') {
    text = 'Free trial: ' + a.daysLeft + (a.daysLeft === 1 ? ' day' : ' days') + ' left (ends ' + fmtDay(a.trialEnd) + ').';
    if (admin) text += ' Subscribe any time to keep access after the trial.';
    else text += ' ' + adminNames() + ' can subscribe for the company.';
    if (a.daysLeft <= 7) { banner = 'Free trial: ' + a.daysLeft + (a.daysLeft === 1 ? ' day' : ' days') + ' left.'; warn = a.daysLeft <= 2; }
  } else {
    const ended = b.status === 'canceled' || b.status === 'unpaid' || b.status === 'incomplete_expired' || b.status === 'paused';
    text = ended ? 'The subscription has ended.' : 'The free trial has ended.';
    text += admin ? ' Subscribe to unlock your labels.' : ' Ask ' + adminNames() + ' to subscribe.';
    $('paywall-title').textContent = ended ? 'Your subscription has ended' : 'Your free trial has ended';
    $('paywall-text').textContent = admin
      ? 'Choose a plan to keep scanning and editing labels with ' + (S.companyName || 'your company') + '. One subscription covers everyone on the team.'
      : 'Ask ' + adminNames() + ' to subscribe. One subscription covers everyone on the team.';
  }
  const canSubscribe = admin && a.state !== 'subscribed';
  const canManage = admin && !!b.customerId && !!billingConfig.portalLink;
  $('billing-text').textContent = text;
  $('billing-plans').hidden = !canSubscribe;
  $('paywall-plans').hidden = !canSubscribe;
  $('btn-manage-billing').hidden = !canManage;
  $('btn-paywall-manage').hidden = !canManage;
  $('billing-banner-text').textContent = banner;
  $('billing-banner').hidden = !banner;
  $('billing-banner').classList.toggle('warn', warn);
  $('btn-banner-subscribe').hidden = !(admin && banner);
  $('btn-banner-subscribe').textContent = a.state === 'subscribed' ? 'Fix it' : 'Subscribe';
}

document.querySelectorAll('[data-plan-price]').forEach((el) => {
  el.textContent = el.dataset.planPrice === 'yearly' ? billingConfig.yearlyPrice : billingConfig.monthlyPrice;
});
function goToCheckout(plan, btn, msgId) {
  const link = plan === 'yearly' ? billingConfig.yearlyLink : billingConfig.monthlyLink;
  if (!link || !S.companyId) { setMsg(msgId, 'Subscriptions aren\u2019t set up yet. Try again later.', 'error'); return; }
  busyButton(btn, 'Opening checkout\u2026');
  // Stripe hands the company id back to our billing worker when the payment completes.
  location.assign(link + (link.includes('?') ? '&' : '?') + 'client_reference_id=' + encodeURIComponent(S.companyId));
}
function goToPortal(btn, msgId) {
  if (!billingConfig.portalLink) { setMsg(msgId, 'Billing management isn\u2019t set up yet.', 'error'); return; }
  window.open(billingConfig.portalLink, '_blank', 'noopener');
  setMsg(msgId, 'Stripe\u2019s billing page opened in a new tab. Sign in there with the email you paid with.', 'ok');
}
document.querySelectorAll('#billing-plans [data-plan]').forEach((b) => b.addEventListener('click', () => goToCheckout(b.dataset.plan, b, 'billing-msg')));
document.querySelectorAll('#paywall-plans [data-plan]').forEach((b) => b.addEventListener('click', () => goToCheckout(b.dataset.plan, b, 'paywall-msg')));
$('btn-manage-billing').addEventListener('click', () => goToPortal($('btn-manage-billing'), 'billing-msg'));
$('btn-paywall-manage').addEventListener('click', () => goToPortal($('btn-paywall-manage'), 'paywall-msg'));
$('btn-banner-subscribe').addEventListener('click', () => showView('team'));

async function removedFromCompany() {
  if (S.leaving) return;
  const name = S.companyName;
  stopListeners();
  try { await setDoc(doc(db, 'users', S.user.uid), { email: myEmail(), name: myName(), companyId: null }); } catch (e) { /* retried next sign-in */ }
  showCompanyScreen(name ? 'You’re no longer a member of ' + name + '. Join with an invite code or start a new company.'
    : 'You’re no longer a member of that company. Join with an invite code or start a new company.');
}

function applyRole() {
  $('btn-delete').hidden = !isAdmin();
  $('invite-card').hidden = !isAdmin();
  $('btn-leave').hidden = isAdmin();
  $('confirm-leave').hidden = true;
  $('admin-leave-note').hidden = !isAdmin();
  $('delete-company-card').hidden = !isAdmin();
  $('confirm-delete-company').hidden = true;
  renderRoleText();
  renderMembers();
  if (isAdmin() && currentView === 'team') loadInviteCode();
}
function renderRoleText() {
  $('my-role-text').textContent = isAdmin()
    ? 'You’re an admin of ' + (S.companyName || 'this company') + '. You can add, edit and delete labels, invite people, and manage the team.'
    : 'You’re a member of ' + (S.companyName || 'this company') + '. You can scan, add and edit labels. Ask an admin to delete a label or invite someone.';
}

// ---------- Team ----------
let inviteCode = null;
async function loadInviteCode() {
  if (!isAdmin()) return;
  $('invite-code').textContent = '…';
  try {
    const qs = await getDocs(query(collection(db, 'invites'), where('companyId', '==', S.companyId)));
    const docs = qs.docs.sort((a, b) => tsMillis(b.data().createdAt) - tsMillis(a.data().createdAt));
    inviteCode = docs.length ? docs[0].id : null;
    $('invite-code').textContent = inviteCode || 'No code yet';
  } catch (e) {
    $('invite-code').textContent = '—';
    setMsg('invite-msg', 'Couldn’t load the invite code. ' + dbError(e), 'error');
  }
}

$('btn-copy-code').addEventListener('click', async () => {
  if (!inviteCode) return;
  try { await navigator.clipboard.writeText(inviteCode); toast('Invite code copied'); }
  catch (e) {
    const r = document.createRange(); r.selectNodeContents($('invite-code'));
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    toast('Code selected. Copy it from here.');
  }
});
$('btn-new-code').addEventListener('click', () => { $('confirm-new-code').hidden = false; });
$('btn-new-code-no').addEventListener('click', () => { $('confirm-new-code').hidden = true; });
$('btn-new-code-yes').addEventListener('click', async () => {
  const done = busyButton($('btn-new-code-yes'), 'Making code…');
  setMsg('invite-msg', '');
  try {
    const qs = await getDocs(query(collection(db, 'invites'), where('companyId', '==', S.companyId)));
    let lastErr = null, code = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      code = newInviteCode();
      const b = writeBatch(db);
      qs.docs.forEach((d) => b.delete(d.ref));
      b.set(doc(db, 'invites', code), { companyId: S.companyId, createdAt: serverTimestamp() });
      try { await b.commit(); lastErr = null; break; } catch (e) { lastErr = e; if (e.code !== 'permission-denied') break; }
    }
    if (lastErr) throw lastErr;
    inviteCode = code;
    $('invite-code').textContent = code;
    $('confirm-new-code').hidden = true;
    setMsg('invite-msg', 'New code ready. The old one no longer works.', 'ok');
  } catch (e) {
    setMsg('invite-msg', dbError(e), 'error');
  } finally { done(); }
});

function renderMembers() {
  const box = $('members');
  box.textContent = '';
  if (!S.members.length) { box.textContent = 'Loading…'; return; }
  S.members.forEach((m) => {
    const row = document.createElement('div'); row.className = 'member';
    const info = document.createElement('div'); info.className = 'member-info';
    const nm = document.createElement('strong');
    nm.textContent = (m.name || m.email || 'Someone') + (m.id === S.user.uid ? ' (you)' : '');
    const pill = document.createElement('span'); pill.className = 'pill'; pill.textContent = m.role === 'admin' ? 'Admin' : 'Member';
    const em = document.createElement('div'); em.textContent = m.email || '';
    info.append(nm, document.createTextNode(' '), pill, em);
    row.appendChild(info);

    if (isAdmin() && m.id !== S.user.uid) {
      const actions = document.createElement('div'); actions.className = 'member-actions';
      const roleBtn = document.createElement('button'); roleBtn.className = 'btn small';
      roleBtn.textContent = m.role === 'admin' ? 'Make member' : 'Make admin';
      roleBtn.addEventListener('click', async () => {
        roleBtn.disabled = true;
        try {
          await updateDoc(doc(db, 'companies', S.companyId, 'members', m.id), { role: m.role === 'admin' ? 'member' : 'admin' });
          toast((m.name || 'They') + (m.role === 'admin' ? ' is now a member' : ' is now an admin'));
        } catch (e) { toast(dbError(e)); roleBtn.disabled = false; }
      });
      const rmBtn = document.createElement('button'); rmBtn.className = 'btn small danger'; rmBtn.textContent = 'Remove';
      actions.append(roleBtn, rmBtn);
      row.appendChild(actions);

      const confirmBox = document.createElement('div'); confirmBox.className = 'confirm'; confirmBox.hidden = true;
      const p = document.createElement('p'); p.textContent = 'Remove ' + (m.name || m.email) + ' from ' + (S.companyName || 'the company') + '? They’ll lose access right away.';
      const r = document.createElement('div'); r.className = 'row';
      const yes = document.createElement('button'); yes.className = 'btn danger-solid small'; yes.textContent = 'Remove';
      const no = document.createElement('button'); no.className = 'btn small'; no.textContent = 'Cancel';
      r.append(yes, no); confirmBox.append(p, r); row.appendChild(confirmBox);
      rmBtn.addEventListener('click', () => { confirmBox.hidden = false; });
      no.addEventListener('click', () => { confirmBox.hidden = true; });
      yes.addEventListener('click', async () => {
        yes.disabled = true;
        try { await deleteDoc(doc(db, 'companies', S.companyId, 'members', m.id)); toast((m.name || 'They') + ' removed'); }
        catch (e) { toast(dbError(e)); yes.disabled = false; }
      });
    }
    box.appendChild(row);
  });
}

$('btn-leave').addEventListener('click', () => { $('confirm-leave').hidden = false; });
$('btn-leave-no').addEventListener('click', () => { $('confirm-leave').hidden = true; });
$('btn-leave-yes').addEventListener('click', async () => {
  const done = busyButton($('btn-leave-yes'), 'Leaving…');
  const name = S.companyName;
  S.leaving = true;
  try {
    const b = writeBatch(db);
    b.delete(doc(db, 'companies', S.companyId, 'members', S.user.uid));
    b.set(doc(db, 'users', S.user.uid), { email: myEmail(), name: myName(), companyId: null });
    await b.commit();
    showCompanyScreen('You left ' + (name || 'the company') + '.');
  } catch (e) {
    toast(dbError(e));
  } finally { S.leaving = false; done(); }
});

// ---------- Labels ----------
async function labelId(content) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return 'q' + Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
function cleanFields(fields) {
  return (Array.isArray(fields) ? fields : [])
    .filter((f) => f && typeof f.key === 'string' && typeof f.value === 'string' && (f.key.trim() || f.value.trim()))
    .slice(0, 50)
    .map((f) => ({ key: f.key.slice(0, 80), value: f.value.slice(0, 500) }));
}
function fromDoc(d) {
  if (!d || typeof d.content !== 'string' || typeof d.name !== 'string') return null;
  return {
    content: d.content, name: d.name, location: typeof d.location === 'string' ? d.location : '',
    format: typeof d.format === 'string' ? d.format : '', fields: cleanFields(d.fields),
    created: tsMillis(d.created), updated: tsMillis(d.updated),
    updatedByName: typeof d.updatedByName === 'string' ? d.updatedByName : ''
  };
}
function labelRef(id) { return doc(db, 'companies', S.companyId, 'labels', id); }

async function getLabel(content) {
  try {
    const snap = await getDoc(labelRef(await labelId(content)));
    if (snap.exists()) {
      const rec = fromDoc(snap.data({ serverTimestamps: 'estimate' }));
      if (rec && rec.content === content) return rec;
    }
    return null;
  } catch (e) {
    return S.labels.get(content) || null; // offline: use the live copy
  }
}

// Creates a label, or updates it if it already exists.
async function saveLabel(content, data, existing) {
  const ref = labelRef(await labelId(content));
  const common = {
    name: data.name.slice(0, 120), location: data.location.slice(0, 160), format: (data.format || '').slice(0, 40),
    fields: cleanFields(data.fields), updated: serverTimestamp(), updatedBy: S.user.uid, updatedByName: myName()
  };
  if (existing) {
    await updateDoc(ref, common);
  } else {
    await setDoc(ref, { content, ...common, created: serverTimestamp(), createdBy: S.user.uid });
  }
}

// ---------- Views inside the app ----------
let currentView = 'scan';
function showView(name) {
  const asked = name;
  if (isLocked() && ['scan', 'list', 'detail'].includes(name)) name = 'paywall';
  currentView = name;
  $('view-paywall').hidden = name !== 'paywall';
  $('view-scan').hidden = name !== 'scan';
  $('view-detail').hidden = name !== 'detail';
  $('view-list').hidden = name !== 'list';
  $('view-team').hidden = name !== 'team';
  $('tab-scan').setAttribute('aria-selected', String(asked === 'scan' || asked === 'detail'));
  $('tab-list').setAttribute('aria-selected', String(asked === 'list'));
  $('tab-team').setAttribute('aria-selected', String(name === 'team'));
  if (name !== 'scan') stopCamera();
  if (name === 'list') { renderList(); checkLocalImport(); }
  if (name === 'team') { $('confirm-new-code').hidden = true; setMsg('invite-msg', ''); setMsg('billing-msg', ''); renderMembers(); renderBilling(); loadInviteCode(); }
  if (name === 'paywall') { setMsg('paywall-msg', ''); renderBilling(); }
  window.scrollTo(0, 0);
}
$('tab-scan').addEventListener('click', () => showView('scan'));
$('tab-list').addEventListener('click', () => showView('list'));
$('tab-team').addEventListener('click', () => showView('team'));
function updateCount() { $('count').textContent = String(S.labels.size); }

// ---------- Decoding: ZXing reads barcodes (and 2D codes); jsQR backs up QR codes ----------
const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });
const FORMAT_NAMES = {
  EAN_13: 'EAN-13', EAN_8: 'EAN-8', UPC_A: 'UPC-A', UPC_E: 'UPC-E',
  CODE_128: 'Code 128', CODE_39: 'Code 39', CODE_93: 'Code 93', ITF: 'ITF', CODABAR: 'Codabar',
  QR_CODE: 'QR code', DATA_MATRIX: 'Data Matrix', PDF_417: 'PDF417', AZTEC: 'Aztec'
};
let zxing = null;
function getZxing() {
  if (zxing) return zxing;
  const Z = window.ZXing;
  if (!Z || typeof Z.MultiFormatReader !== 'function') return null;
  const formats = Object.keys(FORMAT_NAMES).map((k) => Z.BarcodeFormat[k]).filter((v) => v !== undefined);
  const hintsFast = new Map(), hintsHard = new Map();
  hintsFast.set(Z.DecodeHintType.POSSIBLE_FORMATS, formats);
  hintsHard.set(Z.DecodeHintType.POSSIBLE_FORMATS, formats);
  hintsHard.set(Z.DecodeHintType.TRY_HARDER, true);
  zxing = { Z, reader: new Z.MultiFormatReader(), hintsFast, hintsHard };
  return zxing;
}
function readerReady() {
  if (getZxing()) return true;
  setStatus('The barcode reader didn’t load. Check your internet connection and reload the page.', true);
  return false;
}
// Draws src scaled to fit maxDim and rotated by deg, then returns its pixels.
function drawTo(src, w, h, maxDim, deg) {
  const s = Math.min(1, maxDim / Math.max(w, h));
  const dw = Math.max(1, Math.round(w * s)), dh = Math.max(1, Math.round(h * s));
  const a = deg * Math.PI / 180, cos = Math.abs(Math.cos(a)), sin = Math.abs(Math.sin(a));
  const cw = Math.max(1, Math.round(dw * cos + dh * sin)), ch = Math.max(1, Math.round(dw * sin + dh * cos));
  canvas.width = cw; canvas.height = ch;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate(a);
  ctx.drawImage(src, -dw / 2, -dh / 2, dw, dh);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return ctx.getImageData(0, 0, cw, ch);
}
function zxingRead(img, hard) {
  const zx = getZxing();
  if (!zx) return null;
  const d = img.data, n = img.width * img.height, lum = new Uint8ClampedArray(n);
  for (let i = 0, j = 0; j < n; i += 4, j++) lum[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
  try {
    const source = new zx.Z.RGBLuminanceSource(lum, img.width, img.height);
    const res = zx.reader.decode(new zx.Z.BinaryBitmap(new zx.Z.HybridBinarizer(source)), hard ? zx.hintsHard : zx.hintsFast);
    const text = res.getText();
    if (!text) return null;
    return { content: text, format: FORMAT_NAMES[zx.Z.BarcodeFormat[res.getBarcodeFormat()]] || '' };
  } catch (e) {
    return null; // nothing found in this image
  }
}
// The code's text is its identity. Non-text (binary) QR codes get a hex key.
function jsqrRead(img) {
  if (typeof window.jsQR !== 'function') return null;
  const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
  if (!code) return null;
  if (code.data) return { content: code.data, format: 'QR code' };
  if (code.binaryData && code.binaryData.length) {
    return { content: 'binary:' + Array.from(code.binaryData, (b) => b.toString(16).padStart(2, '0')).join(''), format: 'QR code' };
  }
  return null;
}
const nextFrame = () => new Promise((r) => setTimeout(r, 0));
// Barcodes need detail, so try large sizes, upright and sideways, then tilted.
// Rotated passes stay at 3000px so the canvas stays under phone size limits.
async function decodePhoto(img) {
  const w = img.naturalWidth, h = img.naturalHeight, longSide = Math.max(w, h);
  const passes = [[1600, 0], [1600, 90], [2600, 0], [2600, 90], [4000, 0], [4000, 90]];
  [-22, 22, -45, 45, -67, 67].forEach((deg) => passes.push([3000, deg]));
  const tried = new Set();
  for (const [maxSize, deg] of passes) {
    const size = Math.min(maxSize, longSide), key = size + '@' + deg;
    if (tried.has(key)) continue;
    tried.add(key);
    const found = zxingRead(drawTo(img, w, h, size, deg), true);
    if (found) return found;
    await nextFrame();
  }
  for (const size of [1600, 1000, 600, 2400]) {
    const qr = jsqrRead(drawTo(img, w, h, size, 0));
    if (qr) return qr;
  }
  return null;
}

let busy = false;
function scanFile(file) {
  if (!file || busy) return;
  if (!readerReady()) return;
  if (file.type && file.type.indexOf('image/') !== 0) {
    setStatus('That file isn’t an image. Choose a photo of a barcode.', true);
    return;
  }
  busy = true;
  stopCamera();
  showView('scan');
  setStatus('Reading photo…');
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = async () => {
    let found = null;
    try { found = await decodePhoto(img); } catch (e) { found = null; }
    URL.revokeObjectURL(url);
    if (found) handleScan(found.content, found.format).finally(() => { busy = false; });
    else {
      busy = false;
      setStatus('No barcode found in that photo. Get closer so the barcode fills most of the picture, hold it level, and make sure it’s in focus.', true);
    }
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    busy = false;
    setStatus('That file couldn’t be opened as an image. Try a JPG or PNG.', true);
  };
  img.src = url;
}
['camera-input', 'file-input'].forEach((id) => {
  $(id).addEventListener('change', (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    scanFile(file);
  });
});
try {
  if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) $('btn-take').hidden = false;
  else $('drop-text').textContent = 'Choose a photo of a barcode, drop one here, or paste it.';
} catch (e) { /* keep defaults */ }

const drop = $('drop');
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  scanFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
});
document.addEventListener('paste', (e) => {
  if ($('screen-app').hidden || currentView !== 'scan') return;
  const items = (e.clipboardData && e.clipboardData.items) || [];
  for (const item of items) {
    if (item.kind === 'file' && item.type.indexOf('image/') === 0) { e.preventDefault(); scanFile(item.getAsFile()); return; }
  }
});

// ---------- Live camera ----------
const canCamera = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') && window.isSecureContext !== false;
let stream = null, rafId = 0, lastTick = 0, tickCount = 0, starting = false;
if (canCamera) {
  $('btn-camera').hidden = false;
  $('btn-take').classList.remove('primary');
  $('drop-text').textContent = 'Start the camera and point it at a barcode, or use a photo.';
}
async function startCamera() {
  if (stream || starting) return;
  if (!readerReady()) return;
  starting = true;
  setStatus('Starting camera…');
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
  } catch (e) {
    stream = null; starting = false;
    let msg = 'Couldn’t start the camera. Use a photo instead.';
    if (e && e.name === 'NotAllowedError') msg = 'Camera access is blocked. Allow it in your browser’s site settings, or use a photo instead.';
    else if (e && e.name === 'NotFoundError') msg = 'No camera found. Use a photo instead.';
    else if (e && e.name === 'NotReadableError') msg = 'Another app is using the camera. Close it and try again.';
    setStatus(msg, true);
    return;
  }
  starting = false;
  if ($('screen-app').hidden || currentView !== 'scan') { stopCamera(); return; }
  const video = $('video');
  video.srcObject = stream;
  try { await video.play(); } catch (e) { /* frames still arrive on most browsers */ }
  $('video-box').hidden = false;
  $('drop').hidden = true;
  $('btn-camera').textContent = 'Stop camera';
  setStatus('Point the camera at a barcode and hold it level, filling the box.');
  rafId = requestAnimationFrame(tick);
}
function stopCamera() {
  cancelAnimationFrame(rafId); rafId = 0;
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  $('video').srcObject = null;
  $('video-box').hidden = true;
  $('drop').hidden = false;
  $('btn-camera').textContent = 'Start camera';
}
function tick(now) {
  if (!stream) return;
  const video = $('video');
  if (now - lastTick > 100 && video.readyState >= 2 && video.videoWidth) {
    lastTick = now;
    const vw = video.videoWidth, vh = video.videoHeight;
    let found = null;
    const pass = tickCount++ % 3; // barcode upright, barcode sideways, QR backup
    try {
      if (pass === 0) found = zxingRead(drawTo(video, vw, vh, 1280, 0), false);
      else if (pass === 1) found = zxingRead(drawTo(video, vw, vh, 1280, 90), false);
      else found = jsqrRead(drawTo(video, vw, vh, 800, 0));
    } catch (e) { found = null; }
    if (found && !busy) {
      stopCamera();
      if (navigator.vibrate) { try { navigator.vibrate(60); } catch (e) { /* not supported */ } }
      busy = true;
      handleScan(found.content, found.format).finally(() => { busy = false; });
      return;
    }
  }
  rafId = requestAnimationFrame(tick);
}
$('btn-camera').addEventListener('click', () => { if (stream) { stopCamera(); setStatus(''); } else startCamera(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden && stream) { stopCamera(); setStatus('Camera paused. Tap “Start camera” to resume.'); }
});

// ---------- Scan result ----------
let currentContent = null, currentRec = null, currentFormat = '';

async function handleScan(content, format) {
  currentFormat = format || '';
  setStatus('Looking up this barcode…');
  const rec = await getLabel(content);
  setStatus('');
  if (rec) showLabel(content, rec);
  else showEditor(content, null);
}

function showLabel(content, rec) {
  currentContent = content; currentRec = rec;
  if (rec.format) currentFormat = rec.format;
  $('detail-show').hidden = false;
  $('detail-edit').hidden = true;
  $('confirm-delete').hidden = true;
  $('btn-delete').hidden = !isAdmin();
  $('show-name').textContent = rec.name;
  $('show-loc').textContent = rec.location ? 'Location: ' + rec.location : '';
  const tbody = $('show-table').querySelector('tbody');
  tbody.textContent = '';
  rec.fields.forEach((f) => {
    const tr = document.createElement('tr');
    const th = document.createElement('th'); th.textContent = f.key;
    const td = document.createElement('td'); td.textContent = f.value;
    tr.append(th, td); tbody.appendChild(tr);
  });
  $('show-table').hidden = rec.fields.length === 0;
  $('show-kind').textContent = codeKind(rec.format || currentFormat);
  $('show-content').textContent = content;
  $('show-meta').textContent = 'Last edited ' + fmtDate(rec.updated) + (rec.updatedByName ? ' by ' + rec.updatedByName : '');
  const link = safeHttpsUrl(content);
  $('btn-open-link').hidden = !link;
  if (link) $('btn-open-link').href = link; else $('btn-open-link').removeAttribute('href');
  showView('detail');
}

function addRow(key, value) {
  const row = document.createElement('div'); row.className = 'detail-row';
  const k = document.createElement('input');
  k.type = 'text'; k.maxLength = 80; k.placeholder = 'Field (e.g. Contents)'; k.value = key || ''; k.setAttribute('aria-label', 'Field name');
  const v = document.createElement('input');
  v.type = 'text'; v.maxLength = 500; v.placeholder = 'Value'; v.value = value || ''; v.setAttribute('aria-label', 'Field value');
  const del = document.createElement('button');
  del.type = 'button'; del.className = 'btn small'; del.textContent = '✕'; del.setAttribute('aria-label', 'Remove row');
  del.addEventListener('click', () => row.remove());
  row.append(k, v, del);
  $('rows').appendChild(row);
  return k;
}

function showEditor(content, rec) {
  currentContent = content; currentRec = rec;
  $('edit-kind').textContent = codeKind((rec && rec.format) || currentFormat);
  $('detail-show').hidden = true;
  $('detail-edit').hidden = false;
  $('err-name').hidden = true;
  $('edit-badge').hidden = !!rec;
  $('edit-title').textContent = rec ? 'Edit label' : 'Name this barcode';
  $('edit-content').textContent = content;
  $('in-name').value = rec ? rec.name : '';
  $('in-loc').value = rec ? rec.location : '';
  $('rows').textContent = '';
  if (rec) rec.fields.forEach((f) => addRow(f.key, f.value));
  else addRow('', '');
  showView('detail');
  $('in-name').focus();
}

$('btn-add-row').addEventListener('click', () => addRow('', '').focus());

let saving = false;
$('detail-edit').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (saving) return;
  const name = $('in-name').value.trim();
  if (!name) { $('err-name').hidden = false; $('in-name').focus(); return; }
  $('err-name').hidden = true;
  const fields = [];
  Array.from($('rows').children).forEach((row) => {
    const inputs = row.querySelectorAll('input');
    const k = inputs[0].value.trim(), v = inputs[1].value.trim();
    if (k || v) fields.push({ key: k, value: v });
  });
  const data = { name, location: $('in-loc').value.trim(), fields, format: currentFormat || (currentRec && currentRec.format) || '' };
  saving = true;
  const done = busyButton($('btn-save'), 'Saving…');
  try {
    await saveLabel(currentContent, data, currentRec);
    toast('Label saved');
    const saved = await getLabel(currentContent);
    showLabel(currentContent, saved || { ...data, content: currentContent, created: Date.now(), updated: Date.now(), updatedByName: myName() });
  } catch (e) {
    if (!currentRec && e && e.code === 'permission-denied') {
      // Someone else may have labeled this barcode a moment ago.
      const theirs = await getLabel(currentContent);
      if (theirs) { toast('Someone just labeled this barcode. Here’s their label.'); showLabel(currentContent, theirs); return; }
    }
    toast(dbError(e));
  } finally { saving = false; done(); }
});

$('btn-cancel').addEventListener('click', () => {
  if (currentRec) showLabel(currentContent, currentRec);
  else { showView('scan'); setStatus('Not saved.'); }
});
$('btn-edit').addEventListener('click', () => showEditor(currentContent, currentRec));
$('btn-scan-again').addEventListener('click', () => {
  setStatus('');
  showView('scan');
  if (canCamera) startCamera();
});
$('btn-delete').addEventListener('click', () => {
  $('confirm-name').textContent = currentRec ? currentRec.name : '';
  $('confirm-delete').hidden = false;
  $('btn-delete-no').focus();
});
$('btn-delete-no').addEventListener('click', () => { $('confirm-delete').hidden = true; });
$('btn-delete-yes').addEventListener('click', async () => {
  const done = busyButton($('btn-delete-yes'), 'Deleting…');
  try {
    await deleteDoc(labelRef(await labelId(currentContent)));
    toast('Label deleted');
    currentRec = null;
    showView('list');
  } catch (e) {
    toast(dbError(e));
  } finally { done(); }
});

// ---------- Saved list ----------
function renderList() {
  const q = $('search').value.trim().toLowerCase();
  const list = $('list');
  list.textContent = '';
  let entries = Array.from(S.labels.values()).sort((a, b) => b.updated - a.updated);
  const total = entries.length;
  if (q) {
    entries = entries.filter((r) => [r.content, r.name, r.location, r.format]
      .concat(r.fields.map((f) => f.key + ' ' + f.value)).join('\n').toLowerCase().includes(q));
  }
  entries.forEach((r) => {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'list-item';
    const s = document.createElement('strong'); s.textContent = r.name;
    btn.appendChild(s);
    if (r.location) { const l = document.createElement('span'); l.textContent = 'Location: ' + r.location; btn.appendChild(l); }
    const c = document.createElement('span');
    c.textContent = (r.content.length > 70 ? r.content.slice(0, 70) + '…' : r.content) + (r.format ? ' · ' + r.format : '');
    btn.appendChild(c);
    btn.addEventListener('click', () => showLabel(r.content, r));
    list.appendChild(btn);
  });
  const empty = $('list-empty');
  empty.textContent = total === 0 ? 'No labeled barcodes yet. Scan one to get started.' : 'No barcodes match your search.';
  empty.hidden = entries.length > 0;
}
$('search').addEventListener('input', renderList);

// ---------- Labels saved on this device by the earlier version ----------
function readLocalLabels() {
  try {
    if (localStorage.getItem(LOCAL_DONE_KEY)) return {};
    const parsed = JSON.parse(localStorage.getItem(LOCAL_KEY) || 'null');
    const src = parsed && parsed.codes && typeof parsed.codes === 'object' ? parsed.codes : {};
    const out = {};
    Object.keys(src).forEach((k) => {
      const r = src[k];
      if (k && r && typeof r.name === 'string' && r.name.trim()) {
        out[k] = { name: r.name.trim().slice(0, 120), location: typeof r.location === 'string' ? r.location.trim() : '',
          format: typeof r.format === 'string' ? r.format : '', fields: cleanFields(r.fields) };
      }
    });
    return out;
  } catch (e) { return {}; }
}
function checkLocalImport() {
  const local = readLocalLabels();
  const missing = Object.keys(local).filter((k) => !S.labels.has(k));
  $('local-import').hidden = missing.length === 0;
  if (missing.length) {
    $('local-import-text').textContent = missing.length + (missing.length === 1 ? ' label was' : ' labels were') +
      ' saved on this device before you signed in. Copy ' + (missing.length === 1 ? 'it' : 'them') + ' to ' + (S.companyName || 'your company') + ' so everyone can see ' + (missing.length === 1 ? 'it' : 'them') + '?';
  }
}
function markLocalDone() { try { localStorage.setItem(LOCAL_DONE_KEY, '1'); } catch (e) { /* storage blocked */ } }
$('btn-local-dismiss').addEventListener('click', () => { markLocalDone(); $('local-import').hidden = true; });
$('btn-local-import').addEventListener('click', async () => {
  const local = readLocalLabels();
  const done = busyButton($('btn-local-import'), 'Copying…');
  const added = await importLabels(local);
  done();
  if (added !== null) { markLocalDone(); $('local-import').hidden = true; toast('Copied ' + added + (added === 1 ? ' label' : ' labels')); }
});

// Adds labels the company doesn't have yet. Returns how many were added, or null on failure.
async function importLabels(map) {
  let added = 0;
  try {
    for (const content of Object.keys(map)) {
      if (S.labels.has(content)) continue;
      if (await getLabel(content)) continue;
      await saveLabel(content, map[content], null);
      added++;
    }
    return added;
  } catch (e) {
    toast('Stopped after ' + added + ' labels. ' + dbError(e));
    return null;
  }
}

// ---------- Export / import ----------
$('btn-export').addEventListener('click', () => {
  const codes = {};
  S.labels.forEach((r, content) => {
    codes[content] = { name: r.name, location: r.location, format: r.format, fields: r.fields, created: r.created, updated: r.updated };
  });
  const json = JSON.stringify({ version: 1, company: S.companyName, codes }, null, 2);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  a.download = 'barcode-labels-' + new Date().toLocaleDateString('sv') + '.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('import-input').addEventListener('change', (ev) => {
  const file = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    let map = {};
    try {
      const parsed = JSON.parse(reader.result);
      const src = parsed && parsed.codes && typeof parsed.codes === 'object' ? parsed.codes : {};
      Object.keys(src).forEach((k) => {
        const r = src[k];
        if (k && r && typeof r.name === 'string' && r.name.trim()) {
          map[k] = { name: r.name.trim(), location: typeof r.location === 'string' ? r.location.trim() : '',
            format: typeof r.format === 'string' ? r.format : '', fields: cleanFields(r.fields) };
        }
      });
    } catch (e) { toast('That file isn’t a Barcode Labeler export.'); return; }
    if (!Object.keys(map).length) { toast('No labels found in that file.'); return; }
    const added = await importLabels(map);
    if (added !== null) toast('Imported ' + added + ' new ' + (added === 1 ? 'label' : 'labels'));
  };
  reader.onerror = () => toast('Couldn’t read that file.');
  reader.readAsText(file);
});

// ---------- Delete my account ----------
let screenBeforeDelete = null;
function openDeleteAccount() {
  screenBeforeDelete = SCREENS.find((id) => !$(id).hidden) || 'screen-auth';
  const adminHere = S.companyId && isAdmin();
  const others = S.members.filter((m) => m.id !== (S.user && S.user.uid));
  let text;
  if (adminHere && others.length) {
    text = 'You\u2019re an admin of ' + (S.companyName || 'your company') + '. Before deleting your account, make someone else an admin and ask them to remove you, or delete the company on the Team tab.';
  } else if (adminHere) {
    text = 'You\u2019re the only person in ' + (S.companyName || 'your company') + '. Delete the company on the Team tab first, then delete your account.';
  } else if (S.companyId) {
    text = 'This removes you from ' + (S.companyName || 'your company') + ' and permanently deletes your sign-in and profile. Labels you added stay with the company. This can\u2019t be undone.';
  } else {
    text = 'This permanently deletes your sign-in and profile. This can\u2019t be undone.';
  }
  $('delete-account-text').textContent = text;
  $('form-delete-account').hidden = !!adminHere;
  $('da-password').value = '';
  setMsg('da-msg', '');
  stopCamera();
  $(screenBeforeDelete).hidden = true;
  $('delete-account').hidden = false;
  window.scrollTo(0, 0);
  if (!adminHere) $('da-password').focus();
}
function closeDeleteAccount() {
  $('delete-account').hidden = true;
  if (screenBeforeDelete) $(screenBeforeDelete).hidden = false;
}
document.querySelectorAll('[data-delete-account]').forEach((b) => b.addEventListener('click', openDeleteAccount));
$('da-cancel').addEventListener('click', closeDeleteAccount);
$('form-delete-account').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const pw = $('da-password').value;
  if (!pw) { setMsg('da-msg', 'Enter your password.', 'error'); return; }
  const user = auth.currentUser;
  if (!user) return;
  const done = busyButton($('da-submit'), 'Deleting\u2026');
  setMsg('da-msg', '');
  try {
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, pw));
  } catch (e) {
    setMsg('da-msg', authError(e), 'error'); done(); return;
  }
  const cid = S.companyId;
  S.leaving = true;
  sessionToken++;            // stop listeners from reacting to our own deletes
  stopListeners();
  try {
    const b = writeBatch(db);
    if (cid && !isAdmin()) b.delete(doc(db, 'companies', cid, 'members', user.uid));
    b.delete(doc(db, 'users', user.uid));
    await b.commit();
    await deleteUser(user);
    $('da-password').value = '';
    $('delete-account').hidden = true;
    toast('Your account was deleted.');
  } catch (e) {
    setMsg('da-msg', 'Couldn\u2019t delete your account. ' + dbError(e) + ' Reload the page and try again.', 'error');
  } finally { S.leaving = false; done(); }
});

// ---------- Delete company (admins) ----------
$('btn-delete-company').addEventListener('click', () => {
  $('dc-confirm').value = '';
  setMsg('delete-company-msg', '');
  $('confirm-delete-company').hidden = false;
  $('dc-confirm').focus();
});
$('btn-delete-company-no').addEventListener('click', () => { $('confirm-delete-company').hidden = true; });
$('btn-delete-company-yes').addEventListener('click', async () => {
  if (!isAdmin() || !S.companyId) return;
  if ($('dc-confirm').value.trim() !== S.companyName.trim()) {
    setMsg('delete-company-msg', 'Type the company name exactly as shown to confirm.', 'error'); return;
  }
  const b0 = S.billing || {};
  if (ACTIVE_STATUSES.includes(b0.status) && !b0.cancelAtPeriodEnd) {
    setMsg('delete-company-msg', 'Cancel the subscription first (Manage billing above) so you aren\u2019t charged again, then delete the company.', 'error');
    return;
  }
  const done = busyButton($('btn-delete-company-yes'), 'Deleting\u2026');
  const cid = S.companyId, name = S.companyName, uid = S.user.uid;
  S.leaving = true;
  sessionToken++;
  stopListeners();
  let labelsLeft = false;
  try {
    const refs = [];
    try {
      (await getDocs(collection(db, 'companies', cid, 'labels'))).docs.forEach((d) => refs.push(d.ref));
    } catch (e) {
      if (e && e.code === 'permission-denied') labelsLeft = true; else throw e;
    }
    (await getDocs(query(collection(db, 'invites'), where('companyId', '==', cid)))).docs.forEach((d) => refs.push(d.ref));
    (await getDocs(collection(db, 'companies', cid, 'members'))).docs.forEach((d) => { if (d.id !== uid) refs.push(d.ref); });
    for (let i = 0; i < refs.length; i += 400) {
      const b = writeBatch(db);
      refs.slice(i, i + 400).forEach((r) => b.delete(r));
      await b.commit();
    }
    const last = writeBatch(db);
    last.delete(doc(db, 'companies', cid, 'members', uid));
    last.delete(doc(db, 'companies', cid));
    last.set(doc(db, 'users', uid), { email: myEmail(), name: myName(), companyId: null });
    await last.commit();
    showCompanyScreen(labelsLeft
      ? 'Deleted ' + name + '. Its labels are locked because the subscription ended, so they couldn\u2019t be removed from here; they can no longer be opened by anyone. To have them erased too, use the contact address in the Privacy Policy.'
      : 'Deleted ' + name + ' and all of its labels.');
  } catch (e) {
    toast('Couldn\u2019t finish deleting the company. ' + dbError(e) + ' Reload the page and try again.');
  } finally { S.leaving = false; done(); }
});

// ---------- Start (last, so everything above is defined) ----------
{
  const billingReturn = params.get('billing');
  if (billingReturn) {
    const rest = new URLSearchParams(location.search); rest.delete('billing');
    history.replaceState(null, '', location.pathname + (rest.toString() ? '?' + rest : ''));
    if (billingReturn === 'success') toast('Thanks! Your subscription is starting. It can take a few seconds to show up.');
    else if (billingReturn === 'cancel') toast('Checkout canceled. You weren\u2019t charged.');
  }
}
if (!configured) {
  showScreen('screen-setup');
} else {
  onAuthStateChanged(auth, (user) => {
    if (!user) {
      sessionToken++;
      resetCompanyState();
      S.user = null; S.name = '';
      $('account').hidden = true;
      showAuthForm('signin');
      showScreen('screen-auth');
      return;
    }
    if (signingUp) return; // the sign-up handler loads the session once the profile is saved
    if (S.user && S.user.uid === user.uid && S.companyId) return;
    loadSession(user);
  });
}
