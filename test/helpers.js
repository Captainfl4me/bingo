'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { loadConfig } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createApp } = require('../src/app');

const ADMIN_TOKEN = 'test-admin-token-that-is-long-enough-123';

function makeLabels(prefix = 'Case') {
  return Array.from({ length: 25 }, (_, index) => `${prefix} ${index + 1}`);
}

function createTestContext(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-test-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    BASE_URL: 'https://bingo.test',
    ADMIN_TOKEN,
    DATA_DIR: dataDir,
    TRUST_PROXY: 'false',
  });
  const db = openDatabase(dataDir);
  const errors = [];
  const app = createApp({
    config,
    db,
    logger: { error: (error) => errors.push(error) },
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
    adminPath: `/admin/${ADMIN_TOKEN}`,
  };
}

async function addParticipantViaAdmin(context, name) {
  await request(context.app)
    .post(`${context.adminPath}/participants`)
    .type('form')
    .send({ name })
    .expect(303);

  return context.db.prepare('SELECT * FROM participants WHERE name = ? ORDER BY id DESC LIMIT 1').get(name);
}

module.exports = { ADMIN_TOKEN, makeLabels, createTestContext, addParticipantViaAdmin };
