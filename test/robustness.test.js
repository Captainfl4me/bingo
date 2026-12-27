'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createTestContext, adminClient, addParticipantViaAdmin } = require('./helpers');

test('les notices inconnues ou héritées sont ignorées', async (t) => {
  const context = createTestContext(t);
  const admin = await adminClient(context);
  for (const notice of ['constructor', '__proto__', 'inconnue']) {
    const response = await admin
      .get(`${context.adminPath}?notice=${notice}`)
      .expect(200);
    assert.equal(response.text.includes('class="notice"'), false);
  }
});

test('les erreurs 500 ne divulguent ni message ni code interne', async (t) => {
  const context = createTestContext(t);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  context.service.getPublicState = () => {
    const error = new Error('Détail SQL confidentiel');
    error.code = 'SQLITE_SECRET';
    throw error;
  };

  const response = await request(context.app)
    .get(`/p/${alice.token}/state`)
    .set('Accept', 'application/json')
    .expect(500);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.error.code, 'internal_error');
  assert.equal(response.body.error.message, 'Une erreur interne est survenue. Réessayez plus tard.');
  assert.equal(JSON.stringify(response.body).includes('SQLITE_SECRET'), false);
  assert.equal(JSON.stringify(response.body).includes('Détail SQL'), false);
  assert.equal(context.errors.length, 1);
});
