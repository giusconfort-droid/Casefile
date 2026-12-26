// Stripe Connect sample integration.
//
// What it does, in order:
//   1. creates a connected account (Accounts v2) for a law firm;
//   2. sends the firm through Stripe-hosted onboarding and shows its live status;
//   3. lets the firm create products on its own connected account;
//   4. gives each firm a public storefront, paid through hosted Checkout with a
//      direct charge plus an application fee for the platform (Casefile);
//   5. lets the firm subscribe to a platform plan with the same account ID;
//   6. listens to two webhooks: thin events for account changes, regular
//      (snapshot) events for the subscription.
//
// Every request goes through one `stripeClient`. The API version is not set
// here: the SDK pins the one it was released with.
const express = require('express');
const Stripe = require('stripe');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
// PLACEHOLDERS: none of these values is in the code. Set them in the
// environment (see README, "Incassi degli studi"). Each one has a hint, so a
// missing value produces an error that says what to do.
const SETTINGS = {
  // PLACEHOLDER: your platform's secret key, sk_test_... while you test.
  secretKey: ['STRIPE_SECRET_KEY', 'la chiave segreta Stripe (sk_test_...), da Developers > API keys'],
  // PLACEHOLDER: signing secret of the *thin* event destination (whsec_...).
  thinWebhookSecret: ['STRIPE_CONNECT_WEBHOOK_SECRET', 'il segreto di firma (whsec_...) della destinazione thin per gli account collegati'],
  // PLACEHOLDER: signing secret of the *snapshot* webhook for subscriptions (whsec_...).
  billingWebhookSecret: ['STRIPE_CONNECT_BILLING_WEBHOOK_SECRET', 'il segreto di firma (whsec_...) del webhook degli abbonamenti'],
  // PLACEHOLDER: a recurring price on the platform account (price_...).
  priceId: ['STRIPE_CONNECT_PRICE_ID', "l'ID del prezzo ricorrente (price_...) da far pagare agli studi"],
};

class ConfigError extends Error {
  constructor(key) {
    const [name, hint] = SETTINGS[key];
    super(`Configurazione mancante: imposta la variabile ${name}, cioè ${hint}, e riavvia l'app.`);
    this.status = 503;
  }
}

// A sample label for telling checkout flows apart in the Stripe Dashboard.
const STORE_FLOW = 'casefile_store_qmvtkxhe';
const PLAN_FLOW = 'casefile_plan_wzrbynfa';

const ACCOUNT_ID = /^acct_[A-Za-z0-9]+$/;
const SESSION_ID = /^cs_[A-Za-z0-9_]+$/;
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const idOf = (ref) => (typeof ref === 'string' ? ref : ref?.id || null);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * @param deps.db          database wrapper from src/db.js
 * @param deps.config      the SETTINGS values, plus country, currency, feePercent
 * @param deps.flash       flash(req, type, text)
 * @param deps.baseUrl     baseUrl(req): public origin, for return links
 * @param deps.requireOwner middleware: only the firm's owner may go on
 * @param deps.parseMoney  "150,00" -> 15000, or null when malformed
 */
function createConnect({ db, config, flash, baseUrl, requireOwner, parseMoney }) {
  const country = (config.country || 'us').toLowerCase();
  const currency = (config.currency || 'EUR').toLowerCase();
  const feePercent = Number(config.feePercent ?? 2);
  if (!(feePercent >= 0 && feePercent < 100)) {
    throw new Error('STRIPE_CONNECT_FEE_PERCENT deve essere un numero da 0 a 99, per esempio 2.');
  }

  // Throws the helpful error above when a value is missing.
  const need = (key) => {
    // The message is for whoever runs the app, so visitors see it only in development.
    if (!config[key]) throw Object.assign(new ConfigError(key), { expose: Boolean(config.showSetup) });
    return config[key];
  };

  // The one Stripe Client. Created on first use, so the rest of Casefile still
  // runs when Stripe is not configured. Tests pass a ready-made client.
  let client = config.client || null;
  const stripeClient = () => {
    if (!client) client = new Stripe(need('secretKey'));
    return client;
  };

  // -------------------------------------------------------------------------
  // Database: which firm owns which connected account
  // -------------------------------------------------------------------------
  // In Casefile the paying "user" is the firm, so the mapping is per firm.
  // Onboarding status is deliberately NOT stored: it is always read live.
  const rowForFirm = (firmId) => db.get('SELECT * FROM connect_accounts WHERE firm_id = ?', firmId);
  const rowForAccount = (accountId) => db.get(
    `SELECT c.*, f.name AS firm_name FROM connect_accounts c JOIN firms f ON f.id = c.firm_id
      WHERE c.account_id = ?`, String(accountId || ''),
  );
  const accountIdFor = (req) => {
    const row = rowForFirm(req.firm.id);
    if (!row) throw httpError(400, "Crea prima l'account per gli incassi.");
    return row.account_id;
  };

  // -------------------------------------------------------------------------
  // Account status, always from the API
  // -------------------------------------------------------------------------
  async function getStatus(accountId) {
    const account = await stripeClient().v2.core.accounts.retrieve(accountId, {
      // v2 leaves these out unless you ask for them.
      include: ['configuration.merchant', 'requirements'],
    });
    // The account can take card payments once this capability is active.
    const readyToProcessPayments = account.configuration?.merchant?.capabilities?.card_payments?.status === 'active';
    // Stripe summarises the most urgent missing piece of information here.
    const requirementsStatus = account.requirements?.summary?.minimum_deadline?.status || null;
    const onboardingComplete = requirementsStatus !== 'currently_due' && requirementsStatus !== 'past_due';
    return { displayName: account.display_name, readyToProcessPayments, requirementsStatus, onboardingComplete };
  }

  // Account Links are single use and expire quickly: make a new one every time.
  async function onboardingUrl(req, accountId) {
    const link = await stripeClient().v2.core.accountLinks.create({
      account: accountId,
      use_case: {
        type: 'account_onboarding',
        account_onboarding: {
          // NOTE: older samples also pass `configurations: ['merchant', 'customer']`.
          // API version 2026-12-16.endive rejects it as an unknown field; Stripe
          // uses the configurations the account was created with.
          //
          // refresh_url: where Stripe sends people whose link expired. It makes a new link.
          refresh_url: `${baseUrl(req)}/app/connect/onboard`,
          // return_url: they left onboarding, finished or not, so we re-read the status.
          // The account is taken from the session, never from this parameter.
          return_url: `${baseUrl(req)}/app/connect?accountId=${accountId}`,
        },
      },
    });
    return link.url;
  }

  const listProducts = async (accountId) => (await stripeClient().products.list(
    { limit: 20, active: true, expand: ['data.default_price'] },
    { stripeAccount: accountId }, // Stripe-Account header: read the firm's products, not ours
  )).data;

  // Only one-off fixed prices can be sold by this storefront.
  const sellable = (product) => {
    const price = product.default_price;
    return Boolean(product.active && price && typeof price === 'object' && price.unit_amount && !price.recurring);
  };
  const formatPrice = (price) => new Intl.NumberFormat('it-IT', { style: 'currency', currency: price.currency })
    .format(price.unit_amount / 100); // assumes a two-decimal currency such as EUR or USD

  // -------------------------------------------------------------------------
  // Platform subscription: keep our copy in step with Stripe
  // -------------------------------------------------------------------------
  function saveSubscription(sub) {
    // With Accounts v2 the connected account is also the customer, so the ID is in
    // `customer_account` (acct_...). Do not use `.customer` for these accounts.
    const accountId = idOf(sub.customer_account);
    const row = accountId && rowForAccount(accountId);
    if (!row) return false; // a different kind of subscription, e.g. a Casefile plan
    // A late event about an old, ended subscription must not overwrite the current one.
    const ended = ['canceled', 'incomplete_expired'].includes(sub.status);
    if (ended && row.subscription_id && row.subscription_id !== sub.id) return true;
    const item = sub.items?.data?.[0];
    // Cancelling in the portal can set either of these, depending on the billing mode.
    const endsAt = sub.cancel_at || (sub.cancel_at_period_end ? item?.current_period_end : null);
    db.run(
      `UPDATE connect_accounts SET subscription_id = ?, subscription_status = ?, subscription_price_id = ?,
              subscription_quantity = ?, subscription_ends_at = ?, subscription_paused = ? WHERE firm_id = ?`,
      sub.id, sub.status, item?.price?.id || null, item?.quantity ?? null,
      endsAt ? new Date(endsAt * 1000).toISOString() : null, sub.pause_collection ? 1 : 0, row.firm_id,
    );
    return true;
  }
  // Events can arrive late, twice or out of order: always store a fresh read.
  const refreshSubscription = async (id) => saveSubscription(await stripeClient().subscriptions.retrieve(id));
  const hasSubscription = (row) => Boolean(row?.subscription_id)
    && !['canceled', 'incomplete_expired', 'incomplete'].includes(row.subscription_status);

  // -------------------------------------------------------------------------
  // Webhooks. Both need the raw body, so mount them before any body parser.
  // -------------------------------------------------------------------------
  // V2 account events. Each handler re-reads the account, because a thin event
  // carries only IDs, not data.
  async function accountNeedsReview(accountId, what) {
    const row = rowForAccount(accountId);
    if (!row) return; // not an account created by this app
    const status = await getStatus(accountId);
    console.log(`Connect: ${what} for ${accountId}`, status);
    // The Incassi page reads the status live and shows the owner a button that
    // reopens onboarding, which collects whatever Stripe now asks for.
    // TODO: when Casefile can send email, write to the owner here if
    // `!status.onboardingComplete`, so they do not have to open the page to know.
  }
  const thinHandlers = {
    'v2.core.account[requirements].updated': (id) => accountNeedsReview(id, 'requirements changed'),
    'v2.core.account[configuration.merchant].capability_status_updated': (id) => accountNeedsReview(id, 'merchant capability changed'),
    'v2.core.account[configuration.customer].capability_status_updated': (id) => accountNeedsReview(id, 'customer capability changed'),
    // Casefile does not create recipient accounts; handled for completeness.
    'v2.core.account[configuration.recipient].capability_status_updated': (id) => accountNeedsReview(id, 'recipient capability changed'),
  };

  // Regular (snapshot) events about the platform subscription.
  const logOnly = (why) => (obj, type) => console.log(`Connect billing: ${type} ${obj.id} (${why})`);
  const billingHandlers = {
    // Upgrades, downgrades, quantity, scheduled cancellation, reactivation, pause.
    'customer.subscription.created': (sub) => refreshSubscription(sub.id),
    'customer.subscription.updated': (sub) => refreshSubscription(sub.id),
    // The subscription ended: the stored status becomes `canceled`, which revokes access.
    'customer.subscription.deleted': (sub) => refreshSubscription(sub.id),
    // First payment and renewals.
    'invoice.paid': (invoice) => {
      const id = idOf(invoice.parent?.subscription_details?.subscription);
      return id ? refreshSubscription(id) : undefined;
    },
    // TODO: Casefile keeps no copy of the data below. If you add one, write it to
    // the database here, using `customer_account` (acct_...) to find the firm.
    'payment_method.attached': logOnly('payment method added'),
    'payment_method.detached': logOnly('payment method removed'),
    // Billing details only: never treat this email as a login credential.
    'customer.updated': logOnly('see invoice_settings.default_payment_method'),
    'customer.tax_id.created': logOnly('tax ID added'),
    'customer.tax_id.updated': logOnly('tax ID validation changed'),
    'customer.tax_id.deleted': logOnly('tax ID removed'),
    'billing_portal.configuration.created': logOnly('portal configuration'),
    'billing_portal.configuration.updated': logOnly('portal configuration'),
    'billing_portal.session.created': logOnly('portal opened'),
  };

  function mountWebhooks(app) {
    const raw = express.raw({ type: '*/*', limit: '1mb' });
    // Missing configuration answers 503 with the reason, so Stripe retries later.
    // A bad signature answers 400 and nothing is processed.
    const verified = (secretKey, parse) => (req, res, next) => {
      try {
        const secret = need(secretKey);
        const stripe = stripeClient();
        try {
          req.stripeEvent = parse(stripe, req.body, req.get('stripe-signature') || '', secret);
        } catch {
          return res.status(400).send('Bad signature');
        }
        next();
      } catch (err) {
        if (!(err instanceof ConfigError)) return next(err);
        console.error(err.message);
        res.status(503).send('Webhook not configured');
      }
    };

    // --- Thin events, for V2 accounts -------------------------------------
    app.post('/webhooks/connect/accounts', raw, verified(
      'thinWebhookSecret',
      // Verifies the signature. This SDK method was called parseThinEvent in older releases.
      (stripe, body, signature, secret) => stripe.parseEventNotification(body, signature, secret),
    ), async (req, res) => {
      const thinEvent = req.stripeEvent;
      if (Object.hasOwn(thinHandlers, thinEvent.type)) {
        // The notification has only IDs: fetch the full event, then act on its type.
        const event = await stripeClient().v2.core.events.retrieve(
          thinEvent.id, {}, thinEvent.context ? { stripeContext: thinEvent.context } : {},
        );
        await thinHandlers[thinEvent.type](event.related_object?.id || thinEvent.related_object?.id);
      }
      res.json({ received: true });
    });

    // --- Snapshot events, for the platform subscription -------------------
    app.post('/webhooks/connect/billing', raw, verified(
      'billingWebhookSecret',
      (stripe, body, signature, secret) => stripe.webhooks.constructEvent(body, signature, secret),
    ), async (req, res) => {
      const event = req.stripeEvent;
      if (Object.hasOwn(billingHandlers, event.type)) await billingHandlers[event.type](event.data.object, event.type);
      res.json({ received: true });
    });
  }

  // -------------------------------------------------------------------------
  // Pages for the firm, under /app/connect (signed in; POSTs are CSRF-checked)
  // -------------------------------------------------------------------------
  // Logs Stripe's error and brings the person back with a readable message.
  // Missing configuration is passed on, so its own message is shown.
  const orBack = (handler) => async (req, res, next) => {
    try { await handler(req, res); } catch (err) {
      if (err.status) return next(err);
      console.error('Connect request failed', err);
      flash(req, 'error', 'Stripe non ha accettato la richiesta o non risponde. Riprova tra poco.');
      res.redirect('/app/connect');
    }
  };

  function mountApp(r) {
    r.get('/connect', async (req, res) => {
      const missing = Object.keys(SETTINGS).filter((k) => !config[k] && !(k === 'secretKey' && config.client))
        .map((k) => ({ name: SETTINGS[k][0], hint: SETTINGS[k][1] }));

      // Back from the subscription checkout: confirm now, without waiting for the webhook.
      const sessionId = text(req.query.session_id, 200);
      if (SESSION_ID.test(sessionId)) {
        try {
          const session = await stripeClient().checkout.sessions.retrieve(sessionId);
          const mine = idOf(session.customer_account) === rowForFirm(req.firm.id)?.account_id;
          if (mine && idOf(session.subscription)) {
            await refreshSubscription(idOf(session.subscription));
            flash(req, 'ok', "Grazie. L'abbonamento è registrato.");
          }
        } catch (err) { console.error('Connect checkout confirmation failed', err); }
        return res.redirect('/app/connect');
      }

      const row = rowForFirm(req.firm.id) || null;
      const view = { nav: 'connect', row, missing, status: null, products: [], plan: null, failed: false, feePercent,
        showSetup: config.showSetup, available: Boolean(config.secretKey || config.client) };
      if (row && (config.secretKey || config.client)) {
        try {
          [view.status, view.products] = await Promise.all([getStatus(row.account_id), listProducts(row.account_id)]);
        } catch (err) {
          console.error('Connect status failed', err);
          view.failed = true;
        }
        if (config.priceId) {
          // The price shown is the one Stripe will charge, not a copy.
          view.plan = await stripeClient().prices.retrieve(config.priceId).catch((err) => {
            console.error('STRIPE_CONNECT_PRICE_ID cannot be read', err);
            return null;
          });
        }
      }
      res.render('connect', { ...view, formatPrice, subscribed: hasSubscription(row) });
    });

    // Step 1: create the connected account.
    r.post('/connect/account', requireOwner, orBack(async (req, res) => {
      if (rowForFirm(req.firm.id)) return res.redirect('/app/connect'); // one per firm
      const displayName = text(req.body.display_name, 100);
      const email = text(req.body.contact_email, 200);
      if (!displayName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        flash(req, 'error', "Inserisci il nome da mostrare ai clienti e un'email valida.");
        return res.redirect('/app/connect');
      }
      // Accounts v2. Never pass a top-level `type` ('express', 'standard', 'custom'):
      // the properties below replace it.
      const account = await stripeClient().v2.core.accounts.create({
        display_name: displayName,
        contact_email: email,
        // STRIPE_CONNECT_COUNTRY, 'us' by default as in Stripe's sample. Use 'it' for
        // Italian firms: the country cannot be changed after creation.
        identity: { country },
        dashboard: 'full', // the firm gets its own Stripe Dashboard
        defaults: {
          responsibilities: {
            fees_collector: 'stripe', // Stripe bills its fees to the firm
            losses_collector: 'stripe', // Stripe, not Casefile, covers unpaid negative balances
          },
        },
        configuration: {
          customer: {}, // lets the platform charge this account a subscription
          merchant: { capabilities: { card_payments: { requested: true } } }, // lets it take cards
        },
      });
      // Store the mapping from the firm to its account ID.
      db.run('INSERT INTO connect_accounts (firm_id, account_id) VALUES (?, ?)', req.firm.id, account.id);
      flash(req, 'ok', 'Account creato. Ora completa la registrazione su Stripe.');
      res.redirect('/app/connect');
    }));

    // Step 2: onboarding. POST from the button, GET when Stripe asks for a fresh link.
    const onboard = orBack(async (req, res) => res.redirect(303, await onboardingUrl(req, accountIdFor(req))));
    r.post('/connect/onboard', requireOwner, onboard);
    r.get('/connect/onboard', requireOwner, onboard);

    // Step 3: create a product on the connected account.
    r.post('/connect/products', requireOwner, orBack(async (req, res) => {
      const accountId = accountIdFor(req);
      const name = text(req.body.name, 200);
      const description = text(req.body.description, 500);
      const priceInCents = parseMoney(req.body.price);
      if (!name || !priceInCents || priceInCents < 50) {
        flash(req, 'error', 'Inserisci il nome e un prezzo di almeno 0,50, per esempio 150,00.');
        return res.redirect('/app/connect#prodotti');
      }
      await stripeClient().products.create({
        name,
        ...(description ? { description } : {}), // Stripe refuses an empty description
        default_price_data: { unit_amount: priceInCents, currency },
      }, {
        stripeAccount: accountId, // Stripe-Account header: the product belongs to the firm
      });
      flash(req, 'ok', `${name}: aggiunto alla vetrina.`);
      res.redirect('/app/connect#prodotti');
    }));

    // Step 5: the platform charges the connected account a subscription.
    r.post('/connect/subscribe', requireOwner, orBack(async (req, res) => {
      const accountId = accountIdFor(req);
      if (hasSubscription(rowForFirm(req.firm.id))) return res.redirect(307, '/app/connect/portal');
      const session = await stripeClient().checkout.sessions.create({
        customer_account: accountId, // one ID is both connected account and customer
        mode: 'subscription',
        line_items: [{ price: need('priceId'), quantity: 1 }],
        locale: 'it',
        integration_identifier: PLAN_FLOW,
        success_url: `${baseUrl(req)}/app/connect?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl(req)}/app/connect`,
      }); // no Stripe-Account header: this charge is on the platform
      res.redirect(303, session.url);
    }));

    // Billing portal: change card, download invoices, cancel.
    r.post('/connect/portal', requireOwner, orBack(async (req, res) => {
      const session = await stripeClient().billingPortal.sessions.create({
        customer_account: accountIdFor(req),
        locale: 'it',
        return_url: `${baseUrl(req)}/app/connect`,
      });
      res.redirect(303, session.url);
    }));
  }

  // -------------------------------------------------------------------------
  // Step 4: the public storefront, one page per connected account
  // -------------------------------------------------------------------------
  function mountStore(app) {
    // NOTE: the URL contains the connected account ID to keep the sample simple.
    // In production use an identifier of your own, such as a slug chosen by the
    // firm (/store/studio-rossi): it reads better and does not expose Stripe IDs.
    const storeFor = (req) => {
      const row = ACCOUNT_ID.test(req.params.accountId) ? rowForAccount(req.params.accountId) : null;
      if (!row) throw httpError(404, 'Questa vetrina non esiste.');
      return row;
    };

    app.get('/store/:accountId', async (req, res) => {
      const store = storeFor(req);
      // Two live reads per visit. TODO: cache them briefly if the page gets traffic.
      const [status, products] = await Promise.all([getStatus(store.account_id), listProducts(store.account_id)]);
      res.render('store', { store, open: status.readyToProcessPayments, products: products.filter(sellable), formatPrice });
    });

    app.post('/store/:accountId/checkout', async (req, res) => {
      const store = storeFor(req);
      const productId = text(req.body?.product, 100);
      if (!/^prod_[A-Za-z0-9]+$/.test(productId)) throw httpError(400, 'Scegli un servizio dalla vetrina.');
      const options = { stripeAccount: store.account_id };

      // Never trust a price sent by the browser: read it again from Stripe.
      const [status, product] = await Promise.all([
        getStatus(store.account_id),
        stripeClient().products.retrieve(productId, { expand: ['default_price'] }, options).catch((err) => {
          if (err.statusCode === 404) return null;
          throw err;
        }),
      ]);
      if (!product || !sellable(product)) throw httpError(404, 'Questo servizio non è più disponibile.');
      if (!status.readyToProcessPayments) throw httpError(409, 'Questo studio non può ancora ricevere pagamenti.');

      const price = product.default_price;
      const quantity = 1;
      // Sample monetisation: a percentage of the sale goes to the platform.
      const fee = Math.round((price.unit_amount * quantity * feePercent) / 100);

      // Direct charge: the payment is created on the firm's account, which is the
      // seller. Payment methods are left to the Stripe Dashboard settings.
      const session = await stripeClient().checkout.sessions.create({
        mode: 'payment',
        line_items: [{
          price_data: { currency: price.currency, unit_amount: price.unit_amount, product: product.id },
          quantity,
        }],
        ...(fee > 0 ? { payment_intent_data: { application_fee_amount: fee } } : {}),
        locale: 'it',
        integration_identifier: STORE_FLOW,
        success_url: `${baseUrl(req)}/store/${store.account_id}/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl(req)}/store/${store.account_id}`,
      }, options);
      res.redirect(303, session.url);
    });

    // Confirmation page. It only reports what Stripe says about the payment.
    // TODO: this sample has nothing to deliver after a sale. When it does, deliver
    // from a webhook on connected accounts for `checkout.session.completed` and
    // `checkout.session.async_payment_succeeded`, never from this page: a buyer may
    // pay and close the tab before getting here.
    app.get('/store/:accountId/success', async (req, res) => {
      const store = storeFor(req);
      const sessionId = text(req.query.session_id, 200);
      if (!SESSION_ID.test(sessionId)) return res.redirect(`/store/${store.account_id}`);
      const session = await stripeClient().checkout.sessions
        .retrieve(sessionId, {}, { stripeAccount: store.account_id })
        .catch((err) => { if (err.statusCode === 404) throw httpError(404, 'Pagamento non trovato.'); throw err; });
      res.render('store_success', { store, paid: session.payment_status !== 'unpaid' });
    });
  }

  // Before a firm is erased. Its Stripe account is its own and stays open.
  async function cancelSubscriptions(firmId) {
    const row = rowForFirm(firmId);
    if (!row) return;
    const { data } = await stripeClient().subscriptions.list({ customer_account: row.account_id, limit: 100 });
    for (const sub of data) await stripeClient().subscriptions.cancel(sub.id);
  }

  return { mountWebhooks, mountApp, mountStore, cancelSubscriptions };
}

module.exports = { createConnect };
