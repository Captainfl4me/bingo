'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { openDatabase } = require('../src/db');
const { GameService } = require('../src/game-service');

// Schéma de main après l’historique et Web Push, avant les tailles de grille variables.
const MAIN_SCHEMA = `
  CREATE TABLE game_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
    version INTEGER NOT NULL DEFAULT 1,
    next_participant_number INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    current_snapshot_id INTEGER,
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
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
    color TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE marks (
    participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    cell_id INTEGER NOT NULL REFERENCES cells(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (participant_id, cell_id)
  );
  CREATE TABLE snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
    version INTEGER NOT NULL,
    state_json TEXT NOT NULL CHECK (json_valid(state_json)),
    created_at TEXT NOT NULL
  );
  CREATE TABLE snapshot_access (
    snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    participant_id INTEGER NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    PRIMARY KEY (snapshot_id, participant_id)
  );
  CREATE TABLE push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX idx_marks_cell_id ON marks(cell_id);
  CREATE INDEX idx_participants_token ON participants(token);
  CREATE INDEX idx_snapshots_created_at ON snapshots(created_at);
  CREATE UNIQUE INDEX idx_push_subscriptions_endpoint_unique ON push_subscriptions(endpoint);
`;

function count(db, table) {
  return db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

function markCount(state) {
  return state.cells.reduce((total, cell) => total + cell.marks.length, 0);
}

test('la migration préserve une base main réaliste avec FK, archive et abonnement push', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-main-grid-'));
  let db = new Database(path.join(dataDir, 'bingo.db'));
  t.after(() => {
    if (db.open) db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  db.pragma('foreign_keys = ON');
  db.exec(MAIN_SCHEMA);
  db.prepare(`
    INSERT INTO game_state (id, title, version, next_participant_number)
    VALUES (1, 'Partie main', 7, 3)
  `).run();
  db.exec(`
    INSERT INTO participants (id, participant_number, name, color, token)
    VALUES
      (1, 1, 'Alice', '#1D4ED8', 'alice-token'),
      (2, 2, 'Bob', '#B91C1C', 'bob-token');
    INSERT INTO push_subscriptions (participant_id, endpoint, p256dh, auth)
    VALUES (1, 'https://push.test/alice', 'key', 'auth');
  `);
  const insertCell = db.prepare('INSERT INTO cells (position, label) VALUES (?, ?)');
  for (let position = 1; position <= 25; position += 1) {
    insertCell.run(position, `Case ${position}`);
  }
  db.exec('INSERT INTO marks (participant_id, cell_id) VALUES (1, 1), (2, 25);');

  const archivedParticipant = {
    id: 99,
    participantNumber: 1,
    name: 'Ancien participant',
    color: '#1D4ED8',
    textColor: '#FFFFFF',
    initial: 'A',
  };
  const archivedState = {
    title: 'Archive main',
    version: 3,
    participants: [archivedParticipant],
    cells: Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      position: index + 1,
      label: `Archivée ${index + 1}`,
      marks: index === 0 ? [archivedParticipant] : [],
    })),
  };
  db.prepare(`
    INSERT INTO snapshots (id, title, version, state_json, created_at)
    VALUES (1, 'Archive main', 3, ?, '2025-01-01T00:00:00.000Z')
  `).run(JSON.stringify(archivedState));
  db.prepare(`
    INSERT INTO snapshot_access (snapshot_id, participant_id, token_hash)
    VALUES (1, 99, ?)
  `).run('a'.repeat(64));
  db.close();

  db = openDatabase(dataDir);
  let service = new GameService(db);
  assert.equal(service.getGame().title, 'Partie main');
  assert.equal(service.getGame().version, 7);
  assert.equal(service.getGame().gridSize, 5);
  assert.equal(service.getPublicState().cells.length, 25);
  assert.equal(markCount(service.getPublicState()), 2);
  assert.equal(count(db, 'push_subscriptions'), 1);
  assert.equal(count(db, 'snapshots'), 1);
  assert.equal(count(db, 'snapshot_access'), 1);
  assert.equal(service.getSnapshot(1).gridSize, 5);
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'cells'").get().seq, 25);
  assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'cells'").get().sql, /BETWEEN 1 AND 49/);
  assert.equal(db.pragma('index_list(push_subscriptions)').some((index) => (
    index.name === 'idx_push_subscriptions_endpoint_unique' && index.unique === 1
  )), true);
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  const grown = service.setGridSize(6);
  assert.equal(grown.cells.length, 36);
  assert.equal(markCount(grown), 2);
  assert.deepEqual(grown.cells.slice(25).map((cell) => cell.id), [26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36]);
  assert.equal(service.getGame().version, 8);
  assert.equal(count(db, 'push_subscriptions'), 1);
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  const shrunk = service.setGridSize(3);
  assert.equal(shrunk.cells.length, 9);
  assert.equal(markCount(shrunk), 1);
  assert.equal(count(db, 'marks'), 1);
  assert.equal(count(db, 'push_subscriptions'), 1);
  assert.equal(service.getGame().version, 9);
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  const regrown = service.setGridSize(6);
  assert.equal(regrown.cells.length, 36);
  assert.equal(new Set(regrown.cells.map((cell) => cell.id)).size, 36);
  assert.equal(new Set(regrown.cells.map((cell) => cell.position)).size, 36);
  assert.equal(regrown.cells.find((cell) => cell.position === 10).id >= 37, true);
  assert.equal(markCount(regrown), 1);
  assert.equal(count(db, 'push_subscriptions'), 1);
  assert.equal(count(db, 'snapshots'), 1);
  assert.equal(count(db, 'snapshot_access'), 1);
  assert.equal(service.getGame().version, 10);
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  db.close();
  db = openDatabase(dataDir);
  service = new GameService(db);
  assert.equal(service.getGame().version, 10);
  assert.equal(service.getGame().gridSize, 6);
  assert.equal(service.getPublicState().cells.length, 36);
  assert.equal(markCount(service.getPublicState()), 1);
  assert.equal(count(db, 'push_subscriptions'), 1);
  assert.equal(count(db, 'snapshots'), 1);
  assert.equal(count(db, 'snapshot_access'), 1);
  assert.equal(service.getSnapshot(1).title, 'Archive main');
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'cells'").get().seq, 63);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
