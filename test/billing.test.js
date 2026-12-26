const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signWebhookPayload, verifyWebhookSignature, encode } = require('../src/stripe');

const SECRET = 'whsec_test';
const PRICES = { practice: 'price_practice', firm: 'price_firm' };

// Stands in for Stripe: remembers subscriptions and records every call.
function fakeStripe() {
  const subs = new Map();
  const calls = [];
  return {
    subs,
    calls,
    async createCheckoutSession(params) { calls.push(['checkout', params]); return { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }; },
    async getCheckoutSession(id) { calls.push(['getCheckout', id]); return this.session; },
    async createPortalSession(params) { calls.push(['portal', params]); return { url: 'https://billing.stripe.com/p/session/test' }; },
    async getSubscription(id) { if (!subs.has(id)) throw new Error('No such subscription'); return subs.get(id); },
    async updateSubscription(id, params) { calls.push(['update', id, params]); subs.get(id).items.data[0].quantity = params.items[0].quantity; return subs.get(id); },
  };
}
const subscription = (id, firmId, price, status = 'active', quantity = 1) => ({
  id, status, customer: 'cus_1', metadata: { firm_id: String(firmId) },
  items: { data: [{ id: 'si_1', quantity, price: { id: price } }] },
});

let server;
let base;
let stripe;

before(async () => {
  stripe = fakeStripe();
  const app = createApp({ stripe: { client: stripe, webhookSecret: SECRET, prices: PRICES }, appUrl: 'https://casefile.test' });
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function client() {
  let cookie = '';
  let csrf = '';
  async function request(path, form) {
    const headers = cookie ? { cookie } : {};
    let body;
    if (form) {
      body = new URLSearchParams({ _csrf: csrf, ...form }).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(base + path, { method: form ? 'POST' : 'GET', headers, body, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    const m = /name="_csrf" value="([^"]+)"/.exec(text);
    if (m) csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  return { get: (p) => request(p), post: (p, form = {}) => request(p, form) };
}
async function signup(email) {
  const c = client();
  await c.post('/signup', { firm: `Firm ${email}`, name: 'Owner', email, password: 'correct horse battery' });
  await c.get('/app');
  return c;
}
function webhook(event, header) {
  const payload = JSON.stringify(event);
  return fetch(`${base}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': header ?? signWebhookPayload(payload, SECRET) },
    body: payload,
  });
}
const firmIdOf = () => stripe.calls.findLast((c) => c[0] === 'checkout')[1].client_reference_id;

test('signature check accepts a fresh signed payload and rejects everything else', () => {
  const payload = Buffer.from('{"a":1}');
  const good = signWebhookPayload(payload.toString(), SECRET);
  assert.equal(verifyWebhookSignature(payload, good, SECRET), true);
  assert.equal(verifyWebhookSignature(Buffer.from('{"a":2}'), good, SECRET), false);
  assert.equal(verifyWebhookSignature(payload, good, 'whsec_other'), false);
  assert.equal(verifyWebhookSignature(payload, signWebhookPayload(payload.toString(), SECRET, 1000), SECRET), false);
  assert.equal(verifyWebhookSignature(payload, '', SECRET), false);
  assert.equal(verifyWebhookSignature(payload, 't=abc,v1=zz', SECRET), false);
});

test('nested parameters are encoded the way Stripe expects', () => {
  const out = encode({ mode: 'subscription', line_items: [{ price: 'p', quantity: 2 }], subscription_data: { metadata: { firm_id: 7 } } }).toString();
  assert.equal(decodeURIComponent(out), 'mode=subscription&line_items[0][price]=p&line_items[0][quantity]=2&subscription_data[metadata][firm_id]=7');
});

test('upgrading goes to checkout and the plan changes only once Stripe confirms', async () => {
  const c = await signup('pay@example.com');
  const res = await c.post('/app/billing/plan', { plan: 'practice' });
  assert.equal(res.status, 303);
  assert.equal(res.location, 'https://checkout.stripe.com/c/pay/cs_test_1');

  const params = stripe.calls.at(-1)[1];
  assert.equal(params.line_items[0].price, 'price_practice');
  assert.equal(params.line_items[0].quantity, 1);
  assert.equal(params.customer_email, 'pay@example.com');
  assert.equal(params.success_url, 'https://casefile.test/app/billing?session_id={CHECKOUT_SESSION_ID}');
  const firmId = params.client_reference_id;
  assert.equal(params.subscription_data.metadata.firm_id, firmId);

  // Not paid yet: still on Solo, so a second user is refused.
  assert.match((await c.get('/app/billing')).text, /Abbonati a Team/);

  // An unsigned or tampered webhook changes nothing.
  stripe.subs.set('sub_1', subscription('sub_1', firmId, 'price_practice'));
  const event = { type: 'checkout.session.completed', data: { object: { subscription: 'sub_1' } } };
  assert.equal((await webhook(event, 't=1,v1=deadbeef')).status, 400);
  assert.match((await c.get('/app/billing')).text, /Abbonati a Team/);

  assert.equal((await webhook(event)).status, 200);
  const page = (await c.get('/app/billing')).text;
  assert.match(page, /Gestisci abbonamento/);
  assert.doesNotMatch(page, /Abbonati a/);

  // Adding a colleague raises the paid seat count.
  await c.post('/app/team', { name: 'Second', email: 'second-pay@example.com', password: 'another long one' });
  assert.deepEqual(stripe.calls.at(-1), ['update', 'sub_1', { items: [{ id: 'si_1', quantity: 2 }] }]);

  // With a subscription, plan changes are handed to the Stripe portal.
  const change = await c.post('/app/billing/plan', { plan: 'firm' });
  assert.equal(change.status, 307);
  assert.equal(change.location, '/app/billing/portal');
  const portal = await c.post('/app/billing/portal');
  assert.equal(portal.location, 'https://billing.stripe.com/p/session/test');
  assert.deepEqual(stripe.calls.at(-1)[1], { customer: 'cus_1', locale: 'it', return_url: 'https://casefile.test/app/billing' });

  // The portal switched the price: the webhook moves the firm to the Firm plan.
  stripe.subs.get('sub_1').items.data[0].price.id = 'price_firm';
  await webhook({ type: 'customer.subscription.updated', data: { object: { id: 'sub_1' } } });
  assert.match((await c.get('/app/team')).text, /2 utenti attivi, senza limite/);

  // A failed payment is shown; cancelling drops the firm back to Solo.
  stripe.subs.get('sub_1').status = 'past_due';
  await webhook({ type: 'customer.subscription.updated', data: { object: { id: 'sub_1' } } });
  assert.match((await c.get('/app/billing')).text, /ultimo pagamento non è andato/);

  stripe.subs.get('sub_1').status = 'canceled';
  await webhook({ type: 'customer.subscription.deleted', data: { object: { id: 'sub_1' } } });
  assert.match((await c.get('/app/team')).text, /2 utenti attivi su 1/);
  assert.match((await c.get('/app/billing')).text, /Abbonati a Team/);
});

test('returning from checkout confirms the session, but only for the firm that paid', async () => {
  const payer = await signup('return@example.com');
  await payer.post('/app/billing/plan', { plan: 'firm' });
  const firmId = firmIdOf();
  stripe.subs.set('sub_2', subscription('sub_2', firmId, 'price_firm'));
  stripe.session = { id: 'cs_test_2', client_reference_id: String(firmId), subscription: 'sub_2' };

  const other = await signup('freeloader@example.com');
  await other.get('/app/billing?session_id=cs_test_2');
  assert.match((await other.get('/app/billing')).text, /Abbonati a Studio/);

  const back = await payer.get('/app/billing?session_id=cs_test_2');
  assert.equal(back.location, '/app/billing');
  const page = (await payer.get('/app/billing')).text;
  assert.match(page, /abbonamento è attivo/);
  assert.match(page, /Gestisci abbonamento/);
});

test('members cannot start a checkout or open the portal', async () => {
  const owner = await signup('boss@example.com');
  await owner.post('/app/billing/plan', { plan: 'practice' });
  stripe.subs.set('sub_3', subscription('sub_3', firmIdOf(), 'price_practice'));
  await webhook({ type: 'customer.subscription.created', data: { object: { id: 'sub_3' } } });
  await owner.post('/app/team', { name: 'Junior', email: 'junior-pay@example.com', password: 'junior password 1' });

  const junior = client();
  await junior.post('/login', { email: 'junior-pay@example.com', password: 'junior password 1' });
  await junior.get('/app');
  assert.equal((await junior.post('/app/billing/plan', { plan: 'firm' })).status, 403);
  assert.equal((await junior.post('/app/billing/portal')).status, 403);
});
