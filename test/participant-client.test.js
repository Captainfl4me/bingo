'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const participantScript = require.resolve('../src/public/js/participant.js');

class FakeClassList {
  constructor() {
    this.values = new Set();
  }

  add(value) {
    this.values.add(value);
  }

  toggle(value, force) {
    if (force === undefined ? !this.values.has(value) : force) {
      this.values.add(value);
    } else {
      this.values.delete(value);
    }
  }
}

class FakeElement {
  constructor(dataset = {}) {
    this.dataset = dataset;
    this.classList = new FakeClassList();
    this.style = { setProperty() {} };
    this.attributes = {};
    this.listeners = new Map();
    this.queries = new Map();
    this.children = [];
    this.disabled = false;
    this.textContent = '';
    this.value = '';
    this.title = '';
  }

  querySelector(selector) {
    if (selector.startsWith('[data-cell-form][data-cell-id=')) {
      const id = selector.match(/data-cell-id="([^"]+)"/)[1];
      return this.forms.find((form) => form.dataset.cellId === id) || null;
    }
    return this.queries.get(selector) || null;
  }

  querySelectorAll(selector) {
    return selector === '[data-cell-form]' ? this.forms : [];
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  async dispatch(type) {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    const results = (this.listeners.get(type) || []).map((listener) => listener(event));
    await Promise.all(results);
    await flushPromises();
    return event;
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  append(...children) {
    this.children.push(...children);
  }

  prepend(...children) {
    this.children.unshift(...children);
  }

  remove() {
    this.removed = true;
  }

  replaceChildren(...children) {
    this.children = children;
  }
}

function response(status, payload) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => {
      if (payload instanceof Error) throw payload;
      return payload;
    },
  };
}

const ALICE = {
  id: 1,
  name: 'Alice',
  color: '#1D4ED8',
  textColor: '#FFFFFF',
  initial: 'A',
};
const BOB = {
  id: 2,
  name: 'Bob',
  color: '#B91C1C',
  textColor: '#FFFFFF',
  initial: 'B',
};

function state({
  version = 2,
  gridSize = 5,
  ids = [1, 2],
  labels = null,
  status = 'active',
  snapshotId = null,
  participants = [ALICE],
  marks = {},
} = {}) {
  return {
    title: 'Grille synchronisée',
    version,
    gridSize,
    status,
    snapshotId,
    participants,
    cells: ids.map((id, index) => ({
      id,
      label: labels?.[index] || `Case ${id}`,
      marks: marks[id] || [],
    })),
  };
}

async function flushPromises() {
  for (let turn = 0; turn < 6; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function loadParticipant(t, responses, { ids = [1, 2], gridSize = 5, readonly = false, initialMarks = {} } = {}) {
  const previousGlobals = new Map();
  for (const name of ['document', 'window', 'fetch']) {
    previousGlobals.set(name, Object.getOwnPropertyDescriptor(global, name));
  }
  const previousModule = require.cache[participantScript];
  t.after(() => {
    for (const [name, descriptor] of previousGlobals) {
      if (descriptor) Object.defineProperty(global, name, descriptor);
      else delete global[name];
    }
    if (previousModule) require.cache[participantScript] = previousModule;
    else delete require.cache[participantScript];
  });

  const documentListeners = new Map();
  const metrics = { reloads: 0, stopEvents: 0 };
  const calls = [];
  const document = new FakeElement();
  document.documentElement = new FakeElement();
  document.body = new FakeElement();
  document.hidden = false;
  document.activeElement = null;
  document.title = '';
  const createdElements = [];
  document.createElement = () => {
    const el = new FakeElement();
    createdElements.push(el);
    return el;
  };
  document.addEventListener = (type, listener) => {
    const listeners = documentListeners.get(type) || [];
    listeners.push(listener);
    documentListeners.set(type, listeners);
  };
  document.dispatchEvent = (event) => {
    if (event.type === 'bingo:stop') metrics.stopEvents += 1;
  };

  const game = new FakeElement({
    participantId: '1',
    stateUrl: '/p/secret/state',
    version: '1',
    gridSize: String(gridSize),
    readonly: readonly ? 'true' : 'false',
  });
  const status = new FakeElement();
  const statusMessage = new FakeElement();
  status.queries.set('[data-sync-message]', statusMessage);
  const refreshButton = new FakeElement();
  const colorForm = new FakeElement();
  const colorButton = new FakeElement();
  colorForm.action = '/p/secret/color';
  colorForm.queries.set('button', colorButton);
  const colorInput = new FakeElement();
  colorInput.value = ALICE.color;
  const currentAvatar = new FakeElement();
  const gameTitle = new FakeElement();
  const legend = new FakeElement();
  const participantCount = new FakeElement();
  game.queries.set('[data-player-legend]', legend);
  game.queries.set('[data-participant-count]', participantCount);

  const forms = ids.map((id) => {
    const form = new FakeElement({ cellId: String(id) });
    const button = new FakeElement();
    const markedInput = new FakeElement();
    const label = new FakeElement();
    const marks = new FakeElement();
    form.action = `/p/secret/cells/${id}/mark`;
    form.queries.set('button', button);
    form.queries.set('[data-cell-button]', button);
    form.queries.set('input[name="marked"]', markedInput);
    form.queries.set('[data-cell-label]', label);
    form.queries.set('[data-cell-marks]', marks);
    for (let i = 0; i < (initialMarks[id] || 0); i += 1) {
      marks.children.push(new FakeElement());
    }
    return form;
  });
  game.forms = forms;

  const selectors = new Map([
    ['[data-game]', game],
    ['#sync-status', status],
    ['#refresh-game', refreshButton],
    ['[data-color-form]', colorForm],
    ['[data-color-input]', colorInput],
    ['[data-current-avatar]', currentAvatar],
    ['[data-game-title]', gameTitle],
  ]);
  document.querySelector = (selector) => {
    if (selector === '[data-bingo-banner]') {
      return createdElements.find((el) => el.dataset.bingoBanner === 'true') || null;
    }
    return selectors.get(selector) || null;
  };

  let intervalCallback = null;
  const timeouts = [];
  const window = {
    location: { reload: () => { metrics.reloads += 1; } },
    matchMedia: () => ({ matches: false }),
    setTimeout: (callback, delay) => {
      timeouts.push({ callback, delay, cleared: false, fired: false });
      return timeouts.length;
    },
    clearTimeout: (id) => {
      if (timeouts[id - 1]) timeouts[id - 1].cleared = true;
    },
    setInterval: (callback) => { intervalCallback = callback; return 1; },
  };
  const queue = [...responses];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    assert.ok(queue.length > 0, `Requête fetch inattendue : ${url}`);
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(url, options) : next;
  };

  global.document = document;
  global.window = window;
  global.fetch = fetch;
  delete require.cache[participantScript];
  require(participantScript);

  return {
    calls,
    metrics,
    forms,
    game,
    document,
    statusMessage,
    refreshButton,
    colorForm,
    colorButton,
    colorInput,
    currentAvatar,
    legend,
    participantCount,
    timeouts,
    createdElements,
    refresh: () => refreshButton.dispatch('click'),
    submit: (index = 0) => forms[index].dispatch('submit'),
    submitColor: () => colorForm.dispatch('submit'),
    visibility: async () => {
      for (const listener of documentListeners.get('visibilitychange') || []) listener();
      await flushPromises();
    },
    expireTimeout: () => {
      const timeout = timeouts.find((candidate) => !candidate.cleared && !candidate.fired);
      assert.ok(timeout, 'Une échéance active doit être présente');
      timeout.fired = true;
      timeout.callback();
    },
    runInterval: async () => {
      if (intervalCallback) intervalCallback();
      await flushPromises();
    },
  };
}

test('un changement de taille recharge une seule fois et bloque les nouvelles requêtes', async (t) => {
  const client = loadParticipant(t, [response(200, state({ gridSize: 3, ids: [1, 2, 3] }))]);
  await client.refresh();
  await client.refresh();
  await client.runInterval();

  assert.equal(client.metrics.reloads, 1);
  assert.equal(client.metrics.stopEvents, 0);
  assert.equal(client.calls.length, 1);
  assert.equal(client.forms[0].queries.get('button').disabled, true);
  assert.match(client.statusMessage.textContent, /rechargement/);
});

test('une grille de même taille avec des identifiants différents recharge le DOM', async (t) => {
  const client = loadParticipant(t, [response(200, state({ version: 3, ids: [1, 101] }))]);
  await client.refresh();

  assert.equal(client.metrics.reloads, 1);
  assert.equal(client.metrics.stopEvents, 0);
  assert.equal(client.game.dataset.version, '1');
});

test('un changement de libellé à structure identique met à jour sans recharger', async (t) => {
  const client = loadParticipant(t, [response(200, state({ labels: ['Nouveau 1', 'Nouveau 2'] }))]);
  await client.refresh();

  assert.equal(client.metrics.reloads, 0);
  assert.equal(client.metrics.stopEvents, 0);
  assert.equal(client.forms[0].queries.get('[data-cell-label]').textContent, 'Nouveau 1');
  assert.equal(client.game.dataset.version, '2');
});

test('cell_not_found lors du cochage recharge sans événement bingo:stop', async (t) => {
  const client = loadParticipant(t, [response(404, { error: { code: 'cell_not_found' } })]);
  await client.submit();
  await client.submit();

  assert.equal(client.metrics.reloads, 1);
  assert.equal(client.metrics.stopEvents, 0);
  assert.equal(client.calls.length, 1);
  assert.equal(client.forms[0].queries.get('button').disabled, true);
});

test('cell_not_found pendant la synchronisation recharge sans arrêt', async (t) => {
  const client = loadParticipant(t, [response(404, { error: { code: 'cell_not_found' } })]);
  await client.refresh();

  assert.equal(client.metrics.reloads, 1);
  assert.equal(client.metrics.stopEvents, 0);
  assert.match(client.statusMessage.textContent, /rechargement/);
});

for (const code of ['invalid_participant', 'participant_not_found', null]) {
  test(`une erreur 404 ${code || 'sans code'} arrête le participant sans recharger`, async (t) => {
    const payload = code ? { error: { code } } : null;
    const client = loadParticipant(t, [response(404, payload)]);
    await client.submit();

    assert.equal(client.metrics.reloads, 0);
    assert.equal(client.metrics.stopEvents, 1);
    assert.equal(client.forms[0].queries.get('button').disabled, true);
    assert.match(client.statusMessage.textContent, /plus valide/);
  });
}

test('un lien invalidé pendant la synchronisation arrête sans recharger', async (t) => {
  const client = loadParticipant(t, [response(404, { error: { code: 'invalid_participant' } })]);
  await client.refresh();

  assert.equal(client.metrics.reloads, 0);
  assert.equal(client.metrics.stopEvents, 1);
  assert.match(client.statusMessage.textContent, /lien participant/);
});

test('un changement d’ordre des cases recharge même si les identifiants sont identiques', async (t) => {
  const client = loadParticipant(t, [response(200, state({ ids: [2, 1] }))]);
  await client.refresh();
  assert.equal(client.metrics.reloads, 1);
  assert.equal(client.metrics.stopEvents, 0);
});

test('une version déjà affichée met simplement le statut à jour', async (t) => {
  const client = loadParticipant(t, [response(200, state({ version: 1 }))]);
  await client.refresh();
  assert.equal(client.statusMessage.textContent, 'Grille à jour');
  assert.equal(client.metrics.reloads, 0);
  assert.equal(client.game.dataset.version, '1');
});

test('une erreur HTTP de synchronisation permet une nouvelle tentative', async (t) => {
  const client = loadParticipant(t, [response(503, null)]);
  await client.refresh();
  assert.match(client.statusMessage.textContent, /Connexion interrompue/);
  assert.equal(client.metrics.stopEvents, 0);
  assert.equal(client.metrics.reloads, 0);
});

test('une erreur réseau de synchronisation est signalée sans arrêter le jeu', async (t) => {
  const client = loadParticipant(t, [new Error('Réseau indisponible')]);
  await client.refresh();
  assert.match(client.statusMessage.textContent, /Connexion interrompue/);
  assert.equal(client.metrics.stopEvents, 0);
});

test('un cochage réussi met à jour les marques, les légendes et le formulaire', async (t) => {
  const nextState = state({
    participants: [ALICE, BOB],
    marks: { 1: [ALICE, BOB], 2: [BOB] },
  });
  const client = loadParticipant(t, [response(200, { ok: true, state: nextState })]);
  const form = client.forms[0];
  const button = form.queries.get('[data-cell-button]');
  const markedInput = form.queries.get('input[name="marked"]');
  markedInput.value = 'true';
  await client.submit();

  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].options.method, 'POST');
  assert.equal(client.calls[0].options.body.get('marked'), 'true');
  assert.equal(button.disabled, false);
  assert.equal(button.classList.values.has('is-own'), true);
  assert.equal(button.attributes['aria-pressed'], 'true');
  assert.match(button.attributes['aria-label'], /coché par vous/);
  assert.equal(markedInput.value, 'false');
  const marks = form.queries.get('[data-cell-marks]').children;
  assert.equal(marks.length, 2);
  assert.equal(marks[0].title, 'Alice');
  assert.equal(marks[0].attributes.role, 'img');
  assert.equal(marks[0].attributes['aria-label'], 'Coché par Alice');
  assert.equal(client.legend.children.length, 2);
  assert.equal(client.legend.children[0].children.length, 3);
  assert.equal(client.legend.children[1].children.length, 2);
  assert.equal(client.participantCount.textContent, '2');
  assert.equal(client.game.dataset.version, '2');
});

test('une archive reçue pendant la synchronisation passe en lecture seule', async (t) => {
  const client = loadParticipant(t, [response(200, state({ status: 'archived', snapshotId: 7 }))]);
  await client.refresh();
  assert.equal(client.game.dataset.readonly, 'true');
  assert.equal(client.game.dataset.snapshotId, '7');
  assert.equal(client.metrics.stopEvents, 1);
  assert.equal(client.metrics.reloads, 0);
  assert.match(client.statusMessage.textContent, /Partie terminée/);
  assert.equal(client.forms[0].queries.get('button').disabled, true);
});

test('une page initialement archivée n’enregistre aucun gestionnaire actif', (t) => {
  const client = loadParticipant(t, [], { readonly: true });
  assert.equal(client.metrics.stopEvents, 1);
  assert.equal(client.calls.length, 0);
  assert.match(client.statusMessage.textContent, /Archive en lecture seule/);
  assert.equal(client.forms[0].queries.get('button').disabled, true);
});

test('un cochage refusé parce que la partie est archivée arrête les contrôles', async (t) => {
  const client = loadParticipant(t, [response(409, { error: { code: 'game_archived' } })]);
  await client.submit();
  assert.equal(client.metrics.stopEvents, 1);
  assert.equal(client.metrics.reloads, 0);
  assert.match(client.statusMessage.textContent, /Partie terminée/);
  assert.equal(client.forms[0].queries.get('button').disabled, true);
});

test('un cochage refusé affiche le message serveur et réactive le bouton', async (t) => {
  const client = loadParticipant(t, [response(400, { error: { message: 'Cochage refusé' } })]);
  await client.submit();
  assert.equal(client.statusMessage.textContent, 'Cochage refusé');
  assert.equal(client.forms[0].queries.get('button').disabled, false);
  assert.equal(client.metrics.stopEvents, 0);
});

test('une réponse de cochage invalide utilise le message de repli', async (t) => {
  const client = loadParticipant(t, [response(200, null)]);
  await client.submit();
  assert.equal(client.statusMessage.textContent, 'Le cochage n’a pas pu être enregistré.');
  assert.equal(client.forms[0].queries.get('button').disabled, false);
});

test('le délai du cochage avorte la requête et propose de réessayer', async (t) => {
  const client = loadParticipant(t, [(url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const error = new Error('Requête abortée');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  })]);
  await client.submit();
  assert.equal(client.timeouts.length, 1);
  assert.equal(client.timeouts[0].delay, 8000);
  assert.equal(client.timeouts[0].cleared, false);

  client.expireTimeout();
  await flushPromises();
  assert.equal(client.statusMessage.textContent, 'Délai dépassé — réessayez.');
  assert.equal(client.forms[0].queries.get('button').disabled, false);
  assert.equal(client.timeouts[0].cleared, true);
});

test('une couleur réussie est envoyée puis confirmée sans recharger', async (t) => {
  const client = loadParticipant(t, [response(200, { ok: true, state: state() })]);
  client.colorInput.value = '#FF0000';
  await client.submitColor();

  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].url, '/p/secret/color');
  assert.equal(client.calls[0].options.method, 'POST');
  assert.equal(client.calls[0].options.body.get('color'), '#FF0000');
  assert.equal(client.statusMessage.textContent, 'Couleur mise à jour');
  assert.equal(client.colorButton.disabled, false);
  assert.equal(client.metrics.reloads, 0);
  assert.equal(client.metrics.stopEvents, 0);
});

test('un changement de structure pendant la couleur conserve le statut de rechargement', async (t) => {
  const nextState = state({ gridSize: 3, ids: [1, 2, 3] });
  const client = loadParticipant(t, [response(200, { ok: true, state: nextState })]);
  await client.submitColor();

  assert.equal(client.metrics.reloads, 1);
  assert.equal(client.metrics.stopEvents, 0);
  assert.match(client.statusMessage.textContent, /rechargement/);
  assert.notEqual(client.statusMessage.textContent, 'Couleur mise à jour');
  assert.equal(client.colorButton.disabled, true);
});

for (const code of ['cell_not_found', 'invalid_participant']) {
  test(`une couleur avec erreur 404 ${code} suit la resynchronisation appropriée`, async (t) => {
    const client = loadParticipant(t, [response(404, { error: { code } })]);
    await client.submitColor();

    assert.equal(client.metrics.reloads, code === 'cell_not_found' ? 1 : 0);
    assert.equal(client.metrics.stopEvents, code === 'cell_not_found' ? 0 : 1);
    assert.equal(client.colorButton.disabled, true);
  });
}

test('une couleur refusée sur une archive arrête les contrôles', async (t) => {
  const client = loadParticipant(t, [response(409, { error: { code: 'game_archived' } })]);
  await client.submitColor();
  assert.equal(client.metrics.stopEvents, 1);
  assert.equal(client.metrics.reloads, 0);
  assert.match(client.statusMessage.textContent, /Partie terminée/);
  assert.equal(client.colorButton.disabled, true);
});

test('une couleur refusée affiche le message serveur et réactive le bouton', async (t) => {
  const client = loadParticipant(t, [response(400, { error: { message: 'Couleur refusée' } })]);
  await client.submitColor();
  assert.equal(client.statusMessage.textContent, 'Couleur refusée');
  assert.equal(client.colorButton.disabled, false);
  assert.equal(client.metrics.stopEvents, 0);
});

test('une réponse de couleur invalide utilise le message de repli', async (t) => {
  const client = loadParticipant(t, [response(200, null)]);
  await client.submitColor();
  assert.equal(client.statusMessage.textContent, 'La couleur n’a pas pu être enregistrée.');
  assert.equal(client.colorButton.disabled, false);
});

test('le délai de la couleur avorte la requête et propose de réessayer', async (t) => {
  const client = loadParticipant(t, [(url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const error = new Error('Requête abortée');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  })]);
  await client.submitColor();
  client.expireTimeout();
  await flushPromises();

  assert.equal(client.statusMessage.textContent, 'Délai dépassé — réessayez.');
  assert.equal(client.colorButton.disabled, false);
  assert.equal(client.timeouts[0].cleared, true);
});

test('l’intervalle et la visibilité synchronisent uniquement une page visible', async (t) => {
  const client = loadParticipant(t, [
    response(200, state({ version: 2 })),
    response(200, state({ version: 3 })),
  ]);
  await client.runInterval();
  assert.equal(client.calls.length, 1);
  assert.equal(client.game.dataset.version, '2');

  client.document.hidden = true;
  await client.runInterval();
  assert.equal(client.calls.length, 1);

  client.document.hidden = false;
  await client.visibility();
  assert.equal(client.calls.length, 2);
  assert.equal(client.game.dataset.version, '3');
  assert.equal(client.metrics.reloads, 0);
  assert.equal(client.metrics.stopEvents, 0);
});

test('un JSON d’erreur 404 malformé est traité comme un lien invalide', async (t) => {
  const client = loadParticipant(t, [response(404, new Error('JSON malformé'))]);
  await client.refresh();
  assert.equal(client.metrics.stopEvents, 1);
  assert.equal(client.metrics.reloads, 0);
  assert.match(client.statusMessage.textContent, /lien participant/);
});

for (const [action, message] of [
  ['submit', 'Le cochage n’a pas pu être enregistré.'],
  ['submitColor', 'La couleur n’a pas pu être enregistrée.'],
]) {
  test(`un JSON malformé pendant ${action} utilise le message de repli`, async (t) => {
    const client = loadParticipant(t, [response(200, new Error('JSON malformé'))]);
    await client[action]();
    assert.equal(client.statusMessage.textContent, message);
    assert.equal(client.metrics.stopEvents, 0);
    assert.equal(client.metrics.reloads, 0);
  });
}

test('un lien invalidé interrompt aussi une action déjà en cours', async (t) => {
  const pending = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const error = new Error('Action annulée');
      error.name = 'AbortError';
      reject(error);
    }, { once: true });
  });
  const client = loadParticipant(t, [
    pending,
    response(404, { error: { code: 'invalid_participant' } }),
  ]);
  await client.submit();
  await client.refresh();
  await flushPromises();

  assert.equal(client.calls.length, 2);
  assert.equal(client.metrics.stopEvents, 1);
  assert.equal(client.metrics.reloads, 0);
  assert.match(client.statusMessage.textContent, /lien participant/);
  assert.equal(client.forms[0].queries.get('button').disabled, true);
});

test('une ligne complétée surligne les cases, affiche le bandeau et lance les confettis', async (t) => {
  const completedLines = [{ type: 'row', index: 0, cellIds: [1, 2] }];
  const nextState = {
    ...state({ participants: [ALICE, BOB], marks: { 1: [ALICE], 2: [BOB] } }),
    completedLines,
  };
  const client = loadParticipant(t, [response(200, { ok: true, state: nextState })]);
  const markedInput = client.forms[0].queries.get('input[name="marked"]');
  markedInput.value = 'true';
  await client.submit();

  // Les deux cases de la ligne sont surlignées
  assert.equal(client.forms[0].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), true);
  assert.equal(client.forms[1].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), true);

  // Le bandeau est créé et visible
  const banner = client.createdElements.find((el) => el.dataset.bingoBanner === 'true');
  assert.ok(banner, 'Le bandeau bingo doit être créé');
  assert.equal(banner.classList.values.has('is-visible'), true);
  assert.match(banner.textContent, /Bingo/);

  // Les confettis sont lancés dans document.body
  const confettiContainer = client.document.body.children.find((el) => el.className === 'confetti-container');
  assert.ok(confettiContainer, 'Le conteneur de confettis doit être ajouté');
  assert.equal(confettiContainer.children.length, 90);
});

test('le bandeau ne se réaffiche pas pour une ligne déjà animée', async (t) => {
  const completedLines = [{ type: 'row', index: 0, cellIds: [1, 2] }];
  const nextState = {
    ...state({ version: 2, marks: { 1: [ALICE], 2: [ALICE] } }),
    completedLines,
  };
  const client = loadParticipant(t, [
    response(200, { ok: true, state: nextState }),
    response(200, { ...nextState, version: 3 }),
  ]);
  client.forms[0].queries.get('input[name="marked"]').value = 'true';
  await client.submit();
  const banner = client.createdElements.find((el) => el.dataset.bingoBanner === 'true');
  assert.ok(banner);

  // Synchronisation suivante avec la même ligne complète : pas de nouveau bandeau/confettis
  const confettiCount = client.document.body.children.length;
  await client.refresh();
  assert.equal(client.document.body.children.length, confettiCount);
});

test('décocher une case retire le surlignage de la ligne', async (t) => {
  const completedLines = [{ type: 'row', index: 0, cellIds: [1, 2] }];
  const withLine = {
    ...state({ version: 2, marks: { 1: [ALICE], 2: [ALICE] } }),
    completedLines,
  };
  const withoutLine = {
    ...state({ version: 3, marks: { 1: [ALICE], 2: [] } }),
    completedLines: [],
  };
  const client = loadParticipant(t, [
    response(200, { ok: true, state: withLine }),
    response(200, { ok: true, state: withoutLine }),
  ]);
  client.forms[0].queries.get('input[name="marked"]').value = 'true';
  await client.submit();
  assert.equal(client.forms[0].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), true);

  client.forms[1].queries.get('input[name="marked"]').value = 'false';
  await client.submit();
  assert.equal(client.forms[0].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), false);
  assert.equal(client.forms[1].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), false);
});

test('la détection locale fonctionne sans completedLines dans le state', async (t) => {
  // State sans completedLines : le client doit détecter lui-même la ligne
  // grille 2x2 factice : les forms 1 et 2 sont sur la première ligne si gridSize=2
  const nextState = state({
    gridSize: 2,
    ids: [1, 2, 3, 4],
    marks: { 1: [ALICE], 2: [BOB], 3: [], 4: [] },
  });
  delete nextState.completedLines;
  // Ajoute les positions pour la détection locale
  nextState.cells = nextState.cells.map((cell, index) => ({ ...cell, position: index + 1 }));

  const client = loadParticipant(t, [response(200, { ok: true, state: nextState })], {
    ids: [1, 2, 3, 4],
    gridSize: 2,
  });
  client.forms[0].queries.get('input[name="marked"]').value = 'true';
  await client.submit();

  // La ligne 0 (cellules 1 et 2) est complète -> surlignage + bandeau
  assert.equal(client.forms[0].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), true);
  assert.equal(client.forms[1].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), true);
  assert.equal(client.forms[2].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), false);
  const banner = client.createdElements.find((el) => el.dataset.bingoBanner === 'true');
  assert.ok(banner, 'Le bandeau doit apparaître grâce à la détection locale');
});

test('une ligne déjà complète est célébrée dès l’ouverture sans appel réseau', (t) => {
  const client = loadParticipant(t, [], {
    ids: [1, 2, 3, 4],
    gridSize: 2,
    initialMarks: { 1: 1, 2: 2 },
  });

  assert.equal(client.calls.length, 0);
  assert.equal(client.forms[0].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), true);
  assert.equal(client.forms[1].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), true);
  assert.equal(client.forms[2].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), false);
  const banner = client.createdElements.find((el) => el.dataset.bingoBanner === 'true');
  assert.ok(banner, 'Le bandeau doit apparaître dès l’ouverture');
  assert.equal(banner.classList.values.has('is-visible'), true);
  const confettiContainer = client.document.body.children.find((el) => el.className === 'confetti-container');
  assert.ok(confettiContainer, 'Les confettis doivent être lancés dès l’ouverture');
});

test('aucune célébration à l’ouverture sans ligne complète', (t) => {
  const client = loadParticipant(t, [], {
    ids: [1, 2, 3, 4],
    gridSize: 2,
    initialMarks: { 1: 1 },
  });

  assert.equal(client.calls.length, 0);
  assert.equal(client.forms[0].queries.get('[data-cell-button]').classList.values.has('bingo-cell--winning'), false);
  assert.equal(client.createdElements.some((el) => el.dataset.bingoBanner === 'true'), false);
  assert.equal(client.document.body.children.length, 0);
});
