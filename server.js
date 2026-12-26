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
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`Casefile listening on http://localhost:${port}`);
});
