'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const {
  ADMIN_PASSWORD,
  makeLabels,
  createTestContext,
  adminClient,
  addParticipantViaAdmin,
} = require('./helpers');
const { DEFAULT_TITLE } = require('../src/defaults');
const { PALETTE } = require('../src/colors');

function markRequest(app, participant, cellId, json = true, marked = true) {
  const pending = request(app)
    .post(`/p/${participant.token}/cells/${cellId}/mark`)
    .type('form')
    .send({ marked: String(marked) });
  return json ? pending.set('Accept', 'application/json') : pending;
}

test('les pages publiques, les assets et les en-têtes de sécurité répondent correctement', async (t) => {
  const context = createTestContext(t);
  const home = await request(context.app).get('/').expect(200);
  assert.match(home.text, /Une grille commune/);
  assert.match(home.text, /href="\/admin"/);
  assert.equal(home.text.includes(ADMIN_PASSWORD), false);
  assert.match(home.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(home.headers['referrer-policy'], 'same-origin');
  assert.match(home.text, /<meta name="referrer" content="same-origin">/);
  assert.equal(home.headers['x-powered-by'], undefined);

  const health = await request(context.app).get('/health').expect(200);
  assert.deepEqual(health.body, { status: 'ok' });
  await request(context.app).get('/favicon.svg').expect('Content-Type', /image\/svg\+xml/).expect(200);
  await request(context.app).get('/vendor/pico/pico.min.css').expect('Content-Type', /text\/css/).expect(200);
  const css = await request(context.app).get('/css/app.css').expect('Content-Type', /text\/css/).expect(200);
  assert.match(css.text, /grid-template-columns: repeat\(var\(--grid-size, 5\), minmax\(44px, 1fr\)\)/);
  assert.match(css.text, /@media \(max-width: 640px\)[\s\S]*?\.bingo-grid\s*\{[^}]*overflow-x: auto;/);
  assert.match(css.text, /@media \(max-width: 640px\)[\s\S]*?\.bingo-cell__label\s*\{[^}]*font-size: clamp\(0\.6rem, 2\.5vw, 0\.72rem\);[^}]*-webkit-line-clamp: 5;/);
  await request(context.app).get('/js/participant.js').expect('Content-Type', /javascript/).expect(200);

  const login = await request(context.app).get('/admin/login').expect(200);
  assert.match(login.text, /name="password"/);
  await request(context.app).get(context.adminPath).expect(302).expect('Location', '/admin/login');
  const adminSession = await adminClient(context);
  const admin = await adminSession.get(context.adminPath).expect(200);
  assert.equal((admin.text.match(/name="labels"/g) || []).length, 25);
  await adminSession.get('/admin/mauvais-token').expect(404);
  assert.equal(context.errors.length, 0);
});

test('le formulaire organisateur met à jour la grille et refuse une grille incomplète', async (t) => {
  const context = createTestContext(t);
  const adminSession = await adminClient(context);
  const response = await adminSession
    .post(`${context.adminPath}/grid`)
    .type('form')
    .send({ title: 'Soirée jeux', labels: makeLabels('Défi') })
    .expect(303);
  assert.match(response.headers.location, /notice=grid-updated/);

  const admin = await adminSession.get(response.headers.location).expect(200);
  assert.match(admin.text, /Soirée jeux/);
  assert.match(admin.text, /Défi 1/);
  assert.match(admin.text, /La grille a été mise à jour/);

  await adminSession
    .post(`${context.adminPath}/grid`)
    .type('form')
    .send({ title: 'Invalide', labels: makeLabels().slice(1) })
    .expect(400);
  await adminSession.post(`${context.adminPath}/grid`).expect(400);
  assert.equal(context.service.getGame().title, 'Soirée jeux');
  assert.equal(context.service.getPublicState().cells[0].label, 'Défi 1');
  assert.equal(context.errors.length, 0);
});

test('le formulaire organisateur change la taille de la grille carrée', async (t) => {
  const context = createTestContext(t);
  const adminSession = await adminClient(context);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const cellId = context.service.getPublicState().cells[0].id;
  await markRequest(context.app, alice, cellId).expect(200);

  const response = await adminSession
    .post(`${context.adminPath}/grid-size`)
    .type('form')
    .send({ size: '4' })
    .expect(303);
  assert.match(response.headers.location, /notice=grid-size-updated/);

  const admin = await adminSession.get(response.headers.location).expect(200);
  assert.equal((admin.text.match(/name="labels"/g) || []).length, 16);
  assert.match(admin.text, /4 × 4 · 16 cases/);
  assert.match(admin.text, /La taille de la grille a été modifiée/);
  assert.match(admin.text, /data-grid-size-form/);
  assert.match(admin.text, /data-current-size="4"/);
  assert.match(admin.text, /data-confirm-shrink="Réduire la grille/);

  const page = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.equal((page.text.match(/data-cell-form/g) || []).length, 16);
  assert.match(page.text, /--grid-size: 4/);
  assert.match(page.text, /data-grid-size="4"/);

  const state = await request(context.app)
    .get(`/p/${alice.token}/state`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(state.body.gridSize, 4);
  assert.equal(state.body.cells.length, 16);
  assert.equal(state.body.cells[0].marks.length, 1);

  const unchangedVersion = context.service.getGame().version;
  const unchanged = await adminSession
    .post(`${context.adminPath}/grid-size`)
    .type('form')
    .send({ size: '4' })
    .expect(303);
  assert.match(unchanged.headers.location, /notice=grid-size-unchanged/);
  const unchangedPage = await adminSession.get(unchanged.headers.location).expect(200);
  assert.match(unchangedPage.text, /La grille est déjà à cette taille\. Aucun changement effectué\./);
  assert.equal(context.service.getGame().version, unchangedVersion);

  for (const size of ['2', '8', 'abc', '4.5', '']) {
    await adminSession
      .post(`${context.adminPath}/grid-size`)
      .type('form')
      .send({ size })
      .expect(400);
  }
  assert.equal(context.service.getGame().gridSize, 4);
  assert.equal(context.service.getPublicState().cells.length, 16);
  assert.equal(context.errors.length, 0);
});

test('le formulaire de grille accepte le maximum Unicode borné sans assouplir les autres limites', async (t) => {
  const context = createTestContext(t);
  const adminSession = await adminClient(context);
  await adminSession
    .post(`${context.adminPath}/grid-size`)
    .type('form')
    .send({ size: '7' })
    .expect(303);

  const title = '€'.repeat(80);
  const labels = Array.from({ length: 49 }, () => '€'.repeat(120));
  await adminSession
    .post(`${context.adminPath}/grid`)
    .type('form')
    .send({ title, labels })
    .expect(303);
  assert.equal(context.service.getGame().title, title);
  assert.equal(context.service.getPublicState().cells.length, 49);
  assert.equal(context.service.getPublicState().cells.every((cell) => cell.label === labels[0]), true);

  const version = context.service.getGame().version;
  await adminSession
    .post(`${context.adminPath}/grid`)
    .type('form')
    .send({ title, labels, padding: 'x'.repeat(16 * 1024) })
    .expect(413);
  await adminSession
    .post(`${context.adminPath}/grid`)
    .set('Content-Type', 'application/json')
    .send(JSON.stringify({ title, labels, padding: 'x'.repeat(33 * 1024) }))
    .expect(413);
  await adminSession
    .post(`${context.adminPath}/grid-size`)
    .type('form')
    .send({ size: '3', padding: 'x'.repeat(33 * 1024) })
    .expect(413);
  await adminSession
    .post(`${context.adminPath}/grid-size`)
    .set('Content-Type', 'application/json')
    .send(JSON.stringify({ size: 3, padding: 'x'.repeat(33 * 1024) }))
    .expect(413);

  assert.equal(context.service.getGame().gridSize, 7);
  assert.equal(context.service.getGame().version, version);
  assert.equal(context.service.getGame().title, title);
  assert.equal(context.errors.length, 0);
});

test('les liens organisateur sont complets mais les pages participants ne divulguent aucun autre jeton', async (t) => {
  const context = createTestContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');

  const adminSession = await adminClient(context);
  const admin = await adminSession.get(context.adminPath).expect(200);
  assert.equal(admin.text.includes(`https://bingo.test/p/${alice.token}`), true);
  assert.equal(admin.text.includes(`https://bingo.test/p/${bob.token}`), true);

  const alicePage = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.match(alicePage.text, /Alice/);
  assert.match(alicePage.text, /Bob/);
  assert.equal(alicePage.text.includes(alice.token), true);
  assert.equal(alicePage.text.includes(bob.token), false);
  assert.equal(alicePage.text.includes(ADMIN_PASSWORD), false);
  assert.equal((alicePage.text.match(/data-cell-form/g) || []).length, 25);
  assert.match(alicePage.text, /<h1 data-game-title>Bingo partagé<\/h1>/);
  assert.match(alicePage.text, /<html lang="fr" data-theme="light">/);
  assert.equal(alicePage.headers['cache-control'], 'no-store');

  const bobPage = await request(context.app).get(`/p/${bob.token}`).expect(200);
  assert.equal(bobPage.text.includes(alice.token), false);
  await request(context.app).get('/p/token-invalide').expect(404);
});

test('les endpoints JSON définissent les marques sans doublon ni fuite de jetons', async (t) => {
  const context = createTestContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');
  const cellId = context.service.getPublicState().cells[0].id;

  const first = await markRequest(context.app, alice, cellId).expect(200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.marked, true);
  assert.equal(first.body.changed, true);
  assert.equal(first.body.state.cells[0].marks.length, 1);
  assert.equal(first.body.state.cells[0].marks[0].id, alice.id);

  const second = await markRequest(context.app, alice, cellId, true, false).expect(200);
  assert.equal(second.body.marked, false);
  assert.equal(second.body.changed, true);
  assert.equal(second.body.state.cells[0].marks.length, 0);

  await markRequest(context.app, alice, cellId).expect(200);
  const version = context.service.getGame().version;
  const duplicate = await markRequest(context.app, alice, cellId).expect(200);
  assert.equal(duplicate.body.marked, true);
  assert.equal(duplicate.body.changed, false);
  assert.equal(duplicate.body.version, version);
  assert.equal(context.service.getGame().version, version);

  await markRequest(context.app, bob, cellId).expect(200);
  const state = await request(context.app)
    .get(`/p/${alice.token}/state`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(state.headers['cache-control'], 'no-store');
  assert.deepEqual(state.body.cells[0].marks.map((mark) => mark.id).sort(), [alice.id, bob.id].sort());
  assert.equal(JSON.stringify(state.body).includes(alice.token), false);
  assert.equal(JSON.stringify(state.body).includes(bob.token), false);
  assert.equal(state.body.participants.every((participant) => !('token' in participant)), true);

  const missing = await markRequest(context.app, alice, 99999).expect(404);
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.error.code, 'cell_not_found');
  await markRequest(context.app, alice, 'invalide').expect(400);
  await request(context.app)
    .post(`/p/${alice.token}/cells/${cellId}/mark`)
    .set('Accept', 'application/json')
    .expect(400);
});

test('les participants modifient leur couleur via leur lien, en JSON et en formulaire', async (t) => {
  const context = createTestContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const bob = await addParticipantViaAdmin(context, 'Bob');

  const response = await request(context.app)
    .post(`/p/${alice.token}/color`)
    .type('form')
    .send({ color: '#12ab34' })
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.changed, true);
  assert.equal(response.body.state.participants.find((p) => p.id === alice.id).color, '#12AB34');
  assert.equal(response.body.state.participants.find((p) => p.id === bob.id).color, PALETTE[1]);
  assert.equal(JSON.stringify(response.body).includes(alice.token), false);
  assert.equal(JSON.stringify(response.body).includes(bob.token), false);

  const duplicate = await request(context.app)
    .post(`/p/${alice.token}/color`)
    .type('form')
    .send({ color: '#12AB34' })
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(duplicate.body.changed, false);
  assert.equal(duplicate.body.version, response.body.version);

  await request(context.app)
    .post(`/p/${alice.token}/color`)
    .type('form')
    .send({ color: 'rouge' })
    .set('Accept', 'application/json')
    .expect(400);
  await request(context.app)
    .post(`/p/${alice.token}/color`)
    .type('form')
    .set('Accept', 'application/json')
    .expect(400);
  await request(context.app)
    .post('/p/token-invalide/color')
    .type('form')
    .send({ color: '#12AB34' })
    .expect(404);

  const formResponse = await request(context.app)
    .post(`/p/${alice.token}/color`)
    .type('form')
    .send({ color: '#abcdef' })
    .expect(303);
  assert.equal(formResponse.headers.location, `/p/${alice.token}`);

  const page = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.match(page.text, /--avatar-color: #ABCDEF/);
  assert.match(page.text, /name="color" value="#ABCDEF"/);
  assert.match(page.text, new RegExp(`action="/p/${alice.token}/color"`));
  assert.match(page.text, /--own-color: #ABCDEF/);
  assert.equal(page.text.includes(bob.token), false);

  const bobPage = await request(context.app).get(`/p/${bob.token}`).expect(200);
  assert.match(bobPage.text, new RegExp(`--mark-color: #ABCDEF`));
  assert.equal(context.errors.length, 0);
});

test('le formulaire HTML sans JavaScript redirige et affiche le nouvel état', async (t) => {
  const context = createTestContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const cellId = context.service.getPublicState().cells[0].id;

  const response = await markRequest(context.app, alice, cellId, false).expect(303);
  assert.equal(response.headers.location, `/p/${alice.token}`);

  const page = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.match(page.text, /bingo-cell is-own/);
  assert.match(page.text, /aria-pressed="true"/);
  assert.match(page.text, /name="marked" value="false"/);
  assert.match(page.text, /Coché par Alice/);
});

test('les routes de reset et de suppression appliquent les cascades attendues', async (t) => {
  const context = createTestContext(t);
  const adminSession = await adminClient(context);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const cellId = context.service.getPublicState().cells[0].id;
  await markRequest(context.app, alice, cellId).expect(200);

  await adminSession.post(`${context.adminPath}/reset-marks`).expect(303);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM marks').get().count, 0);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM participants').get().count, 1);

  await markRequest(context.app, alice, cellId).expect(200);
  await adminSession.post(`${context.adminPath}/participants/${alice.id}/delete`).expect(303);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM participants').get().count, 0);
  assert.equal(context.db.prepare('SELECT COUNT(*) AS count FROM marks').get().count, 0);
  await request(context.app).get(`/p/${alice.token}`).expect(404);

  await adminSession
    .post(`${context.adminPath}/grid`)
    .type('form')
    .send({ title: 'Temporaire', labels: makeLabels('Temporaire') })
    .expect(303);
  await adminSession.post(`${context.adminPath}/reset-game`).expect(303);
  assert.equal(context.service.getGame().title, DEFAULT_TITLE);
  assert.equal(context.service.getPublicState().cells[0].label, 'Faire connaissance');
});

test('les contenus sont échappés et les requêtes intersite sont refusées', async (t) => {
  const context = createTestContext(t);
  const adminSession = await adminClient(context);
  const labels = makeLabels('Sûr');
  labels[0] = '<img src=x onerror=alert(1)>';
  await adminSession
    .post(`${context.adminPath}/grid`)
    .type('form')
    .send({ title: 'Sécurité', labels })
    .expect(303);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const cellId = context.service.getPublicState().cells[0].id;

  const page = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.equal(page.text.includes('<img src=x onerror=alert(1)>'), false);
  assert.equal(page.text.includes('&lt;img src=x onerror=alert(1)&gt;'), true);

  await markRequest(context.app, alice, cellId)
    .set('Origin', 'https://evil.test')
    .expect(403);
  await markRequest(context.app, alice, cellId)
    .set('Origin', 'http://bingo.test')
    .expect(403);
  await markRequest(context.app, alice, cellId)
    .set('Sec-Fetch-Site', 'cross-site')
    .expect(403);
  await markRequest(context.app, alice, cellId)
    .set('Origin', 'null')
    .expect(403);
  assert.equal(context.service.getPublicState().cells[0].marks.length, 0);

  await markRequest(context.app, alice, cellId, false)
    .set('Host', 'bingo.test')
    .set('Origin', 'https://bingo.test')
    .expect(303);
  assert.equal(context.service.getPublicState().cells[0].marks.length, 1);
});

test('les erreurs JSON sont structurées et ne révèlent pas les erreurs internes', async (t) => {
  const context = createTestContext(t);
  const invalid = await request(context.app)
    .get('/p/invalide/state')
    .set('Accept', 'application/json')
    .expect(404);
  assert.equal(invalid.body.ok, false);
  assert.equal(invalid.body.error.code, 'invalid_participant');

  const missing = await request(context.app)
    .get('/route-inexistante')
    .set('Accept', 'application/json')
    .expect(404);
  assert.equal(missing.body.error.code, 'not_found');
  assert.equal(context.errors.length, 0);
});
