'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanItems, normalizeReview, TransfereeAcademicReviewError } = require('../src/services/transfereeAcademicReviewService');

const itemKey = 'a3d8e56f-50be-4c7e-83cc-27e5596f8971';

test('percentage grades set the 75-point result in drafts and approval input', () => {
  const parsed = cleanItems([
    { sourceItemKey: itemKey, subjectName: 'Mathematics', finalGrade: '75', result: 'unresolved' }
  ]);
  assert.equal(parsed[0].finalGrade, '75');
  assert.equal(parsed[0].resultOutcome, 'passed');
  assert.equal(parsed[0].resultBasis, 'registrar_judgment');

  const grades = ['74.99', '75', '100', '0'].map((finalGrade, index) => ({
    sourceItemKey: index ? undefined : itemKey,
    subjectName: 'Mathematics', finalGrade, result: 'official_record:passed',
    nextAction: Number(finalGrade) < 75 ? 'retake' : '', targetTermNumber: Number(finalGrade) < 75 ? '1' : ''
  }));
  const outcomes = normalizeReview({ items: grades });
  assert.deepEqual(outcomes.items.map((item) => item.resultOutcome), ['failed', 'passed', 'passed', 'failed']);
  assert.ok(outcomes.items.every((item) => item.resultBasis === 'registrar_judgment'));
  const approvalInput = normalizeReview({ items: [grades[0]] }, { forApproval: true });
  assert.equal(approvalInput.items[0].resultOutcome, 'failed');

  assert.equal(normalizeReview({ items: [{ sourceItemKey: itemKey }] }).items.length, 0, 'blank rows remain safe in drafts');
  assert.throws(() => normalizeReview({ items: [{
    sourceItemKey: itemKey, subjectName: 'Mathematics', finalGrade: '900', result: 'unresolved'
  }] }, { forApproval: true }), /must be from 0 to 100/);
  assert.equal(normalizeReview({ items: [{
    sourceItemKey: itemKey, subjectName: 'Mathematics', finalGrade: '900', result: 'unresolved'
  }] }).items[0].resultOutcome, 'unresolved', 'out-of-range drafts remain editable');

  assert.throws(() => cleanItems([
    { sourceItemKey: itemKey, subjectName: 'Mathematics', finalGrade: '78', result: 'official_record:failed:extra' }
  ]), TransfereeAcademicReviewError);
});

test('explicit Incomplete and Withdrawn stay recorded, while text marks retain manual outcomes', () => {
  const items = cleanItems([
    { sourceItemKey: itemKey, subjectName: 'Science', finalGrade: '62', result: 'official_record:incomplete' },
    { sourceItemKey: undefined, subjectName: 'English', finalGrade: '88', result: 'official_record:withdrawn' },
    { sourceItemKey: undefined, subjectName: 'Mathematics', finalGrade: '3/5', result: 'official_record:passed' },
    { sourceItemKey: undefined, subjectName: 'Arts', finalGrade: 'B+', result: 'registrar_judgment:failed' }
  ]);
  assert.deepEqual(items.map((item) => [item.resultOutcome, item.resultBasis]), [
    ['incomplete', 'official_record'], ['withdrawn', 'official_record'],
    ['passed', 'official_record'], ['failed', 'registrar_judgment']
  ]);
});

test('drafts can retain an incomplete next-step choice while approval requires a term or reason', () => {
  const draft = normalizeReview({ items: [
    { sourceItemKey: itemKey, subjectName: 'Science', finalGrade: '74', result: 'official_record:failed', nextAction: 'retake', targetTermNumber: '' }
  ] });
  assert.equal(draft.items[0].nextAction, 'retake');
  assert.equal(draft.items[0].targetTermNumber, null);
  assert.throws(() => normalizeReview({ items: [
    { sourceItemKey: itemKey, subjectName: 'Science', finalGrade: '74', result: 'official_record:failed', nextAction: 'retake', targetTermNumber: '' }
  ] }, { forApproval: true }), /applicable retake term/);

  const noAction = normalizeReview({ items: [
    { sourceItemKey: itemKey, subjectName: 'Science', finalGrade: '74', result: 'official_record:withdrawn', nextAction: 'no_further_action', noActionReason: '' }
  ] });
  assert.equal(noAction.items[0].nextAction, 'no_further_action');
  assert.equal(noAction.items[0].noActionReason, null);
  assert.throws(() => normalizeReview({ items: [
    { sourceItemKey: itemKey, subjectName: 'Science', finalGrade: '74', result: 'official_record:withdrawn', nextAction: 'no_further_action', noActionReason: '' }
  ] }, { forApproval: true }), /short reason/);
});

test('only Failed, Incomplete, and Withdrawn outcomes accept next-step decisions', () => {
  const normalized = cleanItems([
    { sourceItemKey: itemKey, subjectName: 'English', finalGrade: '85', result: 'official_record:passed', nextAction: 'retake', targetTermNumber: '1' }
  ]);
  assert.equal(normalized[0].nextAction, null, 'stale hidden next-step values are discarded when the result is Passed');
  assert.equal(normalized[0].targetTermNumber, null);
});
