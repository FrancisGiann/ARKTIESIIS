'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanItems, normalizeReview, TransfereeAcademicReviewError } = require('../src/services/transfereeAcademicReviewService');

const itemKey = 'a3d8e56f-50be-4c7e-83cc-27e5596f8971';

test('transferee review records official outcomes separately from marks and rejects guessed results', () => {
  const parsed = cleanItems([
    { sourceItemKey: itemKey, subjectName: 'Mathematics', finalGrade: '78', result: 'unresolved' }
  ]);
  assert.equal(parsed[0].finalGrade, '78');
  assert.equal(parsed[0].resultOutcome, 'unresolved');
  assert.equal(parsed[0].resultBasis, null);

  assert.throws(() => cleanItems([
    { sourceItemKey: itemKey, subjectName: 'Mathematics', finalGrade: '78', result: 'official_record:failed:extra' }
  ]), TransfereeAcademicReviewError);
  const registrarJudgment = cleanItems([
    { sourceItemKey: itemKey, subjectName: 'Mathematics', result: 'registrar_judgment:failed' }
  ]);
  assert.equal(registrarJudgment[0].resultBasis, 'registrar_judgment');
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
