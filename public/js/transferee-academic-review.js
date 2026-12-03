(() => {
  const MAX_REVIEW_ITEMS = 60;
  const form = document.querySelector('[data-transferee-review-form]');
  const list = form?.querySelector('[data-review-items]');
  if (!form || !list) return;

  const actionable = (value) => /^(official_record|registrar_judgment):(failed|incomplete|withdrawn)$/.test(value || '');
  const specialOutcome = (value) => /^(official_record|registrar_judgment):(incomplete|withdrawn)$/.test(value || '');
  const percentageOutcome = (value) => {
    const grade = String(value || '').trim();
    if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)$/.test(grade)) return null;
    const number = Number(grade);
    if (!Number.isFinite(number) || number < 0 || number > 100) return null;
    return number >= 75 ? 'passed' : 'failed';
  };
  const updateRows = () => {
    for (const [index, row] of [...list.querySelectorAll('[data-review-item]')].entries()) {
      const result = row.querySelector('[data-result]');
      const grade = row.querySelector('[name="finalGrade"]');
      const gradeStatus = row.querySelector('[data-grade-outcome]');
      const details = row.querySelector('[data-next-step]');
      const action = row.querySelector('[data-next-action]');
      const retake = row.querySelector('[data-retake-term]');
      const noAction = row.querySelector('[data-no-action-reason]');
      const number = row.querySelector('[data-row-number]');
      if (number) number.textContent = String(index + 1);
      if (result && grade) {
        const outcome = percentageOutcome(grade.value);
        const preserveSpecial = outcome && specialOutcome(result.value);
        if (outcome && !preserveSpecial) {
          result.value = `registrar_judgment:${outcome}`;
          result.dataset.autoApplied = 'true';
        } else if (!outcome && result.dataset.autoApplied === 'true'
          && /^(official_record|registrar_judgment):(passed|failed)$/.test(result.value)) {
          result.value = '';
          result.dataset.autoApplied = 'false';
        }
        const selectedOption = result.selectedOptions[0];
        for (const option of result.querySelectorAll('option')) {
          if (!option.dataset.originalLabel) option.dataset.originalLabel = option.textContent;
          const ordinaryOutcome = /^(official_record|registrar_judgment):(passed|failed)$/.test(option.value);
          if (outcome && ordinaryOutcome) {
            option.disabled = preserveSpecial || option !== selectedOption;
          } else {
            option.disabled = false;
            option.textContent = option.dataset.originalLabel;
          }
        }
        if (outcome && selectedOption && !preserveSpecial) {
          selectedOption.textContent = outcome === 'passed' ? 'Passed automatically (75% or above)' : 'Failed automatically (below 75%)';
        }
        if (gradeStatus) {
          if (outcome && preserveSpecial) {
            const label = result.value.endsWith(':incomplete') ? 'Incomplete' : 'Withdrawn';
            const source = result.value.startsWith('official_record:') ? 'official' : 'selected';
            gradeStatus.textContent = `${grade.value}% is in the percentage range. The ${source} ${label} result is kept.`;
          } else if (outcome) {
            gradeStatus.textContent = `${grade.value}% sets the result to ${outcome === 'passed' ? 'Passed' : 'Failed'} automatically.`;
          } else if (String(grade.value || '').trim()) {
            const mark = String(grade.value).trim();
            const isNumeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(mark);
            gradeStatus.textContent = isNumeric
              ? 'Numeric percentage grades must be from 0 to 100. Enter another grading format as text, such as 3/5.'
              : 'This is a text mark. Choose the result shown on the official record or use Registrar judgment.';
          } else {
            gradeStatus.textContent = '';
          }
        }
      }
      const remove = row.querySelector('[data-remove-subject]');
      if (remove) {
        remove.hidden = false;
        remove.setAttribute('aria-label', `Remove subject ${index + 1}`);
      }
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

  function addRow({ focus = true } = {}) {
    const rows = [...list.querySelectorAll('[data-review-item]')];
    if (rows.length >= MAX_REVIEW_ITEMS) {
      const status = form.querySelector('[data-starter-subject-status]');
      if (status) status.textContent = `A review can contain up to ${MAX_REVIEW_ITEMS} subjects. Remove a row before adding another.`;
      return null;
    }
    const template = rows[0];
    if (!template) return;
    const row = template.cloneNode(true);
    clearRow(row);
    row.querySelectorAll('[id]').forEach((element) => {
      const match = element.id.match(/^(.*?)-\d+$/);
      if (match) element.id = `${match[1]}-${rows.length}`;
    });
    row.querySelectorAll('label[for]').forEach((label) => {
      const match = label.htmlFor.match(/^(.*?)-\d+$/);
      if (match) label.htmlFor = `${match[1]}-${rows.length}`;
    });
    list.append(row);
    updateRows();
    if (focus) row.querySelector('[data-subject]')?.focus();
    return row;
  }

  function clearRow(row) {
    row.querySelectorAll('input, select').forEach((control) => {
      if (control.name === 'sourceItemKey') control.value = newKey();
      else control.value = '';
    });
    const next = row.querySelector('[data-next-step]');
    if (next) { next.hidden = true; next.open = false; }
    row.querySelector('[data-retake-term]')?.setAttribute('hidden', '');
    row.querySelector('[data-no-action-reason]')?.setAttribute('hidden', '');
  }

  function removeRow(row) {
    const rows = [...list.querySelectorAll('[data-review-item]')];
    if (rows.length <= 1) clearRow(row);
    else row.remove();
    updateRows();
  }

  function hasValues(row) {
    return [...row.querySelectorAll('input:not([name="sourceItemKey"]), select')]
      .some((control) => String(control.value || '').trim());
  }

  function loadStarterSubjects() {
    const sourceGrade = form.querySelector('#transferee-source-grade');
    const starterApi = globalThis.TransfereeSubjectStarters;
    const grade = starterApi?.gradeNumberFrom(sourceGrade?.value || '');
    const status = form.querySelector('[data-starter-subject-status]');
    if (!grade || !starterApi) {
      if (status) status.textContent = 'Enter Grade 10, 11, or 12 as the previous grade level to choose a starter list.';
      return;
    }

    const existingRows = [...list.querySelectorAll('[data-review-item]')];
    const existingNames = existingRows.map((row) => row.querySelector('[data-subject]')?.value || '');
    const missing = starterApi.missingSubjects(grade, existingNames);
    let added = 0;
    let omitted = 0;
    for (const subjectName of missing) {
      let row = [...list.querySelectorAll('[data-review-item]')].find((item) => !hasValues(item));
      if (!row) row = addRow({ focus: false });
      if (!row) { omitted = missing.length - added; break; }
      const subject = row?.querySelector('[data-subject]');
      if (subject) { subject.value = subjectName; added += 1; }
    }
    updateRows();
    if (status) status.textContent = added
      ? `Added ${added} Grade ${grade} demo starter ${added === 1 ? 'subject' : 'subjects'}. Existing rows were kept.${omitted ? ` ${omitted} more could not be added because the ${MAX_REVIEW_ITEMS}-subject limit was reached.` : ''}`
      : missing.length ? `No starter subjects were added because the ${MAX_REVIEW_ITEMS}-subject limit was reached.`
        : 'No new starter subjects were added. Existing rows were kept.';
  }

  const addSubject = form.querySelector('[data-add-subject]');
  if (addSubject) {
    addSubject.hidden = false;
    addSubject.addEventListener('click', addRow);
  }
  list.addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove-subject]');
    if (button) removeRow(button.closest('[data-review-item]'));
  });
  const loadStarters = form.querySelector('[data-load-starter-subjects]');
  const sourceGrade = form.querySelector('#transferee-source-grade');
  if (loadStarters && sourceGrade && globalThis.TransfereeSubjectStarters) {
    const updateStarterButton = () => {
      const grade = globalThis.TransfereeSubjectStarters.gradeNumberFrom(sourceGrade.value);
      loadStarters.hidden = false;
      loadStarters.disabled = !grade;
      loadStarters.textContent = grade ? `Load Grade ${grade} starter subjects` : 'Enter Grade 10, 11, or 12 to load starter subjects';
    };
    updateStarterButton();
    sourceGrade.addEventListener('input', updateStarterButton);
    loadStarters.addEventListener('click', loadStarterSubjects);
  }
  list.addEventListener('change', (event) => {
    if (event.target.matches('[data-result]')) event.target.dataset.autoApplied = 'false';
    if (event.target.matches('[data-result], [data-next-action]')) updateRows();
  });
  list.addEventListener('input', (event) => {
    if (event.target.matches('[name="finalGrade"]')) updateRows();
  });
  updateRows();
})();
