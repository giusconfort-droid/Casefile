const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { openDb } = require('./db');
const { PLANS } = require('./plans');
const { hashPassword, verifyPassword } = require('./passwords');
const { createStripeClient, verifyWebhookSignature } = require('./stripe');
const { createConnect } = require('./connect');
const { loadLegal } = require('./legal');
const { SHEETS, sheetRows, exportFirm, createFirm, deleteFirm, deleteMatter } = require('./firmdata');

const SESSION_DAYS = 14;
const STATUSES = ['open', 'pending', 'closed'];
const PRACTICE_AREAS = [
  'Contenzioso civile', 'Societario', 'Penale', 'Lavoro', 'Famiglia',
  'Immigrazione', 'Proprietà intellettuale', 'Immobiliare', 'Tributario', 'Successioni', 'Altro',
];
// Verified against when the email is unknown, so both cases take the same time.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const todayISO = () => new Date().toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso) + n * 864e5).toISOString().slice(0, 10);

function isDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function toId(v) {
  if (!/^\d{1,12}$/.test(String(v))) throw httpError(404, 'Pagina non trovata.');
  return Number(v);
}
function parseMoney(v) {
  const s = str(v, 20).replace(',', '.');
  if (s === '') return 0;
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}
function parseHours(v) {
  const s = str(v, 10).replace(',', '.');
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(s)) return null;
  const minutes = Math.round(Number(s) * 60);
  return minutes > 0 && minutes <= 24 * 60 ? minutes : null;
}
function isEmail(s) {
  return s.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}
function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheets running it as a formula
  return `"${s.replace(/"/g, '""')}"`;
}
// Italian spreadsheets expect semicolons and decimal commas; the BOM keeps accents right.
function sendCsv(res, filename, rows) {
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"` });
  res.send(`\uFEFF${rows.map((row) => row.map(csvCell).join(';')).join('\r\n')}\r\n`);
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function createApp(opts = {}) {
  const { dbPath = ':memory:', secureCookies = false, trustProxy = false, currency = 'EUR', appUrl = '', production = false } = opts;
  const db = openDb(dbPath);
  const legal = loadLegal(opts.legalDir);

  // Billing is live only when Stripe is fully configured. Otherwise plan changes
  // are immediate and free (demo mode), except in production, where they are off.
  const sc = opts.stripe || {};
  const billing = sc.webhookSecret && sc.prices?.practice && sc.prices?.firm && (sc.client || sc.secretKey)
    ? {
      client: sc.client || createStripeClient({ secretKey: sc.secretKey }),
      webhookSecret: sc.webhookSecret,
      prices: { practice: sc.prices.practice, firm: sc.prices.firm },
    }
    : null;
  const planForPrice = (priceId) => Object.keys(billing.prices).find((k) => billing.prices[k] === priceId) || null;
  const app = express();
  const baseUrl = (req) => appUrl || `${req.protocol}://${req.get('host')}`;
  app.locals.db = db;
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', 1);
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));

  const moneyFmt = new Intl.NumberFormat('it-IT', { style: 'currency', currency, useGrouping: 'always' });
  const dateFmt = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  Object.assign(app.locals, {
    PLANS, STATUSES, PRACTICE_AREAS, legal,
    billingLive: Boolean(billing),
    billingDemo: !billing && !production,
    money: (cents) => moneyFmt.format((cents || 0) / 100),
    hours: (minutes) => ((minutes || 0) / 60).toLocaleString('it-IT', { maximumFractionDigits: 2 }),
    fmtDate: (iso) => (iso ? dateFmt.format(new Date(`${iso.slice(0, 10)}T00:00:00Z`)) : ''),
    statusLabel: (s) => ({ open: 'aperta', pending: 'in attesa', closed: 'chiusa' }[s] || s),
    roleLabel: (r) => (r === 'owner' ? 'titolare' : 'collaboratore'),
    usersLabel: (n) => (n === Infinity ? 'Utenti illimitati' : `${n} ${n === 1 ? 'utente' : 'utenti'}`),
    mattersLabel: (n) => (n === Infinity ? 'Pratiche illimitate' : `${n} pratiche aperte`),
    price: (plan) => (plan.price === 0 ? 'Gratis' : moneyFmt.format(plan.price).replace(',00', '')),
  });

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; form-action 'self' https://checkout.stripe.com https://billing.stripe.com https://connect.stripe.com; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      ...(production ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    });
    next();
  });
  app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));

  // For the hosting platform: the process is up and the database answers.
  app.get('/healthz', (req, res) => {
    db.get('SELECT 1 FROM firms LIMIT 1');
    res.json({ ok: true });
  });

  // ---- Stripe webhook (needs the raw body, so it sits before the parsers) --
  // Events only tell us which subscription changed; the state we store always
  // comes from a fresh read of that subscription, so order and replays are safe.
  function applySubscription(sub) {
    const firm = db.get('SELECT id, stripe_subscription_id FROM firms WHERE id = ?', Number(sub.metadata?.firm_id) || 0);
    if (!firm) return false;
    const customer = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id || null;
    const plan = planForPrice(sub.items?.data?.[0]?.price?.id);
    if (['active', 'trialing', 'past_due'].includes(sub.status) && plan) {
      db.run('UPDATE firms SET plan = ?, stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = ? WHERE id = ?',
        plan, customer, sub.id, sub.status, firm.id);
    } else if (['canceled', 'unpaid', 'incomplete_expired'].includes(sub.status)
      && (!firm.stripe_subscription_id || firm.stripe_subscription_id === sub.id)) {
      db.run("UPDATE firms SET plan = 'solo', stripe_subscription_id = NULL, subscription_status = NULL WHERE id = ?", firm.id);
    }
    return true;
  }
  app.post('/webhooks/stripe', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    if (!billing) return res.status(404).send('Billing is not configured');
    if (!Buffer.isBuffer(req.body) || !verifyWebhookSignature(req.body, req.get('stripe-signature'), billing.webhookSecret)) {
      return res.status(400).send('Bad signature');
    }
    let event;
    try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).send('Bad payload'); }
    const obj = event?.data?.object || {};
    let subscriptionId = null;
    if (event.type === 'checkout.session.completed') subscriptionId = typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id;
    else if (String(event.type).startsWith('customer.subscription.')) subscriptionId = obj.id;
    if (subscriptionId) {
      const sub = await billing.client.getSubscription(subscriptionId);
      // A checkout left open can be paid after the firm was erased: stop it there.
      const erased = db.get('SELECT 1 FROM deleted_firms WHERE id = ?', Number(sub.metadata?.firm_id) || 0);
      if (!erased) applySubscription(sub);
      else if (!['canceled', 'incomplete_expired'].includes(sub.status)) {
        console.error(`Subscription ${sub.id} belongs to an erased firm: cancelled. Check whether to refund it.`);
        await billing.client.cancelSubscription(sub.id);
      }
    }
    res.json({ received: true });
  });

  // ---- Stripe Connect (src/connect.js) -----------------------------------
  const connect = createConnect({
    db, config: { currency, showSetup: !production, ...opts.connect }, flash, baseUrl, requireOwner, parseMoney,
  });
  connect.mountWebhooks(app); // raw body too

  app.use(express.urlencoded({ extended: false, limit: '50kb' }));

  // Reject form posts that a different site initiated.
  app.use((req, res, next) => {
    if (req.method !== 'POST') return next();
    const origin = req.get('origin');
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch { /* malformed */ }
      if (host !== req.get('host')) return next(httpError(403, 'Richiesta proveniente da un altro sito: bloccata.'));
    }
    next();
  });

  // ---- sessions -----------------------------------------------------------
  function setSessionCookie(res, value, maxAgeSeconds) {
    const parts = [`sid=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
    if (secureCookies) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
  }
  function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const csrf = crypto.randomBytes(24).toString('hex');
    const expires = Date.now() + SESSION_DAYS * 864e5;
    db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
    db.run('INSERT INTO sessions (id_hash, user_id, csrf, expires_at) VALUES (?, ?, ?, ?)', sha256(token), userId, csrf, expires);
    setSessionCookie(res, token, SESSION_DAYS * 86400);
  }
  function flash(req, type, text) {
    if (req.session) db.run('UPDATE sessions SET flash = ? WHERE id_hash = ?', JSON.stringify({ type, text }), req.session.id_hash);
  }

  app.use((req, res, next) => {
    res.locals.user = null;
    res.locals.firm = null;
    res.locals.flash = null;
    res.locals.csrf = '';
    const match = /(?:^|;\s*)sid=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '');
    if (!match) return next();
    const row = db.get(
      `SELECT s.id_hash, s.csrf, s.flash, u.id AS user_id, u.name, u.email, u.role, u.firm_id,
              f.name AS firm_name, f.plan, f.stripe_customer_id, f.stripe_subscription_id, f.subscription_status
         FROM sessions s JOIN users u ON u.id = s.user_id JOIN firms f ON f.id = u.firm_id
        WHERE s.id_hash = ? AND s.expires_at > ? AND u.active = 1`,
      sha256(match[1]), Date.now(),
    );
    if (!row) return next();
    req.session = { id_hash: row.id_hash, csrf: row.csrf };
    req.user = { id: row.user_id, name: row.name, email: row.email, role: row.role };
    req.firm = {
      id: row.firm_id, name: row.firm_name, plan: PLANS[row.plan] || PLANS.solo,
      customerId: row.stripe_customer_id, subscriptionId: row.stripe_subscription_id, subscriptionStatus: row.subscription_status,
    };
    Object.assign(res.locals, { user: req.user, firm: req.firm, csrf: row.csrf });
    if (row.flash && req.method === 'GET') {
      try { res.locals.flash = JSON.parse(row.flash); } catch { /* ignore */ }
      db.run('UPDATE sessions SET flash = NULL WHERE id_hash = ?', row.id_hash);
    }
    next();
  });

  function requireAuth(req, res, next) {
    if (!req.user) {
      if (req.method === 'GET') return res.redirect('/login');
      return next(httpError(401, 'Accedi di nuovo.'));
    }
    if (req.method === 'POST' && !safeEqual((req.body || {})._csrf, req.session.csrf)) {
      return next(httpError(403, 'Il modulo è scaduto. Torna indietro, ricarica la pagina e riprova.'));
    }
    res.set('Cache-Control', 'no-store');
    next();
  }
  function requireOwner(req, res, next) {
    if (req.user.role !== 'owner') return next(httpError(403, 'Solo il titolare dello studio può farlo.'));
    next();
  }

  // ---- public pages ------------------------------------------------------
  app.get('/', (req, res) => res.render('landing'));

  connect.mountStore(app);

  // The legal documents, once they are ready (see src/legal.js).
  for (const [slug, doc] of Object.entries(legal?.docs || {})) {
    app.get(`/${slug}`, (req, res) => res.render('legal', { doc }));
  }
  const acceptedLegal = (body) => body.accept_terms === '1' && body.accept_clauses === '1';
  const LEGAL_ERROR = 'Per continuare accetta i documenti e approva le clausole indicate.';
  const recordLegal = (firmId, userId) => db.run('INSERT INTO legal_acceptances (firm_id, user_id, version) VALUES (?, ?, ?)', firmId, userId, legal.version);

  app.get('/deleted', (req, res) => res.render('deleted'));

  app.get('/signup', (req, res) => {
    if (req.user) return res.redirect('/app');
    res.render('signup', { error: null, values: {} });
  });

  app.post('/signup', (req, res) => {
    const b = req.body || {};
    const values = { firm: str(b.firm, 120), name: str(b.name, 120), email: str(b.email).toLowerCase() };
    const password = String(b.password ?? '');
    let error = null;
    if (!values.firm || !values.name) error = 'Inserisci il nome dello studio e il tuo nome.';
    else if (!isEmail(values.email)) error = 'Inserisci un indirizzo email valido.';
    else if (password.length < 10 || password.length > 200) error = 'Scegli una password di almeno 10 caratteri.';
    else if (db.get('SELECT 1 FROM users WHERE email = ?', values.email)) error = 'Questa email ha già un account: accedi.';
    else if (legal && !acceptedLegal(b)) error = LEGAL_ERROR;
    if (error) return res.status(400).render('signup', { error, values });

    const userId = db.tx(() => {
      const firmId = createFirm(db, values.firm);
      const user = db.run(
        "INSERT INTO users (firm_id, email, name, role, password_hash) VALUES (?, ?, ?, 'owner', ?)",
        firmId, values.email, values.name, hashPassword(password),
      );
      if (legal) recordLegal(firmId, user.lastInsertRowid);
      return user.lastInsertRowid;
    });
    startSession(res, userId);
    res.redirect('/app');
  });

  app.get('/login', (req, res) => {
    if (req.user) return res.redirect('/app');
    res.render('login', { error: null, email: '' });
  });

  // Failed logins per address, and per address and email; fine for a single process.
  // The per-address limit is looser: behind a proxy or an office network many
  // people can share one address.
  const attempts = new Map(); // key -> { count, resetAt }
  const LIMITS = { pair: 10, ip: 50 };
  app.post('/login', (req, res) => {
    const b = req.body || {};
    const email = str(b.email).toLowerCase();
    const now = Date.now();
    for (const [k, v] of attempts) if (v.resetAt < now) attempts.delete(k);
    const keys = { pair: `${req.ip} ${email}`, ip: req.ip };
    if (Object.entries(keys).some(([kind, k]) => (attempts.get(k)?.count || 0) >= LIMITS[kind])) {
      return res.status(429).render('login', { error: 'Troppi tentativi. Riprova tra qualche minuto.', email });
    }
    const user = db.get('SELECT id, password_hash, active FROM users WHERE email = ?', email);
    const ok = verifyPassword(String(b.password ?? ''), user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok || !user.active) {
      for (const k of Object.values(keys)) {
        const cur = attempts.get(k) || { count: 0, resetAt: now + 15 * 60e3 };
        cur.count += 1;
        attempts.set(k, cur);
      }
      return res.status(401).render('login', { error: 'Email e password non corrispondono a un account attivo.', email });
    }
    attempts.delete(keys.pair);
    startSession(res, user.id);
    res.redirect('/app');
  });

  app.post('/logout', requireAuth, (req, res) => {
    db.run('DELETE FROM sessions WHERE id_hash = ?', req.session.id_hash);
    setSessionCookie(res, '', 0);
    res.redirect('/');
  });

  // ---- the app -----------------------------------------------------------
  const r = express.Router();
  app.use('/app', requireAuth, r);

  // A new version of the documents: the owner accepts it before going on. Leaving
  // stays possible without accepting: export, erase, cancel the subscription.
  const mustAccept = (req) => legal && req.user.role === 'owner'
    && !db.get('SELECT 1 FROM legal_acceptances WHERE firm_id = ? AND version = ?', req.firm.id, legal.version);
  r.use((req, res, next) => {
    if (/^\/(legal|account|data|billing(?!\/plan)|connect\/portal)(\/|$)/.test(req.path) || !mustAccept(req)) return next();
    res.redirect(303, '/app/legal');
  });
  r.get('/legal', (req, res) => {
    if (!mustAccept(req)) return res.redirect('/app');
    res.render('legal_accept', { nav: '' });
  });
  r.post('/legal', requireOwner, (req, res) => {
    if (!mustAccept(req)) return res.redirect('/app');
    if (!acceptedLegal(req.body)) { flash(req, 'error', LEGAL_ERROR); return res.redirect('/app/legal'); }
    recordLegal(req.firm.id, req.user.id);
    flash(req, 'ok', 'Grazie, accettazione registrata.');
    res.redirect('/app');
  });

  // Every lookup below is scoped by firm_id: that is the tenant boundary.
  const getClient = (firmId, id) => {
    const row = db.get('SELECT * FROM clients WHERE firm_id = ? AND id = ?', firmId, toId(id));
    if (!row) throw httpError(404, 'Cliente non trovato.');
    return row;
  };
  const getMatter = (firmId, id) => {
    const row = db.get(
      `SELECT m.*, c.name AS client_name FROM matters m JOIN clients c ON c.id = m.client_id
        WHERE m.firm_id = ? AND m.id = ?`, firmId, toId(id),
    );
    if (!row) throw httpError(404, 'Pratica non trovata.');
    return row;
  };
  const usage = (firmId) => ({
    users: db.get('SELECT COUNT(*) AS n FROM users WHERE firm_id = ? AND active = 1', firmId).n,
    openMatters: db.get("SELECT COUNT(*) AS n FROM matters WHERE firm_id = ? AND status != 'closed'", firmId).n,
  });
  // Paid plans bill per active user, so the subscription quantity follows the team.
  async function syncSeats(req) {
    if (!billing || !req.firm.subscriptionId) return;
    try {
      const sub = await billing.client.getSubscription(req.firm.subscriptionId);
      const item = sub.items?.data?.[0];
      const seats = usage(req.firm.id).users;
      if (item && item.quantity !== seats) {
        await billing.client.updateSubscription(sub.id, { items: [{ id: item.id, quantity: seats }] });
      }
    } catch (err) {
      console.error('Seat sync failed', err);
      flash(req, 'error', 'Il team è stato modificato, ma non è stato possibile aggiornare l\'abbonamento. Apri Piano e abbonamento e scegli Gestisci abbonamento per controllare il numero di utenti.');
    }
  }
  const teamOf = (firmId) => db.all('SELECT id, name FROM users WHERE firm_id = ? AND active = 1 ORDER BY name', firmId);

  r.get('/', (req, res) => {
    const f = req.firm.id;
    const today = todayISO();
    const stats = {
      openMatters: usage(f).openMatters,
      overdue: db.get('SELECT COUNT(*) AS n FROM deadlines WHERE firm_id = ? AND done = 0 AND due_on < ?', f, today).n,
      dueSoon: db.get('SELECT COUNT(*) AS n FROM deadlines WHERE firm_id = ? AND done = 0 AND due_on BETWEEN ? AND ?', f, today, addDays(today, 7)).n,
      unbilled: db.get('SELECT COALESCE(SUM(minutes * rate), 0) AS n FROM time_entries WHERE firm_id = ? AND billable = 1 AND billed = 0', f).n / 60,
      monthMinutes: db.get('SELECT COALESCE(SUM(minutes), 0) AS n FROM time_entries WHERE firm_id = ? AND worked_on >= ?', f, `${today.slice(0, 7)}-01`).n,
    };
    const deadlines = db.all(
      `SELECT d.*, m.title AS matter_title, m.number, u.name AS assignee
         FROM deadlines d JOIN matters m ON m.id = d.matter_id LEFT JOIN users u ON u.id = d.assigned_to
        WHERE d.firm_id = ? AND d.done = 0 ORDER BY d.due_on LIMIT 8`, f,
    );
    const matters = db.all(
      `SELECT m.id, m.number, m.title, m.status, c.name AS client_name
         FROM matters m JOIN clients c ON c.id = m.client_id
        WHERE m.firm_id = ? AND m.status != 'closed' ORDER BY m.id DESC LIMIT 6`, f,
    );
    const any = (table) => Boolean(db.get(`SELECT 1 FROM ${table} WHERE firm_id = ? LIMIT 1`, f));
    const setup = { client: any('clients'), matter: any('matters'), deadline: any('deadlines'), time: any('time_entries') };
    res.render('dashboard', { nav: 'dashboard', stats, deadlines, matters, today, setup });
  });

  // clients
  r.get('/clients', (req, res) => {
    const clients = db.all(
      `SELECT c.*, (SELECT COUNT(*) FROM matters m WHERE m.client_id = c.id AND m.status != 'closed') AS open_matters
         FROM clients c WHERE c.firm_id = ? ORDER BY c.name COLLATE NOCASE`, req.firm.id,
    );
    res.render('clients', { nav: 'clients', clients });
  });
  r.post('/clients', (req, res) => {
    const b = req.body;
    const name = str(b.name, 160);
    const email = str(b.email);
    if (!name) { flash(req, 'error', 'Inserisci il nome del cliente.'); return res.redirect('/app/clients'); }
    if (email && !isEmail(email)) { flash(req, 'error', 'L\'indirizzo email non sembra corretto.'); return res.redirect('/app/clients'); }
    const out = db.run('INSERT INTO clients (firm_id, name, email, phone) VALUES (?, ?, ?, ?)', req.firm.id, name, email, str(b.phone, 40));
    flash(req, 'ok', `${name} aggiunto.`);
    res.redirect(b.then === 'matter' ? `/app/matters/new?client=${out.lastInsertRowid}` : '/app/clients');
  });
  r.get('/clients/:id', (req, res) => {
    const client = getClient(req.firm.id, req.params.id);
    const matters = db.all('SELECT id, number, title, status, opened_on FROM matters WHERE firm_id = ? AND client_id = ? ORDER BY id DESC', req.firm.id, client.id);
    res.render('client', { nav: 'clients', client, matters });
  });
  r.post('/clients/:id', (req, res) => {
    const client = getClient(req.firm.id, req.params.id);
    const b = req.body;
    const name = str(b.name, 160);
    const email = str(b.email);
    if (!name || (email && !isEmail(email))) {
      flash(req, 'error', 'Inserisci un nome e, se la indichi, un\'email valida.');
    } else {
      db.run('UPDATE clients SET name = ?, email = ?, phone = ?, notes = ? WHERE id = ? AND firm_id = ?',
        name, email, str(b.phone, 40), str(b.notes, 4000), client.id, req.firm.id);
      flash(req, 'ok', 'Cliente salvato.');
    }
    res.redirect(`/app/clients/${client.id}`);
  });
  r.post('/clients/:id/delete', (req, res) => {
    const client = getClient(req.firm.id, req.params.id);
    if (db.get('SELECT 1 FROM matters WHERE client_id = ? AND firm_id = ?', client.id, req.firm.id)) {
      flash(req, 'error', 'Questo cliente ha pratiche in archivio e non può essere eliminato.');
      return res.redirect(`/app/clients/${client.id}`);
    }
    db.run('DELETE FROM clients WHERE id = ? AND firm_id = ?', client.id, req.firm.id);
    flash(req, 'ok', `${client.name} eliminato.`);
    res.redirect('/app/clients');
  });

  // matters
  r.get('/matters', (req, res) => {
    const status = STATUSES.includes(req.query.status) ? req.query.status : (req.query.status === 'all' ? 'all' : 'active');
    const q = str(req.query.q, 100);
    const where = ['m.firm_id = ?'];
    const params = [req.firm.id];
    if (status === 'active') where.push("m.status != 'closed'");
    else if (status !== 'all') { where.push('m.status = ?'); params.push(status); }
    if (q) {
      where.push("(m.title LIKE ? ESCAPE '\\' OR m.number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')");
      const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      params.push(like, like, like);
    }
    const matters = db.all(
      `SELECT m.*, c.name AS client_name,
              (SELECT MIN(due_on) FROM deadlines d WHERE d.matter_id = m.id AND d.done = 0) AS next_due
         FROM matters m JOIN clients c ON c.id = m.client_id
        WHERE ${where.join(' AND ')} ORDER BY m.id DESC`, ...params,
    );
    res.render('matters', { nav: 'matters', matters, status, q, today: todayISO() });
  });

  const matterForm = (req, res, values, error) => {
    const clients = db.all('SELECT id, name FROM clients WHERE firm_id = ? ORDER BY name COLLATE NOCASE', req.firm.id);
    res.status(error ? 400 : 200).render('matter_new', { nav: 'matters', clients, values, error, today: todayISO() });
  };
  r.get('/matters/new', (req, res) => matterForm(req, res, { client_id: Number(req.query.client) || 0 }, null));

  function readMatter(req) {
    const b = req.body;
    const values = {
      client_id: Number(b.client_id) || 0,
      title: str(b.title, 200),
      practice_area: PRACTICE_AREAS.includes(b.practice_area) ? b.practice_area : '',
      opposing_party: str(b.opposing_party, 200),
      description: str(b.description, 4000),
      hourly_rate: str(b.hourly_rate, 20),
      opened_on: str(b.opened_on, 10),
    };
    const rate = parseMoney(values.hourly_rate);
    let error = null;
    if (!values.title) error = 'Dai un titolo alla pratica.';
    else if (!db.get('SELECT 1 FROM clients WHERE firm_id = ? AND id = ?', req.firm.id, values.client_id)) error = 'Scegli un cliente.';
    else if (rate === null) error = 'Inserisci la tariffa oraria come numero, ad esempio 180 oppure 180,50.';
    else if (!isDate(values.opened_on)) error = 'Inserisci la data di apertura della pratica.';
    return { values, rate, error };
  }

  r.post('/matters', (req, res) => {
    const { values, rate, error } = readMatter(req);
    if (error) return matterForm(req, res, values, error);
    const plan = req.firm.plan;
    if (usage(req.firm.id).openMatters >= plan.maxOpenMatters) {
      return matterForm(req, res, values,
        `Il piano ${plan.name} consente ${plan.maxOpenMatters} pratiche aperte. Chiudi una pratica o passa a un piano superiore in Piano e abbonamento.`);
    }
    const id = db.tx(() => {
      const year = values.opened_on.slice(0, 4);
      const last = db.get('SELECT MAX(number) AS n FROM matters WHERE firm_id = ? AND number LIKE ?', req.firm.id, `${year}-%`).n;
      const seq = last ? Number(last.slice(5)) + 1 : 1;
      return db.run(
        `INSERT INTO matters (firm_id, client_id, number, title, practice_area, opposing_party, description, hourly_rate, opened_on)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        req.firm.id, values.client_id, `${year}-${String(seq).padStart(4, '0')}`, values.title, values.practice_area,
        values.opposing_party, values.description, rate, values.opened_on,
      ).lastInsertRowid;
    });
    flash(req, 'ok', 'Pratica aperta.');
    res.redirect(`/app/matters/${id}`);
  });

  r.get('/matters/:id', (req, res) => {
    const f = req.firm.id;
    const matter = getMatter(f, req.params.id);
    const deadlines = db.all(
      `SELECT d.*, u.name AS assignee FROM deadlines d LEFT JOIN users u ON u.id = d.assigned_to
        WHERE d.firm_id = ? AND d.matter_id = ? ORDER BY d.done, d.due_on`, f, matter.id,
    );
    const entries = db.all(
      `SELECT t.*, u.name AS user_name FROM time_entries t JOIN users u ON u.id = t.user_id
        WHERE t.firm_id = ? AND t.matter_id = ? ORDER BY t.worked_on DESC, t.id DESC`, f, matter.id,
    );
    const notes = db.all(
      `SELECT n.*, u.name AS user_name FROM notes n JOIN users u ON u.id = n.user_id
        WHERE n.firm_id = ? AND n.matter_id = ? ORDER BY n.id DESC`, f, matter.id,
    );
    const totals = { minutes: 0, unbilled: 0 };
    for (const e of entries) {
      totals.minutes += e.minutes;
      if (e.billable && !e.billed) totals.unbilled += Math.round((e.minutes * e.rate) / 60);
    }
    const clients = db.all('SELECT id, name FROM clients WHERE firm_id = ? ORDER BY name COLLATE NOCASE', f);
    res.render('matter', { nav: 'matters', matter, deadlines, entries, notes, totals, clients, team: teamOf(f), today: todayISO() });
  });

  r.post('/matters/:id', (req, res) => {
    const matter = getMatter(req.firm.id, req.params.id);
    const back = `/app/matters/${matter.id}`;
    const { values, rate, error } = readMatter(req);
    const status = STATUSES.includes(req.body.status) ? req.body.status : matter.status;
    if (error) { flash(req, 'error', error); return res.redirect(back); }
    const plan = req.firm.plan;
    if (matter.status === 'closed' && status !== 'closed' && usage(req.firm.id).openMatters >= plan.maxOpenMatters) {
      flash(req, 'error', `Il piano ${plan.name} consente ${plan.maxOpenMatters} pratiche aperte: per ora questa non può essere riaperta.`);
      return res.redirect(back);
    }
    const closedOn = status === 'closed' ? (matter.closed_on || todayISO()) : null;
    db.run(
      `UPDATE matters SET client_id = ?, title = ?, practice_area = ?, opposing_party = ?, description = ?,
              hourly_rate = ?, opened_on = ?, status = ?, closed_on = ? WHERE id = ? AND firm_id = ?`,
      values.client_id, values.title, values.practice_area, values.opposing_party, values.description,
      rate, values.opened_on, status, closedOn, matter.id, req.firm.id,
    );
    flash(req, 'ok', 'Pratica salvata.');
    res.redirect(back);
  });

  // Erases the matter with its deadlines, hours and notes.
  r.post('/matters/:id/delete', requireOwner, (req, res) => {
    const matter = getMatter(req.firm.id, req.params.id);
    if (str(req.body.confirm, 20) !== matter.number) {
      flash(req, 'error', `Pratica non eliminata: per confermare scrivi il suo numero, ${matter.number}.`);
      return res.redirect(`/app/matters/${matter.id}#delete`);
    }
    deleteMatter(db, req.firm.id, matter.id);
    flash(req, 'ok', `Pratica ${matter.number} eliminata.`);
    res.redirect('/app/matters');
  });

  // deadlines
  r.post('/matters/:id/deadlines', (req, res) => {
    const matter = getMatter(req.firm.id, req.params.id);
    const title = str(req.body.title, 200);
    const due = str(req.body.due_on, 10);
    const assignee = Number(req.body.assigned_to) || null;
    if (!title || !isDate(due)) {
      flash(req, 'error', 'Una scadenza richiede una descrizione e una data.');
    } else if (assignee && !db.get('SELECT 1 FROM users WHERE firm_id = ? AND id = ? AND active = 1', req.firm.id, assignee)) {
      flash(req, 'error', 'Scegli una persona dello studio.');
    } else {
      db.run('INSERT INTO deadlines (firm_id, matter_id, title, due_on, assigned_to) VALUES (?, ?, ?, ?, ?)', req.firm.id, matter.id, title, due, assignee);
    }
    res.redirect(`/app/matters/${matter.id}#deadlines`);
  });
  const getDeadline = (req) => {
    const row = db.get('SELECT * FROM deadlines WHERE firm_id = ? AND id = ?', req.firm.id, toId(req.params.id));
    if (!row) throw httpError(404, 'Scadenza non trovata.');
    return row;
  };
  const backFromDeadline = (req, d) => (req.body.from === 'list' ? '/app/deadlines' : `/app/matters/${d.matter_id}#deadlines`);
  r.post('/deadlines/:id/toggle', (req, res) => {
    const d = getDeadline(req);
    db.run('UPDATE deadlines SET done = ? WHERE id = ? AND firm_id = ?', d.done ? 0 : 1, d.id, req.firm.id);
    res.redirect(backFromDeadline(req, d));
  });
  r.post('/deadlines/:id/delete', (req, res) => {
    const d = getDeadline(req);
    db.run('DELETE FROM deadlines WHERE id = ? AND firm_id = ?', d.id, req.firm.id);
    res.redirect(backFromDeadline(req, d));
  });
  r.get('/deadlines', (req, res) => {
    const show = req.query.show === 'done' ? 'done' : 'open';
    const deadlines = db.all(
      `SELECT d.*, m.title AS matter_title, m.number, u.name AS assignee
         FROM deadlines d JOIN matters m ON m.id = d.matter_id LEFT JOIN users u ON u.id = d.assigned_to
        WHERE d.firm_id = ? AND d.done = ? ORDER BY d.due_on ${show === 'done' ? 'DESC' : 'ASC'} LIMIT 500`,
      req.firm.id, show === 'done' ? 1 : 0,
    );
    res.render('deadlines', { nav: 'deadlines', deadlines, show, today: todayISO() });
  });

  // time
  r.post('/matters/:id/time', (req, res) => {
    const matter = getMatter(req.firm.id, req.params.id);
    const minutes = parseHours(req.body.hours);
    const worked = str(req.body.worked_on, 10);
    if (minutes === null || !isDate(worked)) {
      flash(req, 'error', 'Inserisci la data e le ore lavorate, ad esempio 1,5.');
    } else {
      db.run(
        'INSERT INTO time_entries (firm_id, matter_id, user_id, worked_on, minutes, description, billable, rate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        req.firm.id, matter.id, req.user.id, worked, minutes, str(req.body.description, 500), req.body.billable ? 1 : 0, matter.hourly_rate,
      );
    }
    res.redirect(`/app/matters/${matter.id}#time`);
  });
  r.post('/time/:id/delete', (req, res) => {
    const e = db.get('SELECT * FROM time_entries WHERE firm_id = ? AND id = ?', req.firm.id, toId(req.params.id));
    if (!e) throw httpError(404, 'Registrazione non trovata.');
    if (e.billed) flash(req, 'error', 'Questa registrazione è già stata fatturata.');
    else if (e.user_id !== req.user.id && req.user.role !== 'owner') flash(req, 'error', 'Solo chi l\'ha registrata, o il titolare, può eliminare una registrazione.');
    else db.run('DELETE FROM time_entries WHERE id = ? AND firm_id = ?', e.id, req.firm.id);
    res.redirect(`/app/matters/${e.matter_id}#time`);
  });
  r.post('/matters/:id/bill', (req, res) => {
    const matter = getMatter(req.firm.id, req.params.id);
    const out = db.run('UPDATE time_entries SET billed = 1 WHERE firm_id = ? AND matter_id = ? AND billable = 1 AND billed = 0', req.firm.id, matter.id);
    flash(req, 'ok', `${out.changes} ${out.changes === 1 ? 'registrazione segnata come fatturata' : 'registrazioni segnate come fatturate'}.`);
    res.redirect(`/app/matters/${matter.id}#time`);
  });
  r.get('/matters/:id/time.csv', (req, res) => {
    const matter = getMatter(req.firm.id, req.params.id);
    const rows = db.all(
      `SELECT t.*, u.name AS user_name FROM time_entries t JOIN users u ON u.id = t.user_id
        WHERE t.firm_id = ? AND t.matter_id = ? AND t.billable = 1 AND t.billed = 0 ORDER BY t.worked_on, t.id`,
      req.firm.id, matter.id,
    );
    const dec = (n) => n.toFixed(2).replace('.', ',');
    const lines = [['Data', 'Professionista', 'Descrizione', 'Ore', `Tariffa (${currency})`, `Importo (${currency})`]];
    for (const t of rows) {
      lines.push([t.worked_on, t.user_name, t.description, dec(t.minutes / 60), dec(t.rate / 100),
        dec(Math.round((t.minutes * t.rate) / 60) / 100)]);
    }
    sendCsv(res, `da-fatturare-${matter.number}.csv`, lines);
  });
  r.get('/time', (req, res) => {
    const f = req.firm.id;
    const byMatter = db.all(
      `SELECT m.id, m.number, m.title, c.name AS client_name,
              SUM(t.minutes) AS minutes, SUM(t.minutes * t.rate) / 60 AS amount
         FROM time_entries t JOIN matters m ON m.id = t.matter_id JOIN clients c ON c.id = m.client_id
        WHERE t.firm_id = ? AND t.billable = 1 AND t.billed = 0
        GROUP BY m.id ORDER BY amount DESC`, f,
    );
    const recent = db.all(
      `SELECT t.*, u.name AS user_name, m.title AS matter_title, m.number
         FROM time_entries t JOIN users u ON u.id = t.user_id JOIN matters m ON m.id = t.matter_id
        WHERE t.firm_id = ? ORDER BY t.worked_on DESC, t.id DESC LIMIT 50`, f,
    );
    res.render('time', { nav: 'time', byMatter, recent });
  });

  // notes
  r.post('/matters/:id/notes', (req, res) => {
    const matter = getMatter(req.firm.id, req.params.id);
    const body = str(req.body.body, 4000);
    if (body) db.run('INSERT INTO notes (firm_id, matter_id, user_id, body) VALUES (?, ?, ?, ?)', req.firm.id, matter.id, req.user.id, body);
    res.redirect(`/app/matters/${matter.id}#notes`);
  });

  r.post('/notes/:id/delete', (req, res) => {
    const note = db.get('SELECT * FROM notes WHERE firm_id = ? AND id = ?', req.firm.id, toId(req.params.id));
    if (!note) throw httpError(404, 'Nota non trovata.');
    if (note.user_id !== req.user.id && req.user.role !== 'owner') flash(req, 'error', 'Solo chi l\'ha scritta, o il titolare, può eliminare una nota.');
    else db.run('DELETE FROM notes WHERE id = ? AND firm_id = ?', note.id, req.firm.id);
    res.redirect(`/app/matters/${note.matter_id}#notes`);
  });

  // conflict check
  r.get('/conflicts', (req, res) => {
    const q = str(req.query.q, 100);
    let results = null;
    if (q.length >= 2) {
      const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      results = {
        clients: db.all("SELECT id, name, email FROM clients WHERE firm_id = ? AND (name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\') ORDER BY name LIMIT 50", req.firm.id, like, like),
        opposing: db.all(
          `SELECT m.id, m.number, m.title, m.status, m.opposing_party, c.name AS client_name
             FROM matters m JOIN clients c ON c.id = m.client_id
            WHERE m.firm_id = ? AND m.opposing_party LIKE ? ESCAPE '\\' ORDER BY m.id DESC LIMIT 50`, req.firm.id, like),
        mentions: db.all(
          `SELECT m.id, m.number, m.title, m.status, c.name AS client_name
             FROM matters m JOIN clients c ON c.id = m.client_id
            WHERE m.firm_id = ? AND (m.title LIKE ? ESCAPE '\\' OR m.description LIKE ? ESCAPE '\\') ORDER BY m.id DESC LIMIT 50`, req.firm.id, like, like),
      };
    }
    res.render('conflicts', { nav: 'conflicts', q, results });
  });

  // team
  r.get('/team', (req, res) => {
    const members = db.all('SELECT id, name, email, role, active FROM users WHERE firm_id = ? ORDER BY active DESC, name', req.firm.id);
    res.render('team', { nav: 'team', members, usage: usage(req.firm.id) });
  });
  r.post('/team', requireOwner, async (req, res) => {
    const b = req.body;
    const name = str(b.name, 120);
    const email = str(b.email).toLowerCase();
    const password = String(b.password ?? '');
    const plan = req.firm.plan;
    if (usage(req.firm.id).users >= plan.maxUsers) flash(req, 'error', `Il piano ${plan.name} include ${plan.maxUsers} ${plan.maxUsers === 1 ? 'utente' : 'utenti'}. Per aggiungerne altri passa a un piano superiore in Piano e abbonamento.`);
    else if (!name || !isEmail(email)) flash(req, 'error', 'Inserisci un nome e un indirizzo email valido.');
    else if (password.length < 10 || password.length > 200) flash(req, 'error', 'La password iniziale deve avere almeno 10 caratteri.');
    else if (db.get('SELECT 1 FROM users WHERE email = ?', email)) flash(req, 'error', 'Questa email ha già un account.');
    else {
      db.run('INSERT INTO users (firm_id, email, name, password_hash) VALUES (?, ?, ?, ?)', req.firm.id, email, name, hashPassword(password));
      flash(req, 'ok', `${name} ora può accedere con la password che hai impostato. Chiedi di cambiarla al primo accesso.`);
      await syncSeats(req);
    }
    res.redirect('/app/team');
  });
  r.post('/team/:id/active', requireOwner, async (req, res) => {
    const member = db.get('SELECT id, role, active, name FROM users WHERE firm_id = ? AND id = ?', req.firm.id, toId(req.params.id));
    if (!member) throw httpError(404, 'Utente non trovato.');
    const plan = req.firm.plan;
    if (member.role === 'owner') flash(req, 'error', 'L\'account del titolare non può essere disattivato.');
    else if (!member.active && usage(req.firm.id).users >= plan.maxUsers) flash(req, 'error', `Il piano ${plan.name} non ha posti liberi.`);
    else {
      db.run('UPDATE users SET active = ? WHERE id = ? AND firm_id = ?', member.active ? 0 : 1, member.id, req.firm.id);
      if (member.active) db.run('DELETE FROM sessions WHERE user_id = ?', member.id);
      flash(req, 'ok', `${member.name}: account ${member.active ? 'disattivato' : 'riattivato'}.`);
      await syncSeats(req);
    }
    res.redirect('/app/team');
  });

  // plan & billing
  const billingDown = (req, res, err) => {
    console.error('Stripe request failed', err);
    flash(req, 'error', 'Impossibile contattare il servizio di pagamento. Nulla è stato modificato: riprova.');
    res.redirect('/app/billing');
  };

  r.get('/billing', async (req, res) => {
    // Coming back from checkout: confirm the session now instead of waiting for the webhook.
    const sessionId = str(req.query.session_id, 200);
    if (billing && /^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
      try {
        const session = await billing.client.getCheckoutSession(sessionId);
        const subId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
        if (Number(session.client_reference_id) === req.firm.id && subId) {
          applySubscription(await billing.client.getSubscription(subId));
          flash(req, 'ok', 'Grazie. L\'abbonamento è attivo.');
        }
      } catch (err) {
        console.error('Checkout confirmation failed', err);
        flash(req, 'ok', 'Grazie. Il piano si aggiornerà appena il pagamento sarà confermato.');
      }
      return res.redirect('/app/billing');
    }
    res.render('billing', { nav: 'billing', usage: usage(req.firm.id) });
  });

  r.post('/billing/plan', requireOwner, async (req, res) => {
    const plan = Object.hasOwn(PLANS, req.body.plan) ? PLANS[req.body.plan] : null;
    if (!plan) throw httpError(400, 'Piano sconosciuto.');
    const u = usage(req.firm.id);
    if (u.users > plan.maxUsers || u.openMatters > plan.maxOpenMatters) {
      flash(req, 'error', `L'utilizzo attuale supera i limiti del piano ${plan.name} (${u.users} utenti, ${u.openMatters} pratiche aperte). Riduci prima l'utilizzo.`);
      return res.redirect('/app/billing');
    }
    if (!billing && production) throw httpError(409, 'I piani a pagamento non sono ancora disponibili.');
    if (!billing) {
      db.run('UPDATE firms SET plan = ? WHERE id = ?', plan.id, req.firm.id);
      flash(req, 'ok', `Lo studio è ora sul piano ${plan.name}.`);
      return res.redirect('/app/billing');
    }
    // An existing subscription is changed or cancelled in Stripe's portal.
    if (req.firm.subscriptionId) return res.redirect(307, '/app/billing/portal');
    if (plan.id === 'solo') return res.redirect('/app/billing');
    try {
      const session = await billing.client.createCheckoutSession({
        mode: 'subscription',
        locale: 'it',
        line_items: [{ price: billing.prices[plan.id], quantity: u.users }],
        client_reference_id: req.firm.id,
        ...(req.firm.customerId ? { customer: req.firm.customerId } : { customer_email: req.user.email }),
        subscription_data: { metadata: { firm_id: req.firm.id } },
        success_url: `${baseUrl(req)}/app/billing?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl(req)}/app/billing`,
      });
      res.redirect(303, session.url);
    } catch (err) { billingDown(req, res, err); }
  });

  r.post('/billing/portal', requireOwner, async (req, res) => {
    if (!billing || !req.firm.customerId) return res.redirect('/app/billing');
    try {
      const session = await billing.client.createPortalSession({ customer: req.firm.customerId, locale: 'it', return_url: `${baseUrl(req)}/app/billing` });
      res.redirect(303, session.url);
    } catch (err) { billingDown(req, res, err); }
  });

  connect.mountApp(r);

  // account
  r.get('/account', (req, res) => res.render('account', { nav: 'account' }));
  r.post('/account/password', (req, res) => {
    const current = String(req.body.current ?? '');
    const next = String(req.body.next ?? '');
    const row = db.get('SELECT password_hash FROM users WHERE id = ?', req.user.id);
    if (!verifyPassword(current, row.password_hash)) flash(req, 'error', 'La password attuale non è corretta.');
    else if (next.length < 10 || next.length > 200) flash(req, 'error', 'Scegli una nuova password di almeno 10 caratteri.');
    else {
      db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(next), req.user.id);
      db.run('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?', req.user.id, req.session.id_hash);
      flash(req, 'ok', 'Password cambiata. Gli altri dispositivi sono stati disconnessi.');
    }
    res.redirect('/app/account');
  });

  // the firm's data: take it away, or erase everything
  r.get('/data', requireOwner, (req, res) => res.render('data', { nav: 'data', SHEETS }));
  r.get('/data/completo.json', requireOwner, (req, res) => {
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="casefile-${todayISO()}.json"` });
    res.send(JSON.stringify(exportFirm(db, req.firm.id), null, 2));
  });
  r.get('/data/:sheet.csv', requireOwner, (req, res) => {
    const { sheet } = req.params;
    if (!Object.hasOwn(SHEETS, sheet)) throw httpError(404, 'Questa pagina non esiste.');
    sendCsv(res, `${sheet}-${todayISO()}.csv`, sheetRows(db, sheet, req.firm.id));
  });
  r.post('/data/delete', requireOwner, async (req, res) => {
    const refuse = (text) => { flash(req, 'error', text); res.redirect('/app/data#delete'); };
    const { password_hash: hash } = db.get('SELECT password_hash FROM users WHERE id = ?', req.user.id);
    if (str(req.body.confirm, 120) !== req.firm.name) return refuse('Studio non eliminato: il nome scritto non corrisponde.');
    if (!verifyPassword(String(req.body.password ?? ''), hash)) return refuse('Studio non eliminato: la password non è corretta.');
    // Stop the payments first. If Stripe does not confirm, nothing is erased,
    // or the firm would keep paying with no way back in.
    try {
      if (req.firm.customerId || req.firm.subscriptionId) {
        if (!billing) throw new Error('Stripe is not configured, cannot cancel the subscription');
        const subs = await billing.client.listSubscriptions(req.firm.customerId);
        for (const sub of subs) if (sub.metadata?.firm_id === String(req.firm.id)) await billing.client.cancelSubscription(sub.id);
      }
      await connect.cancelSubscriptions(req.firm.id);
    } catch (err) {
      console.error('Firm not erased, subscriptions could not be cancelled', err);
      return refuse('Studio non eliminato: non è stato possibile chiudere gli abbonamenti su Stripe. Riprova tra poco.');
    }
    deleteFirm(db, req.firm.id);
    setSessionCookie(res, '', 0);
    res.redirect(303, '/deleted');
  });

  // ---- errors ------------------------------------------------------------
  app.use((req, res, next) => next(httpError(404, 'Questa pagina non esiste.')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    res.status(status).render('error', {
      status,
      message: status >= 500 && !(err.expose && req.path.startsWith('/app')) ? 'Si è verificato un errore da parte nostra. Riprova.' : err.message,
    });
  });

  return app;
}

module.exports = { createApp };
