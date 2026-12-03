'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function option(value, label) {
  return { value, textContent: label, dataset: {}, disabled: false };
}

function makeFixture() {
  const options = [
    option('', 'Choose result'),
    option('official_record:passed', 'Passed'), option('official_record:failed', 'Failed'),
    option('official_record:incomplete', 'Incomplete'), option('official_record:withdrawn', 'Withdrawn'),
    option('registrar_judgment:passed', 'Passed'), option('registrar_judgment:failed', 'Failed'),
    option('registrar_judgment:incomplete', 'Incomplete'), option('registrar_judgment:withdrawn', 'Withdrawn'),
    option('unresolved', 'Unresolved')
  ];
  const result = {
    value: 'unresolved', dataset: {}, options,
    matches: (selector) => selector === '[data-result]',
    querySelectorAll(selector) { return selector === 'option' ? options : []; },
    get selectedOptions() { return options.filter((item) => item.value === this.value); }
  };
  const grade = { value: '90', matches: (selector) => selector === '[name="finalGrade"]' };
  const gradeStatus = { textContent: '' };
  const details = { hidden: false, open: false };
  const action = { value: '' };
  const retake = { hidden: false };
  const noAction = { hidden: false };
  const number = { textContent: '' };
  const remove = { hidden: false, setAttribute() {} };
  const row = {
    querySelector(selector) {
      return ({
        '[data-result]': result,
        '[name="finalGrade"]': grade,
        '[data-grade-outcome]': gradeStatus,
        '[data-next-step]': details,
        '[data-next-action]': action,
        '[data-retake-term]': retake,
        '[data-no-action-reason]': noAction,
        '[data-row-number]': number,
        '[data-remove-subject]': remove
      })[selector] || null;
    }
  };
  const handlers = {};
  const list = {
    querySelectorAll(selector) { return selector === '[data-review-item]' ? [row] : []; },
    addEventListener(name, callback) { handlers[name] = callback; }
  };
  const form = {
    querySelector(selector) {
      if (selector === '[data-review-items]') return list;
      return null;
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '../public/js/transferee-academic-review.js'), 'utf8');
  vm.runInNewContext(source, { document: { querySelector: () => form } });
  return { grade, gradeStatus, handlers, result };
}

test('browser result follows percentage edits and clears auto result for a text mark', () => {
  const fixture = makeFixture();
  assert.equal(fixture.result.value, 'registrar_judgment:passed');
  assert.match(fixture.gradeStatus.textContent, /90%.*Passed automatically/);

  fixture.grade.value = '3/5';
  fixture.handlers.input({ target: fixture.grade });
  assert.equal(fixture.result.value, '', 'an auto-filled result clears when the mark becomes nonpercentage text');
  assert.match(fixture.gradeStatus.textContent, /text mark/);

  fixture.result.value = 'official_record:passed';
  fixture.handlers.change({ target: fixture.result });
  assert.equal(fixture.result.value, 'official_record:passed', 'manual results remain available for a text grading scale');

  fixture.grade.value = '92';
  fixture.handlers.input({ target: fixture.grade });
  assert.equal(fixture.result.value, 'registrar_judgment:passed');
  fixture.result.value = 'official_record:incomplete';
  fixture.handlers.change({ target: fixture.result });
  assert.equal(fixture.result.value, 'official_record:incomplete', 'an explicit official special result remains selected');
});
