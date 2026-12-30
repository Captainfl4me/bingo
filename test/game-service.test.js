'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTestContext, makeLabels } = require('./helpers');
const { openDatabase } = require('../src/db');
const { GameService } = require('../src/game-service');
const { DEFAULT_CELL_LABELS, DEFAULT_TITLE } = require('../src/defaults');
const { PALETTE, contrastText } = require('../src/colors');

test('la base initialise une partie et exactement 25 cases', (t) => {
  const { service } = createTestContext(t);
  const state = service.getPublicState();

  assert.equal(state.title, DEFAULT_TITLE);
  assert.equal(state.version, 1);
  assert.equal(state.gridSize, 5);
  assert.equal(state.cells.length, 25);
  assert.deepEqual(state.cells.map((cell) => cell.position), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.deepEqual(state.cells.map((cell) => cell.label), [...DEFAULT_CELL_LABELS]);
  assert.equal(state.participants.length, 0);
});

test('modifier les libellés conserve les identifiants de cases et les cochages', (t) => {
  const { service } = createTestContext(t);
  const participant = service.addParticipant('Alice');
  const initial = service.getPublicState();
  const cellId = initial.cells[0].id;
  service.setMark(participant.id, cellId, true);
  const version = service.getGame().version;

  const updated = service.updateGrid('Nouvelle partie', makeLabels('Défi'));

  assert.equal(updated.title, 'Nouvelle partie');
  assert.equal(updated.cells[0].label, 'Défi 1');
  assert.equal(updated.cells[0].id, cellId);
  assert.equal(updated.cells[0].marks.length, 1);
  assert.equal(updated.cells[0].marks[0].id, participant.id);
  assert.equal(updated.version, version + 1);
});

test('les validations refusent les grilles et noms invalides sans changer la version', (t) => {
  const { service } = createTestContext(t);
  const version = service.getGame().version;

  assert.throws(() => service.updateGrid('Titre', makeLabels().slice(1)), { status: 400 });
  assert.throws(() => service.updateGrid('', makeLabels()), { status: 400 });
  const blankLabels = makeLabels();
  blankLabels[4] = '   ';
  assert.throws(() => service.updateGrid('Titre', blankLabels), { status: 400 });
  const longLabels = makeLabels();
  longLabels[0] = 'x'.repeat(121);
  assert.throws(() => service.updateGrid('Titre', longLabels), { status: 400 });
  assert.throws(() => service.addParticipant('x'.repeat(41)), { status: 400 });

  assert.equal(service.getGame().version, version);
  assert.equal(service.getPublicState().cells.length, 25);
});

test('la taille de grille carrée se change en conservant les cases et cochages existants', (t) => {
  const { service, db } = createTestContext(t);
  const alice = service.addParticipant('Alice');
  const initial = service.getPublicState();
  const firstCellId = initial.cells[0].id;
  const lastCellId = initial.cells[19].id;
  service.setMark(alice.id, firstCellId, true);
  service.setMark(alice.id, lastCellId, true);
  const version = service.getGame().version;

  const grown = service.setGridSize(7);
  assert.equal(grown.gridSize, 7);
  assert.equal(grown.cells.length, 49);
  assert.equal(grown.cells[0].id, firstCellId);
  assert.equal(grown.cells[0].marks.length, 1);
  assert.equal(grown.cells[19].marks.length, 1);
  assert.equal(grown.cells[25].label, 'Case 26');
  assert.equal(grown.cells[25].marks.length, 0);
  assert.equal(grown.version, version + 1);

  const shrunk = service.setGridSize(4);
  assert.equal(shrunk.gridSize, 4);
  assert.equal(shrunk.cells.length, 16);
  assert.equal(shrunk.cells[0].id, firstCellId);
  assert.equal(shrunk.cells[0].marks.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM marks').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM cells').get().count, 16);

  const unchanged = service.setGridSize(4);
  assert.equal(unchanged.version, shrunk.version);

  const relabeled = service.updateGrid('Grille 4×4', makeLabels('Défi', 16));
  assert.equal(relabeled.cells.length, 16);
  assert.equal(relabeled.cells[0].label, 'Défi 1');
  assert.throws(() => service.updateGrid('Invalide', makeLabels('Défi', 25)), { status: 400 });
});

test('le changement de taille émet grid-updated seulement si la taille change', (t) => {
  const { service } = createTestContext(t);
  const events = [];
  service.onEvent = (event) => events.push(event);

  service.setGridSize(4);
  service.setGridSize(4);
  service.setGridSize(5);

  assert.deepEqual(events, [
    { type: 'grid-updated' },
    { type: 'grid-updated' },
  ]);
});

test('les tailles de grille invalides sont refusées sans changer la version', (t) => {
  const { service } = createTestContext(t);
  const version = service.getGame().version;

  for (const size of [2, 8, 0, -3, 4.5, Number.NaN, '4', null, undefined]) {
    assert.throws(() => service.setGridSize(size), { status: 400 });
  }

  assert.equal(service.getGame().version, version);
  assert.equal(service.getGame().gridSize, 5);
  assert.equal(service.getPublicState().cells.length, 25);
});

test('les participants reçoivent un nom, une couleur et un jeton unique sans fuite publique', (t) => {
  const { service } = createTestContext(t);
  const first = service.addParticipant('');
  const second = service.addParticipant('Alice');

  assert.equal(first.name, 'Participant 1');
  assert.equal(first.participantNumber, 1);
  assert.equal(first.color, PALETTE[0]);
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(second.name, 'Alice');
  assert.notEqual(second.color, first.color);
  assert.notEqual(second.token, first.token);

  const publicState = service.getPublicState();
  assert.equal('token' in publicState.participants[0], false);
  assert.equal(JSON.stringify(publicState).includes(first.token), false);
  assert.equal(JSON.stringify(publicState).includes(second.token), false);

  const adminState = service.getAdminState();
  assert.equal(adminState.participants[0].token, first.token);
  assert.equal(service.findParticipantByToken(first.token).name, 'Participant 1');
  assert.equal(service.findParticipantByToken('invalide'), null);
});

test('le cochage explicite est transactionnel, idempotent et isolé par participant', (t) => {
  const { service } = createTestContext(t);
  const alice = service.addParticipant('Alice');
  const bob = service.addParticipant('Bob');
  const cellId = service.getPublicState().cells[0].id;
  let version = service.getGame().version;

  assert.deepEqual(service.setMark(alice.id, cellId, true), { marked: true, changed: true, version: version + 1 });
  version += 1;
  assert.deepEqual(service.setMark(alice.id, cellId, true), { marked: true, changed: false, version });
  assert.deepEqual(service.setMark(alice.id, cellId, false), { marked: false, changed: true, version: version + 1 });
  version += 1;
  assert.deepEqual(service.setMark(alice.id, cellId, false), { marked: false, changed: false, version });

  service.setMark(alice.id, cellId, true);
  version += 1;
  service.setMark(bob.id, cellId, true);
  version += 1;
  let cell = service.getPublicState().cells[0];
  assert.deepEqual(cell.marks.map((mark) => mark.id).sort(), [alice.id, bob.id].sort());
  assert.equal(service.getGame().version, version);

  service.setMark(alice.id, cellId, false);
  version += 1;
  cell = service.getPublicState().cells[0];
  assert.deepEqual(cell.marks.map((mark) => mark.id), [bob.id]);
  assert.equal(service.getGame().version, version);
  assert.throws(() => service.setMark(9999, cellId, true), { status: 404 });
  assert.throws(() => service.setMark(alice.id, 9999, true), { status: 404 });
  assert.throws(() => service.setMark(alice.id, Number.NaN, true), { status: 400 });
  assert.throws(() => service.setMark(alice.id, cellId, 'true'), { status: 400 });
});

test('les participants changent leur couleur avec validation, idempotence et version incrémentée', (t) => {
  const { service } = createTestContext(t);
  const alice = service.addParticipant('Alice');
  const bob = service.addParticipant('Bob');
  const version = service.getGame().version;

  assert.deepEqual(service.setParticipantColor(alice.id, ' #ff0000 '), { changed: true, version: version + 1 });
  let state = service.getPublicState();
  const aliceState = state.participants.find((player) => player.id === alice.id);
  assert.equal(aliceState.color, '#FF0000');
  assert.equal(aliceState.textColor, contrastText('#FF0000'));
  assert.equal(state.participants.find((player) => player.id === bob.id).color, PALETTE[1]);

  assert.deepEqual(service.setParticipantColor(alice.id, '#FF0000'), { changed: false, version: version + 1 });
  assert.equal(service.getGame().version, version + 1);

  assert.throws(() => service.setParticipantColor(alice.id, 'rouge'), { status: 400, code: 'validation_error' });
  assert.throws(() => service.setParticipantColor(alice.id, '#12345'), { status: 400 });
  assert.throws(() => service.setParticipantColor(alice.id, '#1234567'), { status: 400 });
  assert.throws(() => service.setParticipantColor(alice.id, 0xFF0000), { status: 400 });
  assert.throws(() => service.setParticipantColor(alice.id, undefined), { status: 400 });
  assert.throws(() => service.setParticipantColor(9999, '#FF0000'), { status: 404, code: 'participant_not_found' });
  assert.throws(() => service.setParticipantColor('invalide', '#FF0000'), { status: 400 });
  assert.equal(service.getGame().version, version + 1);

  const cellId = state.cells[0].id;
  service.setMark(alice.id, cellId, true);
  state = service.getPublicState();
  assert.equal(state.cells[0].marks[0].color, '#FF0000');
  assert.equal(state.cells[0].marks[0].textColor, contrastText('#FF0000'));
});

test('les resets et suppressions nettoient les marques sans supprimer les mauvais enregistrements', (t) => {
  const { service } = createTestContext(t);
  const alice = service.addParticipant('Alice');
  const bob = service.addParticipant('Bob');
  const cellId = service.getPublicState().cells[0].id;
  service.setMark(alice.id, cellId, true);
  service.setMark(bob.id, cellId, true);

  service.resetMarks();
  assert.equal(service.getPublicState().cells[0].marks.length, 0);
  assert.equal(service.getPublicState().participants.length, 2);
  assert.equal(service.getPublicState().cells.length, 25);

  service.setMark(alice.id, cellId, true);
  service.setMark(bob.id, cellId, true);
  service.removeParticipant(alice.id);
  assert.equal(service.findParticipantByToken(alice.token), null);
  assert.deepEqual(service.getPublicState().cells[0].marks.map((mark) => mark.id), [bob.id]);
  assert.throws(() => service.removeParticipant(alice.id), { status: 404 });
});

test('la réinitialisation complète restaure les exemples et la numérotation', (t) => {
  const { service } = createTestContext(t);
  service.updateGrid('Personnalisée', makeLabels('Personnalisé'));
  service.setGridSize(6);
  const participant = service.addParticipant('Alice');
  service.setMark(participant.id, service.getPublicState().cells[0].id, true);

  const reset = service.resetGame();
  assert.equal(reset.title, DEFAULT_TITLE);
  assert.equal(reset.gridSize, 5);
  assert.equal(reset.cells.length, 25);
  assert.deepEqual(reset.cells.map((cell) => cell.label), [...DEFAULT_CELL_LABELS]);
  assert.equal(reset.participants.length, 0);
  assert.equal(reset.cells.every((cell) => cell.marks.length === 0), true);

  const newParticipant = service.addParticipant('');
  assert.equal(newParticipant.name, 'Participant 1');
  assert.equal(newParticipant.color, PALETTE[0]);
});

test('les données survivent à la fermeture et à la réouverture de SQLite', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-persistence-'));
  let db = openDatabase(dataDir);
  t.after(() => {
    if (db.open) db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const service = new GameService(db);
  service.updateGrid('Partie persistante', makeLabels('Persistant'));
  const participant = service.addParticipant('Alice');
  const cellId = service.getPublicState().cells[0].id;
  service.setMark(participant.id, cellId, true);
  const expectedVersion = service.getGame().version;
  db.close();

  db = openDatabase(dataDir);
  const reopened = new GameService(db).getPublicState();
  assert.equal(reopened.title, 'Partie persistante');
  assert.equal(reopened.version, expectedVersion);
  assert.equal(reopened.participants[0].name, 'Alice');
  assert.equal(reopened.cells[0].label, 'Persistant 1');
  assert.equal(reopened.cells[0].marks[0].id, participant.id);
});

test('detectCompletedLines détecte les lignes, colonnes et diagonales complètes', (t) => {
  const { service } = createTestContext(t);
  const alice = service.addParticipant('Alice');
  const bob = service.addParticipant('Bob');
  const state = service.getPublicState();
  const cellId = (pos) => state.cells.find((c) => c.position === pos).id;

  assert.deepEqual(service.getPublicState().completedLines, []);

  // Ligne 0 complète (positions 1-5), cochée par deux joueurs différents
  for (let pos = 1; pos <= 5; pos += 1) {
    service.setMark(pos % 2 === 0 ? alice.id : bob.id, cellId(pos), true);
  }
  let lines = service.getPublicState().completedLines;
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, 'row');
  assert.equal(lines[0].index, 0);
  assert.equal(lines[0].cellIds.length, 5);

  // Colonne 0 complète (positions 1, 6, 11, 16, 21)
  for (const pos of [6, 11, 16, 21]) {
    service.setMark(alice.id, cellId(pos), true);
  }
  lines = service.getPublicState().completedLines;
  assert.equal(lines.length, 2);
  assert.ok(lines.some((l) => l.type === 'col' && l.index === 0));

  // Diagonale principale (positions 1, 7, 13, 19, 25)
  for (const pos of [7, 13, 19, 25]) {
    service.setMark(bob.id, cellId(pos), true);
  }
  lines = service.getPublicState().completedLines;
  assert.equal(lines.length, 3);
  assert.ok(lines.some((l) => l.type === 'diag' && l.index === 0));

  // Décocher la position 5 (cochée par Bob) casse uniquement la ligne 0
  service.setMark(bob.id, cellId(5), false);
  lines = service.getPublicState().completedLines;
  assert.equal(lines.length, 2);
  assert.ok(lines.some((l) => l.type === 'col' && l.index === 0));
  assert.ok(lines.some((l) => l.type === 'diag' && l.index === 0));

  // Décocher la position 1 (cochée par Bob) casse la colonne 0 et la diagonale
  service.setMark(bob.id, cellId(1), false);
  lines = service.getPublicState().completedLines;
  assert.equal(lines.length, 0);
});

test('setMark émet line-completed uniquement pour les nouvelles lignes', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bingo-lines-'));
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });
  const db = openDatabase(dataDir);
  t.after(() => { if (db.open) db.close(); });
  const events = [];
  const service = new GameService(db, { onEvent: (event) => events.push(event) });
  const alice = service.addParticipant('Alice');
  const state = service.getPublicState();
  const cellId = (pos) => state.cells.find((c) => c.position === pos).id;

  // Cocher 4 cases de la première ligne : pas encore de bingo
  for (let pos = 1; pos <= 4; pos += 1) {
    service.setMark(alice.id, cellId(pos), true);
  }
  assert.equal(events.filter((e) => e.type === 'line-completed').length, 0);

  // Cocher la 5ème case : bingo !
  service.setMark(alice.id, cellId(5), true);
  const lineEvents = events.filter((e) => e.type === 'line-completed');
  assert.equal(lineEvents.length, 1);
  assert.equal(lineEvents[0].participantId, alice.id);
  assert.equal(lineEvents[0].lines.length, 1);
  assert.equal(lineEvents[0].lines[0].type, 'row');

  // Re-cocher une case déjà cochée : idempotent, pas de nouvel événement
  service.setMark(alice.id, cellId(5), true);
  assert.equal(events.filter((e) => e.type === 'line-completed').length, 1);

  // Décocher puis recocher : la ligne redevient complète, nouvel événement
  service.setMark(alice.id, cellId(3), false);
  service.setMark(alice.id, cellId(3), true);
  assert.equal(events.filter((e) => e.type === 'line-completed').length, 2);
});
