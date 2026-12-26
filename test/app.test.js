const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

let server;
let base;

before(async () => {
  const app = createApp({ dbPath: ':memory:' });
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

// A tiny browser: keeps the session cookie and the CSRF token of the last page.
function client() {
  let cookie = '';
  let csrf = '';
  async function request(path, { method = 'GET', form, token } = {}) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    let body;
    if (form) {
      const withToken = token === false ? form : { _csrf: token ?? csrf, ...form };
      body = new URLSearchParams(withToken).toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(base + path, { method, headers, body, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    const m = /name="_csrf" value="([^"]+)"/.exec(text);
    if (m) csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  return {
    get: (path) => request(path),
    post: (path, form, opts = {}) => request(path, { method: 'POST', form, ...opts }),
    async signup(firm, email) {
      const res = await request('/signup', {
        method: 'POST', token: false,
        form: { firm, name: `Owner of ${firm}`, email, password: 'correct horse battery' },
      });
      assert.equal(res.status, 302);
      await request('/app'); // picks up the CSRF token
    },
  };
}

async function addClientAndMatter(c, title) {
  await c.post('/app/clients', { name: `Client for ${title}` });
  const list = await c.get('/app/clients');
  const clientId = /\/app\/clients\/(\d+)/.exec(list.text)[1];
  return c.post('/app/matters', { client_id: clientId, title, hourly_rate: '200', opened_on: '2026-03-02' });
}

test('the app requires a session', async () => {
  const res = await client().get('/app');
  assert.equal(res.status, 302);
  assert.equal(res.location, '/login');
});

test('sign up, open a matter, log time and see it on the dashboard', async () => {
  const c = client();
  await c.signup('Alpha Law', 'alpha@example.com');
  const created = await addClientAndMatter(c, 'Alpha v. Beta');
  assert.equal(created.status, 302);
  const matterPath = created.location;

  const page = await c.get(matterPath);
  assert.match(page.text, /2026-0001/);

  await c.post(`${matterPath}/time`, { worked_on: '2026-03-03', hours: '1.5', description: 'Drafting', billable: '1' });
  await c.post(`${matterPath}/deadlines`, { title: 'File defence', due_on: '2020-01-01' });

  const dash = await c.get('/app');
  assert.match(dash.text, /300,00\s€/); // 1,5 h a 200
  assert.match(dash.text, /In ritardo/);

  const csv = await c.get(`${matterPath}/time.csv`);
  assert.match(csv.text, /"Drafting";"1,50";"200,00";"300,00"/);

  await c.post(`${matterPath}/bill`, {});
  assert.match((await c.get('/app')).text, /0,00\s€/);
});

test('a firm cannot read or change another firm\'s records', async () => {
  const a = client();
  await a.signup('Firm A', 'a@example.com');
  const created = await addClientAndMatter(a, 'Secret merger');
  const matterPath = created.location;
  const clientPath = /\/app\/clients\/\d+/.exec((await a.get('/app/clients')).text)[0];

  const b = client();
  await b.signup('Firm B', 'b@example.com');
  assert.equal((await b.get(matterPath)).status, 404);
  assert.equal((await b.get(clientPath)).status, 404);
  assert.equal((await b.get(`${matterPath}/time.csv`)).status, 404);
  assert.equal((await b.post(`${matterPath}/deadlines`, { title: 'x', due_on: '2026-01-01' })).status, 404);
  assert.equal((await b.post(`${matterPath}/notes`, { body: 'x' })).status, 404);
  assert.doesNotMatch((await b.get('/app/matters?status=all')).text, /Secret merger/);
  assert.doesNotMatch((await b.get('/app/conflicts?q=Secret')).text, /Secret merger/);

  // B cannot attach a matter to A's client either.
  const clientId = clientPath.split('/').pop();
  const res = await b.post('/app/matters', { client_id: clientId, title: 'Hijack', opened_on: '2026-03-02' });
  assert.equal(res.status, 400);
});

test('posts without a valid CSRF token are refused', async () => {
  const c = client();
  await c.signup('Token Law', 'token@example.com');
  assert.equal((await c.post('/app/clients', { name: 'Nope' }, { token: 'wrong' })).status, 403);
  assert.equal((await c.post('/app/clients', { name: 'Nope' }, { token: false })).status, 403);
  assert.doesNotMatch((await c.get('/app/clients')).text, /Nope/);
});

test('cross-site posts are refused', async () => {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
    body: 'email=a@example.com&password=x',
  });
  assert.equal(res.status, 403);
});

test('the Solo plan limits matters and seats until the firm upgrades', async () => {
  const c = client();
  await c.signup('Solo Law', 'solo@example.com');
  for (let i = 1; i <= 5; i += 1) {
    assert.equal((await addClientAndMatter(c, `Matter ${i}`)).status, 302);
  }
  const sixth = await addClientAndMatter(c, 'Matter 6');
  assert.equal(sixth.status, 400);
  assert.match(sixth.text, /consente 5 pratiche aperte/);

  await c.post('/app/team', { name: 'Second', email: 'second@example.com', password: 'another long one' });
  assert.match((await c.get('/app/team')).text, /include 1 utente/);

  await c.post('/app/billing/plan', { plan: 'practice' });
  assert.equal((await addClientAndMatter(c, 'Matter 6')).status, 302);
  await c.post('/app/team', { name: 'Second', email: 'second@example.com', password: 'another long one' });
  assert.match((await c.get('/app/team')).text, /second@example\.com/);

  // Too big for Solo now, so the downgrade is refused.
  await c.post('/app/billing/plan', { plan: 'solo' });
  assert.match((await c.get('/app/billing')).text, /Riduci prima l&#39;utilizzo/);
});

test('members cannot do owner-only things, and deactivated users are signed out', async () => {
  const owner = client();
  await owner.signup('Roles Law', 'roles@example.com');
  await owner.post('/app/billing/plan', { plan: 'practice' });
  await owner.post('/app/team', { name: 'Junior', email: 'junior@example.com', password: 'junior password 1' });

  const junior = client();
  const login = await junior.post('/login', { email: 'junior@example.com', password: 'junior password 1' }, { token: false });
  assert.equal(login.status, 302);
  await junior.get('/app');
  assert.equal((await junior.post('/app/billing/plan', { plan: 'firm' })).status, 403);
  assert.equal((await junior.post('/app/team', { name: 'X', email: 'x@example.com', password: 'long password 12' })).status, 403);

  const id = /\/app\/team\/(\d+)\/active/.exec((await owner.get('/app/team')).text)[1];
  await owner.post(`/app/team/${id}/active`, {});
  assert.equal((await junior.get('/app')).location, '/login');
  const again = await junior.post('/login', { email: 'junior@example.com', password: 'junior password 1' }, { token: false });
  assert.equal(again.status, 401);
});

test('a wrong password does not sign in', async () => {
  const c = client();
  await c.signup('Pass Law', 'pass@example.com');
  const res = await client().post('/login', { email: 'pass@example.com', password: 'not the password' }, { token: false });
  assert.equal(res.status, 401);
});
