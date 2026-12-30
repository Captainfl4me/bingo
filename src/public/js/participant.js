'use strict';

(() => {
  document.documentElement.classList.add('js');
  const game = document.querySelector('[data-game]');
  if (!game) return;

  const participantId = Number(game.dataset.participantId);
  const stateUrl = game.dataset.stateUrl;
  const status = document.querySelector('#sync-status');
  const statusMessage = status.querySelector('[data-sync-message]');
  const refreshButton = document.querySelector('#refresh-game');
  const forms = [...game.querySelectorAll('[data-cell-form]')];
  const colorForm = document.querySelector('[data-color-form]');
  const colorInput = document.querySelector('[data-color-input]');
  const currentAvatar = document.querySelector('[data-current-avatar]');
  const lifetimeController = new AbortController();
  let currentVersion = Number(game.dataset.version);
  let refreshPromise = null;
  let stopped = false;
  let reloadRequested = false;
  const animatedLines = new Set();
  let bingoBannerTimeout = null;

  function setStatus(message, isError = false) {
    statusMessage.textContent = message;
    status.classList.toggle('is-error', isError);
  }

  function disableControls() {
    forms.forEach((form) => { form.querySelector('button').disabled = true; });
    if (refreshButton) refreshButton.disabled = true;
    if (colorForm) {
      colorForm.querySelector('button').disabled = true;
      colorInput.disabled = true;
    }
  }

  function stop(message, isError = true) {
    if (stopped || reloadRequested) return;
    stopped = true;
    setStatus(message, isError);
    disableControls();
    lifetimeController.abort();
    document.dispatchEvent(new Event('bingo:stop'));
  }

  function requestReload() {
    if (stopped || reloadRequested) return;
    reloadRequested = true;
    setStatus('La grille a changé — rechargement…');
    disableControls();
    window.location.reload();
  }

  async function fetchWithTimeout(url, options = {}) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    const abort = () => controller.abort();
    if (lifetimeController.signal.aborted) {
      controller.abort();
    } else {
      lifetimeController.signal.addEventListener('abort', abort, { once: true });
    }

    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      window.clearTimeout(timeout);
      lifetimeController.signal.removeEventListener('abort', abort);
    }
  }

  function createMark(player, withLabel = false) {
    const mark = document.createElement('span');
    mark.className = 'player-mark';
    mark.style.setProperty('--mark-color', player.color);
    mark.style.setProperty('--mark-text', player.textColor);
    mark.textContent = player.initial;
    if (withLabel) {
      mark.title = player.name;
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', `Coché par ${player.name}`);
    } else {
      mark.setAttribute('aria-hidden', 'true');
    }
    return mark;
  }

  function createLegendItem(player) {
    const item = document.createElement('li');
    item.className = 'player-legend__item';
    item.classList.toggle('is-current', player.id === participantId);
    item.append(createMark(player));

    const name = document.createElement('span');
    name.textContent = player.name;
    item.append(name);

    if (player.id === participantId) {
      const you = document.createElement('small');
      you.textContent = 'Vous';
      item.append(you);
    }
    return item;
  }

  function lineKey(line) {
    return `${line.type}:${line.index}`;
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
        lines.push({ type: 'row', index: row, cellIds: positions.map((pos) => byPosition.get(pos).id) });
      }
    }

    for (let col = 0; col < gridSize; col += 1) {
      const positions = [];
      for (let row = 0; row < gridSize; row += 1) {
        positions.push(row * gridSize + col + 1);
      }
      if (isComplete(positions)) {
        lines.push({ type: 'col', index: col, cellIds: positions.map((pos) => byPosition.get(pos).id) });
      }
    }

    const diag1 = [];
    const diag2 = [];
    for (let i = 0; i < gridSize; i += 1) {
      diag1.push(i * gridSize + i + 1);
      diag2.push(i * gridSize + (gridSize - 1 - i) + 1);
    }
    if (isComplete(diag1)) {
      lines.push({ type: 'diag', index: 0, cellIds: diag1.map((pos) => byPosition.get(pos).id) });
    }
    if (isComplete(diag2)) {
      lines.push({ type: 'diag', index: 1, cellIds: diag2.map((pos) => byPosition.get(pos).id) });
    }

    return lines;
  }

  const CONFETTI_COLORS = ['#f59e0b', '#ef4444', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#fbbf24'];

  function launchConfettis() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const container = document.createElement('div');
    container.className = 'confetti-container';
    container.setAttribute('aria-hidden', 'true');
    const count = 90;
    for (let i = 0; i < count; i += 1) {
      const confetti = document.createElement('span');
      confetti.className = 'confetti';
      confetti.style.setProperty('--confetti-left', `${Math.random() * 100}%`);
      confetti.style.setProperty('--confetti-color', CONFETTI_COLORS[i % CONFETTI_COLORS.length]);
      confetti.style.setProperty('--confetti-delay', `${Math.random() * 0.5}s`);
      confetti.style.setProperty('--confetti-duration', `${2.5 + Math.random() * 2}s`);
      confetti.style.setProperty('--confetti-size', `${6 + Math.random() * 8}px`);
      confetti.style.setProperty('--confetti-drift', `${(Math.random() - 0.5) * 200}px`);
      confetti.style.setProperty('--confetti-rotation', `${Math.random() * 720 - 360}deg`);
      container.append(confetti);
    }
    document.body.append(container);
    window.setTimeout(() => container.remove(), 5000);
  }

  function showBingoBanner() {
    let banner = document.querySelector('[data-bingo-banner]');
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'bingo-banner';
      banner.setAttribute('role', 'status');
      banner.setAttribute('aria-live', 'polite');
      banner.dataset.bingoBanner = 'true';
      banner.textContent = '🎉 Bingo ! Une ligne est complétée.';
      game.prepend(banner);
    }
    banner.classList.add('is-visible');
    launchConfettis();
    if (bingoBannerTimeout) window.clearTimeout(bingoBannerTimeout);
    bingoBannerTimeout = window.setTimeout(() => {
      banner.classList.remove('is-visible');
    }, 5000);
  }

  function updateWinningLines(lines) {
    const currentKeys = new Set(lines.map(lineKey));
    const winningCellIds = new Set(lines.flatMap((line) => line.cellIds));

    for (const form of forms) {
      const button = form.querySelector('[data-cell-button]');
      if (!button) continue;
      button.classList.toggle('bingo-cell--winning', winningCellIds.has(Number(form.dataset.cellId)));
    }

    for (const key of [...animatedLines]) {
      if (!currentKeys.has(key)) animatedLines.delete(key);
    }
    const newLines = lines.filter((line) => !animatedLines.has(lineKey(line)));
    for (const line of newLines) {
      animatedLines.add(lineKey(line));
    }
    if (newLines.length > 0) showBingoBanner();
  }

  function celebrateInitialLines() {
    const gridSize = Number(game.dataset.gridSize);
    const cells = forms.map((form, index) => ({
      id: Number(form.dataset.cellId),
      position: index + 1,
      marks: [...form.querySelector('[data-cell-marks]').children],
    }));
    updateWinningLines(detectCompletedLines(cells, gridSize));
  }

  function renderState(state) {
    if (stopped || reloadRequested || !state || state.version < currentVersion) return;
    const cellIds = forms.map((form) => String(form.dataset.cellId));
    const nextCellIds = state.cells.map((cell) => String(cell.id));
    const cellsChanged = cellIds.length !== nextCellIds.length
      || nextCellIds.some((id, index) => id !== cellIds[index]);
    if ((state.gridSize && state.gridSize !== Number(game.dataset.gridSize)) || cellsChanged) {
      requestReload();
      return;
    }

    document.querySelector('[data-game-title]').textContent = state.title;
    document.title = `${state.title} · Bingo partagé`;
    const me = state.participants.find((player) => player.id === participantId);
    if (me) {
      if (currentAvatar) {
        currentAvatar.style.setProperty('--avatar-color', me.color);
        currentAvatar.style.setProperty('--avatar-text', me.textColor);
      }
      if (colorInput && document.activeElement !== colorInput) {
        colorInput.value = me.color;
      }
    }
    for (const cell of state.cells) {
      const form = game.querySelector(`[data-cell-form][data-cell-id="${cell.id}"]`);
      if (!form) continue;
      const button = form.querySelector('[data-cell-button]');
      const isOwn = cell.marks.some((mark) => mark.id === participantId);
      if (me) button.style.setProperty('--own-color', me.color);
      button.classList.toggle('is-own', isOwn);
      button.setAttribute('aria-pressed', String(isOwn));
      button.setAttribute('aria-label', `${cell.label}${isOwn ? ' — coché par vous' : ''}`);
      const markedInput = form.querySelector('input[name="marked"]');
      if (markedInput) markedInput.value = String(!isOwn);

      const label = form.querySelector('[data-cell-label]');
      label.textContent = cell.label;
      label.title = cell.label;
      form.querySelector('[data-cell-marks]').replaceChildren(
        ...cell.marks.map((player) => createMark(player, true)),
      );
    }

    game.querySelector('[data-player-legend]').replaceChildren(
      ...state.participants.map((player) => createLegendItem(player)),
    );
    game.querySelector('[data-participant-count]').textContent = String(state.participants.length);

    const gridSize = Number(game.dataset.gridSize);
    const currentLines = Array.isArray(state.completedLines)
      ? state.completedLines
      : detectCompletedLines(state.cells, gridSize);
    updateWinningLines(currentLines);

    currentVersion = state.version;
    game.dataset.version = String(state.version);
    if (state.status === 'archived') {
      game.dataset.readonly = 'true';
      game.dataset.snapshotId = String(state.snapshotId || '');
      stop('Partie terminée — consultation en lecture seule.', false);
    } else {
      setStatus('Grille à jour');
    }
  }

  async function fetchState() {
    const response = await fetchWithTimeout(stateUrl, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (response.status === 404) {
      const payload = await response.json().catch(() => null);
      if (payload?.error?.code === 'cell_not_found') {
        requestReload();
      } else {
        stop('Ce lien participant n’est plus valide.');
      }
      throw new Error('Lien ou grille invalide');
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
  }

  async function refresh() {
    if (refreshPromise || stopped || reloadRequested) return refreshPromise;
    refreshPromise = (async () => {
      try {
        const state = await fetchState();
        if (stopped || reloadRequested) return;
        if (state.version > currentVersion || state.status === 'archived') {
          renderState(state);
        } else {
          setStatus('Grille à jour');
        }
      } catch (error) {
        if (!stopped && !reloadRequested) {
          setStatus('Connexion interrompue — nouvelle tentative…', true);
        }
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  async function saveMark(form) {
    if (stopped || reloadRequested) return;
    const button = form.querySelector('[data-cell-button]');
    const marked = form.querySelector('input[name="marked"]').value === 'true';
    button.disabled = true;
    try {
      const response = await fetchWithTimeout(form.action, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: new URLSearchParams({ marked: String(marked) }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const payload = await response.json().catch(() => null);
      if (stopped || reloadRequested) return;
      if (response.status === 404) {
        if (payload?.error?.code === 'cell_not_found') {
          requestReload();
        } else {
          stop('Ce lien ou cette grille n’est plus valide.');
        }
        return;
      }
      if (payload?.error?.code === 'game_archived') {
        stop('Partie terminée — consultation en lecture seule.', false);
        return;
      }
      if (!response.ok || !payload || !payload.ok) {
        throw new Error(payload?.error?.message || 'Le cochage n’a pas pu être enregistré.');
      }
      renderState(payload.state);
    } catch (error) {
      if (!stopped && !reloadRequested) {
        const message = error.name === 'AbortError'
          ? 'Délai dépassé — réessayez.'
          : error.message || 'Le cochage n’a pas pu être enregistré.';
        setStatus(message, true);
      }
    } finally {
      button.disabled = stopped || reloadRequested;
    }
  }

  async function saveColor() {
    if (stopped || reloadRequested || !colorForm) return;
    const button = colorForm.querySelector('button');
    button.disabled = true;
    try {
      const response = await fetchWithTimeout(colorForm.action, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: new URLSearchParams({ color: colorInput.value }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const payload = await response.json().catch(() => null);
      if (stopped || reloadRequested) return;
      if (response.status === 404) {
        if (payload?.error?.code === 'cell_not_found') {
          requestReload();
        } else {
          stop('Ce lien participant n’est plus valide.');
        }
        return;
      }
      if (payload?.error?.code === 'game_archived') {
        stop('Partie terminée — consultation en lecture seule.', false);
        return;
      }
      if (!response.ok || !payload || !payload.ok) {
        throw new Error(payload?.error?.message || 'La couleur n’a pas pu être enregistrée.');
      }
      renderState(payload.state);
      if (!stopped && !reloadRequested) setStatus('Couleur mise à jour');
    } catch (error) {
      if (!stopped && !reloadRequested) {
        const message = error.name === 'AbortError'
          ? 'Délai dépassé — réessayez.'
          : error.message || 'La couleur n’a pas pu être enregistrée.';
        setStatus(message, true);
      }
    } finally {
      button.disabled = stopped || reloadRequested;
    }
  }

  if (game.dataset.readonly === 'true') {
    stop('Archive en lecture seule.', false);
    return;
  }

  celebrateInitialLines();

  forms.forEach((form) => {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      saveMark(form);
    });
  });

  if (colorForm) {
    colorForm.addEventListener('submit', (event) => {
      event.preventDefault();
      saveColor();
    });
  }

  if (refreshButton) {
    refreshButton.addEventListener('click', refresh);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  window.setInterval(() => {
    if (!document.hidden && !stopped && !reloadRequested) refresh();
  }, 2500);
})();
