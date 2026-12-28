'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const {
  ADMIN_PASSWORD,
  createTestContext,
  adminClient,
  makeLabels,
} = require('./helpers');
const {
  ADMIN_COOKIE,
  SESSION_TTL_MS,
  createAdminAuth,
} = require('../src/admin-auth');

function login(context, password = ADMIN_PASSWORD) {
  return request(context.app)
    .post('/admin/login')
    .type('form')
    .send({ password });
}

function sessionCookie(response) {
  const cookies = response.headers['set-cookie'];
  assert.ok(cookies && cookies[0], 'Le cookie de session doit être présent');
  return cookies[0].split(';')[0];
}

test('les routes admin refusent les accès anonymes sans modifier la partie', async (t) => {
  const context = createTestContext(t);
  for (const path of ['/admin', '/admin/snapshots', '/admin/snapshots/1']) {
    await request(context.app).get(path).expect(302).expect('Location', '/admin/login');
  }

  const version = context.service.getGame().version;
  const response = await request(context.app)
    .post('/admin/grid')
    .type('form')
    .send({ title: 'Intrusion', labels: makeLabels('Intrusion') })
    .set('Accept', 'application/json')
    .expect(401);
  assert.equal(response.body.error.code, 'admin_auth_required');
  assert.equal(context.service.getGame().version, version);
  assert.notEqual(context.service.getGame().title, 'Intrusion');

  const crossOrigin = await login(context)
    .set('Origin', 'https://evil.test')
    .expect(403);
  assert.equal(crossOrigin.headers['set-cookie'], undefined);
});

test('le changement de taille exige une session admin et une origine autorisée', async (t) => {
  const context = createTestContext(t);
  const version = context.service.getGame().version;
  const anonymous = await request(context.app)
    .post('/admin/grid-size')
    .type('form')
    .set('Accept', 'application/json')
    .send({ size: '4' })
    .expect(401);
  assert.equal(anonymous.body.error.code, 'admin_auth_required');

  const authenticated = await login(context).expect(303);
  const crossOrigin = await request(context.app)
    .post('/admin/grid-size')
    .set('Cookie', sessionCookie(authenticated))
    .set('Origin', 'https://evil.test')
    .set('Accept', 'application/json')
    .type('form')
    .send({ size: '4' })
    .expect(403);
  assert.equal(crossOrigin.body.error.code, 'cross_origin');
  assert.equal(context.service.getGame().version, version);
  assert.equal(context.service.getGame().gridSize, 5);
  assert.equal(context.errors.length, 0);
});

test('le formulaire accepte uniquement le bon mot de passe et crée un cookie protégé', async (t) => {
  const context = createTestContext(t);
  const loginPage = await request(context.app).get('/admin/login').expect(200);
  assert.match(loginPage.text, /type="password"/);
  assert.match(loginPage.text, /autocomplete="current-password"/);
  assert.equal(loginPage.text.includes('name="username"'), false);

  const wrong = await login(context, 'definitely-wrong').expect(401);
  assert.match(wrong.text, /Mot de passe incorrect/);
  assert.equal(wrong.text.includes('definitely-wrong'), false);
  assert.equal(wrong.headers['set-cookie'], undefined);

  const success = await login(context).expect(303);
  assert.equal(success.headers.location, '/admin');
  const setCookie = success.headers['set-cookie'][0];
  assert.match(setCookie, new RegExp(`^${ADMIN_COOKIE}=[A-Za-z0-9_-]{43}`));
  assert.match(setCookie, /Path=\/admin/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Max-Age=43200/);
  assert.doesNotMatch(setCookie, /; Secure/);
  assert.equal(setCookie.includes(ADMIN_PASSWORD), false);

  const cookie = sessionCookie(success);
  const admin = await request(context.app).get('/admin').set('Cookie', cookie).expect(200);
  assert.match(admin.text, /action="\/admin\/logout"/);
  assert.equal(admin.text.includes(ADMIN_PASSWORD), false);
  await request(context.app)
    .get('/admin/login')
    .set('Cookie', cookie)
    .expect(302)
    .expect('Location', '/admin');
  await request(context.app)
    .get('/admin/dev-admin-token-change-me')
    .set('Cookie', cookie)
    .expect(404);
});

test('la déconnexion révoque la session côté serveur et expire le cookie', async (t) => {
  const context = createTestContext(t);
  const agent = request.agent(context.app);
  const loggedIn = await agent
    .post('/admin/login')
    .type('form')
    .send({ password: ADMIN_PASSWORD })
    .expect(303);
  const oldCookie = sessionCookie(loggedIn);
  await agent.get('/admin').expect(200);

  const logout = await agent.post('/admin/logout').expect(303);
  assert.equal(logout.headers.location, '/admin/login?notice=logged-out');
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  assert.match(logout.headers['set-cookie'][0], /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
  await agent.get('/admin').expect(302).expect('Location', '/admin/login');
  await request(context.app)
    .get('/admin')
    .set('Cookie', oldCookie)
    .expect(302)
    .expect('Location', '/admin/login');

  const notice = await request(context.app).get(logout.headers.location).expect(200);
  assert.match(notice.text, /Vous êtes maintenant déconnecté/);
  await agent.post('/admin/logout').expect(401);
});

test('une nouvelle connexion effectue la rotation du jeton et révoque l’ancienne session', async (t) => {
  const context = createTestContext(t);
  const first = await login(context).expect(303);
  const firstCookie = sessionCookie(first);
  const second = await login(context)
    .set('Cookie', firstCookie)
    .expect(303);
  const secondCookie = sessionCookie(second);

  assert.notEqual(firstCookie, secondCookie);
  await request(context.app)
    .get('/admin')
    .set('Cookie', firstCookie)
    .expect(302)
    .expect('Location', '/admin/login');
  await request(context.app).get('/admin').set('Cookie', secondCookie).expect(200);
});

test('la limitation de débit bloque les tentatives de connexion répétées', async (t) => {
  const context = createTestContext(t);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await login(context, `wrong-${attempt}`).expect(401);
  }

  const limited = await login(context)
    .set('Accept', 'application/json')
    .expect(429);
  assert.equal(limited.body.error.code, 'rate_limited');
  assert.equal(limited.headers['set-cookie'], undefined);
  await request(context.app).get('/admin').expect(302).expect('Location', '/admin/login');
});

test('le cookie est Secure en production HTTPS mais pas sur le loopback HTTP', async (t) => {
  const production = createTestContext(t, { NODE_ENV: 'production' });
  const secure = await login(production).expect(303);
  assert.match(secure.headers['set-cookie'][0], /; Secure/);

  const loopback = createTestContext(t, {
    NODE_ENV: 'production',
    BASE_URL: 'http://127.0.0.1:3000',
  });
  const local = await login(loopback).expect(303);
  assert.doesNotMatch(local.headers['set-cookie'][0], /; Secure/);
});

test('les sessions expirent et les cookies malformés sont ignorés', () => {
  let timestamp = 1000;
  const auth = createAdminAuth({
    password: ADMIN_PASSWORD,
    now: () => timestamp,
  });
  const req = { get: () => null };
  const res = { append: () => {} };
  const token = auth.startSession(req, res);
  const authenticatedReq = { get: () => `${ADMIN_COOKIE}=${token}` };

  assert.equal(auth.verifyPassword(ADMIN_PASSWORD), true);
  assert.equal(auth.verifyPassword('incorrect'), false);
  assert.equal(auth.verifyPassword(undefined), false);
  assert.equal(auth.isAuthenticated(authenticatedReq), true);

  timestamp += SESSION_TTL_MS;
  assert.equal(auth.isAuthenticated(authenticatedReq), false);
  const malformedReq = { get: () => `${ADMIN_COOKIE}=%E0%A4%A` };
  assert.equal(auth.isAuthenticated(malformedReq), false);
});
