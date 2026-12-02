'use strict';

document.addEventListener('DOMContentLoaded', () => {
  if (typeof window.appConfirm !== 'function') return;
  for (const button of document.querySelectorAll('[data-enable-confirmed-delete]')) button.disabled = false;
});
