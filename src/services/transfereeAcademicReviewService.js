'use strict';

const crypto = require('node:crypto');
const { getPool: defaultGetPool, sql: defaultSql, isDuplicateKeyError } = require('../config/database');
const { runSerializableTransaction } = require('./transactionRetry');

const ID = /^\d{1,10}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_REVIEW_ITEMS = 60;
const OUTCOMES = new Set(['passed', 'failed', 'incomplete', 'withdrawn', 'unresolved']);
const ACTIONABLE_OUTCOMES = new Set(['failed', 'incomplete', 'withdrawn']);

class TransfereeAcademicReviewError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'TransfereeAcademicReviewError';
    this.status = status;
  }
}

function validId(value, label) {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !ID.test(raw)) throw new TransfereeAcademicReviewError(`Choose a valid ${label}.`);
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) throw new TransfereeAcademicReviewError(`Choose a valid ${label}.`);
  return id;
}

function optionalText(value, label, maxLength, { multiline = false } = {}) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new TransfereeAcademicReviewError(`${label} is invalid.`);
  const result = value.trim();
  const invalid = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (result.length > maxLength || invalid.test(result)) throw new TransfereeAcademicReviewError(`${label} must be ${maxLength} characters or fewer.`);
  return result || null;
}

function positiveVersion(value) {
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 0 || version > 2147483647) {
    throw new TransfereeAcademicReviewError('Reload the academic review before saving.', 409);
  }
  return version;
}

function percentageOutcome(value) {
  if (typeof value !== 'string' || !/^\+?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const grade = Number(value);
  if (!Number.isFinite(grade) || grade < 0 || grade > 100) return null;
  return grade >= 75 ? 'passed' : 'failed';
}

function numericMark(value) {
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const grade = Number(value);
  return Number.isFinite(grade) ? grade : null;
}

function cleanItems(input, { forApproval = false } = {}) {
  const rows = input == null ? [] : Array.isArray(input) ? input : [input];
  if (rows.length > MAX_REVIEW_ITEMS) throw new TransfereeAcademicReviewError(`A review can contain up to ${MAX_REVIEW_ITEMS} subjects.`);
  const seen = new Set();
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TransfereeAcademicReviewError('A subject row is invalid.');
    if (row.sourceItemKey != null && row.sourceItemKey !== ''
      && (typeof row.sourceItemKey !== 'string' || !UUID.test(row.sourceItemKey))) {
      throw new TransfereeAcademicReviewError('Reload the review because a subject row identifier is invalid.');
    }
    const sourceItemKey = row.sourceItemKey ? row.sourceItemKey.toLowerCase() : crypto.randomUUID();
    if (seen.has(sourceItemKey)) throw new TransfereeAcademicReviewError('Each subject row must have a unique identifier.');
    seen.add(sourceItemKey);
    const subjectName = optionalText(row.subjectName, 'Subject', 120);
    const finalGrade = optionalText(row.finalGrade, 'Final grade', 40);
    const numericFinalGrade = numericMark(finalGrade);
    if (forApproval && numericFinalGrade != null && (numericFinalGrade < 0 || numericFinalGrade > 100)) {
      throw new TransfereeAcademicReviewError('Numeric percentage grades must be from 0 to 100. Enter another grading format as text, such as 3/5.');
    }
    let resultOutcome = null;
    let resultBasis = null;
    const rawResult = typeof row.result === 'string' ? row.result : '';
    if (rawResult === 'unresolved') resultOutcome = 'unresolved';
    else if (rawResult.includes(':') && rawResult.split(':').length === 2) {
      const [basis, outcome] = rawResult.split(':');
      if (!['official_record', 'registrar_judgment'].includes(basis) || !OUTCOMES.has(outcome) || outcome === 'unresolved') {
        throw new TransfereeAcademicReviewError('Choose a valid official result or Registrar judgment.');
      }
      resultBasis = basis;
      resultOutcome = outcome;
    } else if (rawResult) {
      throw new TransfereeAcademicReviewError('Choose a valid official result or Registrar judgment.');
    }
    const calculatedOutcome = percentageOutcome(finalGrade);
    if (calculatedOutcome && !['incomplete', 'withdrawn'].includes(resultOutcome)) {
      resultBasis = 'registrar_judgment';
      resultOutcome = calculatedOutcome;
    }
    let nextAction = null;
    let targetTermNumber = null;
    let noActionReason = null;
    if (ACTIONABLE_OUTCOMES.has(resultOutcome)) {
      if (row.nextAction && !['retake', 'no_further_action'].includes(row.nextAction)) {
        throw new TransfereeAcademicReviewError('Choose a valid next step for this subject.');
      }
      nextAction = row.nextAction || null;
      if (nextAction === 'retake') {
        if (row.targetTermNumber !== '' && row.targetTermNumber != null) {
          const term = Number(row.targetTermNumber);
          if (!Number.isInteger(term) || term < 1 || term > 3) throw new TransfereeAcademicReviewError('Choose an applicable retake term.');
          targetTermNumber = term;
        } else if (forApproval) throw new TransfereeAcademicReviewError('Choose an applicable retake term.');
      } else if (nextAction === 'no_further_action') {
        noActionReason = optionalText(row.noActionReason, 'Reason', 300);
        if (!noActionReason && forApproval) throw new TransfereeAcademicReviewError('Add a short reason for no further action.');
      }
    }
    const hasAnyValue = Boolean(subjectName || finalGrade || rawResult);
    return { sourceItemKey, subjectName, finalGrade, resultOutcome, resultBasis, nextAction, targetTermNumber, noActionReason, hasAnyValue };
  }).filter((row) => row.hasAnyValue).map(({ hasAnyValue, ...row }) => row);
}

function normalizeReview(input = {}, { forApproval = false } = {}) {
  return {
    sourceSchool: optionalText(input.sourceSchool, 'Previous school', 200),
    sourceSchoolYear: optionalText(input.sourceSchoolYear, 'Previous school year', 20),
    sourceGradeLevel: optionalText(input.sourceGradeLevel, 'Previous grade level', 80),
    sourceTerm: optionalText(input.sourceTerm, 'Previous term', 80),
    sourceRecordReference: optionalText(input.sourceRecordReference, 'Official record reference', 160),
    officialRecordComplete: input.officialRecordComplete === true || input.officialRecordComplete === 1
      || input.officialRecordComplete === '1' || input.officialRecordComplete === 'on',
    items: cleanItems(input.items, { forApproval })
  };
}

function rowFromDb(row) {
  const outcome = row.result_outcome;
  const result = outcome === 'unresolved' ? 'unresolved'
    : outcome && row.result_basis ? `${row.result_basis}:${outcome}` : '';
  return {
    sourceItemKey: String(row.source_item_key).toLowerCase(),
    subjectName: row.subject_name || '', finalGrade: row.final_grade || '', result,
    nextAction: row.next_action || '', targetTermNumber: row.target_term_number == null ? '' : String(row.target_term_number),
    noActionReason: row.no_action_reason || ''
  };
}

function createTransfereeAcademicReviewService({
  getPool = defaultGetPool,
  sql = defaultSql,
  transactionFactory = (pool) => new sql.Transaction(pool),
  retakeReferralService = null
} = {}) {
  async function transact(callback) {
    try { return await runSerializableTransaction({ getPool, sql, transactionFactory }, callback); }
    catch (error) {
      if (isDuplicateKeyError(error)) throw new TransfereeAcademicReviewError('The review changed at the same time. Reload and try again.', 409);
      throw error;
    }
  }

  async function requireActor(request, actorInput, roles) {
    const actorId = validId(actorInput, 'staff account');
    roles.forEach((role, index) => request.input(`role${index}`, sql.NVarChar(20), role));
    const result = await request.input('actorId', sql.Int, actorId)
      .query(`SELECT id, role FROM users WHERE id = @actorId AND is_active = 1
        AND role IN (${roles.map((role, index) => `@role${index}`).join(', ')}) FOR UPDATE`);
    const actor = result.recordset?.[0];
    if (!actor) throw new TransfereeAcademicReviewError('Registrar access is required.', 403);
    return actor;
  }

  async function lockAnnual(transaction, annualInput, { writable = false } = {}) {
    const annualId = validId(annualInput, 'annual enrollment');
    const owner = await transaction.request().input('annualId', sql.Int, annualId)
      .query('SELECT student_id FROM annual_enrollments WHERE id = @annualId');
    const studentId = Number(owner.recordset?.[0]?.student_id);
    if (!Number.isSafeInteger(studentId) || studentId < 1) throw new TransfereeAcademicReviewError('Annual enrollment not found.', 404);
    await transaction.request().input('studentId', sql.Int, studentId)
      .query('SELECT id FROM students WHERE id = @studentId FOR UPDATE');
    const result = await transaction.request().input('annualId', sql.Int, annualId).input('studentId', sql.Int, studentId)
      .query(`SELECT annual.id, annual.student_id, annual.school_year, annual.grade_level, annual.intake_kind,
          annual.intake_status, annual.entry_term_number, annual.pre_enrollment_id,
          student.status AS student_status, source.applicant_kind AS source_applicant_kind,
          source.status AS source_status, source.created_by_role AS source_created_by_role
        FROM annual_enrollments AS annual
        INNER JOIN students AS student ON student.id = annual.student_id
        LEFT JOIN pre_enrollments AS source ON source.id = annual.pre_enrollment_id
        WHERE annual.id = @annualId AND annual.student_id = @studentId FOR UPDATE`);
    const annual = result.recordset?.[0];
    if (!annual) throw new TransfereeAcademicReviewError('Annual enrollment not found.', 404);
    if (annual.intake_kind !== 'transferee') throw new TransfereeAcademicReviewError('This enrollment is not classified as a transferee.', 409);
    if (!annual.pre_enrollment_id || annual.source_status !== 'enrollment_started' || annual.source_created_by_role !== 'front_desk') {
      throw new TransfereeAcademicReviewError('The linked Front Desk paper source is unavailable.', 409);
    }
    if (writable && (annual.intake_status !== 'pending' || annual.student_status === 'archived')) {
      throw new TransfereeAcademicReviewError('This academic review is read-only after enrollment activation or closure.', 409);
    }
    const correction = await transaction.request().input('annualId', sql.Int, annualId).input('sourceId', sql.Char(36), annual.pre_enrollment_id)
      .query(`SELECT id FROM annual_intake_classification_events
        WHERE annual_enrollment_id = @annualId AND pre_enrollment_id = @sourceId AND to_kind = 'transferee' LIMIT 1`);
    if (annual.source_applicant_kind !== 'transferee' && !correction.recordset?.length) {
      throw new TransfereeAcademicReviewError('The Front Desk paper classification does not match this enrollment.', 409);
    }
    annual.transfereeClassificationEventId = correction.recordset?.[0]?.id == null ? null : Number(correction.recordset[0].id);
    return annual;
  }

  async function loadLatest(transaction, annualId) {
    const result = await transaction.request().input('annualId', sql.Int, annualId)
      .query(`SELECT review.*, referral.id AS retake_referral_id, referral.status AS retake_referral_status
        FROM transferee_academic_review_revisions AS review
        LEFT JOIN registrar_retake_referrals AS referral ON referral.annual_enrollment_id = review.annual_enrollment_id
          AND referral.transferee_review_revision_id = review.id AND referral.is_current = 1
        WHERE review.annual_enrollment_id = @annualId
        ORDER BY review.review_version DESC LIMIT 1`);
    const latest = result.recordset?.[0] || null;
    const approvedResult = await transaction.request().input('annualId', sql.Int, annualId)
      .query(`SELECT review.id, review.review_version, review.approved_at, review.approved_by
        FROM transferee_academic_review_revisions AS review
        WHERE review.annual_enrollment_id = @annualId AND review.review_status = 'approved'
        ORDER BY review.review_version DESC LIMIT 1`);
    let items = [];
    if (latest) {
      const rows = await transaction.request().input('reviewId', sql.BigInt, latest.id)
        .query(`SELECT source_item_key, subject_name, final_grade, result_outcome, result_basis,
            next_action, target_term_number, no_action_reason
          FROM transferee_academic_review_items WHERE review_revision_id = @reviewId ORDER BY id`);
      items = (rows.recordset || []).map(rowFromDb);
    }
    const history = await transaction.request().input('annualId', sql.Int, annualId)
      .query(`SELECT review.id, review.review_version, review.review_status, review.official_record_complete,
          review.created_at, review.approved_at, creator.first_name AS creator_first_name, creator.last_name AS creator_last_name,
          approver.first_name AS approver_first_name, approver.last_name AS approver_last_name
        FROM transferee_academic_review_revisions AS review
        LEFT JOIN staff_profiles AS creator ON creator.user_id = review.created_by
        LEFT JOIN staff_profiles AS approver ON approver.user_id = review.approved_by
        WHERE review.annual_enrollment_id = @annualId ORDER BY review.review_version DESC LIMIT 20`);
    return {
      latest: latest ? {
        id: Number(latest.id), version: Number(latest.review_version), status: latest.review_status,
        sourceSchool: latest.source_school || '', sourceSchoolYear: latest.source_school_year || '',
        sourceGradeLevel: latest.source_grade_level || '', sourceTerm: latest.source_term || '',
        sourceRecordReference: latest.source_record_reference || '',
        officialRecordComplete: Boolean(latest.official_record_complete), items,
        retakeReferral: latest.retake_referral_id == null ? null
          : { id: Number(latest.retake_referral_id), status: latest.retake_referral_status }
      } : null,
      latestApproved: approvedResult.recordset?.[0] ? {
        id: Number(approvedResult.recordset[0].id), version: Number(approvedResult.recordset[0].review_version),
        approvedAt: approvedResult.recordset[0].approved_at, approvedBy: Number(approvedResult.recordset[0].approved_by)
      } : null,
      history: history.recordset || []
    };
  }

  async function load(actorInput, annualInput) {
    const annualId = validId(annualInput, 'annual enrollment');
    const pool = await getPool();
    const actor = await requireActor(pool.request(), actorInput, ['registrar', 'database_admin']);
    const annualResult = await pool.request().input('annualId', sql.Int, annualId)
      .query(`SELECT annual.id, annual.student_id, annual.school_year, annual.grade_level, annual.intake_kind,
          annual.intake_status, annual.entry_term_number, annual.pre_enrollment_id,
          student.student_no, student.lrn,
          CONCAT_WS(' ', student.first_name, NULLIF(student.middle_name, ''), student.last_name, NULLIF(student.suffix, '')) AS student_name,
          source.applicant_kind AS source_applicant_kind, source.prior_school, source.prior_grade_level,
          correction.id AS classification_event_id, correction.reason AS classification_reason,
          correction.changed_at AS classification_changed_at
        FROM annual_enrollments AS annual
        INNER JOIN students AS student ON student.id = annual.student_id
        LEFT JOIN pre_enrollments AS source ON source.id = annual.pre_enrollment_id
        LEFT JOIN annual_intake_classification_events AS correction
          ON correction.annual_enrollment_id = annual.id AND correction.pre_enrollment_id = annual.pre_enrollment_id
        WHERE annual.id = @annualId`);
    const annual = annualResult.recordset?.[0];
    if (!annual) throw new TransfereeAcademicReviewError('Annual enrollment not found.', 404);
    if (annual.intake_kind !== 'transferee' || (annual.source_applicant_kind !== 'transferee' && !annual.classification_event_id)) {
      throw new TransfereeAcademicReviewError('This enrollment does not have a confirmed transferee classification.', 409);
    }
    const review = await loadLatest({ request: () => pool.request() }, annualId);
    const latest = review.latest || {
      id: null, version: 0, status: 'draft', sourceSchool: annual.prior_school || '',
      sourceSchoolYear: '', sourceGradeLevel: annual.prior_grade_level || '', sourceTerm: '',
      sourceRecordReference: '', officialRecordComplete: false, items: []
    };
    return { annual, actorRole: actor.role, readOnly: actor.role === 'database_admin' || annual.intake_status !== 'pending',
      ...review, latest };
  }

  async function persistRevision(transaction, actor, annual, review, status = 'draft') {
    const latestResult = await transaction.request().input('annualId', sql.Int, Number(annual.id))
      .query(`SELECT review_version FROM transferee_academic_review_revisions
        WHERE annual_enrollment_id = @annualId ORDER BY review_version DESC LIMIT 1 FOR UPDATE`);
    const version = Number(latestResult.recordset?.[0]?.review_version || 0) + 1;
    const inserted = await transaction.request().input('annualId', sql.Int, Number(annual.id)).input('version', sql.Int, version)
      .input('sourceSchool', sql.NVarChar(200), review.sourceSchool)
      .input('sourceSchoolYear', sql.NVarChar(20), review.sourceSchoolYear)
      .input('sourceGradeLevel', sql.NVarChar(80), review.sourceGradeLevel)
      .input('sourceTerm', sql.NVarChar(80), review.sourceTerm)
      .input('sourceRecordReference', sql.NVarChar(160), review.sourceRecordReference)
      .input('complete', sql.Bit, review.officialRecordComplete ? 1 : 0)
      .input('status', sql.VarChar(20), status).input('actorId', sql.Int, Number(actor.id))
      .query(`INSERT INTO transferee_academic_review_revisions
        (annual_enrollment_id, review_version, source_school, source_school_year, source_grade_level, source_term,
          source_record_reference, official_record_complete, review_status, created_by, approved_by, approved_at)
        VALUES (@annualId, @version, @sourceSchool, @sourceSchoolYear, @sourceGradeLevel, @sourceTerm,
          @sourceRecordReference, @complete, @status, @actorId,
          CASE WHEN @status = 'approved' THEN @actorId ELSE NULL END,
          CASE WHEN @status = 'approved' THEN UTC_TIMESTAMP(3) ELSE NULL END)`);
    const revisionId = Number(inserted.insertId);
    if (!Number.isSafeInteger(revisionId) || revisionId < 1) throw new Error('Transferee review insert returned no identifier.');
    for (const item of review.items) {
      await transaction.request().input('reviewId', sql.BigInt, revisionId)
        .input('sourceItemKey', sql.Char(36), item.sourceItemKey)
        .input('subjectName', sql.NVarChar(120), item.subjectName).input('finalGrade', sql.NVarChar(40), item.finalGrade)
        .input('resultOutcome', sql.VarChar(20), item.resultOutcome).input('resultBasis', sql.VarChar(24), item.resultBasis)
        .input('nextAction', sql.VarChar(24), item.nextAction).input('targetTerm', sql.TinyInt, item.targetTermNumber)
        .input('reason', sql.NVarChar(300), item.noActionReason)
        .query(`INSERT INTO transferee_academic_review_items
          (review_revision_id, source_item_key, subject_name, final_grade, result_outcome, result_basis,
            next_action, target_term_number, no_action_reason)
          VALUES (@reviewId, @sourceItemKey, @subjectName, @finalGrade, @resultOutcome, @resultBasis,
            @nextAction, @targetTerm, @reason)`);
    }
    await transaction.request().input('annualId', sql.Int, Number(annual.id))
      .query(`UPDATE annual_registrar_handoff_events AS handoff
        INNER JOIN (
          SELECT id FROM annual_registrar_handoff_events WHERE annual_enrollment_id = @annualId
          ORDER BY handoff_version DESC LIMIT 1
        ) AS latest ON latest.id = handoff.id
        SET handoff.activation_attempt_status = 'registrar_review_required',
          handoff.last_activation_error_code = 'transferee_academic_review_changed'
        WHERE handoff.activation_attempt_status IN ('awaiting_finance', 'retry_required')`);
    await transaction.request().input('actorId', sql.Int, Number(actor.id)).input('annualId', sql.Int, Number(annual.id))
      .input('version', sql.Int, version).input('reviewId', sql.BigInt, revisionId).input('itemCount', sql.Int, review.items.length)
      .input('action', sql.NVarChar(100), status === 'approved' ? 'transferee_academic_review_approved' : 'transferee_academic_review_draft_saved')
      .input('details', sql.NVarChar(sql.MAX), JSON.stringify({ reviewVersion: version, itemCount: review.items.length }))
      .query(`INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json)
        VALUES (@actorId, @action, 'annual_enrollment', @annualId, @details)`);
    return { id: revisionId, version };
  }

  function validateForApproval(review, annual) {
    for (const [field, label] of [
      ['sourceSchool', 'previous school'], ['sourceSchoolYear', 'previous school year'],
      ['sourceGradeLevel', 'previous grade level'], ['sourceTerm', 'previous term']
    ]) {
      if (!review[field]) throw new TransfereeAcademicReviewError(`Add the ${label} from the official record before approval.`);
    }
    if (!review.officialRecordComplete) throw new TransfereeAcademicReviewError('Confirm that the official previous-school record is complete before approval.');
    if (!review.items.length) throw new TransfereeAcademicReviewError('Add at least one subject before approving the review.');
    for (const item of review.items) {
      if (!item.subjectName) throw new TransfereeAcademicReviewError('Enter a subject name for every subject row.');
      if (!item.resultOutcome || item.resultOutcome === 'unresolved' || !item.resultBasis) {
        throw new TransfereeAcademicReviewError('Choose an official result or Registrar judgment for every subject before approval.');
      }
      if (item.resultBasis === 'registrar_judgment' && !item.finalGrade) {
        throw new TransfereeAcademicReviewError('Enter the final grade shown on the official record before using Registrar judgment.');
      }
      if (ACTIONABLE_OUTCOMES.has(item.resultOutcome)) {
        if (!item.nextAction) throw new TransfereeAcademicReviewError('Choose a next step for every Failed, Incomplete, or Withdrawn subject.');
        if (item.nextAction === 'retake' && item.targetTermNumber < Number(annual.entry_term_number)) {
          throw new TransfereeAcademicReviewError('A retake must use a term that applies from the student’s entry term.');
        }
      }
    }
  }

  async function saveDraft(actorInput, annualInput, expectedVersionInput, input = {}) {
    const expectedVersion = positiveVersion(expectedVersionInput);
    const review = normalizeReview(input);
    return transact(async (transaction) => {
      const actor = await requireActor(transaction.request(), actorInput, ['registrar']);
      const annual = await lockAnnual(transaction, annualInput, { writable: true });
      const latestResult = await transaction.request().input('annualId', sql.Int, Number(annual.id))
        .query(`SELECT review_version FROM transferee_academic_review_revisions
          WHERE annual_enrollment_id = @annualId ORDER BY review_version DESC LIMIT 1 FOR UPDATE`);
      const currentVersion = Number(latestResult.recordset?.[0]?.review_version || 0);
      if (currentVersion !== expectedVersion) throw new TransfereeAcademicReviewError('This review changed. Reload the latest version before saving.', 409);
      return persistRevision(transaction, actor, annual, review, 'draft');
    });
  }

  async function approve(actorInput, annualInput, expectedVersionInput, input = {}) {
    const expectedVersion = positiveVersion(expectedVersionInput);
    const review = normalizeReview(input, { forApproval: true });
    return transact(async (transaction) => {
      const actor = await requireActor(transaction.request(), actorInput, ['registrar']);
      const annual = await lockAnnual(transaction, annualInput, { writable: true });
      const latestResult = await transaction.request().input('annualId', sql.Int, Number(annual.id))
        .query(`SELECT review_version FROM transferee_academic_review_revisions
          WHERE annual_enrollment_id = @annualId ORDER BY review_version DESC LIMIT 1 FOR UPDATE`);
      const currentVersion = Number(latestResult.recordset?.[0]?.review_version || 0);
      if (currentVersion !== expectedVersion) throw new TransfereeAcademicReviewError('This review changed. Reload the latest version before approval.', 409);
      validateForApproval(review, annual);
      const saved = await persistRevision(transaction, actor, annual, review, 'approved');
      if (typeof retakeReferralService?.syncTransfereeAcademicReviewInTransaction === 'function') {
        await retakeReferralService.syncTransfereeAcademicReviewInTransaction(transaction, {
          actorId: actor.id, annualEnrollmentId: Number(annual.id), reviewRevisionId: saved.id,
          reviewVersion: saved.version, items: review.items
        });
      }
      return saved;
    });
  }

  return { load, saveDraft, approve };
}

module.exports = { TransfereeAcademicReviewError, cleanItems, normalizeReview, createTransfereeAcademicReviewService };
