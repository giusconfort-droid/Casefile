const crypto = require('crypto');

// Stripe's REST API takes form-encoded bodies with bracketed keys for nesting.
function encode(params, prefix, out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof value === 'object') encode(value, name, out);
    else out.append(name, String(value));
  }
  return out;
}

function createStripeClient({ secretKey, fetchImpl = fetch, baseUrl = 'https://api.stripe.com' }) {
  async function call(method, path, params) {
    const res = await fetchImpl(`${baseUrl}/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: params ? encode(params).toString() : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body?.error?.message || `Stripe request failed with status ${res.status}`);
      err.stripeStatus = res.status;
      throw err;
    }
    return body;
  }
  const id = (v) => encodeURIComponent(v);
  return {
    createCheckoutSession: (params) => call('POST', '/checkout/sessions', params),
    getCheckoutSession: (sessionId) => call('GET', `/checkout/sessions/${id(sessionId)}`),
    createPortalSession: (params) => call('POST', '/billing_portal/sessions', params),
    getSubscription: (subscriptionId) => call('GET', `/subscriptions/${id(subscriptionId)}`),
    // Every subscription of the customer that has not ended yet.
    listSubscriptions: (customerId) => call('GET', `/subscriptions?customer=${id(customerId)}&limit=100`).then((r) => r.data),
    cancelSubscription: (subscriptionId) => call('DELETE', `/subscriptions/${id(subscriptionId)}`),
    updateSubscription: (subscriptionId, params) => call('POST', `/subscriptions/${id(subscriptionId)}`, params),
  };
}

// Checks the Stripe-Signature header: "t=<unix seconds>,v1=<hex hmac>[,v1=...]".
function verifyWebhookSignature(payload, header, secret, { toleranceSeconds = 300, now = Date.now() } = {}) {
  let timestamp = null;
  const signatures = [];
  for (const part of String(header || '').split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || !signatures.length) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(payload).digest();
  return signatures.some((sig) => {
    const given = Buffer.from(sig, 'hex');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

function signWebhookPayload(payload, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

module.exports = { createStripeClient, verifyWebhookSignature, signWebhookPayload, encode };
