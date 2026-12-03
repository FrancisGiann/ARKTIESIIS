(() => {
  const sectionGroups = [...document.querySelectorAll('[data-copy-section-target]')];
  const states = new Map([
    ['active', 'Existing active assignment will be kept.'],
    ['approved', 'Approved workbook context will be kept.'],
    ['', 'A new assignment may be created; any existing assignment or approved workbook context will stay unchanged.']
  ]);

  for (const select of sectionGroups) {
    const group = select.closest('[data-copy-group]') || select.closest('.teacher-assignment-copy-group');
    const createDetails = group?.querySelector('[data-copy-create-details]');
    const suggestedTarget = select.dataset.suggestedTarget || '';
    const updateStatuses = () => {
      if (createDetails) createDetails.open = select.value === 'create';
      for (const status of group?.querySelectorAll('[data-copy-assignment-status]') || []) {
        if (select.value === 'skip') status.textContent = 'This source section and its assignments will be skipped.';
        else if (select.value === 'create') status.textContent = 'A new assignment may be created for the reviewed section; no destination assignments exist yet.';
        else if (select.value.startsWith('existing:') && select.value === suggestedTarget) {
          status.textContent = states.get(status.dataset.suggestedStatus || '') || states.get('');
        } else if (select.value.startsWith('existing:')) {
          status.textContent = 'Any active assignment or approved workbook for this selected section and subject will be kept; a new assignment is added only if neither exists.';
        } else status.textContent = 'Choose a destination action to preview this row.';
      }
    };
    select.addEventListener('change', updateStatuses);
    updateStatuses();
  }
})();
