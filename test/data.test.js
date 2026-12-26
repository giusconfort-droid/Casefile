const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { FIRM_TABLES } = require('../src/firmdata');
const { loadLegal } = require('../src/legal');
const { signWebhookPayload } = require('../src/stripe');

const PASSWORD = 'correct horse battery';
const servers = [];
const dirs = [];
after(() => {
  servers.forEach((s) => { s.closeAllConnections(); s.close(); });
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'casefile-')); dirs.push(d); return d; };

async function start(opts = {}) {
  const app = createApp(opts);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  function browser() {
    let cookie = '';
    let csrf = '';
    async function request(url, form) {
      const res = await fetch(base + url, {
        method: form ? 'POST' : 'GET', redirect: 'manual',
        headers: { cookie, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
        body: form && new URLSearchParams({ _csrf: csrf, ...form }).toString(),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      const text = await res.text();
      csrf = /name="_csrf" value="([^"]+)"/.exec(text)?.[1] || csrf;
      return { status: res.status, location: res.headers.get('location'), type: res.headers.get('content-type'), text };
    }
    return request;
  }
  return { app, db: app.locals.db, base, browser };
}
async function owner(s, firm, email, extra = {}) {
  const c = s.browser();
  const res = await c('/signup', { firm, name: `Owner ${firm}`, email, password: PASSWORD, ...extra });
  assert.equal(res.status, 302);
  await c('/app');
  return c;
}
// A firm with a colleague and one record of every kind.
async function fill(s, c, tag) {
  await c('/app/clients', { name: `Cliente ${tag}`, email: `${tag}@cliente.example` });
  const clientId = /\/app\/clients\/(\d+)/.exec((await c('/app/clients')).text)[1];
  await c(`/app/clients/${clientId}`, { name: `Cliente ${tag}`, email: `${tag}@cliente.example`, notes: `segreto-${tag}` });
  const matter = (await c('/app/matters', { client_id: clientId, title: `Causa ${tag}`, hourly_rate: '200', opened_on: '2026-03-02' })).location;
  await c(`${matter}/deadlines`, { title: `Termine ${tag}`, due_on: '2026-05-01' });
  await c(`${matter}/time`, { worked_on: '2026-03-03', hours: '1,5', description: `Studio ${tag}`, billable: '1' });
  await c(`${matter}/notes`, { body: `Nota ${tag}` });
  return matter;
}
const rows = (db, table, firmId) => db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE firm_id = ?`, firmId).n;
const firmIdOf = (db, email) => db.get('SELECT firm_id FROM users WHERE email = ?', email)?.firm_id;

test('every table that belongs to a firm is exported and erased', async () => {
  const { db } = await start();
  const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((t) => t.name)
    .filter((t) => db.all(`PRAGMA table_info(${t})`).some((c) => c.name === 'firm_id'));
  assert.deepEqual([...FIRM_TABLES].sort(), tables.sort());
});

test('the export has everything of the firm, nothing of others and no passwords', async () => {
  const s = await start();
  const a = await owner(s, 'Studio A', 'a@example.com');
  const b = await owner(s, 'Studio B', 'b@example.com');
  await fill(s, a, 'alfa');
  await fill(s, b, 'beta');

  const full = await a('/app/data/completo.json');
  const data = JSON.parse(full.text);
  assert.equal(data.firm.name, 'Studio A');
  for (const t of ['clients', 'matters', 'deadlines', 'time_entries', 'notes', 'users']) assert.equal(data[t].length, 1, t);
  assert.doesNotMatch(full.text, /beta|Studio B|scrypt|password/);

  const expected = { clienti: 'segreto-alfa', pratiche: 'Causa alfa', scadenze: 'Termine alfa', ore: '1,50', note: 'Nota alfa' };
  for (const [sheet, value] of Object.entries(expected)) {
    const csv = await a(`/app/data/${sheet}.csv`);
    assert.match(csv.type, /text\/csv/);
    assert.ok(csv.text.includes(value), sheet);
    assert.doesNotMatch(csv.text, /beta/);
  }
  assert.equal((await a('/app/data/constructor.csv')).status, 404);
});

test('matters and notes can be deleted by the right people only', async () => {
  const s = await start();
  const c = await owner(s, 'Studio A', 'a@example.com');
  const other = await owner(s, 'Studio B', 'b@example.com');
  await c('/app/billing/plan', { plan: 'practice' });
  await c('/app/team', { name: 'Collega', email: 'm@example.com', password: PASSWORD, role: 'member' });
  const member = s.browser();
  assert.equal((await member('/login', { email: 'm@example.com', password: PASSWORD })).location, '/app');
  await member('/app');
  const matter = await fill(s, c, 'alfa');
  const { id: noteId } = s.db.get('SELECT id FROM notes');
  const { id: firmId } = s.db.get("SELECT id FROM firms WHERE name = 'Studio A'");

  await member(`/app/notes/${noteId}/delete`, {});
  assert.equal(rows(s.db, 'notes', firmId), 1, "a colleague cannot delete someone else's note");
  assert.equal((await other(`/app/notes/${noteId}/delete`, {})).status, 404);
  assert.equal((await member(`${matter}/delete`, { confirm: '2026-0001' })).status, 403);
  assert.equal((await other(`${matter}/delete`, { confirm: '2026-0001' })).status, 404);
  assert.equal((await member('/app/data')).status, 403);
  assert.equal((await member('/app/data/completo.json')).status, 403);
  assert.equal((await member('/app/data/delete', { confirm: 'Studio A', password: PASSWORD })).status, 403);

  await member(`${matter}/notes`, { body: 'mia' });
  await member(`/app/notes/${s.db.get("SELECT id FROM notes WHERE body = 'mia'").id}/delete`, {});
  assert.equal(rows(s.db, 'notes', firmId), 1, 'authors delete their own');

  await c(`${matter}/delete`, { confirm: 'sbagliato' });
  assert.equal(rows(s.db, 'matters', firmId), 1);
  assert.equal((await c(`${matter}/delete`, { confirm: '2026-0001' })).location, '/app/matters');
  for (const t of ['matters', 'deadlines', 'time_entries', 'notes']) assert.equal(rows(s.db, t, firmId), 0, t);
  assert.equal(rows(s.db, 'clients', firmId), 1, 'the client stays');
});

test('erasing a firm needs name and password, leaves others alone and no trace on disk', async () => {
  const file = path.join(tmp(), 'c.db');
  const s = await start({ dbPath: file });
  const other = await owner(s, 'Studio B', 'b@example.com');
  await fill(s, other, 'beta');
  const c = await owner(s, 'Studio A', 'a@example.com');
  await fill(s, c, 'alfa');
  const id = firmIdOf(s.db, 'a@example.com');

  await c('/app/data/delete', { confirm: 'Studio B', password: PASSWORD });
  await c('/app/data/delete', { confirm: 'Studio A', password: 'wrong password' });
  assert.equal(firmIdOf(s.db, 'a@example.com'), id);

  assert.equal((await c('/app/data/delete', { confirm: 'Studio A', password: PASSWORD })).location, '/deleted');
  for (const t of FIRM_TABLES) assert.equal(rows(s.db, t, id), 0, t);
  assert.equal((await c('/app')).location, '/login');
  assert.match((await other('/app/clients')).text, /Cliente beta/);
  const bytes = Buffer.concat([file, `${file}-wal`].filter(fs.existsSync).map((f) => fs.readFileSync(f)));
  assert.ok(!bytes.includes('segreto-alfa'), 'erased text is gone from the files');
  assert.ok(bytes.includes('segreto-beta'));

  // It was the newest firm: its number must not pass to the next one.
  await owner(s, 'Studio C', 'a@example.com');
  assert.ok(firmIdOf(s.db, 'a@example.com') > id);
});

test('subscriptions end before the data goes, and a failure keeps everything', async () => {
  const subs = new Map();
  let down = false;
  const client = {
    async getSubscription(id) { return subs.get(id); },
    async listSubscriptions(customer) {
      if (down) throw new Error('Stripe is down');
      return [...subs.values()].filter((x) => x.customer === customer && x.status !== 'canceled');
    },
    async cancelSubscription(id) { subs.get(id).status = 'canceled'; },
  };
  const s = await start({ stripe: { client, webhookSecret: 'whsec_t', prices: { practice: 'price_p', firm: 'price_f' } } });
  const c = await owner(s, 'Studio A', 'a@example.com');
  const id = firmIdOf(s.db, 'a@example.com');
  const add = (sid) => subs.set(sid, { id: sid, status: 'active', customer: 'cus_1', metadata: { firm_id: String(id) }, items: { data: [{ price: { id: 'price_p' } }] } });
  const webhook = async (sid) => {
    const payload = JSON.stringify({ type: 'customer.subscription.updated', data: { object: { id: sid } } });
    const res = await fetch(`${s.base}/webhooks/stripe`, { method: 'POST', body: payload, headers: { 'stripe-signature': signWebhookPayload(payload, 'whsec_t') } });
    assert.equal(res.status, 200);
  };
  add('sub_1');
  await webhook('sub_1');
  assert.equal(s.db.get('SELECT plan FROM firms WHERE id = ?', id).plan, 'practice');

  down = true;
  await c('/app/data/delete', { confirm: 'Studio A', password: PASSWORD });
  assert.equal(firmIdOf(s.db, 'a@example.com'), id);
  down = false;
  await c('/app/data/delete', { confirm: 'Studio A', password: PASSWORD });
  assert.equal(firmIdOf(s.db, 'a@example.com'), undefined);
  assert.equal(subs.get('sub_1').status, 'canceled');

  // A checkout tab left open and paid later: no firm to serve, so no charge goes on.
  add('sub_late');
  await webhook('sub_late');
  assert.equal(subs.get('sub_late').status, 'canceled');
});

function legalDir(version = '2027-01-15', body = '<h2>1. Titolare</h2><p>Testo</p>') {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'versione.txt'), `${version}\n`);
  for (const f of ['privacy', 'condizioni', 'trattamento-dati']) fs.writeFileSync(path.join(dir, `${f}.html`), body);
  return dir;
}

test('without documents nothing changes; unfinished ones stop the app', async () => {
  assert.equal(loadLegal('/does/not/exist'), null);
  assert.throws(() => loadLegal(legalDir('2027-01-15', '<p>[SEDE]</p>')), /campo da compilare: \[SEDE\]/);
  assert.throws(() => loadLegal(legalDir('presto')), /versione\.txt/);
  assert.throws(() => loadLegal(tmp()), /manca il file/);
  const s = await start();
  assert.doesNotMatch((await s.browser()('/signup')).text, /accept_terms/);
  assert.equal((await s.browser()('/privacy')).status, 404);
});

test('signing up records the accepted version; a new one asks the owner again', async () => {
  const dbPath = path.join(tmp(), 'c.db');
  const s = await start({ dbPath, legalDir: legalDir() });
  const anyone = s.browser();
  assert.match((await anyone('/')).text, /href="\/condizioni"/);
  assert.match((await anyone('/trattamento-dati')).text, /<h2>1\. Titolare<\/h2>/);
  const form = { firm: 'Studio A', name: 'Anna', email: 'a@example.com', password: PASSWORD };
  assert.equal((await anyone('/signup', form)).status, 400);
  assert.equal((await anyone('/signup', { ...form, accept_terms: '1' })).status, 400);
  await owner(s, 'Studio A', 'a@example.com', { accept_terms: '1', accept_clauses: '1' });
  const [first] = s.db.all('SELECT * FROM legal_acceptances');
  assert.equal(first.version, '2027-01-15');
  assert.ok(first.accepted_at);

  const next = await start({ dbPath, legalDir: legalDir('2027-06-01') });
  const c = next.browser();
  await c('/login', { email: 'a@example.com', password: PASSWORD });
  assert.equal((await c('/app/clients')).location, '/app/legal');
  assert.equal((await c('/app/data')).status, 200, 'leaving stays possible');
  assert.equal((await c('/app/billing/plan', { plan: 'practice' })).location, '/app/legal');
  await c('/app/legal');
  assert.equal((await c('/app/legal', { accept_terms: '1' })).location, '/app/legal');
  assert.equal((await c('/app/legal', { accept_terms: '1', accept_clauses: '1' })).location, '/app');
  assert.equal((await c('/app/clients')).status, 200);
  assert.equal(next.db.get('SELECT COUNT(*) AS n FROM legal_acceptances').n, 2);
});
