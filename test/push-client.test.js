'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const webPush = require('web-push');

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/public/js/push-notifications.js'), 'utf8');
const PUBLIC_KEY = webPush.generateVAPIDKeys().publicKey;

function keyBytes(value = PUBLIC_KEY) {
  return Uint8Array.from(Buffer.from(value, 'base64url'));
}

function jsonResponse(payload, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

function createBrowser({
  initialEndpoint = null,
  initialKey = null,
  initialStatus = 'none',
  readOnly = false,
  failPutTimes = 0,
  failStatusTimes = 0,
  failUnsubscribeTimes = 0,
  falseUnsubscribeTimes = 0,
  putConflict = false,
  ios = false,
  desktopIPad = false,
  standalone = false,
  secureContext = true,
  pushAPIs = true,
  configEnabled = true,
} = {}) {
  const requests = [];
  const subscriptions = [];
  let registerCalls = 0;
  let clickHandler;
  let current = null;
  let remainingPutFailures = failPutTimes;
  let remainingStatusFailures = failStatusTimes;
  let remainingUnsubscribeFailures = failUnsubscribeTimes;
  let remainingFalseUnsubscribes = falseUnsubscribeTimes;
  let serverStatus = initialStatus;

  function makeSubscription(endpoint, applicationServerKey) {
    const subscription = {
      endpoint,
      options: { applicationServerKey },
      unsubscribed: false,
      toJSON: () => ({
        endpoint,
        keys: { p256dh: 'cle-publique_test', auth: 'secret_test' },
      }),
      unsubscribe: async () => {
        if (remainingUnsubscribeFailures > 0) {
          remainingUnsubscribeFailures -= 1;
          throw new Error('Échec unsubscribe');
        }
        if (remainingFalseUnsubscribes > 0) {
          remainingFalseUnsubscribes -= 1;
          return false;
        }
        subscription.unsubscribed = true;
        if (current === subscription) current = null;
        return true;
      },
    };
    return subscription;
  }

  if (initialEndpoint) current = makeSubscription(initialEndpoint, initialKey || keyBytes());

  const button = {
    textContent: '',
    disabled: false,
    hidden: false,
    addEventListener: (type, handler) => {
      if (type === 'click') clickHandler = handler;
    },
  };
  const message = { textContent: '' };
  const panel = {
    hidden: true,
    dataset: {
      configUrl: '/config',
      subscriptionUrl: '/subscription',
      statusUrl: '/status',
    },
    querySelector: (selector) => {
      if (selector === '[data-push-toggle]') return button;
      if (selector === '[data-push-message]') return message;
      return null;
    },
  };
  const pushManager = {
    getSubscription: async () => current,
    subscribe: async (options) => {
      current = makeSubscription('https://push.test/new', options.applicationServerKey);
      subscriptions.push({ subscription: current, options });
      return current;
    },
  };
  const registration = { pushManager };
  const navigator = {
    userAgent: desktopIPad ? 'Macintosh' : ios ? 'iPhone' : 'Test Browser',
    platform: desktopIPad ? 'MacIntel' : ios ? 'iPhone' : 'Test',
    maxTouchPoints: (ios || desktopIPad) ? 5 : 0,
    standalone,
    serviceWorker: {
      register: async () => {
        registerCalls += 1;
        return registration;
      },
      ready: Promise.resolve(registration),
    },
  };
  const Notification = {
    permission: 'default',
    requestPermission: async () => {
      Notification.permission = 'granted';
      return 'granted';
    },
  };
  const window = {
    isSecureContext: secureContext,
    PushManager: function PushManager() {},
    Notification,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
  };
  if (!pushAPIs) {
    delete window.PushManager;
    delete window.Notification;
    delete navigator.serviceWorker;
  }

  async function fetch(url, options = {}) {
    const method = options.method || 'GET';
    requests.push({
      url,
      method,
      body: options.body ? JSON.parse(options.body) : null,
    });
    if (url === '/config') {
      return jsonResponse({
        ok: true,
        enabled: configEnabled,
        publicKey: configEnabled ? PUBLIC_KEY : null,
        readOnly,
      });
    }
    if (url === '/status' && method === 'POST') {
      if (remainingStatusFailures > 0) {
        remainingStatusFailures -= 1;
        return jsonResponse({ ok: false, error: { message: 'Échec test' } }, false, 500);
      }
      return jsonResponse({ ok: true, status: serverStatus });
    }
    if (url === '/subscription' && method === 'PUT') {
      if (putConflict) {
        return jsonResponse({
          ok: false,
          error: { message: 'Conflit propriétaire', code: 'push_subscription_owner_conflict' },
        }, false, 409);
      }
      if (remainingPutFailures > 0) {
        remainingPutFailures -= 1;
        return jsonResponse({ ok: false, error: { message: 'Échec test' } }, false, 500);
      }
      serverStatus = 'own';
      return jsonResponse({ ok: true });
    }
    if (url === '/subscription' && method === 'DELETE') {
      if (serverStatus !== 'own') {
        const conflict = serverStatus === 'conflict';
        return jsonResponse({
          ok: false,
          error: {
            message: 'Propriété non confirmée',
            code: conflict ? 'push_subscription_owner_conflict' : 'push_subscription_not_found',
          },
        }, false, conflict ? 409 : 404);
      }
      serverStatus = 'none';
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ ok: true });
  }

  const documentListeners = {};
  const document = {
    querySelector: () => panel,
    addEventListener: (type, listener) => { documentListeners[type] = listener; },
  };

  vm.runInNewContext(SOURCE, {
    window,
    document,
    navigator,
    Notification,
    fetch,
    Uint8Array,
    ArrayBuffer,
  });

  return {
    panel,
    button,
    message,
    requests,
    subscriptions,
    click: () => clickHandler(),
    getCurrent: () => current,
    getRegisterCalls: () => registerCalls,
    setServerStatus: (status) => { serverStatus = status; },
    emitStop: () => documentListeners['bingo:stop'](),
  };
}

async function settle() {
  for (let index = 0; index < 5; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function methods(browser) {
  return browser.requests.map((request) => request.method);
}

test('le bouton active puis désactive l’abonnement navigateur et serveur', async () => {
  const browser = createBrowser();
  await settle();
  assert.equal(browser.panel.hidden, false);
  assert.equal(browser.button.textContent, 'Activer les notifications');

  await browser.click();
  assert.equal(browser.subscriptions.length, 1);
  assert.equal(browser.subscriptions[0].options.userVisibleOnly, true);
  assert.deepEqual(methods(browser), ['GET', 'PUT']);
  assert.equal(browser.requests[1].body.endpoint, 'https://push.test/new');
  assert.equal(browser.button.textContent, 'Désactiver les notifications');

  await browser.click();
  assert.deepEqual(methods(browser), ['GET', 'PUT', 'DELETE']);
  assert.equal(browser.requests[2].body.endpoint, 'https://push.test/new');
  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.button.textContent, 'Activer les notifications');
});

test('une archive bloque l’activation mais conserve la désactivation confirmée', async () => {
  const blocked = createBrowser({ readOnly: true });
  await settle();
  assert.equal(blocked.button.textContent, 'Archive en lecture seule');
  assert.equal(blocked.button.disabled, true);
  await blocked.click();
  assert.deepEqual(methods(blocked), ['GET']);

  const owner = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    initialStatus: 'own',
    readOnly: true,
  });
  await settle();
  assert.equal(owner.button.textContent, 'Désactiver les notifications');
  assert.equal(owner.button.disabled, false);
  await owner.click();
  assert.deepEqual(methods(owner), ['GET', 'POST', 'DELETE']);
  assert.equal(owner.getCurrent(), null);
  assert.equal(owner.button.textContent, 'Archive en lecture seule');
  assert.equal(owner.button.disabled, true);
});

test('l’arrêt de la grille bloque aussi l’activation sur une page déjà ouverte', async () => {
  const browser = createBrowser();
  await settle();
  assert.equal(browser.button.textContent, 'Activer les notifications');

  browser.emitStop();
  assert.equal(browser.button.textContent, 'Archive en lecture seule');
  assert.equal(browser.button.disabled, true);
  await browser.click();
  assert.deepEqual(methods(browser), ['GET']);
});

test('un abonnement existant exige un consentement explicite avant son PUT', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    initialStatus: 'none',
  });
  await settle();

  assert.deepEqual(methods(browser), ['GET', 'POST']);
  assert.equal(browser.button.textContent, 'Activer les notifications');
  assert.match(browser.message.textContent, /Confirme l’activation/);
  assert.equal(browser.getCurrent().unsubscribed, false);

  await browser.click();
  assert.deepEqual(methods(browser), ['GET', 'POST', 'PUT']);
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
});

test('un abonnement dont la propriété est confirmée ne fait aucun PUT automatique', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    initialStatus: 'own',
  });
  await settle();

  assert.deepEqual(methods(browser), ['GET', 'POST']);
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
  await browser.click();
  assert.deepEqual(methods(browser), ['GET', 'POST', 'DELETE']);
  assert.equal(browser.getCurrent(), null);
});

test('une purge serveur déjà faite ne bloque pas la révocation locale confirmée', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    initialStatus: 'own',
  });
  await settle();
  browser.setServerStatus('none');

  await browser.click();
  assert.deepEqual(methods(browser), ['GET', 'POST', 'DELETE']);
  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.button.textContent, 'Activer les notifications');
});

test('un échec unsubscribe conserve l’état pour réessayer après une purge serveur', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    initialStatus: 'own',
    failUnsubscribeTimes: 1,
  });
  await settle();
  const current = browser.getCurrent();

  await browser.click();
  assert.equal(browser.getCurrent(), current);
  assert.equal(current.unsubscribed, false);
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
  assert.match(browser.message.textContent, /Échec unsubscribe/);

  await browser.click();
  assert.deepEqual(methods(browser), ['GET', 'POST', 'DELETE', 'DELETE']);
  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.button.textContent, 'Activer les notifications');
});

test('un échec unsubscribe pendant une rotation VAPID reste réessayable', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/old',
    initialKey: Uint8Array.from([1, 2, 3]),
    initialStatus: 'own',
    failUnsubscribeTimes: 1,
  });
  await settle();
  const current = browser.getCurrent();
  assert.equal(browser.getCurrent(), current);
  assert.equal(current.unsubscribed, false);
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
  assert.equal(browser.button.disabled, false);

  await browser.click();
  assert.deepEqual(methods(browser), ['GET', 'POST', 'DELETE', 'DELETE']);
  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.button.textContent, 'Activer les notifications');
});

test('un unsubscribe résolu false conserve aussi le retry manuel', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    initialStatus: 'own',
    falseUnsubscribeTimes: 1,
  });
  await settle();
  const current = browser.getCurrent();

  await browser.click();
  assert.equal(browser.getCurrent(), current);
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
  assert.match(browser.message.textContent, /pas confirmé la désactivation/);
  await browser.click();
  assert.equal(browser.getCurrent(), null);
  assert.deepEqual(methods(browser), ['GET', 'POST', 'DELETE', 'DELETE']);
});

test('un unsubscribe résolu false pendant une rotation reste réessayable', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/old',
    initialKey: Uint8Array.from([1, 2, 3]),
    initialStatus: 'own',
    falseUnsubscribeTimes: 1,
  });
  await settle();
  const current = browser.getCurrent();
  assert.equal(browser.getCurrent(), current);
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
  assert.equal(browser.button.disabled, false);

  await browser.click();
  assert.equal(browser.getCurrent(), null);
  assert.deepEqual(methods(browser), ['GET', 'POST', 'DELETE', 'DELETE']);
});

test('une archive permet de réessayer le statut après une erreur transitoire', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    initialStatus: 'own',
    readOnly: true,
    failStatusTimes: 1,
  });
  await settle();
  assert.equal(browser.button.textContent, 'Réessayer');
  assert.equal(browser.button.disabled, false);

  await browser.click();
  assert.deepEqual(methods(browser), ['GET', 'POST', 'GET', 'POST']);
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
  assert.equal(browser.button.disabled, false);
  await browser.click();
  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.button.textContent, 'Archive en lecture seule');
});

test('un nouveau conflit après archivage ne révoque pas le navigateur', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/shared',
    initialStatus: 'own',
  });
  await settle();
  browser.setServerStatus('conflict');
  const current = browser.getCurrent();

  await browser.click();
  assert.equal(current.unsubscribed, false);
  assert.equal(browser.getCurrent(), current);
  assert.equal(browser.button.disabled, true);
  assert.match(browser.message.textContent, /Propriété non confirmée/);
});

test('une ancienne clé VAPID est remplacée uniquement après confirmation de propriété', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/old',
    initialKey: Uint8Array.from([1, 2, 3]),
    initialStatus: 'own',
  });
  await settle();

  assert.deepEqual(methods(browser), ['GET', 'POST', 'DELETE']);
  assert.equal(browser.requests[2].body.endpoint, 'https://push.test/old');
  assert.equal(browser.getCurrent(), null);
  assert.equal(browser.button.textContent, 'Activer les notifications');

  await browser.click();
  assert.equal(browser.subscriptions.length, 1);
  assert.deepEqual([...browser.subscriptions[0].options.applicationServerKey], [...keyBytes()]);
});

test('une ancienne clé sans preuve de propriété ne provoque jamais un unsubscribe', async () => {
  for (const initialStatus of ['none', 'conflict']) {
    const browser = createBrowser({
      initialEndpoint: 'https://push.test/old',
      initialKey: Uint8Array.from([1, 2, 3]),
      initialStatus,
    });
    await settle();

    assert.deepEqual(methods(browser), ['GET', 'POST']);
    assert.equal(browser.getCurrent().unsubscribed, false);
    assert.equal(browser.button.disabled, true);
    assert.match(browser.message.textContent, /autre profil de navigateur/);
    await browser.click();
    assert.deepEqual(methods(browser), ['GET', 'POST']);
  }
});

test('un conflit de propriété bloque toute association et tout unsubscribe', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/shared',
    initialStatus: 'conflict',
  });
  await settle();

  assert.deepEqual(methods(browser), ['GET', 'POST']);
  assert.equal(browser.getCurrent().unsubscribed, false);
  assert.equal(browser.button.disabled, true);
  assert.match(browser.message.textContent, /autre profil de navigateur/);
});

test('le bouton réessaie l’initialisation après un échec du statut', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/existing',
    initialStatus: 'none',
    failStatusTimes: 1,
  });
  await settle();
  assert.equal(browser.button.textContent, 'Réessayer');
  assert.equal(browser.message.textContent, 'Échec test');

  await browser.click();
  assert.deepEqual(methods(browser), ['GET', 'POST', 'GET', 'POST']);
  assert.equal(browser.button.textContent, 'Activer les notifications');
  await browser.click();
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
});

test('un échec de PUT ne désabonne jamais automatiquement le navigateur', async () => {
  const browser = createBrowser({ failPutTimes: 1 });
  await settle();
  await browser.click();

  assert.equal(browser.getCurrent().endpoint, 'https://push.test/new');
  assert.equal(browser.subscriptions[0].subscription.unsubscribed, false);
  assert.equal(browser.message.textContent, 'Échec test');
  assert.equal(browser.button.textContent, 'Activer les notifications');

  await browser.click();
  assert.equal(browser.getCurrent().endpoint, 'https://push.test/new');
  assert.equal(browser.button.textContent, 'Désactiver les notifications');
});

test('un conflit au PUT conserve l’abonnement local sans unsubscribe', async () => {
  const browser = createBrowser({
    initialEndpoint: 'https://push.test/shared',
    initialStatus: 'none',
    putConflict: true,
  });
  await settle();
  await browser.click();

  assert.deepEqual(methods(browser), ['GET', 'POST', 'PUT']);
  assert.equal(browser.getCurrent().unsubscribed, false);
  assert.equal(browser.button.disabled, true);
  assert.equal(browser.message.textContent, 'Conflit propriétaire');
});

test('Safari iPhone hors écran d’accueil affiche les instructions sans initialiser push', async () => {
  const browser = createBrowser({ ios: true, pushAPIs: false });
  await settle();

  assert.equal(browser.panel.hidden, false);
  assert.equal(browser.button.hidden, true);
  assert.equal(browser.button.disabled, true);
  assert.match(browser.message.textContent, /iOS\/iPadOS 16\.4/);
  assert.match(browser.message.textContent, /Partager/);
  assert.match(browser.message.textContent, /Sur l’écran d’accueil/);
  assert.match(browser.message.textContent, /Ajouter/);
  assert.deepEqual(methods(browser), ['GET']);
  assert.equal(browser.getRegisterCalls(), 0);

  await browser.click();
  assert.deepEqual(methods(browser), ['GET']);
});

test('un iPad qui se présente comme un Mac reçoit aussi les instructions', async () => {
  const browser = createBrowser({ desktopIPad: true, pushAPIs: false });
  await settle();

  assert.equal(browser.panel.hidden, false);
  assert.equal(browser.button.hidden, true);
  assert.match(browser.message.textContent, /Sur l’écran d’accueil/);
  assert.equal(browser.getRegisterCalls(), 0);
});

for (const [name, options] of [
  ['notifications désactivées', { configEnabled: false }],
  ['archive en lecture seule', { readOnly: true }],
]) {
  test(`le fallback iOS reste masqué si ${name} côté serveur`, async () => {
    const browser = createBrowser({ ios: true, pushAPIs: false, ...options });
    await settle();

    assert.equal(browser.panel.hidden, true);
    assert.deepEqual(methods(browser), ['GET']);
    assert.equal(browser.getRegisterCalls(), 0);
  });
}

test('une web app iOS déjà ouverte depuis l’écran d’accueil garde le bouton push', async () => {
  const browser = createBrowser({ ios: true, standalone: true });
  await settle();

  assert.equal(browser.panel.hidden, false);
  assert.equal(browser.button.hidden, false);
  assert.equal(browser.button.textContent, 'Activer les notifications');
  assert.equal(browser.getRegisterCalls(), 1);
  assert.deepEqual(methods(browser), ['GET']);
});

test('le fallback iOS ne propose pas l’installation hors contexte sécurisé', async () => {
  const browser = createBrowser({ ios: true, pushAPIs: false, secureContext: false });
  await settle();

  assert.equal(browser.panel.hidden, true);
  assert.deepEqual(methods(browser), []);
  assert.equal(browser.getRegisterCalls(), 0);
});

test('un navigateur non iOS sans API push reste masqué sans erreur', async () => {
  const browser = createBrowser({ pushAPIs: false });
  await settle();

  assert.equal(browser.panel.hidden, true);
  assert.deepEqual(methods(browser), []);
  browser.emitStop();
  await browser.click();
  assert.deepEqual(methods(browser), []);
});

test('l’archivage masque les instructions iOS déjà affichées', async () => {
  const browser = createBrowser({ ios: true, pushAPIs: false });
  await settle();
  assert.equal(browser.panel.hidden, false);

  browser.emitStop();
  assert.equal(browser.panel.hidden, true);
  await browser.click();
  assert.deepEqual(methods(browser), ['GET']);
});
