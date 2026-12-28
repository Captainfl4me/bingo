'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { loadConfig } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createApp } = require('../src/app');

const ADMIN_PASSWORD = 'test-admin-password-that-is-long-enough-123';

function makeLabels(prefix = 'Case', count = 25) {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);
}

function createTestContext(t, envOverrides = {}, appOverrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-test-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    BASE_URL: 'https://bingo.test',
    ADMIN_PASSWORD,
    TRUST_PROXY: 'false',
    ...envOverrides,
    DATA_DIR: dataDir,
  });
  const db = openDatabase(dataDir);
  const errors = [];
  const app = createApp({
    config,
    db,
    logger: { error: (error) => errors.push(error) },
    ...appOverrides,
  });

  t.after(() => {
    if (db.open) db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  return {
    app,
    config,
    db,
    dataDir,
    errors,
    service: app.locals.gameService,
    adminPath: '/admin',
  };
}

async function adminClient(context) {
  if (!context.adminAgent) {
    context.adminAgent = request.agent(context.app);
    await context.adminAgent
      .post('/admin/login')
      .type('form')
      .send({ password: context.config.adminPassword })
      .expect(303);
  }
  return context.adminAgent;
}

async function addParticipantViaAdmin(context, name) {
  const admin = await adminClient(context);
  await admin
    .post(`${context.adminPath}/participants`)
    .type('form')
    .send({ name })
    .expect(303);

  return context.db.prepare('SELECT * FROM participants WHERE name = ? ORDER BY id DESC LIMIT 1').get(name);
}

module.exports = {
  ADMIN_PASSWORD,
  makeLabels,
  createTestContext,
  adminClient,
  addParticipantViaAdmin,
};
