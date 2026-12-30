'use strict';

const { randomBytes, createHash } = require('node:crypto');
const { colorForIndex, contrastText, initialFor, normalizeColor } = require('./colors');
const {
  DEFAULT_TITLE,
  DEFAULT_CELL_LABELS,
  DEFAULT_GRID_SIZE,
  MIN_GRID_SIZE,
  MAX_GRID_SIZE,
} = require('./defaults');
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

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function detectCompletedLines(cells, gridSize) {
  if (!Array.isArray(cells) || !Number.isInteger(gridSize) || gridSize < 1) return [];
  const byPosition = new Map();
  for (const cell of cells) {
    byPosition.set(cell.position, cell);
  }

  const isComplete = (positions) => positions.every((pos) => {
    const cell = byPosition.get(pos);
    return cell && Array.isArray(cell.marks) && cell.marks.length > 0;
  });

  const lines = [];
  for (let row = 0; row < gridSize; row += 1) {
    const positions = [];
    for (let col = 0; col < gridSize; col += 1) {
      positions.push(row * gridSize + col + 1);
    }
    if (isComplete(positions)) {
      lines.push({
        type: 'row',
        index: row,
        cellIds: positions.map((pos) => byPosition.get(pos).id),
      });
    }
  }

  for (let col = 0; col < gridSize; col += 1) {
    const positions = [];
    for (let row = 0; row < gridSize; row += 1) {
      positions.push(row * gridSize + col + 1);
    }
    if (isComplete(positions)) {
      lines.push({
        type: 'col',
        index: col,
        cellIds: positions.map((pos) => byPosition.get(pos).id),
      });
    }
  }

  const diag1 = [];
  const diag2 = [];
  for (let i = 0; i < gridSize; i += 1) {
    diag1.push(i * gridSize + i + 1);
    diag2.push(i * gridSize + (gridSize - 1 - i) + 1);
  }
  if (isComplete(diag1)) {
    lines.push({
      type: 'diag',
      index: 0,
      cellIds: diag1.map((pos) => byPosition.get(pos).id),
    });
  }
  if (isComplete(diag2)) {
    lines.push({
      type: 'diag',
      index: 1,
      cellIds: diag2.map((pos) => byPosition.get(pos).id),
    });
  }

  return lines;
}

function lineKey(line) {
  return `${line.type}:${line.index}`;
}

function presentSnapshot(row, { includeState = false } = {}) {
  const state = JSON.parse(row.state_json);
  const cellCount = Array.isArray(state.cells) ? state.cells.length : 0;
  const gridSize = state.gridSize ?? Math.sqrt(cellCount);
  if (
    !Array.isArray(state.cells)
    || !Number.isInteger(gridSize)
    || gridSize < MIN_GRID_SIZE
    || gridSize > MAX_GRID_SIZE
    || gridSize * gridSize !== cellCount
  ) {
    throw new AppError(500, 'L’archive contient une grille invalide.', 'snapshot_invalid');
  }
  const participants = state.participants.map((participant) => ({
    ...participant,
    markCount: state.cells.reduce(
      (total, cell) => total + cell.marks.filter((mark) => mark.id === participant.id).length,
      0,
    ),
  }));
  const snapshot = {
    id: row.id,
    title: row.title,
    version: row.version,
    gridSize,
    createdAt: row.created_at,
    participantCount: state.participants.length,
    markedCellCount: state.cells.filter((cell) => cell.marks.length > 0).length,
    totalMarkCount: participants.reduce((total, participant) => total + participant.markCount, 0),
    participants,
  };

  if (includeState) {
    snapshot.state = { ...state, gridSize, status: 'archived', snapshotId: row.id };
  }
  return snapshot;
}

class GameService {
  constructor(db, { onEvent = null } = {}) {
    this.db = db;
    this.onEvent = onEvent;
  }

  emit(event) {
    if (this.onEvent) this.onEvent(event);
  }

  getGame() {
    return this.db.prepare(`
      SELECT
        title,
        version,
        next_participant_number AS nextParticipantNumber,
        grid_size AS gridSize,
        status,
        current_snapshot_id AS currentSnapshotId,
        updated_at AS updatedAt
      FROM game_state
      WHERE id = 1
    `).get();
  }

  assertActive() {
    if (this.getGame().status !== 'active') {
      throw new AppError(409, 'Cette partie est archivée en lecture seule.', 'game_archived');
    }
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
    const cells = this.listCells();
    return {
      title: game.title,
      version: game.version,
      gridSize: game.gridSize,
      status: game.status,
      snapshotId: game.currentSnapshotId,
      cells,
      participants: this.listParticipants(),
      completedLines: detectCompletedLines(cells, game.gridSize),
    };
  }

  getAdminState() {
    const game = this.getGame();
    return {
      title: game.title,
      version: game.version,
      gridSize: game.gridSize,
      status: game.status,
      snapshotId: game.currentSnapshotId,
      updatedAt: game.updatedAt,
      cells: this.listCells(),
      participants: this.listParticipants({ includeTokens: true }),
    };
  }

  resolveSnapshotParticipant(snapshotId, token) {
    const access = this.db.prepare(`
      SELECT participant_id
      FROM snapshot_access
      WHERE snapshot_id = ? AND token_hash = ?
    `).get(snapshotId, hashToken(token));
    if (!access) return null;

    const snapshot = this.getSnapshot(snapshotId);
    const participant = snapshot.state.participants.find((entry) => entry.id === access.participant_id);
    if (!participant) return null;

    return {
      participant,
      state: snapshot.state,
      readOnly: true,
      snapshotId,
      snapshotCreatedAt: snapshot.createdAt,
    };
  }

  resolveLatestSnapshotParticipant(token) {
    const access = this.db.prepare(`
      SELECT snapshot_id
      FROM snapshot_access
      WHERE token_hash = ?
      ORDER BY snapshot_id DESC
      LIMIT 1
    `).get(hashToken(token));
    return access ? this.resolveSnapshotParticipant(access.snapshot_id, token) : null;
  }

  resolveParticipant(token) {
    if (typeof token !== 'string' || token.length === 0 || token.length > 128) {
      return null;
    }

    const game = this.getGame();
    if (game.status === 'archived') {
      const current = game.currentSnapshotId
        ? this.resolveSnapshotParticipant(game.currentSnapshotId, token)
        : null;
      return current || this.resolveLatestSnapshotParticipant(token);
    }

    const row = this.db.prepare(`
      SELECT id, participant_number, name, color, token
      FROM participants
      WHERE token = ?
    `).get(token);
    if (row) {
      return {
        participant: presentParticipant(row),
        state: this.getPublicState(),
        readOnly: false,
        snapshotId: null,
        snapshotCreatedAt: null,
      };
    }

    return this.resolveLatestSnapshotParticipant(token);
  }

  findParticipantByToken(token) {
    const context = this.resolveParticipant(token);
    return context ? context.participant : null;
  }

  updateGrid(title, labels) {
    this.assertActive();
    const normalizedTitle = normalizeText(title, 'Le titre', { maxLength: 80 });
    const expectedLabels = this.getGame().gridSize ** 2;
    if (!Array.isArray(labels) || labels.length !== expectedLabels) {
      throw new AppError(400, `La grille doit contenir exactement ${expectedLabels} libellés.`, 'validation_error');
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
    this.emit({ type: 'grid-updated' });
    return this.getPublicState();
  }

  setGridSize(size) {
    this.assertActive();
    if (!Number.isInteger(size) || size < MIN_GRID_SIZE || size > MAX_GRID_SIZE) {
      throw new AppError(
        400,
        `La taille de la grille doit être un entier entre ${MIN_GRID_SIZE} et ${MAX_GRID_SIZE}.`,
        'validation_error',
      );
    }

    const change = this.db.transaction(() => {
      const game = this.getGame();
      if (game.gridSize === size) return false;

      const targetCount = size * size;
      const currentPosition = this.db.prepare(
        'SELECT COALESCE(MAX(position), 0) AS max FROM cells',
      ).get().max;

      if (targetCount > currentPosition) {
        const insert = this.db.prepare('INSERT INTO cells (position, label) VALUES (?, ?)');
        for (let position = currentPosition + 1; position <= targetCount; position += 1) {
          insert.run(position, `Case ${position}`);
        }
      } else if (targetCount < currentPosition) {
        this.db.prepare('DELETE FROM cells WHERE position > ?').run(targetCount);
      }

      this.db.prepare('UPDATE game_state SET grid_size = ? WHERE id = 1').run(size);
      this.touch();
      return true;
    });

    const changed = change.immediate();
    if (changed) this.emit({ type: 'grid-updated' });
    return this.getPublicState();
  }

  addParticipant(name = '') {
    this.assertActive();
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
    this.assertActive();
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

  setParticipantColor(participantId, color) {
    this.assertActive();
    assertId(participantId, 'Le participant');
    const normalizedColor = normalizeColor(color);

    const set = this.db.transaction(() => {
      this.assertActive();
      const participant = this.db.prepare('SELECT id, color FROM participants WHERE id = ?').get(participantId);
      if (!participant) {
        throw new AppError(404, 'Participant introuvable.', 'participant_not_found');
      }
      if (participant.color === normalizedColor) {
        return { changed: false, version: this.getGame().version };
      }

      this.db.prepare('UPDATE participants SET color = ? WHERE id = ?').run(normalizedColor, participantId);
      this.touch();
      return { changed: true, version: this.getGame().version };
    });

    return set.immediate();
  }

  setMark(participantId, cellId, marked) {
    this.assertActive();
    assertId(participantId, 'Le participant');
    assertId(cellId, 'La case');
    if (typeof marked !== 'boolean') {
      throw new AppError(400, 'L’état du cochage est invalide.', 'validation_error');
    }

    let newLines = [];
    const set = this.db.transaction(() => {
      this.assertActive();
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

      const game = this.getGame();
      const linesBefore = detectCompletedLines(this.listCells(), game.gridSize);
      const beforeKeys = new Set(linesBefore.map(lineKey));

      if (marked) {
        this.db.prepare('INSERT INTO marks (participant_id, cell_id) VALUES (?, ?)')
          .run(participantId, cellId);
      } else {
        this.db.prepare('DELETE FROM marks WHERE participant_id = ? AND cell_id = ?')
          .run(participantId, cellId);
      }
      this.touch();

      const linesAfter = detectCompletedLines(this.listCells(), game.gridSize);
      newLines = linesAfter.filter((line) => !beforeKeys.has(lineKey(line)));
      return { marked, changed: true, version: this.getGame().version };
    });

    const result = set.immediate();
    if (result.changed) {
      this.emit({
        type: 'mark-changed',
        participantId,
        cellId,
        marked: result.marked,
      });
      if (newLines.length > 0) {
        this.emit({
          type: 'line-completed',
          participantId,
          lines: newLines,
        });
      }
    }
    return result;
  }

  resetMarks() {
    this.assertActive();
    const reset = this.db.transaction(() => {
      this.db.prepare('DELETE FROM marks').run();
      this.touch();
    });
    reset.immediate();
    this.emit({ type: 'marks-reset' });
    return this.getGame().version;
  }

  finalizeGame() {
    const finalize = this.db.transaction(() => {
      this.assertActive();
      this.touch();

      const state = this.getPublicState();
      state.status = 'archived';
      delete state.snapshotId;
      const participants = this.db.prepare(`
        SELECT id, token FROM participants ORDER BY participant_number
      `).all();
      const result = this.db.prepare(`
        INSERT INTO snapshots (title, version, state_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(
        state.title,
        state.version,
        JSON.stringify(state),
        new Date().toISOString(),
      );
      const snapshotId = Number(result.lastInsertRowid);
      const insertAccess = this.db.prepare(`
        INSERT INTO snapshot_access (snapshot_id, participant_id, token_hash)
        VALUES (?, ?, ?)
      `);
      participants.forEach((participant) => {
        insertAccess.run(snapshotId, participant.id, hashToken(participant.token));
      });

      this.db.prepare(`
        UPDATE game_state
        SET status = 'archived', current_snapshot_id = ?
        WHERE id = 1
      `).run(snapshotId);
      return snapshotId;
    });

    const snapshot = this.getSnapshot(finalize.immediate());
    this.emit({ type: 'game-finalized', snapshotId: snapshot.id });
    return snapshot;
  }

  listSnapshots() {
    return this.db.prepare(`
      SELECT id, title, version, state_json, created_at
      FROM snapshots
      ORDER BY id DESC
    `).all().map((row) => presentSnapshot(row));
  }

  getSnapshot(snapshotId) {
    assertId(snapshotId, "L’archive");
    const row = this.db.prepare(`
      SELECT id, title, version, state_json, created_at
      FROM snapshots
      WHERE id = ?
    `).get(snapshotId);
    if (!row) {
      throw new AppError(404, 'Archive introuvable.', 'snapshot_not_found');
    }
    return presentSnapshot(row, { includeState: true });
  }

  deleteSnapshot(snapshotId) {
    assertId(snapshotId, "L’archive");
    const remove = this.db.transaction(() => {
      const snapshot = this.db.prepare('SELECT id FROM snapshots WHERE id = ?').get(snapshotId);
      if (!snapshot) {
        throw new AppError(404, 'Archive introuvable.', 'snapshot_not_found');
      }

      const deletedCurrent = this.getGame().currentSnapshotId === snapshotId;
      if (deletedCurrent) {
        this.resetCurrentGame();
      }
      this.db.prepare('DELETE FROM snapshots WHERE id = ?').run(snapshotId);
      return deletedCurrent;
    });
    return remove.immediate();
  }

  // Internal helper: always called inside a transaction.
  resetCurrentGame() {
    this.db.prepare('DELETE FROM marks').run();
    this.db.prepare('DELETE FROM participants').run();
    this.db.prepare('DELETE FROM cells').run();
    this.db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('cells', 'participants')").run();

    const insert = this.db.prepare('INSERT INTO cells (position, label) VALUES (?, ?)');
    DEFAULT_CELL_LABELS.forEach((label, index) => insert.run(index + 1, label));
    this.db.prepare(`
      UPDATE game_state
      SET
        title = ?,
        grid_size = ?,
        next_participant_number = 1,
        status = 'active',
        current_snapshot_id = NULL
      WHERE id = 1
    `).run(DEFAULT_TITLE, DEFAULT_GRID_SIZE);
    this.touch();
  }

  resetGame() {
    const reset = this.db.transaction(() => this.resetCurrentGame());
    reset.immediate();
    return this.getPublicState();
  }
}

module.exports = { GameService, normalizeText, detectCompletedLines };
