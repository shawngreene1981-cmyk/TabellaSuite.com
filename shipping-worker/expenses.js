// Dealer expense tracker: what a dealer spends to run their shop (inventory buys, mileage, booth rent,
// supplies, fees), so the Sales tab's money can be set against it and the year can go to the tax preparer.
//
// Storage (TABELLA KV):
//   exp:<dealer>                  { list: [expense], mileRate }   one record per dealer, newest first, max 3000
//   rcpt:<dealer>:<key>           a receipt photo (JPEG). Private: served only to the signed-in dealer.
//
// An expense: { id, date 'YYYY-MM-DD', vendor, category, amount (total paid, dollars), tax (part of amount),
//               miles, rate (mileage only: amount = miles x rate), note, receipt (key), created }

import { session as dealerSession, rand, err, body } from './app.js';

export const EXP_CATEGORIES = ['Inventory', 'Mileage', 'Booth rent', 'Supplies', 'Fees', 'Other'];
const MAX = 3000, MAX_RECEIPT = 2 * 1024 * 1024;
export const DEFAULT_MILE_RATE = 0.70; // dealer edits it; shown as "check the IRS rate for the year"

export async function handleExpenses(request, env, url, json, cors) {
  const p = url.pathname;
  if (!p.startsWith('/app/expenses')) return null;
  if (!env.TABELLA) return json({ error: 'The TABELLA store is not set up yet.' }, 500, cors);
  try {
    const me = await dealerSession(env, request);
    if (!me) return json({ error: 'Please sign in again.', signin: true }, 401, cors);
    const d = me.dealer;
    if (p === '/app/expenses' && request.method === 'GET') return json(await view(env, d.id), 200, cors);
    if (p === '/app/expenses' && request.method === 'POST') return json(await save(env, d.id, null, await body(request)), 200, cors);
    if (p === '/app/expenses.csv' && request.method === 'GET') return csv(env, d, url.searchParams.get('year'), cors);
    if (p === '/app/expenses/receipt' && request.method === 'POST') return json(await saveReceipt(env, d.id, request), 200, cors);
    const rm = p.match(/^\/app\/expenses\/receipt\/([a-z0-9]{14})$/);
    if (rm && request.method === 'GET') return receipt(env, d.id, rm[1], cors);
    const m = p.match(/^\/app\/expenses\/(e[a-z0-9]{9})$/);
    if (m && request.method === 'PUT') return json(await save(env, d.id, m[1], await body(request)), 200, cors);
    if (m && request.method === 'DELETE') return json(await remove(env, d.id, m[1]), 200, cors);
    return json({ error: 'Not found' }, 404, cors);
  } catch (e) { return json({ error: e.message }, e.status || 500, cors); }
}

async function load(env, id) { return JSON.parse(await env.TABELLA.get('exp:' + id) || 'null') || { list: [], mileRate: DEFAULT_MILE_RATE }; }
async function store(env, id, rec) { await env.TABELLA.put('exp:' + id, JSON.stringify(rec)); }

async function view(env, id) {
  const rec = await load(env, id);
  return { expenses: rec.list, mileRate: rec.mileRate || DEFAULT_MILE_RATE, categories: EXP_CATEGORIES };
}

function dollars(v, label, max) {
  if (v === '' || v == null) return null;
  const n = Math.round(Number(v) * 100) / 100;
  if (!isFinite(n) || n < 0 || n > (max || 100000)) throw err(400, label + ' looks wrong.');
  return n;
}
function clean(s, n) { return String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n); }

export function normalize(b, old) {
  const e = Object.assign({}, old || {});
  const date = String(b.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date + 'T12:00:00Z'))) throw err(400, 'Pick the date of the expense.');
  e.date = date;
  e.category = EXP_CATEGORIES.includes(b.category) ? b.category : 'Other';
  e.vendor = clean(b.vendor, 80);
  e.note = clean(b.note, 300);
  if (e.category === 'Mileage') {
    e.miles = dollars(b.miles, 'Miles', 20000);
    e.rate = dollars(b.rate, 'Mileage rate', 5);
    if (!(e.miles > 0)) throw err(400, 'Enter the miles driven.');
    if (!(e.rate > 0)) throw err(400, 'Enter the mileage rate.');
    e.amount = Math.round(e.miles * e.rate * 100) / 100;
    e.tax = null;
  } else {
    e.amount = dollars(b.amount, 'The amount');
    if (!(e.amount > 0)) throw err(400, 'Enter what you paid, including tax.');
    e.tax = dollars(b.tax, 'The tax');
    if (e.tax != null && e.tax > e.amount) throw err(400, 'The tax can’t be more than the total.');
    delete e.miles; delete e.rate;
  }
  if (b.receipt !== undefined) e.receipt = /^[a-z0-9]{14}$/.test(b.receipt || '') ? b.receipt : null;
  if (!e.vendor && e.category !== 'Mileage') throw err(400, 'Where was it? Add the store or who you paid.');
  return e;
}

async function save(env, id, eid, b) {
  const rec = await load(env, id);
  let e;
  if (eid) {
    const i = rec.list.findIndex(x => x.id === eid);
    if (i < 0) throw err(404, 'That expense is gone.');
    e = normalize(b, rec.list[i]); rec.list[i] = e;
  } else {
    if (rec.list.length >= MAX) throw err(400, 'The expense list is full. Download the spreadsheet and ask Tabella to archive older years.');
    e = normalize(b); e.id = 'e' + rand(9); e.created = Date.now(); rec.list.unshift(e);
  }
  if (e.category === 'Mileage' && e.rate) rec.mileRate = e.rate;
  rec.list.sort((x, y) => (y.date > x.date ? 1 : y.date < x.date ? -1 : (y.created || 0) - (x.created || 0)));
  await store(env, id, rec);
  return { expense: e, expenses: rec.list, mileRate: rec.mileRate };
}

async function remove(env, id, eid) {
  const rec = await load(env, id);
  const e = rec.list.find(x => x.id === eid);
  if (!e) throw err(404, 'That expense is gone.');
  rec.list = rec.list.filter(x => x.id !== eid);
  await store(env, id, rec);
  // The receipt photo is kept (archived, never deleted), so a removed expense can be recovered from support.
  return { expenses: rec.list };
}

async function saveReceipt(env, id, request) {
  const type = (request.headers.get('Content-Type') || '').split(';')[0];
  if (!/^image\/(jpeg|png|webp)$/.test(type)) throw err(400, 'Send the receipt as a photo.');
  const buf = await request.arrayBuffer();
  if (!buf.byteLength) throw err(400, 'The photo was empty.');
  if (buf.byteLength > MAX_RECEIPT) throw err(413, 'That photo is too big. Try again.');
  const key = rand(14);
  await env.TABELLA.put('rcpt:' + id + ':' + key, buf, { metadata: { type } });
  return { key };
}
async function receipt(env, id, key, cors) {
  const r = await env.TABELLA.getWithMetadata('rcpt:' + id + ':' + key, { type: 'arrayBuffer' });
  if (!r || !r.value) return new Response('Not found', { status: 404, headers: cors });
  return new Response(r.value, { headers: Object.assign({ 'content-type': (r.metadata && r.metadata.type) || 'image/jpeg', 'cache-control': 'private, max-age=3600' }, cors) });
}

async function csv(env, d, year, cors) {
  const rec = await load(env, d.id);
  const list = rec.list.filter(e => !year || e.date.startsWith(year + '-')).slice().reverse();
  const rows = [['Date', 'Category', 'Where', 'Total paid', 'Sales tax', 'Miles', 'Rate', 'Note', 'Receipt photo']];
  for (const e of list) rows.push([e.date, e.category, e.vendor || '', e.amount, e.tax == null ? '' : e.tax, e.miles == null ? '' : e.miles, e.rate == null ? '' : e.rate, e.note || '', e.receipt ? 'yes' : '']);
  const body = '﻿' + rows.map(r => r.map(v => { const s = String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\r\n');
  const name = (d.name || 'tabella').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-expenses' + (year ? '-' + year : '') + '.csv';
  return new Response(body, { headers: Object.assign({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="' + name + '"' }, cors) });
}
