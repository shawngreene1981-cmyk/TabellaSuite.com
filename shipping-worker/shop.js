// Tabella online shop: prices and box sizes come from the published catalog (tabellasuite.com/shop/items.json),
// never from the shopper's browser. Shipping is quoted live through Shippo; payment goes through Stripe (stripe.js).
//
// Needs:
//   ORDERS            KV namespace binding (holds and sold flags, order records). See wrangler.toml.
//   SHIP_FROM         secret, JSON: {"name":"…","street1":"…","city":"…","state":"MO","zip":"…","phone":"…"}
//                     Kept as a secret so the ship-from address never appears on the website.
//   SHIPPO_API_KEY, STRIPE_SECRET_KEY (already set)
//   CATALOG_URL       optional; defaults to https://tabellasuite.com/shop/items.json

import { mallAccountFor } from './mall.js';
import { offerForCheckout, offerOrderStarted, offerCheckoutEnded } from './offers.js';
import { pickupPaid } from './mall.js';
import { usePoints, returnPoints, earnPoints, refundPoints, REWARD_CENTS } from './points.js';
import { buildOrder, createCheckoutSession, stripeMode, stripeApi } from './stripe.js';
import { dealerListings, dealerItem, markDealerItemSold, markDealerItemAvailable, payoutsOk, shantiquesMoved, ITEM_ID, ways } from './app.js';
import { sendEmail, buyerReceipt, dealerAlert, opsEmail } from './mail.js';

const HOLD_SECONDS = 35 * 60; // Stripe checkout pages last 30 minutes minimum; hold a little longer.

export async function handleShop(request, env, url, json, cors, shippoFetch) {
  const p = url.pathname;
  if (!p.startsWith('/shop/')) return null;
  try {
    if (p === '/shop/catalog' && request.method === 'GET') {
      // Public catalog: Shantiques' published list plus every dealer-app listing. No Stripe accounts or addresses.
      const cat = await catalog(env);
      const live = (await dealerListings(env)).map(i => Object.assign(i, { photo: url.origin + i.photo }));
      const dealers = {};
      Object.keys(cat.dealers || {}).forEach(k => { dealers[k] = { name: cat.dealers[k].name }; });
      live.forEach(i => { dealers[i.dealer] = { name: i.dealerName }; });
      // Once Shantiques has moved into the app, its old published list steps aside so nothing shows twice.
      const moved = await shantiquesMoved(env), liveIds = new Set(live.map(i => i.id));
      let staticList = moved.done ? [] : (cat.items || []).filter(i => !liveIds.has(i.id));
      if (moved.started && !moved.done) staticList = (await Promise.all(staticList.map(async i => (await env.TABELLA.get('itemix:' + i.id)) ? null : i))).filter(Boolean);
      const statics = staticList.map(i => { const o = Object.assign({}, i, { photo: 'https://tabellasuite.com/shop/' + i.photo, dealerName: (cat.dealers[i.dealer] || {}).name }); delete o.weightLb; delete o.box; return o; });
      return new Response(JSON.stringify({ dealers, items: statics.concat(live) }), { headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'public, max-age=30' }, cors) });
    }
    if (p === '/shop/status' && request.method === 'GET') {
      if (!env.ORDERS) return json({ sold: [], held: [], note: 'ORDERS store not set up' }, 200, cors);
      const [sold, held] = await Promise.all([keys(env, 'sold:'), keys(env, 'hold:')]);
      return json({ sold, held }, 200, cors);
    }
    if (p === '/shop/quote' && request.method === 'POST') {
      const b = await body(request);
      const cat = await catalog(env);
      const pick = await pickItems(env, cat, b.items, b.method === 'pickup' ? 'pickup' : 'ship');
      if (pick.error) return json({ error: pick.error }, 400, cors);
      // Buying at an accepted offer's price (offers.js): the signed-in shopper who made it, that one piece only.
      let offer = null;
      try { offer = await withOffer(env, request, b, pick); } catch (e) { return json({ error: e.message }, e.status || 400, cors); }
      // Pickup at the mall: no shipping to quote.
      if (b.method === 'pickup') return json({ rates: [], pickup: publicPickup(pick.pickup), items: pick.items.map(publicItem), subtotal: pick.items.reduce((t, i) => t + i.price, 0), taxAtCheckout: taxOn(env) }, 200, cors);
      const to = checkAddress(b.to);
      if (to.error) return json({ error: to.error }, 400, cors);
      const from = pick.items[0].shipFrom || shipFrom(env);
      if (!from) return json({ error: 'The shop’s ship-from address is not set up yet (SHIP_FROM).' }, 500, cors);
      const q = await shippoFetch('/shipments/', 'POST', {
        address_from: from, address_to: to.addr, async: false,
        parcels: pick.items.map(it => ({ length: String(it.box[0]), width: String(it.box[1]), height: String(it.box[2]), distance_unit: 'in', weight: String(it.weightLb), mass_unit: 'lb' }))
      });
      const rates = (q.rates || []).map(r => ({ id: r.object_id, carrier: r.provider, service: r.servicelevel && r.servicelevel.name, amount: Number(r.amount), days: r.estimated_days == null ? null : r.estimated_days }))
        .filter(r => isFinite(r.amount) && r.amount > 0).sort((a, c) => a.amount - c.amount).slice(0, 6);
      if (!rates.length) return json({ error: 'No shipping options came back for that address. Check the address and try again.', notes: (q.messages || []).map(m => m.text) }, 400, cors);
      return json({ rates, items: pick.items.map(publicItem), subtotal: pick.items.reduce((t, i) => t + i.price, 0), taxAtCheckout: taxOn(env) }, 200, cors);
    }
    if (p === '/shop/checkout' && request.method === 'POST') {
      if (!env.ORDERS) return json({ error: 'The ORDERS store is not set up yet.' }, 500, cors);
      if (stripeMode(env) === 'live' && String(env.ALLOW_LIVE_PAYMENTS).toLowerCase() !== 'true') return json({ error: 'The shop is not open for real payments yet.' }, 403, cors);
      const b = await body(request);
      const cat = await catalog(env);
      const pickupMode = b.method === 'pickup';
      const pick = await pickItems(env, cat, b.items, pickupMode ? 'pickup' : 'ship');
      if (pick.error) return json({ error: pick.error }, 400, cors);
      // Buying at an accepted offer's price (offers.js): the signed-in shopper who made it, that one piece only.
      let offer = null;
      try { offer = await withOffer(env, request, b, pick); } catch (e) { return json({ error: e.message }, e.status || 400, cors); }
      let to, rate = null, ship = 0;
      if (pickupMode) {
        // Picked up at the mall: the sale happens at the mall, so sales tax is figured for the mall's address.
        const nm = String(b.name || '').trim().slice(0, 80);
        if (!nm) return json({ error: 'Enter the name the mall should ask for at pickup.' }, 400, cors);
        to = { addr: Object.assign({ country: 'US' }, pick.pickup.address, { name: nm }) };
      } else {
        to = checkAddress(b.to);
        if (to.error) return json({ error: to.error }, 400, cors);
        if (!/^[a-f0-9]{32}$/.test(String(b.rateId || ''))) return json({ error: 'Pick a shipping option first.' }, 400, cors);
        // Shipping price comes from Shippo, not the browser.
        rate = await shippoFetch('/rates/' + b.rateId, 'GET');
        ship = Number(rate.amount);
        if (!isFinite(ship) || ship <= 0) return json({ error: 'That shipping option has expired. Get shipping again.' }, 400, cors);
      }
      const email = String(b.email || '').trim().slice(0, 120);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: pickupMode ? 'Enter your email so we can send your pickup code.' : 'Enter your email so we can send tracking.' }, 400, cors);

      // Points: 200 take $5 off an order of $10 or more (points.js). Checked now, taken once the order is held.
      const itemsCents = Math.round(pick.items.reduce((t, i) => t + i.price, 0) * 100);
      let disc = 0;
      if (b.usePoints) { try { await usePoints(env, request, itemsCents, null, true); disc = REWARD_CENTS; } catch (e) { return json({ error: e.message }, e.status || 400, cors); } }
      // Sales tax by where the order ships (Stripe Tax applies Missouri's origin rule for in-state orders).
      // A points discount lowers the price that's taxed: it comes off the priciest piece for the tax math.
      const taxItems = pick.items.map(i => Object.assign({}, i));
      if (disc) { const top = taxItems.reduce((a, c) => c.price > a.price ? c : a); top.price = Math.max(0, top.price - disc / 100); }
      const from = pickupMode ? to.addr : (pick.items[0].shipFrom || shipFrom(env));
      // A dealer in a Tabella mall: the mall gets 4% of the item price (out of the 9% commission).
      const malls = await Promise.all(pick.items.map(it => mallAccountFor(env, it.dealer).catch(() => undefined)));
      const orderItems = pick.items.map((it, i) => ({ name: it.title + ' (' + it.id + ')', price: it.price, dealerAccount: it.account || dealerAccount(cat, it), mallAccount: malls[i] }));
      let tax = null;
      if (taxOn(env)) {
        try {
          // The card processing charge is part of the taxable sale (attorney, Dec 7, 2026). It depends on the total,
          // so: tax the goods and shipping, work out the charge, then tax again with the charge included.
          tax = await taxCalc(env, taxItems, ship, to.addr, from);
          const est = buildOrder({ items: orderItems, shipping: ship, taxCents: tax.cents, discountCents: disc });
          if (!est.error) tax = await taxCalc(env, taxItems, ship, to.addr, from, Math.round(est.breakdown.cardProcessing * 100));
        }
        catch (e) { return json({ error: 'We could not work out sales tax for that address. Check the address and try again.' }, 400, cors); }
      }
      const order = buildOrder({ items: orderItems, shipping: ship, taxCents: tax ? tax.cents : 0, discountCents: disc });
      if (order.error) return json({ error: order.error }, 400, cors);

      // Hold each item so two people can't buy the same one-of-a-kind piece.
      const ref = 'o_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      for (const it of pick.items) {
        const h = await env.ORDERS.get('hold:' + it.id);
        if (await env.ORDERS.get('sold:' + it.id) || (h && !(offer && h === 'offer:' + offer.id))) return json({ error: it.title + ' was just bought or is in someone’s checkout. Remove it and try again.' }, 409, cors);
      }
      await Promise.all(pick.items.map(it => env.ORDERS.put('hold:' + it.id, ref, { expirationTtl: HOLD_SECONDS })));
      let pointsUsed = null, coupon = null;
      if (disc) {
        try {
          pointsUsed = await usePoints(env, request, itemsCents, ref);
          coupon = await stripeApi(env, 'POST', '/coupons', { amount_off: String(disc), currency: 'usd', duration: 'once', max_redemptions: '1', name: 'Tabella points: $5 off' }, 'cp-' + ref);
        } catch (e) {
          await Promise.all(pick.items.map(it => env.ORDERS.delete('hold:' + it.id)));
          if (pointsUsed) await returnPoints(env, { ref, pointsUsed }, 'Points back: checkout didn\u2019t start');
          return json({ error: e.message }, e.status || 400, cors);
        }
      }

      const site = String(env.SITE_URL || 'https://tabellasuite.com').replace(/\/$/, '');
      let session;
      try {
        session = await createCheckoutSession(env, order, {
          success_url: site + '/shop/thanks.html?order=' + ref,
          cancel_url: site + '/shop/?canceled=' + ref,
          customer_email: email,
          expires_at: String(Math.floor(Date.now() / 1000) + 31 * 60),
          'metadata[order]': ref,
          'metadata[items]': pick.items.map(i => i.id).join(','),
          'payment_intent_data[metadata][order]': ref,
          ...(coupon ? { 'discounts[0][coupon]': coupon.id } : {})
        });
      } catch (e) {
        await Promise.all(pick.items.map(it => env.ORDERS.delete('hold:' + it.id)));
        if (pointsUsed) await returnPoints(env, { ref, pointsUsed }, 'Points back: checkout didn\u2019t start');
        if (offer) await offerCheckoutEnded(env, offer.id, offer.item);
        throw e;
      }
      if (offer) await offerOrderStarted(env, offer, ref);
      await env.ORDERS.put('order:' + ref, JSON.stringify({ ref, status: 'checkout', created: Date.now(), session: session.id, offer: offer ? offer.id : undefined, pointsUsed: pointsUsed || undefined,
        items: pick.items.map(i => ({ id: i.id, title: i.title, price: i.price, dealer: i.dealer, booth: i.pickup ? i.pickup.booth : undefined })),
        shipTo: pickupMode ? { name: to.addr.name } : to.addr, email, tax: tax ? { cents: tax.cents, calc: tax.id } : null,
        pickup: pickupMode ? { mall: pick.pickup.mall, name: pick.pickup.name, city: pick.pickup.city, booth: pick.pickup.booth, address: pick.pickup.address, code: pickupCode() } : undefined,
        shipping: pickupMode ? null : { rateId: b.rateId, amount: ship, carrier: rate.provider, service: rate.servicelevel && rate.servicelevel.name, token: rate.servicelevel && rate.servicelevel.token }, breakdown: order.breakdown }), { expirationTtl: 60 * 60 * 24 * 400 });
      return json({ url: session.url, order: ref, breakdown: order.breakdown, testMode: stripeMode(env) === 'test' }, 200, cors);
    }
    if (p === '/shop/order' && request.method === 'GET') {
      // Shopper's own confirmation page. Shows only what they bought, never the address or email.
      const ref = url.searchParams.get('ref') || '';
      if (!env.ORDERS || !/^o_[a-z0-9]+$/.test(ref)) return json({ error: 'Order not found.' }, 404, cors);
      const o = JSON.parse(await env.ORDERS.get('order:' + ref) || 'null');
      if (!o) return json({ error: 'Order not found.' }, 404, cors);
      return json({ ref, status: o.status, items: o.items.map(i => ({ id: i.id, title: i.title, price: i.price })), shipping: o.shipping && { amount: o.shipping.amount, carrier: o.shipping.carrier, service: o.shipping.service }, tax: o.breakdown && o.breakdown.tax, cardProcessing: o.breakdown && o.breakdown.cardProcessing, total: o.breakdown && o.breakdown.total, refunded: o.status === 'refunded',
        discount: o.breakdown && o.breakdown.discount || 0, pointsEarned: o.pointsEarned && !o.pointsEarned.reversed ? o.pointsEarned.points : 0,
        pickup: o.pickup && o.status === 'paid' ? { name: o.pickup.name, address: o.pickup.address, code: o.pickup.code, pickedUpAt: o.pickup.pickedUpAt || null } : o.pickup ? { name: o.pickup.name } : null }, 200, cors);
    }
    return json({ error: 'Not found' }, 404, cors);
  } catch (e) {
    return json({ error: e.message || 'Something went wrong.' }, e.status || 502, cors);
  }
}

// Called from the Stripe webhook after payment (or when a checkout page expires).
export async function shopAfterPayment(env, session, paid) {
  if (!env.ORDERS || !session.metadata || !session.metadata.order) return;
  const ref = session.metadata.order;
  const ids = String(session.metadata.items || '').split(',').filter(Boolean);
  const o = JSON.parse(await env.ORDERS.get('order:' + ref) || 'null');
  if (paid) {
    await Promise.all(ids.map(id => env.ORDERS.put('sold:' + id, ref)));
    await Promise.all(ids.map(id => markDealerItemSold(env, id, ref)));
    if (o && o.pickup) await pickupPaid(env, o);
    if (o) await earnPoints(env, o).catch(() => null);
    if (o) {
      o.status = 'paid'; o.paidAt = o.paidAt || Date.now(); o.paymentIntent = session.payment_intent;
      // Record the sale with Stripe Tax so it shows in the tax reports used for filing.
      if (o.tax && o.tax.calc && !o.tax.tx) {
        try { const t = await stripeApi(env, 'POST', '/tax/transactions/create_from_calculation', { calculation: o.tax.calc, reference: ref }, 'taxtx-' + ref); o.tax.tx = t.id; }
        catch (e) { o.tax.error = String(e.message).slice(0, 200); }
      }
      if (!o.emailed) {
        // One email to the buyer, one to the shop. Stripe can resend the same event, so this runs once per order.
        const x = ids.length ? await dealerItem(env, ids[0]) : null;
        const shop = x ? x.dealer.name : 'Shantiques', to = x ? x.dealer.email : opsEmail(env);
        o.test = stripeMode(env) === 'test';
        const r1 = o.email ? await sendEmail(env, Object.assign({ to: o.email }, buyerReceipt(o, shop))) : { skipped: 'no buyer email' };
        const r2 = await sendEmail(env, Object.assign({ to, bcc: to === opsEmail(env) ? undefined : opsEmail(env) }, dealerAlert(o, shop)));
        o.emails = { buyer: r1, dealer: r2 };
        if (!r1.skipped && !r2.skipped) o.emailed = true;
      }
      await env.ORDERS.put('order:' + ref, JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 400 });
    }
  } else {
    if (o && o.status === 'checkout') { o.status = 'expired'; await returnPoints(env, o, 'Points back: checkout not finished').catch(() => null); await env.ORDERS.put('order:' + ref, JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 30 }); }
  }
  await Promise.all(ids.map(async id => { if ((await env.ORDERS.get('hold:' + id)) === ref) await env.ORDERS.delete('hold:' + id); }));
  if (o && o.offer && o.status !== 'paid') for (const id of ids) await offerCheckoutEnded(env, o.offer, id);
}

// After a refund in the Stripe Dashboard (see stripe.js). Full refund: items back on sale and the tax record reversed.
export async function shopAfterRefund(env, ref, charge, full, out) {
  const o = ref && env.ORDERS ? JSON.parse(await env.ORDERS.get('order:' + ref) || 'null') : null;
  if (o && full && o.status !== 'refunded') {
    o.status = 'refunded'; o.refundedAt = Date.now();
    await refundPoints(env, o).catch(() => null);
    for (const it of o.items) { if ((await env.ORDERS.get('sold:' + it.id)) === ref) await env.ORDERS.delete('sold:' + it.id); await markDealerItemAvailable(env, it.id, ref); }
    if (o.tax && o.tax.tx && !o.tax.reversal) {
      try { const r = await stripeApi(env, 'POST', '/tax/transactions/create_reversal', { mode: 'full', original_transaction: o.tax.tx, reference: ref + '-refund' }, 'taxrev-' + ref); o.tax.reversal = r.id; }
      catch (e) { out.problems.push('tax: ' + e.message); }
    }
    await env.ORDERS.put('order:' + ref, JSON.stringify(o), { expirationTtl: 60 * 60 * 24 * 400 });
  }
  const amt = '$' + ((charge.amount_refunded || 0) / 100).toFixed(2);
  const lines = [full ? 'Full refund of ' + amt + ' on order ' + (ref || charge.id) + '.' : 'Partial refund of ' + amt + ' on order ' + (ref || charge.id) + '. Partial refunds are not settled automatically: take the right amount back from the dealer in Stripe (Connect > the dealer > Transfers > Reverse) if needed.',
    full ? (o ? 'The items are back on sale and ' + out.reversed.length + ' payout(s) were taken back.' : 'No Tabella order matched, so only the payouts were taken back.') : '',
    o && o.label && o.label.url ? 'A shipping label was bought for this order. If it was not used, void it in Shippo to get the postage back.' : '',
    out.problems.length ? 'Needs a look: ' + out.problems.join('; ') : ''].filter(Boolean);
  await sendEmail(env, { to: opsEmail(env), subject: (stripeMode(env) === 'test' ? '[Test] ' : '') + 'Refund: ' + (ref || charge.id), html: '<p>' + lines.map(l => l.replace(/[<>&]/g, '')).join('</p><p>') + '</p>', text: lines.join('\n\n') }).catch(() => null);
}

// ---------- sales tax (Stripe Tax) ----------
// Switched on with TAX_ENABLED = "true" (wrangler.toml) once Tabella is registered and the registration is added in Stripe.
function taxOn(env) { return String(env.TAX_ENABLED).toLowerCase() === 'true'; }
async function taxCalc(env, items, ship, to, from, feeCents) {
  const f = { currency: 'usd', 'customer_details[address_source]': 'shipping',
    'customer_details[address][line1]': to.street1, 'customer_details[address][line2]': to.street2, 'customer_details[address][city]': to.city,
    'customer_details[address][state]': to.state, 'customer_details[address][postal_code]': to.zip, 'customer_details[address][country]': 'US',
    'shipping_cost[amount]': String(Math.round(ship * 100)), 'shipping_cost[tax_behavior]': 'exclusive' };
  items.forEach((it, i) => {
    f['line_items[' + i + '][amount]'] = String(Math.round(it.price * 100)); f['line_items[' + i + '][reference]'] = it.id;
    f['line_items[' + i + '][tax_code]'] = 'txcd_99999999'; f['line_items[' + i + '][tax_behavior]'] = 'exclusive';
  });
  if (feeCents > 0) { const n = items.length; f['line_items[' + n + '][amount]'] = String(feeCents); f['line_items[' + n + '][reference]'] = 'card-processing';
    f['line_items[' + n + '][tax_code]'] = 'txcd_99999999'; f['line_items[' + n + '][tax_behavior]'] = 'exclusive'; }
  if (from && from.zip) Object.assign(f, { 'ship_from_details[address][line1]': from.street1, 'ship_from_details[address][city]': from.city,
    'ship_from_details[address][state]': from.state, 'ship_from_details[address][postal_code]': from.zip, 'ship_from_details[address][country]': 'US' });
  const c = await stripeApi(env, 'POST', '/tax/calculations', f);
  return { id: c.id, cents: Number(c.tax_amount_exclusive) || 0 };
}

// ---------- helpers ----------
let CAT = null, CAT_AT = 0;
async function catalog(env) {
  if (CAT && Date.now() - CAT_AT < 60000) return CAT;
  const u = env.CATALOG_URL || 'https://tabellasuite.com/shop/items.json';
  const r = await fetch(u, { cf: { cacheTtl: 60 } });
  if (!r.ok) { const e = new Error('The shop catalog could not be loaded.'); e.status = 502; throw e; }
  CAT = await r.json(); CAT_AT = Date.now();
  return CAT;
}
// method: 'ship' (default) or 'pickup' (every piece at the same Tabella mall, collected at its counter).
async function pickItems(env, cat, ids, method) {
  const pickup = method === 'pickup';
  if (!Array.isArray(ids) || !ids.length) return { error: 'Your cart is empty.' };
  if (ids.length > 10) return { error: 'Up to 10 items per order.' };
  const uniq = [...new Set(ids.map(String))], out = [];
  for (const id of uniq) {
    let it;
    const x = ITEM_ID.test(id) ? await dealerItem(env, id) : null;
    if (x || /^T[0-9A-Z]{6}$/.test(id)) {
      // Dealer-app item: everything comes from the server record, never the browser.
      if (!x || x.item.status !== 'available' || !x.item.online || !(x.item.price > 0)) return { error: 'An item in your cart is no longer listed.' };
      const d = x.dealer, w = await ways(env, d, x.item);
      if (pickup && !w.pickup) return { error: x.item.title + ' can\u2019t be picked up at a mall. Choose shipping.' };
      if (!pickup && !w.ships) return { error: x.item.title + (w.pickup ? ' is pickup only, at ' + w.pickup.name + '.' : ' can\u2019t ship yet.') };
      it = { id, title: x.item.title, price: x.item.price, dealer: d.id, shippable: w.ships, pickup: w.pickup, weightLb: x.item.weightLb, box: x.item.box, account: d.stripeAccount, shipFrom: d.shipFrom ? Object.assign({ country: 'US', name: d.name }, d.shipFrom) : null };
    } else {
      it = (cat.items || []).find(x => x.id === id);
      if (!it) return { error: 'An item in your cart is no longer listed.' };
    }
    if (pickup && !it.pickup) return { error: it.title + ' can\u2019t be picked up at a mall. Choose shipping.' };
    if (!pickup && !it.shippable) return { error: it.title + ' can’t ship yet.' };
    if (env.ORDERS && await env.ORDERS.get('sold:' + id)) return { error: it.title + ' has sold.' };
    out.push(it);
  }
  const dealers = new Set(out.map(i => i.dealer));
  if (dealers.size > 1) return { error: 'For now, each order can hold items from one shop.' };
  if (pickup && new Set(out.map(i => i.pickup.mall)).size > 1) return { error: 'Pickup pieces need to be at the same mall.' };
  return { items: out, pickup: pickup ? out[0].pickup : null };
}
async function withOffer(env, request, b, pick) {
  if (!b.offer) return null;
  const o = await offerForCheckout(env, request, b.offer, pick.items.map(i => i.id));
  pick.items[0].price = o.agreed / 100;
  return o;
}
function publicPickup(p) { return p ? { name: p.name, city: p.city, booth: p.booth } : null; }
function pickupCode() { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let c = ''; const r = crypto.getRandomValues(new Uint8Array(6)); for (const x of r) c += a[x % a.length]; return c; }
function dealerAccount(cat, it) { const d = (cat.dealers || {})[it.dealer]; return d && d.account; }
function publicItem(i) { return { id: i.id, title: i.title, price: i.price }; }
function shipFrom(env) { try { const a = JSON.parse(env.SHIP_FROM || ''); return a && a.zip ? Object.assign({ country: 'US' }, a) : null; } catch (e) { return null; } }
function checkAddress(a) {
  if (!a || typeof a !== 'object') return { error: 'Enter a shipping address.' };
  const out = { country: 'US' };
  for (const f of ['name', 'street1', 'street2', 'city', 'state', 'zip']) if (a[f] != null && String(a[f]).trim()) out[f] = String(a[f]).trim().slice(0, 80);
  for (const f of ['name', 'street1', 'city', 'state', 'zip']) if (!out[f]) return { error: 'The address needs ' + ({ street1: 'a street', zip: 'a ZIP code' }[f] || 'a ' + f) + '.' };
  if (!/^\d{5}(-\d{4})?$/.test(out.zip)) return { error: 'The ZIP code looks wrong.' };
  if (!/^[A-Za-z]{2}$/.test(out.state)) return { error: 'Use the two-letter state code, like MO.' };
  out.state = out.state.toUpperCase();
  return { addr: out };
}
async function keys(env, prefix) { const l = await env.ORDERS.list({ prefix }); return l.keys.map(k => k.name.slice(prefix.length)); }
async function body(request) { try { return await request.json(); } catch (e) { return {}; } }
