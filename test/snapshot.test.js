'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const request = require('supertest');
const { createTestContext, makeLabels, adminClient, addParticipantViaAdmin } = require('./helpers');
const { openDatabase } = require('../src/db');
const { GameService } = require('../src/game-service');
const { DEFAULT_TITLE } = require('../src/defaults');

function markRequest(app, participant, cellId, marked = true) {
  return request(app)
    .post(`/p/${participant.token}/cells/${cellId}/mark`)
    .type('form')
    .send({ marked: String(marked) })
    .set('Accept', 'application/json');
}

function simplifyCells(state) {
  return state.cells.map((cell) => ({
    position: cell.position,
    label: cell.label,
    marks: cell.marks.map((mark) => mark.id),
  }));
}

test('la clôture conserve un état final complet sans jeton et bloque les modifications', (t) => {
  const { service, db } = createTestContext(t);
  service.updateGrid('Bingo du samedi', makeLabels('Case'));
  const alice = service.addParticipant('Alice');
  const bob = service.addParticipant('Bob');
  const cells = service.getPublicState().cells;
  service.setMark(alice.id, cells[0].id, true);
  service.setMark(bob.id, cells[0].id, true);
  service.setMark(alice.id, cells[1].id, true);
  const before = service.getPublicState();
  const version = service.getGame().version;

  const snapshot = service.finalizeGame();

  assert.equal(snapshot.id, 1);
  assert.equal(snapshot.title, 'Bingo du samedi');
  assert.equal(snapshot.version, version + 1);
  assert.equal(snapshot.participantCount, 2);
  assert.equal(snapshot.markedCellCount, 2);
  assert.equal(snapshot.totalMarkCount, 3);
  assert.equal(snapshot.participants.find((player) => player.name === 'Alice').markCount, 2);
  assert.equal(snapshot.participants.find((player) => player.name === 'Bob').markCount, 1);
  assert.equal(snapshot.state.status, 'archived');
  assert.equal(snapshot.state.snapshotId, snapshot.id);
  assert.deepEqual(simplifyCells(snapshot.state), simplifyCells(before));
  assert.equal(JSON.stringify(snapshot).includes(alice.token), false);
  assert.equal(JSON.stringify(snapshot).includes(bob.token), false);

  const stored = db.prepare('SELECT state_json FROM snapshots WHERE id = ?').get(snapshot.id);
  assert.equal(stored.state_json.includes(alice.token), false);
  assert.equal(stored.state_json.includes(bob.token), false);
  const accessRows = db.prepare('SELECT token_hash FROM snapshot_access').all();
  assert.equal(accessRows.length, 2);
  assert.equal(accessRows.every((row) => /^[a-f0-9]{64}$/.test(row.token_hash)), true);

  const game = service.getGame();
  assert.equal(game.status, 'archived');
  assert.equal(game.currentSnapshotId, snapshot.id);
  assert.deepEqual(simplifyCells(service.getPublicState()), simplifyCells(before));
  assert.throws(() => service.setMark(alice.id, cells[0].id, false), { status: 409, code: 'game_archived' });
  assert.throws(() => service.setParticipantColor(alice.id, '#FF0000'), { status: 409, code: 'game_archived' });
  assert.throws(() => service.addParticipant('Eve'), { status: 409, code: 'game_archived' });
  assert.throws(() => service.updateGrid('Autre', makeLabels('Autre')), { status: 409, code: 'game_archived' });
  assert.throws(() => service.setGridSize(4), { status: 409, code: 'game_archived' });
  assert.throws(() => service.resetMarks(), { status: 409, code: 'game_archived' });
  assert.throws(() => service.finalizeGame(), { status: 409, code: 'game_archived' });
  assert.throws(() => service.getSnapshot(9999), { status: 404, code: 'snapshot_not_found' });

  const aliceContext = service.resolveParticipant(alice.token);
  assert.equal(aliceContext.readOnly, true);
  assert.equal(aliceContext.snapshotId, snapshot.id);
  assert.equal(aliceContext.participant.name, 'Alice');
  assert.equal(aliceContext.state.title, 'Bingo du samedi');
});

test('une archive conserve la taille de grille et la restitution sans grid_size utilise les cases', async (t) => {
  const context = createTestContext(t);
  const { service, db, app } = context;
  service.setGridSize(4);
  service.updateGrid('Bingo 4×4', makeLabels('Case', 16));
  const alice = service.addParticipant('Alice');
  service.setMark(alice.id, service.getPublicState().cells[0].id, true);

  const snapshot = service.finalizeGame();
  assert.equal(snapshot.gridSize, 4);
  assert.equal(snapshot.state.gridSize, 4);
  assert.equal(snapshot.state.cells.length, 16);

  const adminSession = await adminClient(context);
  const detail = await adminSession.get(`${context.adminPath}/snapshots/${snapshot.id}`).expect(200);
  assert.match(detail.text, /--grid-size: 4/);
  assert.match(detail.text, /4 × 4 · 16 cases/);

  const participantPage = await request(app).get(`/p/${alice.token}`).expect(200);
  assert.match(participantPage.text, /--grid-size: 4/);
  assert.match(participantPage.text, /data-grid-size="4"/);

  const stored = JSON.parse(db.prepare('SELECT state_json FROM snapshots WHERE id = ?').get(snapshot.id).state_json);
  delete stored.gridSize;
  db.prepare('UPDATE snapshots SET state_json = ? WHERE id = ?')
    .run(JSON.stringify(stored), snapshot.id);

  const legacy = service.getSnapshot(snapshot.id);
  assert.equal(legacy.gridSize, 4);
  assert.equal(legacy.state.gridSize, 4);
  assert.equal(service.resolveParticipant(alice.token).state.gridSize, 4);
});

test('une archive avec une grille incohérente, non carrée ou hors limites est refusée explicitement', (t) => {
  const context = createTestContext(t);
  const { service, db } = context;
  service.setGridSize(4);
  const snapshot = service.finalizeGame();
  const valid = JSON.parse(db.prepare('SELECT state_json FROM snapshots WHERE id = ?').get(snapshot.id).state_json);
  const cells = (count) => Array.from({ length: count }, (_, index) => ({
    ...valid.cells[index % valid.cells.length],
    position: index + 1,
  }));
  const invalidStates = [
    ['taille stockée non entière', { ...valid, gridSize: 4.5 }],
    ['taille stockée trop petite', { ...valid, gridSize: 2, cells: cells(4) }],
    ['taille stockée trop grande', { ...valid, gridSize: 8, cells: cells(64) }],
    ['taille stockée différente du nombre de cases', { ...valid, gridSize: 5 }],
    ['racine carrée non entière', { ...valid, gridSize: undefined, cells: cells(15) }],
    ['racine carrée hors limites', { ...valid, gridSize: undefined, cells: cells(4) }],
    ['cases absentes', { ...valid, cells: null }],
  ];

  for (const [name, state] of invalidStates) {
    const stored = { ...state };
    if (stored.gridSize === undefined) delete stored.gridSize;
    db.prepare('UPDATE snapshots SET state_json = ? WHERE id = ?')
      .run(JSON.stringify(stored), snapshot.id);
    assert.throws(
      () => service.getSnapshot(snapshot.id),
      { status: 500, code: 'snapshot_invalid' },
      name,
    );
  }
});

test('le HTTP refuse un changement de taille sur une partie archivée', async (t) => {
  const context = createTestContext(t);
  const adminSession = await adminClient(context);
  await adminSession.post(`${context.adminPath}/finalize`).expect(303);
  const version = context.service.getGame().version;

  const response = await adminSession
    .post(`${context.adminPath}/grid-size`)
    .type('form')
    .set('Accept', 'application/json')
    .send({ size: '4' })
    .expect(409);
  assert.equal(response.body.error.code, 'game_archived');
  assert.equal(context.service.getGame().version, version);
  assert.equal(context.service.getGame().gridSize, 5);
  assert.equal(context.errors.length, 0);
});

test('un nouveau bingo préserve les archives et les anciens liens en lecture seule', (t) => {
  const { service } = createTestContext(t);
  service.updateGrid('Ancienne partie', makeLabels('Ancien'));
  const alice = service.addParticipant('Alice');
  const cellId = service.getPublicState().cells[0].id;
  service.setMark(alice.id, cellId, true);
  const snapshot = service.finalizeGame();

  service.resetGame();

  assert.equal(service.getGame().status, 'active');
  assert.equal(service.getGame().currentSnapshotId, null);
  assert.equal(service.getGame().title, DEFAULT_TITLE);
  assert.equal(service.getPublicState().participants.length, 0);
  assert.equal(service.listSnapshots().length, 1);

  const oldContext = service.resolveParticipant(alice.token);
  assert.equal(oldContext.readOnly, true);
  assert.equal(oldContext.snapshotId, snapshot.id);
  assert.equal(oldContext.state.title, 'Ancienne partie');
  assert.equal(oldContext.state.cells[0].marks.length, 1);

  const newcomer = service.addParticipant('Nouveau');
  const newContext = service.resolveParticipant(newcomer.token);
  assert.equal(newContext.readOnly, false);
  assert.equal(newContext.state.title, DEFAULT_TITLE);
  service.setMark(newcomer.id, newContext.state.cells[0].id, true);
  assert.equal(service.getSnapshot(snapshot.id).state.cells[0].marks.length, 1);
  assert.equal(service.resolveParticipant(alice.token).readOnly, true);

  const deletedCurrent = service.deleteSnapshot(snapshot.id);
  assert.equal(deletedCurrent, false);
  assert.equal(service.getGame().status, 'active');
  assert.equal(service.getPublicState().participants.length, 1);
  assert.equal(service.listSnapshots().length, 0);
  assert.equal(service.resolveParticipant(alice.token), null);
  assert.equal(service.resolveParticipant(newcomer.token).readOnly, false);
  assert.throws(() => service.getSnapshot(snapshot.id), { status: 404 });
});

test('un ancien lien reste utilisable quand une autre archive est courante', async (t) => {
  const context = createTestContext(t);
  const firstAlice = context.service.addParticipant('Première Alice');
  context.service.updateGrid('Première archive', makeLabels('Première'));
  const firstSnapshot = context.service.finalizeGame();

  context.service.resetGame();
  context.service.addParticipant('Seconde Alice');
  context.service.updateGrid('Seconde archive', makeLabels('Seconde'));
  const secondSnapshot = context.service.finalizeGame();
  assert.equal(context.service.getGame().status, 'archived');
  assert.equal(context.service.getGame().currentSnapshotId, secondSnapshot.id);

  const oldContext = context.service.resolveParticipant(firstAlice.token);
  assert.equal(oldContext.readOnly, true);
  assert.equal(oldContext.snapshotId, firstSnapshot.id);
  assert.equal(oldContext.state.title, 'Première archive');
  const state = await request(context.app)
    .get(`/p/${firstAlice.token}/state`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(state.body.snapshotId, firstSnapshot.id);
  assert.equal(state.body.title, 'Première archive');

  const config = await request(context.app)
    .get(`/p/${firstAlice.token}/push-config`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(config.body.readOnly, true);
  const status = await request(context.app)
    .post(`/p/${firstAlice.token}/push-subscription/status`)
    .set('Accept', 'application/json')
    .send({ endpoint: 'https://push.test/ancient' })
    .expect(200);
  assert.deepEqual(status.body, { ok: true, status: 'none' });
  await request(context.app)
    .delete(`/p/${firstAlice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({ endpoint: 'https://push.test/ancient' })
    .expect(404)
    .expect((response) => assert.equal(response.body.error.code, 'push_subscription_not_found'));
  await request(context.app)
    .put(`/p/${firstAlice.token}/push-subscription`)
    .set('Accept', 'application/json')
    .send({})
    .expect(403)
    .expect((response) => assert.equal(response.body.error.code, 'game_archived'));
});

test('supprimer l’archive courante démarre un nouveau bingo et révoque ses liens', (t) => {
  const { service, db } = createTestContext(t);
  const alice = service.addParticipant('Alice');
  const cellId = service.getPublicState().cells[0].id;
  service.setMark(alice.id, cellId, true);
  const snapshot = service.finalizeGame();

  const deletedCurrent = service.deleteSnapshot(snapshot.id);

  assert.equal(deletedCurrent, true);
  assert.equal(service.getGame().status, 'active');
  assert.equal(service.getGame().currentSnapshotId, null);
  assert.equal(service.getGame().title, DEFAULT_TITLE);
  assert.equal(service.getPublicState().participants.length, 0);
  assert.equal(service.getPublicState().cells.length, 25);
  assert.equal(service.listSnapshots().length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM snapshot_access').get().count, 0);
  assert.equal(service.resolveParticipant(alice.token), null);
  assert.throws(() => service.deleteSnapshot(snapshot.id), { status: 404 });
});

test('les routes admin et participant exposent l’historique sans permettre de modifier une archive', async (t) => {
  const context = createTestContext(t);
  const adminSession = await adminClient(context);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  const cellId = context.service.getPublicState().cells[0].id;
  await markRequest(context.app, alice, cellId).expect(200);

  const finalized = await adminSession
    .post(`${context.adminPath}/finalize`)
    .expect(303);
  assert.equal(finalized.headers.location, `${context.adminPath}/snapshots/1?notice=game-finalized`);

  const detail = await adminSession.get(finalized.headers.location).expect(200);
  assert.match(detail.text, /Bingo partagé/);
  assert.match(detail.text, /Archive #1/);
  assert.match(detail.text, /Lecture seule/);
  assert.match(detail.text, /Alice/);
  assert.match(detail.text, /Supprimer l’archive/);
  assert.equal(detail.text.includes(alice.token), false);

  const history = await adminSession.get(`${context.adminPath}/snapshots`).expect(200);
  assert.match(history.text, /Les anciens bingos/);
  assert.match(history.text, /Bingo partagé/);
  assert.match(history.text, /Revoir/);

  const participantPage = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.match(participantPage.text, /Archive en lecture seule/);
  assert.match(participantPage.text, /Partie terminée/);
  assert.match(participantPage.text, /disabled aria-disabled="true"/);
  assert.equal(participantPage.text.includes('name="marked"'), false);
  assert.equal(participantPage.text.includes('name="color"'), false);

  const state = await request(context.app)
    .get(`/p/${alice.token}/state`)
    .set('Accept', 'application/json')
    .expect(200);
  assert.equal(state.body.status, 'archived');
  assert.equal(state.body.snapshotId, 1);
  assert.equal(state.body.cells[0].marks.length, 1);
  assert.equal(JSON.stringify(state.body).includes(alice.token), false);

  const forbidden = await markRequest(context.app, alice, cellId, false).expect(403);
  assert.equal(forbidden.body.error.code, 'game_archived');
  const forbiddenColor = await request(context.app)
    .post(`/p/${alice.token}/color`)
    .type('form')
    .send({ color: '#FF0000' })
    .set('Accept', 'application/json')
    .expect(403);
  assert.equal(forbiddenColor.body.error.code, 'game_archived');
  await adminSession
    .post(`${context.adminPath}/participants`)
    .type('form')
    .send({ name: 'Eve' })
    .expect(409);

  await adminSession.post(`${context.adminPath}/reset-game`).expect(303);
  const oldPage = await request(context.app).get(`/p/${alice.token}`).expect(200);
  assert.match(oldPage.text, /Archive en lecture seule/);

  const deleted = await adminSession
    .post(`${context.adminPath}/snapshots/1/delete`)
    .expect(303);
  assert.equal(deleted.headers.location, `${context.adminPath}/snapshots?notice=snapshot-deleted`);
  await request(context.app).get(`/p/${alice.token}`).expect(404);
  await adminSession.get(`${context.adminPath}/snapshots/1`).expect(404);
});

test('la suppression HTTP de l’archive courante redirige vers le nouveau bingo', async (t) => {
  const context = createTestContext(t);
  const adminSession = await adminClient(context);
  const alice = await addParticipantViaAdmin(context, 'Alice');
  await adminSession.post(`${context.adminPath}/finalize`).expect(303);

  const deleted = await adminSession
    .post(`${context.adminPath}/snapshots/1/delete`)
    .expect(303);

  assert.equal(deleted.headers.location, `${context.adminPath}?notice=current-snapshot-deleted`);
  assert.equal(context.service.getGame().status, 'active');
  assert.equal(context.service.listSnapshots().length, 0);
  await request(context.app).get(`/p/${alice.token}`).expect(404);
  const admin = await adminSession.get(deleted.headers.location).expect(200);
  assert.match(admin.text, /L’archive a été supprimée et un nouveau bingo a été démarré/);
});

test('la migration ajoute l’historique, Web Push et les tailles de grille sans perdre une base existante', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-legacy-'));
  const filename = path.join(dataDir, 'bingo.db');
  const legacy = new Database(filename);
  legacy.exec(`
    CREATE TABLE game_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      title TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      next_participant_number INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE cells (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      position INTEGER NOT NULL UNIQUE CHECK (position BETWEEN 1 AND 25),
      label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120)
    );
    CREATE TABLE participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_number INTEGER NOT NULL UNIQUE,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE marks (
      participant_id INTEGER NOT NULL,
      cell_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (participant_id, cell_id)
    );
    INSERT INTO game_state (id, title, version, next_participant_number)
    VALUES (1, 'Partie existante', 7, 2);
    INSERT INTO participants (id, participant_number, name, color, token)
    VALUES (1, 1, 'Alice existante', '#1D4ED8', 'legacy-token');
  `);
  const insertCell = legacy.prepare('INSERT INTO cells (position, label) VALUES (?, ?)');
  for (let position = 1; position <= 25; position += 1) {
    insertCell.run(position, `Case ${position}`);
  }
  legacy.prepare('INSERT INTO marks (participant_id, cell_id) VALUES (1, 1)').run();
  legacy.close();

  let db = openDatabase(dataDir);
  t.after(() => {
    if (db.open) db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  let service = new GameService(db);
  assert.equal(service.getGame().title, 'Partie existante');
  assert.equal(service.getGame().version, 7);
  assert.equal(service.getGame().status, 'active');
  assert.equal(service.getGame().gridSize, 5);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'push_subscriptions'").get().name, 'push_subscriptions');
  assert.equal(service.getPublicState().cells.length, 25);
  assert.equal(service.getPublicState().participants.length, 1);
  assert.equal(service.getPublicState().cells[0].marks.length, 1);

  const grown = service.setGridSize(6);
  assert.equal(grown.gridSize, 6);
  assert.equal(grown.cells.length, 36);
  assert.equal(grown.cells[0].marks.length, 1);
  assert.equal(service.getGame().version, 8);

  const snapshot = service.finalizeGame();
  assert.equal(snapshot.version, 9);
  assert.equal(snapshot.gridSize, 6);
  assert.equal(snapshot.state.cells.length, 36);
  assert.equal(snapshot.state.cells[0].marks.length, 1);
  assert.equal(service.resolveParticipant('legacy-token').readOnly, true);

  db.close();
  db = openDatabase(dataDir);
  service = new GameService(db);
  assert.equal(service.getGame().status, 'archived');
  assert.equal(service.getGame().gridSize, 6);
  assert.equal(service.getSnapshot(snapshot.id).title, 'Partie existante');
  assert.equal(service.resolveParticipant('legacy-token').readOnly, true);
});

test('la migration révoque les endpoints partagés et impose leur unicité globale', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-push-owner-legacy-'));
  const filename = path.join(dataDir, 'bingo.db');
  const legacy = new Database(filename);
  legacy.exec(`
    CREATE TABLE game_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      title TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      next_participant_number INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_number INTEGER NOT NULL UNIQUE,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (participant_id, endpoint)
    );
    INSERT INTO game_state (id, title, version, next_participant_number)
    VALUES (1, 'Partie existante', 7, 3);
    INSERT INTO participants (id, participant_number, name, color, token)
    VALUES
      (1, 1, 'Alice', '#1D4ED8', 'alice-token'),
      (2, 2, 'Bob', '#B91C1C', 'bob-token');
    INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
    VALUES
      (1, 'https://push.test/shared', 'alice-key', 'alice-auth'),
      (2, 'https://push.test/shared', 'bob-key', 'bob-auth'),
      (1, 'https://push.test/alice', 'alice-key', 'alice-auth');
  `);
  legacy.close();

  let db = openDatabase(dataDir);
  t.after(() => {
    if (db.open) db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const remaining = db.prepare('SELECT endpoint FROM push_subscriptions ORDER BY endpoint').all();
  assert.deepEqual(remaining.map((row) => row.endpoint), ['https://push.test/alice']);
  const uniqueIndex = db.pragma('index_list(push_subscriptions)').find((index) => (
    index.name === 'idx_push_subscriptions_endpoint_unique' && index.unique === 1
  ));
  assert.ok(uniqueIndex);
  assert.throws(() => {
    db.prepare(`
      INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
      VALUES (2, 'https://push.test/alice', 'bob-key', 'bob-auth')
    `).run();
  }, /UNIQUE constraint failed/);

  db.close();
  db = openDatabase(dataDir);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM push_subscriptions').get().count, 1);
});
