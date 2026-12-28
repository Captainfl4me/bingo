'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  DEFAULT_TITLE,
  DEFAULT_CELL_LABELS,
  DEFAULT_GRID_SIZE,
  MIN_GRID_SIZE,
  MAX_GRID_SIZE,
} = require('./defaults');

const MAX_CELL_POSITION = MAX_GRID_SIZE * MAX_GRID_SIZE;
const LEGACY_MAX_CELL_POSITION = 25;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS game_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
    version INTEGER NOT NULL DEFAULT 1,
    next_participant_number INTEGER NOT NULL DEFAULT 1,
    grid_size INTEGER NOT NULL DEFAULT ${DEFAULT_GRID_SIZE} CHECK (grid_size BETWEEN ${MIN_GRID_SIZE} AND ${MAX_GRID_SIZE}),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    current_snapshot_id INTEGER,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS cells (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    position INTEGER NOT NULL UNIQUE CHECK (position BETWEEN 1 AND ${MAX_CELL_POSITION}),
    label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120)
  );

  CREATE TABLE IF NOT EXISTS participants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    participant_number INTEGER NOT NULL UNIQUE,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
    color TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS marks (
    participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    cell_id INTEGER NOT NULL REFERENCES cells(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (participant_id, cell_id)
  );

  CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
    version INTEGER NOT NULL,
    state_json TEXT NOT NULL CHECK (json_valid(state_json)),
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS snapshot_access (
    snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    participant_id INTEGER NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    PRIMARY KEY (snapshot_id, participant_id)
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_marks_cell_id ON marks(cell_id);
  CREATE INDEX IF NOT EXISTS idx_participants_token ON participants(token);
  CREATE INDEX IF NOT EXISTS idx_snapshots_created_at ON snapshots(created_at);
`;

function migrateGameState(db) {
  const columns = db.pragma('table_info(game_state)').map((column) => column.name);
  if (!columns.includes('grid_size')) {
    db.exec(`
      ALTER TABLE game_state
      ADD COLUMN grid_size INTEGER NOT NULL DEFAULT ${DEFAULT_GRID_SIZE}
      CHECK (grid_size BETWEEN ${MIN_GRID_SIZE} AND ${MAX_GRID_SIZE})
    `);
  }
  if (!columns.includes('status')) {
    db.exec(`
      ALTER TABLE game_state
      ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'archived'))
    `);
  }
  if (!columns.includes('current_snapshot_id')) {
    db.exec('ALTER TABLE game_state ADD COLUMN current_snapshot_id INTEGER');
  }
}

function migrateCellsPositionCheck(db) {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cells'
  `).get();
  if (!row || !row.sql.includes(`BETWEEN 1 AND ${LEGACY_MAX_CELL_POSITION}`)) return;

  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE cells_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          position INTEGER NOT NULL UNIQUE CHECK (position BETWEEN 1 AND ${MAX_CELL_POSITION}),
          label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120)
        );
        INSERT INTO cells_migrated (id, position, label)
        SELECT id, position, label FROM cells;
        DROP TABLE cells;
        ALTER TABLE cells_migrated RENAME TO cells;
      `);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function migratePushSubscriptions(db) {
  const migrate = db.transaction(() => {
    // Un endpoint partagé par plusieurs identités a une propriété ambiguë :
    // on le révoque plutôt que de conserver un lien bearer sans consentement fiable.
    db.exec(`
      DELETE FROM push_subscriptions
      WHERE endpoint IN (
        SELECT endpoint
        FROM push_subscriptions
        GROUP BY endpoint
        HAVING COUNT(*) > 1
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subscriptions_endpoint_unique
      ON push_subscriptions(endpoint);
    `);
  });
  migrate.immediate();
}

function openDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'bingo.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  db.exec(SCHEMA);
  migrateGameState(db);
  migrateCellsPositionCheck(db);
  migratePushSubscriptions(db);

  db.prepare(`
    INSERT OR IGNORE INTO game_state (id, title)
    VALUES (1, ?)
  `).run(DEFAULT_TITLE);

  const seed = db.transaction(() => {
    const count = db.prepare('SELECT COUNT(*) AS count FROM cells').get().count;
    if (count === 0) {
      const insert = db.prepare('INSERT INTO cells (position, label) VALUES (?, ?)');
      DEFAULT_CELL_LABELS.forEach((label, index) => insert.run(index + 1, label));
    }
  });
  seed();

  return db;
}

module.exports = { openDatabase };
