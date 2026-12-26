const path = require('path');
const fs = require('fs');
const { createApp } = require('./src/app');

const production = process.env.NODE_ENV === 'production';
const dbPath = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'casefile.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const app = createApp({
  dbPath,
  secureCookies: production,
  trustProxy: production,
  production,
  legalDir: path.join(__dirname, 'legal'),
  currency: process.env.CURRENCY || 'EUR',
  // Render sets RENDER_EXTERNAL_URL itself; APP_URL wins once you add your own domain.
  appUrl: (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, ''),
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    prices: { practice: process.env.STRIPE_PRICE_PRACTICE, firm: process.env.STRIPE_PRICE_FIRM },
  },
  // Stripe Connect: the firms' own payments. See "Incassi degli studi" in the README.
  connect: {
    secretKey: process.env.STRIPE_SECRET_KEY,
    thinWebhookSecret: process.env.STRIPE_CONNECT_WEBHOOK_SECRET,
    billingWebhookSecret: process.env.STRIPE_CONNECT_BILLING_WEBHOOK_SECRET,
    priceId: process.env.STRIPE_CONNECT_PRICE_ID,
    country: process.env.STRIPE_CONNECT_COUNTRY,
    feePercent: process.env.STRIPE_CONNECT_FEE_PERCENT || undefined,
  },
});

const port = Number(process.env.PORT) || 3000;
const server = app.listen(port, () => {
  console.log(`Casefile listening on port ${port}, database ${dbPath}`);
  // Say at startup which optional parts are off, so it does not go unnoticed.
  const off = [
    ['Paid plans', ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_PRACTICE', 'STRIPE_PRICE_FIRM']],
    ['Connect', ['STRIPE_SECRET_KEY', 'STRIPE_CONNECT_WEBHOOK_SECRET', 'STRIPE_CONNECT_BILLING_WEBHOOK_SECRET', 'STRIPE_CONNECT_PRICE_ID']],
  ];
  for (const [part, names] of off) {
    const missing = names.filter((n) => !process.env[n]);
    if (missing.length) console.log(`${part} not fully configured, missing: ${missing.join(', ')}`);
  }
});

// Hosting platforms send SIGTERM before replacing the process: finish open
// requests, then close the database cleanly.
process.on('SIGTERM', () => {
  server.close(() => { app.locals.db.raw.close(); process.exit(0); });
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10e3).unref();
});
