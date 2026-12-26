const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

let server;
let base;
before(async () => {
  const app = createApp({ production: true });
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const post = (path, form, cookie = '') => fetch(base + path, {
  method: 'POST', redirect: 'manual', headers: { cookie }, body: new URLSearchParams(form),
});

test('health check answers and HTTPS is enforced', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.deepEqual(await res.json(), { ok: true });
  assert.match(res.headers.get('strict-transport-security'), /max-age/);
});

test('without Stripe, paid plans are closed and setup details stay private', async () => {
  const res = await post('/signup', { firm: 'Uno', name: 'Anna', email: 'a@uno.it', password: 'una password lunga' });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const page = async (path) => (await fetch(base + path, { headers: { cookie } })).text();
  const billing = await page('/app/billing');
  assert.match(billing, /non sono ancora disponibili/);
  assert.doesNotMatch(billing, /Passa a/);
  const csrf = /name="_csrf" value="([^"]+)"/.exec(billing)[1];
  assert.equal((await post('/app/billing/plan', { _csrf: csrf, plan: 'firm' }, cookie)).status, 409);
  assert.doesNotMatch(await page('/app/connect'), /STRIPE_|Crea account/);
  const direct = await post('/app/connect/account', { _csrf: csrf, display_name: 'Uno', contact_email: 'a@uno.it' }, cookie);
  assert.equal(direct.status, 503);
  assert.doesNotMatch(await direct.text(), /STRIPE_/);
});

test('failed logins lock the address and email pair, not everyone behind it', async () => {
  const login = async (email, password = 'sbagliata') => (await post('/login', { email, password })).status;
  for (let i = 0; i < 10; i += 1) assert.equal(await login('vittima@uno.it'), 401);
  assert.equal(await login('vittima@uno.it'), 429);
  assert.equal(await login('a@uno.it', 'una password lunga'), 302);
  for (let i = 0; i < 40; i += 1) await login(`x${i}@uno.it`);
  assert.equal(await login('a@uno.it', 'una password lunga'), 429, 'one address cannot try many emails');
});
