// Runs the whole order flow through the public API and prints each response.
// It CREATES DATA on the target (3 accounts, 1 menu item, 1 order).
// Usage (PowerShell):
//   $env:BASE_URL="http://localhost:4000"; $env:PAYMENT_WEBHOOK_SECRET="..."; node scripts/e2e-smoke.js
const crypto = require('node:crypto');

const BASE = (process.env.BASE_URL || '').replace(/\/+$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET;
if (!BASE || !SECRET) throw new Error('Set BASE_URL and PAYMENT_WEBHOOK_SECRET');
const isLocal = ['localhost', '127.0.0.1'].includes(new URL(BASE).hostname);
if (!isLocal && process.env.ALLOW_REMOTE !== 'yes') {
  throw new Error('This creates permanent data on a remote server. Set ALLOW_REMOTE=yes to confirm.');
}

const run = crypto.randomBytes(4).toString('hex');
// A random spot, so riders and orders left over from other runs are out of dispatch range.
const here = { lat: 10 + Math.random() * 15, lng: 70 + Math.random() * 15 };
// X-Signature: t=<unix seconds>,v1=HMAC_SHA256(secret, "<t>.<raw body>")
const sign = (raw, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;

async function call(label, method, path, { as, body, raw, headers = {}, expect = 200 } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(as && { Authorization: `Bearer ${as.token}` }),
      ...headers,
    },
    body: raw ?? (body && JSON.stringify(body)),
    signal: AbortSignal.timeout(90_000),
  });
  const data = await res.json();
  const shown = JSON.stringify(data, (k, v) => (k === 'token' ? '<hidden>' : v));
  console.log(`${res.status === expect ? 'PASS' : 'FAIL'} ${label}: ${res.status} ${shown.slice(0, 220)}`);
  if (res.status !== expect) throw new Error(`${label} expected ${expect}`);
  return data;
}

async function register(role, extra = {}) {
  const account = { email: `smoke-${role}-${run}@example.com`, password: crypto.randomBytes(12).toString('hex') };
  await call(`register ${role}`, 'POST', '/api/auth/register', { body: { role, name: `Smoke ${role} ${run}`, ...account, ...extra }, expect: 201 });
  const { user, token } = await call(`login ${role}`, 'POST', '/api/auth/login', { body: account });
  return { id: user.id, token };
}

/** Collect tracking events; returns a function that closes the stream. */
async function track(orderId, as, seen) {
  const controller = new AbortController();
  const res = await fetch(`${BASE}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${as.token}` },
    signal: controller.signal,
  });
  if (res.status !== 200) throw new Error(`tracking stream returned ${res.status}`);
  (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop();
      for (const block of blocks) {
        const event = /^event: (.+)$/m.exec(block);
        if (event) seen.push({ event: event[1], data: JSON.parse(/^data: (.+)$/m.exec(block)[1]) });
      }
    }
  })().catch(() => {}); // aborting the stream ends the loop
  return () => controller.abort();
}

async function main() {
  await call('health', 'GET', '/health');
  const restaurant = await register('restaurant', { location: here });
  const customer = await register('customer');
  const rider = await register('rider');

  const item = await call('create menu item', 'POST', `/api/restaurants/${restaurant.id}/menu`, { as: restaurant, body: { name: 'Smoke Thali', price: 200 }, expect: 201 });
  await call('browse restaurants', 'GET', '/api/restaurants?limit=1', { as: customer });
  await call('browse menu', 'GET', `/api/restaurants/${restaurant.id}/menu`, { as: customer });

  const create = { as: customer, headers: { 'Idempotency-Key': `smoke-${run}` }, body: { restaurant_id: restaurant.id, items: [{ menu_item_id: item.id, quantity: 2 }], delivery: { lat: here.lat + 0.01, lng: here.lng + 0.01 } } };
  const order = await call('create order', 'POST', '/api/orders', { ...create, expect: 201 });
  const replay = await call('same key replays', 'POST', '/api/orders', create);
  if (replay.id !== order.id) throw new Error('Idempotent replay returned a different order');

  const orderPath = `/api/orders/${order.id}`;
  const status = (label, as, value, expect) => call(label, 'POST', `${orderPath}/status`, { as, body: { status: value }, expect });
  const seen = [];
  const stop = await track(order.id, customer, seen);

  await status('accept before payment is refused', restaurant, 'ACCEPTED', 409);
  const raw = JSON.stringify({ event_id: `evt_smoke_${run}`, order_id: order.id, type: 'payment.succeeded', amount: 400 });
  await call('forged payment is refused', 'POST', '/api/payments/webhook', { raw, headers: { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` }, expect: 401 });
  const stale = { raw, headers: { 'X-Signature': sign(raw, Math.floor(Date.now() / 1000) - 600) }, expect: 401 };
  await call('10-minute-old signature is refused', 'POST', '/api/payments/webhook', stale);
  const signed = { raw, headers: { 'X-Signature': sign(raw) } };
  await call('signed payment', 'POST', '/api/payments/webhook', signed);
  await call('replayed payment is ignored', 'POST', '/api/payments/webhook', signed);

  await call('rider location', 'POST', `/api/riders/${rider.id}/location`, { as: rider, body: here });
  await call('restaurant sees order', 'GET', '/api/orders?status=PLACED', { as: restaurant });
  await status('restaurant accepts', restaurant, 'ACCEPTED');
  await status('food ready', restaurant, 'READY');

  const { offers } = await call('rider offers', 'GET', `/api/riders/${rider.id}/offers`, { as: rider });
  const offer = offers.find((o) => o.order_id === order.id);
  if (!offer) throw new Error('No offer for this order');
  await call('rider accepts', 'POST', `/api/riders/${rider.id}/offers/${offer.id}/accept`, { as: rider });
  await call('rider moves', 'POST', `/api/riders/${rider.id}/location`, { as: rider, body: { lat: here.lat + 0.002, lng: here.lng + 0.002 } });
  await status('picked up', rider, 'PICKED_UP');
  await call('AI support', 'POST', '/api/support/ask', { as: customer, body: { order_id: order.id, question: 'Why is my order not here yet?' } });
  await status('delivered', rider, 'DELIVERED');
  const final = await call('customer verifies', 'GET', orderPath, { as: customer });

  await new Promise((resolve) => setTimeout(resolve, 1000));
  stop();
  const names = [...new Set(seen.map((e) => e.event))];
  console.log(`tracking events: ${names.join(', ')}`);
  console.log(`ETA in rider_location: ${JSON.stringify(seen.find((e) => e.event === 'rider_location')?.data.eta)}`);
  const missing = ['snapshot', 'payment_status', 'order_status', 'rider_assigned', 'rider_location'].filter((n) => !names.includes(n));

  const again = [];
  const stopAgain = await track(order.id, customer, again);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  stopAgain();
  console.log(`reconnect snapshot status: ${again[0]?.data.status}`);

  if (again[0].data.rider_location !== null) throw new Error('Finished order still shows the rider location');
  if (missing.length) throw new Error(`Missing tracking events: ${missing.join(', ')}`);
  if (final.status !== 'DELIVERED' || again[0]?.data.status !== 'DELIVERED') throw new Error('Order not DELIVERED');
  console.log('WORKFLOW PASSED');
}

main().catch((err) => {
  console.error(`WORKFLOW FAILED: ${err.message}`);
  process.exit(1); // an open tracking stream would otherwise keep the script running
});
