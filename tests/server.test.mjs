import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';

const port = 4194;
const baseUrl = `http://127.0.0.1:${port}`;
let storageDirectory;
let server;

async function waitForServer() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/catalogue`);
      if (response.ok) return;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Test server did not start.');
}

test.before(async () => {
  storageDirectory = await mkdtemp(join(tmpdir(), 'slv-crackers-test-'));
  server = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PHOTO_STORAGE_DIR: storageDirectory,
      ADMIN_EMAIL: 'test-admin@example.com',
      ADMIN_PASSWORD: 'Test-Admin-Password-123',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForServer();
});

test.after(async () => {
  if (server && server.exitCode === null) server.kill();
  if (storageDirectory) await rm(storageDirectory, { recursive: true, force: true });
});

test('public status, catalogue, payment, and sessions are available', async () => {
  const catalogue = await fetch(`${baseUrl}/api/catalogue`);
  assert.equal(catalogue.status, 200);
  assert.deepEqual(await catalogue.json(), { products: [], categoryOffers: [], initialized: false });

  const payment = await fetch(`${baseUrl}/api/payment-settings`);
  assert.equal(payment.status, 200);
  assert.equal(typeof (await payment.json()).activeUpiId, 'string');

  const customerSession = await fetch(`${baseUrl}/api/auth/session`);
  assert.equal((await customerSession.json()).user, null);

  const adminSession = await fetch(`${baseUrl}/api/admin/session`);
  assert.deepEqual(await adminSession.json(), { authenticated: false });
});

test('admin login, catalogue deletion, and unauthorized customer data are enforced', async () => {
  const login = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'test-admin@example.com', password: 'Test-Admin-Password-123' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);

  const catalogue = {
    products: [{ id: 1, name: '7 CM Sparkles', category: 'Sparklers', price: 20, pack: '', image: '/product-images/1.jpg' }],
    categoryOffers: [],
  };
  const save = await fetch(`${baseUrl}/api/catalogue`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(catalogue),
  });
  assert.equal(save.status, 200);

  const deleted = await fetch(`${baseUrl}/api/catalogue`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ products: [], categoryOffers: [] }),
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual((await (await fetch(`${baseUrl}/api/catalogue`)).json()).products, []);

  assert.equal((await fetch(`${baseUrl}/api/customers`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/orders`)).status, 401);
});

test('customer registration, cart, and tampered checkout prices use server state', async () => {
  const adminLogin = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'test-admin@example.com', password: 'Test-Admin-Password-123' }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.headers.get('set-cookie')?.split(';')[0];
  await fetch(`${baseUrl}/api/catalogue`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      products: [{ id: 1, name: '7 CM Sparkles', category: 'Sparklers', price: 20, pack: '', image: '/product-images/1.jpg' }],
      categoryOffers: [],
    }),
  });

  const register = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Test Customer',
      phone: '9876543210',
      email: 'test-customer@example.com',
      password: 'TestPassword123',
      consented: true,
    }),
  });
  assert.equal(register.status, 201);
  const cookie = register.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);

  const cart = await fetch(`${baseUrl}/api/customer-cart`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ cart: [{ id: 1, name: 'Tampered Name', category: 'Sparklers', price: 1, pack: '', image: '/product-images/1.jpg', quantity: 1 }] }),
  });
  assert.equal(cart.status, 200);

  const savedCart = await fetch(`${baseUrl}/api/customer-cart`, { headers: { Cookie: cookie } });
  assert.equal((await savedCart.json()).cart[0].quantity, 1);

  const order = await fetch(`${baseUrl}/api/customer-orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      cart: [{ id: 1, name: 'Tampered Name', category: 'Sparklers', price: 1, pack: '', image: '/product-images/1.jpg', quantity: 1 }],
      discount: 1000,
    }),
  });
  assert.equal(order.status, 201);
  const orderResult = await order.json();
  assert.equal(orderResult.total, 0);

  const welcomeRedemption = await fetch(`${baseUrl}/api/customer-welcome-offer/redeem`, {
    method: 'POST',
    headers: { Cookie: cookie },
  });
  assert.equal(welcomeRedemption.status, 409);
});
