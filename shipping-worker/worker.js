// Tabella shipping service (Cloudflare Worker).
// Holds the Shippo and Stripe keys on the server. Answers shipping rate requests and runs Tabella payments (see stripe.js).
//
// Secrets and settings (set in the Cloudflare dashboard, never in this file):
//   SHIPPO_API_KEY   required. Use the shippo_test_... key while testing.
//   ALLOWED_ORIGINS  optional. Comma-separated sites allowed to call this service.
//   SHOW_TEST_PAGE   optional. "true" shows a small test form at "/". Turn it off before using a live key.

import { handleStripe, stripeMode } from './stripe.js';
import { handleShop } from './shop.js';
import { handleApp } from './app.js';
import { handleMall, autoStatements } from './mall.js';
import { handleOffers } from './offers.js';
import { handleTrips, auth as adminAuth } from './trips.js';
import { billingDaily, opsList, opsSetOff } from './billing.js';
import { handleWaitlist } from './waitlist.js';
import { goLive } from './golive.js';
import { handleExpenses } from './expenses.js';
import { handlePlaces } from './places.js';

const SHIPPO = 'https://api.goshippo.com';
const DEFAULT_ORIGINS = 'https://tabellasuite.com,https://www.tabellasuite.com';

export default {
  // Daily timer (wrangler.toml [triggers]): malls' automatic monthly dealer statements, and the billing check
  // (booth counts, card and payment reminders; it never turns a mall off).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(autoStatements(env).then(r => console.log('auto statements', JSON.stringify(r))));
    ctx.waitUntil(billingDaily(env).then(r => console.log('billing', JSON.stringify(r))));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (url.pathname === '/health') {
      return json({ ok: true, key: env.SHIPPO_API_KEY ? (isTestKey(env) ? 'test' : 'live') : 'missing', stripe: stripeMode(env) }, 200, cors);
    }

    const paid = await handleStripe(request, env, url, json, cors);
    if (paid) return paid;

    const offers = await handleOffers(request, env, url, json, cors);
    if (offers) return offers;

    // Tabella's own ops page: every mall's plan, and pausing a mall by hand (ADMIN_KEY).
    if (url.pathname.startsWith('/ops/billing')) {
      try {
        await adminAuth(request, env);
        if (url.pathname === '/ops/billing' && request.method === 'GET') return json({ malls: await opsList(env) }, 200, cors);
        const om = url.pathname.match(/^\/ops\/billing\/(m[a-z0-9]{10})$/);
        if (om && request.method === 'POST') return json(await opsSetOff(env, om[1], await request.json().catch(() => ({}))), 200, cors);
        return json({ error: 'Not found' }, 404, cors);
      } catch (e) { return json({ error: e.message }, e.status || 500, cors); }
    }

    // Private backup for Tabella's ops page (ADMIN_KEY): one page of a store at a time, so each call stays small.
    // GET /ops/export?store=TABELLA|ORDERS&cursor=...  -> { items: [{ k, v | b64, md, exp }], cursor }
    if (url.pathname === '/ops/export' && request.method === 'GET') {
      try {
        await adminAuth(request, env);
        const name = url.searchParams.get('store') === 'ORDERS' ? 'ORDERS' : 'TABELLA', st = env[name];
        if (!st) return json({ error: name + ' is not set up.' }, 500, cors);
        const l = await st.list({ cursor: url.searchParams.get('cursor') || undefined, limit: 200 });
        const items = [];
        for (const k of l.keys) {
          const binary = /^(img|rcpt):/.test(k.name);
          const r = await st.getWithMetadata(k.name, binary ? 'arrayBuffer' : 'text');
          if (r.value == null) continue;
          const it = { k: k.name, md: r.metadata || undefined, exp: k.expiration || undefined };
          if (binary) { let s = ''; const u = new Uint8Array(r.value); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); it.b64 = btoa(s); }
          else it.v = r.value;
          items.push(it);
        }
        return json({ store: name, items, cursor: l.list_complete ? null : l.cursor }, 200, cors);
      } catch (e) { return json({ error: e.message }, e.status || 500, cors); }
    }

    if (url.pathname === '/ops/golive' && request.method === 'POST') {
      try { await adminAuth(request, env); const b = await request.json().catch(() => ({})); return json(await goLive(env, b.go === true), 200, cors); }
      catch (e) { return json({ error: e.message }, e.status || 500, cors); }
    }

    const ex = await handleExpenses(request, env, url, json, cors);
    if (ex) return ex;

    const wl = await handleWaitlist(request, env, url, json, cors);
    if (wl) return wl;

    const mall = await handleMall(request, env, url, json, cors);
    if (mall) return mall;

    const app = await handleApp(request, env, url, json, cors, (path, method, body) => shippo(env, path, method, body));
    if (app) return app;

    const places = await handlePlaces(request, env, url, json, cors);
    if (places) return places;

    const trip = await handleTrips(request, env, url, json, cors);
    if (trip) return trip;

    const shop = await handleShop(request, env, url, json, cors, (path, method, body) => shippo(env, path, method, body));
    if (shop) return shop;

    if (url.pathname === '/' && request.method === 'GET') {
      if (String(env.SHOW_TEST_PAGE).toLowerCase() !== 'true' || stripeMode(env) === 'live') return new Response('Tabella shipping service', { headers: cors });
      return new Response(TEST_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    if (url.pathname === '/rates' && request.method === 'POST') {
      if (!env.SHIPPO_API_KEY) return json({ error: 'The SHIPPO_API_KEY secret is not set.' }, 500, cors);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'Send JSON.' }, 400, cors); }
      const problem = checkRateRequest(body);
      if (problem) return json({ error: problem }, 400, cors);
      try {
        const rates = await getRates(env, body);
        return json({ testMode: isTestKey(env), rates }, 200, cors);
      } catch (e) {
        return json({ error: e.message || 'Shippo request failed.' }, 502, cors);
      }
    }

    return json({ error: 'Not found' }, 404, cors);
  }
};

async function shippo(env, path, method, body) {
  if (!env.SHIPPO_API_KEY) { const e = new Error('The SHIPPO_API_KEY secret is not set.'); e.status = 500; throw e; }
  const res = await fetch(SHIPPO + path, { method, headers: { 'Authorization': 'ShippoToken ' + env.SHIPPO_API_KEY, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error('Shippo said: ' + ((data && (data.detail || (data.messages && data.messages.map(m => m.text).join(' ')))) || res.status)); e.status = 502; throw e; }
  return data;
}

function isTestKey(env) { return String(env.SHIPPO_API_KEY || '').startsWith('shippo_test_'); }

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map(s => s.trim()).filter(Boolean);
  const h = { 'Access-Control-Allow-Methods': 'POST, GET, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, Stripe-Signature', 'Vary': 'Origin' };
  if (allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: Object.assign({ 'content-type': 'application/json' }, headers || {}) });
}

const ADDRESS_FIELDS = ['name', 'street1', 'city', 'state', 'zip'];

function checkRateRequest(b) {
  if (!b || typeof b !== 'object') return 'Missing request body.';
  for (const side of ['from', 'to']) {
    const a = b[side];
    if (!a || typeof a !== 'object') return 'Missing "' + side + '" address.';
    for (const f of ADDRESS_FIELDS) if (!String(a[f] || '').trim()) return 'The "' + side + '" address needs ' + f + '.';
    if (!/^\d{5}(-\d{4})?$/.test(String(a.zip).trim())) return 'The "' + side + '" ZIP code looks wrong.';
  }
  const p = b.parcel;
  if (!p || typeof p !== 'object') return 'Missing parcel.';
  for (const f of ['length', 'width', 'height', 'weight']) {
    const n = Number(p[f]);
    if (!isFinite(n) || n <= 0) return 'Parcel ' + f + ' must be a number above 0.';
  }
  if (Number(p.weight) > 150) return 'Parcel weight is over 150 lb. Use freight.';
  return '';
}

function cleanAddress(a) {
  const out = { country: 'US' };
  for (const f of ['name', 'company', 'street1', 'street2', 'city', 'state', 'zip', 'phone', 'email']) {
    if (a[f] != null && String(a[f]).trim()) out[f] = String(a[f]).trim().slice(0, 100);
  }
  return out;
}

async function getRates(env, b) {
  const shipment = {
    address_from: cleanAddress(b.from),
    address_to: cleanAddress(b.to),
    parcels: [{
      length: String(Number(b.parcel.length)), width: String(Number(b.parcel.width)), height: String(Number(b.parcel.height)),
      distance_unit: 'in', weight: String(Number(b.parcel.weight)), mass_unit: 'lb'
    }],
    async: false
  };
  const res = await fetch(SHIPPO + '/shipments/', {
    method: 'POST',
    headers: { 'Authorization': 'ShippoToken ' + env.SHIPPO_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(shipment)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data && (data.detail || (data.messages && data.messages.map(m => m.text).join(' ')) || JSON.stringify(data).slice(0, 300));
    throw new Error('Shippo said: ' + (msg || res.status));
  }
  const rates = (data.rates || []).map(r => ({
    id: r.object_id,
    carrier: r.provider,
    service: r.servicelevel && r.servicelevel.name,
    amount: Number(r.amount),
    currency: r.currency,
    days: r.estimated_days == null ? null : r.estimated_days
  })).filter(r => isFinite(r.amount)).sort((x, y) => x.amount - y.amount);
  const notes = (data.messages || []).map(m => m.text).filter(Boolean);
  return { shipmentId: data.object_id, rates, notes };
}

const TEST_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tabella shipping test</title>
<style>body{font:16px system-ui,sans-serif;max-width:640px;margin:24px auto;padding:0 16px;color:#1E2430}
fieldset{border:1px solid #ccc;border-radius:10px;margin:0 0 12px;padding:10px 12px}label{display:block;margin:6px 0;font-size:14px}
input{font:inherit;width:100%;box-sizing:border-box;padding:8px;border:1px solid #bbb;border-radius:8px}
.row{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}button{font:inherit;font-weight:600;padding:10px 16px;border-radius:10px;border:0;background:#2A4A7F;color:#fff;min-height:44px}
table{border-collapse:collapse;width:100%;margin-top:12px}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left}.err{color:#B23A2E}</style></head>
<body><h1>Tabella shipping test</h1><p>Gets live rate quotes from Shippo using the key set on this service. With a test key, nothing is charged.</p>
<form id="f">
<fieldset><legend>Ship from</legend><label>Name<input name="fname" required></label><label>Street<input name="fstreet" required></label>
<div class="row"><label>City<input name="fcity" required></label><label>State<input name="fstate" maxlength="2" required></label><label>ZIP<input name="fzip" required></label></div></fieldset>
<fieldset><legend>Ship to</legend><label>Name<input name="tname" required></label><label>Street<input name="tstreet" required></label>
<div class="row"><label>City<input name="tcity" required></label><label>State<input name="tstate" maxlength="2" required></label><label>ZIP<input name="tzip" required></label></div></fieldset>
<fieldset><legend>Packed box</legend><div class="row"><label>Length (in)<input name="l" type="number" step="0.1" required></label><label>Width (in)<input name="w" type="number" step="0.1" required></label><label>Height (in)<input name="h" type="number" step="0.1" required></label><label>Weight (lb)<input name="wt" type="number" step="0.01" required></label></div></fieldset>
<button>Get rates</button></form><div id="out"></div>
<script>
document.getElementById('f').addEventListener('submit', async function (e) {
  e.preventDefault(); var v = Object.fromEntries(new FormData(this)), out = document.getElementById('out'); out.textContent = 'Asking Shippo...';
  var body = { from: { name: v.fname, street1: v.fstreet, city: v.fcity, state: v.fstate, zip: v.fzip },
    to: { name: v.tname, street1: v.tstreet, city: v.tcity, state: v.tstate, zip: v.tzip },
    parcel: { length: v.l, width: v.w, height: v.h, weight: v.wt } };
  try {
    var r = await fetch('/rates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), d = await r.json();
    if (!r.ok) { out.innerHTML = '<p class="err"></p>'; out.firstChild.textContent = d.error || 'Error'; return; }
    var t = document.createElement('table'); t.innerHTML = '<tr><th>Carrier</th><th>Service</th><th>Price</th><th>Days</th></tr>';
    d.rates.rates.forEach(function (x) { var tr = document.createElement('tr'); [x.carrier, x.service, '$' + x.amount.toFixed(2), x.days == null ? '' : x.days].forEach(function (c) { var td = document.createElement('td'); td.textContent = c; tr.appendChild(td); }); t.appendChild(tr); });
    out.textContent = (d.testMode ? 'Test mode. ' : 'LIVE key. ') + d.rates.rates.length + ' rates.'; out.appendChild(t);
    if (d.rates.notes.length) { var p = document.createElement('p'); p.textContent = 'Shippo notes: ' + d.rates.notes.join(' '); out.appendChild(p); }
  } catch (err) { out.textContent = 'Could not reach the service: ' + err.message; }
});
</script></body></html>`;
