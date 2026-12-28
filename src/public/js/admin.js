'use strict';

document.documentElement.classList.add('js');

const copyStatus = document.querySelector('#copy-status');

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.className = 'sr-only';
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  if (!copied) {
    throw new Error('Copie impossible');
  }
}

function announce(message) {
  if (copyStatus) {
    copyStatus.textContent = message;
  }
}

function showCopied(button, message) {
  const original = button.dataset.originalLabel || button.textContent;
  button.dataset.originalLabel = original;
  button.textContent = 'Copié !';
  announce(message);
  window.setTimeout(() => {
    button.textContent = original;
  }, 1800);
}

document.querySelectorAll('[data-copy-target]').forEach((button) => {
  button.addEventListener('click', async () => {
    const input = document.getElementById(button.dataset.copyTarget);
    if (!input) return;
    try {
      await copyText(input.value);
      showCopied(button, 'Lien personnel copié.');
    } catch {
      input.focus();
      input.select();
      announce('Copie automatique impossible. Sélectionnez le lien puis copiez-le manuellement.');
    }
  });
});

const copyAllButton = document.querySelector('[data-copy-all]');
if (copyAllButton) {
  copyAllButton.addEventListener('click', async () => {
    const links = [...document.querySelectorAll('[data-copy-input]')].map((input) => input.value);
    try {
      await copyText(links.join('\n'));
      showCopied(copyAllButton, `${links.length} liens copiés.`);
    } catch {
      announce('Copie automatique impossible. Copiez les liens un par un.');
    }
  });
}

document.querySelectorAll('form[data-confirm]').forEach((form) => {
  form.addEventListener('submit', (event) => {
    if (!window.confirm(form.dataset.confirm)) {
      event.preventDefault();
    }
  });
});

document.querySelectorAll('form[data-grid-size-form]').forEach((form) => {
  form.addEventListener('submit', (event) => {
    const select = form.querySelector('[name="size"]');
    const nextSize = Number(select?.value);
    const currentSize = Number(form.dataset.currentSize);
    if (Number.isInteger(nextSize) && nextSize < currentSize) {
      if (!window.confirm(form.dataset.confirmShrink)) event.preventDefault();
    }
  });
});
