// Seder Baiti order server (Node >= 20, no dependencies).
// Server-side price calculation, PayPal order create + capture verification,
// idempotent capture, and an exposure lock: at most MAX_OPEN open orders and
// at most EXPOSURE_CAP_ILS of supplier outlay outstanding (owner decision D-DIV03-05).
import http from 'node:http';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
export const CONFIG = {
  port: Number(env.PORT || 8787),
  paypalBase: env.PAYPAL_ENV === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com',
  clientId: env.PAYPAL_CLIENT_ID || '',
  secret: env.PAYPAL_SECRET || '',
  adminToken: env.ADMIN_TOKEN || '',
  checkoutEnabled: env.CHECKOUT_ENABLED === 'true',
  dataFile: env.DATA_FILE || path.join(DIR, 'orders.json'),
  allowedOrigin: env.ALLOWED_ORIGIN || 'https://seder-baiti.onrender.com',
  maxOpen: 1,
  exposureCap: 85,
};

// Catalogue: prices the customer pays (ILS, incl. delivery) and worst-case landed
// supplier cost used for the exposure check (supplier price x 1.18 VAT + shipping).
export const CATALOG = {
  roller: { name: 'רולר רב-פעמי לשיער של חיות', price: 69, worstLanded: 81 },
  drain: { name: 'מסנני סיליקון לניקוז, 3 יחידות', price: 55, worstLanded: 33 },
  bundle: { name: 'רולר + 3 מסננים', price: 115, worstLanded: 114 },
};
const FIXED_FEE_RESERVE = 1.42; // PayPal fixed fee not refunded (INFERRED)

// ---------- storage ----------
// Production: Supabase (PostgREST) when SUPABASE_URL + SUPABASE_SERVICE_KEY are set —
// the whole state is one jsonb row (tiny scale: max 1 open order; writes are serialised).
// Fails CLOSED: any DB error throws (-> 500), never an empty state that would bypass the lock.
// Otherwise (dev/tests): atomic JSON file.
export const SB = { url: (env.SUPABASE_URL || '').trim().replace(/\/$/, ''), key: (env.SUPABASE_SERVICE_KEY || '').replace(/\s+/g, ''), table: 'store_state', row: 'main', fetch: (...a) => fetch(...a) };
const sbHeaders = () => ({ apikey: SB.key, Authorization: 'Bearer ' + SB.key, 'Content-Type': 'application/json' });
async function sbLoad() {
  const r = await SB.fetch(`${SB.url}/rest/v1/${SB.table}?id=eq.${SB.row}&select=doc`, { headers: sbHeaders() });
  if (!r.ok) throw new Error('db_load_' + r.status);
  const rows = await r.json();
  return rows[0]?.doc ?? { orders: {} };
}
async function sbSave(db) {
  const r = await SB.fetch(`${SB.url}/rest/v1/${SB.table}?on_conflict=id`, {
    method: 'POST', headers: { ...sbHeaders(), Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ id: SB.row, doc: db, updated_at: new Date().toISOString() }),
  });
  if (!r.ok) throw new Error('db_save_' + r.status);
}
const useSb = file => !file && SB.url && SB.key;

// ---------- analytics (privacy-light: no IP, no cookies, random visitor id from the browser) ----------
export const EVENTS = new Set(['pageview', 'buy_click', 'checkout_start', 'purchase', 'outbound', 'waitlist']);
// waitlist: email + explicit consent only, used once to announce that orders opened
export function cleanWaitlist(b) {
  const email = typeof b?.email === 'string' ? b.email.trim().toLowerCase() : '';
  if (b?.consent !== true || email.length > 120 || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) return null;
  return { email, consent: true, src: clip(b.att?.s), campaign: clip(b.att?.c) };
}
export async function waitlistAdd(row) {
  if (!row || !SB.url || !SB.key) return false;
  const r = await SB.fetch(`${SB.url}/rest/v1/waitlist?on_conflict=email`, { method: 'POST', headers: { ...sbHeaders(), Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(row) });
  return r.ok;
}
const BOT = /bot|crawl|spider|slurp|headless|preview|facebookexternalhit|whatsapp|telegram|lighthouse|claude|python|curl|wget/i;
const clip = (v, n = 60) => (typeof v === 'string' ? v.replace(/[^\p{L}\p{N}._\-\/ ]/gu, '').slice(0, n) : null) || null;
export function cleanEvent(b, ua = '') {
  if (!b || typeof b !== 'object' || !EVENTS.has(b.e) || BOT.test(ua || '')) return null;
  return { event: b.e, path: clip(b.p, 80), src: clip(b.s), campaign: clip(b.c), content: clip(b.ct), vid: clip(b.v, 24),
    value: Number.isFinite(b.val) ? Math.round(b.val * 100) / 100 : null };
}
export async function track(row) {
  if (!row || !SB.url || !SB.key) return false;
  try {
    const r = await SB.fetch(`${SB.url}/rest/v1/events`, { method: 'POST', headers: { ...sbHeaders(), Prefer: 'return=minimal' }, body: JSON.stringify(row) });
    return r.ok;
  } catch { return false; }
}
export async function load(file) {
  if (useSb(file)) return sbLoad();
  try { return JSON.parse(await readFile(file || CONFIG.dataFile, 'utf8')); } catch { return { orders: {} }; }
}
export async function save(db, file) {
  if (useSb(file)) return sbSave(db);
  file ||= CONFIG.dataFile;
  const tmp = file + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(db, null, 2));
  await rename(tmp, file);
}

// ---------- pure business rules ----------
export function priceCart(items) {
  if (!items || typeof items !== 'object') throw new Error('bad_items');
  let total = 0, landed = 0, count = 0;
  for (const [sku, qty] of Object.entries(items)) {
    const p = CATALOG[sku];
    if (!p || !Number.isInteger(qty) || qty < 1 || qty > 3) throw new Error('bad_item:' + sku);
    total += p.price * qty; landed += p.worstLanded * qty; count += qty;
  }
  if (!count) throw new Error('empty_cart');
  return { total, landed, exposure: landed + FIXED_FEE_RESERVE };
}
export function openOrders(db) {
  return Object.values(db.orders).filter(o => ['PAID', 'SUPPLIER_ORDERED', 'SHIPPED'].includes(o.status));
}
export function canAccept(db, exposure, cfg = CONFIG) {
  const open = openOrders(db);
  const outstanding = open.reduce((s, o) => s + o.exposure, 0);
  if (open.length >= cfg.maxOpen) return { ok: false, reason: 'order_limit' };
  if (outstanding + exposure > cfg.exposureCap) return { ok: false, reason: 'exposure_cap' };
  return { ok: true };
}

// ---------- PayPal ----------
async function ppToken(fetchImpl = fetch) {
  const r = await fetchImpl(CONFIG.paypalBase + '/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(CONFIG.clientId + ':' + CONFIG.secret).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (!r.ok) throw new Error('paypal_auth_' + r.status);
  return (await r.json()).access_token;
}
export async function ppCreate(total, ref, fetchImpl = fetch) {
  const tok = await ppToken(fetchImpl);
  const r = await fetchImpl(CONFIG.paypalBase + '/v2/checkout/orders', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', 'PayPal-Request-Id': ref },
    body: JSON.stringify({ intent: 'CAPTURE', purchase_units: [{ reference_id: ref, amount: { currency_code: 'ILS', value: total.toFixed(2) } }] }),
  });
  if (!r.ok) throw new Error('paypal_create_' + r.status);
  return (await r.json()).id;
}
export async function ppCapture(ppId, fetchImpl = fetch) {
  const tok = await ppToken(fetchImpl);
  const r = await fetchImpl(CONFIG.paypalBase + `/v2/checkout/orders/${encodeURIComponent(ppId)}/capture`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', 'PayPal-Request-Id': 'cap-' + ppId },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && j?.details?.[0]?.issue !== 'ORDER_ALREADY_CAPTURED') throw new Error('paypal_capture_' + r.status);
  return j;
}
export function verifyCapture(j, expectedTotal) {
  const cap = j?.purchase_units?.[0]?.payments?.captures?.[0];
  if (j?.status !== 'COMPLETED' || cap?.status !== 'COMPLETED') return { ok: false, reason: 'not_completed' };
  if (cap.amount?.currency_code !== 'ILS' || Number(cap.amount?.value) !== expectedTotal) return { ok: false, reason: 'amount_mismatch' };
  return { ok: true, captureId: cap.id, payer: j?.payer?.email_address || null };
}

// ---------- handlers (exported for tests) ----------
let queue = Promise.resolve(); // serialise state changes (single instance)
const serial = fn => (queue = queue.then(fn, fn));

export function createOrder(body, deps = {}) {
  return serial(async () => {
    const cfg = deps.config || CONFIG;
    if (!cfg.checkoutEnabled) return [503, { error: 'checkout_disabled' }];
    let priced; try { priced = priceCart(body.items); } catch (e) { return [400, { error: e.message }]; }
    const c = body.customer || {};
    for (const k of ['name', 'phone', 'email', 'address']) if (!c[k] || String(c[k]).length > 300) return [400, { error: 'missing_' + k }];
    if (body.termsAccepted !== true) return [400, { error: 'terms_not_accepted' }];
    const db = await load(deps.file);
    const gate = canAccept(db, priced.exposure, cfg);
    if (!gate.ok) return [409, { error: gate.reason }];
    const id = 'SB-' + Date.now().toString(36).toUpperCase();
    const ppId = await (deps.ppCreate || ppCreate)(priced.total, id);
    const deliverBy = new Date(Date.now() + 21 * 864e5).toISOString().slice(0, 10);
    const att = body.att && typeof body.att === 'object' ? { src: clip(body.att.s), campaign: clip(body.att.c), vid: clip(body.att.v, 24) } : {};
    db.orders[id] = { id, ppId, status: 'CREATED', items: body.items, total: priced.total, exposure: priced.exposure, customer: c, marketingOptIn: body.marketingOptIn === true, deliverBy, created: new Date().toISOString(), ...att };
    await save(db, deps.file);
    return [201, { id, paypalOrderId: ppId, total: priced.total, deliverBy }];
  });
}
export function captureOrder(id, deps = {}) {
  return serial(async () => {
    const cfg = deps.config || CONFIG;
    const db = await load(deps.file);
    const o = db.orders[id];
    if (!o) return [404, { error: 'not_found' }];
    if (o.status !== 'CREATED') return [200, { id, status: o.status, duplicate: true }];
    const others = { orders: Object.fromEntries(Object.entries(db.orders).filter(([k]) => k !== id)) };
    const gate = canAccept(others, o.exposure, cfg);
    if (!gate.ok) { o.status = 'REJECTED_LIMIT'; await save(db, deps.file); return [409, { error: gate.reason }]; }
    let j;
    try { j = await (deps.ppCapture || ppCapture)(o.ppId); }
    catch (e) { return [402, { error: 'capture_failed' }]; } // e.g. not yet approved: stays CREATED, retryable
    const v = verifyCapture(j, o.total);
    if (!v.ok) { o.status = 'PAYMENT_FAILED'; o.failReason = v.reason; await save(db, deps.file); return [402, { error: v.reason }]; }
    Object.assign(o, { status: 'PAID', captureId: v.captureId, paidAt: new Date().toISOString() });
    await save(db, deps.file);
    if (!deps.file) track({ event: 'purchase', path: '/', src: o.src || null, campaign: o.campaign || null, content: null, vid: o.vid || null, value: o.total });
    return [200, { id, status: 'PAID', deliverBy: o.deliverBy }];
  });
}
const ADMIN_NEXT = { SUPPLIER_ORDERED: ['PAID'], SHIPPED: ['SUPPLIER_ORDERED'], DELIVERED: ['SHIPPED'], REFUNDED: ['PAID', 'SUPPLIER_ORDERED', 'SHIPPED', 'DELIVERED'], CANCELLED: ['CREATED'] };
export function adminUpdate(id, status, note, deps = {}) {
  return serial(async () => {
    const db = await load(deps.file);
    const o = db.orders[id];
    if (!o) return [404, { error: 'not_found' }];
    if (!ADMIN_NEXT[status]?.includes(o.status)) return [409, { error: `bad_transition_${o.status}_to_${status}` }];
    o.status = status; (o.log ||= []).push({ at: new Date().toISOString(), status, note: String(note || '').slice(0, 300) });
    await save(db, deps.file);
    return [200, { id, status }];
  });
}

// ---------- HTTP ----------
function adminOk(req) {
  const h = req.headers.authorization || '';
  const a = Buffer.from(h), b = Buffer.from('Bearer ' + CONFIG.adminToken);
  return CONFIG.adminToken.length >= 24 && a.length === b.length && timingSafeEqual(a, b);
}
async function body(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 20000) throw new Error('too_large'); }
  return s ? JSON.parse(s) : {};
}
const url0 = req => String(req.url || '').split('?')[0].slice(0, 100);
export const server = http.createServer(async (req, res) => {
  const cors = req.headers.origin && req.headers.origin === CONFIG.allowedOrigin ? { 'Access-Control-Allow-Origin': CONFIG.allowedOrigin, Vary: 'Origin' } : {};
  const send = (code, obj, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...cors }); res.end(type === 'application/json' ? JSON.stringify(obj) : obj); };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/admin/')) {
      res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' }); return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const db = await load(); const on = CONFIG.checkoutEnabled;
      return send(200, { checkoutEnabled: on, accepting: canAccept(db, 0).ok, ...(on ? { paypalClientId: CONFIG.clientId, paypalEnv: env.PAYPAL_ENV === 'live' ? 'live' : 'sandbox' } : {}) });
    }
    if (req.method === 'POST' && url.pathname === '/api/t') {
      let b = {}; try { b = await body(req); } catch {}
      const row = cleanEvent(b, req.headers['user-agent']);
      if (row) track(row); // fire-and-forget; never blocks the visitor
      res.writeHead(204, { ...cors, 'Cache-Control': 'no-store' }); return res.end();
    }
    if (req.method === 'POST' && url.pathname === '/api/waitlist') {
      let b = {}; try { b = await body(req); } catch {}
      const row = cleanWaitlist(b);
      if (!row) return send(400, { error: 'invalid' });
      const ok = await waitlistAdd(row);
      if (ok) track({ event: 'waitlist', path: '/', src: row.src, campaign: row.campaign, content: null, vid: null, value: null });
      return send(ok ? 201 : 503, ok ? { ok: true } : { error: 'unavailable' });
    }
    if (req.method === 'POST' && url.pathname === '/api/orders') { const [c, o] = await createOrder(await body(req)); return send(c, o); }
    let m;
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/orders\/(SB-[A-Z0-9]+)\/capture$/))) { const [c, o] = await captureOrder(m[1]); return send(c, o); }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/admin\/orders\/(SB-[A-Z0-9]+)$/))) {
      if (!adminOk(req)) return send(401, { error: 'unauthorized' });
      const b = await body(req); const [c, o] = await adminUpdate(m[1], b.status, b.note); return send(c, o);
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(200, await readFile(path.join(DIR, '..', 'store', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    send(404, { error: 'not_found' });
  } catch (e) { console.error('request_failed', req.method, url0(req), String(e?.message || e).slice(0, 200), e?.cause?.code || ''); send(500, { error: 'server_error' }); }
});
if (process.argv[1] === fileURLToPath(import.meta.url) && CONFIG.checkoutEnabled && !(SB.url && SB.key && CONFIG.clientId && CONFIG.secret && CONFIG.adminToken.length >= 24)) {
  console.error('refusing to start: checkout enabled without Supabase, PayPal and admin credentials'); process.exit(1);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) server.listen(CONFIG.port, () => console.log('listening', CONFIG.port));
