const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Stripe = require('stripe');
const { createApp } = require('../src/app');

const THIN = 'whsec_thin';
const BILLING = 'whsec_billing';
const ACCT = 'acct_1Test';

// The real SDK talks to this small HTTP server instead of api.stripe.com.
const calls = [];
const state = { cardPayments: 'restricted', deadline: 'past_due', subscription: null, eventType: null };
const product = (over = {}) => ({
  id: 'prod_1', object: 'product', active: true, name: 'Consulenza', description: null,
  default_price: { id: 'price_1', unit_amount: 15000, currency: 'eur', recurring: null }, ...over,
});
function answer(method, path) {
  if (path === '/v2/core/accounts' && method === 'POST') return { id: ACCT, object: 'v2.core.account' };
  if (path === `/v2/core/accounts/${ACCT}`) {
    return {
      id: ACCT, display_name: 'Studio Uno',
      configuration: { merchant: { capabilities: { card_payments: { status: state.cardPayments } } } },
      requirements: { summary: { minimum_deadline: state.deadline ? { status: state.deadline } : null } },
    };
  }
  if (path === '/v2/core/account_links') return { url: 'https://connect.stripe.com/setup/s/test' };
  if (path.startsWith('/v2/core/events/')) return { id: 'evt_1', type: state.eventType, related_object: { id: ACCT } };
  if (path === '/v1/products' && method === 'GET') return { object: 'list', data: [product()], has_more: false };
  if (path === '/v1/products' && method === 'POST') return product();
  if (path === '/v1/products/prod_1') return product();
  if (path === '/v1/products/prod_sub') return product({ id: 'prod_sub', default_price: { unit_amount: 1, currency: 'eur', recurring: {} } });
  if (path === '/v1/prices/price_plan') return { id: 'price_plan', unit_amount: 900, currency: 'eur', recurring: { interval: 'month' } };
  if (path === '/v1/checkout/sessions') return { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' };
  if (path === '/v1/checkout/sessions/cs_paid') return { id: 'cs_paid', payment_status: 'paid' };
  if (path === '/v1/checkout/sessions/cs_other') return { id: 'cs_other', customer_account: 'acct_other', subscription: 'sub_1' };
  if (path === '/v1/billing_portal/sessions') return { url: 'https://billing.stripe.com/p/session/test' };
  if (path === '/v1/subscriptions/sub_1' && state.subscription) return state.subscription;
  return null;
}

const servers = [];
const listen = (handler) => new Promise((resolve) => {
  const s = http.createServer(handler).listen(0, '127.0.0.1', () => { servers.push(s); resolve(s.address().port); });
});
let base;
let bare;
let stripe;
let db;

before(async () => {
  const port = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const path = req.url.split('?')[0];
      calls.push({ method: req.method, path, body: decodeURIComponent(body.replace(/\+/g, ' ')), account: req.headers['stripe-account'] });
      const out = answer(req.method, path);
      res.writeHead(out ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out || { error: { message: 'not found', type: 'invalid_request_error' } }));
    });
  });
  stripe = new Stripe('sk_test_x', { host: '127.0.0.1', port, protocol: 'http', maxNetworkRetries: 0 });
  const app = createApp({
    appUrl: 'https://casefile.test',
    connect: { client: stripe, thinWebhookSecret: THIN, billingWebhookSecret: BILLING, priceId: 'price_plan', feePercent: '2' },
  });
  db = app.locals.db;
  base = `http://127.0.0.1:${await listen(app)}`;
  bare = `http://127.0.0.1:${await listen(createApp({}))}`;
});
after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));

async function signUp(origin, email) {
  let cookie = '';
  let csrf = '';
  const request = async (path, form) => {
    const res = await fetch(origin + path, {
      method: form ? 'POST' : 'GET', redirect: 'manual',
      headers: { cookie, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: form && new URLSearchParams({ _csrf: csrf, ...form }).toString(),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const html = await res.text();
    csrf = /name="_csrf" value="([^"]+)"/.exec(html)?.[1] || csrf;
    return { status: res.status, location: res.headers.get('location'), html };
  };
  await request('/signup', { firm: 'Studio Uno', name: 'Anna', email, password: 'una password lunga' });
  await request('/app');
  return request;
}
const last = (path) => calls.filter((c) => c.path === path && c.method === 'POST').at(-1);
const send = (path, secret, event) => {
  const payload = JSON.stringify(event);
  return fetch(base + path, {
    method: 'POST', body: payload,
    headers: { 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret }) },
  });
};

test('without configuration the page names what is missing and actions explain it', async () => {
  const me = await signUp(bare, 'a@uno.it');
  assert.match((await me('/app/connect')).html, /STRIPE_SECRET_KEY/);
  const res = await me('/app/connect/account', { display_name: 'Uno', contact_email: 'a@uno.it' });
  assert.equal(res.status, 503);
  assert.match(res.html, /STRIPE_SECRET_KEY/);
  assert.equal((await fetch(`${bare}/webhooks/connect/accounts`, { method: 'POST', body: '{}' })).status, 503);
});

let me;
test('creates a v2 account with only the documented properties and starts onboarding', async () => {
  me = await signUp(base, 'b@uno.it');
  await me('/app/connect/account', { display_name: 'Studio Uno', contact_email: 'b@uno.it' });
  assert.deepEqual(JSON.parse(last('/v2/core/accounts').body), {
    display_name: 'Studio Uno', contact_email: 'b@uno.it', identity: { country: 'us' }, dashboard: 'full',
    defaults: { responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' } },
    configuration: { customer: {}, merchant: { capabilities: { card_payments: { requested: true } } } },
  });
  assert.equal(db.get('SELECT account_id FROM connect_accounts').account_id, ACCT);

  const page = await me('/app/connect');
  assert.match(page.html, /tag-alert">da completare/);
  assert.match(page.html, /Registrati per incassare/);
  const go = await me('/app/connect/onboard', {});
  assert.equal(go.location, 'https://connect.stripe.com/setup/s/test');

  const before2 = calls.filter((c) => c.path === '/v2/core/accounts').length;
  await me('/app/connect/account', { display_name: 'Again', contact_email: 'b@uno.it' });
  assert.equal(calls.filter((c) => c.path === '/v2/core/accounts').length, before2, 'one account per firm');
});

test('creates products on the connected account', async () => {
  await me('/app/connect/products', { name: 'Consulenza', description: '', price: '150,00' });
  const call = last('/v1/products');
  assert.equal(call.account, ACCT);
  assert.match(call.body, /default_price_data\[unit_amount\]=15000/);
  assert.doesNotMatch(call.body, /description/);
});

test('the storefront sells only when the account can take payments', async () => {
  const buy = (productId) => fetch(`${base}/store/${ACCT}/checkout`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ product: productId, unit_amount: '1' }),
  });
  assert.equal((await buy('prod_1')).status, 409);
  assert.doesNotMatch(await (await fetch(`${base}/store/${ACCT}`)).text(), /Acquista/);

  state.cardPayments = 'active';
  state.deadline = null;
  const page = await (await fetch(`${base}/store/${ACCT}`)).text();
  assert.match(page, /Consulenza/);
  assert.match(page, /Acquista/);

  const res = await buy('prod_1');
  assert.equal(res.status, 303);
  const call = last('/v1/checkout/sessions');
  assert.equal(call.account, ACCT, 'direct charge');
  assert.match(call.body, /unit_amount\]=15000/, 'price comes from Stripe, not the form');
  assert.match(call.body, /payment_intent_data\[application_fee_amount\]=300/);
  assert.equal((await buy('prod_sub')).status, 404);
  assert.equal((await fetch(`${base}/store/acct_unknown`)).status, 404);
  assert.match(await (await fetch(`${base}/store/${ACCT}/success?session_id=cs_paid`)).text(), /Pagamento ricevuto/);
});

test('the firm subscribes with its account ID and webhooks keep the status', async () => {
  const go = await me('/app/connect/subscribe', {});
  assert.match(go.location, /checkout\.stripe\.com/);
  const call = last('/v1/checkout/sessions');
  assert.match(call.body, new RegExp(`customer_account=${ACCT}`));
  assert.equal(call.account, undefined, 'charged on the platform');

  await me('/app/connect?session_id=cs_other');
  assert.equal(db.get('SELECT subscription_id FROM connect_accounts').subscription_id, null, "someone else's session");

  state.subscription = {
    id: 'sub_1', status: 'active', customer_account: ACCT, cancel_at: null, cancel_at_period_end: true, pause_collection: null,
    items: { data: [{ quantity: 1, current_period_end: 1800000000, price: { id: 'price_plan' } }] },
  };
  const event = (type) => ({ id: 'evt_1', object: 'event', type, data: { object: { id: 'sub_1' } } });
  assert.equal((await send('/webhooks/connect/billing', 'whsec_wrong', event('customer.subscription.updated'))).status, 400);
  assert.equal((await send('/webhooks/connect/billing', BILLING, event('customer.subscription.updated'))).status, 200);
  let row = db.get('SELECT * FROM connect_accounts');
  assert.equal(row.subscription_status, 'active');
  assert.equal(row.subscription_ends_at.slice(0, 10), '2027-01-15');
  assert.match((await me('/app/connect')).html, /Gestisci abbonamento/);
  assert.match((await me('/app/connect/portal', {})).location, /billing\.stripe\.com/);
  assert.equal((await me('/app/connect/subscribe', {})).status, 307, 'no second subscription');

  state.subscription = { ...state.subscription, status: 'canceled' };
  await send('/webhooks/connect/billing', BILLING, event('customer.subscription.deleted'));
  row = db.get('SELECT * FROM connect_accounts');
  assert.equal(row.subscription_status, 'canceled');
  assert.match((await me('/app/connect')).html, />Abbonati</);
});

test('thin account events are verified, fetched and re-read', async () => {
  state.eventType = 'v2.core.account[requirements].updated';
  const thin = { id: 'evt_1', object: 'v2.core.event', type: state.eventType, related_object: { id: ACCT, type: 'v2.core.account', url: `/v2/core/accounts/${ACCT}` } };
  assert.equal((await send('/webhooks/connect/accounts', 'whsec_wrong', thin)).status, 400);
  const n = calls.length;
  assert.equal((await send('/webhooks/connect/accounts', THIN, thin)).status, 200);
  assert.deepEqual(calls.slice(n).map((c) => c.path), ['/v2/core/events/evt_1', `/v2/core/accounts/${ACCT}`]);
});
