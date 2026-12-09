// Security rule tests for firestore.rules. Run with: npm test (starts the Firestore emulator).
import { test, before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
  doc, collection, getDoc, getDocs, setDoc, updateDoc, deleteDoc, writeBatch, query, where, serverTimestamp
} from 'firebase/firestore';

let env;
before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-barcode-labeler',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: 8080 }
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

const ctx = (uid) => env.authenticatedContext(uid, { email: uid + '@example.com' }).firestore();
const anon = () => env.unauthenticatedContext().firestore();
const email = (uid) => uid + '@example.com';

function foundBatch(db, uid, cid, code, name = 'Acme') {
  const b = writeBatch(db);
  b.set(doc(db, 'companies', cid), { name, createdBy: uid, createdAt: serverTimestamp() });
  b.set(doc(db, 'companies', cid, 'members', uid), { email: email(uid), name: uid, role: 'admin', joinedAt: serverTimestamp() });
  b.set(doc(db, 'invites', code), { companyId: cid, createdAt: serverTimestamp() });
  b.set(doc(db, 'users', uid), { email: email(uid), name: uid, companyId: cid });
  return b;
}
function joinBatch(db, uid, cid, code, role = 'member') {
  const b = writeBatch(db);
  b.set(doc(db, 'companies', cid, 'members', uid), { email: email(uid), name: uid, role, joinedAt: serverTimestamp(), inviteCode: code });
  b.set(doc(db, 'users', uid), { email: email(uid), name: uid, companyId: cid });
  return b;
}
function label(uid, content = '5901234123457', extra = {}) {
  return {
    content, format: 'EAN-13', name: 'Paint', location: 'Shelf 2', fields: [{ key: 'Color', value: 'White' }],
    created: serverTimestamp(), updated: serverTimestamp(), createdBy: uid, updatedBy: uid, updatedByName: uid, ...extra
  };
}
// Acme: alice (admin) + bob (member). Globex: carol (admin). dave: signed in, no company.
async function seed() {
  await assertSucceeds(foundBatch(ctx('alice'), 'alice', 'acme', 'ACME2345').commit());
  await assertSucceeds(joinBatch(ctx('bob'), 'bob', 'acme', 'ACME2345').commit());
  await assertSucceeds(foundBatch(ctx('carol'), 'carol', 'globex', 'GLBX2345', 'Globex').commit());
  await assertSucceeds(setDoc(doc(ctx('dave'), 'users', 'dave'), { email: email('dave'), name: 'dave', companyId: null }));
}

// ---------- Accounts ----------
test('a new user can create their own profile with no company', async () => {
  await assertSucceeds(setDoc(doc(ctx('dave'), 'users', 'dave'), { email: email('dave'), name: 'Dave', companyId: null }));
});
test('a user cannot write a profile with someone else’s email or extra fields', async () => {
  await assertFails(setDoc(doc(ctx('dave'), 'users', 'dave'), { email: 'boss@example.com', name: 'Dave', companyId: null }));
  await assertFails(setDoc(doc(ctx('dave'), 'users', 'dave'), { email: email('dave'), name: 'Dave', companyId: null, admin: true }));
});
test('users can read only their own profile', async () => {
  await seed();
  await assertSucceeds(getDoc(doc(ctx('bob'), 'users', 'bob')));
  await assertFails(getDoc(doc(ctx('bob'), 'users', 'alice')));
  await assertFails(getDoc(doc(anon(), 'users', 'bob')));
});
test('a user cannot point their profile at a company they are not in', async () => {
  await seed();
  await assertFails(setDoc(doc(ctx('dave'), 'users', 'dave'), { email: email('dave'), name: 'dave', companyId: 'acme' }));
});

// ---------- Creating a company ----------
test('creating a company with its admin and invite in one batch works', async () => {
  await assertSucceeds(foundBatch(ctx('alice'), 'alice', 'acme', 'ACME2345').commit());
});
test('a company cannot be created without making the creator its admin', async () => {
  const db = ctx('alice');
  await assertFails(setDoc(doc(db, 'companies', 'acme'), { name: 'Acme', createdBy: 'alice', createdAt: serverTimestamp() }));
});
test('a company cannot be created in someone else’s name', async () => {
  const db = ctx('mallory');
  const b = writeBatch(db);
  b.set(doc(db, 'companies', 'x'), { name: 'X', createdBy: 'alice', createdAt: serverTimestamp() });
  b.set(doc(db, 'companies', 'x', 'members', 'mallory'), { email: email('mallory'), name: 'm', role: 'admin', joinedAt: serverTimestamp() });
  await assertFails(b.commit());
});
test('nobody can make themselves admin of an existing company', async () => {
  await seed();
  const db = ctx('dave');
  await assertFails(setDoc(doc(db, 'companies', 'acme', 'members', 'dave'),
    { email: email('dave'), name: 'dave', role: 'admin', joinedAt: serverTimestamp() }));
});

// ---------- Joining ----------
test('joining with the right invite code works', async () => {
  await seed();
  await assertSucceeds(joinBatch(ctx('dave'), 'dave', 'acme', 'ACME2345').commit());
  await assertSucceeds(getDocs(collection(ctx('dave'), 'companies', 'acme', 'labels')));
});
test('joining without a code, with a wrong code, or another company’s code fails', async () => {
  await seed();
  const db = ctx('dave');
  await assertFails(setDoc(doc(db, 'companies', 'acme', 'members', 'dave'), { email: email('dave'), name: 'dave', role: 'member', joinedAt: serverTimestamp() }));
  await assertFails(joinBatch(db, 'dave', 'acme', 'ZZZZ2345').commit());
  await assertFails(joinBatch(db, 'dave', 'acme', 'GLBX2345').commit());
});
test('joining as admin with an invite code fails', async () => {
  await seed();
  await assertFails(joinBatch(ctx('dave'), 'dave', 'acme', 'ACME2345', 'admin').commit());
});
test('someone cannot add another person to a company', async () => {
  await seed();
  await assertFails(setDoc(doc(ctx('dave'), 'companies', 'acme', 'members', 'erin'),
    { email: email('dave'), name: 'erin', role: 'member', joinedAt: serverTimestamp(), inviteCode: 'ACME2345' }));
});

// ---------- Keeping companies apart ----------
test('outsiders and other companies cannot see a company’s data', async () => {
  await seed();
  await assertSucceeds(setDoc(doc(ctx('bob'), 'companies', 'acme', 'labels', 'l1'), label('bob')));
  for (const db of [ctx('carol'), ctx('dave'), anon()]) {
    await assertFails(getDoc(doc(db, 'companies', 'acme')));
    await assertFails(getDocs(collection(db, 'companies', 'acme', 'labels')));
    await assertFails(getDoc(doc(db, 'companies', 'acme', 'labels', 'l1')));
    await assertFails(getDocs(collection(db, 'companies', 'acme', 'members')));
  }
  await assertFails(setDoc(doc(ctx('carol'), 'companies', 'acme', 'labels', 'l2'), label('carol', 'x')));
});

// ---------- Labels ----------
test('members can add and edit labels', async () => {
  await seed();
  const db = ctx('bob');
  const ref = doc(db, 'companies', 'acme', 'labels', 'l1');
  await assertSucceeds(setDoc(ref, label('bob')));
  await assertSucceeds(updateDoc(ref, { name: 'Paint cans', updated: serverTimestamp(), updatedBy: 'bob', updatedByName: 'bob' }));
  // alice edits bob's label
  await assertSucceeds(updateDoc(doc(ctx('alice'), 'companies', 'acme', 'labels', 'l1'),
    { location: 'Shelf 3', updated: serverTimestamp(), updatedBy: 'alice', updatedByName: 'alice' }));
});
test('members cannot delete labels; admins can', async () => {
  await seed();
  await assertSucceeds(setDoc(doc(ctx('bob'), 'companies', 'acme', 'labels', 'l1'), label('bob')));
  await assertFails(deleteDoc(doc(ctx('bob'), 'companies', 'acme', 'labels', 'l1')));
  await assertSucceeds(deleteDoc(doc(ctx('alice'), 'companies', 'acme', 'labels', 'l1')));
});
test('labels must be well formed and credited to the real author', async () => {
  await seed();
  const db = ctx('bob');
  const ref = (id) => doc(db, 'companies', 'acme', 'labels', id);
  await assertFails(setDoc(ref('a'), label('bob', '1', { createdBy: 'alice' })));
  await assertFails(setDoc(ref('b'), label('bob', '1', { updatedBy: 'alice' })));
  await assertFails(setDoc(ref('c'), label('bob', '1', { name: '' })));
  await assertFails(setDoc(ref('d'), label('bob', '1', { secret: 'x' })));
  await assertFails(setDoc(ref('e'), label('bob', '1', { fields: 'not a list' })));
  await assertFails(setDoc(ref('f'), label('bob', '1', { created: new Date(0) })));
  await assertSucceeds(setDoc(ref('g'), label('bob', '1')));
  await assertFails(updateDoc(ref('g'), { content: '2', updated: serverTimestamp(), updatedBy: 'bob', updatedByName: 'bob' }));
  await assertFails(updateDoc(ref('g'), { createdBy: 'alice', updated: serverTimestamp(), updatedBy: 'bob', updatedByName: 'bob' }));
  await assertFails(updateDoc(ref('g'), { name: 'x', updated: serverTimestamp(), updatedBy: 'alice', updatedByName: 'bob' }));
});
test('creating a label that already exists cannot overwrite it', async () => {
  await seed();
  await assertSucceeds(setDoc(doc(ctx('bob'), 'companies', 'acme', 'labels', 'l1'), label('bob')));
  await assertFails(setDoc(doc(ctx('alice'), 'companies', 'acme', 'labels', 'l1'), label('alice')));
});

// ---------- Team management ----------
test('admins change other people’s roles; members and self-promotion are refused', async () => {
  await seed();
  await assertFails(updateDoc(doc(ctx('bob'), 'companies', 'acme', 'members', 'bob'), { role: 'admin' }));
  await assertFails(updateDoc(doc(ctx('alice'), 'companies', 'acme', 'members', 'alice'), { role: 'member' }));
  await assertFails(updateDoc(doc(ctx('alice'), 'companies', 'acme', 'members', 'bob'), { role: 'owner' }));
  await assertFails(updateDoc(doc(ctx('alice'), 'companies', 'acme', 'members', 'bob'), { role: 'admin', email: 'x@example.com' }));
  await assertSucceeds(updateDoc(doc(ctx('alice'), 'companies', 'acme', 'members', 'bob'), { role: 'admin' }));
  await assertSucceeds(updateDoc(doc(ctx('bob'), 'companies', 'acme', 'members', 'alice'), { role: 'member' }));
});
test('admins remove people, members can leave, admins cannot remove themselves', async () => {
  await seed();
  await assertFails(deleteDoc(doc(ctx('alice'), 'companies', 'acme', 'members', 'alice')));
  await assertFails(deleteDoc(doc(ctx('bob'), 'companies', 'acme', 'members', 'alice')));
  await assertSucceeds(deleteDoc(doc(ctx('alice'), 'companies', 'acme', 'members', 'bob')));
  await assertFails(getDocs(collection(ctx('bob'), 'companies', 'acme', 'labels')));
  await assertSucceeds(joinBatch(ctx('dave'), 'dave', 'acme', 'ACME2345').commit());
  const db = ctx('dave');
  const b = writeBatch(db);
  b.delete(doc(db, 'companies', 'acme', 'members', 'dave'));
  b.set(doc(db, 'users', 'dave'), { email: email('dave'), name: 'dave', companyId: null });
  await assertSucceeds(b.commit());
});
test('admins can rename the company; members cannot', async () => {
  await seed();
  await assertFails(updateDoc(doc(ctx('bob'), 'companies', 'acme'), { name: 'Bob Co' }));
  await assertFails(updateDoc(doc(ctx('alice'), 'companies', 'acme'), { createdBy: 'bob' }));
  await assertSucceeds(updateDoc(doc(ctx('alice'), 'companies', 'acme'), { name: 'Acme Inc' }));
});

// ---------- Invite codes ----------
test('anyone signed in can look up one code, but only admins can list their company’s codes', async () => {
  await seed();
  await assertSucceeds(getDoc(doc(ctx('dave'), 'invites', 'ACME2345')));
  await assertFails(getDoc(doc(anon(), 'invites', 'ACME2345')));
  await assertFails(getDocs(collection(ctx('dave'), 'invites')));
  await assertFails(getDocs(query(collection(ctx('bob'), 'invites'), where('companyId', '==', 'acme'))));
  await assertFails(getDocs(query(collection(ctx('carol'), 'invites'), where('companyId', '==', 'acme'))));
  const qs = await assertSucceeds(getDocs(query(collection(ctx('alice'), 'invites'), where('companyId', '==', 'acme'))));
  if (qs.size !== 1 || qs.docs[0].id !== 'ACME2345') throw new Error('expected the one Acme code');
});
test('admins replace codes; members and outsiders cannot make or delete codes', async () => {
  await seed();
  const make = (db, code, cid = 'acme') => setDoc(doc(db, 'invites', code), { companyId: cid, createdAt: serverTimestamp() });
  await assertFails(make(ctx('bob'), 'BOBB2345'));
  await assertFails(make(ctx('carol'), 'CARL2345'));
  await assertFails(deleteDoc(doc(ctx('bob'), 'invites', 'ACME2345')));
  await assertFails(make(ctx('alice'), 'bad-code'));
  await assertFails(make(ctx('alice'), 'GLBX2345')); // taking another company's code would overwrite it
  const db = ctx('alice');
  const b = writeBatch(db);
  b.delete(doc(db, 'invites', 'ACME2345'));
  b.set(doc(db, 'invites', 'NEWC2345'), { companyId: 'acme', createdAt: serverTimestamp() });
  await assertSucceeds(b.commit());
  await assertFails(joinBatch(ctx('dave'), 'dave', 'acme', 'ACME2345').commit());
  await assertSucceeds(joinBatch(ctx('dave'), 'dave', 'acme', 'NEWC2345').commit());
});

// ---------- Trial and subscription ----------
async function ageCompany(cid, days) {
  await env.withSecurityRulesDisabled(async (c) => {
    await updateDoc(doc(c.firestore(), 'companies', cid), { createdAt: new Date(Date.now() - days * 86400000) });
  });
}
async function setBilling(cid, status) {
  await env.withSecurityRulesDisabled(async (c) => {
    await setDoc(doc(c.firestore(), 'billing', cid), { status, customerId: 'cus_test' });
  });
}
test('during the 14-day trial labels work; after it they are locked', async () => {
  await seed();
  await assertSucceeds(setDoc(doc(ctx('bob'), 'companies', 'acme', 'labels', 'l1'), label('bob')));
  await ageCompany('acme', 13);
  await assertSucceeds(getDocs(collection(ctx('bob'), 'companies', 'acme', 'labels')));
  await ageCompany('acme', 15);
  await assertFails(getDocs(collection(ctx('bob'), 'companies', 'acme', 'labels')));
  await assertFails(getDoc(doc(ctx('alice'), 'companies', 'acme', 'labels', 'l1')));
  await assertFails(setDoc(doc(ctx('bob'), 'companies', 'acme', 'labels', 'l2'), label('bob', 'x')));
  await assertFails(updateDoc(doc(ctx('bob'), 'companies', 'acme', 'labels', 'l1'),
    { name: 'n', updated: serverTimestamp(), updatedBy: 'bob', updatedByName: 'bob' }));
  // The team, the company and billing stay readable so people can see what to do.
  await assertSucceeds(getDoc(doc(ctx('bob'), 'companies', 'acme')));
  await assertSucceeds(getDocs(collection(ctx('bob'), 'companies', 'acme', 'members')));
});
test('an active, trialing or past-due subscription unlocks labels; ended ones do not', async () => {
  await seed();
  await ageCompany('acme', 30);
  for (const status of ['active', 'trialing', 'past_due']) {
    await setBilling('acme', status);
    await assertSucceeds(getDocs(collection(ctx('bob'), 'companies', 'acme', 'labels')));
  }
  await assertSucceeds(setDoc(doc(ctx('bob'), 'companies', 'acme', 'labels', 'l1'), label('bob')));
  for (const status of ['canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused']) {
    await setBilling('acme', status);
    await assertFails(getDocs(collection(ctx('bob'), 'companies', 'acme', 'labels')));
  }
});
test('nobody can grant themselves a subscription, and only members can see billing', async () => {
  await seed();
  await assertFails(setDoc(doc(ctx('alice'), 'billing', 'acme'), { status: 'active' }));
  await setBilling('acme', 'canceled');
  await assertFails(updateDoc(doc(ctx('alice'), 'billing', 'acme'), { status: 'active' }));
  await assertSucceeds(getDoc(doc(ctx('bob'), 'billing', 'acme')));
  await assertFails(getDoc(doc(ctx('carol'), 'billing', 'acme')));
  await assertFails(getDoc(doc(anon(), 'billing', 'acme')));
});
test('a company cannot be created with a backdated or future start date', async () => {
  const db = ctx('zed');
  const b = writeBatch(db);
  b.set(doc(db, 'companies', 'z'), { name: 'Z', createdBy: 'zed', createdAt: new Date(Date.now() + 365 * 86400000) });
  b.set(doc(db, 'companies', 'z', 'members', 'zed'), { email: email('zed'), name: 'zed', role: 'admin', joinedAt: serverTimestamp() });
  await assertFails(b.commit());
});

// ---------- Deleting accounts and companies ----------
test('people can delete their own profile, not anyone else\u2019s', async () => {
  await seed();
  await assertFails(deleteDoc(doc(ctx('bob'), 'users', 'alice')));
  await assertSucceeds(deleteDoc(doc(ctx('dave'), 'users', 'dave')));
});
test('only an admin can delete the company; members and outsiders cannot', async () => {
  await seed();
  await assertFails(deleteDoc(doc(ctx('bob'), 'companies', 'acme')));
  await assertFails(deleteDoc(doc(ctx('carol'), 'companies', 'acme')));
  await assertSucceeds(deleteDoc(doc(ctx('alice'), 'companies', 'acme')));
});
test('an admin can remove themselves only together with the company', async () => {
  await seed();
  await assertFails(deleteDoc(doc(ctx('alice'), 'companies', 'acme', 'members', 'alice')));
  const db = ctx('alice');
  // the app's sequence: others first, then the admin + company + profile together
  await assertSucceeds(deleteDoc(doc(db, 'companies', 'acme', 'members', 'bob')));
  const b = writeBatch(db);
  b.delete(doc(db, 'companies', 'acme', 'members', 'alice'));
  b.delete(doc(db, 'companies', 'acme'));
  b.set(doc(db, 'users', 'alice'), { email: email('alice'), name: 'alice', companyId: null });
  await assertSucceeds(b.commit());
});
test('a member cannot delete the company even in a batch with their own membership', async () => {
  await seed();
  const db = ctx('bob');
  const b = writeBatch(db);
  b.delete(doc(db, 'companies', 'acme', 'members', 'bob'));
  b.delete(doc(db, 'companies', 'acme'));
  await assertFails(b.commit());
});
