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
  currency: process.env.CURRENCY || 'EUR',
  appUrl: (process.env.APP_URL || '').replace(/\/+$/, ''),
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
app.listen(port, () => {
  console.log(`Casefile listening on http://localhost:${port}`);
});
