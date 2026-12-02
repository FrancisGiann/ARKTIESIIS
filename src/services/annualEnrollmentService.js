const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const { getPool: defaultGetPool, sql: defaultSql, isDuplicateKeyError } = require('../config/database');
const { validateStudent, StudentRecordsError, normalizeRecordId, applyAddressInput, currentManilaDate } = require('./studentRecordsService');
const { ADDRESS_DEFINITIONS, StudentAddressError, normalizeStructuredAddress } = require('../utils/studentAddress');
const { allocateStudentNumber, StudentNumberAllocationError } = require('./studentNumberAllocator');
const { normalizeIntakeChecklistUpdates } = require('./physicalChecklistService');
const { createFinanceDebtRevisionService } = require('./financeDebtRevisionService');
const { RETRYABLE_TRANSACTION_CODES, runSerializableTransaction } = require('./transactionRetry');
const { TermClearanceError } = require('./termClearanceService');
const { REVIEWABLE_PROFILE_FIELDS, PROFILE_REVIEW_GROUPS, profileReviewFingerprint } = require('../utils/studentProfileReview');
const { createTemporaryPassword, createStudentActivationPassword, validStudentActivationIdentity } = require('../utils/temporaryPassword');
const { CONFLICT_MESSAGES: DEPARTURE_CONFLICT_MESSAGES } = require('./departureLifecycleService');

const BCRYPT_ROUNDS = 12;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STATUSES = new Map([
  ['cancelled', 'term_cancelled']
]);

class AnnualEnrollmentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AnnualEnrollmentError';
    this.status = status;
  }
}

function safeClearanceGateError(error) {
  if (error instanceof TermClearanceError) return new AnnualEnrollmentError(error.message, error.status);
  const safeError = new AnnualEnrollmentError('Paper-clearance prerequisites could not be verified. No enrollment changes were saved.', 503);
  if (RETRYABLE_TRANSACTION_CODES.has(error?.code)) safeError.code = error.code;
  return safeError;
}

function printable(value, label, maxLength, { required = false, multiline = false } = {}) {
  if (typeof value !== 'string') throw new AnnualEnrollmentError(`${label} must be ${maxLength} printable characters or fewer.`);
  const normalized = (multiline ? value.replace(/\r\n?/g, '\n') : value).trim();
  if (required && !normalized) throw new AnnualEnrollmentError(`${label} is required.`);
  const invalidControlCharacters = multiline ? /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/ : /[\u0000-\u001f\u007f]/;
  if (normalized.length > maxLength || invalidControlCharacters.test(normalized)) {
    throw new AnnualEnrollmentError(`${label} must be ${maxLength} printable characters or fewer.`);
  }
  return normalized || null;
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email && email.length <= 255 && !/[\u0000-\u001f\u007f]/.test(email) && EMAIL_PATTERN.test(email) ? email : null;
}

function normalizeId(value, label) {
  const id = normalizeRecordId(value, label);
  if (!id) throw new AnnualEnrollmentError(`Choose a valid ${label}.`);
  return id;
}

function normalizeOptionalReviewId(value, label, { allowZero = false } = {}) {
  if (value == null || value === '') return null;
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !/^\d{1,18}$/.test(raw)) throw new AnnualEnrollmentError(`Choose a valid ${label}.`);
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number < (allowZero ? 0 : 1)) throw new AnnualEnrollmentError(`Choose a valid ${label}.`);
  return number;
}

function normalizeUuid(value, label = 'submission') {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new AnnualEnrollmentError(`The ${label} token is invalid. Reload the form and try again.`);
  }
  return value;
}

function normalizeDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AnnualEnrollmentError(`${label} must be a valid calendar date.`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new AnnualEnrollmentError(`${label} must be a valid calendar date.`);
  }
  return value;
}

function normalizeDepartureDetails(input = {}) {
  if (!['dropped', 'transferred'].includes(input.departureType)) {
    throw new AnnualEnrollmentError('Choose dropped or transferred.');
  }
  return {
    departureType: input.departureType,
    effectiveDate: normalizeDate(input.effectiveDate || '', 'Effective date'),
    reason: printable(input.reason || '', 'Departure reason', 1000, { required: true, multiline: true })
  };
}

const ANNUAL_ADMIN_STATUS_FIELDS = {
  eformStatus: new Set(['not_recorded', 'pending', 'submitted', 'complete', 'not_applicable']),
  lisStatus: new Set(['not_recorded', 'pending', 'submitted', 'complete', 'not_applicable']),
  vmsStatus: new Set(['not_recorded', 'pending', 'submitted', 'complete', 'not_applicable']),
  acquaintanceWaiverStatus: new Set(['not_recorded', 'complete', 'not_applicable']),
  educationalTourStatus: new Set(['not_recorded', 'participating', 'not_participating'])
};

const ANNUAL_ADMIN_REVISION_FIELDS = [
  ['esc_id', 'escId', 'text', 80], ['eform_status', 'eformStatus', 'text', 20], ['eform_remarks', 'eformRemarks', 'text', 500],
  ['lis_status', 'lisStatus', 'text', 20], ['lis_remarks', 'lisRemarks', 'text', 500],
  ['vms_status', 'vmsStatus', 'text', 20], ['vms_remarks', 'vmsRemarks', 'text', 500],
  ['acquaintance_waiver_status', 'acquaintanceWaiverStatus', 'text', 20],
  ['acquaintance_party', 'acquaintanceParty', 'text', 120], ['educational_tour_status', 'educationalTourStatus', 'text', 24],
  ['internal_agreement_remarks', 'internalAgreementRemarks', 'text', 1000],
  ['modules_claimed_date', 'modulesClaimedDate', 'date'], ['student_id_claimed_date', 'studentIdClaimedDate', 'date'],
  ['uniform_claimed_date', 'uniformClaimedDate', 'date'], ['pe_uniform_claimed_date', 'peUniformClaimedDate', 'date']
];

function normalizeAnnualAdministrationDetails(input = {}) {
  const normalized = {};
  for (const [key, choices] of Object.entries(ANNUAL_ADMIN_STATUS_FIELDS)) {
    if (!choices.has(input[key])) throw new AnnualEnrollmentError(`Choose a valid ${key.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`)}.`);
    normalized[key] = input[key];
  }
  for (const [key, maxLength] of [
    ['escId', 80], ['eformRemarks', 500], ['lisRemarks', 500], ['vmsRemarks', 500],
    ['acquaintanceParty', 120], ['internalAgreementRemarks', 1000]
  ]) normalized[key] = printable(input[key] ?? '', key.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`), maxLength);
  for (const [key, label] of [
    ['modulesClaimedDate', 'Modules claimed date'], ['studentIdClaimedDate', 'Student ID claimed date'],
    ['uniformClaimedDate', 'Uniform claimed date'], ['peUniformClaimedDate', 'PE uniform claimed date']
  ]) {
    normalized[key] = input[key] === '' || input[key] == null ? null : normalizeDate(input[key], label);
  }
  return normalized;
}

function profileFieldValue(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

function applyPreEnrollmentAddressComponents(profile, source) {
  const hasStructuredAddress = {};
  for (const prefix of ['address', 'emergencyContactAddress']) {
    const fields = ADDRESS_DEFINITIONS[prefix];
    const input = Object.fromEntries(fields.map(([inputName, column]) => [inputName, source[column]]));
    const hasComponents = fields.some(([, column]) => {
      const value = source[column];
      return value !== undefined && value !== null && !(typeof value === 'string' && !value.trim());
    });
    hasStructuredAddress[prefix] = hasComponents;
    if (!hasComponents) {
      for (const [inputName] of fields) profile[inputName] = null;
      continue;
    }
    try {
      const normalized = normalizeStructuredAddress(input, prefix);
      profile[prefix] = normalized.formatted;
      for (const [inputName, column] of fields) profile[inputName] = normalized[column];
    } catch (error) {
      if (error instanceof StudentAddressError) throw new AnnualEnrollmentError(error.message);
      throw error;
    }
  }
  return hasStructuredAddress;
}

function validatePreEnrollmentStudentProfile(source, email) {
  const addressProfile = {
    address: source.address,
    emergencyContactAddress: source.emergency_contact_address
  };
  const hasStructuredAddress = applyPreEnrollmentAddressComponents(addressProfile, source);
  try {
    const profile = validateStudent({
      studentNo: '', lrn: source.lrn, firstName: source.first_name,
      middleName: source.middle_name, lastName: source.last_name, suffix: source.suffix,
      birthDate: source.birth_date instanceof Date ? source.birth_date.toISOString().slice(0, 10) : source.birth_date,
      sex: source.sex,
      address: hasStructuredAddress.address ? '' : addressProfile.address,
      phone: source.profile_phone, birthplace: source.birthplace, facebookName: source.facebook_name,
      emergencyContactPerson: source.emergency_contact_person,
      emergencyContactRelationship: source.emergency_contact_relationship,
      emergencyContactPhone: source.emergency_contact_phone,
      emergencyContactAddress: hasStructuredAddress.emergencyContactAddress ? '' : addressProfile.emergencyContactAddress,
      motherName: source.mother_name, motherPhone: source.mother_phone,
      fatherName: source.father_name, fatherPhone: source.father_phone
    }, { requireStudentNo: false });
    for (const prefix of ['address', 'emergencyContactAddress']) {
      for (const [inputName] of ADDRESS_DEFINITIONS[prefix]) profile[inputName] = addressProfile[inputName];
      if (hasStructuredAddress[prefix]) profile[prefix] = addressProfile[prefix];
    }
    profile.email = email;
    return profile;
  } catch (error) {
    if (error instanceof StudentRecordsError) throw new AnnualEnrollmentError(error.message, error.status);
    throw error;
  }
}

function normalizeAnnualInput(input = {}, { preEnrollmentSource = false } = {}) {
  const studentNo = printable(input.studentNo || '', 'Student number', 50);
  const isReturning = Boolean(studentNo);
  const email = isReturning ? null : normalizeEmail(input.email);
  if (!isReturning && !email && !preEnrollmentSource) throw new AnnualEnrollmentError('Enter a valid contact email address.');
  const schoolYear = printable(input.schoolYear || '', 'School year', 20, { required: true });
  const gradeLevel = printable(input.gradeLevel || '', 'Grade level', 50, { required: true });
  if (!['Grade 11', 'Grade 12'].includes(gradeLevel)) throw new AnnualEnrollmentError('Choose Grade 11 or Grade 12.');
  const voucherCode = input.voucherCode;
  if (!['PUB', 'ESC', 'NV'].includes(voucherCode)) throw new AnnualEnrollmentError('Choose a voucher type: PUB, ESC, or NV.');
  const entryTermNumber = Number(input.entryTermNumber);
  if (!Number.isInteger(entryTermNumber) || entryTermNumber < 1 || entryTermNumber > 3) {
    throw new AnnualEnrollmentError('Choose the entry term from the configured school-year term order.');
  }
  const sectionIds = [1, 2, 3].map((termNumber) => {
    const raw = input[`section${termNumber}Id`];
    return raw === '' || raw == null ? null : normalizeId(raw, `term ${termNumber} section`);
  });
  const sectionMode = input.sectionMode == null || input.sectionMode === ''
    ? 'per_term'
    : input.sectionMode;
  if (!['same', 'per_term'].includes(sectionMode)) throw new AnnualEnrollmentError('Choose how term sections should be assigned.');
  const annualSectionId = input.annualSectionId == null || input.annualSectionId === ''
    ? null : normalizeId(input.annualSectionId, 'annual section');
  if (sectionMode === 'same' && annualSectionId) {
    const explicitEntrySection = sectionIds[entryTermNumber - 1];
    if (explicitEntrySection && explicitEntrySection !== annualSectionId) {
      throw new AnnualEnrollmentError('The annual section and entry-term section do not match. Choose one section.');
    }
    sectionIds[entryTermNumber - 1] = annualSectionId;
  }
  const sectionOverrides = [1, 2, 3].map((termNumber) => {
    const raw = input[`section${termNumber}Override`];
    if (raw == null || raw === '') return false;
    if (raw !== '1') throw new AnnualEnrollmentError(`Term ${termNumber} section choice is invalid.`);
    return true;
  });
  if (sectionIds.some((sectionId, index) => index + 1 < entryTermNumber && sectionId !== null)) {
    throw new AnnualEnrollmentError('A term before the learner’s entry term cannot have a section assignment.');
  }
  if (!sectionIds[entryTermNumber - 1]) throw new AnnualEnrollmentError('Choose a section for the entry term before saving intake.');
  const enrollmentStartDate = normalizeDate(input.enrollmentStartDate || '', 'Enrollment start date');
  const intakeKind = input.intakeKind === 'transferee' ? 'transferee' : isReturning ? 'returning' : 'new';
  // Keep the legacy null key position for new fingerprints; existing category fingerprints use the locked stored value on replay.
  return { isReturning, intakeKind, studentNo, email, schoolYear, gradeLevel, voucherCode, voucherCategory: null,
    entryTermNumber, enrollmentStartDate, sectionIds, sectionMode, annualSectionId, sectionOverrides,
    idempotencyKey: normalizeUuid(input.idempotencyKey) };
}

function applySameSectionDefaults({ entryTermNumber, sectionIds, sectionOverrides = [], candidatesByTerm = {} }) {
  const resolved = [...sectionIds];
  for (let termNumber = entryTermNumber + 1; termNumber <= 3; termNumber += 1) {
    if (resolved[termNumber - 1] || sectionOverrides[termNumber - 1]) continue;
    const candidates = candidatesByTerm[termNumber] || [];
    if (candidates.length === 1) resolved[termNumber - 1] = candidates[0].id;
  }
  return resolved;
}

function createAnnualEnrollmentService({
  getPool = defaultGetPool,
  sql = defaultSql,
  transactionFactory = (pool) => new sql.Transaction(pool),
  hashPassword = bcrypt.hash,
  createPassword = createTemporaryPassword,
  physicalChecklistService = null,
  annualFinanceService = null,
  termClearanceService = null,
  todayProvider = () => currentManilaDate()
} = {}) {
  const debtRevisions = createFinanceDebtRevisionService({ getPool, sql, transactionFactory });

  async function runTransaction(callback) {
    try {
      return await runSerializableTransaction({ getPool, sql, transactionFactory }, callback);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        throw new AnnualEnrollmentError('This student already has an annual enrollment for the selected school year.', 409);
      }
      throw error;
    }
  }

  async function requireRegistrar(request, actorInput) {
    const actorId = normalizeId(actorInput, 'user');
    const result = await request.input('actorId', sql.Int, actorId)
      .query(`SELECT id, role FROM users
        WHERE id = @actorId AND is_active = 1 AND role = 'registrar' FOR UPDATE`);
    const actor = result.recordset?.[0];
    if (!actor) throw new AnnualEnrollmentError('Your registrar access is no longer active. Sign in again.', 403);
    return actor;
  }

  async function requireFinanceActor(request, actorInput) {
    const actorId = normalizeId(actorInput, 'user');
    const result = await request.input('actorId', sql.Int, actorId)
      .query(`SELECT id, role FROM users
        WHERE id = @actorId AND is_active = 1 AND role IN ('finance', 'database_admin') FOR UPDATE`);
    const actor = result.recordset?.[0];
    if (!actor) throw new AnnualEnrollmentError('Your finance access is no longer active. Sign in again.', 403);
    return actor;
  }

  async function writeAudit(transaction, actor, action, entityId, details) {
    const role = ['finance', 'database_admin'].includes(actor?.role) ? actor.role : 'registrar';
    await transaction.request()
      .input('actorId', sql.Int, actor.id)
      .input('action', sql.NVarChar(100), `${role}.${action}`)
      .input('entityType', sql.NVarChar(100), 'annual_enrollment')
      .input('entityId', sql.NVarChar(100), String(entityId))
      .input('detailsJson', sql.NVarChar(sql.MAX), JSON.stringify(details))
      .query(`INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json)
        VALUES (@actorId, @action, @entityType, @entityId, @detailsJson)`);
  }

  async function assertClearanceGate(transaction, methodName, args) {
    if (!termClearanceService || typeof termClearanceService[methodName] !== 'function') {
      throw new AnnualEnrollmentError('Paper-clearance prerequisite review is unavailable. No enrollment changes were saved.', 503);
    }
    try {
      return await termClearanceService[methodName](transaction, args);
    } catch (error) {
      throw safeClearanceGateError(error);
    }
  }

  async function loadIntakeOptions(actorInput) {
    const pool = await getPool();
    await requireRegistrar(pool.request(), actorInput);
    const termsResult = await pool.request().query(`
      SELECT id, school_year, term, is_current FROM academic_terms
      ORDER BY school_year DESC, term`);
    const sectionsResult = await pool.request().query(`
      SELECT section.id, section.name, section.grade_level, section.academic_term_id,
        section.cluster, section.strand, section.adviser, section.modality, section.modular_subtype,
        term.school_year, term.term, term_order.term_number
      FROM sections AS section
      INNER JOIN academic_terms AS term ON term.id = section.academic_term_id
      LEFT JOIN school_year_term_order AS term_order ON term_order.academic_term_id = term.id
      ORDER BY term.school_year DESC, term_order.term_number, section.grade_level, section.name`);
    const schoolYearsResult = await pool.request().query(`
      SELECT school_year FROM school_year_term_order GROUP BY school_year HAVING COUNT(*) = 3 ORDER BY school_year DESC`);
    const termOrderResult = await pool.request().query(`
      SELECT school_year, term_number, academic_term_id FROM school_year_term_order ORDER BY school_year DESC, term_number`);
    return { terms: termsResult.recordset || [], sections: sectionsResult.recordset || [],
      schoolYears: schoolYearsResult.recordset || [], termOrder: termOrderResult.recordset || [] };
  }

  async function listTermOrderOptions(actorInput) {
    const pool = await getPool();
    const actorId = normalizeId(actorInput, 'user');
    const actorResult = await pool.request().input('actorId', sql.Int, actorId)
      .query(`SELECT role FROM users WHERE id = @actorId AND is_active = 1 AND role IN ('registrar', 'database_admin')`);
    if (!actorResult.recordset?.length) throw new AnnualEnrollmentError('Your academic setup access is no longer active. Sign in again.', 403);
    const termsResult = await pool.request().query(`
      SELECT id, school_year, term, is_current FROM academic_terms ORDER BY school_year DESC, term`);
    const mappingsResult = await pool.request().query(`
      SELECT school_year, term_number, academic_term_id FROM school_year_term_order ORDER BY school_year DESC, term_number`);
    const reviewsResult = await pool.request().query(`
      SELECT school_year, academic_term_id, review_reason FROM school_year_term_order_reviews WHERE resolved_at IS NULL`);
    return { terms: termsResult.recordset || [], mappings: mappingsResult.recordset || [], reviews: reviewsResult.recordset || [] };
  }

  async function configureSchoolYearTermOrder(actorInput, input = {}) {
    const schoolYear = printable(input.schoolYear || '', 'School year', 20, { required: true });
    const termIds = [1, 2, 3].map((termNumber) => normalizeId(input[`term${termNumber}Id`], `Term ${termNumber} academic term`));
    if (new Set(termIds).size !== 3) throw new AnnualEnrollmentError('Choose three different academic terms.');
    return runTransaction(async (transaction) => {
      const actorId = normalizeId(actorInput, 'user');
      const actorResult = await transaction.request().input('actorId', sql.Int, actorId)
        .query(`SELECT id, role FROM users
          WHERE id = @actorId AND is_active = 1 AND role IN ('registrar', 'database_admin') FOR UPDATE`);
      const actor = actorResult.recordset?.[0];
      if (!actor) throw new AnnualEnrollmentError('Your academic setup access is no longer active. Sign in again.', 403);
      const termResult = await transaction.request()
        .input('term1Id', sql.Int, termIds[0]).input('term2Id', sql.Int, termIds[1]).input('term3Id', sql.Int, termIds[2])
        .input('schoolYear', sql.NVarChar(20), schoolYear)
        .query(`SELECT id FROM academic_terms
          WHERE id IN (@term1Id, @term2Id, @term3Id) AND school_year = @schoolYear FOR UPDATE`);
      if (termResult.recordset?.length !== 3) throw new AnnualEnrollmentError('All three academic terms must belong to the selected school year.', 409);
      const existing = await transaction.request().input('schoolYear', sql.NVarChar(20), schoolYear)
        .query(`SELECT term_number, academic_term_id FROM school_year_term_order
          WHERE school_year = @schoolYear ORDER BY term_number FOR UPDATE`);
      const existingMap = new Map((existing.recordset || []).map((row) => [Number(row.term_number), Number(row.academic_term_id)]));
      const changing = termIds.some((termId, index) => existingMap.has(index + 1) && existingMap.get(index + 1) !== termId);
      if (changing) {
        const assessed = await transaction.request().input('schoolYear', sql.NVarChar(20), schoolYear)
          .query(`SELECT assessment.id FROM annual_assessments AS assessment
            INNER JOIN annual_enrollments AS annual ON annual.id = assessment.annual_enrollment_id
            WHERE annual.school_year = @schoolYear AND annual.intake_status <> 'legacy' LIMIT 1 FOR UPDATE`);
        const assigned = await transaction.request().input('schoolYear', sql.NVarChar(20), schoolYear)
          .query(`SELECT enrollment.id FROM enrollments AS enrollment
            INNER JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
            INNER JOIN annual_enrollments AS annual ON annual.id = enrollment.annual_enrollment_id
            WHERE term.school_year = @schoolYear AND annual.intake_status <> 'legacy' LIMIT 1 FOR UPDATE`);
        if (assessed.recordset?.length || assigned.recordset?.length) {
          throw new AnnualEnrollmentError('Term order cannot be changed after annual placements or assessments use this school year.', 409);
        }
      }
      for (let index = 0; index < termIds.length; index += 1) {
        const legacyAssignment = await transaction.request().input('termId', sql.Int, termIds[index])
          .input('termNumber', sql.TinyInt, index + 1)
          .query(`SELECT enrollment.annual_term_number FROM enrollments AS enrollment
            WHERE enrollment.academic_term_id = @termId AND enrollment.annual_term_number IS NOT NULL
              AND enrollment.annual_term_number <> @termNumber LIMIT 1 FOR UPDATE`);
        if (legacyAssignment.recordset?.length) {
          throw new AnnualEnrollmentError('This academic term has an existing annual-term association that conflicts with the selected order. Resolve its flagged review without changing posted history.', 409);
        }
      }
      await transaction.request().input('schoolYear', sql.NVarChar(20), schoolYear)
        .query('DELETE FROM school_year_term_order WHERE school_year = @schoolYear');
      for (let index = 0; index < termIds.length; index += 1) {
        await transaction.request().input('schoolYear', sql.NVarChar(20), schoolYear)
          .input('termNumber', sql.TinyInt, index + 1).input('termId', sql.Int, termIds[index]).input('actorId', sql.Int, actor.id)
          .query(`INSERT INTO school_year_term_order (school_year, term_number, academic_term_id, configured_by)
            VALUES (@schoolYear, @termNumber, @termId, @actorId)`);
      }
      for (const termId of termIds) {
        await transaction.request().input('termId', sql.Int, termId).input('actorId', sql.Int, actor.id)
          .query(`UPDATE school_year_term_order_reviews SET resolved_by = @actorId, resolved_at = UTC_TIMESTAMP(6)
            WHERE academic_term_id = @termId AND resolved_at IS NULL`);
      }
      await writeAudit(transaction, actor, 'school_year_term_order_configured', schoolYear, { schoolYear, termIds });
      return { schoolYear, termIds };
    });
  }

  async function getAnnualManagementRecord(actorInput, annualEnrollmentInput) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    const pool = await getPool();
    const actorId = normalizeId(actorInput, 'user');
    const actorResult = await pool.request().input('actorId', sql.Int, actorId)
      .query(`SELECT role FROM users WHERE id = @actorId AND is_active = 1 AND role IN ('registrar', 'database_admin')`);
    if (!actorResult.recordset?.length) throw new AnnualEnrollmentError('Your registrar access is no longer active. Sign in again.', 403);
    const parentResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT annual.id AS annual_enrollment_id, annual.student_id, annual.school_year, annual.grade_level,
          annual.voucher_code, annual.voucher_category, annual.intake_status, annual.intake_kind,
          annual.entry_term_number, annual.enrollment_start_date, annual.account_activation_pending, annual.pre_enrollment_id,
          source.applicant_kind AS source_applicant_kind,
          classification.id AS transferee_classification_event_id, classification.reason AS transferee_classification_reason,
          classification.changed_at AS transferee_classification_changed_at,
          student.student_no, student.lrn, student.sex,
          annual.esc_id, annual.eform_status, annual.eform_remarks, annual.lis_status, annual.lis_remarks,
          annual.vms_status, annual.vms_remarks, annual.acquaintance_waiver_status, annual.acquaintance_party,
          annual.educational_tour_status, annual.internal_agreement_remarks, annual.modules_claimed_date,
          annual.student_id_claimed_date, annual.uniform_claimed_date, annual.pe_uniform_claimed_date,
          student.first_name, student.middle_name, student.last_name, student.suffix, student.birth_date,
          student.sex, student.address, student.phone, student.status AS student_status,
          student_account.email AS student_email,
          confirmation.id AS registrar_confirmation_id, confirmation.confirmed_at AS registrar_confirmed_at,
          confirmation.assessment_id AS registrar_assessment_id,
          confirmation.schedule_id AS registrar_schedule_id,
          confirmation.schedule_version AS registrar_schedule_version,
          confirmation.voucher_code_snapshot AS registrar_voucher_code_snapshot,
          confirmation.payable_total AS registrar_payable_total,
          handoff.id AS registrar_handoff_id, handoff.handoff_version AS registrar_handoff_version,
          handoff.prerequisite_fingerprint AS registrar_handoff_fingerprint,
          handoff.clearance_fingerprint AS registrar_clearance_fingerprint,
          handoff.activation_attempt_status AS registrar_handoff_status,
          handoff.handed_off_at AS registrar_handed_off_at,
          handoff.handed_off_by AS registrar_handed_off_by,
          activation.id AS entry_activation_id, activation.activated_at AS entry_activated_at,
          activation.entry_dp_state AS activated_entry_dp_state
        FROM annual_enrollments AS annual INNER JOIN students AS student ON student.id = annual.student_id
        LEFT JOIN pre_enrollments AS source ON source.id = annual.pre_enrollment_id
        LEFT JOIN annual_intake_classification_events AS classification
          ON classification.annual_enrollment_id = annual.id AND classification.pre_enrollment_id = annual.pre_enrollment_id
        LEFT JOIN users AS student_account ON student_account.id = student.user_id
        LEFT JOIN annual_registrar_confirmations AS confirmation ON confirmation.annual_enrollment_id = annual.id
        LEFT JOIN (
          SELECT ranked.* FROM (
            SELECT handoff.*, ROW_NUMBER() OVER (PARTITION BY handoff.annual_enrollment_id
              ORDER BY handoff.handoff_version DESC, handoff.id DESC) AS handoff_rank
            FROM annual_registrar_handoff_events AS handoff
          ) AS ranked WHERE ranked.handoff_rank = 1
        ) AS handoff ON handoff.annual_enrollment_id = annual.id
        LEFT JOIN annual_entry_activations AS activation ON activation.annual_enrollment_id = annual.id
        WHERE annual.id = @annualEnrollmentId`);
    const parent = parentResult.recordset?.[0];
    if (!parent) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
    const termsResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT enrollment.id AS enrollment_id, enrollment.annual_term_number, enrollment.enrollment_status,
          enrollment.term_scope_status, enrollment.section_id, enrollment.enrolled_at, enrollment.finalized_at,
          term.id AS academic_term_id, term.term, section.name AS section_name, section.cluster, section.strand,
          section.adviser, section.modality, section.modular_subtype
        FROM enrollments AS enrollment INNER JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
        LEFT JOIN sections AS section ON section.id = enrollment.section_id AND section.academic_term_id = enrollment.academic_term_id
        WHERE enrollment.annual_enrollment_id = @annualEnrollmentId ORDER BY enrollment.annual_term_number`);
    const tagsResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT tag.id, tag.tag_type, tag.label, tag.note, tag.effective_term_from, tag.effective_term_to,
          tag.created_at, staff.first_name AS actor_first_name, staff.last_name AS actor_last_name
        FROM annual_enrollment_tags AS tag INNER JOIN users AS account ON account.id = tag.recorded_by
        LEFT JOIN staff_profiles AS staff ON staff.user_id = account.id
        WHERE tag.annual_enrollment_id = @annualEnrollmentId ORDER BY tag.created_at, tag.id`);
    const subjectsResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT assignment.id AS student_subject_id, enrollment.id AS enrollment_id, enrollment.annual_term_number,
          term.term, subject.id AS subject_id, subject.subject_code, subject.subject_name,
          special.id AS special_subject_id, special.arrangement_type, special.modular_subtype, special.prepaid_arrangement_note,
          CASE WHEN charge.id IS NULL THEN 0 ELSE 1 END AS has_billable_charge
        FROM enrollments AS enrollment
        INNER JOIN student_subjects AS assignment ON assignment.enrollment_id = enrollment.id
        INNER JOIN subjects AS subject ON subject.id = assignment.subject_id
        INNER JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
        LEFT JOIN annual_special_subjects AS special ON special.student_subject_id = assignment.id
        LEFT JOIN v_finance_effective_assessed_charges AS charge ON charge.special_subject_id = special.id
        WHERE enrollment.annual_enrollment_id = @annualEnrollmentId AND enrollment.term_scope_status = 'applicable'
        ORDER BY enrollment.annual_term_number, subject.subject_code, assignment.id`);
    const scheduleResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT assignment.id AS student_subject_id, schedule.day_of_week,
          TIME_FORMAT(schedule.start_time, '%H:%i') AS schedule_start_time,
          TIME_FORMAT(schedule.end_time, '%H:%i') AS schedule_end_time, schedule.room
        FROM enrollments AS enrollment
        INNER JOIN student_subjects AS assignment ON assignment.enrollment_id = enrollment.id
        LEFT JOIN teacher_assignments AS teacher_assignment ON teacher_assignment.academic_term_id = enrollment.academic_term_id
          AND teacher_assignment.section_id = enrollment.section_id AND teacher_assignment.subject_id = assignment.subject_id
          AND teacher_assignment.is_active = 1
        LEFT JOIN class_schedules AS schedule ON schedule.assignment_id = teacher_assignment.id
        WHERE enrollment.annual_enrollment_id = @annualEnrollmentId AND enrollment.term_scope_status = 'applicable'
        ORDER BY assignment.id, schedule.day_of_week, schedule.start_time, schedule.id`);
    const schedulesBySubject = new Map();
    for (const schedule of scheduleResult.recordset || []) {
      const subjectId = Number(schedule.student_subject_id);
      const schedules = schedulesBySubject.get(subjectId) || [];
      if (schedule.day_of_week || schedule.schedule_start_time || schedule.schedule_end_time || schedule.room) {
        schedules.push({ day_of_week: schedule.day_of_week, schedule_start_time: schedule.schedule_start_time,
          schedule_end_time: schedule.schedule_end_time, room: schedule.room });
      }
      schedulesBySubject.set(subjectId, schedules);
    }
    const administrationHistoryResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT revision.revision_group, revision.field_name, revision.before_value, revision.after_value,
          revision.created_at, revision.actor_id, staff.first_name AS actor_first_name, staff.last_name AS actor_last_name
        FROM annual_enrollment_admin_revisions AS revision
        LEFT JOIN staff_profiles AS staff ON staff.user_id = revision.actor_id
        WHERE revision.annual_enrollment_id = @annualEnrollmentId ORDER BY revision.created_at DESC, revision.id DESC`);
    const departureResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT departure.id, departure.effective_date, departure.departure_type,
          departure.application_status, departure.application_review_reason,
          departure.effective_enrollment_id, effective.annual_term_number AS effective_term_number
        FROM finance_departure_cases AS departure
        LEFT JOIN enrollments AS effective ON effective.id = departure.effective_enrollment_id
        WHERE departure.annual_enrollment_id = @annualEnrollmentId LIMIT 1`);
    const departure = departureResult.recordset?.[0] || null;
    if (departure?.application_review_reason) {
      departure.application_review_message = DEPARTURE_CONFLICT_MESSAGES[departure.application_review_reason]
        || 'The scheduled departure needs Registrar review before any placement status changes.';
    }
    return { parent, departure,
      terms: termsResult.recordset || [], tags: tagsResult.recordset || [],
      subjects: (subjectsResult.recordset || []).map((subject) => ({ ...subject,
        schedules: schedulesBySubject.get(Number(subject.student_subject_id)) || [] })),
      administrationHistory: administrationHistoryResult.recordset || [] };
  }

  async function updateAnnualAdministrationDetails(actorInput, annualEnrollmentInput, input = {}) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    const normalized = normalizeAnnualAdministrationDetails(input);
    return runTransaction(async (transaction) => {
      const actorId = normalizeId(actorInput, 'user');
      const actorResult = await transaction.request().input('actorId', sql.Int, actorId)
        .query(`SELECT id, role FROM users
          WHERE id = @actorId AND is_active = 1 AND role = 'registrar' FOR UPDATE`);
      const actor = actorResult.recordset?.[0];
      if (!actor) throw new AnnualEnrollmentError('Your registrar access is no longer active. Sign in again.', 403);
      const currentResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`SELECT annual.id, annual.intake_status, annual.updated_at, student.status AS student_status,
            annual.esc_id, annual.eform_status, annual.eform_remarks, annual.lis_status, annual.lis_remarks,
            annual.vms_status, annual.vms_remarks, annual.acquaintance_waiver_status, annual.acquaintance_party,
            annual.educational_tour_status, annual.internal_agreement_remarks, annual.modules_claimed_date,
            annual.student_id_claimed_date, annual.uniform_claimed_date, annual.pe_uniform_claimed_date
          FROM annual_enrollments AS annual
          INNER JOIN students AS student ON student.id = annual.student_id
          WHERE annual.id = @annualEnrollmentId FOR UPDATE`);
      const current = currentResult.recordset?.[0];
      if (!current || current.intake_status === 'legacy') throw new AnnualEnrollmentError('Annual enrollment not found or is read-only.', 404);
      if (current.student_status === 'archived') throw new AnnualEnrollmentError('Archived student history is read-only.', 409);
      const changed = ANNUAL_ADMIN_REVISION_FIELDS.filter(([column, inputName]) =>
        profileFieldValue(current[column]) !== profileFieldValue(normalized[inputName]));
      if (!changed.length) return { annualEnrollmentId, changedFields: [], unchanged: true };
      const request = transaction.request();
      for (const [, inputName, type, maxLength] of ANNUAL_ADMIN_REVISION_FIELDS) {
        request.input(inputName, type === 'date' ? sql.Date : sql.NVarChar(maxLength), normalized[inputName]);
      }
      await request.input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`UPDATE annual_enrollments SET esc_id = @escId, eform_status = @eformStatus, eform_remarks = @eformRemarks,
          lis_status = @lisStatus, lis_remarks = @lisRemarks, vms_status = @vmsStatus, vms_remarks = @vmsRemarks,
          acquaintance_waiver_status = @acquaintanceWaiverStatus, acquaintance_party = @acquaintanceParty,
          educational_tour_status = @educationalTourStatus, internal_agreement_remarks = @internalAgreementRemarks,
          modules_claimed_date = @modulesClaimedDate, student_id_claimed_date = @studentIdClaimedDate,
          uniform_claimed_date = @uniformClaimedDate, pe_uniform_claimed_date = @peUniformClaimedDate,
          updated_at = UTC_TIMESTAMP(6) WHERE id = @annualEnrollmentId`);
      const revisionGroup = crypto.randomUUID();
      for (const [fieldName, inputName] of changed) {
        await transaction.request()
          .input('revisionGroup', sql.UniqueIdentifier, revisionGroup)
          .input('annualEnrollmentId', sql.Int, annualEnrollmentId)
          .input('actorId', sql.Int, actor.id)
          .input('fieldName', sql.NVarChar(50), fieldName)
          .input('beforeValue', sql.NVarChar(sql.MAX), profileFieldValue(current[fieldName]))
          .input('afterValue', sql.NVarChar(sql.MAX), profileFieldValue(normalized[inputName]))
          .query(`INSERT INTO annual_enrollment_admin_revisions
            (revision_group, annual_enrollment_id, actor_id, field_name, before_value, after_value)
            VALUES (@revisionGroup, @annualEnrollmentId, @actorId, @fieldName, @beforeValue, @afterValue)`);
      }
      await transaction.request()
        .input('actorId', sql.Int, actor.id)
        .input('action', sql.NVarChar(100), `${actor.role}.annual_administration_updated`)
        .input('entityId', sql.NVarChar(100), String(annualEnrollmentId))
        .input('details', sql.NVarChar(sql.MAX), JSON.stringify({ annualEnrollmentId, changedFields: changed.map(([field]) => field) }))
        .query(`INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json)
          VALUES (@actorId, @action, 'annual_enrollment', @entityId, @details)`);
      return { annualEnrollmentId, changedFields: changed.map(([field]) => field), unchanged: false };
    });
  }

  async function correctAnnualNewIntakeToTransferee(actorInput, annualEnrollmentInput, input = {}) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    const reason = printable(input.reason || '', 'Correction reason', 500, { required: true });
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const owner = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query('SELECT student_id FROM annual_enrollments WHERE id = @annualEnrollmentId');
      const studentId = Number(owner.recordset?.[0]?.student_id);
      if (!Number.isSafeInteger(studentId) || studentId < 1) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
      const student = await debtRevisions.lockStudent(transaction, studentId);
      if (!student) throw new AnnualEnrollmentError('Student record not found.', 404);
      const currentResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`SELECT annual.id, annual.student_id, annual.intake_kind, annual.intake_status, annual.pre_enrollment_id,
            annual.readmission_evaluation_id, annual.readmission_evaluation_version,
            student.status AS student_status, source.applicant_kind, source.readmission_evaluation_id AS source_evaluation_id,
            source.readmission_evaluation_version AS source_evaluation_version, source.status AS source_status,
            source.created_by_role, existing.id AS classification_event_id
          FROM annual_enrollments AS annual
          INNER JOIN students AS student ON student.id = annual.student_id
          LEFT JOIN pre_enrollments AS source ON source.id = annual.pre_enrollment_id
          LEFT JOIN annual_intake_classification_events AS existing
            ON existing.annual_enrollment_id = annual.id AND existing.pre_enrollment_id = annual.pre_enrollment_id
          WHERE annual.id = @annualEnrollmentId FOR UPDATE`);
      const current = currentResult.recordset?.[0];
      if (!current) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
      if (current.intake_kind === 'transferee' && current.classification_event_id) {
        return { annualEnrollmentId, alreadyCorrected: true, classificationEventId: Number(current.classification_event_id) };
      }
      if (current.intake_kind !== 'new' || current.intake_status !== 'pending' || current.student_status === 'archived'
        || !current.pre_enrollment_id || current.applicant_kind !== 'new' || current.source_status !== 'enrollment_started'
        || current.created_by_role !== 'front_desk' || current.readmission_evaluation_id || current.readmission_evaluation_version
        || current.source_evaluation_id || current.source_evaluation_version) {
        throw new AnnualEnrollmentError('Only an unactivated, pending New intake with its original Front Desk source can be corrected to Transferee.', 409);
      }
      const closed = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`SELECT (SELECT id FROM annual_entry_activations WHERE annual_enrollment_id = @annualEnrollmentId LIMIT 1) AS activation_id,
            (SELECT id FROM annual_registrar_confirmations WHERE annual_enrollment_id = @annualEnrollmentId LIMIT 1) AS confirmation_id`);
      if (closed.recordset?.[0]?.activation_id || closed.recordset?.[0]?.confirmation_id) {
        throw new AnnualEnrollmentError('An activated or historically confirmed intake cannot be reclassified.', 409);
      }
      const updated = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`UPDATE annual_enrollments SET intake_kind = 'transferee', updated_at = UTC_TIMESTAMP(6)
          WHERE id = @annualEnrollmentId AND intake_status = 'pending' AND intake_kind = 'new'`);
      if (updated.rowsAffected?.at(-1) !== 1) throw new AnnualEnrollmentError('The annual intake changed. Reload and review it again.', 409);
      const inserted = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('sourceId', sql.Char(36), current.pre_enrollment_id).input('reason', sql.NVarChar(500), reason)
        .input('actorId', sql.Int, actor.id)
        .query(`INSERT INTO annual_intake_classification_events
          (annual_enrollment_id, pre_enrollment_id, from_kind, to_kind, reason, changed_by)
          VALUES (@annualEnrollmentId, @sourceId, 'new', 'transferee', @reason, @actorId)`);
      if (!Number.isSafeInteger(Number(inserted.insertId)) || Number(inserted.insertId) < 1) {
        throw new Error('Transferee classification correction insert returned no identifier.');
      }
      await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`UPDATE annual_registrar_handoff_events SET activation_attempt_status = 'registrar_review_required',
            last_activation_attempt_at = UTC_TIMESTAMP(6), last_activation_error_code = 'intake_classification_changed'
          WHERE annual_enrollment_id = @annualEnrollmentId AND activation_attempt_status <> 'activated'`);
      await writeAudit(transaction, actor, 'annual_intake_classification_corrected', annualEnrollmentId, {
        sourcePreEnrollmentId: String(current.pre_enrollment_id).toLowerCase(), from: 'new', to: 'transferee',
        classificationEventId: Number(inserted.insertId)
      });
      return { annualEnrollmentId, classificationEventId: Number(inserted.insertId), alreadyCorrected: false };
    });
  }

  async function getTransfereeAcademicReviewBinding(actorInput, annualEnrollmentInput) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    const pool = await getPool();
    await requireRegistrar(pool.request(), actorInput);
    const annualResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT annual.intake_kind, annual.pre_enrollment_id, source.applicant_kind,
          classification.id AS classification_event_id
        FROM annual_enrollments AS annual
        LEFT JOIN pre_enrollments AS source ON source.id = annual.pre_enrollment_id
        LEFT JOIN annual_intake_classification_events AS classification
          ON classification.annual_enrollment_id = annual.id AND classification.pre_enrollment_id = annual.pre_enrollment_id
        WHERE annual.id = @annualEnrollmentId`);
    const annual = annualResult.recordset?.[0];
    if (!annual) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
    if (annual.intake_kind !== 'transferee' || (annual.applicant_kind !== 'transferee' && !annual.classification_event_id)) {
      return { required: false, approvedReview: null, latestReviewVersion: null };
    }
    const result = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT id, review_version, review_status FROM transferee_academic_review_revisions
        WHERE annual_enrollment_id = @annualEnrollmentId ORDER BY review_version DESC LIMIT 1`);
    const row = result.recordset?.[0];
    const latestVersion = Number(row?.review_version || 0);
    return { required: true,
      approvedReview: row?.review_status === 'approved' ? { id: Number(row.id), version: latestVersion } : null,
      latestReviewVersion: latestVersion };
  }

  async function recordAnnualTag(actorInput, annualEnrollmentInput, input = {}) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    const tagType = input.tagType;
    if (!['internal', 'athlete', 'performer', 'named_arrangement'].includes(tagType)) throw new AnnualEnrollmentError('Choose a supported enrollment tag.');
    const label = printable(input.label || '', 'Tag name', 120, { required: true });
    const note = printable(input.note || '', 'Staff note', 500);
    const effectiveTermFrom = input.effectiveTermFrom ? Number(input.effectiveTermFrom) : null;
    const effectiveTermTo = input.effectiveTermTo ? Number(input.effectiveTermTo) : null;
    if ((effectiveTermFrom === null) !== (effectiveTermTo === null)
      || effectiveTermFrom !== null && (!Number.isInteger(effectiveTermFrom) || !Number.isInteger(effectiveTermTo)
        || effectiveTermFrom < 1 || effectiveTermTo > 3 || effectiveTermFrom > effectiveTermTo)) {
      throw new AnnualEnrollmentError('Choose an effective term range from Term 1 through Term 3, or leave both blank for the full year.');
    }
    const idempotencyKey = normalizeUuid(input.idempotencyKey, 'tag submission');
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ annualEnrollmentId, tagType, label, note, effectiveTermFrom, effectiveTermTo })).digest('hex');
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const parentResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`SELECT annual.id, annual.intake_status, annual.entry_term_number, student.status AS student_status
          FROM annual_enrollments AS annual
          INNER JOIN students AS student ON student.id = annual.student_id
          WHERE annual.id = @annualEnrollmentId FOR UPDATE`);
      const parent = parentResult.recordset?.[0];
      if (!parent || parent.intake_status === 'legacy') throw new AnnualEnrollmentError('Annual enrollment not found or is read-only.', 404);
      if (parent.student_status === 'archived') throw new AnnualEnrollmentError('Archived student history is read-only.', 409);
      if (effectiveTermFrom !== null && Number(effectiveTermFrom) < Number(parent.entry_term_number || 1)) {
        throw new AnnualEnrollmentError('Enrollment tags cannot be scoped to terms before the student’s entry term.');
      }
      const prior = await transaction.request().input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .query('SELECT id, request_fingerprint FROM annual_enrollment_tags WHERE idempotency_key = @idempotencyKey FOR UPDATE');
      if (prior.recordset?.[0]) {
        if (prior.recordset[0].request_fingerprint !== fingerprint) throw new AnnualEnrollmentError('This tag token was already used for different details.', 409);
        return { tagId: prior.recordset[0].id, alreadyRecorded: true };
      }
      const inserted = await transaction.request()
        .input('annualEnrollmentId', sql.Int, annualEnrollmentId).input('tagType', sql.NVarChar(30), tagType)
        .input('label', sql.NVarChar(120), label).input('note', sql.NVarChar(500), note)
        .input('termFrom', sql.TinyInt, effectiveTermFrom).input('termTo', sql.TinyInt, effectiveTermTo)
        .input('actorId', sql.Int, actor.id).input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .input('fingerprint', sql.Char(64), fingerprint)
        .query(`INSERT INTO annual_enrollment_tags
            (annual_enrollment_id, tag_type, label, note, effective_term_from, effective_term_to, recorded_by, idempotency_key, request_fingerprint)
          VALUES (@annualEnrollmentId, @tagType, @label, @note, @termFrom, @termTo, @actorId, @idempotencyKey, @fingerprint)`);
      const tagId = inserted.insertId;
      if (!Number.isSafeInteger(tagId) || tagId < 1) throw new Error('Annual enrollment tag insert returned no identifier.');
      await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId).input('actorId', sql.Int, actor.id)
        .input('reason', sql.NVarChar(1000), note || label).query(`INSERT INTO annual_workflow_events (annual_enrollment_id, actor_id, event_type, reason)
          VALUES (@annualEnrollmentId, @actorId, 'enrollment_tag_recorded', @reason)`);
      await writeAudit(transaction, actor, 'annual_enrollment_tag_recorded', tagId, { annualEnrollmentId, tagType, label, effectiveTermFrom, effectiveTermTo });
      return { tagId };
    });
  }

  async function addSpecialSubject(actorInput, annualEnrollmentInput, input = {}) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    const studentSubjectId = normalizeId(input.studentSubjectId, 'student subject assignment');
    const arrangementType = input.arrangementType;
    if (!['internal', 'athlete', 'performer', 'modular', 'other'].includes(arrangementType)) throw new AnnualEnrollmentError('Choose a supported special-subject arrangement.');
    const modularSubtype = printable(input.modularSubtype || '', 'Modular subtype', 80);
    const prepaidNote = printable(input.prepaidArrangementNote || '', 'Prepaid arrangement note', 500);
    if (arrangementType === 'modular' && !modularSubtype) throw new AnnualEnrollmentError('Enter the modular subtype.');
    const idempotencyKey = normalizeUuid(input.idempotencyKey, 'special-subject submission');
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ annualEnrollmentId, studentSubjectId, arrangementType, modularSubtype, prepaidNote })).digest('hex');
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const assignmentResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('studentSubjectId', sql.Int, studentSubjectId)
        .query(`SELECT annual.id AS annual_enrollment_id, annual.student_id, annual.intake_status,
            student.status AS student_status, enrollment.id AS enrollment_id, enrollment.term_scope_status,
            enrollment.enrollment_status, subject.id AS subject_id
          FROM student_subjects AS assignment
          INNER JOIN enrollments AS enrollment ON enrollment.id = assignment.enrollment_id
          INNER JOIN annual_enrollments AS annual ON annual.id = enrollment.annual_enrollment_id
          INNER JOIN students AS student ON student.id = annual.student_id
          INNER JOIN subjects AS subject ON subject.id = assignment.subject_id
          WHERE assignment.id = @studentSubjectId AND annual.id = @annualEnrollmentId FOR UPDATE`);
      const assignment = assignmentResult.recordset?.[0];
      if (!assignment || assignment.intake_status === 'legacy') throw new AnnualEnrollmentError('Choose an assigned subject for this annual enrollment.', 409);
      if (assignment.student_status === 'archived') throw new AnnualEnrollmentError('Archived student history is read-only.', 409);
      if (assignment.term_scope_status !== 'applicable' || !['pending_payment', 'enrolled'].includes(assignment.enrollment_status)) {
        throw new AnnualEnrollmentError('Only an applicable student subject can be marked as a special-subject arrangement.', 409);
      }
      const priorToken = await transaction.request().input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .query('SELECT id, request_fingerprint FROM annual_special_subjects WHERE idempotency_key = @idempotencyKey FOR UPDATE');
      if (priorToken.recordset?.[0]) {
        if (priorToken.recordset[0].request_fingerprint !== fingerprint) throw new AnnualEnrollmentError('This special-subject token was already used for different details.', 409);
        return { specialSubjectId: priorToken.recordset[0].id, alreadyRecorded: true };
      }
      const existing = await transaction.request().input('studentSubjectId', sql.Int, studentSubjectId)
        .query('SELECT id FROM annual_special_subjects WHERE student_subject_id = @studentSubjectId FOR UPDATE');
      if (existing.recordset?.length) throw new AnnualEnrollmentError('This subject already has a special-subject record.', 409);
      const inserted = await transaction.request()
        .input('annualEnrollmentId', sql.Int, annualEnrollmentId).input('enrollmentId', sql.Int, assignment.enrollment_id)
        .input('studentId', sql.Int, assignment.student_id).input('studentSubjectId', sql.Int, studentSubjectId)
        .input('arrangementType', sql.NVarChar(30), arrangementType).input('modularSubtype', sql.NVarChar(80), modularSubtype)
        .input('prepaidNote', sql.NVarChar(500), prepaidNote).input('actorId', sql.Int, actor.id)
        .input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey).input('fingerprint', sql.Char(64), fingerprint)
        .query(`INSERT INTO annual_special_subjects
            (annual_enrollment_id, enrollment_id, student_id, student_subject_id, arrangement_type,
              modular_subtype, prepaid_arrangement_note, recorded_by, idempotency_key, request_fingerprint)
          VALUES (@annualEnrollmentId, @enrollmentId, @studentId, @studentSubjectId, @arrangementType,
            @modularSubtype, @prepaidNote, @actorId, @idempotencyKey, @fingerprint)`);
      const specialSubjectId = inserted.insertId;
      if (!Number.isSafeInteger(specialSubjectId) || specialSubjectId < 1) throw new Error('Special-subject insert returned no identifier.');
      await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('enrollmentId', sql.Int, assignment.enrollment_id).input('actorId', sql.Int, actor.id)
        .input('reason', sql.NVarChar(1000), arrangementType)
        .query(`INSERT INTO annual_workflow_events (annual_enrollment_id, enrollment_id, actor_id, event_type, reason)
          VALUES (@annualEnrollmentId, @enrollmentId, @actorId, 'special_subject_recorded', @reason)`);
      await writeAudit(transaction, actor, 'special_subject_recorded', specialSubjectId, {
        annualEnrollmentId, enrollmentId: assignment.enrollment_id, studentSubjectId, arrangementType
      });
      return { specialSubjectId };
    });
  }

  async function previewDeparture(actorInput, annualEnrollmentInput, enrollmentInput, input = undefined) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    const enrollmentId = normalizeId(enrollmentInput, 'enrollment');
    const details = input === undefined ? null : normalizeDepartureDetails(input);
    const pool = await getPool();
    await requireRegistrar(pool.request(), actorInput);
    const result = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .input('enrollmentId', sql.Int, enrollmentId)
      .query(`SELECT annual.id AS annual_enrollment_id, annual.school_year, annual.entry_term_number,
          annual.student_id AS annual_student_id, annual.intake_status, annual.enrollment_start_date,
          student.status AS student_status,
          enrollment.id AS enrollment_id, enrollment.annual_term_number, enrollment.enrollment_status,
          enrollment.student_id, enrollment.annual_enrollment_id AS enrollment_annual_id,
          enrollment.term_scope_status, term.school_year AS term_school_year, term.term, section.name AS section_name,
          CASE WHEN EXISTS (SELECT 1 FROM student_subjects AS assignment WHERE assignment.enrollment_id = enrollment.id)
            THEN 1 ELSE 0 END AS academic_activity_review_required
        FROM enrollments AS enrollment
        INNER JOIN annual_enrollments AS annual ON annual.id = enrollment.annual_enrollment_id
        INNER JOIN students AS student ON student.id = annual.student_id
        INNER JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
        LEFT JOIN sections AS section ON section.id = enrollment.section_id AND section.academic_term_id = enrollment.academic_term_id
        WHERE annual.id = @annualEnrollmentId AND annual.id = (SELECT annual_enrollment_id FROM enrollments WHERE id = @enrollmentId)
          AND enrollment.annual_term_number >= (SELECT annual_term_number FROM enrollments WHERE id = @enrollmentId)
          AND enrollment.term_scope_status = 'applicable'
        ORDER BY enrollment.annual_term_number`);
    const rows = result.recordset || [];
    if (!rows.some((row) => Number(row.enrollment_id) === enrollmentId)) throw new AnnualEnrollmentError('Choose an applicable term placement in this annual enrollment.', 404);
    const source = rows.find((row) => Number(row.enrollment_id) === enrollmentId);
    if (!['pending', 'enrolled'].includes(source.intake_status)) {
      throw new AnnualEnrollmentError('Choose an applicable placement from a current annual enrollment.', 409);
    }
    if (source.student_status === 'archived') throw new AnnualEnrollmentError('Archived student history is read-only.', 409);
    if (rows.some((row) => Number(row.student_id) !== Number(source.annual_student_id)
      || Number(row.enrollment_annual_id) !== annualEnrollmentId
      || row.school_year !== row.term_school_year)) {
      throw new AnnualEnrollmentError('An affected placement does not match its annual student and school-year records.', 409);
    }
    if (rows.some((row) => !['pending_payment', 'enrolled'].includes(row.enrollment_status))) {
      throw new AnnualEnrollmentError('A term in the departure range has already changed status.', 409);
    }
    if (details) {
      const startDate = source.enrollment_start_date instanceof Date
        ? source.enrollment_start_date.toISOString().slice(0, 10)
        : source.enrollment_start_date ? String(source.enrollment_start_date).slice(0, 10) : null;
      if (startDate && details.effectiveDate < startDate) {
        throw new AnnualEnrollmentError('The departure date cannot precede the enrollment start date.', 409);
      }
    }
    return rows;
  }

  async function createDepartureCase(actorInput, annualEnrollmentInput, enrollmentInput, input = {}) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    const enrollmentId = normalizeId(enrollmentInput, 'enrollment');
    const { departureType, effectiveDate, reason } = normalizeDepartureDetails(input);
    const idempotencyKey = normalizeUuid(input.idempotencyKey, 'departure submission');
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ annualEnrollmentId, enrollmentId, departureType, effectiveDate, reason })).digest('hex');
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const existingToken = await transaction.request().input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .query(`SELECT id, effective_enrollment_id, request_fingerprint, application_status, application_review_reason
          FROM finance_departure_cases WHERE idempotency_key = @idempotencyKey FOR UPDATE`);
      if (existingToken.recordset?.[0]) {
        const prior = existingToken.recordset[0];
        if (Number(prior.effective_enrollment_id) !== enrollmentId || prior.request_fingerprint !== fingerprint) {
          throw new AnnualEnrollmentError('This departure token was already used for different details.', 409);
        }
        return { departureCaseId: prior.id, applicationStatus: prior.application_status,
          applicationReviewReason: prior.application_review_reason, alreadyRecorded: true };
      }
      const sourceResult = await transaction.request().input('enrollmentId', sql.Int, enrollmentId)
        .input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`SELECT enrollment.id, enrollment.student_id, enrollment.academic_term_id,
            enrollment.annual_enrollment_id, enrollment.annual_term_number,
            enrollment.term_scope_status, enrollment.enrollment_status, annual.intake_status,
            annual.student_id AS annual_student_id,
            annual.intake_kind, annual.pre_enrollment_id, annual.readmission_evaluation_id,
            annual.readmission_evaluation_version, annual.continuity_source_annual_enrollment_id,
            annual.school_year, annual.grade_level, annual.entry_term_number,
            annual.enrollment_start_date, term.school_year AS term_school_year,
            student.status AS student_status
          FROM enrollments AS enrollment
          INNER JOIN annual_enrollments AS annual ON annual.id = enrollment.annual_enrollment_id
          INNER JOIN students AS student ON student.id = annual.student_id
          INNER JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
          WHERE enrollment.id = @enrollmentId AND annual.id = @annualEnrollmentId FOR UPDATE`);
      const source = sourceResult.recordset?.[0];
      if (!source || !['pending', 'enrolled'].includes(source.intake_status) || source.term_scope_status !== 'applicable') {
        throw new AnnualEnrollmentError('Choose an applicable placement from a current annual enrollment.', 409);
      }
      if (Number(source.student_id) !== Number(source.annual_student_id)
        || source.school_year !== source.term_school_year) {
        throw new AnnualEnrollmentError('The selected placement does not match its annual student and school-year records.', 409);
      }
      if (source.student_status === 'archived') throw new AnnualEnrollmentError('Archived student history is read-only.', 409);
      if (!['pending_payment', 'enrolled'].includes(source.enrollment_status)) throw new AnnualEnrollmentError('This placement has already changed status.', 409);
      const enrollmentStartDate = source.enrollment_start_date instanceof Date
        ? source.enrollment_start_date.toISOString().slice(0, 10)
        : source.enrollment_start_date ? String(source.enrollment_start_date).slice(0, 10) : null;
      if (enrollmentStartDate && effectiveDate < enrollmentStartDate) {
        throw new AnnualEnrollmentError('The departure date cannot precede the enrollment start date.', 409);
      }
      const priorCase = await transaction.request().input('annualEnrollmentId', sql.Int, source.annual_enrollment_id)
        .query('SELECT id FROM finance_departure_cases WHERE annual_enrollment_id = @annualEnrollmentId FOR UPDATE');
      if (priorCase.recordset?.length) throw new AnnualEnrollmentError('A departure case already exists for this annual enrollment.', 409);
      const termsResult = await transaction.request().input('annualEnrollmentId', sql.Int, source.annual_enrollment_id)
        .input('termNumber', sql.TinyInt, source.annual_term_number)
        .query(`SELECT enrollment.id, enrollment.student_id, enrollment.annual_enrollment_id,
            enrollment.academic_term_id, enrollment.annual_term_number, enrollment.term_scope_status,
            enrollment.enrollment_status, annual.school_year, term.school_year AS term_school_year,
            annual.student_id AS annual_student_id,
            CASE WHEN EXISTS (SELECT 1 FROM student_subjects AS assignment
              WHERE assignment.enrollment_id = enrollment.id) THEN 1 ELSE 0 END AS has_academic_activity
          FROM enrollments AS enrollment
          INNER JOIN annual_enrollments AS annual ON annual.id = enrollment.annual_enrollment_id
          INNER JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
          WHERE enrollment.annual_enrollment_id = @annualEnrollmentId AND enrollment.term_scope_status = 'applicable'
            AND enrollment.annual_term_number >= @termNumber
          ORDER BY enrollment.annual_term_number FOR UPDATE`);
      const affected = termsResult.recordset || [];
      if (affected.some((row) => Number(row.student_id) !== Number(source.student_id)
        || Number(row.annual_student_id) !== Number(source.student_id)
        || Number(row.annual_enrollment_id) !== Number(source.annual_enrollment_id)
        || row.school_year !== source.school_year || row.term_school_year !== source.school_year)) {
        throw new AnnualEnrollmentError('An affected placement does not match its annual student and school-year records.', 409);
      }
      if (affected.some((row) => !['pending_payment', 'enrolled'].includes(row.enrollment_status))) {
        throw new AnnualEnrollmentError('A later applicable term already changed status. Review its history before recording a departure.', 409);
      }
      if (!affected.some((row) => Number(row.id) === enrollmentId)) throw new AnnualEnrollmentError('No applicable departure placements remain.', 409);
      const today = todayProvider();
      const applicationStatus = effectiveDate > today ? 'scheduled' : 'applied';
      const inserted = await transaction.request()
        .input('annualEnrollmentId', sql.Int, source.annual_enrollment_id).input('effectiveEnrollmentId', sql.Int, enrollmentId)
        .input('effectiveDate', sql.Date, effectiveDate).input('departureType', sql.NVarChar(20), departureType)
        .input('reason', sql.NVarChar(1000), reason).input('actorId', sql.Int, actor.id)
        .input('applicationStatus', sql.VarChar(20), applicationStatus)
        .input('studentId', sql.Int, source.student_id).input('schoolYear', sql.VarChar(20), source.school_year)
        .input('gradeLevel', sql.VarChar(20), source.grade_level).input('entryTermNumber', sql.TinyInt, source.entry_term_number)
        .input('intakeKind', sql.VarChar(20), source.intake_kind).input('preEnrollmentId', sql.UniqueIdentifier, source.pre_enrollment_id)
        .input('readmissionEvaluationId', sql.UniqueIdentifier, source.readmission_evaluation_id)
        .input('readmissionEvaluationVersion', sql.Int, source.readmission_evaluation_version)
        .input('continuitySourceId', sql.Int, source.continuity_source_annual_enrollment_id)
        .input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey).input('fingerprint', sql.Char(64), fingerprint)
        .query(`INSERT INTO finance_departure_cases
            (annual_enrollment_id, effective_enrollment_id, effective_date, departure_type, reason, recorded_by,
              idempotency_key, request_fingerprint, application_status, student_id_at_recording,
              school_year_at_recording, grade_level_at_recording, entry_term_number_at_recording,
              intake_kind_at_recording, pre_enrollment_id_at_recording, readmission_evaluation_id_at_recording,
              readmission_evaluation_version_at_recording, continuity_source_annual_enrollment_id_at_recording,
              application_updated_at)
          VALUES (@annualEnrollmentId, @effectiveEnrollmentId, @effectiveDate, @departureType, @reason, @actorId,
            @idempotencyKey, @fingerprint, @applicationStatus, @studentId, @schoolYear, @gradeLevel,
            @entryTermNumber, @intakeKind, @preEnrollmentId, @readmissionEvaluationId,
            @readmissionEvaluationVersion, @continuitySourceId,
            CASE WHEN @applicationStatus = 'applied' THEN UTC_TIMESTAMP(3) ELSE NULL END)`);
      const departureCaseId = inserted.insertId;
      if (!Number.isSafeInteger(departureCaseId) || departureCaseId < 1) throw new Error('Departure case insert returned no identifier.');
      const beforeStatuses = [];
      for (const affectedTerm of affected) {
        await transaction.request().input('departureCaseId', sql.BigInt, departureCaseId)
          .input('enrollmentId', sql.Int, affectedTerm.id).input('studentId', sql.Int, affectedTerm.student_id)
          .input('annualId', sql.Int, affectedTerm.annual_enrollment_id)
          .input('academicTermId', sql.Int, affectedTerm.academic_term_id)
          .input('termNumber', sql.TinyInt, affectedTerm.annual_term_number)
          .input('schoolYear', sql.VarChar(20), affectedTerm.term_school_year)
          .input('termScopeStatus', sql.VarChar(20), affectedTerm.term_scope_status)
          .input('status', sql.VarChar(20), affectedTerm.enrollment_status)
          .input('activityReview', sql.Bit, affectedTerm.has_academic_activity)
          .input('applicationStatus', sql.VarChar(20), applicationStatus)
          .query(`INSERT INTO finance_departure_case_terms
            (departure_case_id, enrollment_id, academic_activity_review_required, enrollment_status_at_recording,
              student_id_at_recording, annual_enrollment_id_at_recording, academic_term_id_at_recording,
              annual_term_number_at_recording, school_year_at_recording, term_scope_status_at_recording,
              enrollment_status_at_application, academic_activity_review_required_at_application, applied_at)
            VALUES (@departureCaseId, @enrollmentId, @activityReview, @status, @studentId, @annualId,
              @academicTermId, @termNumber, @schoolYear, @termScopeStatus,
              CASE WHEN @applicationStatus = 'applied' THEN @status ELSE NULL END,
              CASE WHEN @applicationStatus = 'applied' THEN @activityReview ELSE NULL END,
              CASE WHEN @applicationStatus = 'applied' THEN UTC_TIMESTAMP(3) ELSE NULL END)`);
        beforeStatuses.push({ enrollmentId: Number(affectedTerm.id), status: affectedTerm.enrollment_status });
        if (applicationStatus === 'applied') {
          const changed = await transaction.request().input('enrollmentId', sql.Int, affectedTerm.id)
            .input('status', sql.NVarChar(30), departureType).input('sourceStatus', sql.VarChar(20), affectedTerm.enrollment_status)
            .query(`UPDATE enrollments SET enrollment_status = @status
              WHERE id = @enrollmentId AND enrollment_status = @sourceStatus AND term_scope_status = 'applicable'`);
          if (changed.rowsAffected?.[0] !== 1) throw new AnnualEnrollmentError('A placement changed while departure was being recorded.', 409);
          await transaction.request().input('annualEnrollmentId', sql.Int, source.annual_enrollment_id)
            .input('enrollmentId', sql.Int, affectedTerm.id).input('actorId', sql.Int, actor.id)
            .input('reason', sql.NVarChar(1000), reason)
            .query(`INSERT INTO annual_workflow_events (annual_enrollment_id, enrollment_id, actor_id, event_type, reason)
              VALUES (@annualEnrollmentId, @enrollmentId, @actorId, 'departure_recorded', @reason)`);
        }
      }
      await transaction.request().input('caseId', sql.BigInt, departureCaseId)
        .input('eventType', sql.VarChar(20), applicationStatus)
        .input('source', sql.VarChar(20), 'registrar').input('actorId', sql.Int, actor.id)
        .input('actorRole', sql.VarChar(20), actor.role)
        .input('details', sql.NVarChar(sql.MAX), JSON.stringify({
          effectiveDate, departureType, affectedEnrollmentIds: affected.map((row) => Number(row.id)), beforeStatuses
        }))
        .query(`INSERT INTO finance_departure_application_events
          (departure_case_id, event_type, source, actor_id, actor_role, details_json)
          VALUES (@caseId, @eventType, @source, @actorId, @actorRole, @details)`);
      if (applicationStatus === 'applied') await writeAudit(transaction, actor, 'annual_departure_recorded', departureCaseId, {
        annualEnrollmentId: source.annual_enrollment_id, effectiveEnrollmentId: enrollmentId,
        effectiveDate, departureType, affectedEnrollmentIds: affected.map((row) => row.id),
        academicActivityReviewEnrollmentIds: affected.filter((row) => row.has_academic_activity).map((row) => row.id)
      });
      else await writeAudit(transaction, actor, 'annual_departure_scheduled', departureCaseId, {
        annualEnrollmentId: source.annual_enrollment_id, effectiveEnrollmentId: enrollmentId,
        effectiveDate, departureType, affectedEnrollmentIds: affected.map((row) => row.id)
      });
      return { departureCaseId, applicationStatus, effectiveDate, affectedEnrollmentIds: affected.map((row) => row.id) };
    });
  }

  async function createAnnualIntake(actorInput, input = {}) {
    const sourceId = input.preEnrollmentId ? normalizeUuid(input.preEnrollmentId, 'pre-enrollment record') : null;
    if (!sourceId) throw new AnnualEnrollmentError('Start every new annual intake from a Ready for registrar front-desk record.', 409);
    const sourceVersion = sourceId ? Number(input.preEnrollmentVersion) : null;
    if (sourceId && (!Number.isSafeInteger(sourceVersion) || sourceVersion < 1)) {
      throw new AnnualEnrollmentError('Reload the pre-enrollment record before starting annual enrollment.', 409);
    }
    if (sourceId && normalizeUuid(input.idempotencyKey) !== sourceId) {
      throw new AnnualEnrollmentError('The enrollment submission token does not match this pre-enrollment record. Reload the form.', 409);
    }
    const entry = normalizeAnnualInput({ ...input, idempotencyKey: sourceId }, { preEnrollmentSource: true });
    const checklistUpdates = normalizeIntakeChecklistUpdates(input);
    if (checklistUpdates.length && typeof physicalChecklistService?.recordIntakeUpdatesInTransaction !== 'function') {
      throw new AnnualEnrollmentError('The paper checklist service is unavailable. Reload and try again.', 503);
    }
    const approvedProfileFields = (() => {
      const raw = input.approvedProfileFields == null ? [] : Array.isArray(input.approvedProfileFields)
        ? input.approvedProfileFields : [input.approvedProfileFields];
      if (raw.length > PROFILE_REVIEW_GROUPS.length) throw new AnnualEnrollmentError('Too many profile changes were selected.');
      const allowed = new Set(PROFILE_REVIEW_GROUPS.map(({ key }) => key));
      if (raw.some((field) => typeof field !== 'string' || !allowed.has(field)) || new Set(raw).size !== raw.length) {
        throw new AnnualEnrollmentError('Choose only the profile fields shown for approval.');
      }
      return [...raw].sort();
    })();
    const studentReviewSnapshot = input.studentReviewFingerprint || null;
    const checklistFingerprint = checklistUpdates.map(({ idempotencyKey, ...update }) => update);
    const fingerprintForEntry = (fingerprintEntry) => crypto.createHash('sha256')
      .update(JSON.stringify({ entry: fingerprintEntry, profileInput: null, checklistUpdates: checklistFingerprint })).digest('hex');
    const sourceEntryFingerprint = { ...entry, intakeKind: null, email: null, voucherCategory: null };
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ entry: sourceEntryFingerprint, checklistUpdates: checklistFingerprint,
      preEnrollmentId: sourceId, preEnrollmentVersion: sourceVersion, approvedProfileFields, studentReviewSnapshot })).digest('hex');
    const placeholderHash = entry.isReturning ? null : await hashPassword(createPassword(), BCRYPT_ROUNDS);
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);

      const priorResult = await transaction.request()
        .input('idempotencyKey', sql.UniqueIdentifier, entry.idempotencyKey)
        .query(`SELECT id AS annual_enrollment_id, student_id, request_fingerprint, voucher_category, pre_enrollment_id FROM annual_enrollments
          WHERE idempotency_key = @idempotencyKey FOR UPDATE`);
      if (priorResult.recordset?.[0]) {
        const prior = priorResult.recordset[0];
        if (sourceId) {
          if (String(prior.pre_enrollment_id || '').toLowerCase() !== sourceId || prior.request_fingerprint !== fingerprint) {
            throw new AnnualEnrollmentError('This pre-enrollment submission token was already used for different details.', 409);
          }
          return { annualEnrollmentId: prior.annual_enrollment_id,
            studentId: prior.student_id, alreadyCreated: true };
        }
        if (prior.pre_enrollment_id) {
          throw new AnnualEnrollmentError('This submission token belongs to a pre-enrollment conversion. Reload the registrar workspace.', 409);
        }
        const legacyFingerprint = fingerprintForEntry({ ...entry, voucherCategory: prior.voucher_category ?? null });
        if (prior.request_fingerprint !== fingerprint && prior.request_fingerprint !== legacyFingerprint) {
          throw new AnnualEnrollmentError('This submission token was already used for different annual enrollment details.', 409);
        }
        return { annualEnrollmentId: prior.annual_enrollment_id,
          studentId: prior.student_id, alreadyCreated: true };
      }

      let preEnrollment = null;
      if (sourceId) {
        const sourceResult = await transaction.request().input('preEnrollmentId', sql.Char(36), sourceId)
          .query(`SELECT source.* FROM pre_enrollments AS source WHERE source.id = @preEnrollmentId FOR UPDATE`);
        preEnrollment = sourceResult.recordset?.[0] || null;
        if (!preEnrollment) throw new AnnualEnrollmentError('The pre-enrollment record no longer exists.', 404);
        if (preEnrollment.created_by_role !== 'front_desk') throw new AnnualEnrollmentError('This paper record lacks recorded front-desk provenance and cannot start a new annual enrollment.', 409);
        if (preEnrollment.status !== 'ready_for_registrar' || Number(preEnrollment.version) !== sourceVersion) {
          throw new AnnualEnrollmentError('This pre-enrollment record changed after the enrollment form was opened. Reload and review it.', 409);
        }
        if (preEnrollment.school_year !== entry.schoolYear || preEnrollment.target_grade_level !== entry.gradeLevel) {
          throw new AnnualEnrollmentError('School year and grade must match the ready pre-enrollment record. Correct that record before starting enrollment.', 409);
        }
        if (!/^\d{12}$/.test(String(preEnrollment.lrn || ''))) {
          throw new AnnualEnrollmentError('The student LRN must match the ready pre-enrollment record. Correct that record before starting enrollment.', 409);
        }
        if (typeof input.lrn === 'string' && input.lrn.trim() && input.lrn.trim() !== preEnrollment.lrn) {
          throw new AnnualEnrollmentError('The submitted LRN does not match the saved front-desk record. Correct that record before starting enrollment.', 409);
        }
        if (!normalizeEmail(preEnrollment.email)) throw new AnnualEnrollmentError('A valid email must be saved to the front-desk record before enrollment can start.', 409);
        if (preEnrollment.applicant_kind === 'readmission') {
          const evaluation = await transaction.request().input('evaluationId', sql.Char(36), preEnrollment.readmission_evaluation_id)
            .query(`SELECT id, applicant_lrn, student_id, school_year, target_grade_level, status, version, curriculum_review_status
              FROM readmission_evaluations WHERE id = @evaluationId FOR UPDATE`);
          const bound = evaluation.recordset?.[0];
          if (!bound || bound.status !== 'accepted' || bound.curriculum_review_status !== 'resolved'
            || Number(bound.version) !== Number(preEnrollment.readmission_evaluation_version)
            || bound.applicant_lrn !== preEnrollment.lrn || bound.school_year !== preEnrollment.school_year
            || bound.target_grade_level !== preEnrollment.target_grade_level) {
            throw new AnnualEnrollmentError('The linked return evaluation is no longer accepted for this LRN, school year, grade, and revision.', 409);
          }
          preEnrollment.readmission = bound;
        } else if (preEnrollment.readmission_evaluation_id || preEnrollment.readmission_evaluation_version) {
          throw new AnnualEnrollmentError('Only an applicant returning after a break can carry a return evaluation.', 409);
        }
        entry.email = normalizeEmail(preEnrollment.email);
        if (!entry.email) throw new AnnualEnrollmentError('A valid email must be saved to the front-desk record before enrollment can start.', 409);
      }
      let profileInput = null;
      if (preEnrollment) {
        profileInput = validatePreEnrollmentStudentProfile(preEnrollment, entry.email);
      }
      if (!entry.isReturning && !validStudentActivationIdentity(profileInput?.lastName, profileInput?.birthDate)) {
        const recovery = preEnrollment
          ? 'Correct the saved paper record before starting intake.'
          : 'Enter a valid saved surname and past birth date before starting intake.';
        throw new AnnualEnrollmentError(`A saved surname and valid past birth date are required for the first student login. ${recovery}`, 409);
      }

      const termOrderResult = await transaction.request().input('schoolYear', sql.NVarChar(20), entry.schoolYear)
        .query(`SELECT configured.term_number, configured.academic_term_id, term.term
          FROM school_year_term_order AS configured
          INNER JOIN academic_terms AS term ON term.id = configured.academic_term_id
          WHERE configured.school_year = @schoolYear ORDER BY configured.term_number FOR UPDATE`);
      const termOrder = termOrderResult.recordset || [];
      if (termOrder.length !== 3 || termOrder.some((term, index) => Number(term.term_number) !== index + 1)) {
        throw new AnnualEnrollmentError('Configure an explicit Term 1, Term 2, and Term 3 order for this school year before intake.', 409);
      }
      const selectedSectionsResult = await transaction.request()
        .input('section1Id', sql.Int, entry.sectionIds[0])
        .input('section2Id', sql.Int, entry.sectionIds[1])
        .input('section3Id', sql.Int, entry.sectionIds[2])
        .input('schoolYear', sql.NVarChar(20), entry.schoolYear)
        .input('gradeLevel', sql.NVarChar(50), entry.gradeLevel)
        .input('entryTermNumber', sql.TinyInt, entry.entryTermNumber)
        .query(`SELECT section.id, section.grade_level, term.id AS academic_term_id,
            section.name, section.cluster, section.strand, term.school_year, term.term, configured.term_number
          FROM sections AS section
          INNER JOIN academic_terms AS term ON term.id = section.academic_term_id
          INNER JOIN school_year_term_order AS configured
            ON configured.academic_term_id = term.id AND configured.school_year = @schoolYear
          WHERE (section.id IN (@section1Id, @section2Id, @section3Id)
              AND term.school_year = @schoolYear)
            OR (term.school_year = @schoolYear AND section.grade_level = @gradeLevel
              AND configured.term_number >= @entryTermNumber) FOR UPDATE`);
      const sections = selectedSectionsResult.recordset || [];
      const selectedIds = entry.sectionIds.filter(Boolean);
      const selectedSections = new Map();
      for (const selectedId of selectedIds) {
        const matches = sections.filter((row) => Number(row.id) === selectedId);
        if (matches.length !== 1) throw new AnnualEnrollmentError('One or more selected sections are no longer available or mapped to this school year.', 409);
        selectedSections.set(selectedId, matches[0]);
      }
      for (let index = 0; index < entry.sectionIds.length; index += 1) {
        const sectionId = entry.sectionIds[index];
        if (index + 1 < entry.entryTermNumber && sectionId) {
          throw new AnnualEnrollmentError(`Term ${index + 1} is before the learner’s entry term and cannot have a section assignment.`, 409);
        }
        if (!sectionId) continue;
        const section = selectedSections.get(sectionId);
        if (!section || section.school_year !== entry.schoolYear || section.grade_level !== entry.gradeLevel
          || Number(section.term_number) !== index + 1 || Number(section.academic_term_id) !== Number(termOrder[index].academic_term_id)) {
          throw new AnnualEnrollmentError(`Choose a ${entry.gradeLevel} section mapped to Term ${index + 1} of ${entry.schoolYear}.`, 409);
        }
      }
      let resolvedSectionIds = [...entry.sectionIds];
      if (entry.sectionMode === 'same') {
        const entrySection = selectedSections.get(entry.sectionIds[entry.entryTermNumber - 1]);
        if (!entrySection) throw new AnnualEnrollmentError('Choose a section for the entry term before saving intake.');
        const candidatesByTerm = {};
        for (let termNumber = entry.entryTermNumber + 1; termNumber <= 3; termNumber += 1) {
          if (entry.sectionIds[termNumber - 1] || entry.sectionOverrides[termNumber - 1]) continue;
          const candidates = await transaction.request()
            .input('schoolYear', sql.NVarChar(20), entry.schoolYear)
            .input('gradeLevel', sql.NVarChar(50), entry.gradeLevel)
            .input('termNumber', sql.TinyInt, termNumber)
            .input('sectionName', sql.NVarChar(100), entrySection.name)
            .input('cluster', sql.NVarChar(80), entrySection.cluster)
            .input('strand', sql.NVarChar(80), entrySection.strand)
            .query(`SELECT section.id
              FROM sections AS section
              INNER JOIN academic_terms AS term ON term.id = section.academic_term_id
              INNER JOIN school_year_term_order AS configured
                ON configured.academic_term_id = term.id AND configured.school_year = @schoolYear
              WHERE term.school_year = @schoolYear AND section.grade_level = @gradeLevel
                AND configured.term_number = @termNumber AND section.name = @sectionName
                AND ((section.cluster = @cluster) OR (section.cluster IS NULL AND @cluster IS NULL))
                AND ((section.strand = @strand) OR (section.strand IS NULL AND @strand IS NULL)) FOR UPDATE`);
          candidatesByTerm[termNumber] = candidates.recordset || [];
        }
        resolvedSectionIds = applySameSectionDefaults({
          entryTermNumber: entry.entryTermNumber, sectionIds: entry.sectionIds,
          sectionOverrides: entry.sectionOverrides, candidatesByTerm
        });
      }

      let student;
      let actualIntakeKind;
      let activateOnFirstTerm = false;
      let activationSourceAnnualId = null;
      let continuitySourceAnnualId = null;
      if (entry.isReturning) {
        const studentResult = await transaction.request()
          .input('studentNo', sql.NVarChar(50), entry.studentNo)
          .query(`SELECT student.*,
              account.role AS linked_account_role, account.email, account.is_active
            FROM students AS student
            LEFT JOIN users AS account ON account.id = student.user_id
            WHERE student.student_no = @studentNo FOR UPDATE`);
        student = studentResult.recordset?.[0];
        if (!student) throw new AnnualEnrollmentError('No student record matches that student number.', 404);
        if (student.status === 'archived') throw new AnnualEnrollmentError('Archived student records cannot be enrolled.', 409);
        if (preEnrollment && student.lrn !== preEnrollment.lrn) {
          throw new AnnualEnrollmentError('Choose the existing student whose LRN matches the ready pre-enrollment record.', 409);
        }
        if (student.user_id && student.linked_account_role !== 'student') throw new AnnualEnrollmentError('The linked account is not a student login.', 409);
        if (student.user_id && !(student.is_active === true || student.is_active === 1)) {
          const authorization = await transaction.request().input('studentId', sql.Int, student.id)
            .query(`SELECT annual.id
              FROM annual_enrollments AS annual
              WHERE annual.student_id = @studentId AND annual.account_activation_pending = 1
              ORDER BY annual.created_at DESC, annual.id DESC LIMIT 1 FOR UPDATE`);
          if (authorization.recordset?.[0]) {
            activateOnFirstTerm = true;
            activationSourceAnnualId = Number(authorization.recordset[0].id);
          }
        }
      } else {
        let studentNo;
        try { studentNo = await allocateStudentNumber(transaction, sql, entry.schoolYear); }
        catch (error) {
          if (error instanceof StudentNumberAllocationError) throw new AnnualEnrollmentError(error.message, error.status);
          throw error;
        }
        const studentNoConflict = await transaction.request().input('studentNo', sql.NVarChar(50), studentNo)
          .query('SELECT id FROM students WHERE student_no = @studentNo LIMIT 1 FOR UPDATE');
        if (studentNoConflict.recordset?.length) throw new AnnualEnrollmentError('Automatic student number allocation conflicted with an existing record. Retry the intake.', 409);
        const lrnConflict = await transaction.request().input('lrn', sql.NVarChar(12), profileInput.lrn)
          .query('SELECT id FROM students WHERE lrn = @lrn LIMIT 1 FOR UPDATE');
        if (lrnConflict.recordset?.length) throw new AnnualEnrollmentError('That LRN is already in use.', 409);
        const emailConflict = await transaction.request().input('email', sql.NVarChar(255), entry.email)
          .query('SELECT id FROM users WHERE LOWER(email) = @email LIMIT 1 FOR UPDATE');
        const pendingEmailConflict = await transaction.request().input('email', sql.NVarChar(255), entry.email)
          .query(`SELECT id FROM pending_email_changes
            WHERE LOWER(new_email) = @email AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(6)
            LIMIT 1 FOR UPDATE`);
        if (emailConflict.recordset?.length || pendingEmailConflict.recordset?.length) {
          throw new AnnualEnrollmentError('That email address is already in use or reserved.', 409);
        }

        const userResult = await transaction.request()
          .input('email', sql.NVarChar(255), entry.email)
          .input('passwordHash', sql.NVarChar(255), placeholderHash)
          .query(`INSERT INTO users (email, password_hash, role, is_active, must_change_password)
            VALUES (@email, @passwordHash, 'student', 0, 1)`);
        const userId = userResult.insertId;
        if (!Number.isSafeInteger(userId) || userId < 1) throw new Error('Student login insert returned no identifier.');
        const profile = profileInput;
        const studentResult = await transaction.request()
          .input('userId', sql.Int, userId)
          .input('studentNo', sql.NVarChar(50), studentNo)
          .input('lrn', sql.NVarChar(12), profile.lrn)
          .input('firstName', sql.NVarChar(100), profile.firstName)
          .input('middleName', sql.NVarChar(100), profile.middleName)
          .input('lastName', sql.NVarChar(100), profile.lastName)
          .input('suffix', sql.NVarChar(20), profile.suffix)
          .input('birthDate', sql.Date, profile.birthDate)
          .input('sex', sql.NVarChar(20), profile.sex)
          .input('address', sql.NVarChar(500), profile.address)
          .input('addressBlockLotStreetPurok', sql.NVarChar(200), profile.addressBlockLotStreetPurok)
          .input('addressBarangay', sql.NVarChar(100), profile.addressBarangay)
          .input('addressCity', sql.NVarChar(100), profile.addressCity)
          .input('addressProvince', sql.NVarChar(100), profile.addressProvince)
          .input('addressZip', sql.Char(4), profile.addressZip)
          .input('phone', sql.NVarChar(50), profile.phone)
          .input('birthplace', sql.NVarChar(160), profile.birthplace)
          .input('facebookName', sql.NVarChar(120), profile.facebookName)
          .input('emergencyContactPerson', sql.NVarChar(160), profile.emergencyContactPerson)
          .input('emergencyContactRelationship', sql.NVarChar(80), profile.emergencyContactRelationship)
          .input('emergencyContactPhone', sql.NVarChar(50), profile.emergencyContactPhone)
          .input('emergencyContactAddress', sql.NVarChar(500), profile.emergencyContactAddress)
          .input('emergencyContactAddressBlockLotStreetPurok', sql.NVarChar(200), profile.emergencyContactAddressBlockLotStreetPurok)
          .input('emergencyContactAddressBarangay', sql.NVarChar(100), profile.emergencyContactAddressBarangay)
          .input('emergencyContactAddressCity', sql.NVarChar(100), profile.emergencyContactAddressCity)
          .input('emergencyContactAddressProvince', sql.NVarChar(100), profile.emergencyContactAddressProvince)
          .input('emergencyContactAddressZip', sql.Char(4), profile.emergencyContactAddressZip)
          .input('motherName', sql.NVarChar(160), profile.motherName)
          .input('motherPhone', sql.NVarChar(50), profile.motherPhone)
          .input('fatherName', sql.NVarChar(160), profile.fatherName)
          .input('fatherPhone', sql.NVarChar(50), profile.fatherPhone)
          .query(`INSERT INTO students
              (user_id, student_no, lrn, first_name, middle_name, last_name, suffix, birth_date, sex, address,
                address_block_lot_street_purok, address_barangay, address_city, address_province, address_zip, phone,
                birthplace, facebook_name,
                emergency_contact_person, emergency_contact_relationship, emergency_contact_phone, emergency_contact_address,
                emergency_contact_address_block_lot_street_purok, emergency_contact_address_barangay,
                emergency_contact_address_city, emergency_contact_address_province, emergency_contact_address_zip,
                mother_name, mother_phone, father_name, father_phone)
            VALUES (@userId, @studentNo, @lrn, @firstName, @middleName, @lastName, @suffix, @birthDate, @sex, @address,
              @addressBlockLotStreetPurok, @addressBarangay, @addressCity, @addressProvince, @addressZip, @phone, @birthplace, @facebookName,
              @emergencyContactPerson, @emergencyContactRelationship, @emergencyContactPhone, @emergencyContactAddress,
              @emergencyContactAddressBlockLotStreetPurok, @emergencyContactAddressBarangay,
              @emergencyContactAddressCity, @emergencyContactAddressProvince, @emergencyContactAddressZip,
              @motherName, @motherPhone, @fatherName, @fatherPhone)`);
        const studentId = studentResult.insertId;
        if (!Number.isSafeInteger(studentId) || studentId < 1) throw new Error('Student profile insert returned no identifier.');
        student = { id: studentId, user_id: userId, status: 'active', student_no: studentNo, email: entry.email };
        activateOnFirstTerm = true;
      }

      if (!entry.isReturning) {
        if (preEnrollment.applicant_kind === 'continuing') {
          throw new AnnualEnrollmentError('A continuing classification requires an explicit existing student selection.', 409);
        }
        if (preEnrollment.applicant_kind === 'readmission') {
          if (Number(preEnrollment.readmission?.student_id || 0) > 0) {
            throw new AnnualEnrollmentError('This accepted evaluation is linked to an existing student. Select that student instead of creating a new master record.', 409);
          }
          actualIntakeKind = 'readmission';
        } else {
          actualIntakeKind = preEnrollment.applicant_kind === 'transferee' ? 'transferee' : 'new';
        }
      } else {
        const targetYear = Number(String(entry.schoolYear).slice(0, 4));
        const history = await transaction.request().input('studentId', sql.Int, student.id)
          .input('schoolYear', sql.NVarChar(20), entry.schoolYear)
          .query(`SELECT annual.id, annual.school_year, annual.grade_level, annual.intake_status,
              EXISTS(SELECT 1 FROM finance_departure_cases AS departure
                WHERE departure.annual_enrollment_id = annual.id
                  AND departure.application_status IN ('applied', 'legacy_applied')) AS has_departure
            FROM annual_enrollments AS annual
            WHERE annual.student_id = @studentId AND annual.school_year < @schoolYear
            ORDER BY annual.school_year DESC, annual.id DESC FOR UPDATE`);
        const priorRows = history.recordset || [];
        const latest = priorRows[0] || null;
        const gradeProgressionValid = latest && (latest.grade_level === entry.gradeLevel
          || latest.grade_level === 'Grade 11' && entry.gradeLevel === 'Grade 12');
        const continuous = Boolean(latest && latest.school_year === `${targetYear - 1}-${targetYear}`
          && gradeProgressionValid
          && ['enrolled', 'legacy'].includes(latest.intake_status)
          && !(latest.has_departure === true || latest.has_departure === 1));
        if (continuous) {
          if (preEnrollment.applicant_kind !== 'continuing') {
            throw new AnnualEnrollmentError('Previous-year participation shows continuous progression. Correct the front-desk applicant classification before continuing.', 409);
          }
          if (preEnrollment.readmission_evaluation_id) throw new AnnualEnrollmentError('Continuous progression does not use a return evaluation.', 409);
          actualIntakeKind = 'continuing';
          continuitySourceAnnualId = Number(latest.id);
        } else {
          if (preEnrollment.applicant_kind === 'transferee') {
            if (preEnrollment.readmission_evaluation_id) throw new AnnualEnrollmentError('A transferee classification cannot carry a return evaluation.', 409);
            actualIntakeKind = 'transferee';
          } else {
          if (preEnrollment.applicant_kind !== 'readmission' || !preEnrollment.readmission) {
            throw new AnnualEnrollmentError('This existing student has a break in prior participation. An accepted return evaluation is required.', 409);
          }
          if (Number(preEnrollment.readmission.student_id || 0) !== Number(student.id)) {
            throw new AnnualEnrollmentError('The accepted return evaluation is not linked to the selected existing student. Reopen and re-accept the evaluation.', 409);
          }
          actualIntakeKind = 'readmission';
          }
        }

        if (studentReviewSnapshot !== profileReviewFingerprint(student)) {
          throw new AnnualEnrollmentError('The existing student profile changed after review. Reload the registrar workspace and review the current record.', 409);
        }
        const approved = new Set(approvedProfileFields);
        const profileFieldForColumn = new Map(REVIEWABLE_PROFILE_FIELDS.map(([key, column]) => [column, key]));
        const selectedColumns = PROFILE_REVIEW_GROUPS.filter(({ key }) => approved.has(key))
          .flatMap(({ key, columns }) => columns.map((column) => [key, column]));
        const storedValue = (column) => {
          const value = student[column];
          return value instanceof Date ? value.toISOString().slice(0, 10) : value == null ? '' : String(value);
        };
        const proposedValue = (key, column) => {
          const value = key === 'email' ? entry.email : profileInput?.[profileFieldForColumn.get(column)];
          return value == null ? '' : String(value);
        };
        const actualChanges = selectedColumns.filter(([key, column]) => storedValue(column) !== proposedValue(key, column));
        if (activateOnFirstTerm) {
          const activationLastName = actualChanges.some(([, column]) => column === 'last_name') ? profileInput.lastName : student.last_name;
          const activationBirthDate = actualChanges.some(([, column]) => column === 'birth_date') ? profileInput.birthDate : student.birth_date;
          if (!validStudentActivationIdentity(activationLastName, activationBirthDate)) {
            throw new AnnualEnrollmentError('The saved surname and valid past birth date are required for the first student login. Approve a valid profile correction or update the student record before intake.', 409);
          }
        }
        if (actualChanges.some(([key]) => key === 'email') && !student.user_id) {
          throw new AnnualEnrollmentError('A contact email can be changed only for a student with a linked student login.', 409);
        }
        const profileAssignments = actualChanges.filter(([key]) => key !== 'email');
        if (profileAssignments.length) {
          const updateRequest = transaction.request().input('studentId', sql.Int, student.id);
          const setClauses = [];
          for (const [key, column] of profileAssignments) {
            const type = column === 'birth_date' ? sql.Date : column.endsWith('_zip') ? sql.Char(4) : sql.NVarChar(sql.MAX);
            const sourceField = profileFieldForColumn.get(column);
            updateRequest.input(`profile_${column}`, type, profileInput[sourceField]);
            setClauses.push(`${column} = @profile_${column}`);
          }
          await updateRequest.query(`UPDATE students SET ${setClauses.join(', ')}, updated_at = UTC_TIMESTAMP(6) WHERE id = @studentId`);
        }
        const emailChange = actualChanges.find(([key]) => key === 'email');
        if (emailChange && student.user_id) {
          const email = entry.email;
          if (!email) throw new AnnualEnrollmentError('A valid email must be saved to the front-desk record before enrollment can start.', 409);
          const accountResult = await transaction.request().input('userId', sql.Int, student.user_id)
            .query('SELECT id, role FROM users WHERE id = @userId FOR UPDATE');
          const linkedAccount = accountResult.recordset?.[0];
          if (!linkedAccount || linkedAccount.role !== 'student') throw new AnnualEnrollmentError('The linked login is not a student account.', 409);
          const emailConflict = await transaction.request().input('email', sql.NVarChar(255), email).input('userId', sql.Int, student.user_id)
            .query('SELECT id FROM users WHERE LOWER(email) = @email AND id <> @userId LIMIT 1 FOR UPDATE');
          const pendingConflict = await transaction.request().input('email', sql.NVarChar(255), email).input('userId', sql.Int, student.user_id)
            .query(`SELECT id FROM pending_email_changes WHERE LOWER(new_email) = @email AND user_id <> @userId
              AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(6) LIMIT 1 FOR UPDATE`);
          if (emailConflict.recordset?.length || pendingConflict.recordset?.length) throw new AnnualEnrollmentError('That email address is already in use or reserved.', 409);
          await transaction.request().input('userId', sql.Int, student.user_id)
            .query('UPDATE pending_email_changes SET consumed_at = UTC_TIMESTAMP(6) WHERE user_id = @userId AND consumed_at IS NULL');
          await transaction.request().input('userId', sql.Int, student.user_id)
            .query('UPDATE two_factor_codes SET consumed_at = UTC_TIMESTAMP(6) WHERE user_id = @userId AND consumed_at IS NULL');
          await transaction.request().input('userId', sql.Int, student.user_id)
            .query('UPDATE password_reset_tokens SET consumed_at = UTC_TIMESTAMP(6) WHERE user_id = @userId AND consumed_at IS NULL');
          const accountUpdated = await transaction.request().input('userId', sql.Int, student.user_id)
            .input('email', sql.NVarChar(255), email)
            .query(`UPDATE users SET email = @email, auth_session_version = UUID(), updated_at = UTC_TIMESTAMP(6)
              WHERE id = @userId AND role = 'student'`);
          if (accountUpdated.rowsAffected?.[0] !== 1) throw new AnnualEnrollmentError('The student email changed while the profile was being saved. Reload and review it.', 409);
        }
        if (actualChanges.length) {
          const revisionGroup = crypto.randomUUID();
          for (const [key, column] of actualChanges) {
            const beforeValue = student[column] ?? null;
            const afterValue = key === 'email' ? entry.email : profileInput[profileFieldForColumn.get(column)] ?? null;
            if (String(beforeValue ?? '') === String(afterValue ?? '')) continue;
            await transaction.request().input('revisionGroup', sql.UniqueIdentifier, revisionGroup)
              .input('studentId', sql.Int, student.id).input('actorId', sql.Int, actor.id)
              .input('fieldName', sql.NVarChar(60), column).input('beforeValue', sql.NVarChar(sql.MAX), beforeValue === null ? null : String(beforeValue))
              .input('afterValue', sql.NVarChar(sql.MAX), afterValue === null ? null : String(afterValue))
              .query(`INSERT INTO student_profile_revisions (revision_group, student_id, actor_id, field_name, before_value, after_value)
                VALUES (@revisionGroup, @studentId, @actorId, @fieldName, @beforeValue, @afterValue)`);
          }
          await transaction.request().input('auditActorId', sql.Int, actor.id)
            .input('studentEntityId', sql.NVarChar(100), String(student.id))
            .input('auditDetails', sql.NVarChar(sql.MAX), JSON.stringify({ annualSourceId: sourceId,
              approvedFields: approvedProfileFields, changedFields: actualChanges.map(([, column]) => column) }))
            .query(`INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json)
              VALUES (@auditActorId, 'registrar.student_profile_reviewed', 'student', @studentEntityId, @auditDetails)`);
          if (emailChange) {
            await transaction.request().input('auditActorId', sql.Int, actor.id)
              .input('userEntityId', sql.NVarChar(100), String(student.user_id))
              .input('auditDetails', sql.NVarChar(sql.MAX), JSON.stringify({ studentId: student.id, annualSourceId: sourceId,
                authSessionsInvalidated: true, emailChangeReason: 'registrar-approved returning-student profile correction' }))
              .query(`INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json)
                VALUES (@auditActorId, 'registrar.student_account_email_updated', 'user', @userEntityId, @auditDetails)`);
          }
        }
      }

      const existingAnnualResult = await transaction.request()
        .input('studentId', sql.Int, student.id)
        .input('schoolYear', sql.NVarChar(20), entry.schoolYear)
        .query(`SELECT id FROM annual_enrollments
          WHERE student_id = @studentId AND school_year = @schoolYear FOR UPDATE`);
      if (existingAnnualResult.recordset?.length) {
        throw new AnnualEnrollmentError('This student already has an annual enrollment for the selected school year.', 409);
      }

      const annualResult = await transaction.request()
        .input('studentId', sql.Int, student.id)
        .input('schoolYear', sql.NVarChar(20), entry.schoolYear)
        .input('gradeLevel', sql.NVarChar(50), entry.gradeLevel)
        .input('voucherCode', sql.NVarChar(10), entry.voucherCode)
        .input('intakeKind', sql.NVarChar(20), actualIntakeKind)
        .input('entryTermNumber', sql.TinyInt, entry.entryTermNumber)
        .input('enrollmentStartDate', sql.Date, entry.enrollmentStartDate)
        .input('activationPending', sql.Bit, activateOnFirstTerm)
        .input('continuitySourceAnnualEnrollmentId', sql.Int, continuitySourceAnnualId)
        .input('actorId', sql.Int, actor.id)
        .input('preEnrollmentId', sql.Char(36), sourceId)
        .input('readmissionEvaluationId', sql.Char(36), preEnrollment.readmission_evaluation_id || null)
        .input('readmissionEvaluationVersion', sql.Int, preEnrollment.readmission_evaluation_version || null)
        .input('idempotencyKey', sql.UniqueIdentifier, entry.idempotencyKey)
        .input('requestFingerprint', sql.Char(64), fingerprint)
        .query(`INSERT INTO annual_enrollments
            (student_id, school_year, grade_level, voucher_code, voucher_category, intake_kind, entry_term_number,
              enrollment_start_date, account_activation_pending, created_by, pre_enrollment_id, readmission_evaluation_id,
              readmission_evaluation_version, idempotency_key, request_fingerprint, continuity_source_annual_enrollment_id)
          VALUES (@studentId, @schoolYear, @gradeLevel, @voucherCode, NULL, @intakeKind, @entryTermNumber,
            @enrollmentStartDate, @activationPending, @actorId, @preEnrollmentId, @readmissionEvaluationId,
            @readmissionEvaluationVersion, @idempotencyKey, @requestFingerprint, @continuitySourceAnnualEnrollmentId)`);
      const annualEnrollmentId = annualResult.insertId;
      if (!Number.isSafeInteger(annualEnrollmentId) || annualEnrollmentId < 1) throw new Error('Annual enrollment insert returned no identifier.');
      if (activationSourceAnnualId) {
        await transaction.request().input('sourceAnnualEnrollmentId', sql.Int, activationSourceAnnualId)
          .query(`UPDATE annual_enrollments SET account_activation_pending = 0, updated_at = UTC_TIMESTAMP(6)
            WHERE id = @sourceAnnualEnrollmentId AND account_activation_pending = 1`);
        await writeAudit(transaction, actor, 'account_activation_authorization_carried', annualEnrollmentId, {
          sourceAnnualEnrollmentId: activationSourceAnnualId, targetAnnualEnrollmentId: annualEnrollmentId
        });
      }

      const enrollmentIds = [];
      for (let index = 0; index < termOrder.length; index += 1) {
        const termNumber = index + 1;
        const context = termOrder[index];
        const sectionId = resolvedSectionIds[index];
        const isApplicable = termNumber >= entry.entryTermNumber;
        const enrollmentStatus = isApplicable ? 'pending_payment' : 'not_applicable';
        const enrollmentResult = await transaction.request()
          .input('studentId', sql.Int, student.id)
          .input('termId', sql.Int, context.academic_term_id)
          .input('sectionId', sql.Int, sectionId)
          .input('annualEnrollmentId', sql.Int, annualEnrollmentId)
          .input('termNumber', sql.TinyInt, termNumber)
          .input('enrollmentStatus', sql.NVarChar(30), enrollmentStatus)
          .input('termScopeStatus', sql.NVarChar(20), isApplicable ? 'applicable' : 'not_applicable')
          .input('enrolledAt', sql.Date, entry.enrollmentStartDate)
          .query(`INSERT INTO enrollments
              (student_id, academic_term_id, section_id, enrollment_status, annual_enrollment_id, annual_term_number,
                term_scope_status, enrolled_at)
            VALUES (@studentId, @termId, @sectionId, @enrollmentStatus, @annualEnrollmentId, @termNumber,
              @termScopeStatus, @enrolledAt)`);
        const enrollmentId = enrollmentResult.insertId;
        if (!Number.isSafeInteger(enrollmentId) || enrollmentId < 1) throw new Error('Term enrollment insert returned no identifier.');
        enrollmentIds.push(enrollmentId);
        if (isApplicable) {
          await transaction.request()
            .input('enrollmentId', sql.Int, enrollmentId)
            .query(`INSERT INTO term_finance_approvals (enrollment_id, status) VALUES (@enrollmentId, 'pending')`);
        }
      }
      const physicalChecklistEventIds = checklistUpdates.length
        ? await physicalChecklistService.recordIntakeUpdatesInTransaction(transaction, actor.id, student.id, entry.gradeLevel, checklistUpdates)
        : [];
      await transaction.request()
        .input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('actorId', sql.Int, actor.id)
        .query(`INSERT INTO annual_enrollment_events (annual_enrollment_id, actor_id, event_type)
          VALUES (@annualEnrollmentId, @actorId, 'created')`);
      if (preEnrollment) {
        const nextSourceVersion = sourceVersion + 1;
        const sourceUpdated = await transaction.request()
          .input('preEnrollmentId', sql.Char(36), sourceId).input('expectedVersion', sql.Int, sourceVersion)
          .input('nextVersion', sql.Int, nextSourceVersion).input('actorId', sql.Int, actor.id)
          .query(`UPDATE pre_enrollments SET status = 'enrollment_started', version = @nextVersion,
              updated_by = @actorId, updated_at = UTC_TIMESTAMP(3)
            WHERE id = @preEnrollmentId AND version = @expectedVersion AND status = 'ready_for_registrar'`);
        if (sourceUpdated.rowsAffected?.[0] !== 1) {
          throw new AnnualEnrollmentError('This pre-enrollment record changed while enrollment was being saved. Retry after reloading it.', 409);
        }
        await transaction.request().input('preEnrollmentId', sql.Char(36), sourceId).input('actorId', sql.Int, actor.id)
          .input('annualEnrollmentId', sql.Int, annualEnrollmentId).input('sourceVersion', sql.Int, nextSourceVersion)
          .query(`INSERT INTO pre_enrollment_events
            (pre_enrollment_id, actor_id, event_type, version, from_status, to_status, details_json)
            VALUES (@preEnrollmentId, @actorId, 'enrollment_started', @sourceVersion,
              'ready_for_registrar', 'enrollment_started', JSON_OBJECT('annualEnrollmentId', @annualEnrollmentId))`);
      }
      const auditDetails = {
        studentId: student.id, schoolYear: entry.schoolYear, gradeLevel: entry.gradeLevel,
        intakeKind: actualIntakeKind, entryTermNumber: entry.entryTermNumber, enrollmentStartDate: entry.enrollmentStartDate,
        voucherCode: entry.voucherCode, enrollmentIds,
        physicalChecklistEventIds
      };
      if (sourceId) auditDetails.preEnrollmentId = sourceId;
      await writeAudit(transaction, actor, 'annual_enrollment_created', annualEnrollmentId, {
        ...auditDetails
      });
      return { annualEnrollmentId, enrollmentIds, studentId: student.id, studentNo: student.student_no || null,
        isNewStudent: activateOnFirstTerm, physicalChecklistEventIds };
    });
  }

  async function listAnnualEnrollmentCounts(actorInput, filters = {}) {
    const pool = await getPool();
    const actorId = normalizeId(actorInput, 'user');
    const filterSchoolYear = filters.schoolYear ? printable(filters.schoolYear, 'School year', 20) : null;
    const filterGradeLevel = filters.gradeLevel ? printable(filters.gradeLevel, 'Grade level', 50) : null;
    const filterVoucher = filters.voucherCode ? printable(filters.voucherCode, 'Voucher', 10) : null;
    const filterTermId = filters.termId ? normalizeId(filters.termId, 'academic term') : null;
    const filterSectionId = filters.sectionId ? normalizeId(filters.sectionId, 'section') : null;
    const filterCluster = filters.cluster ? printable(filters.cluster, 'Cluster', 80) : null;
    const filterStrand = filters.strand ? printable(filters.strand, 'Strand', 80) : null;
    const filterStatus = filters.status ? printable(filters.status, 'Status', 20) : null;
    const filterStudentStatus = filters.studentStatus ? printable(filters.studentStatus, 'Student status', 20) : null;
    const searchTerm = filters.search ? printable(filters.search, 'Search', 100) : null;
    if (filterVoucher && !['PUB', 'ESC', 'NV'].includes(filterVoucher)) throw new AnnualEnrollmentError('Choose PUB, ESC, or NV.');
    if (filterStatus && !['pending_payment', 'enrolled', 'cancelled', 'dropped', 'transferred'].includes(filterStatus)) {
      throw new AnnualEnrollmentError('Choose a valid term placement status.');
    }
    if (filterStudentStatus && filterStudentStatus !== 'active') throw new AnnualEnrollmentError('Choose active student records.');
    const actorResult = await pool.request().input('actorId', sql.Int, actorId)
      .query(`SELECT role FROM users WHERE id = @actorId AND is_active = 1 AND role IN ('registrar', 'database_admin')`);
    if (!actorResult.recordset?.length) throw new AnnualEnrollmentError('Your registrar access is no longer active. Sign in again.', 403);
    const result = await pool.request()
      .input('schoolYear', sql.NVarChar(20), filterSchoolYear)
      .input('gradeLevel', sql.NVarChar(50), filterGradeLevel)
      .input('voucherCode', sql.NVarChar(10), filterVoucher)
      .input('termId', sql.Int, filterTermId)
      .input('sectionId', sql.Int, filterSectionId)
      .input('cluster', sql.NVarChar(80), filterCluster)
      .input('strand', sql.NVarChar(80), filterStrand)
      .input('status', sql.NVarChar(20), filterStatus)
      .input('studentStatus', sql.NVarChar(20), filterStudentStatus)
      .input('searchPattern', sql.NVarChar(204), searchTerm ? `%${searchTerm.replace(/[~%_[\]]/g, (character) => `~${character}`)}%` : null)
      .query(`SELECT annual.school_year, annual.grade_level, term.id AS academic_term_id, term.term,
          enrollment.annual_term_number,
          COALESCE(section.name, 'Unassigned') AS section_name,
          COALESCE(section.cluster, 'Not recorded') AS cluster,
          COALESCE(section.strand, 'Not recorded') AS strand,
          COALESCE(student.sex, 'Not recorded') AS gender,
          enrollment.enrollment_status,
          COUNT(DISTINCT annual.student_id) AS student_count
        FROM annual_enrollments AS annual
        INNER JOIN students AS student ON student.id = annual.student_id
        INNER JOIN enrollments AS enrollment ON enrollment.annual_enrollment_id = annual.id
        INNER JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
        LEFT JOIN sections AS section ON section.id = enrollment.section_id AND section.academic_term_id = enrollment.academic_term_id
        WHERE annual.intake_status <> 'legacy' AND enrollment.term_scope_status = 'applicable'
          AND (@schoolYear IS NULL OR annual.school_year = @schoolYear)
          AND (@gradeLevel IS NULL OR annual.grade_level = @gradeLevel)
          AND (@voucherCode IS NULL OR annual.voucher_code = @voucherCode)
          AND (@termId IS NULL OR term.id = @termId)
          AND (@sectionId IS NULL OR section.id = @sectionId)
          AND (@cluster IS NULL OR section.cluster = @cluster)
          AND (@strand IS NULL OR section.strand = @strand)
          AND (@status IS NULL OR enrollment.enrollment_status = @status)
          AND (@studentStatus IS NULL OR student.status = @studentStatus)
          AND (@searchPattern IS NULL OR student.student_no LIKE @searchPattern ESCAPE '~'
            OR CONCAT_WS(' ', student.first_name, NULLIF(student.middle_name, ''), student.last_name, NULLIF(student.suffix, '')) LIKE @searchPattern ESCAPE '~')
        GROUP BY annual.school_year, annual.grade_level, term.id, term.term, enrollment.annual_term_number,
          section.name, section.cluster, section.strand, student.sex, enrollment.enrollment_status
        ORDER BY annual.school_year DESC, annual.grade_level, enrollment.annual_term_number,
          section.name, section.strand, student.sex, enrollment.enrollment_status`);
    return result.recordset || [];
  }

  async function listAnnualEnrollments(actorInput, filters = {}) {
    const pool = await getPool();
    const actorId = normalizeId(actorInput, 'user');
    const filterSchoolYear = filters.schoolYear ? printable(filters.schoolYear, 'School year', 20) : null;
    const filterGradeLevel = filters.gradeLevel ? printable(filters.gradeLevel, 'Grade level', 50) : null;
    const filterVoucher = filters.voucherCode ? printable(filters.voucherCode, 'Voucher', 10) : null;
    const filterTermId = filters.termId ? normalizeId(filters.termId, 'academic term') : null;
    const filterSectionId = filters.sectionId ? normalizeId(filters.sectionId, 'section') : null;
    const filterCluster = filters.cluster ? printable(filters.cluster, 'Cluster', 80) : null;
    const filterStrand = filters.strand ? printable(filters.strand, 'Strand', 80) : null;
    const filterStatus = filters.status ? printable(filters.status, 'Status', 20) : null;
    const filterStudentStatus = filters.studentStatus ? printable(filters.studentStatus, 'Student status', 20) : null;
    const searchTerm = filters.search ? printable(filters.search, 'Search', 100) : null;
    if (filterVoucher && !['PUB', 'ESC', 'NV'].includes(filterVoucher)) throw new AnnualEnrollmentError('Choose PUB, ESC, or NV.');
    if (filterStatus && !['pending_payment', 'enrolled', 'cancelled', 'dropped', 'transferred'].includes(filterStatus)) throw new AnnualEnrollmentError('Choose a valid term placement status.');
    if (filterStudentStatus && filterStudentStatus !== 'active') throw new AnnualEnrollmentError('Choose active student records.');
    const actorResult = await pool.request().input('actorId', sql.Int, actorId)
      .query(`SELECT role FROM users WHERE id = @actorId AND is_active = 1 AND role IN ('registrar', 'database_admin')`);
    if (!actorResult.recordset?.length) throw new AnnualEnrollmentError('Your registrar access is no longer active. Sign in again.', 403);
    const result = await pool.request()
      .input('schoolYear', sql.NVarChar(20), filterSchoolYear)
      .input('gradeLevel', sql.NVarChar(50), filterGradeLevel)
      .input('voucherCode', sql.NVarChar(10), filterVoucher)
      .input('termId', sql.Int, filterTermId)
      .input('sectionId', sql.Int, filterSectionId)
      .input('cluster', sql.NVarChar(80), filterCluster)
      .input('strand', sql.NVarChar(80), filterStrand)
      .input('status', sql.NVarChar(20), filterStatus)
      .input('studentStatus', sql.NVarChar(20), filterStudentStatus)
      .input('searchPattern', sql.NVarChar(204), searchTerm ? `%${searchTerm.replace(/[~%_[\]]/g, (character) => `~${character}`)}%` : null)
      .query(`SELECT annual.id AS annual_enrollment_id, annual.student_id, annual.school_year,
          annual.grade_level, annual.voucher_code, annual.voucher_category, annual.intake_status,
          annual.intake_kind, annual.entry_term_number, annual.enrollment_start_date,
          student.student_no, student.lrn, student.sex, student.first_name, student.middle_name, student.last_name, student.suffix,
          enrollment.id AS enrollment_id, enrollment.annual_term_number, enrollment.enrollment_status,
          enrollment.term_scope_status, enrollment.enrolled_at, enrollment.finalized_at,
          term.term, term.id AS academic_term_id, section.id AS section_id, section.name AS section_name,
          section.cluster, section.strand, section.adviser, section.modality, section.modular_subtype,
          assessment.voucher_code_snapshot AS assessed_voucher_code, assessment.schedule_version AS assessed_schedule_version,
          confirmation.id AS registrar_confirmation_id,
          CASE WHEN voucher_event.event_type = 'voucher_review_flagged' THEN 1 ELSE 0 END AS voucher_review_required,
          voucher_event.reason AS voucher_review_reason,
          CASE WHEN clearance.event_type IS NULL THEN NULL WHEN clearance.event_type = 'signed' THEN 'signed' ELSE 'not signed' END AS signed_clearance_status
        FROM annual_enrollments AS annual
        INNER JOIN students AS student ON student.id = annual.student_id
        LEFT JOIN enrollments AS enrollment ON enrollment.annual_enrollment_id = annual.id
        LEFT JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
        LEFT JOIN sections AS section ON section.id = enrollment.section_id AND section.academic_term_id = enrollment.academic_term_id
        LEFT JOIN annual_assessments AS assessment ON assessment.annual_enrollment_id = annual.id
        LEFT JOIN annual_registrar_confirmations AS confirmation ON confirmation.annual_enrollment_id = annual.id
        LEFT JOIN (
          SELECT latest.annual_enrollment_id, latest.event_type, latest.reason
          FROM (
            SELECT annual_event.annual_enrollment_id, annual_event.event_type, annual_event.reason,
              ROW_NUMBER() OVER (PARTITION BY annual_event.annual_enrollment_id
                ORDER BY annual_event.created_at DESC, annual_event.id DESC) AS event_rank
            FROM annual_enrollment_events AS annual_event
            WHERE annual_event.event_type IN ('voucher_review_flagged', 'voucher_review_resolved')
          ) AS latest
          WHERE latest.event_rank = 1
        ) AS voucher_event ON voucher_event.annual_enrollment_id = annual.id
        LEFT JOIN (
          SELECT latest.enrollment_id, latest.event_type
          FROM (
            SELECT clearance_event.enrollment_id, clearance_event.event_type,
              ROW_NUMBER() OVER (PARTITION BY clearance_event.enrollment_id
                ORDER BY clearance_event.created_at DESC, clearance_event.id DESC) AS event_rank
            FROM term_clearance_events AS clearance_event
          ) AS latest
          WHERE latest.event_rank = 1
        ) AS clearance ON clearance.enrollment_id = enrollment.id
        WHERE annual.intake_status <> 'legacy'
          AND (@searchPattern IS NULL OR student.student_no LIKE @searchPattern ESCAPE '~'
            OR CONCAT_WS(' ', student.first_name, NULLIF(student.middle_name, ''), student.last_name, NULLIF(student.suffix, '')) LIKE @searchPattern ESCAPE '~')
          AND (@termId IS NULL OR term.id = @termId)
          AND (@sectionId IS NULL OR section.id = @sectionId)
          AND (@cluster IS NULL OR section.cluster = @cluster)
          AND (@strand IS NULL OR section.strand = @strand)
          AND (@schoolYear IS NULL OR annual.school_year = @schoolYear)
          AND (@gradeLevel IS NULL OR annual.grade_level = @gradeLevel)
          AND (@voucherCode IS NULL OR annual.voucher_code = @voucherCode)
          AND (@status IS NULL OR enrollment.enrollment_status = @status)
          AND (@studentStatus IS NULL OR student.status = @studentStatus)
        ORDER BY annual.school_year DESC, annual.id DESC, enrollment.annual_term_number`);
    return result.recordset || [];
  }

  async function listAnnualEnrollmentsPage(actorInput, filters = {}) {
    const pool = await getPool();
    const actorId = normalizeId(actorInput, 'user');
    const filterSchoolYear = filters.schoolYear ? printable(filters.schoolYear, 'School year', 20) : null;
    const filterGradeLevel = filters.gradeLevel ? printable(filters.gradeLevel, 'Grade level', 50) : null;
    const filterVoucher = filters.voucherCode ? printable(filters.voucherCode, 'Voucher', 10) : null;
    const filterTermId = filters.termId ? normalizeId(filters.termId, 'academic term') : null;
    const filterSectionId = filters.sectionId ? normalizeId(filters.sectionId, 'section') : null;
    const filterCluster = filters.cluster ? printable(filters.cluster, 'Cluster', 80) : null;
    const filterStrand = filters.strand ? printable(filters.strand, 'Strand', 80) : null;
    const filterStatus = filters.status ? printable(filters.status, 'Status', 20) : null;
    const filterStudentStatus = filters.studentStatus ? printable(filters.studentStatus, 'Student status', 20) : null;
    const filterConfirmationStatus = filters.confirmationStatus ? printable(filters.confirmationStatus, 'Confirmation status', 30) : null;
    const searchTerm = filters.search ? printable(filters.search, 'Search', 100) : null;
    if (filterVoucher && !['PUB', 'ESC', 'NV'].includes(filterVoucher)) throw new AnnualEnrollmentError('Choose PUB, ESC, or NV.');
    if (filterStatus && !['pending_payment', 'enrolled', 'cancelled', 'dropped', 'transferred'].includes(filterStatus)) throw new AnnualEnrollmentError('Choose a valid term placement status.');
    if (filterStudentStatus && filterStudentStatus !== 'active') throw new AnnualEnrollmentError('Choose active student records.');
    if (filterConfirmationStatus && !['needs_confirmation', 'needs_handoff'].includes(filterConfirmationStatus)) {
      throw new AnnualEnrollmentError('Choose a valid Registrar handoff status.');
    }

    const searchPattern = searchTerm ? `%${searchTerm.replace(/[~%_[\]]/g, (character) => `~${character}`)}%` : null;
    const bindFilters = (request) => request
      .input('schoolYear', sql.NVarChar(20), filterSchoolYear)
      .input('gradeLevel', sql.NVarChar(50), filterGradeLevel)
      .input('voucherCode', sql.NVarChar(10), filterVoucher)
      .input('termId', sql.Int, filterTermId)
      .input('sectionId', sql.Int, filterSectionId)
      .input('cluster', sql.NVarChar(80), filterCluster)
      .input('strand', sql.NVarChar(80), filterStrand)
      .input('status', sql.NVarChar(20), filterStatus)
      .input('studentStatus', sql.NVarChar(20), filterStudentStatus)
      .input('confirmationStatus', sql.NVarChar(30), filterConfirmationStatus)
      .input('searchPattern', sql.NVarChar(204), searchPattern);
    const filtersSql = `annual.intake_status <> 'legacy'
      AND (@searchPattern IS NULL OR student.student_no LIKE @searchPattern ESCAPE '~'
        OR CONCAT_WS(' ', student.first_name, NULLIF(student.middle_name, ''), student.last_name, NULLIF(student.suffix, '')) LIKE @searchPattern ESCAPE '~')
      AND (@termId IS NULL OR term.id = @termId)
      AND (@sectionId IS NULL OR section.id = @sectionId)
      AND (@cluster IS NULL OR section.cluster = @cluster)
      AND (@strand IS NULL OR section.strand = @strand)
      AND (@schoolYear IS NULL OR annual.school_year = @schoolYear)
      AND (@gradeLevel IS NULL OR annual.grade_level = @gradeLevel)
      AND (@voucherCode IS NULL OR annual.voucher_code = @voucherCode)
      AND (@status IS NULL OR enrollment.enrollment_status = @status)
      AND (@studentStatus IS NULL OR student.status = @studentStatus)
      AND (@confirmationStatus IS NULL OR (@confirmationStatus IN ('needs_confirmation', 'needs_handoff')
        AND annual.intake_status = 'pending' AND annual.pre_enrollment_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM pre_enrollments AS source_intake
          WHERE source_intake.id = annual.pre_enrollment_id AND source_intake.status = 'enrollment_started')
        AND activation.id IS NULL))`;

    const actorResult = await pool.request().input('actorId', sql.Int, actorId)
      .query(`SELECT role FROM users WHERE id = @actorId AND is_active = 1 AND role IN ('registrar', 'database_admin')`);
    if (!actorResult.recordset?.length) throw new AnnualEnrollmentError('Your registrar access is no longer active. Sign in again.', 403);

    const countResult = await bindFilters(pool.request()).query(`SELECT COUNT(DISTINCT annual.id) AS total_records
      FROM annual_enrollments AS annual
      INNER JOIN students AS student ON student.id = annual.student_id
      LEFT JOIN enrollments AS enrollment ON enrollment.annual_enrollment_id = annual.id
      LEFT JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
      LEFT JOIN sections AS section ON section.id = enrollment.section_id AND section.academic_term_id = enrollment.academic_term_id
      LEFT JOIN (
        SELECT ranked.annual_enrollment_id, ranked.id FROM (
          SELECT handoff.annual_enrollment_id, handoff.id,
            ROW_NUMBER() OVER (PARTITION BY handoff.annual_enrollment_id
              ORDER BY handoff.handoff_version DESC, handoff.id DESC) AS handoff_rank
          FROM annual_registrar_handoff_events AS handoff
        ) AS ranked WHERE ranked.handoff_rank = 1
      ) AS latest_handoff ON latest_handoff.annual_enrollment_id = annual.id
      LEFT JOIN annual_entry_activations AS activation ON activation.annual_enrollment_id = annual.id
      WHERE ${filtersSql}`);
    const totalRecords = Math.max(0, Number(countResult.recordset?.[0]?.total_records) || 0);
    const pageSize = 20;
    const totalPages = Math.max(1, Math.ceil(totalRecords / pageSize));
    const rawPage = typeof filters.page === 'string' || typeof filters.page === 'number' ? String(filters.page) : '';
    const requestedPage = /^\d{1,10}$/.test(rawPage) ? Math.max(1, Number(rawPage)) : 1;
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * pageSize;
    const result = await bindFilters(pool.request())
      .input('offset', sql.Int, offset)
      .input('pageSize', sql.Int, pageSize)
      .query(`WITH MatchingAnnualEnrollments AS (
          SELECT DISTINCT annual.id AS annual_enrollment_id, annual.school_year
          FROM annual_enrollments AS annual
          INNER JOIN students AS student ON student.id = annual.student_id
          LEFT JOIN enrollments AS enrollment ON enrollment.annual_enrollment_id = annual.id
          LEFT JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
          LEFT JOIN sections AS section ON section.id = enrollment.section_id AND section.academic_term_id = enrollment.academic_term_id
          LEFT JOIN annual_entry_activations AS activation ON activation.annual_enrollment_id = annual.id
          WHERE ${filtersSql}
        ), PagedAnnualEnrollments AS (
          SELECT annual_enrollment_id
          FROM MatchingAnnualEnrollments
          ORDER BY school_year DESC, annual_enrollment_id DESC
          LIMIT @pageSize OFFSET @offset
        )
        SELECT annual.id AS annual_enrollment_id, annual.student_id, annual.school_year,
          annual.grade_level, annual.voucher_code, annual.voucher_category, annual.intake_status,
          annual.intake_kind, annual.entry_term_number, annual.enrollment_start_date,
          student.student_no, student.lrn, student.sex, student.first_name, student.middle_name, student.last_name, student.suffix,
          enrollment.id AS enrollment_id, enrollment.annual_term_number, enrollment.enrollment_status,
          enrollment.term_scope_status, enrollment.enrolled_at, enrollment.finalized_at,
          term.term, term.id AS academic_term_id, section.id AS section_id, section.name AS section_name,
          section.cluster, section.strand, section.adviser, section.modality, section.modular_subtype,
          assessment.voucher_code_snapshot AS assessed_voucher_code, assessment.schedule_version AS assessed_schedule_version,
          confirmation.id AS registrar_confirmation_id,
          handoff.id AS registrar_handoff_id, handoff.handoff_version AS registrar_handoff_version,
          handoff.activation_attempt_status AS registrar_handoff_status,
          activation.id AS entry_activation_id,
          CASE WHEN voucher_event.event_type = 'voucher_review_flagged' THEN 1 ELSE 0 END AS voucher_review_required,
          voucher_event.reason AS voucher_review_reason,
          CASE WHEN clearance.event_type IS NULL THEN NULL WHEN clearance.event_type = 'signed' THEN 'signed' ELSE 'not signed' END AS signed_clearance_status
        FROM PagedAnnualEnrollments AS page
        INNER JOIN annual_enrollments AS annual ON annual.id = page.annual_enrollment_id
        INNER JOIN students AS student ON student.id = annual.student_id
        LEFT JOIN enrollments AS enrollment ON enrollment.annual_enrollment_id = annual.id
        LEFT JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
        LEFT JOIN sections AS section ON section.id = enrollment.section_id AND section.academic_term_id = enrollment.academic_term_id
        LEFT JOIN annual_assessments AS assessment ON assessment.annual_enrollment_id = annual.id
        LEFT JOIN annual_registrar_confirmations AS confirmation ON confirmation.annual_enrollment_id = annual.id
        LEFT JOIN (
          SELECT ranked.* FROM (
            SELECT handoff.*, ROW_NUMBER() OVER (PARTITION BY handoff.annual_enrollment_id
              ORDER BY handoff.handoff_version DESC, handoff.id DESC) AS handoff_rank
            FROM annual_registrar_handoff_events AS handoff
          ) AS ranked WHERE ranked.handoff_rank = 1
        ) AS handoff ON handoff.annual_enrollment_id = annual.id
        LEFT JOIN annual_entry_activations AS activation ON activation.annual_enrollment_id = annual.id
        LEFT JOIN (
          SELECT latest.annual_enrollment_id, latest.event_type, latest.reason
          FROM (
            SELECT annual_event.annual_enrollment_id, annual_event.event_type, annual_event.reason,
              ROW_NUMBER() OVER (PARTITION BY annual_event.annual_enrollment_id
                ORDER BY annual_event.created_at DESC, annual_event.id DESC) AS event_rank
            FROM annual_enrollment_events AS annual_event
            WHERE annual_event.event_type IN ('voucher_review_flagged', 'voucher_review_resolved')
          ) AS latest
          WHERE latest.event_rank = 1
        ) AS voucher_event ON voucher_event.annual_enrollment_id = annual.id
        LEFT JOIN (
          SELECT latest.enrollment_id, latest.event_type
          FROM (
            SELECT clearance_event.enrollment_id, clearance_event.event_type,
              ROW_NUMBER() OVER (PARTITION BY clearance_event.enrollment_id
                ORDER BY clearance_event.created_at DESC, clearance_event.id DESC) AS event_rank
            FROM term_clearance_events AS clearance_event
          ) AS latest
          WHERE latest.event_rank = 1
        ) AS clearance ON clearance.enrollment_id = enrollment.id
        WHERE ${filtersSql}
        ORDER BY annual.school_year DESC, annual.id DESC, enrollment.annual_term_number`);
    const from = totalRecords ? offset + 1 : 0;
    const to = totalRecords ? Math.min(offset + pageSize, totalRecords) : 0;
    return {
      rows: result.recordset || [],
      pagination: { page, pageSize, totalRecords, totalPages, from, to }
    };
  }

  async function finalizePlacementInTransaction(transaction, actor, enrollmentId, {
    requireConfirmation = true, activateStudentLogin = true
  } = {}) {
    const selected = await transaction.request().input('enrollmentId', sql.Int, enrollmentId)
      .query(`SELECT enrollment.id AS enrollment_id, enrollment.enrollment_status, enrollment.finalized_at,
          enrollment.section_id, enrollment.term_scope_status, enrollment.annual_term_number,
          parent.id AS annual_enrollment_id, parent.account_activation_pending, parent.intake_status,
          student.id AS student_id, student.student_no, student.status AS student_status, student.user_id,
          student.first_name, student.middle_name, student.last_name, student.suffix, student.birth_date,
          account.email, account.is_active, account.invitation_required, parent.grade_level, term.school_year, term.term, section.name AS section_name,
          confirmation.id AS registrar_confirmation_id, activation.id AS entry_activation_id
        FROM enrollments AS enrollment
        INNER JOIN annual_enrollments AS parent ON parent.id = enrollment.annual_enrollment_id
        INNER JOIN students AS student ON student.id = enrollment.student_id
        LEFT JOIN users AS account ON account.id = student.user_id AND account.role = 'student'
        INNER JOIN academic_terms AS term ON term.id = enrollment.academic_term_id
        LEFT JOIN sections AS section ON section.id = enrollment.section_id AND section.academic_term_id = enrollment.academic_term_id
        LEFT JOIN annual_registrar_confirmations AS confirmation ON confirmation.annual_enrollment_id = parent.id
        LEFT JOIN annual_entry_activations AS activation ON activation.annual_enrollment_id = parent.id
        WHERE enrollment.id = @enrollmentId FOR UPDATE`);
    const row = selected.recordset?.[0];
    if (!row) throw new AnnualEnrollmentError('Annual term placement not found.', 404);
    if (row.intake_status === 'legacy') throw new AnnualEnrollmentError('Legacy term history is read-only. Use the explicit reviewed legacy activation workflow.', 409);
    if (requireConfirmation && !row.registrar_confirmation_id && !row.entry_activation_id) {
      throw new AnnualEnrollmentError('Complete the Registrar handoff and Finance entry-term review before activating a term.', 409);
    }
    if (row.term_scope_status !== 'applicable' || row.enrollment_status === 'not_applicable') {
      throw new AnnualEnrollmentError('This term is not applicable for the student’s entry term.', 409);
    }
    if (!row.section_id) throw new AnnualEnrollmentError('Assign a section to this term before activation.', 409);
    if (row.enrollment_status !== 'pending_payment' || row.finalized_at) throw new AnnualEnrollmentError('This term placement is no longer pending.', 409);
    if (row.student_status !== 'active') throw new AnnualEnrollmentError('Only an active student record can be finalized.', 409);

    let temporaryPassword = null;
    let activated = false;
    const mayActivateStudentLogin = activateStudentLogin && !row.entry_activation_id;
    if (mayActivateStudentLogin && (row.account_activation_pending === true || row.account_activation_pending === 1) && row.user_id
      && !(row.is_active === true || row.is_active === 1)
      && !(row.invitation_required === true || row.invitation_required === 1)) {
      const generatedPassword = createStudentActivationPassword(row.last_name, row.birth_date);
      if (!generatedPassword) {
        throw new AnnualEnrollmentError('The student’s saved surname and valid past birth date are required for first login activation. Update the student record and retry.', 409);
      }
      const passwordHash = await hashPassword(generatedPassword, BCRYPT_ROUNDS);
      const activation = await transaction.request()
        .input('userId', sql.Int, row.user_id)
        .input('passwordHash', sql.NVarChar(255), passwordHash)
        .query(`UPDATE users SET is_active = 1, must_change_password = 1,
            password_hash = @passwordHash, auth_session_version = UUID(), updated_at = UTC_TIMESTAMP(6)
          WHERE id = @userId AND role = 'student' AND is_active = 0 AND invitation_required = 0`);
      activated = activation.affectedRows === 1;
      if (!activated) throw new AnnualEnrollmentError('The new student login changed before enrollment confirmation. No credentials were issued.', 409);
      temporaryPassword = generatedPassword;
    }
    if (mayActivateStudentLogin && (row.account_activation_pending === true || row.account_activation_pending === 1)) {
      await transaction.request().input('annualEnrollmentId', sql.Int, row.annual_enrollment_id)
        .query(`UPDATE annual_enrollments SET account_activation_pending = 0, updated_at = UTC_TIMESTAMP(6)
          WHERE id = @annualEnrollmentId AND account_activation_pending = 1`);
    }
    const finalized = await transaction.request().input('enrollmentId', sql.Int, enrollmentId)
      .query(`UPDATE enrollments SET enrollment_status = 'enrolled', finalized_at = UTC_TIMESTAMP(6)
        WHERE id = @enrollmentId AND enrollment_status = 'pending_payment' AND finalized_at IS NULL`);
    if (finalized.rowsAffected?.[0] !== 1) throw new AnnualEnrollmentError('The term placement changed before activation.', 409);
    await transaction.request().input('annualEnrollmentId', sql.Int, row.annual_enrollment_id)
      .query(`UPDATE annual_enrollments SET intake_status = 'enrolled', updated_at = UTC_TIMESTAMP(6)
        WHERE id = @annualEnrollmentId AND intake_status = 'pending'`);
    await writeAudit(transaction, actor, 'annual_term_finalized', enrollmentId, {
      annualEnrollmentId: row.annual_enrollment_id, annualTermNumber: row.annual_term_number,
      studentLoginActivated: activated, temporaryPasswordIssued: Boolean(temporaryPassword)
    });
    return {
      enrollmentId, annualEnrollmentId: Number(row.annual_enrollment_id), studentId: Number(row.student_id),
      studentNo: row.student_no, firstName: row.first_name, middleName: row.middle_name,
      lastName: row.last_name, suffix: row.suffix, email: row.email, schoolYear: row.school_year,
      term: row.term, termNumber: Number(row.annual_term_number), gradeLevel: row.grade_level,
      sectionName: row.section_name, temporaryPassword
    };
  }

  async function finalizeAnnualTerm(actorInput, enrollmentInput, input = {}) {
    const enrollmentId = normalizeId(enrollmentInput, 'enrollment');
    const idempotencyKey = normalizeUuid(input.idempotencyKey, 'term activation');
    const clearanceSnapshotFingerprint = input.clearanceSnapshotFingerprint;
    if (typeof clearanceSnapshotFingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(clearanceSnapshotFingerprint)) {
      throw new AnnualEnrollmentError('Reload the annual enrollment list to review paper-clearance prerequisites before activation.', 409);
    }
    const inputFingerprint = crypto.createHash('sha256').update(JSON.stringify({ enrollmentId,
      clearanceSnapshotFingerprint: clearanceSnapshotFingerprint.toLowerCase() })).digest('hex');
    const pool = await getPool();
    const ownerResult = await pool.request().input('enrollmentId', sql.Int, enrollmentId)
      .query('SELECT student_id FROM enrollments WHERE id = @enrollmentId');
    const owner = ownerResult.recordset?.[0];
    if (!owner) throw new AnnualEnrollmentError('Annual term placement not found.', 404);
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const student = await debtRevisions.lockStudent(transaction, Number(owner.student_id));
      if (!student) throw new AnnualEnrollmentError('Student record not found.', 404);
      const priorResult = await transaction.request().input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .query(`SELECT enrollment_id, input_fingerprint, clearance_snapshot_fingerprint, result_json
          FROM annual_term_finalizations WHERE idempotency_key = @idempotencyKey FOR UPDATE`);
      const prior = priorResult.recordset?.[0];
      if (prior) {
        if (Number(prior.enrollment_id) !== enrollmentId || prior.input_fingerprint !== inputFingerprint
          || prior.clearance_snapshot_fingerprint !== clearanceSnapshotFingerprint.toLowerCase()) {
          throw new AnnualEnrollmentError('This activation token was already used for different enrollment or prerequisite details.', 409);
        }
        return { ...JSON.parse(prior.result_json), alreadyFinalized: true };
      }
      const existingResult = await transaction.request().input('enrollmentId', sql.Int, enrollmentId)
        .query('SELECT id FROM annual_term_finalizations WHERE enrollment_id = @enrollmentId FOR UPDATE');
      if (existingResult.recordset?.length) throw new AnnualEnrollmentError('This term was already finalized under a different activation token.', 409);
      await assertClearanceGate(transaction, 'assertTermPrerequisitesInTransaction', {
        actorId: actor.id, enrollmentId, expectedFingerprint: clearanceSnapshotFingerprint.toLowerCase()
      });
      const finalized = await finalizePlacementInTransaction(transaction, actor, enrollmentId);
      const savedResult = { ...finalized, temporaryPassword: null };
      await transaction.request().input('enrollmentId', sql.Int, enrollmentId).input('studentId', sql.Int, Number(owner.student_id))
        .input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey).input('inputFingerprint', sql.Char(64), inputFingerprint)
        .input('clearanceFingerprint', sql.Char(64), clearanceSnapshotFingerprint.toLowerCase())
        .input('resultJson', sql.NVarChar(sql.MAX), JSON.stringify(savedResult)).input('actorId', sql.Int, actor.id)
        .query(`INSERT INTO annual_term_finalizations
          (enrollment_id, student_id, idempotency_key, input_fingerprint, clearance_snapshot_fingerprint, result_json, finalized_by)
          VALUES (@enrollmentId, @studentId, @idempotencyKey, @inputFingerprint, @clearanceFingerprint, @resultJson, @actorId)`);
      return finalized;
    });
  }

  async function confirmAnnualEnrollment(actorInput, annualInput, input = {}) {
    if (!annualFinanceService || typeof annualFinanceService.assertAnnualEntryDownPaymentReadyInTransaction !== 'function') {
      throw new AnnualEnrollmentError('Fee assessment is unavailable. Reload later or contact a system administrator.', 503);
    }
    const annualEnrollmentId = normalizeId(annualInput, 'annual enrollment');
    const idempotencyKey = normalizeUuid(input.idempotencyKey, 'enrollment confirmation');
    if (['assessmentId', 'scheduleId', 'scheduleVersion', 'voucherCode', 'snapshotFingerprint', 'optionalLineIds']
      .some((field) => Object.hasOwn(input, field))) {
      throw new AnnualEnrollmentError('Fee selections and assessment details are owned by Finance. Reload the Registrar review before confirming enrollment.', 409);
    }
    const clearanceSnapshotFingerprint = input.clearanceSnapshotFingerprint == null || input.clearanceSnapshotFingerprint === ''
      ? null : typeof input.clearanceSnapshotFingerprint === 'string' && /^[0-9a-f]{64}$/i.test(input.clearanceSnapshotFingerprint)
        ? input.clearanceSnapshotFingerprint.toLowerCase() : (() => { throw new AnnualEnrollmentError('Reload the fee and paper-clearance review before confirming enrollment.', 409); })();
    const pool = await getPool();
    const ownerResult = await pool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query('SELECT student_id, intake_kind FROM annual_enrollments WHERE id = @annualEnrollmentId');
    const owner = ownerResult.recordset?.[0];
    if (!owner) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
    const submittedTransfereeReviewId = owner.intake_kind === 'transferee'
      ? normalizeId(String(input.transfereeReviewRevisionId || ''), 'approved previous-school review') : null;
    const submittedTransfereeReviewVersion = owner.intake_kind === 'transferee'
      ? normalizeId(String(input.transfereeReviewVersion || ''), 'approved previous-school review version') : null;
    if (owner.intake_kind !== 'transferee'
      && (input.transfereeReviewRevisionId != null || input.transfereeReviewVersion != null)) {
      throw new AnnualEnrollmentError('A previous-school review binding was submitted for a non-transferee intake.', 409);
    }
    const confirmationPayload = { annualEnrollmentId, clearanceSnapshotFingerprint };
    if (owner.intake_kind === 'transferee') {
      confirmationPayload.transfereeReviewRevisionId = submittedTransfereeReviewId;
      confirmationPayload.transfereeReviewVersion = submittedTransfereeReviewVersion;
    }
    const inputFingerprint = crypto.createHash('sha256').update(JSON.stringify(confirmationPayload)).digest('hex');
    const requestPayload = { inputFingerprint, clearanceSnapshotFingerprint };
    if (owner.intake_kind === 'transferee') {
      requestPayload.transfereeReviewRevisionId = submittedTransfereeReviewId;
      requestPayload.transfereeReviewVersion = submittedTransfereeReviewVersion;
    }
    const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex');
    const ownerStudentId = Number(owner.student_id);
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const student = await debtRevisions.lockStudent(transaction, ownerStudentId);
      if (!student) throw new AnnualEnrollmentError('Student record not found.', 404);
      if (student.status === 'archived') throw new AnnualEnrollmentError('Archived students cannot receive new enrollments.', 409);
      const priorResult = await transaction.request().input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .query(`SELECT id, annual_enrollment_id, request_fingerprint, input_fingerprint, clearance_snapshot_fingerprint,
            assessment_id, finance_review_id, payable_total
          FROM annual_registrar_confirmations WHERE idempotency_key = @idempotencyKey FOR UPDATE`);
      const prior = priorResult.recordset?.[0];
      if (prior) {
        const priorMatches = prior.finance_review_id == null
          || (prior.input_fingerprint === inputFingerprint && prior.clearance_snapshot_fingerprint === clearanceSnapshotFingerprint);
        if (Number(prior.annual_enrollment_id) !== annualEnrollmentId || !priorMatches) {
          throw new AnnualEnrollmentError('This confirmation token was already used for different fee or enrollment choices.', 409);
        }
        const saved = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
          .input('studentId', sql.Int, ownerStudentId)
          .query(`SELECT annual.student_id, annual.school_year, annual.grade_level, annual.entry_term_number,
              student.student_no, student.first_name, student.middle_name, student.last_name, student.suffix,
              term.term, section.name AS section_name
            FROM annual_enrollments AS annual
            INNER JOIN students AS student ON student.id = annual.student_id
            INNER JOIN enrollments AS entry ON entry.annual_enrollment_id = annual.id
              AND entry.annual_term_number = annual.entry_term_number
            INNER JOIN academic_terms AS term ON term.id = entry.academic_term_id
            LEFT JOIN sections AS section ON section.id = entry.section_id AND section.academic_term_id = entry.academic_term_id
            WHERE annual.id = @annualEnrollmentId AND annual.student_id = @studentId`);
        const row = saved.recordset?.[0];
        if (!row) throw new AnnualEnrollmentError('The saved enrollment confirmation could not be loaded.', 409);
        return { annualEnrollmentId, studentId: Number(row.student_id), studentNo: row.student_no,
          firstName: row.first_name, middleName: row.middle_name, lastName: row.last_name, suffix: row.suffix,
          schoolYear: row.school_year, gradeLevel: row.grade_level, term: row.term, termNumber: Number(row.entry_term_number),
          sectionName: row.section_name, assessmentId: Number(prior.assessment_id), total: String(prior.payable_total),
          temporaryPassword: null, alreadyConfirmed: true };
      }
      if (!clearanceSnapshotFingerprint) {
        throw new AnnualEnrollmentError('Reload the final review and confirm the paper-clearance prerequisite summary before enrollment.', 409);
      }
      const parentResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('studentId', sql.Int, ownerStudentId)
        .query(`SELECT annual.id, annual.student_id, annual.school_year, annual.grade_level, annual.voucher_code,
            annual.pre_enrollment_id, annual.readmission_evaluation_id, annual.readmission_evaluation_version, annual.intake_kind,
            annual.continuity_source_annual_enrollment_id,
            annual.entry_term_number, annual.intake_status, annual.enrollment_start_date, student.status AS student_status,
            assessment.id AS existing_assessment_id, assessment.schedule_id AS existing_schedule_id,
            assessment.schedule_version AS existing_schedule_version, assessment.voucher_code_snapshot,
            latest_voucher_event.event_type AS latest_voucher_event,
            entry.id AS entry_enrollment_id, entry.enrollment_status AS entry_status, entry.finalized_at AS entry_finalized_at,
            entry.term_scope_status, entry.section_id, section.id AS valid_section_id
          FROM annual_enrollments AS annual
          INNER JOIN students AS student ON student.id = annual.student_id
          LEFT JOIN annual_assessments AS assessment ON assessment.annual_enrollment_id = annual.id
          INNER JOIN enrollments AS entry ON entry.annual_enrollment_id = annual.id
            AND entry.annual_term_number = annual.entry_term_number
          LEFT JOIN sections AS section ON section.id = entry.section_id
            AND section.academic_term_id = entry.academic_term_id
          LEFT JOIN (
            SELECT latest.annual_enrollment_id, latest.event_type
            FROM (
              SELECT event.annual_enrollment_id, event.event_type,
                ROW_NUMBER() OVER (PARTITION BY event.annual_enrollment_id
                  ORDER BY event.created_at DESC, event.id DESC) AS event_rank
              FROM annual_enrollment_events AS event
              WHERE event.event_type IN ('voucher_review_flagged', 'voucher_review_resolved')
            ) AS latest
            WHERE latest.event_rank = 1
          ) AS latest_voucher_event ON latest_voucher_event.annual_enrollment_id = annual.id
          WHERE annual.id = @annualEnrollmentId AND annual.student_id = @studentId
            AND annual.intake_status <> 'legacy' FOR UPDATE`);
      const parent = parentResult.recordset?.[0];
      if (!parent) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
      if (parent.student_status === 'archived') throw new AnnualEnrollmentError('Archived student records cannot be confirmed.', 409);
      if (parent.intake_status !== 'pending') throw new AnnualEnrollmentError('This annual enrollment has already been confirmed or closed.', 409);
      if (!parent.pre_enrollment_id) {
        throw new AnnualEnrollmentError('A new annual enrollment must retain its front-desk paper source before confirmation.', 409);
      }
      const sourceResult = await transaction.request().input('preEnrollmentId', sql.Char(36), parent.pre_enrollment_id)
        .query(`SELECT source.id, source.lrn, source.school_year, source.target_grade_level, source.applicant_kind,
            source.status, source.readmission_evaluation_id, source.readmission_evaluation_version,
            source.created_by_role
          FROM pre_enrollments AS source WHERE source.id = @preEnrollmentId FOR UPDATE`);
      const linkedSource = sourceResult.recordset?.[0];
      if (!linkedSource || linkedSource.status !== 'enrollment_started' || linkedSource.created_by_role !== 'front_desk'
        || linkedSource.school_year !== parent.school_year || linkedSource.target_grade_level !== parent.grade_level
        || !/^\d{12}$/.test(String(linkedSource.lrn || ''))) {
        throw new AnnualEnrollmentError('The front-desk paper source is no longer valid for this annual enrollment.', 409);
      }
      const classificationResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('preEnrollmentId', sql.Char(36), parent.pre_enrollment_id)
        .query(`SELECT id FROM annual_intake_classification_events
          WHERE annual_enrollment_id = @annualEnrollmentId AND pre_enrollment_id = @preEnrollmentId
            AND from_kind = 'new' AND to_kind = 'transferee' LIMIT 1 FOR UPDATE`);
      const classificationEvent = classificationResult.recordset?.[0] || null;
      if (parent.intake_kind === 'readmission') {
        if (!parent.readmission_evaluation_id || String(parent.readmission_evaluation_id).toLowerCase() !== String(linkedSource.readmission_evaluation_id || '').toLowerCase()
          || Number(parent.readmission_evaluation_version) !== Number(linkedSource.readmission_evaluation_version)) {
          throw new AnnualEnrollmentError('The readmission evaluation binding changed after annual intake was opened.', 409);
        }
        const evaluationResult = await transaction.request().input('evaluationId', sql.Char(36), parent.readmission_evaluation_id)
          .query(`SELECT id, applicant_lrn, student_id, school_year, target_grade_level, status, version
            FROM readmission_evaluations WHERE id = @evaluationId FOR UPDATE`);
        const evaluation = evaluationResult.recordset?.[0];
        if (!evaluation || evaluation.status !== 'accepted' || Number(evaluation.version) !== Number(parent.readmission_evaluation_version)
          || evaluation.applicant_lrn !== linkedSource.lrn || evaluation.school_year !== parent.school_year
          || evaluation.target_grade_level !== parent.grade_level
          || (evaluation.student_id != null && Number(evaluation.student_id) !== Number(parent.student_id))) {
          throw new AnnualEnrollmentError('The return evaluation changed or is no longer accepted for this enrollment. Reopen it for registrar review.', 409);
        }
      } else if (parent.intake_kind === 'continuing'
        ? linkedSource.applicant_kind !== 'continuing' || linkedSource.readmission_evaluation_id
        : parent.intake_kind === 'transferee'
          ? linkedSource.readmission_evaluation_id || (linkedSource.applicant_kind === 'transferee'
            ? Boolean(classificationEvent) : linkedSource.applicant_kind !== 'new' || !classificationEvent)
          : parent.intake_kind === 'new'
            ? linkedSource.applicant_kind !== 'new' || linkedSource.readmission_evaluation_id
            : linkedSource.applicant_kind === 'readmission' || linkedSource.readmission_evaluation_id) {
        throw new AnnualEnrollmentError('The paper source classification no longer matches this enrollment.', 409);
      }
      const transfereeReview = await bindTransfereeAcademicReview(transaction, parent,
        submittedTransfereeReviewId, submittedTransfereeReviewVersion);
      await assertClearanceGate(transaction, 'assertAnnualEntryPrerequisitesInTransaction', {
        actorId: actor.id, annualId: annualEnrollmentId, expectedFingerprint: clearanceSnapshotFingerprint
      });
      if (parent.entry_status !== 'pending_payment' || parent.entry_finalized_at || parent.term_scope_status !== 'applicable' || !parent.valid_section_id) {
        throw new AnnualEnrollmentError('Assign a valid section to the entry term before confirming enrollment.', 409);
      }
      if (parent.latest_voucher_event === 'voucher_review_flagged') {
        throw new AnnualEnrollmentError('Finance must review the voucher change before enrollment can be confirmed.', 409);
      }
      let assessed;
      try {
        assessed = await annualFinanceService.assertAnnualEntryDownPaymentReadyInTransaction(transaction, annualEnrollmentId);
      } catch (error) {
        if (error?.name === 'AnnualFinanceError') throw new AnnualEnrollmentError(error.message, error.status || 409);
        throw error;
      }
      const assessmentId = normalizeId(String(assessed.assessmentId), 'assessment');
      const scheduleId = normalizeId(String(assessed.scheduleId), 'fee schedule');
      const scheduleVersion = normalizeId(String(assessed.scheduleVersion), 'fee schedule version');
      const voucherCode = assessed.voucherCode;
      const optionalLineIds = assessed.optionalLineIds;
      const payableTotal = typeof assessed.payableTotal === 'string' && /^(?:0|[1-9]\d{0,9})\.\d{2}$/.test(assessed.payableTotal)
        ? assessed.payableTotal : null;
      const assessmentSnapshotFingerprint = assessed.assessmentSnapshotFingerprint;
      if (!payableTotal || !['PUB', 'ESC', 'NV'].includes(voucherCode)
        || typeof assessmentSnapshotFingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(assessmentSnapshotFingerprint)
        || Number(parent.existing_assessment_id) !== assessmentId) {
        throw new AnnualEnrollmentError('The saved Finance assessment could not be verified. No enrollment confirmation was recorded.', 409);
      }
      const inserted = await transaction.request()
        .input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('studentId', sql.Int, parent.student_id)
        .input('schoolYear', sql.NVarChar(20), parent.school_year)
        .input('gradeLevel', sql.NVarChar(50), parent.grade_level)
        .input('entryEnrollmentId', sql.Int, parent.entry_enrollment_id)
        .input('assessmentId', sql.Int, assessmentId)
        .input('financeReviewId', sql.BigInt, assessed.financeReviewId)
        .input('entryDpState', sql.NVarChar(24), assessed.entryDpState)
        .input('scheduleId', sql.Int, scheduleId)
        .input('scheduleVersion', sql.Int, scheduleVersion)
        .input('voucherCode', sql.NVarChar(10), voucherCode)
        .input('payableTotal', sql.Decimal(12, 2), payableTotal)
        .input('selectionJson', sql.NVarChar(sql.MAX), JSON.stringify({ optionalLineIds }))
        .input('assessmentSnapshotFingerprint', sql.Char(64), assessmentSnapshotFingerprint)
        .input('actorId', sql.Int, actor.id)
        .input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .input('requestFingerprint', sql.Char(64), requestFingerprint)
        .input('inputFingerprint', sql.Char(64), inputFingerprint)
        .input('clearanceSnapshotFingerprint', sql.Char(64), clearanceSnapshotFingerprint)
        .input('transfereeReviewId', sql.BigInt, transfereeReview?.id ?? null)
        .input('transfereeReviewVersion', sql.Int, transfereeReview?.version ?? null)
        .input('classificationEventId', sql.BigInt, classificationEvent?.id ?? null)
        .query(`INSERT INTO annual_registrar_confirmations
          (annual_enrollment_id, student_id, school_year, grade_level, assessment_id, finance_review_id,
              entry_dp_state_at_confirmation, schedule_id, schedule_version, voucher_code_snapshot,
              payable_total, selection_json, assessment_snapshot_fingerprint, confirmed_by, idempotency_key, request_fingerprint,
              entry_enrollment_id, input_fingerprint, clearance_snapshot_fingerprint,
              transferee_review_revision_id, transferee_review_version, transferee_classification_event_id)
          VALUES (@annualEnrollmentId, @studentId, @schoolYear, @gradeLevel, @assessmentId, @financeReviewId,
            @entryDpState, @scheduleId, @scheduleVersion, @voucherCode,
            @payableTotal, @selectionJson, @assessmentSnapshotFingerprint, @actorId, @idempotencyKey, @requestFingerprint, @entryEnrollmentId,
            @inputFingerprint, @clearanceSnapshotFingerprint, @transfereeReviewId,
            @transfereeReviewVersion, @classificationEventId)`);
      if (!Number.isSafeInteger(inserted.insertId) || inserted.insertId < 1) throw new Error('Annual confirmation insert returned no identifier.');
      const enrollment = await finalizePlacementInTransaction(transaction, actor, Number(parent.entry_enrollment_id));
      await writeAudit(transaction, actor, 'annual_enrollment_confirmed', annualEnrollmentId, {
        assessmentId, scheduleId, scheduleVersion, voucherCode, payableTotal, optionalLineIds,
        entryEnrollmentId: Number(parent.entry_enrollment_id), loginActivated: Boolean(enrollment.temporaryPassword)
      });
      return { ...enrollment, annualEnrollmentId, assessmentId, total: payableTotal, alreadyConfirmed: false };
    });
  }

  async function validateAnnualHandoffContext(transaction, annualEnrollmentId) {
    const result = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query(`SELECT annual.id, annual.student_id, annual.school_year, annual.grade_level,
          annual.pre_enrollment_id, annual.readmission_evaluation_id, annual.readmission_evaluation_version,
          annual.intake_kind, annual.intake_status, annual.entry_term_number,
          annual.continuity_source_annual_enrollment_id,
          annual.account_activation_pending, student.status AS student_status,
          entry.id AS entry_enrollment_id, entry.enrollment_status AS entry_status,
          entry.finalized_at AS entry_finalized_at, entry.term_scope_status, entry.section_id,
          entry.academic_term_id AS entry_academic_term_id,
          section.id AS valid_section_id, section.name AS entry_section_name,
          section.cluster AS entry_section_cluster, section.strand AS entry_section_strand,
          term.school_year AS entry_term_school_year, term.term AS entry_term_label
        FROM annual_enrollments AS annual
        INNER JOIN students AS student ON student.id = annual.student_id
        INNER JOIN enrollments AS entry ON entry.annual_enrollment_id = annual.id
          AND entry.annual_term_number = annual.entry_term_number
        LEFT JOIN sections AS section ON section.id = entry.section_id
          AND section.academic_term_id = entry.academic_term_id
        INNER JOIN academic_terms AS term ON term.id = entry.academic_term_id
        WHERE annual.id = @annualEnrollmentId AND annual.intake_status <> 'legacy' FOR UPDATE`);
    const parent = result.recordset?.[0];
    if (!parent) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
    if (parent.student_status !== 'active') throw new AnnualEnrollmentError('Only an active student record can be handed off for enrollment.', 409);
    if (parent.intake_status !== 'pending') throw new AnnualEnrollmentError('This annual enrollment is no longer awaiting Registrar handoff.', 409);
    if (!parent.pre_enrollment_id) throw new AnnualEnrollmentError('A new annual enrollment must retain its front-desk paper source before handoff.', 409);
    const sourceResult = await transaction.request().input('preEnrollmentId', sql.Char(36), parent.pre_enrollment_id)
      .query(`SELECT source.id, source.lrn, source.school_year, source.target_grade_level, source.applicant_kind,
          source.status, source.readmission_evaluation_id, source.readmission_evaluation_version,
          source.created_by_role
        FROM pre_enrollments AS source WHERE source.id = @preEnrollmentId FOR UPDATE`);
    const source = sourceResult.recordset?.[0];
    if (!source || source.status !== 'enrollment_started' || source.created_by_role !== 'front_desk'
      || source.school_year !== parent.school_year || source.target_grade_level !== parent.grade_level
      || !/^\d{12}$/.test(String(source.lrn || ''))) {
      throw new AnnualEnrollmentError('The front-desk paper source is no longer valid for this annual enrollment.', 409);
    }
    const classificationResult = await transaction.request().input('annualEnrollmentId', sql.Int, Number(parent.id))
      .input('preEnrollmentId', sql.Char(36), parent.pre_enrollment_id)
      .query(`SELECT id FROM annual_intake_classification_events
        WHERE annual_enrollment_id = @annualEnrollmentId AND pre_enrollment_id = @preEnrollmentId
          AND from_kind = 'new' AND to_kind = 'transferee' LIMIT 1 FOR UPDATE`);
    const classificationEvent = classificationResult.recordset?.[0] || null;
    if (parent.intake_kind === 'readmission') {
      if (!parent.readmission_evaluation_id || String(parent.readmission_evaluation_id).toLowerCase() !== String(source.readmission_evaluation_id || '').toLowerCase()
        || Number(parent.readmission_evaluation_version) !== Number(source.readmission_evaluation_version)) {
        throw new AnnualEnrollmentError('The readmission evaluation binding changed after annual intake was opened.', 409);
      }
      const evaluationResult = await transaction.request().input('evaluationId', sql.Char(36), parent.readmission_evaluation_id)
        .query(`SELECT id, applicant_lrn, student_id, school_year, target_grade_level, status, version
          FROM readmission_evaluations WHERE id = @evaluationId FOR UPDATE`);
      const evaluation = evaluationResult.recordset?.[0];
      if (!evaluation || evaluation.status !== 'accepted' || Number(evaluation.version) !== Number(parent.readmission_evaluation_version)
        || evaluation.applicant_lrn !== source.lrn || evaluation.school_year !== parent.school_year
        || evaluation.target_grade_level !== parent.grade_level
        || (evaluation.student_id != null && Number(evaluation.student_id) !== Number(parent.student_id))) {
        throw new AnnualEnrollmentError('The return evaluation changed or is no longer accepted for this enrollment. Reopen it for Registrar review.', 409);
      }
    } else if (parent.intake_kind === 'continuing'
      ? source.applicant_kind !== 'continuing' || source.readmission_evaluation_id
      : parent.intake_kind === 'transferee'
        ? source.readmission_evaluation_id || (source.applicant_kind === 'transferee'
          ? Boolean(classificationEvent) : source.applicant_kind !== 'new' || !classificationEvent)
        : parent.intake_kind === 'new'
          ? source.applicant_kind !== 'new' || source.readmission_evaluation_id
          : source.applicant_kind === 'readmission' || source.readmission_evaluation_id) {
      throw new AnnualEnrollmentError('The paper source classification no longer matches this enrollment.', 409);
    }
    if (parent.entry_status !== 'pending_payment' || parent.entry_finalized_at
      || parent.term_scope_status !== 'applicable' || !parent.valid_section_id) {
      throw new AnnualEnrollmentError('Assign a valid section to the entry term before Registrar handoff.', 409);
    }
    parent.sourceContext = {
      id: String(source.id).toLowerCase(), lrn: source.lrn, schoolYear: source.school_year,
      gradeLevel: source.target_grade_level, applicantKind: source.applicant_kind,
      readmissionEvaluationId: source.readmission_evaluation_id == null ? null : String(source.readmission_evaluation_id).toLowerCase(),
      readmissionEvaluationVersion: source.readmission_evaluation_version == null ? null : Number(source.readmission_evaluation_version),
      transfereeClassificationEventId: classificationEvent ? Number(classificationEvent.id) : null
    };
    return parent;
  }

  function handoffPrerequisiteFingerprint(parent, clearanceFingerprint) {
    const context = {
      annualEnrollmentId: Number(parent.id), studentId: Number(parent.student_id),
      schoolYear: parent.school_year, gradeLevel: parent.grade_level, intakeKind: parent.intake_kind,
      entryTermNumber: Number(parent.entry_term_number), continuitySourceAnnualId: parent.continuity_source_annual_enrollment_id == null
        ? null : Number(parent.continuity_source_annual_enrollment_id),
      entryEnrollmentId: Number(parent.entry_enrollment_id), entryAcademicTermId: Number(parent.entry_academic_term_id),
      entryTermSchoolYear: parent.entry_term_school_year, entryTermLabel: parent.entry_term_label,
      entryTermScopeStatus: parent.term_scope_status, entryEnrollmentStatus: parent.entry_status,
      sectionId: parent.section_id == null ? null : Number(parent.section_id),
      sectionName: parent.entry_section_name, sectionCluster: parent.entry_section_cluster, sectionStrand: parent.entry_section_strand,
      preEnrollmentId: parent.sourceContext?.id || String(parent.pre_enrollment_id || '').toLowerCase(),
      sourceLrn: parent.sourceContext?.lrn || null, sourceSchoolYear: parent.sourceContext?.schoolYear || null,
      sourceGradeLevel: parent.sourceContext?.gradeLevel || null, sourceApplicantKind: parent.sourceContext?.applicantKind || null,
      sourceReadmissionEvaluationId: parent.sourceContext?.readmissionEvaluationId || null,
      sourceReadmissionEvaluationVersion: parent.sourceContext?.readmissionEvaluationVersion ?? null,
      clearanceFingerprint
    };
    if (parent.intake_kind === 'transferee') {
      delete context.clearanceFingerprint;
      context.transfereeClassificationEventId = parent.sourceContext?.transfereeClassificationEventId ?? null;
      context.transfereeAcademicReviewRevisionId = parent.transfereeAcademicReviewRevisionId ?? null;
      context.transfereeAcademicReviewVersion = parent.transfereeAcademicReviewVersion ?? null;
      context.clearanceFingerprint = clearanceFingerprint;
    }
    return crypto.createHash('sha256').update(JSON.stringify(context)).digest('hex');
  }

  async function latestApprovedTransfereeReview(transaction, annualEnrollmentId) {
    const result = await transaction.request().input('annualEnrollmentId', sql.Int, Number(annualEnrollmentId))
      .query(`SELECT id, annual_enrollment_id, review_version, review_status
        FROM transferee_academic_review_revisions
        WHERE annual_enrollment_id = @annualEnrollmentId
        ORDER BY review_version DESC LIMIT 1 FOR UPDATE`);
    const row = result.recordset?.[0];
    return row?.review_status === 'approved' ? { id: Number(row.id), version: Number(row.review_version) } : null;
  }

  async function bindTransfereeAcademicReview(transaction, parent, requestedId = null, requestedVersion = null) {
    if (parent.intake_kind !== 'transferee') {
      if (requestedId != null || requestedVersion != null) {
        throw new AnnualEnrollmentError('A previous-school academic review binding was submitted for a non-transferee intake.', 409);
      }
      parent.transfereeAcademicReviewRevisionId = null;
      parent.transfereeAcademicReviewVersion = null;
      return null;
    }
    if (requestedId == null || requestedVersion == null) {
      throw new AnnualEnrollmentError('Reload the approved previous-school review before sending the handoff.', 409);
    }
    const latest = await latestApprovedTransfereeReview(transaction, parent.id);
    if (!latest) throw new AnnualEnrollmentError('Approve the complete previous-school academic review before sending the Finance handoff.', 409);
    if (requestedId != null && (Number(requestedId) !== latest.id || Number(requestedVersion) !== latest.version)) {
      throw new AnnualEnrollmentError('The approved previous-school review changed. Reload and send a fresh handoff.', 409);
    }
    if ((requestedId == null) !== (requestedVersion == null)) {
      throw new AnnualEnrollmentError('Reload the approved previous-school review before sending the handoff.', 409);
    }
    parent.transfereeAcademicReviewRevisionId = latest.id;
    parent.transfereeAcademicReviewVersion = latest.version;
    return latest;
  }

  async function handoffReviewMatchesCurrent(transaction, parent, handoff) {
    if (parent.intake_kind !== 'transferee') {
      return handoff.transferee_review_revision_id == null && handoff.transferee_review_version == null
        && handoff.transferee_classification_event_id == null;
    }
    const latest = await latestApprovedTransfereeReview(transaction, parent.id);
    return Boolean(latest && Number(handoff.transferee_review_revision_id) === latest.id
      && Number(handoff.transferee_review_version) === latest.version
      && Number(handoff.transferee_classification_event_id || 0) === Number(parent.sourceContext?.transfereeClassificationEventId || 0));
  }

  async function saveHandoffAttempt(transaction, handoffId, status, errorCode) {
    await transaction.request().input('handoffId', sql.BigInt, handoffId)
      .input('status', sql.VarChar(32), status).input('errorCode', sql.VarChar(40), errorCode || null)
      .query(`UPDATE annual_registrar_handoff_events
        SET activation_attempt_status = @status, last_activation_attempt_at = UTC_TIMESTAMP(6),
          last_activation_error_code = @errorCode
        WHERE id = @handoffId`);
  }

  async function activateHandoffInTransaction(transaction, actor, parent, handoff, activationTrigger) {
    const existing = await transaction.request().input('annualEnrollmentId', sql.Int, parent.id)
      .query(`SELECT id FROM annual_entry_activations
        WHERE annual_enrollment_id = @annualEnrollmentId FOR UPDATE`);
    if (existing.recordset?.[0]) return { status: 'already_activated', annualEnrollmentId: Number(parent.id), activationId: Number(existing.recordset[0].id) };

    if (parent.intake_kind === 'transferee') {
      // Rebuild the same fingerprint that Registrar approved, then independently
      // verify below that this exact binding is still the latest approved review.
      parent.transfereeAcademicReviewRevisionId = handoff.transferee_review_revision_id ?? null;
      parent.transfereeAcademicReviewVersion = handoff.transferee_review_version ?? null;
    }
    if (!await handoffReviewMatchesCurrent(transaction, parent, handoff)) {
      await saveHandoffAttempt(transaction, handoff.id, 'registrar_review_required', 'transferee_academic_review_changed');
      return { status: 'registrar_review_required', annualEnrollmentId: Number(parent.id) };
    }

    try {
      await assertClearanceGate(transaction, 'revalidateAnnualEntryHandoffInTransaction', {
        annualId: Number(parent.id), expectedFingerprint: handoff.clearance_fingerprint
      });
      const currentFingerprint = handoffPrerequisiteFingerprint(parent, handoff.clearance_fingerprint);
      if (currentFingerprint !== handoff.prerequisite_fingerprint) {
        await saveHandoffAttempt(transaction, handoff.id, 'academic_review_required', 'academic_prerequisites_changed');
        return { status: 'academic_review_required', annualEnrollmentId: Number(parent.id) };
      }
    } catch (error) {
      if (!(error instanceof AnnualEnrollmentError)) throw error;
      if (error.status >= 500) {
        await saveHandoffAttempt(transaction, handoff.id, 'retry_required', 'academic_review_unavailable');
        return { status: 'retry_required', annualEnrollmentId: Number(parent.id) };
      }
      const status = /Academic prerequisites changed|prerequisites changed/i.test(error.message)
        ? 'academic_review_required' : 'registrar_review_required';
      await saveHandoffAttempt(transaction, handoff.id, status,
        status === 'academic_review_required' ? 'academic_prerequisites_changed' : 'registrar_review_required');
      return { status, annualEnrollmentId: Number(parent.id) };
    }

    let financeEvidence;
    try {
      financeEvidence = await annualFinanceService.assertAnnualEntryDownPaymentReadyInTransaction(transaction, Number(parent.id));
    } catch (error) {
      if (error?.name !== 'AnnualFinanceError') throw error;
      const status = Number(error.status || 0) >= 500 ? 'retry_required' : 'awaiting_finance';
      await saveHandoffAttempt(transaction, handoff.id, status,
        status === 'retry_required' ? 'finance_review_unavailable' : 'finance_not_ready');
      return { status, annualEnrollmentId: Number(parent.id) };
    }
    if (!financeEvidence || !Number.isSafeInteger(Number(financeEvidence.financeReviewId))
      || !Number.isSafeInteger(Number(financeEvidence.assessmentId))
      || !Number.isSafeInteger(Number(financeEvidence.scheduleId))
      || !Number.isSafeInteger(Number(financeEvidence.scheduleVersion))
      || !['PUB', 'ESC', 'NV'].includes(financeEvidence.voucherCode)
      || !['settled', 'zero_due'].includes(financeEvidence.entryDpState)
      || typeof financeEvidence.payableTotal !== 'string' || !/^(?:0|[1-9]\d{0,9})\.\d{2}$/.test(financeEvidence.payableTotal)
      || typeof financeEvidence.assessmentSnapshotFingerprint !== 'string'
      || !/^[0-9a-f]{64}$/i.test(financeEvidence.assessmentSnapshotFingerprint)
      || !Array.isArray(financeEvidence.optionalLineIds)) {
      throw new AnnualEnrollmentError('The saved Finance evidence could not be verified. Entry activation was not recorded.', 409);
    }
    if (!Number.isSafeInteger(Number(handoff.handed_off_by)) || !handoff.idempotency_key
      || !/^[0-9a-f]{64}$/i.test(String(handoff.request_fingerprint || ''))) {
      throw new AnnualEnrollmentError('The saved Registrar handoff evidence could not be verified. Entry activation was not recorded.', 409);
    }
    const priorConfirmation = await transaction.request().input('annualEnrollmentId', sql.Int, Number(parent.id))
      .query(`SELECT id FROM annual_registrar_confirmations WHERE annual_enrollment_id = @annualEnrollmentId FOR UPDATE`);
    if (priorConfirmation.recordset?.length) {
      await saveHandoffAttempt(transaction, handoff.id, 'registrar_review_required', 'confirmation_record_conflict');
      return { status: 'registrar_review_required', annualEnrollmentId: Number(parent.id) };
    }
    const selectionJson = JSON.stringify({ optionalLineIds: financeEvidence.optionalLineIds });
    const confirmationPayload = {
      annualEnrollmentId: Number(parent.id), handoffId: Number(handoff.id),
      prerequisiteFingerprint: handoff.prerequisite_fingerprint,
      financeReviewId: Number(financeEvidence.financeReviewId), assessmentId: Number(financeEvidence.assessmentId),
      assessmentSnapshotFingerprint: financeEvidence.assessmentSnapshotFingerprint.toLowerCase()
    };
    if (parent.intake_kind === 'transferee') {
      confirmationPayload.transfereeReviewRevisionId = Number(handoff.transferee_review_revision_id);
      confirmationPayload.transfereeReviewVersion = Number(handoff.transferee_review_version);
      confirmationPayload.transfereeClassificationEventId = handoff.transferee_classification_event_id == null
        ? null : Number(handoff.transferee_classification_event_id);
    }
    const confirmationInputFingerprint = crypto.createHash('sha256').update(JSON.stringify(confirmationPayload)).digest('hex');
    const confirmationRequestFingerprint = crypto.createHash('sha256')
      .update(JSON.stringify({ confirmationInputFingerprint, clearanceFingerprint: handoff.clearance_fingerprint })).digest('hex');
    const confirmation = await transaction.request()
      .input('annualEnrollmentId', sql.Int, Number(parent.id))
      .input('studentId', sql.Int, Number(parent.student_id))
      .input('schoolYear', sql.NVarChar(20), parent.school_year)
      .input('gradeLevel', sql.NVarChar(50), parent.grade_level)
      .input('entryEnrollmentId', sql.Int, Number(parent.entry_enrollment_id))
      .input('assessmentId', sql.Int, Number(financeEvidence.assessmentId))
      .input('financeReviewId', sql.BigInt, Number(financeEvidence.financeReviewId))
      .input('scheduleId', sql.Int, Number(financeEvidence.scheduleId))
      .input('scheduleVersion', sql.Int, Number(financeEvidence.scheduleVersion))
      .input('voucherCode', sql.NVarChar(10), financeEvidence.voucherCode)
      .input('payableTotal', sql.Decimal(12, 2), financeEvidence.payableTotal)
      .input('selectionJson', sql.NVarChar(sql.MAX), selectionJson)
      .input('assessmentSnapshotFingerprint', sql.Char(64), financeEvidence.assessmentSnapshotFingerprint.toLowerCase())
      .input('actorId', sql.Int, Number(handoff.handed_off_by))
      .input('idempotencyKey', sql.UniqueIdentifier, handoff.idempotency_key)
      .input('requestFingerprint', sql.Char(64), confirmationRequestFingerprint)
      .input('inputFingerprint', sql.Char(64), confirmationInputFingerprint)
      .input('clearanceFingerprint', sql.Char(64), String(handoff.clearance_fingerprint).toLowerCase())
      .input('handoffId', sql.BigInt, Number(handoff.id))
      .input('entryDpState', sql.VarChar(24), financeEvidence.entryDpState)
      .input('transfereeReviewId', sql.BigInt, parent.intake_kind === 'transferee' ? Number(handoff.transferee_review_revision_id) : null)
      .input('transfereeReviewVersion', sql.Int, parent.intake_kind === 'transferee' ? Number(handoff.transferee_review_version) : null)
      .input('classificationEventId', sql.BigInt, parent.intake_kind === 'transferee'
        ? handoff.transferee_classification_event_id ?? null : null)
      .query(`INSERT INTO annual_registrar_confirmations
        (annual_enrollment_id, student_id, school_year, grade_level, assessment_id, finance_review_id,
          entry_dp_state_at_confirmation, registrar_handoff_event_id, schedule_id, schedule_version,
          voucher_code_snapshot, payable_total, selection_json, assessment_snapshot_fingerprint,
          confirmed_by, idempotency_key, request_fingerprint, entry_enrollment_id, input_fingerprint,
          clearance_snapshot_fingerprint, transferee_review_revision_id, transferee_review_version,
          transferee_classification_event_id)
        VALUES (@annualEnrollmentId, @studentId, @schoolYear, @gradeLevel, @assessmentId, @financeReviewId,
          @entryDpState, @handoffId, @scheduleId, @scheduleVersion, @voucherCode, @payableTotal,
          @selectionJson, @assessmentSnapshotFingerprint, @actorId, @idempotencyKey, @requestFingerprint,
          @entryEnrollmentId, @inputFingerprint, @clearanceFingerprint, @transfereeReviewId,
          @transfereeReviewVersion, @classificationEventId)`);
    if (!Number.isSafeInteger(Number(confirmation.insertId)) || Number(confirmation.insertId) < 1) {
      throw new Error('Digital enrollment compatibility confirmation returned no identifier.');
    }

    const enrollment = await finalizePlacementInTransaction(transaction, actor, Number(parent.entry_enrollment_id), {
      requireConfirmation: false, activateStudentLogin: false
    });
    const inserted = await transaction.request()
      .input('annualEnrollmentId', sql.Int, Number(parent.id))
      .input('studentId', sql.Int, Number(parent.student_id))
      .input('schoolYear', sql.NVarChar(20), parent.school_year)
      .input('gradeLevel', sql.NVarChar(50), parent.grade_level)
      .input('entryEnrollmentId', sql.Int, Number(parent.entry_enrollment_id))
      .input('handoffId', sql.BigInt, Number(handoff.id))
      .input('financeReviewId', sql.BigInt, Number(financeEvidence.financeReviewId))
      .input('assessmentId', sql.Int, Number(financeEvidence.assessmentId))
      .input('entryDpState', sql.VarChar(24), financeEvidence.entryDpState)
      .input('activationTrigger', sql.VarChar(24), activationTrigger)
      .input('actorId', sql.Int, Number(actor.id))
      .input('actorRole', sql.VarChar(20), actor.role)
      .query(`INSERT INTO annual_entry_activations
        (annual_enrollment_id, student_id, school_year, grade_level, entry_enrollment_id,
          registrar_handoff_id, finance_review_id, assessment_id, entry_dp_state,
          activation_trigger, activated_by, activated_by_role)
        VALUES (@annualEnrollmentId, @studentId, @schoolYear, @gradeLevel, @entryEnrollmentId,
          @handoffId, @financeReviewId, @assessmentId, @entryDpState,
          @activationTrigger, @actorId, @actorRole)`);
    if (!Number.isSafeInteger(inserted.insertId) || inserted.insertId < 1) throw new Error('Entry activation insert returned no identifier.');
    await saveHandoffAttempt(transaction, handoff.id, 'activated', null);
    await writeAudit(transaction, actor, 'annual_entry_activated', inserted.insertId, {
      annualEnrollmentId: Number(parent.id), entryEnrollmentId: Number(parent.entry_enrollment_id),
      handoffId: Number(handoff.id), financeReviewId: Number(financeEvidence.financeReviewId),
      assessmentId: Number(financeEvidence.assessmentId), entryDpState: financeEvidence.entryDpState,
      activationTrigger
    });
    return { status: 'activated', annualEnrollmentId: Number(parent.id), activationId: Number(inserted.insertId),
      enrollment, financeReviewId: Number(financeEvidence.financeReviewId), assessmentId: Number(financeEvidence.assessmentId) };
  }

  async function submitRegistrarHandoff(actorInput, annualInput, input = {}) {
    if (!annualFinanceService?.assertAnnualEntryDownPaymentReadyInTransaction) {
      throw new AnnualEnrollmentError('Finance evidence is unavailable. Registrar handoff cannot be completed.', 503);
    }
    const annualEnrollmentId = normalizeId(annualInput, 'annual enrollment');
    const idempotencyKey = normalizeUuid(input.idempotencyKey, 'Registrar handoff');
    const requestedReviewId = normalizeOptionalReviewId(input.transfereeReviewRevisionId, 'approved previous-school review');
    const requestedReviewVersion = normalizeOptionalReviewId(input.transfereeReviewVersion, 'approved review version');
    const clearanceFingerprint = typeof input.clearanceFingerprint === 'string'
      && /^[0-9a-f]{64}$/i.test(input.clearanceFingerprint)
      ? input.clearanceFingerprint.toLowerCase() : null;
    const prerequisiteFingerprint = typeof input.prerequisiteFingerprint === 'string'
      && /^[0-9a-f]{64}$/i.test(input.prerequisiteFingerprint)
      ? input.prerequisiteFingerprint.toLowerCase() : null;
    if (!clearanceFingerprint || !prerequisiteFingerprint) {
      throw new AnnualEnrollmentError('Reload the Registrar prerequisite review before sending the Finance handoff.', 409);
    }
    const ownerPool = await getPool();
    const ownerResult = await ownerPool.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
      .query('SELECT intake_kind FROM annual_enrollments WHERE id = @annualEnrollmentId');
    const owner = ownerResult.recordset?.[0];
    if (!owner) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
    const requestPayload = { annualEnrollmentId, clearanceFingerprint, prerequisiteFingerprint };
    if (owner.intake_kind === 'transferee') {
      requestPayload.transfereeReviewRevisionId = requestedReviewId;
      requestPayload.transfereeReviewVersion = requestedReviewVersion;
    }
    const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex');
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const ownerResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query('SELECT student_id FROM annual_enrollments WHERE id = @annualEnrollmentId');
      const owner = ownerResult.recordset?.[0];
      if (!owner) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
      const student = await debtRevisions.lockStudent(transaction, Number(owner.student_id));
      if (!student) throw new AnnualEnrollmentError('Student record not found.', 404);
      const priorResult = await transaction.request().input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .query(`SELECT handoff.id, handoff.annual_enrollment_id, handoff.clearance_fingerprint,
            handoff.prerequisite_fingerprint,
            handoff.request_fingerprint, handoff.activation_attempt_status,
            handoff.transferee_review_revision_id, handoff.transferee_review_version,
            handoff.transferee_classification_event_id
          FROM annual_registrar_handoff_events AS handoff WHERE handoff.idempotency_key = @idempotencyKey FOR UPDATE`);
      const prior = priorResult.recordset?.[0];
      if (prior) {
        if (Number(prior.annual_enrollment_id) !== annualEnrollmentId
          || prior.clearance_fingerprint !== clearanceFingerprint || prior.request_fingerprint !== requestFingerprint) {
          throw new AnnualEnrollmentError('This handoff token was already used for different prerequisite details.', 409);
        }
        return { annualEnrollmentId, handoffId: Number(prior.id), status: prior.activation_attempt_status, alreadyHandedOff: true };
      }
      const parent = await validateAnnualHandoffContext(transaction, annualEnrollmentId);
      const academicReview = await bindTransfereeAcademicReview(transaction, parent, requestedReviewId, requestedReviewVersion);
      const review = await assertClearanceGate(transaction, 'assertAnnualEntryPrerequisitesInTransaction', {
        actorId: actor.id, annualId: annualEnrollmentId, expectedFingerprint: clearanceFingerprint
      });
      const handoffFingerprint = handoffPrerequisiteFingerprint(parent, review.fingerprint);
      if (handoffFingerprint !== prerequisiteFingerprint) {
        throw new AnnualEnrollmentError('Academic prerequisites or the entry placement changed. Reload the Registrar review before sending the Finance handoff.', 409);
      }
      const latestResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`SELECT id, handoff_version, clearance_fingerprint, prerequisite_fingerprint, activation_attempt_status,
            transferee_review_revision_id, transferee_review_version, transferee_classification_event_id
          FROM annual_registrar_handoff_events WHERE annual_enrollment_id = @annualEnrollmentId
          ORDER BY handoff_version DESC LIMIT 1 FOR UPDATE`);
      const latest = latestResult.recordset?.[0];
      if (latest && latest.prerequisite_fingerprint === handoffFingerprint
        && latest.activation_attempt_status === 'awaiting_finance'
        && Number(latest.transferee_review_revision_id || 0) === Number(academicReview?.id || 0)
        && Number(latest.transferee_review_version || 0) === Number(academicReview?.version || 0)
        && Number(latest.transferee_classification_event_id || 0) === Number(parent.sourceContext?.transfereeClassificationEventId || 0)) {
        return { annualEnrollmentId, handoffId: Number(latest.id), status: latest.activation_attempt_status, alreadyHandedOff: true };
      }
      const version = Number(latest?.handoff_version || 0) + 1;
      const inserted = await transaction.request()
        .input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('studentId', sql.Int, Number(parent.student_id))
        .input('schoolYear', sql.NVarChar(20), parent.school_year)
        .input('gradeLevel', sql.NVarChar(50), parent.grade_level)
        .input('version', sql.Int, version)
        .input('clearanceFingerprint', sql.Char(64), review.fingerprint)
        .input('prerequisiteFingerprint', sql.Char(64), handoffFingerprint)
        .input('idempotencyKey', sql.UniqueIdentifier, idempotencyKey)
        .input('requestFingerprint', sql.Char(64), requestFingerprint)
        .input('transfereeReviewId', sql.BigInt, academicReview?.id ?? null)
        .input('transfereeReviewVersion', sql.Int, academicReview?.version ?? null)
        .input('classificationEventId', sql.BigInt, parent.sourceContext?.transfereeClassificationEventId ?? null)
        .input('actorId', sql.Int, actor.id)
        .query(`INSERT INTO annual_registrar_handoff_events
          (annual_enrollment_id, student_id, school_year, grade_level, handoff_version,
            clearance_fingerprint, prerequisite_fingerprint, idempotency_key, request_fingerprint,
            transferee_review_revision_id, transferee_review_version, transferee_classification_event_id,
            handed_off_by, handed_off_by_role)
          VALUES (@annualEnrollmentId, @studentId, @schoolYear, @gradeLevel, @version,
            @clearanceFingerprint, @prerequisiteFingerprint, @idempotencyKey, @requestFingerprint,
            @transfereeReviewId, @transfereeReviewVersion, @classificationEventId, @actorId, 'registrar')`);
      if (!Number.isSafeInteger(inserted.insertId) || inserted.insertId < 1) throw new Error('Registrar handoff insert returned no identifier.');
      const handoff = { id: Number(inserted.insertId), clearance_fingerprint: review.fingerprint,
        prerequisite_fingerprint: handoffFingerprint, handed_off_by: actor.id,
        idempotency_key: idempotencyKey, request_fingerprint: requestFingerprint,
        transferee_review_revision_id: academicReview?.id ?? null,
        transferee_review_version: academicReview?.version ?? null,
        transferee_classification_event_id: parent.sourceContext?.transfereeClassificationEventId ?? null };
      await writeAudit(transaction, actor, 'annual_enrollment_handed_to_finance', annualEnrollmentId, {
        handoffId: handoff.id, handoffVersion: version, prerequisiteFingerprint: handoffFingerprint,
        transfereeReviewVersion: academicReview?.version ?? null
      });
      const activation = await activateHandoffInTransaction(transaction, actor, parent, handoff, 'registrar_handoff');
      return { annualEnrollmentId, handoffId: handoff.id, status: activation.status,
        activated: activation.status === 'activated', alreadyHandedOff: false };
    });
  }

  async function getRegistrarHandoffStatus(actorInput, annualInput, clearanceFingerprintInput) {
    const annualEnrollmentId = normalizeId(annualInput, 'annual enrollment');
    const clearanceFingerprint = typeof clearanceFingerprintInput === 'string' && /^[0-9a-f]{64}$/i.test(clearanceFingerprintInput)
      ? clearanceFingerprintInput.toLowerCase() : null;
    if (!clearanceFingerprint) throw new AnnualEnrollmentError('Reload the Registrar prerequisite review.', 409);
    return runTransaction(async (transaction) => {
      await requireRegistrar(transaction.request(), actorInput);
      const ownerResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query('SELECT student_id FROM annual_enrollments WHERE id = @annualEnrollmentId');
      const owner = ownerResult.recordset?.[0];
      if (!owner) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
      const student = await debtRevisions.lockStudent(transaction, Number(owner.student_id));
      if (!student) throw new AnnualEnrollmentError('Student record not found.', 404);
      const parent = await validateAnnualHandoffContext(transaction, annualEnrollmentId);
      const transfereeReview = parent.intake_kind === 'transferee'
        ? await latestApprovedTransfereeReview(transaction, annualEnrollmentId) : null;
      parent.transfereeAcademicReviewRevisionId = transfereeReview?.id ?? null;
      parent.transfereeAcademicReviewVersion = transfereeReview?.version ?? null;
      const latestResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`SELECT id, handoff_version, clearance_fingerprint, prerequisite_fingerprint,
            activation_attempt_status, handed_off_at, transferee_review_revision_id,
            transferee_review_version, transferee_classification_event_id
          FROM annual_registrar_handoff_events WHERE annual_enrollment_id = @annualEnrollmentId
          ORDER BY handoff_version DESC LIMIT 1`);
      const latest = latestResult.recordset?.[0];
      const currentFingerprint = handoffPrerequisiteFingerprint(parent, clearanceFingerprint);
      if (!latest) return { exists: false, matchesPrerequisites: false, status: null,
        currentPrerequisiteFingerprint: currentFingerprint, transfereeReviewRequired: parent.intake_kind === 'transferee',
        transfereeReviewReady: parent.intake_kind !== 'transferee' || Boolean(transfereeReview),
        transfereeReview: transfereeReview || null };
      const blocked = ['academic_review_required', 'registrar_review_required'].includes(latest.activation_attempt_status);
      const handoffReviewMatches = parent.intake_kind !== 'transferee'
        || Boolean(transfereeReview && Number(latest.transferee_review_revision_id) === transfereeReview.id
          && Number(latest.transferee_review_version) === transfereeReview.version
          && Number(latest.transferee_classification_event_id || 0)
            === Number(parent.sourceContext?.transfereeClassificationEventId || 0));
      return { exists: true, handoffId: Number(latest.id), handoffVersion: Number(latest.handoff_version),
        currentPrerequisiteFingerprint: currentFingerprint,
        handedOffAt: latest.handed_off_at, status: latest.activation_attempt_status,
        transfereeReviewRequired: parent.intake_kind === 'transferee', transfereeReviewReady: handoffReviewMatches,
        transfereeReview: transfereeReview || null,
        matchesPrerequisites: !blocked && latest.clearance_fingerprint === clearanceFingerprint
          && latest.prerequisite_fingerprint === currentFingerprint && handoffReviewMatches };
    });
  }

  async function financeHandoffsInTransaction(transaction, actorInput, { annualEnrollmentId = null, studentId = null } = {}) {
    const actor = await requireFinanceActor(transaction.request(), actorInput);
    const annualId = annualEnrollmentId == null ? null : normalizeId(String(annualEnrollmentId), 'annual enrollment');
    const ownerStudentId = studentId == null ? null : normalizeId(String(studentId), 'student');
    if (!annualId && !ownerStudentId) return [];
    let lockStudentId = ownerStudentId;
    if (annualId) {
      const ownerResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualId)
        .query('SELECT student_id FROM annual_enrollments WHERE id = @annualEnrollmentId');
      const owner = ownerResult.recordset?.[0];
      if (!owner) return [];
      if (lockStudentId && Number(owner.student_id) !== lockStudentId) return [];
      lockStudentId = Number(owner.student_id);
    }
    const lockedStudent = await debtRevisions.lockStudent(transaction, lockStudentId);
    if (!lockedStudent) throw new AnnualEnrollmentError('Student record not found.', 404);
    const candidateResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualId)
      .input('studentId', sql.Int, ownerStudentId)
      .query(`WITH latest_handoffs AS (
          SELECT handoff.*, ROW_NUMBER() OVER (PARTITION BY handoff.annual_enrollment_id
            ORDER BY handoff.handoff_version DESC, handoff.id DESC) AS handoff_rank
          FROM annual_registrar_handoff_events AS handoff
        )
        SELECT annual.id AS annual_enrollment_id, annual.student_id, latest.id AS handoff_id,
          latest.clearance_fingerprint, latest.prerequisite_fingerprint, latest.activation_attempt_status,
          latest.handed_off_by, latest.idempotency_key, latest.request_fingerprint,
          latest.transferee_review_revision_id, latest.transferee_review_version,
          latest.transferee_classification_event_id
        FROM annual_enrollments AS annual
        INNER JOIN latest_handoffs AS latest ON latest.annual_enrollment_id = annual.id AND latest.handoff_rank = 1
        LEFT JOIN annual_entry_activations AS activation ON activation.annual_enrollment_id = annual.id
        WHERE annual.intake_status = 'pending' AND activation.id IS NULL
          AND (@annualEnrollmentId IS NULL OR annual.id = @annualEnrollmentId)
          AND (@studentId IS NULL OR annual.student_id = @studentId)
        ORDER BY annual.id FOR UPDATE`);
    const activations = [];
    for (const candidate of candidateResult.recordset || []) {
      if (['academic_review_required', 'registrar_review_required'].includes(candidate.activation_attempt_status)) {
        activations.push({ annualEnrollmentId: Number(candidate.annual_enrollment_id), status: candidate.activation_attempt_status });
        continue;
      }
      let parent;
      try {
        parent = await validateAnnualHandoffContext(transaction, Number(candidate.annual_enrollment_id));
      } catch (error) {
        if (!(error instanceof AnnualEnrollmentError) || error.status !== 409) throw error;
        await saveHandoffAttempt(transaction, Number(candidate.handoff_id), 'registrar_review_required', 'registrar_review_required');
        activations.push({ annualEnrollmentId: Number(candidate.annual_enrollment_id), status: 'registrar_review_required' });
        continue;
      }
      const activation = await activateHandoffInTransaction(transaction, actor, parent, {
        id: Number(candidate.handoff_id), clearance_fingerprint: candidate.clearance_fingerprint,
        prerequisite_fingerprint: candidate.prerequisite_fingerprint, handed_off_by: candidate.handed_off_by,
        idempotency_key: candidate.idempotency_key, request_fingerprint: candidate.request_fingerprint,
        transferee_review_revision_id: candidate.transferee_review_revision_id,
        transferee_review_version: candidate.transferee_review_version,
        transferee_classification_event_id: candidate.transferee_classification_event_id
      }, 'finance_commit');
      activations.push(activation);
    }
    return activations;
  }

  async function retryFinanceHandoffs(actorInput, selector = {}) {
    return runTransaction((transaction) => financeHandoffsInTransaction(transaction, actorInput, selector));
  }

  async function issueFirstLoginPassword(actorInput, annualInput) {
    return issueFirstLoginPasswordForRole(actorInput, annualInput, 'registrar', null);
  }

  async function issueFirstLoginPasswordForFinance(actorInput, annualInput, studentInput) {
    return issueFirstLoginPasswordForRole(actorInput, annualInput, 'finance', normalizeId(studentInput, 'student'));
  }

  async function issueFirstLoginPasswordForRole(actorInput, annualInput, role, expectedStudentId) {
    const annualEnrollmentId = normalizeId(annualInput, 'annual enrollment');
    return runTransaction(async (transaction) => {
      const actor = role === 'finance'
        ? await requireFinanceActor(transaction.request(), actorInput)
        : await requireRegistrar(transaction.request(), actorInput);
      const ownerResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query('SELECT student_id FROM annual_enrollments WHERE id = @annualEnrollmentId');
      const owner = ownerResult.recordset?.[0];
      if (!owner) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
      const student = await debtRevisions.lockStudent(transaction, Number(owner.student_id));
      if (!student) throw new AnnualEnrollmentError('Student record not found.', 404);
      const result = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('studentId', sql.Int, Number(owner.student_id))
        .query(`SELECT annual.id, annual.intake_status, annual.account_activation_pending,
            student.id AS student_id, student.student_no, student.first_name, student.middle_name,
            student.last_name, student.suffix, student.birth_date, student.user_id,
            account.email, account.is_active, account.invitation_required
          FROM annual_enrollments AS annual
          INNER JOIN students AS student ON student.id = annual.student_id
          LEFT JOIN users AS account ON account.id = student.user_id AND account.role = 'student'
          INNER JOIN annual_entry_activations AS activation ON activation.annual_enrollment_id = annual.id
          INNER JOIN enrollments AS entry ON entry.id = activation.entry_enrollment_id
            AND entry.annual_enrollment_id = annual.id AND entry.student_id = student.id
            AND entry.annual_term_number = annual.entry_term_number
          WHERE annual.id = @annualEnrollmentId AND annual.student_id = @studentId
            AND annual.intake_status = 'enrolled' AND entry.enrollment_status = 'enrolled'
            AND entry.finalized_at IS NOT NULL FOR UPDATE`);
      const row = result.recordset?.[0];
      if (!row || (expectedStudentId != null && Number(row.student_id) !== expectedStudentId)) {
        throw new AnnualEnrollmentError('This student has no automatically activated entry enrollment.', 404);
      }
      if (row.intake_status !== 'enrolled' || !(row.account_activation_pending === true || row.account_activation_pending === 1)) {
        throw new AnnualEnrollmentError('A first-login password is available only while the enrolled student login is pending.', 409);
      }
      if (!row.user_id || row.is_active === true || row.is_active === 1
        || row.invitation_required === true || row.invitation_required === 1) {
        throw new AnnualEnrollmentError('The student login is no longer eligible for first-login activation.', 409);
      }
      const temporaryPassword = createStudentActivationPassword(row.last_name, row.birth_date);
      if (!temporaryPassword) {
        throw new AnnualEnrollmentError('The student’s saved surname and valid past birth date are required for first login. Correct the student record and retry.', 409);
      }
      const passwordHash = await hashPassword(temporaryPassword, BCRYPT_ROUNDS);
      const activated = await transaction.request().input('userId', sql.Int, row.user_id)
        .input('passwordHash', sql.NVarChar(255), passwordHash)
        .query(`UPDATE users SET is_active = 1, must_change_password = 1, password_hash = @passwordHash,
            auth_session_version = UUID(), updated_at = UTC_TIMESTAMP(6)
          WHERE id = @userId AND role = 'student' AND is_active = 0 AND invitation_required = 0`);
      if (activated.affectedRows !== 1) throw new AnnualEnrollmentError('The student login changed before the password was issued. No password was returned.', 409);
      const cleared = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`UPDATE annual_enrollments SET account_activation_pending = 0, updated_at = UTC_TIMESTAMP(6)
          WHERE id = @annualEnrollmentId AND account_activation_pending = 1`);
      if (cleared.affectedRows !== 1) throw new AnnualEnrollmentError('The first-login request changed before it was completed.', 409);
      await writeAudit(transaction, actor, 'student_first_login_password_issued', annualEnrollmentId, { studentId: Number(row.student_id) });
      return { annualEnrollmentId, studentId: Number(row.student_id), studentNo: row.student_no,
        firstName: row.first_name, middleName: row.middle_name, lastName: row.last_name, suffix: row.suffix,
        email: row.email, temporaryPassword };
    });
  }

  async function changeTermStatus(actorInput, enrollmentInput, statusInput, reasonInput) {
    const enrollmentId = normalizeId(enrollmentInput, 'enrollment');
    const status = typeof statusInput === 'string' ? statusInput : '';
    const eventType = STATUSES.get(status);
    if (!eventType) throw new AnnualEnrollmentError('Use a dated departure case for dropped or transferred placements. This form records cancellation only.');
    const reason = printable(reasonInput || '', 'Reason', 1000, { required: true });
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const selected = await transaction.request().input('enrollmentId', sql.Int, enrollmentId)
        .query(`SELECT enrollment.id, enrollment.annual_enrollment_id, enrollment.enrollment_status,
            annual.intake_status, student.status AS student_status
          FROM enrollments AS enrollment
          INNER JOIN annual_enrollments AS annual ON annual.id = enrollment.annual_enrollment_id
          INNER JOIN students AS student ON student.id = enrollment.student_id
          WHERE enrollment.id = @enrollmentId FOR UPDATE`);
      const row = selected.recordset?.[0];
      if (!row) throw new AnnualEnrollmentError('Annual term placement not found.', 404);
      if (row.intake_status === 'legacy') throw new AnnualEnrollmentError('Legacy term history is read-only.', 409);
      if (row.student_status === 'archived') throw new AnnualEnrollmentError('Archived student history is read-only.', 409);
      if (!['pending_payment', 'enrolled'].includes(row.enrollment_status)) throw new AnnualEnrollmentError('This term placement cannot be changed from its current status.', 409);
      const update = await transaction.request()
        .input('enrollmentId', sql.Int, enrollmentId)
        .input('status', sql.NVarChar(30), status)
        .query(`UPDATE enrollments SET enrollment_status = @status
          WHERE id = @enrollmentId AND enrollment_status IN ('pending_payment', 'enrolled')`);
      if (update.rowsAffected?.[0] !== 1) throw new AnnualEnrollmentError('This term placement changed while the request was being saved.', 409);
      await transaction.request()
        .input('annualEnrollmentId', sql.Int, row.annual_enrollment_id)
        .input('enrollmentId', sql.Int, enrollmentId)
        .input('actorId', sql.Int, actor.id)
        .input('eventType', sql.NVarChar(40), eventType)
        .input('reason', sql.NVarChar(1000), reason)
        .query(`INSERT INTO annual_enrollment_events (annual_enrollment_id, enrollment_id, actor_id, event_type, reason)
          VALUES (@annualEnrollmentId, @enrollmentId, @actorId, @eventType, @reason)`);
      await writeAudit(transaction, actor, eventType, enrollmentId, { annualEnrollmentId: row.annual_enrollment_id, reason });
      return { enrollmentId, status };
    });
  }

  async function updateVoucher(actorInput, annualEnrollmentInput, voucherInput, reasonInput) {
    const annualEnrollmentId = normalizeId(annualEnrollmentInput, 'annual enrollment');
    if (!['PUB', 'ESC', 'NV'].includes(voucherInput)) throw new AnnualEnrollmentError('Choose a voucher type: PUB, ESC, or NV.');
    const reason = printable(reasonInput || '', 'Voucher type change reason', 1000, { required: true });
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const currentResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query(`SELECT annual.id, annual.voucher_code, annual.voucher_category, student.status AS student_status
          FROM annual_enrollments AS annual
          INNER JOIN students AS student ON student.id = annual.student_id
          WHERE annual.id = @annualEnrollmentId AND annual.intake_status <> 'legacy' FOR UPDATE`);
      const current = currentResult.recordset?.[0];
      if (!current) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
      if (current.student_status === 'archived') throw new AnnualEnrollmentError('Archived student history is read-only.', 409);
      await transaction.request()
        .input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .input('voucherCode', sql.NVarChar(10), voucherInput)
        .query(`UPDATE annual_enrollments SET voucher_code = @voucherCode,
            updated_at = UTC_TIMESTAMP(6)
          WHERE id = @annualEnrollmentId`);
      const assessmentResult = await transaction.request().input('annualEnrollmentId', sql.Int, annualEnrollmentId)
        .query('SELECT id FROM annual_assessments WHERE annual_enrollment_id = @annualEnrollmentId');
      if (assessmentResult.recordset?.length) {
        const assessmentId = Number(assessmentResult.recordset[0].id);
        await transaction.request()
          .input('annualEnrollmentId', sql.Int, annualEnrollmentId)
          .input('assessmentId', sql.Int, assessmentId)
          .input('actorId', sql.Int, actor.id)
          .input('reason', sql.NVarChar(1000), reason)
          .query(`INSERT INTO annual_enrollment_events
              (annual_enrollment_id, finance_assessment_id, actor_id, event_type, reason)
            VALUES (@annualEnrollmentId, @assessmentId, @actorId, 'voucher_review_flagged', @reason)`);
      }
      await writeAudit(transaction, actor, 'annual_voucher_changed', annualEnrollmentId, {
        oldVoucherCode: current.voucher_code, oldVoucherCategory: current.voucher_category,
        voucherCode: voucherInput, assessmentReviewRequired: Boolean(assessmentResult.recordset?.length), reason
      });
      return { annualEnrollmentId, assessmentReviewRequired: Boolean(assessmentResult.recordset?.length) };
    });
  }

  async function updateTermPlacement(actorInput, enrollmentInput, sectionInput, reasonInput) {
    const enrollmentId = normalizeId(enrollmentInput, 'enrollment');
    const sectionId = normalizeId(sectionInput, 'section');
    const reason = printable(reasonInput || '', 'Placement change reason', 1000, { required: true });
    return runTransaction(async (transaction) => {
      const actor = await requireRegistrar(transaction.request(), actorInput);
      const currentResult = await transaction.request().input('enrollmentId', sql.Int, enrollmentId)
        .query(`SELECT enrollment.id, enrollment.annual_enrollment_id, enrollment.academic_term_id,
            enrollment.enrollment_status, annual.grade_level, annual.school_year, annual.intake_status,
            student.status AS student_status
          FROM enrollments AS enrollment
          INNER JOIN annual_enrollments AS annual ON annual.id = enrollment.annual_enrollment_id
          INNER JOIN students AS student ON student.id = enrollment.student_id
          WHERE enrollment.id = @enrollmentId FOR UPDATE`);
      const current = currentResult.recordset?.[0];
      if (!current) throw new AnnualEnrollmentError('Annual term placement not found.', 404);
      if (current.intake_status === 'legacy') throw new AnnualEnrollmentError('Legacy term history is read-only.', 409);
      if (current.student_status === 'archived') throw new AnnualEnrollmentError('Archived student history is read-only.', 409);
      if (current.enrollment_status !== 'pending_payment') throw new AnnualEnrollmentError('Only an unfinalized term placement can be changed.', 409);
      const assigned = await transaction.request().input('enrollmentId', sql.Int, enrollmentId)
        .query(`SELECT id FROM student_subjects
          WHERE enrollment_id = @enrollmentId LIMIT 1 FOR UPDATE`);
      if (assigned.recordset?.length) throw new AnnualEnrollmentError('This term already has academic assignments. Its section cannot be changed.', 409);
      const sectionResult = await transaction.request()
        .input('sectionId', sql.Int, sectionId)
        .input('termId', sql.Int, current.academic_term_id)
        .input('gradeLevel', sql.NVarChar(50), current.grade_level)
        .input('schoolYear', sql.NVarChar(20), current.school_year)
        .query(`SELECT section.id FROM sections AS section
          INNER JOIN academic_terms AS term ON term.id = section.academic_term_id
          WHERE section.id = @sectionId AND section.academic_term_id = @termId
            AND section.grade_level = @gradeLevel AND term.school_year = @schoolYear FOR UPDATE`);
      if (!sectionResult.recordset?.length) throw new AnnualEnrollmentError('Choose a section in the same term, school year, and grade level.', 409);
      const updated = await transaction.request().input('enrollmentId', sql.Int, enrollmentId).input('sectionId', sql.Int, sectionId)
        .query(`UPDATE enrollments SET section_id = @sectionId
          WHERE id = @enrollmentId AND enrollment_status = 'pending_payment' AND finalized_at IS NULL`);
      if (updated.rowsAffected?.[0] !== 1) throw new AnnualEnrollmentError('The term placement changed before it could be saved.', 409);
      await transaction.request()
        .input('annualEnrollmentId', sql.Int, current.annual_enrollment_id)
        .input('enrollmentId', sql.Int, enrollmentId)
        .input('actorId', sql.Int, actor.id)
        .input('reason', sql.NVarChar(1000), reason)
        .query(`INSERT INTO annual_enrollment_events (annual_enrollment_id, enrollment_id, actor_id, event_type, reason)
          VALUES (@annualEnrollmentId, @enrollmentId, @actorId, 'term_placement_changed', @reason)`);
      await writeAudit(transaction, actor, 'annual_term_placement_changed', enrollmentId, {
        annualEnrollmentId: current.annual_enrollment_id, sectionId, reason
      });
      return { enrollmentId, sectionId };
    });
  }

  return {
    loadIntakeOptions, listTermOrderOptions, configureSchoolYearTermOrder,
    createAnnualIntake, listAnnualEnrollments, listAnnualEnrollmentsPage, listAnnualEnrollmentCounts,
    getAnnualManagementRecord, updateAnnualAdministrationDetails, recordAnnualTag, addSpecialSubject,
    correctAnnualNewIntakeToTransferee, getTransfereeAcademicReviewBinding,
    previewDeparture, createDepartureCase, finalizeAnnualTerm, confirmAnnualEnrollment,
    submitRegistrarHandoff, getRegistrarHandoffStatus,
    activateFinanceHandoffsInTransaction: financeHandoffsInTransaction,
    retryFinanceHandoffs, issueFirstLoginPassword, issueFirstLoginPasswordForFinance,
    changeTermStatus, updateVoucher, updateTermPlacement
  };
}

module.exports = {
  AnnualEnrollmentError,
  normalizeDepartureDetails,
  safeClearanceGateError,
  createAnnualEnrollmentService,
  normalizeAnnualInput,
  normalizeAnnualAdministrationDetails,
  applySameSectionDefaults,
  validatePreEnrollmentStudentProfile,
  normalizeEmail,
  normalizeUuid
};
