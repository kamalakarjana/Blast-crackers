import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { extname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const projectRoot = process.cwd();
const distDirectory = resolve(projectRoot, 'dist');
const builtImageDirectory = resolve(distDirectory, 'product-images');
const storageDirectory = resolve(process.env.PHOTO_STORAGE_DIR || resolve(projectRoot, 'data'));
const uploadDirectory = resolve(storageDirectory, 'product-images');
const manifestPath = resolve(storageDirectory, 'productImages.json');
const rewardTiersPath = resolve(storageDirectory, 'rewardTiers.json');
const customersPath = resolve(storageDirectory, 'customers.json');
const cartsPath = resolve(storageDirectory, 'customerCarts.json');
const ordersPath = resolve(storageDirectory, 'customerOrders.json');
const cataloguePath = resolve(storageDirectory, 'catalogue.json');
const paymentSettingsPath = resolve(storageDirectory, 'paymentSettings.json');
const siteStatusPath = resolve(storageDirectory, 'siteStatus.json');
const sourceManifestPath = resolve(projectRoot, 'src', 'productImages.json');
const sourceRewardTiersPath = resolve(projectRoot, 'src', 'rewardTiers.json');
const uploadToken = process.env.PHOTO_UPLOAD_TOKEN || '';
const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const adminPassword = process.env.ADMIN_PASSWORD || '';
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4173);
const tlsCertificatePath = process.env.TLS_CERT_FILE || '';
const tlsPrivateKeyPath = process.env.TLS_KEY_FILE || '';
const maximumProductId = 1_000_000;
const maximumImageBytes = 1_500_000;
const maximumRequestBytes = 2_100_000;
const derivePassword = promisify(scryptCallback);
const sessions = new Map();
const mutationQueue = { current: Promise.resolve() };
const loginAttempts = new Map();
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const passwordSaltBytes = 16;
const passwordHashBytes = 64;
const defaultPaymentSettings = {
  upiIds: ['9000488963@ybl', '7780752396@ybl'],
  activeUpiId: '9000488963@ybl',
};
const customerSessionCookie = 'slv_customer_session';
const adminSessionCookie = 'slv_admin_session';
const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
  });
  response.end(JSON.stringify(value));
}

function readCookies(request) {
  return Object.fromEntries((request.headers.cookie || '').split(';').map((part) => {
    const separator = part.indexOf('=');
    return separator < 0 ? ['', ''] : [part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim())];
  }).filter(([name]) => name));
}

function getSession(request, kind) {
  const cookieName = kind === 'admin' ? adminSessionCookie : customerSessionCookie;
  const token = readCookies(request)[cookieName];
  const session = token ? sessions.get(token) : null;
  if (!session || session.kind !== kind || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return null;
  }
  return session;
}

function setSessionCookie(response, kind, token, request) {
  const cookieName = kind === 'admin' ? adminSessionCookie : customerSessionCookie;
  const secure = Boolean(request.socket.encrypted) || request.headers['x-forwarded-proto'] === 'https';
  response.setHeader('Set-Cookie', `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeMs / 1000}${secure ? '; Secure' : ''}`);
}

function clearSessionCookie(response, kind, request) {
  const cookieName = kind === 'admin' ? adminSessionCookie : customerSessionCookie;
  const secure = Boolean(request.socket.encrypted) || request.headers['x-forwarded-proto'] === 'https';
  response.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`);
}

function createSession(kind, userId = '') {
  const token = randomBytes(32).toString('base64url');
  sessions.set(token, { kind, userId, expiresAt: Date.now() + sessionLifetimeMs });
  return token;
}

function withMutationLock(operation) {
  const run = mutationQueue.current.then(operation, operation);
  mutationQueue.current = run.catch(() => undefined);
  return run;
}

async function atomicWriteJson(path, value) {
  return withMutationLock(async () => {
    await mkdir(storageDirectory, { recursive: true });
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(temporaryPath, path);
  });
}

function isLoginLimited(request, key) {
  const ip = String(request.socket.remoteAddress || 'unknown');
  const attemptKey = `${ip}:${key}`;
  const now = Date.now();
  const attempts = loginAttempts.get(attemptKey) || [];
  const recent = attempts.filter((timestamp) => now - timestamp < 15 * 60 * 1000);
  if (recent.length >= 8) {
    loginAttempts.set(attemptKey, recent);
    return true;
  }
  recent.push(now);
  loginAttempts.set(attemptKey, recent);
  return false;
}

function sessionUser(customer, repeatOfferAvailable = false) {
  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phone,
    email: customer.email,
    welcomeOfferAvailable: !customer.welcomeOfferRedeemedAt,
    repeatOfferAvailable,
  };
}

function isAuthorized(request) {
  const authorization = request.headers.authorization || '';
  const suppliedToken = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const expected = Buffer.from(uploadToken);
  const supplied = Buffer.from(suppliedToken);
  const tokenAuthorized = Boolean(uploadToken)
    && expected.length === supplied.length
    && timingSafeEqual(expected, supplied);
  return tokenAuthorized || Boolean(getSession(request, 'admin'));
}

function isSecureUpload(request) {
  if (request.socket.encrypted) return true;
  const remoteAddress = request.socket.remoteAddress || '';
  const isLoopback = remoteAddress === '::1'
    || remoteAddress === '127.0.0.1'
    || remoteAddress.startsWith('127.')
    || remoteAddress.startsWith('::ffff:127.');
  const forwardedProto = request.headers['x-forwarded-proto'];
  if (forwardedProto) {
    return isLoopback && forwardedProto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return isLoopback;
}

async function readCustomers() {
  try {
    const value = JSON.parse(await readFile(customersPath, 'utf8'));
    if (!Array.isArray(value) || value.length > 10_000) {
      throw new Error('Saved customer registrations are invalid.');
    }
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function saveCustomers(customers) {
  await atomicWriteJson(customersPath, customers);
}

async function parseJsonBody(request, response, message) {
  try {
    return JSON.parse(await readRequestBody(request));
  } catch (error) {
    sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : message });
    return null;
  }
}

function normalizeCustomer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.consented !== true) return null;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const phone = typeof value.phone === 'string' ? value.phone.trim() : '';
  const email = typeof value.email === 'string' ? value.email.trim().toLowerCase() : '';
  const password = typeof value.password === 'string' ? value.password : '';
  if (name.length < 2 || name.length > 100) return null;
  if (!/^[0-9]{10}$/.test(phone)) return null;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  if (password.length < 10 || password.length > 128) return null;
  return { name, phone, email, password };
}

async function handleCustomerAuth(request, response, action) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Sign-in and registration require HTTPS or a local SSH tunnel.' });
    return;
  }
  if (action === 'session' && request.method === 'GET') {
    const session = getSession(request, 'customer');
    if (!session) {
      sendJson(response, 200, { user: null });
      return;
    }
    const customers = await readCustomers();
    const customer = customers.find((item) => item.id === session.userId);
    if (!customer) {
      sendJson(response, 200, { user: null });
      return;
    }
    const orders = await readOrders();
    const repeatOfferAvailable = orders.some((order) =>
      order.customerId === customer.id && order.status === 'customer-confirmed');
    sendJson(response, 200, { user: sessionUser(customer, repeatOfferAvailable) });
    return;
  }
  if (action === 'logout' && request.method === 'POST') {
    const sessionToken = readCookies(request)[customerSessionCookie];
    if (sessionToken) sessions.delete(sessionToken);
    clearSessionCookie(response, 'customer', request);
    sendJson(response, 200, { signedOut: true });
    return;
  }
  if (request.method !== 'POST' || (action !== 'register' && action !== 'login')) {
    sendJson(response, 405, { error: 'Unsupported customer authentication request.' });
    return;
  }
  const payload = await parseJsonBody(request, response, 'Account details must be valid JSON.');
  if (!payload) return;
  if (action === 'login') {
    const identifier = typeof payload.identifier === 'string'
      ? payload.identifier
      : typeof payload.email === 'string' ? payload.email : 'unknown';
    if (isLoginLimited(request, identifier.toLowerCase())) {
      sendJson(response, 429, { error: 'Too many sign-in attempts. Try again in 15 minutes.' });
      return;
    }
  }
  const customers = await readCustomers();
  let customer;
  if (action === 'register') {
    const normalized = normalizeCustomer(payload);
    if (!normalized) {
      sendJson(response, 400, { error: 'Enter your name, 10-digit mobile, valid email, password (at least 10 characters), and consent.' });
      return;
    }
    const existingCustomerIndex = customers.findIndex((item) => item.email === normalized.email);
    const existingCustomer = existingCustomerIndex >= 0 ? customers[existingCustomerIndex] : null;
    if (existingCustomer?.passwordHash) {
      sendJson(response, 409, { error: 'An account with this email already exists. Sign in instead.' });
      return;
    }
    if (customers.length >= 10_000) {
      sendJson(response, 507, { error: 'Customer registrations are full. Contact the site administrator.' });
      return;
    }
    const salt = randomBytes(passwordSaltBytes);
    const passwordHash = await derivePassword(normalized.password, salt, passwordHashBytes);
    const timestamp = new Date().toISOString();
    customer = {
      id: existingCustomer?.id || randomUUID(),
      name: normalized.name,
      phone: normalized.phone,
      email: normalized.email,
      passwordSalt: salt.toString('hex'),
      passwordHash: passwordHash.toString('hex'),
      registeredAt: existingCustomer?.registeredAt || timestamp,
      consentedAt: timestamp,
      welcomeOfferRedeemedAt: existingCustomer?.welcomeOfferRedeemedAt,
    };
    if (existingCustomerIndex >= 0) customers[existingCustomerIndex] = customer;
    else customers.push(customer);
    await saveCustomers(customers);
  } else {
    const identifier = typeof payload.identifier === 'string'
      ? payload.identifier.trim()
      : typeof payload.email === 'string' ? payload.email.trim() : '';
    const password = typeof payload.password === 'string' ? payload.password : '';
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier);
    const mobile = identifier.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    const candidates = isEmail
      ? customers.filter((item) => item.email === identifier.toLowerCase())
      : /^[0-9]{10}$/.test(mobile) ? customers.filter((item) => item.phone === mobile) : [];
    if (candidates.length > 1) {
      sendJson(response, 400, { error: 'This mobile number is linked to multiple accounts. Sign in with your email instead.' });
      return;
    }
    customer = candidates[0];
    if (!customer || !customer.passwordSalt || !customer.passwordHash || password.length > 128) {
      sendJson(response, 401, { error: 'Email/mobile number or password is incorrect.' });
      return;
    }
    const suppliedHash = await derivePassword(password, Buffer.from(customer.passwordSalt, 'hex'), passwordHashBytes);
    const storedHash = Buffer.from(customer.passwordHash, 'hex');
    if (suppliedHash.length !== storedHash.length || !timingSafeEqual(suppliedHash, storedHash)) {
      sendJson(response, 401, { error: 'Email/mobile number or password is incorrect.' });
      return;
    }
  }
  const token = createSession('customer', customer.id);
  setSessionCookie(response, 'customer', token, request);
  const orders = await readOrders();
  const repeatOfferAvailable = orders.some((order) =>
    order.customerId === customer.id && order.status === 'customer-confirmed');
  sendJson(response, action === 'register' ? 201 : 200, { user: sessionUser(customer, repeatOfferAvailable) });
}

async function handleCustomerPasswordReset(request, response) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Customer password resets require HTTPS or a local SSH tunnel.' });
    return;
  }
  if (request.method !== 'POST') {
    sendJson(response, 405, { error: 'Use POST to reset a customer password.' });
    return;
  }
  if (!getSession(request, 'admin')) {
    sendJson(response, 401, { error: 'Sign in as the administrator to reset customer passwords.' });
    return;
  }
  const customerId = request.headers['x-customer-id'];
  if (typeof customerId !== 'string') {
    sendJson(response, 400, { error: 'Choose a customer account to reset.' });
    return;
  }
  const payload = await parseJsonBody(request, response, 'New password details must be valid JSON.');
  if (!payload) return;
  const password = typeof payload.password === 'string' ? payload.password : '';
  if (password.length < 10 || password.length > 128) {
    sendJson(response, 400, { error: 'New password must be between 10 and 128 characters.' });
    return;
  }
  const customers = await readCustomers();
  const customer = customers.find((item) => item.id === customerId);
  if (!customer) {
    sendJson(response, 404, { error: 'Customer was not found.' });
    return;
  }
  const salt = randomBytes(passwordSaltBytes);
  const passwordHash = await derivePassword(password, salt, passwordHashBytes);
  customer.passwordSalt = salt.toString('hex');
  customer.passwordHash = passwordHash.toString('hex');
  await saveCustomers(customers);
  for (const [token, session] of sessions) {
    if (session.kind === 'customer' && session.userId === customerId) sessions.delete(token);
  }
  sendJson(response, 200, { updated: true });
}

async function handleAdminAuth(request, response, action) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Admin sign-in requires HTTPS or a local SSH tunnel.' });
    return;
  }
  if (action === 'session' && request.method === 'GET') {
    const authenticated = Boolean(getSession(request, 'admin'));
    sendJson(response, 200, { authenticated });
    return;
  }
  if (action === 'logout' && request.method === 'POST') {
    const sessionToken = readCookies(request)[adminSessionCookie];
    if (sessionToken) sessions.delete(sessionToken);
    clearSessionCookie(response, 'admin', request);
    sendJson(response, 200, { signedOut: true });
    return;
  }
  if (action !== 'login' || request.method !== 'POST') {
    sendJson(response, 405, { error: 'Unsupported administrator authentication request.' });
    return;
  }
  if (!adminEmail || !adminPassword) {
    sendJson(response, 503, { error: 'Admin sign-in is not configured. Set ADMIN_EMAIL and ADMIN_PASSWORD on the server.' });
    return;
  }
  const payload = await parseJsonBody(request, response, 'Admin sign-in details must be valid JSON.');
  if (!payload) return;
  if (isLoginLimited(request, 'admin')) {
    sendJson(response, 429, { error: 'Too many admin sign-in attempts. Try again in 15 minutes.' });
    return;
  }
  const suppliedEmail = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const suppliedPassword = typeof payload.password === 'string' ? payload.password : '';
  const emailMatches = Buffer.from(suppliedEmail);
  const expectedEmail = Buffer.from(adminEmail);
  const passwordMatches = Buffer.from(suppliedPassword);
  const expectedPassword = Buffer.from(adminPassword);
  const validEmail = emailMatches.length === expectedEmail.length && timingSafeEqual(emailMatches, expectedEmail);
  const validPassword = passwordMatches.length === expectedPassword.length && timingSafeEqual(passwordMatches, expectedPassword);
  if (!validEmail || !validPassword) {
    sendJson(response, 401, { error: 'Admin email or password is incorrect.' });
    return;
  }
  const token = createSession('admin');
  setSessionCookie(response, 'admin', token, request);
  sendJson(response, 200, { authenticated: true });
}

async function handleCustomersApi(request, response) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Customer records require HTTPS or a local SSH tunnel.' });
    return;
  }
  if (!getSession(request, 'admin')) {
    sendJson(response, 401, { error: 'Sign in as the administrator to view customer registrations.' });
    return;
  }
  const customers = await readCustomers();
  if (request.method === 'GET') {
    sendJson(response, 200, {
      customers: customers.map(({ id, name, phone, email, registeredAt, consentedAt }) => ({
        id, name, phone, email, registeredAt, consentedAt,
      })),
    });
    return;
  }
  if (request.method !== 'POST' && request.method !== 'PUT' && request.method !== 'DELETE') {
    sendJson(response, 405, { error: 'Use GET, POST, PUT, or DELETE to manage customers.' });
    return;
  }
  let payload = {};
  if (request.method === 'POST' || request.method === 'PUT') {
    payload = await parseJsonBody(request, response, 'Customer details must be valid JSON.');
    if (!payload) return;
  }
  if (request.method === 'POST') {
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    const phone = typeof payload.phone === 'string' ? payload.phone.trim() : '';
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (name.length < 2 || name.length > 100 || !/^[0-9]{10}$/.test(phone) || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      sendJson(response, 400, { error: 'Enter a valid name, 10-digit mobile number, and email.' });
      return;
    }
    if (customers.some((customer) => customer.email === email)) {
      sendJson(response, 409, { error: 'A customer with this email already exists.' });
      return;
    }
    const timestamp = new Date().toISOString();
    const customer = { id: randomUUID(), name, phone, email, registeredAt: timestamp, consentedAt: timestamp };
    customers.push(customer);
    await saveCustomers(customers);
    sendJson(response, 201, { customer });
    return;
  }
  const customerId = request.headers['x-customer-id'];
  if (typeof customerId !== 'string' || !customerId) {
    sendJson(response, 400, { error: 'A customer ID is required.' });
    return;
  }
  const index = customers.findIndex((customer) => customer.id === customerId);
  if (index < 0) {
    sendJson(response, 404, { error: 'Customer was not found.' });
    return;
  }
  if (request.method === 'DELETE') {
    customers.splice(index, 1);
    await saveCustomers(customers);
    let savedCarts = {};
    try {
      savedCarts = JSON.parse(await readFile(cartsPath, 'utf8'));
      if (!savedCarts || typeof savedCarts !== 'object' || Array.isArray(savedCarts)) throw new Error('Saved customer carts are invalid.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    delete savedCarts[customerId];
      await atomicWriteJson(cartsPath, savedCarts);
    sendJson(response, 200, { deleted: true });
    return;
  }
  const current = customers[index];
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  const phone = typeof payload.phone === 'string' ? payload.phone.trim() : '';
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (name.length < 2 || name.length > 100 || !/^[0-9]{10}$/.test(phone) || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    sendJson(response, 400, { error: 'Enter a valid name, 10-digit mobile number, and email.' });
    return;
  }
  if (customers.some((customer) => customer.id !== customerId && customer.email === email)) {
    sendJson(response, 409, { error: 'Another customer already uses this email.' });
    return;
  }
  customers[index] = { ...current, name, phone, email };
  await saveCustomers(customers);
  sendJson(response, 200, { customer: customers[index] });
}

async function readOrders() {
  try {
    const orders = JSON.parse(await readFile(ordersPath, 'utf8'));
    if (!Array.isArray(orders) || orders.length > 100_000) throw new Error('Saved customer orders are invalid.');
    return orders;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function handleCustomerOrders(request, response) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Orders require HTTPS or a local SSH tunnel.' });
    return;
  }
  const session = getSession(request, 'customer');
  if (!session) {
    sendJson(response, 401, { error: 'Sign in to manage orders.' });
    return;
  }
  const customer = (await readCustomers()).find((item) => item.id === session.userId);
  if (!customer) {
    sendJson(response, 404, { error: 'Customer account was not found.' });
    return;
  }
  if (request.method !== 'GET' && request.method !== 'POST') {
    sendJson(response, 405, { error: 'Use GET or POST for customer orders.' });
    return;
  }
  const orders = await readOrders();
  if (request.method === 'GET') {
    sendJson(response, 200, { orders: orders.filter((order) => order.customerId === customer.id) });
    return;
  }
  const payload = await parseJsonBody(request, response, 'Order details must be valid JSON.');
  if (!payload) return;
  const cart = normalizeCart(payload.cart);
  if (!cart?.length) {
    sendJson(response, 400, { error: 'An order must contain valid cart items.' });
    return;
  }
  const catalogue = await getCatalogueConfiguration();
  const authoritativeItems = [];
  const sellingPriceByItem = new Map();
  for (const submittedItem of cart) {
    const product = catalogue.products.find((item) => item.id === submittedItem.id);
    if (!product) {
      sendJson(response, 409, { error: `Product #${submittedItem.id} is no longer in the current catalogue.` });
      return;
    }
    if (product.outOfStock) {
      sendJson(response, 409, { error: `These products are out of stock: ${product.name}. Please update your cart.` });
      return;
    }
    const categoryOffer = catalogue.categoryOffers.find((offer) => offer.enabled && offer.category === product.category);
    const percent = product.discountPercent ?? categoryOffer?.percent ?? 0;
    const sellingPrice = percent ? Math.round(product.price * (100 - percent) / 100) : product.price;
    authoritativeItems.push({
      ...product,
      price: product.price,
      ...(percent ? { discountPercent: percent } : {}),
      quantity: submittedItem.quantity,
    });
    sellingPriceByItem.set(product.id, sellingPrice);
  }
  const soldOutItems = authoritativeItems.filter((item) => item.outOfStock);
  if (soldOutItems.length) {
    sendJson(response, 409, { error: `These products are out of stock: ${soldOutItems.map((item) => item.name).join(', ')}. Please update your cart.` });
    return;
  }
  const subtotal = authoritativeItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const categorySavings = authoritativeItems.reduce((sum, item) => {
    const sellingPrice = sellingPriceByItem.get(item.id) ?? item.price;
    return sum + (item.price - sellingPrice) * item.quantity;
  }, 0);
  const confirmedOrderCount = orders.filter((order) => order.customerId === customer.id && order.status === 'customer-confirmed').length;
  let discount = categorySavings;
  if (!customer.welcomeOfferRedeemedAt) {
    discount += Math.min(50, Math.max(0, subtotal));
  } else if (confirmedOrderCount > 0 && subtotal >= 1100) {
    discount += Math.min(100, Math.max(0, subtotal));
  }
  discount = Math.min(discount, subtotal);
  const order = {
    id: randomUUID(),
    customerId: customer.id,
    customerName: customer.name,
    customerEmail: customer.email,
    customerPhone: customer.phone,
    items: authoritativeItems,
    subtotal,
    discount,
    total: subtotal - discount,
    status: 'attempted',
    attemptedAt: new Date().toISOString(),
    confirmedAt: null,
  };
  orders.push(order);
  await atomicWriteJson(ordersPath, orders);
  sendJson(response, 201, { orderId: order.id, total: order.total });
}

async function handleConfirmCustomerOrder(request, response, orderId) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Orders require HTTPS or a local SSH tunnel.' });
    return;
  }
  if (request.method !== 'POST') {
    sendJson(response, 405, { error: 'Use POST to confirm the order status.' });
    return;
  }
  const session = getSession(request, 'customer');
  if (!session) {
    sendJson(response, 401, { error: 'Sign in to update the order.' });
    return;
  }
  const orders = await readOrders();
  const order = orders.find((item) => item.id === orderId && item.customerId === session.userId);
  if (!order) {
    sendJson(response, 404, { error: 'Order was not found.' });
    return;
  }
  order.status = 'customer-confirmed';
  order.confirmedAt ||= new Date().toISOString();
  const customers = await readCustomers();
  const customer = customers.find((item) => item.id === session.userId);
  if (customer && !customer.welcomeOfferRedeemedAt) {
    customer.welcomeOfferRedeemedAt = new Date().toISOString();
    await saveCustomers(customers);
  }
  await atomicWriteJson(ordersPath, orders);
  sendJson(response, 200, { confirmed: true });
}

async function handleAdminOrders(request, response) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Orders require HTTPS or a local SSH tunnel.' });
    return;
  }
  if (!getSession(request, 'admin')) {
    sendJson(response, 401, { error: 'Sign in as the administrator to view orders.' });
    return;
  }
  if (request.method === 'GET') {
    sendJson(response, 200, { orders: await readOrders() });
    return;
  }
  sendJson(response, 405, { error: 'Use GET to view orders.' });
}

async function handleAdminOrderDelete(request, response, orderId) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Orders require HTTPS or a local SSH tunnel.' });
    return;
  }
  if (!getSession(request, 'admin')) {
    sendJson(response, 401, { error: 'Sign in as the administrator to delete orders.' });
    return;
  }
  if (request.method !== 'DELETE') {
    sendJson(response, 405, { error: 'Use DELETE to remove an order.' });
    return;
  }
  const orders = await readOrders();
  const orderIndex = orders.findIndex((order) => order.id === orderId);
  if (orderIndex === -1) {
    sendJson(response, 404, { error: 'Order was not found.' });
    return;
  }
  orders.splice(orderIndex, 1);
  await atomicWriteJson(ordersPath, orders);
  sendJson(response, 200, { deleted: true });
}

function normalizeCart(value) {
  if (!Array.isArray(value) || value.length > 200) return null;
  const items = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    if (!Number.isSafeInteger(item.id) || item.id < 1 || item.id > 1_000_000) return null;
    if (typeof item.name !== 'string' || !item.name.trim() || item.name.length > 160) return null;
    if (typeof item.category !== 'string' || item.category.length > 100) return null;
    if (!Number.isSafeInteger(item.price) || item.price < 0 || item.price > 10_000_000) return null;
    if (item.discountPercent !== undefined && (!Number.isSafeInteger(item.discountPercent) || item.discountPercent < 0 || item.discountPercent > 90)) return null;
    if (item.countsTowardTargetOffers !== undefined && typeof item.countsTowardTargetOffers !== 'boolean') return null;
    if (item.outOfStock !== undefined && typeof item.outOfStock !== 'boolean') return null;
    if (typeof item.pack !== 'string' || item.pack.length > 160) return null;
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100_000) return null;
    const image = typeof item.image === 'string' && item.image.length <= 500
      && (item.image.startsWith('/product-images/') || item.image.startsWith('https://'))
      ? item.image
      : '';
    items.push({
      id: item.id,
      name: item.name.trim(),
      category: item.category,
      price: item.price,
      ...(item.discountPercent !== undefined ? { discountPercent: item.discountPercent } : {}),
      ...(item.countsTowardTargetOffers !== undefined ? { countsTowardTargetOffers: item.countsTowardTargetOffers } : {}),
      ...(item.outOfStock !== undefined ? { outOfStock: item.outOfStock } : {}),
      pack: item.pack,
      image,
      quantity: item.quantity,
    });
  }
  return items;
}

async function handleCustomerCart(request, response) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Customer carts require HTTPS or a local SSH tunnel.' });
    return;
  }
  const session = getSession(request, 'customer');
  if (!session) {
    sendJson(response, 401, { error: 'Sign in to load or save your cart.' });
    return;
  }
  let savedCarts = {};
  try {
    savedCarts = JSON.parse(await readFile(cartsPath, 'utf8'));
    if (!savedCarts || typeof savedCarts !== 'object' || Array.isArray(savedCarts)) throw new Error('Saved customer carts are invalid.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (request.method === 'GET') {
    sendJson(response, 200, { cart: normalizeCart(savedCarts[session.userId] || []) || [] });
    return;
  }
  if (request.method !== 'PUT') {
    sendJson(response, 405, { error: 'Use GET to load or PUT to save your cart.' });
    return;
  }
  const payload = await parseJsonBody(request, response, 'Cart details must be valid JSON.');
  if (!payload) return;
  const cart = normalizeCart(payload.cart);
  if (!cart) {
    sendJson(response, 400, { error: 'Cart contains invalid items or quantities.' });
    return;
  }
  savedCarts[session.userId] = cart;
  await atomicWriteJson(cartsPath, savedCarts);
  sendJson(response, 200, { saved: true });
}

async function readManifest(path) {
  try {
    const contents = await readFile(path, 'utf8');
    const value = JSON.parse(contents);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function getPublicImages() {
  const [builtIn, saved] = await Promise.all([
    readManifest(sourceManifestPath),
    readManifest(manifestPath),
  ]);
  const merged = { ...builtIn };
  for (const [id, image] of Object.entries(saved)) {
    if (image === null) merged[id] = null;
    else if (typeof image === 'string') merged[id] = image;
  }
  return merged;
}

async function writeManifest(manifest) {
  await atomicWriteJson(manifestPath, manifest);
}

function isRewardTierList(value) {
  if (!Array.isArray(value) || value.length > 30) return false;
  const ids = new Set();
  let previousThreshold = 0;

  for (const tier of value) {
    if (!tier || typeof tier !== 'object' || Array.isArray(tier)) return false;
    if (
      typeof tier.id !== 'string'
      || !/^[a-zA-Z0-9_-]{1,80}$/.test(tier.id)
      || ids.has(tier.id)
      || !Number.isSafeInteger(tier.threshold)
      || tier.threshold <= previousThreshold
      || !Number.isSafeInteger(tier.candleValue)
      || tier.candleValue < 0
      || !Number.isSafeInteger(tier.crackerValue)
      || tier.crackerValue < 0
      || typeof tier.bonusPack !== 'string'
      || tier.bonusPack.length > 100
      || typeof tier.enabled !== 'boolean'
    ) return false;
    ids.add(tier.id);
    previousThreshold = tier.threshold;
  }
  return true;
}

async function getRewardTiers() {
  let tiers;
  try {
    tiers = JSON.parse(await readFile(rewardTiersPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    tiers = JSON.parse(await readFile(sourceRewardTiersPath, 'utf8'));
  }
  if (!isRewardTierList(tiers)) throw new Error('Saved reward tiers are invalid.');
  return tiers;
}

async function saveRewardTiers(tiers) {
  await atomicWriteJson(rewardTiersPath, tiers);
}

function isCatalogueConfiguration(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { products, categoryOffers } = value;
  if (!Array.isArray(products) || products.length > 500 || !Array.isArray(categoryOffers) || categoryOffers.length > 200) return false;
  const productIds = new Set();
  for (const product of products) {
    if (!product || typeof product !== 'object' || Array.isArray(product)) return false;
    if (!Number.isSafeInteger(product.id) || product.id < 1 || product.id > 1_000_000 || productIds.has(product.id)) return false;
    if (typeof product.name !== 'string' || !product.name.trim() || product.name.length > 160) return false;
    if (typeof product.category !== 'string' || !product.category.trim() || product.category.length > 100) return false;
    if (!Number.isSafeInteger(product.price) || product.price < 0 || product.price > 10_000_000) return false;
    if (product.discountPercent !== undefined && (!Number.isSafeInteger(product.discountPercent) || product.discountPercent < 0 || product.discountPercent > 90)) return false;
    if (product.countsTowardTargetOffers !== undefined && typeof product.countsTowardTargetOffers !== 'boolean') return false;
    if (product.outOfStock !== undefined && typeof product.outOfStock !== 'boolean') return false;
    if (typeof product.pack !== 'string' || product.pack.length > 160) return false;
    if (typeof product.image !== 'string' || product.image.length > 300_000) return false;
    const validImage = product.image === ''
      || product.image.startsWith('/product-images/')
      || product.image.startsWith('https://')
      || /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(product.image);
    if (!validImage) return false;
    productIds.add(product.id);
  }
  const offerIds = new Set();
  const categories = new Set();
  for (const offer of categoryOffers) {
    if (!offer || typeof offer !== 'object' || Array.isArray(offer)) return false;
    if (typeof offer.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(offer.id) || offerIds.has(offer.id)) return false;
    if (typeof offer.category !== 'string' || !offer.category.trim() || offer.category.length > 100 || categories.has(offer.category)) return false;
    if (!Number.isSafeInteger(offer.percent) || offer.percent < 1 || offer.percent > 90) return false;
    if (typeof offer.enabled !== 'boolean') return false;
    if (offer.countsTowardTargetOffers !== undefined && typeof offer.countsTowardTargetOffers !== 'boolean') return false;
    offerIds.add(offer.id);
    categories.add(offer.category);
  }
  return true;
}

async function getCatalogueConfiguration() {
  try {
    const configuration = JSON.parse(await readFile(cataloguePath, 'utf8'));
    if (!isCatalogueConfiguration(configuration)) throw new Error('Saved catalogue configuration is invalid.');
    return { ...configuration, initialized: true };
  } catch (error) {
    if (error.code === 'ENOENT') return { products: [], categoryOffers: [], initialized: false };
    throw error;
  }
}

async function handleCatalogueApi(request, response) {
  if (request.method === 'GET') {
    sendJson(response, 200, await getCatalogueConfiguration());
    return;
  }
  if (request.method !== 'PUT') {
    sendJson(response, 405, { error: 'Use GET to load or PUT to update the catalogue.' });
    return;
  }
  if (!uploadToken && !getSession(request, 'admin')) {
    sendJson(response, 503, { error: 'Catalogue updates are not configured on this server.' });
    return;
  }
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Use HTTPS or an SSH tunnel to update the catalogue.' });
    return;
  }
  if (!isAuthorized(request)) {
    sendJson(response, 401, { error: 'Sign in as the administrator to update the catalogue.' });
    return;
  }
  const configuration = await parseJsonBody(request, response, 'Catalogue details must contain valid JSON.');
  if (!configuration) return;
  if (!isCatalogueConfiguration(configuration)) {
    sendJson(response, 400, { error: 'Products and category offers must have valid unique IDs, names, prices, and discount percentages.' });
    return;
  }
  await atomicWriteJson(cataloguePath, configuration);
  sendJson(response, 200, configuration);
}

function isPaymentSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { upiIds, activeUpiId } = value;
  if (!Array.isArray(upiIds) || upiIds.length !== 2) return false;
  const validUpiId = (upiId) => typeof upiId === 'string'
    && upiId.length <= 100
    && /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(upiId);
  return validUpiId(upiIds[0])
    && validUpiId(upiIds[1])
    && upiIds[0].toLowerCase() !== upiIds[1].toLowerCase()
    && validUpiId(activeUpiId)
    && upiIds.includes(activeUpiId);
}

function isSiteStatus(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
    && typeof value.closed === 'boolean'
    && typeof value.message === 'string'
    && value.message.length <= 300;
}

async function getSiteStatus() {
  try {
    const contents = await readFile(siteStatusPath, 'utf8');
    const value = JSON.parse(contents.replace(/^\uFEFF/, '').trim());
    return isSiteStatus(value) ? value : { closed: true, message: 'We are not accepting new orders right now.' };
  } catch (error) {
    if (error.code === 'ENOENT') return { closed: true, message: 'We are not accepting new orders right now.' };
    throw error;
  }
}

async function handleSiteStatusApi(request, response) {
  if (request.method === 'GET') {
    sendJson(response, 200, await getSiteStatus());
    return;
  }
  if (request.method !== 'PUT') {
    sendJson(response, 405, { error: 'Use GET to load or PUT to update the site status.' });
    return;
  }
  if (!isSecureUpload(request) || !getSession(request, 'admin')) {
    sendJson(response, 401, { error: 'Sign in as the administrator to update site status.' });
    return;
  }
  const status = await parseJsonBody(request, response, 'Site status must contain valid JSON.');
  if (!status || !isSiteStatus(status)) {
    sendJson(response, 400, { error: 'Site status must include closed and message fields.' });
    return;
  }
  await atomicWriteJson(siteStatusPath, status);
  sendJson(response, 200, status);
}

async function getPaymentSettings() {
  try {
    const settings = JSON.parse(await readFile(paymentSettingsPath, 'utf8'));
    if (!isPaymentSettings(settings)) throw new Error('Saved payment settings are invalid.');
    return settings;
  } catch (error) {
    if (error.code === 'ENOENT') return defaultPaymentSettings;
    throw error;
  }
}

async function handlePaymentSettingsApi(request, response) {
  if (request.method === 'GET') {
    sendJson(response, 200, await getPaymentSettings());
    return;
  }
  if (request.method !== 'PUT') {
    sendJson(response, 405, { error: 'Use GET to load or PUT to update payment settings.' });
    return;
  }
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Use HTTPS or an SSH tunnel to update payment settings.' });
    return;
  }
  if (!getSession(request, 'admin')) {
    sendJson(response, 401, { error: 'Sign in as the administrator to update payment settings.' });
    return;
  }
  const settings = await parseJsonBody(request, response, 'Payment settings must contain valid JSON.');
  if (!settings) return;
  if (!isPaymentSettings(settings)) {
    sendJson(response, 400, { error: 'Enter two different valid UPI IDs and select one as active.' });
    return;
  }
  await atomicWriteJson(paymentSettingsPath, settings);
  sendJson(response, 200, settings);
}

async function readRequestBody(request) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += chunk.length;
    if (totalBytes > maximumRequestBytes) {
      const error = new Error('Request exceeds the upload size limit.');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function serveProductImage(response, productId, extension) {
  for (const directory of [uploadDirectory, builtImageDirectory]) {
    const imagePath = resolve(directory, `${productId}.${extension}`);
    try {
      const image = await readFile(imagePath);
      response.writeHead(200, {
        'Cache-Control': 'public, max-age=300',
        'Content-Type': mimeTypes[`.${extension}`],
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(image);
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

async function serveStatic(response, pathname) {
  const relativePath = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const filePath = resolve(distDirectory, relativePath);
  if (filePath !== distDirectory && !filePath.startsWith(`${distDirectory}${sep}`)) {
    sendJson(response, 400, { error: 'Invalid file path.' });
    return;
  }

  try {
    const contents = await readFile(filePath);
    response.writeHead(200, {
      'Cache-Control': filePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
      'Content-Type': mimeTypes[extname(filePath)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
    });
    response.end(contents);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const index = await readFile(resolve(distDirectory, 'index.html'));
      response.writeHead(200, { 'Content-Type': mimeTypes['.html'], 'Cache-Control': 'no-cache' });
      response.end(index);
      return;
    }
    throw error;
  }
}

async function handleWelcomeOfferRedemption(request, response) {
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Welcome offers require HTTPS or a local SSH tunnel.' });
    return;
  }
  if (request.method !== 'POST') {
    sendJson(response, 405, { error: 'Use POST to redeem the welcome offer.' });
    return;
  }
  const session = getSession(request, 'customer');
  if (!session) {
    sendJson(response, 401, { error: 'Sign in to redeem the welcome offer.' });
    return;
  }
  const customers = await readCustomers();
  const customer = customers.find((item) => item.id === session.userId);
  if (!customer) {
    sendJson(response, 404, { error: 'Customer account was not found.' });
    return;
  }
  const orders = await readOrders();
  const hasConfirmedOrder = orders.some((order) =>
    order.customerId === customer.id && order.status === 'customer-confirmed');
  if (!hasConfirmedOrder) {
    sendJson(response, 409, { error: 'The welcome offer is redeemed only after an order is confirmed.' });
    return;
  }
  if (!customer.welcomeOfferRedeemedAt) {
    customer.welcomeOfferRedeemedAt = new Date().toISOString();
    await saveCustomers(customers);
  }
  sendJson(response, 200, { available: false });
}

async function handleImageApi(request, response, url) {
  if (request.method === 'GET') {
    sendJson(response, 200, await getPublicImages());
    return;
  }
  if (request.method !== 'POST' && request.method !== 'DELETE') {
    sendJson(response, 405, { error: 'Use GET, POST, or DELETE for product photos.' });
    return;
  }
  if (!uploadToken && !getSession(request, 'admin')) {
    sendJson(response, 503, { error: 'Photo uploads are not configured on this server.' });
    return;
  }
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Use HTTPS or an SSH tunnel to upload product photos.' });
    return;
  }
  if (!isAuthorized(request)) {
    sendJson(response, 401, { error: 'Invalid photo upload token.' });
    return;
  }

  let payload = {};
  if (request.method === 'POST') {
    try {
      const parsed = JSON.parse(await readRequestBody(request));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(response, 400, { error: 'Request body must be a JSON object.' });
        return;
      }
      payload = parsed;
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : 'Request body must be valid JSON.' });
      return;
    }
  }
  const productId = Number(payload.productId ?? url.searchParams.get('productId'));
  if (!Number.isInteger(productId) || productId < 1 || productId > maximumProductId) {
    sendJson(response, 400, { error: 'Invalid catalog product ID.' });
    return;
  }

  const savedManifest = await readManifest(manifestPath);
  if (request.method === 'DELETE') {
    await rm(resolve(uploadDirectory, `${productId}.jpg`), { force: true });
    savedManifest[String(productId)] = null;
    await writeManifest(savedManifest);
    sendJson(response, 200, { removed: true });
    return;
  }

  if (typeof payload.data !== 'string') {
    sendJson(response, 400, { error: 'Upload a valid JPEG image.' });
    return;
  }
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+=*)$/.exec(payload.data);
  if (!match) {
    sendJson(response, 400, { error: 'Upload a valid JPEG image.' });
    return;
  }
  const image = Buffer.from(match[1], 'base64');
  if (image.length < 3 || image.length > maximumImageBytes || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) {
    sendJson(response, 413, { error: 'JPEG image is invalid or exceeds 1.5 MB.' });
    return;
  }

  await mkdir(uploadDirectory, { recursive: true });
  const imagePath = resolve(uploadDirectory, `${productId}.jpg`);
  const temporaryImagePath = `${imagePath}.tmp`;
  await writeFile(temporaryImagePath, image);
  await rename(temporaryImagePath, imagePath);
  const imageUrl = `/product-images/${productId}.jpg`;
  savedManifest[String(productId)] = imageUrl;
  await writeManifest(savedManifest);
  sendJson(response, 200, { image: imageUrl });
}

async function handleRewardTiersApi(request, response) {
  if (request.method === 'GET') {
    sendJson(response, 200, await getRewardTiers());
    return;
  }
  if (request.method !== 'PUT') {
    sendJson(response, 405, { error: 'Use GET to list or PUT to update reward tiers.' });
    return;
  }
  if (!uploadToken && !getSession(request, 'admin')) {
    sendJson(response, 503, { error: 'Reward updates are not configured on this server.' });
    return;
  }
  if (!isSecureUpload(request)) {
    sendJson(response, 400, { error: 'Use HTTPS or an SSH tunnel to update rewards.' });
    return;
  }
  if (!isAuthorized(request)) {
    sendJson(response, 401, { error: 'Invalid photo upload token.' });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readRequestBody(request));
  } catch (error) {
    sendJson(response, error.statusCode || 400, { error: error.statusCode ? error.message : 'Request body must contain valid JSON.' });
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !isRewardTierList(body.tiers)) {
    sendJson(response, 400, { error: 'Reward tiers must be valid, uniquely ordered entries.' });
    return;
  }
  await saveRewardTiers(body.tiers);
  sendJson(response, 200, { tiers: body.tiers });
}

if (Boolean(tlsCertificatePath) !== Boolean(tlsPrivateKeyPath)) {
  throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE to enable HTTPS.');
}

const requestHandler = async (request, response) => {
  try {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (url.pathname === '/api/product-images') {
      await handleImageApi(request, response, url);
      return;
    }
    if (url.pathname === '/api/reward-tiers') {
      await handleRewardTiersApi(request, response);
      return;
    }
    if (url.pathname === '/api/catalogue') {
      await handleCatalogueApi(request, response);
      return;
    }
    if (url.pathname === '/api/payment-settings') {
      await handlePaymentSettingsApi(request, response);
      return;
    }
    if (url.pathname === '/api/site-status') {
      await handleSiteStatusApi(request, response);
      return;
    }
    if (url.pathname === '/api/customers') {
      await handleCustomersApi(request, response);
      return;
    }
    if (url.pathname === '/api/customers/password') {
      await handleCustomerPasswordReset(request, response);
      return;
    }
    const adminOrderMatch = /^\/api\/orders\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (adminOrderMatch) {
      await handleAdminOrderDelete(request, response, adminOrderMatch[1]);
      return;
    }
    if (url.pathname === '/api/orders') {
      await handleAdminOrders(request, response);
      return;
    }
    if (url.pathname === '/api/customer-orders') {
      await handleCustomerOrders(request, response);
      return;
    }
    const confirmOrderMatch = /^\/api\/customer-orders\/([0-9a-f-]{36})\/confirm$/i.exec(url.pathname);
    if (confirmOrderMatch) {
      await handleConfirmCustomerOrder(request, response, confirmOrderMatch[1]);
      return;
    }
    if (url.pathname === '/api/auth/register' || url.pathname === '/api/auth/login' || url.pathname === '/api/auth/session' || url.pathname === '/api/auth/logout') {
      await handleCustomerAuth(request, response, url.pathname.split('/').at(-1));
      return;
    }
    if (url.pathname === '/api/admin/login' || url.pathname === '/api/admin/session' || url.pathname === '/api/admin/logout') {
      await handleAdminAuth(request, response, url.pathname.split('/').at(-1));
      return;
    }
    if (url.pathname === '/api/customer-cart') {
      await handleCustomerCart(request, response);
      return;
    }
    if (url.pathname === '/api/customer-welcome-offer/redeem') {
      await handleWelcomeOfferRedemption(request, response);
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, 405, { error: 'Method not allowed.' });
      return;
    }
    const imageMatch = /^\/product-images\/([1-9]\d{0,6})\.(jpg|webp)$/.exec(url.pathname);
    if (imageMatch) {
      const productId = Number(imageMatch[1]);
      if (productId > maximumProductId || !(await serveProductImage(response, productId, imageMatch[2]))) {
        sendJson(response, 404, { error: 'Product image not found.' });
      }
      return;
    }
    await serveStatic(response, url.pathname);
  } catch (error) {
    console.error('Production request failed:', error);
    if (!response.headersSent) sendJson(response, 500, { error: 'The server could not complete the request.' });
    else response.destroy();
  }
};

const server = tlsCertificatePath
  ? createHttpsServer({
      cert: readFileSync(tlsCertificatePath),
      key: readFileSync(tlsPrivateKeyPath),
    }, requestHandler)
  : createServer(requestHandler);

server.listen(port, host, () => {
  console.log(`Production site listening at ${tlsCertificatePath ? 'https' : 'http'}://${host}:${port}`);
  console.log(uploadToken
    ? 'Administrator sessions and the configured upload token can manage product photos and rewards.'
    : 'Product photo and reward changes require an administrator session; PHOTO_UPLOAD_TOKEN is not configured.');
});
