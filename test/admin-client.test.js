'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const adminScript = require.resolve('../src/public/js/admin.js');

function makeElement(dataset = {}) {
  const listeners = new Map();
  return {
    dataset,
    listeners,
    textContent: '',
    value: '',
    addEventListener(type, listener) {
      const registered = listeners.get(type) || [];
      registered.push(listener);
      listeners.set(type, registered);
    },
  };
}

async function dispatch(element, type) {
  const event = {
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  for (const listener of element.listeners.get(type) || []) {
    await listener(event);
  }
  return event;
}

function loadAdmin(t, options = {}) {
  const config = {
    value: '5',
    currentSize: '5',
    confirmation: true,
    secureContext: true,
    clipboard: 'success',
    fallbackCopy: true,
    includeCopyStatus: true,
    includeCopyAll: true,
    missingCopyInput: false,
    missingSizeSelect: false,
    ...options,
  };
  const previousGlobals = new Map();
  for (const name of ['document', 'window', 'navigator']) {
    previousGlobals.set(name, Object.getOwnPropertyDescriptor(global, name));
  }
  const previousModule = require.cache[adminScript];
  t.after(() => {
    for (const [name, descriptor] of previousGlobals) {
      if (descriptor) Object.defineProperty(global, name, descriptor);
      else delete global[name];
    }
    if (previousModule) require.cache[adminScript] = previousModule;
    else delete require.cache[adminScript];
  });

  const confirmations = [];
  const clipboardWrites = [];
  const timers = [];
  const textareas = [];
  const copyStatus = makeElement();
  const copyButton = makeElement({ copyTarget: 'link-input' });
  copyButton.textContent = 'Copier';
  const copyAllButton = makeElement({ copyAll: '' });
  copyAllButton.textContent = 'Tout copier';
  const input = {
    value: 'https://bingo.test/p/secret',
    focusCount: 0,
    selectCount: 0,
    focus() { this.focusCount += 1; },
    select() { this.selectCount += 1; },
  };
  const copyInputs = [
    { value: 'https://bingo.test/p/alice' },
    { value: 'https://bingo.test/p/bob' },
  ];
  const genericForm = makeElement({ confirm: 'Confirmer la suppression ?' });
  const select = { value: config.value };
  const gridForm = makeElement({
    currentSize: config.currentSize,
    confirmShrink: 'Confirmer la suppression des cases surnuméraires ?',
  });
  gridForm.querySelector = (selector) => {
    if (selector !== '[name="size"]' || config.missingSizeSelect) return null;
    return select;
  };

  const document = {
    documentElement: { classList: { add() {} } },
    body: { append() {} },
    querySelector(selector) {
      if (selector === '#copy-status') return config.includeCopyStatus ? copyStatus : null;
      if (selector === '[data-copy-all]') return config.includeCopyAll ? copyAllButton : null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-copy-target]') return [copyButton];
      if (selector === '[data-copy-input]') return copyInputs;
      if (selector === 'form[data-confirm]') return [genericForm];
      if (selector === 'form[data-grid-size-form]') return [gridForm];
      return [];
    },
    getElementById(id) {
      return id === 'link-input' && !config.missingCopyInput ? input : null;
    },
    createElement(tag) {
      assert.equal(tag, 'textarea');
      const textarea = makeElement();
      textarea.attributes = {};
      textarea.setAttribute = (name, value) => { textarea.attributes[name] = value; };
      textarea.select = () => { textarea.selected = true; };
      textarea.remove = () => { textarea.removed = true; };
      textareas.push(textarea);
      return textarea;
    },
    execCommand(command) {
      assert.equal(command, 'copy');
      return config.fallbackCopy;
    },
  };
  const window = {
    isSecureContext: config.secureContext,
    setTimeout(callback, delay) {
      timers.push({ callback, delay });
      return timers.length;
    },
    confirm(message) {
      confirmations.push(message);
      return config.confirmation;
    },
  };
  const navigator = {
    clipboard: config.clipboard === 'missing' ? null : {
      writeText: async (text) => {
        clipboardWrites.push(text);
        if (config.clipboard === 'error') throw new Error('Presse-papiers refusé');
      },
    },
  };

  for (const [name, value] of Object.entries({ document, window, navigator })) {
    Object.defineProperty(global, name, { value, configurable: true, writable: true });
  }
  delete require.cache[adminScript];
  require(adminScript);

  return {
    confirmations,
    clipboardWrites,
    timers,
    textareas,
    copyStatus,
    copyButton,
    copyAllButton,
    input,
    copyInputs,
    copy: () => dispatch(copyButton, 'click'),
    copyAll: () => dispatch(copyAllButton, 'click'),
    submitGeneric: async () => (await dispatch(genericForm, 'submit')).defaultPrevented,
    submitGrid: async () => (await dispatch(gridForm, 'submit')).defaultPrevented,
    runTimers() {
      for (const timer of timers.splice(0)) timer.callback();
    },
  };
}

test('une réduction annulée bloque le formulaire après une seule confirmation', async (t) => {
  const client = loadAdmin(t, { value: '4', confirmation: false });
  assert.equal(await client.submitGrid(), true);
  assert.deepEqual(client.confirmations, ['Confirmer la suppression des cases surnuméraires ?']);
});

test('une réduction confirmée laisse le formulaire partir', async (t) => {
  const client = loadAdmin(t, { value: '3', confirmation: true });
  assert.equal(await client.submitGrid(), false);
  assert.equal(client.confirmations.length, 1);
});

for (const value of ['5', '6', '7']) {
  test(`une taille ${value} sans réduction ne demande aucune confirmation`, async (t) => {
    const client = loadAdmin(t, { value, confirmation: false });
    assert.equal(await client.submitGrid(), false);
    assert.equal(client.confirmations.length, 0);
  });
}

for (const [name, options] of [
  ['invalide', { value: 'abc' }],
  ['absente', { value: '4', missingSizeSelect: true }],
]) {
  test(`une taille ${name} reste déléguée au serveur sans confirmation`, async (t) => {
    const client = loadAdmin(t, { ...options, confirmation: false });
    assert.equal(await client.submitGrid(), false);
    assert.equal(client.confirmations.length, 0);
  });
}

for (const confirmation of [false, true]) {
  test(`les autres formulaires destructifs respectent une confirmation ${confirmation}`, async (t) => {
    const client = loadAdmin(t, { confirmation });
    assert.equal(await client.submitGeneric(), !confirmation);
    assert.deepEqual(client.confirmations, ['Confirmer la suppression ?']);
  });
}

test('les copies individuelles et globales utilisent le presse-papiers sécurisé', async (t) => {
  const client = loadAdmin(t);
  await client.copy();
  await client.copyAll();

  assert.deepEqual(client.clipboardWrites, [
    client.input.value,
    `${client.copyInputs[0].value}\n${client.copyInputs[1].value}`,
  ]);
  assert.equal(client.copyButton.textContent, 'Copié !');
  assert.equal(client.copyButton.dataset.originalLabel, 'Copier');
  assert.equal(client.copyAllButton.textContent, 'Copié !');
  assert.equal(client.copyStatus.textContent, '2 liens copiés.');
  assert.deepEqual(client.timers.map((timer) => timer.delay), [1800, 1800]);
  client.runTimers();
  assert.equal(client.copyButton.textContent, 'Copier');
  assert.equal(client.copyAllButton.textContent, 'Tout copier');
});

test('une cible de copie absente ne lance aucune opération', async (t) => {
  const client = loadAdmin(t, { missingCopyInput: true });
  await client.copy();
  assert.equal(client.clipboardWrites.length, 0);
  assert.equal(client.copyStatus.textContent, '');
  assert.equal(client.timers.length, 0);
});

test('le repli de copie sélectionne un textarea temporaire puis le supprime', async (t) => {
  const client = loadAdmin(t, { secureContext: false, clipboard: 'missing' });
  await client.copy();

  assert.equal(client.clipboardWrites.length, 0);
  assert.equal(client.textareas.length, 1);
  assert.equal(client.textareas[0].value, client.input.value);
  assert.equal(client.textareas[0].attributes.readonly, '');
  assert.equal(client.textareas[0].className, 'sr-only');
  assert.equal(client.textareas[0].selected, true);
  assert.equal(client.textareas[0].removed, true);
  assert.equal(client.copyStatus.textContent, 'Lien personnel copié.');
});

test('un repli de copie refusé invite à sélectionner le lien manuellement', async (t) => {
  const client = loadAdmin(t, { secureContext: false, fallbackCopy: false });
  await client.copy();

  assert.equal(client.input.focusCount, 1);
  assert.equal(client.input.selectCount, 1);
  assert.equal(client.textareas[0].removed, true);
  assert.equal(client.copyButton.textContent, 'Copier');
  assert.match(client.copyStatus.textContent, /copiez-le manuellement/);
});

test('un refus du presse-papiers sécurisé utilise aussi le repli manuel', async (t) => {
  const client = loadAdmin(t, { clipboard: 'error' });
  await client.copy();
  assert.equal(client.input.focusCount, 1);
  assert.equal(client.input.selectCount, 1);
  assert.equal(client.textareas.length, 0);
  assert.match(client.copyStatus.textContent, /Copie automatique impossible/);
});

test('un échec de copie globale donne une consigne spécifique', async (t) => {
  const client = loadAdmin(t, { clipboard: 'error' });
  await client.copyAll();
  assert.equal(client.copyStatus.textContent, 'Copie automatique impossible. Copiez les liens un par un.');
});

test('les éléments de copie facultatifs peuvent être absents', async (t) => {
  const client = loadAdmin(t, {
    clipboard: 'error',
    includeCopyStatus: false,
    includeCopyAll: false,
  });
  await client.copy();
  await client.copyAll();
  assert.equal(client.input.focusCount, 1);
  assert.equal(client.copyStatus.textContent, '');
});
