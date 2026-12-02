(() => {
  const form = document.querySelector('[data-transferee-review-form]');
  const list = form?.querySelector('[data-review-items]');
  if (!form || !list) return;

  const actionable = (value) => /^(official_record|registrar_judgment):(failed|incomplete|withdrawn)$/.test(value || '');
  const updateRows = () => {
    for (const [index, row] of [...list.querySelectorAll('[data-review-item]')].entries()) {
      const result = row.querySelector('[data-result]');
      const details = row.querySelector('[data-next-step]');
      const action = row.querySelector('[data-next-action]');
      const retake = row.querySelector('[data-retake-term]');
      const noAction = row.querySelector('[data-no-action-reason]');
      const number = row.querySelector('[data-row-number]');
      if (number) number.textContent = String(index + 1);
      if (details) {
        const showNextStep = actionable(result?.value);
        details.hidden = !showNextStep;
        if (showNextStep) details.open = true;
        else details.open = false;
      }
      if (retake) retake.hidden = action?.value !== 'retake';
      if (noAction) noAction.hidden = action?.value !== 'no_further_action';
    }
  };

  function newKey() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (character) => {
      const random = Math.random() * 16 | 0;
      return (character === 'x' ? random : (random & 0x3 | 0x8)).toString(16);
    });
  }

  function addRow() {
    const rows = [...list.querySelectorAll('[data-review-item]')];
    const template = rows[rows.length - 1];
    if (!template) return;
    const row = template.cloneNode(true);
    row.querySelectorAll('input, select').forEach((control) => {
      if (control.name === 'sourceItemKey') control.value = newKey();
      else control.value = '';
    });
    row.querySelectorAll('[id]').forEach((element) => {
      const match = element.id.match(/^(.*?)-\d+$/);
      if (match) element.id = `${match[1]}-${rows.length}`;
    });
    row.querySelectorAll('label[for]').forEach((label) => {
      const match = label.htmlFor.match(/^(.*?)-\d+$/);
      if (match) label.htmlFor = `${match[1]}-${rows.length}`;
    });
    const next = row.querySelector('[data-next-step]');
    if (next) { next.hidden = true; next.open = false; }
    row.querySelector('[data-retake-term]')?.setAttribute('hidden', '');
    row.querySelector('[data-no-action-reason]')?.setAttribute('hidden', '');
    list.append(row);
    updateRows();
    row.querySelector('[data-subject]')?.focus();
  }

  const addSubject = form.querySelector('[data-add-subject]');
  if (addSubject) {
    addSubject.hidden = false;
    addSubject.addEventListener('click', addRow);
  }
  list.addEventListener('change', (event) => {
    if (event.target.matches('[data-result], [data-next-action]')) updateRows();
  });
  updateRows();
})();
