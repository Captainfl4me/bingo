'use strict';

const { randomBytes } = require('node:crypto');
const { colorForIndex, contrastText, initialFor } = require('./colors');
const { DEFAULT_TITLE, DEFAULT_CELL_LABELS } = require('./defaults');
const { AppError } = require('./errors');

function normalizeText(value, field, { allowEmpty = false, maxLength }) {
  if (typeof value !== 'string') {
    throw new AppError(400, `${field} est invalide.`, 'validation_error');
  }

  const normalized = value.trim().replace(/\s+/g, ' ');
  if ((!allowEmpty && normalized.length === 0) || normalized.length > maxLength) {
    const expectation = allowEmpty ? `au maximum ${maxLength}` : `entre 1 et ${maxLength}`;
    throw new AppError(400, `${field} doit contenir ${expectation} caractères.`, 'validation_error');
  }
  return normalized;
}

function assertId(value, field) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new AppError(400, `${field} est invalide.`, 'validation_error');
  }
}

function presentParticipant(row) {
  return {
    id: row.id,
    participantNumber: row.participant_number,
    name: row.name,
    color: row.color,
    textColor: contrastText(row.color),
    initial: initialFor(row.name),
  };
}

class GameService {
  constructor(db) {
    this.db = db;
  }

  getGame() {
    return this.db.prepare(`
      SELECT title, version, next_participant_number AS nextParticipantNumber, updated_at AS updatedAt
      FROM game_state
      WHERE id = 1
    `).get();
  }

  touch() {
    this.db.prepare(`
      UPDATE game_state
      SET version = version + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = 1
    `).run();
  }

  listParticipants({ includeTokens = false } = {}) {
    const rows = this.db.prepare(`
      SELECT id, participant_number, name, color, token
      FROM participants
      ORDER BY participant_number
    `).all();

    return rows.map((row) => ({
      ...presentParticipant(row),
      ...(includeTokens ? { token: row.token } : {}),
    }));
  }

  listCells() {
    const rows = this.db.prepare(`
      SELECT
        c.id AS cell_id,
        c.position,
        c.label,
        p.id AS participant_id,
        p.participant_number,
        p.name AS participant_name,
        p.color AS participant_color
      FROM cells AS c
      LEFT JOIN marks AS m ON m.cell_id = c.id
      LEFT JOIN participants AS p ON p.id = m.participant_id
      ORDER BY c.position, p.participant_number
    `).all();

    const cells = new Map();
    for (const row of rows) {
      if (!cells.has(row.cell_id)) {
        cells.set(row.cell_id, {
          id: row.cell_id,
          position: row.position,
          label: row.label,
          marks: [],
        });
      }

      if (row.participant_id !== null) {
        cells.get(row.cell_id).marks.push(presentParticipant({
          id: row.participant_id,
          participant_number: row.participant_number,
          name: row.participant_name,
          color: row.participant_color,
        }));
      }
    }
    return [...cells.values()];
  }

  getPublicState() {
    const game = this.getGame();
    return {
      title: game.title,
      version: game.version,
      cells: this.listCells(),
      participants: this.listParticipants(),
    };
  }

  getAdminState() {
    const game = this.getGame();
    return {
      title: game.title,
      version: game.version,
      updatedAt: game.updatedAt,
      cells: this.listCells(),
      participants: this.listParticipants({ includeTokens: true }),
    };
  }

  findParticipantByToken(token) {
    if (typeof token !== 'string' || token.length === 0 || token.length > 128) {
      return null;
    }
    const row = this.db.prepare(`
      SELECT id, participant_number, name, color, token
      FROM participants
      WHERE token = ?
    `).get(token);
    return row ? presentParticipant(row) : null;
  }

  updateGrid(title, labels) {
    const normalizedTitle = normalizeText(title, 'Le titre', { maxLength: 80 });
    if (!Array.isArray(labels) || labels.length !== 25) {
      throw new AppError(400, 'La grille doit contenir exactement 25 libellés.', 'validation_error');
    }
    const normalizedLabels = labels.map((label, index) => (
      normalizeText(label, `La case ${index + 1}`, { maxLength: 120 })
    ));

    const update = this.db.transaction(() => {
      this.db.prepare('UPDATE game_state SET title = ? WHERE id = 1').run(normalizedTitle);
      const upsert = this.db.prepare(`
        INSERT INTO cells (position, label)
        VALUES (?, ?)
        ON CONFLICT(position) DO UPDATE SET label = excluded.label
      `);
      normalizedLabels.forEach((label, index) => upsert.run(index + 1, label));
      this.touch();
    });

    update.immediate();
    return this.getPublicState();
  }

  addParticipant(name = '') {
    const normalizedName = normalizeText(name, 'Le nom', { allowEmpty: true, maxLength: 40 });

    const add = this.db.transaction(() => {
      const game = this.getGame();
      const participantNumber = game.nextParticipantNumber;
      const displayName = normalizedName || `Participant ${participantNumber}`;
      const token = randomBytes(32).toString('base64url');
      const color = colorForIndex(participantNumber - 1);

      const result = this.db.prepare(`
        INSERT INTO participants (participant_number, name, color, token)
        VALUES (?, ?, ?, ?)
      `).run(participantNumber, displayName, color, token);

      this.db.prepare(`
        UPDATE game_state
        SET next_participant_number = next_participant_number + 1
        WHERE id = 1
      `).run();
      this.touch();

      return this.db.prepare(`
        SELECT id, participant_number, name, color, token
        FROM participants
        WHERE id = ?
      `).get(result.lastInsertRowid);
    });

    const row = add.immediate();
    return { ...presentParticipant(row), token: row.token };
  }

  removeParticipant(participantId) {
    assertId(participantId, 'Le participant');
    const remove = this.db.transaction(() => {
      const result = this.db.prepare('DELETE FROM participants WHERE id = ?').run(participantId);
      if (result.changes === 0) {
        throw new AppError(404, 'Participant introuvable.', 'participant_not_found');
      }
      this.touch();
    });
    remove.immediate();
  }

  setMark(participantId, cellId, marked) {
    assertId(participantId, 'Le participant');
    assertId(cellId, 'La case');
    if (typeof marked !== 'boolean') {
      throw new AppError(400, 'L’état du cochage est invalide.', 'validation_error');
    }

    const set = this.db.transaction(() => {
      const participant = this.db.prepare('SELECT id FROM participants WHERE id = ?').get(participantId);
      if (!participant) {
        throw new AppError(404, 'Participant introuvable.', 'participant_not_found');
      }
      const cell = this.db.prepare('SELECT id FROM cells WHERE id = ?').get(cellId);
      if (!cell) {
        throw new AppError(404, 'Case introuvable.', 'cell_not_found');
      }

      const existing = this.db.prepare(`
        SELECT 1 FROM marks WHERE participant_id = ? AND cell_id = ?
      `).get(participantId, cellId);
      if (marked === Boolean(existing)) {
        return { marked, changed: false, version: this.getGame().version };
      }

      if (marked) {
        this.db.prepare('INSERT INTO marks (participant_id, cell_id) VALUES (?, ?)')
          .run(participantId, cellId);
      } else {
        this.db.prepare('DELETE FROM marks WHERE participant_id = ? AND cell_id = ?')
          .run(participantId, cellId);
      }
      this.touch();
      return { marked, changed: true, version: this.getGame().version };
    });

    return set.immediate();
  }

  resetMarks() {
    const reset = this.db.transaction(() => {
      this.db.prepare('DELETE FROM marks').run();
      this.touch();
    });
    reset.immediate();
    return this.getGame().version;
  }

  resetGame() {
    const reset = this.db.transaction(() => {
      this.db.prepare('DELETE FROM marks').run();
      this.db.prepare('DELETE FROM participants').run();
      this.db.prepare('DELETE FROM cells').run();
      this.db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('cells', 'participants')").run();

      const insert = this.db.prepare('INSERT INTO cells (position, label) VALUES (?, ?)');
      DEFAULT_CELL_LABELS.forEach((label, index) => insert.run(index + 1, label));
      this.db.prepare(`
        UPDATE game_state
        SET title = ?, next_participant_number = 1
        WHERE id = 1
      `).run(DEFAULT_TITLE);
      this.touch();
    });
    reset.immediate();
    return this.getPublicState();
  }
}

module.exports = { GameService, normalizeText };
