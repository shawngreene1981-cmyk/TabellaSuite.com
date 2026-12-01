// One-time clean-up before Tabella takes real money (ADMIN_KEY, from the ops page or a script).
// Nothing is deleted: every record moved is first copied to archive:<date>:<original key> in the same store.
//
// POST /ops/golive  { go: false }  -> the plan: what would be archived or changed (a dry run)
// POST /ops/golive  { go: true }   -> does it
//
// What it does (agreed with Shawn on 2026-12-01):
//  - archives sandbox online orders (test:true) and every "sold" mark, and puts those pieces back on sale
//  - archives the test malls' register sales, statement marks and plan records (not the demo mall's)
//  - archives the test shopper data: shopper records, points, offers, shopper sign-ins
//  - archives three test dealer shops (NorthpoleNick, Fortune Coochi, Shawn Greene): account, pieces, listings, booths
//  - clears sandbox Stripe accounts from the dealers and malls that stay, so they reconnect a real bank in live mode
import { isDemo, listing } from './app.js';

const TEST_SHOPS = ['NorthpoleNick', 'Fortune Coochi', 'Shawn Greene'];

async function all(st, prefix) {
  const out = []; let cursor;
  do { const l = await st.list({ prefix, cursor }); out.push(...l.keys.map(k => k.name)); cursor = l.list_complete ? null : l.cursor; } while (cursor);
  return out;
}
async function getJ(st, k) { try { return JSON.parse(await st.get(k) || 'null'); } catch (e) { return null; } }

export async function goLive(env, go) {
  const T = env.TABELLA, O = env.ORDERS, day = new Date().toISOString().slice(0, 10);
  const plan = { archive: [], changes: [], backOnSale: [] };
  const arch = (store, key) => plan.archive.push([store, key]);

  // Malls: which are test (everything but demo malls)
  const malls = [];
  for (const k of await all(T, 'mall:')) { const m = await getJ(T, k); if (m && m.id) malls.push(m); }
  const testMalls = malls.filter(m => !isDemo(m.email) && !m.demo);

  // 1. Online orders and sold marks
  for (const k of await all(O, 'order:')) { const o = await getJ(O, k); if (o && o.test !== false) arch('ORDERS', k); }
  for (const k of await all(O, 'sold:')) { arch('ORDERS', k); plan.backOnSale.push(k.slice(5)); }
  for (const k of await all(O, 'hold:')) arch('ORDERS', k);

  // 2. Test malls: register sales, statement marks, plan records, waiting card money
  for (const m of testMalls) {
    for (const k of await all(T, 'msale:' + m.id + ':')) {
      const s = await getJ(T, k); arch('TABELLA', k); if (s && s.id) arch('TABELLA', 'msaleix:' + s.id);
    }
    for (const p of ['mpaid:', 'msent:', 'mwait:']) for (const k of await all(T, p + m.id + ':')) arch('TABELLA', k);
    if (await T.get('mbill:' + m.id)) arch('TABELLA', 'mbill:' + m.id);
  }
  for (const k of await all(T, 'mbillcus:')) arch('TABELLA', k);
  for (const k of await all(T, 'billing:')) arch('TABELLA', k);

  // 3. Shopper test data
  for (const p of ['buyer:', 'buyeremail:', 'boffer:', 'doffer:', 'offer:', 'bsess:', 'blink:']) for (const k of await all(T, p)) arch('TABELLA', k);

  // 4. Test dealer shops, and payouts reset for the dealers that stay
  const users = {};
  for (const k of await all(T, 'user:')) { const u = await getJ(T, k); if (u) users[u.id] = k; }
  for (const k of await all(T, 'dealer:')) {
    const d = await getJ(T, k); if (!d || !d.id || isDemo(d.email)) continue;
    if (TEST_SHOPS.includes(d.name)) {
      arch('TABELLA', k); if (users[d.id]) arch('TABELLA', users[d.id]);
      for (const ik of await all(T, 'item:' + d.id + ':')) { const id = ik.split(':')[2]; arch('TABELLA', ik); arch('TABELLA', 'itemix:' + id); if (await T.get('pub:' + id) !== null) arch('TABELLA', 'pub:' + id); }
      if (d.mall && d.mall.id) arch('TABELLA', 'booth:' + d.mall.id + ':' + d.id);
      for (const ek of await all(T, 'exp:' + d.id)) arch('TABELLA', ek);
    } else if (d.stripeAccount) plan.changes.push({ kind: 'dealer', key: k, name: d.name, what: 'clear sandbox Stripe account ' + d.stripeAccount });
  }
  for (const m of testMalls) {
    if (m.stripeAccount || m.terminal) plan.changes.push({ kind: 'mall', key: 'mall:' + m.id, name: m.name, what: 'clear sandbox Stripe account' + (m.terminal ? ' and test card reader' : '') });
  }
  // debts recorded against sandbox accounts
  for (const k of await all(T, 'debt:')) arch('TABELLA', k);

  if (!go) return { dryRun: true, archive: plan.archive.length, byKind: count(plan.archive), changes: plan.changes, backOnSale: plan.backOnSale };

  // Do it: put pieces back on sale first (they read the sold marks), then copy + remove, then reset payouts.
  for (const id of plan.backOnSale) {
    const did = await T.get('itemix:' + id);
    if (did) {
      const ik = 'item:' + did + ':' + id, it = await getJ(T, ik), d = await getJ(T, 'dealer:' + did);
      if (it && it.status === 'sold') {
        await T.put('archive:' + day + ':' + ik, JSON.stringify(it));
        it.status = 'available'; delete it.soldAt; delete it.order; delete it.shippedAt; delete it.tracking;
        it.notes = ((it.notes || '') + ' Back on sale ' + day + ' (sandbox test order archived).').trim().slice(0, 600);
        await T.put(ik, JSON.stringify(it));
        if (d && !TEST_SHOPS.includes(d.name)) await listing(env, d, it);
      }
    }
  }
  let moved = 0;
  for (const [store, key] of plan.archive) {
    const st = env[store], r = await st.getWithMetadata(key, /^(img|rcpt):/.test(key) ? 'arrayBuffer' : 'text');
    if (r.value == null) continue;
    await st.put('archive:' + day + ':' + key, r.value, r.metadata ? { metadata: r.metadata } : undefined);
    await st.delete(key); moved++;
  }
  for (const c of plan.changes) {
    const rec = await getJ(T, c.key); if (!rec) continue;
    await T.put('archive:' + day + ':' + c.key, JSON.stringify(rec));
    rec.sandbox = { stripeAccount: rec.stripeAccount, terminal: rec.terminal, payoutsReady: rec.payoutsReady, at: Date.now() };
    delete rec.stripeAccount; delete rec.terminal; delete rec.payoutsReady;
    await T.put(c.key, JSON.stringify(rec));
    if (c.kind === 'dealer') for (const ik of await all(T, 'item:' + rec.id + ':')) { const it = await getJ(T, ik); if (it) await listing(env, rec, it); }
  }
  return { done: true, moved, changed: plan.changes.length, backOnSale: plan.backOnSale.length };
}
function count(list) { const c = {}; list.forEach(([s, k]) => { const p = s + ' ' + k.split(':')[0]; c[p] = (c[p] || 0) + 1; }); return c; }
