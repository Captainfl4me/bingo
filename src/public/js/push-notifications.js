'use strict';

(() => {
  const panel = document.querySelector('[data-push-notifications]');
  if (!panel) return;
  const pushCapabilities = Boolean(
    window.isSecureContext
    && ('serviceWorker' in navigator)
    && ('PushManager' in window)
    && ('Notification' in window)
  );

  const button = panel.querySelector('[data-push-toggle]');
  const message = panel.querySelector('[data-push-message]');
  let registration = null;
  let subscription = null;
  let applicationServerKey = null;
  let busy = false;
  let initialized = false;
  let owned = false;
  let ownerConflict = false;
  let readOnly = false;
  let iosInstructions = false;

  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent || '')
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function isStandalone() {
    return navigator.standalone === true
      || (typeof window.matchMedia === 'function'
        && window.matchMedia('(display-mode: standalone)').matches);
  }

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: {
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload || !payload.ok) {
      const error = new Error(payload?.error?.message || 'Le service de notifications est indisponible.');
      error.code = payload?.error?.code;
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  function decodePublicKey(value) {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    const decoded = window.atob(padded);
    return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  }

  function hasCurrentKey(current) {
    const actual = current.options && current.options.applicationServerKey;
    if (!actual) return false;
    const bytes = new Uint8Array(actual);
    return bytes.length === applicationServerKey.length
      && bytes.every((value, index) => value === applicationServerKey[index]);
  }

  function activationUnavailable() {
    return !owned && (
      Notification.permission === 'denied'
      || ownerConflict
      || readOnly
    );
  }

  function setBusy(value) {
    busy = value;
    // Pendant une initialisation en échec, « Réessayer » doit rester accessible
    // sur une archive pour rétablir la preuve de propriété et permettre DELETE.
    button.disabled = busy || ownerConflict || (initialized && activationUnavailable());
  }

  function render() {
    if (!pushCapabilities || iosInstructions) return;
    const denied = Notification.permission === 'denied';
    button.textContent = owned
      ? 'Désactiver les notifications'
      : readOnly ? 'Archive en lecture seule' : 'Activer les notifications';
    button.disabled = busy || activationUnavailable();
    if (ownerConflict) {
      message.textContent = 'Cet abonnement ne peut pas être associé à ce lien sans risque. Utilise un autre profil de navigateur ou réinitialise les notifications dans les réglages du navigateur.';
    } else if (readOnly && !owned) {
      message.textContent = 'Cette archive est en lecture seule. Les notifications ne peuvent plus être activées.';
    } else if (denied) {
      message.textContent = 'Les notifications sont bloquées dans les réglages de ce navigateur.';
    } else if (owned) {
      message.textContent = 'Les notifications sont activées pour cette identité sur cet appareil.';
    } else if (subscription) {
      message.textContent = 'Confirme l’activation pour associer cet appareil à ce lien.';
    } else {
      message.textContent = 'Recevez les nouveautés même lorsque cette page est fermée.';
    }
  }

  async function getSubscriptionStatus() {
    const payload = await api(panel.dataset.statusUrl, {
      method: 'POST',
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    });
    return payload.status;
  }

  async function saveSubscription() {
    await api(panel.dataset.subscriptionUrl, {
      method: 'PUT',
      body: JSON.stringify(subscription.toJSON()),
    });
  }

  async function enable() {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return;
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
    }
    // En cas d’échec, on conserve l’abonnement local : il pourrait appartenir
    // à une autre identité et il ne faut jamais le désabonner automatiquement.
    await saveSubscription();
    owned = true;
    ownerConflict = false;
  }

  async function disable() {
    if (!owned || !subscription) {
      throw new Error('La propriété de cet abonnement n’est pas confirmée.');
    }
    const current = subscription;
    try {
      await api(panel.dataset.subscriptionUrl, {
        method: 'DELETE',
        body: JSON.stringify({ endpoint: current.endpoint }),
      });
    } catch (error) {
      // La purge après archivage a pu déjà supprimer la copie serveur. Comme
      // owned est confirmé, on peut alors révoquer aussi l’abonnement local.
      if (error.code !== 'push_subscription_not_found') throw error;
    }
    // Si le navigateur refuse l’unsubscribe, on conserve owned et subscription
    // pour permettre un nouvel essai au lieu d’afficher une fausse désactivation.
    const unsubscribed = await current.unsubscribe();
    if (!unsubscribed) {
      const remaining = await registration.pushManager.getSubscription();
      if (remaining) {
        subscription = remaining;
        // Un éventuel nouvel endpoint n’hérite pas de la preuve de propriété
        // de l’ancien ; seul le même abonnement peut être réessayé directement.
        owned = remaining.endpoint === current.endpoint && owned;
        throw new Error('Le navigateur n’a pas confirmé la désactivation. Réessayez.');
      }
    }
    subscription = null;
    owned = false;
  }

  async function initializeIOSHelp() {
    try {
      const config = await api(panel.dataset.configUrl);
      if (!config.enabled || config.readOnly || readOnly) {
        panel.hidden = true;
        return;
      }
      readOnly = false;
      iosInstructions = true;
      panel.hidden = false;
      button.hidden = true;
      button.disabled = true;
      message.textContent = 'Sur iPhone ou iPad (iOS/iPadOS 16.4 ou plus récent), ajoute d’abord ce site à l’écran d’accueil : dans Safari, touche « Partager » (le carré avec une flèche), choisis « Sur l’écran d’accueil », puis « Ajouter ». Ouvre ensuite le site depuis son icône sur l’écran d’accueil pour activer les notifications.';
    } catch {
      panel.hidden = true;
    }
  }

  async function initialize() {
    iosInstructions = false;
    button.hidden = false;
    initialized = false;
    owned = false;
    ownerConflict = false;
    setBusy(true);
    try {
      const config = await api(panel.dataset.configUrl);
      readOnly = Boolean(config.readOnly);
      if (!config.enabled) {
        panel.hidden = true;
        return;
      }
      applicationServerKey = decodePublicKey(config.publicKey);
      await navigator.serviceWorker.register('/sw.js');
      registration = await navigator.serviceWorker.ready;
      panel.hidden = false;
      subscription = await registration.pushManager.getSubscription();

      if (subscription) {
        const status = await getSubscriptionStatus();
        if (status === 'conflict') {
          ownerConflict = true;
        } else if (!hasCurrentKey(subscription)) {
          if (status === 'own') {
            owned = true;
            await disable();
          } else {
            // Sans preuve de propriété, une rotation ne doit pas désabonner
            // un endpoint qui pourrait appartenir à une autre identité.
            ownerConflict = true;
          }
        } else if (status === 'own') {
          owned = true;
        }
      }

      initialized = true;
      render();
    } catch (error) {
      if (error.code === 'push_subscription_owner_conflict') {
        owned = false;
        ownerConflict = true;
      }
      const retryDisable = Boolean(owned && subscription && !ownerConflict);
      initialized = retryDisable;
      if (!retryDisable) owned = false;
      panel.hidden = false;
      button.textContent = retryDisable ? 'Désactiver les notifications' : 'Réessayer';
      button.disabled = false;
      message.textContent = error.message || 'Les notifications ne peuvent pas être initialisées.';
    } finally {
      busy = false;
      if (registration) setBusy(false);
    }
  }

  document.addEventListener('bingo:stop', () => {
    readOnly = true;
    if (iosInstructions) {
      panel.hidden = true;
      return;
    }
    if (!pushCapabilities) return;
    render();
  });

  button.addEventListener('click', async () => {
    if (!pushCapabilities || iosInstructions || busy || ownerConflict) return;
    if (!initialized) {
      await initialize();
      return;
    }
    if (activationUnavailable()) return;

    setBusy(true);
    try {
      if (owned) {
        await disable();
      } else {
        await enable();
      }
      render();
    } catch (error) {
      if (error.code === 'push_subscription_owner_conflict') {
        owned = false;
        ownerConflict = true;
      } else if (error.code === 'push_subscription_not_found') {
        owned = false;
      } else if (error.code === 'game_archived') {
        readOnly = true;
      }
      render();
      message.textContent = error.message || 'La modification des notifications a échoué.';
    } finally {
      setBusy(false);
    }
  });

  if (window.isSecureContext && isIOS() && !isStandalone()) {
    initializeIOSHelp();
  } else if (pushCapabilities) {
    initialize();
  } else {
    panel.hidden = true;
  }
})();
