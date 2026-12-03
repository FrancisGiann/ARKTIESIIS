'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { readSqlFile, readForwardMigrations } = require('../scripts/db-setup-v2');
const { PoolFacade, Transaction, sql } = require('../src/config/database');
const { createAnnualEnrollmentService } = require('../src/services/annualEnrollmentService');
const { AnnualFinanceError, createAnnualFinanceService } = require('../src/services/annualFinanceService');
const { createRetakeReferralService } = require('../src/services/retakeReferralService');
const { createTransfereeAcademicReviewService } = require('../src/services/transfereeAcademicReviewService');

const socketPath = process.env.TRANSFEREE_REVIEW_TEST_SOCKET;
const user = process.env.TRANSFEREE_REVIEW_TEST_USER || 'root';
const password = process.env.TRANSFEREE_REVIEW_TEST_PASSWORD ?? '';
const year = '2026-2027';

function uuid() { return crypto.randomUUID(); }
function fingerprint() { return crypto.randomBytes(32).toString('hex'); }
function disposableSocket(socket) {
  return path.isAbsolute(socket) && (path.resolve(socket).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`)
    || path.resolve(socket) === path.resolve(os.homedir(), '.local/share/arktiesiis/local-mariadb/mariadb.sock'));
}
async function applyStatements(connection, statements) {
  for (const statement of statements) await connection.query(statement);
}

test('transferee review gates handoff and preserves retake Finance item identity across approval revisions', {
  skip: !socketPath && 'Set TRANSFEREE_REVIEW_TEST_SOCKET to a disposable MariaDB socket under /tmp.'
}, async () => {
  assert.equal(disposableSocket(socketPath), true, 'only a disposable /tmp MariaDB socket is accepted');
  const databaseName = `arktiesiis_transferee_${process.pid}_${crypto.randomBytes(5).toString('hex')}`;
  const admin = mysql.createPool({ socketPath, user, password, connectionLimit: 2 });
  let appPool;
  try {
    await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    appPool = mysql.createPool({ socketPath, user, password: '', database: databaseName, connectionLimit: 10,
      supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
      dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP'], multipleStatements: false });
    const connection = await appPool.getConnection();
    try {
      await applyStatements(connection, readSqlFile(path.join(__dirname, '../database/mariadb/schema.sql')));
      for (const migration of readForwardMigrations()) {
        await applyStatements(connection, migration.statements);
        await connection.execute('INSERT INTO schema_migrations (version) VALUES (?)', [migration.version]);
      }
    } finally { connection.release(); }

    const [versions] = await appPool.execute('SELECT version FROM schema_migrations ORDER BY version');
    assert.equal(versions.at(-1)?.version, 'v2.030');
    async function insertUser(role) {
      const [result] = await appPool.execute(`INSERT INTO users (email, password_hash, role, is_active)
        VALUES (?, 'integration-only-not-a-login-hash', ?, 1)`, [`${role}-${uuid()}@integration.invalid`, role]);
      return Number(result.insertId);
    }
    const registrarId = await insertUser('registrar');
    const financeId = await insertUser('finance');
    const adminId = await insertUser('database_admin');
    const frontDeskId = await insertUser('front_desk');
    const studentUserId = await insertUser('student');
    const [studentResult] = await appPool.execute(`INSERT INTO students
      (user_id, student_no, lrn, first_name, last_name, birth_date, status)
      VALUES (?, ?, ?, 'Synthetic', 'Transfer', '2009-05-17', 'active')`,
    [studentUserId, `XFER-${uuid().slice(0, 8)}`, String(900000000000 + Math.floor(Math.random() * 99999999999))]);
    const studentId = Number(studentResult.insertId);
    const lrnRows = await appPool.execute('SELECT lrn FROM students WHERE id = ?', [studentId]);
    const lrn = lrnRows[0][0].lrn;
    const preEnrollmentId = uuid();
    await appPool.execute(`INSERT INTO pre_enrollments
      (id, idempotency_key, request_fingerprint, school_year, first_name, last_name, lrn,
        target_grade_level, prior_grade_level, prior_school, email, status, created_by, updated_by,
        created_by_role, applicant_kind)
      VALUES (?, ?, ?, ?, 'Synthetic', 'Transfer', ?, 'Grade 11', 'Grade 10', 'North School',
        'transfer@example.invalid', 'enrollment_started', ?, ?, 'front_desk', 'transferee')`,
    [preEnrollmentId, uuid(), fingerprint(), year, lrn, frontDeskId, frontDeskId]);
    const [annualResult] = await appPool.execute(`INSERT INTO annual_enrollments
      (student_id, school_year, grade_level, voucher_code, intake_status, created_by, intake_kind,
        entry_term_number, account_activation_pending, pre_enrollment_id)
      VALUES (?, ?, 'Grade 11', 'PUB', 'pending', ?, 'transferee', 1, 1, ?)`, [studentId, year, registrarId, preEnrollmentId]);
    const annualId = Number(annualResult.insertId);
    const [termResult] = await appPool.execute('INSERT INTO academic_terms (school_year, term) VALUES (?, ?)', [year, 'Term 1']);
    const termId = Number(termResult.insertId);
    const [sectionResult] = await appPool.execute(`INSERT INTO sections (name, grade_level, academic_term_id)
      VALUES (?, 'Grade 11', ?)`, [`Xfer ${uuid().slice(0, 8)}`, termId]);
    const sectionId = Number(sectionResult.insertId);
    const [placementResult] = await appPool.execute(`INSERT INTO enrollments
      (student_id, academic_term_id, section_id, enrollment_status, annual_enrollment_id,
        annual_term_number, term_scope_status)
      VALUES (?, ?, ?, 'pending_payment', ?, 1, 'applicable')`, [studentId, termId, sectionId, annualId]);
    const enrollmentId = Number(placementResult.insertId);
    await appPool.execute('INSERT INTO financial_accounts (student_id, balance) VALUES (?, 0.00)', [studentId]);

    const [scheduleResult] = await appPool.execute(`INSERT INTO finance_schedules
      (school_year, grade_level, voucher_code, version_no, idempotency_key, request_fingerprint, created_by)
      VALUES (?, 'Grade 11', 'PUB', 1, ?, ?, ?)`, [year, uuid(), fingerprint(), financeId]);
    const scheduleId = Number(scheduleResult.insertId);
    const [assessmentResult] = await appPool.execute(`INSERT INTO annual_assessments
      (annual_enrollment_id, schedule_id, schedule_version, voucher_code_snapshot, assessed_by,
        selection_json, idempotency_key, request_fingerprint)
      VALUES (?, ?, 1, 'PUB', ?, '{}', ?, ?)`, [annualId, scheduleId, financeId, uuid(), fingerprint()]);
    assert.ok(Number(assessmentResult.insertId) > 0);

    const getPool = async () => new PoolFacade(appPool);
    const retakeService = createRetakeReferralService({ getPool, sql });
    const annualFinanceService = createAnnualFinanceService({ getPool, sql });
    const clearanceFingerprint = 'c'.repeat(64);
    let financeReady = false;
    let financeReviewId = null;
    const termClearanceService = {
      async assertAnnualEntryPrerequisitesInTransaction(_tx, input) {
        assert.equal(input.expectedFingerprint, clearanceFingerprint);
        return { ready: true, fingerprint: clearanceFingerprint };
      },
      async revalidateAnnualEntryHandoffInTransaction(_tx, input) {
        assert.equal(input.expectedFingerprint, clearanceFingerprint);
        return { ready: true, fingerprint: clearanceFingerprint };
      }
    };
    const annualService = createAnnualEnrollmentService({ getPool, sql,
      termClearanceService,
      annualFinanceService: {
        async assertAnnualEntryDownPaymentReadyInTransaction() {
          if (!financeReady || !financeReviewId) {
            throw new AnnualFinanceError('Synthetic Finance is not ready yet.', 409);
          }
          return {
            financeReviewId, assessmentId: Number(assessmentResult.insertId), scheduleId, scheduleVersion: 1,
            voucherCode: 'PUB', entryDpState: 'zero_due', payableTotal: '0.00',
            assessmentSnapshotFingerprint: 'a'.repeat(64), optionalLineIds: []
          };
        }
      }
    });
    const reviewService = createTransfereeAcademicReviewService({ getPool, sql, retakeReferralService: retakeService });

    const initial = await reviewService.load(registrarId, annualId);
    assert.equal(initial.latest.version, 0);
    assert.equal(initial.latest.items.length, 0);
    assert.equal((await reviewService.load(adminId, annualId)).readOnly, true);
    for (const roleUser of [financeId, frontDeskId, studentUserId]) {
      await assert.rejects(reviewService.load(roleUser, annualId), { status: 403 });
    }
    await assert.rejects(reviewService.saveDraft(adminId, annualId, 0, {}), { status: 403 });

    const sourceItemKey = uuid();
    const row = { sourceItemKey, subjectName: 'Applied Mathematics', finalGrade: '62',
      result: 'official_record:failed', nextAction: 'retake', targetTermNumber: '1', noActionReason: '' };
    const partialDraft = await reviewService.saveDraft(registrarId, annualId, 0, {
      sourceSchool: 'North School', sourceSchoolYear: '2025-2026', sourceGradeLevel: 'Grade 10',
      sourceTerm: 'Final term', officialRecordComplete: false, items: [{ ...row, result: 'unresolved', nextAction: '' }]
    });
    assert.equal(partialDraft.version, 1);
    await assert.rejects(reviewService.approve(registrarId, annualId, 1, {
      sourceSchool: 'North School', sourceSchoolYear: '2025-2026', sourceGradeLevel: 'Grade 10',
      sourceTerm: 'Final term', officialRecordComplete: true, items: [{ ...row, result: 'unresolved', nextAction: '' }]
    }), /Choose a next step for every Failed, Incomplete, or Withdrawn subject/,
    'the numeric 62 automatically fails and still requires the existing follow-up decision');
    await assert.rejects(reviewService.approve(registrarId, annualId, 1, {
      sourceSchool: 'North School', sourceSchoolYear: '2025-2026', sourceGradeLevel: 'Grade 10',
      sourceTerm: 'Final term', officialRecordComplete: true,
      items: [{ ...row, finalGrade: '', result: 'registrar_judgment:failed' }]
    }), /final grade shown on the official record/);
    const approved = await reviewService.approve(registrarId, annualId, 1, {
      sourceSchool: 'North School', sourceSchoolYear: '2025-2026', sourceGradeLevel: 'Grade 10',
      sourceTerm: 'Final term', officialRecordComplete: true, items: [row]
    });
    assert.equal(approved.version, 2);
    const [approvedItemHistory] = await appPool.execute(`SELECT final_grade, result_outcome, result_basis
      FROM transferee_academic_review_items WHERE review_revision_id = ?`, [approved.id]);
    assert.deepEqual(approvedItemHistory.map((item) => [item.final_grade, item.result_outcome, item.result_basis]),
      [['62', 'failed', 'registrar_judgment']]);
    const binding = await annualService.getTransfereeAcademicReviewBinding(registrarId, annualId);
    assert.deepEqual(binding.approvedReview, { id: approved.id, version: 2 });

    await assert.rejects(annualService.confirmAnnualEnrollment(registrarId, annualId, {
      clearanceSnapshotFingerprint: clearanceFingerprint, idempotencyKey: uuid()
    }), /valid approved previous-school review/);
    const handoffStatus = await annualService.getRegistrarHandoffStatus(registrarId, annualId, clearanceFingerprint);
    await assert.rejects(annualService.submitRegistrarHandoff(registrarId, annualId, {
      clearanceFingerprint, prerequisiteFingerprint: handoffStatus.currentPrerequisiteFingerprint, idempotencyKey: uuid()
    }), /approved previous-school review/);
    await assert.rejects(annualService.submitRegistrarHandoff(registrarId, annualId, {
      clearanceFingerprint, prerequisiteFingerprint: handoffStatus.currentPrerequisiteFingerprint,
      transfereeReviewRevisionId: approved.id, transfereeReviewVersion: 1, idempotencyKey: uuid()
    }), /approved previous-school review changed/);
    const handoff = await annualService.submitRegistrarHandoff(registrarId, annualId, {
      clearanceFingerprint, prerequisiteFingerprint: handoffStatus.currentPrerequisiteFingerprint,
      transfereeReviewRevisionId: approved.id, transfereeReviewVersion: approved.version, idempotencyKey: uuid()
    });
    assert.equal(handoff.status, 'awaiting_finance');
    const [savedHandoffs] = await appPool.execute(`SELECT transferee_review_revision_id, transferee_review_version,
        transferee_classification_event_id FROM annual_registrar_handoff_events WHERE annual_enrollment_id = ?`, [annualId]);
    assert.deepEqual([Number(savedHandoffs[0].transferee_review_revision_id), Number(savedHandoffs[0].transferee_review_version), savedHandoffs[0].transferee_classification_event_id],
      [approved.id, 2, null]);

    const correctionActor = registrarId;
    const newLrn = String(900000000000 + Math.floor(Math.random() * 99999999999));
    const [newStudentResult] = await appPool.execute(`INSERT INTO students
      (user_id, student_no, lrn, first_name, last_name, birth_date, status)
      VALUES (NULL, ?, ?, 'Synthetic', 'Correction', '2009-01-01', 'active')`, [`NEW-${uuid().slice(0, 8)}`, newLrn]);
    const newStudentId = Number(newStudentResult.insertId);
    const newSourceId = uuid();
    await appPool.execute(`INSERT INTO pre_enrollments
      (id, idempotency_key, request_fingerprint, school_year, first_name, last_name, lrn,
        target_grade_level, status, created_by, updated_by, created_by_role, applicant_kind)
      VALUES (?, ?, ?, ?, 'Synthetic', 'Correction', ?, 'Grade 11', 'enrollment_started', ?, ?, 'front_desk', 'new')`,
    [newSourceId, uuid(), fingerprint(), year, newLrn, frontDeskId, frontDeskId]);
    const [newAnnualResult] = await appPool.execute(`INSERT INTO annual_enrollments
      (student_id, school_year, grade_level, voucher_code, intake_status, created_by, intake_kind,
        entry_term_number, pre_enrollment_id)
      VALUES (?, ?, 'Grade 11', 'PUB', 'pending', ?, 'new', 1, ?)`, [newStudentId, year, registrarId, newSourceId]);
    const newAnnualId = Number(newAnnualResult.insertId);
    const corrected = await annualService.correctAnnualNewIntakeToTransferee(correctionActor, newAnnualId, {
      reason: 'Verified external-school transfer on the paper intake.'
    });
    assert.equal(corrected.alreadyCorrected, false);
    const [sourceAfterCorrection] = await appPool.execute(`SELECT source.applicant_kind, annual.intake_kind,
        event.from_kind, event.to_kind, event.reason, event.id AS event_id
      FROM annual_enrollments AS annual INNER JOIN pre_enrollments AS source ON source.id = annual.pre_enrollment_id
      INNER JOIN annual_intake_classification_events AS event ON event.annual_enrollment_id = annual.id
      WHERE annual.id = ?`, [newAnnualId]);
    assert.deepEqual([sourceAfterCorrection[0].applicant_kind, sourceAfterCorrection[0].intake_kind,
      sourceAfterCorrection[0].from_kind, sourceAfterCorrection[0].to_kind], ['new', 'transferee', 'new', 'transferee']);
    assert.equal(sourceAfterCorrection[0].reason, 'Verified external-school transfer on the paper intake.');
    const [classificationAudit] = await appPool.execute(`SELECT details_json FROM audit_logs
      WHERE action = 'registrar.annual_intake_classification_corrected' AND entity_id = ?`, [String(newAnnualId)]);
    assert.equal(JSON.parse(classificationAudit[0].details_json).reason, undefined);

    const [initialReferralRows] = await appPool.execute(`SELECT referral.id, referral.revision_no, item.item_key_id
      FROM registrar_retake_referrals AS referral INNER JOIN registrar_retake_referral_items AS item ON item.referral_id = referral.id
      WHERE referral.annual_enrollment_id = ? AND referral.is_current = 1`, [annualId]);
    assert.equal(initialReferralRows.length, 1, 'approval prepares one retake draft');
    const referralId = Number(initialReferralRows[0].id);
    const initialItemKeyId = Number(initialReferralRows[0].item_key_id);
    await retakeService.finalize(registrarId, referralId);
    await retakeService.financeDecisionInTransaction(financeId, initialItemKeyId, {
      decision: 'charge', amount: '12.00', chargeDescription: 'Repeat mathematics assessment',
      reason: 'Approved against the current assessment.', idempotencyKey: uuid()
    });
    const [postedBefore] = await appPool.execute(`SELECT COUNT(*) AS total FROM finance_retake_item_decisions
      WHERE item_key_id = ? AND decision = 'charge'`, [initialItemKeyId]);
    assert.equal(Number(postedBefore[0].total), 1);

    const nextReview = { sourceSchool: 'North School', sourceSchoolYear: '2025-2026', sourceGradeLevel: 'Grade 10',
      sourceTerm: 'Final term', officialRecordComplete: true, items: [row] };
    await reviewService.saveDraft(registrarId, annualId, 2, nextReview);
    const staleCorrection = await retakeService.startCorrection(registrarId, referralId, uuid());
    await assert.rejects(retakeService.finalize(registrarId, staleCorrection.referralId),
      /previous-school review changed/);
    const reapproved = await reviewService.approve(registrarId, annualId, 3, nextReview);
    assert.equal(reapproved.version, 4);
    const [approvedItemHistoryAfterRevision] = await appPool.execute(`SELECT final_grade, result_outcome, result_basis
      FROM transferee_academic_review_items WHERE review_revision_id = ?`, [approved.id]);
    assert.deepEqual(approvedItemHistoryAfterRevision, approvedItemHistory,
      'later revisions leave the earlier approved result unchanged');
    const refreshedReferral = await retakeService.getReferral(registrarId, staleCorrection.referralId);
    assert.equal(Number(refreshedReferral.transferee_review_revision_id), reapproved.id);
    assert.equal(Number(refreshedReferral.items[0].item_key_id), initialItemKeyId,
      'reapproval reuses the stable source item key with an existing posted charge');
    await retakeService.finalize(registrarId, staleCorrection.referralId);
    const financeQueue = await retakeService.listFinanceQueue(financeId);
    const transferFinanceItem = financeQueue.find((item) => Number(item.annual_enrollment_id) === annualId);
    assert.equal(Number(transferFinanceItem.item_key_id), initialItemKeyId);
    assert.equal(transferFinanceItem.finance_decision, 'charge');
    assert.doesNotMatch(JSON.stringify(transferFinanceItem), /North School|2025-2026|official_record|Final term/,
      'Finance projection contains only the existing retake detail');
    for (const restrictedField of ['finalGrade', 'resultOutcome', 'sourceRecordReference', 'transfereeReviewItemKey']) {
      assert.equal(Object.hasOwn(transferFinanceItem, restrictedField), false,
        `Finance projection omits ${restrictedField}`);
    }

    const noRetake = { ...nextReview, items: [{ sourceItemKey, subjectName: 'Applied Mathematics', finalGrade: '62',
      result: 'official_record:failed', nextAction: 'no_further_action', targetTermNumber: '', noActionReason: 'Course not offered for retake.' }] };
    await reviewService.saveDraft(registrarId, annualId, 4, noRetake);
    const noRetakeApproval = await reviewService.approve(registrarId, annualId, 5, noRetake);
    assert.equal(noRetakeApproval.version, 6);
    const [currentAfterRemoval] = await appPool.execute(`SELECT id FROM registrar_retake_referrals
      WHERE annual_enrollment_id = ? AND is_current = 1`, [annualId]);
    assert.equal(currentAfterRemoval.length, 0, 'removing the last retake removes the old referral from the current plan');
    const [postedAfterRemoval] = await appPool.execute(`SELECT COUNT(*) AS total FROM finance_retake_item_decisions
      WHERE item_key_id = ? AND decision = 'charge'`, [initialItemKeyId]);
    assert.equal(Number(postedAfterRemoval[0].total), 1, 'the posted charge remains historical');

    await reviewService.saveDraft(registrarId, annualId, 6, nextReview);
    const restored = await reviewService.approve(registrarId, annualId, 7, nextReview);
    assert.equal(restored.version, 8);
    const restoredReferral = await retakeService.listReferralHistory(registrarId, annualId);
    const currentRevision = restoredReferral.find((revision) => revision.is_current === 1 || revision.is_current === true);
    assert.ok(currentRevision);
    assert.equal(Number(currentRevision.revision_no), 3, 'remove and re-add advances from the maximum historical revision');
    const restoredDetail = await retakeService.getReferral(registrarId, currentRevision.id);
    assert.equal(Number(restoredDetail.items[0].item_key_id), initialItemKeyId,
      'remove and re-add reuses the same charge identity for the same official-record row');
    await retakeService.finalize(registrarId, currentRevision.id);
    const [postedAfterRestore] = await appPool.execute(`SELECT COUNT(*) AS total FROM finance_retake_item_decisions
      WHERE item_key_id = ? AND decision = 'charge'`, [initialItemKeyId]);
    assert.equal(Number(postedAfterRestore[0].total), 1, 're-approval does not create a second charge decision');

    const pendingReview = await reviewService.saveDraft(registrarId, annualId, 8, nextReview);
    assert.equal(pendingReview.version, 9);
    const financeRetry = await annualService.retryFinanceHandoffs(financeId, { annualEnrollmentId: annualId });
    assert.equal(financeRetry[0].status, 'registrar_review_required',
      'Finance retry rejects the old handoff after a newer draft replaces its approved review');
    const [confirmationRows] = await appPool.execute('SELECT id FROM annual_registrar_confirmations WHERE annual_enrollment_id = ?', [annualId]);
    assert.equal(confirmationRows.length, 0, 'neither the saved handoff nor Finance retry bypasses the latest review');

    const finalApproval = await reviewService.approve(registrarId, annualId, 9, nextReview);
    assert.equal(finalApproval.version, 10);
    const [reviewResult] = await appPool.execute(`INSERT INTO annual_finance_assessment_reviews
      (annual_enrollment_id, assessment_id, schedule_id, schedule_version, voucher_code_snapshot,
        current_voucher_code_snapshot, selection_json, assessment_fingerprint, dependency_fingerprint,
        zero_dp_attested, reviewed_by, reviewed_by_role, idempotency_key, request_fingerprint)
      VALUES (?, ?, ?, 1, 'PUB', 'PUB', '{}', ?, ?, 1, ?, 'finance', ?, ?)` ,
    [annualId, Number(assessmentResult.insertId), scheduleId, fingerprint(), fingerprint(), financeId, uuid(), fingerprint()]);
    financeReviewId = Number(reviewResult.insertId);
    financeReady = true;
    const finalStatus = await annualService.getRegistrarHandoffStatus(registrarId, annualId, clearanceFingerprint);
    const activated = await annualService.submitRegistrarHandoff(registrarId, annualId, {
      clearanceFingerprint, prerequisiteFingerprint: finalStatus.currentPrerequisiteFingerprint,
      transfereeReviewRevisionId: finalApproval.id, transfereeReviewVersion: finalApproval.version,
      idempotencyKey: uuid()
    });
    assert.equal(activated.status, 'activated', 'freshly bound Registrar handoff activates after Finance becomes ready');
    const [activationRows] = await appPool.execute(`SELECT annual.intake_status, confirmation.transferee_review_revision_id,
        confirmation.transferee_review_version
      FROM annual_enrollments AS annual INNER JOIN annual_registrar_confirmations AS confirmation
        ON confirmation.annual_enrollment_id = annual.id
      WHERE annual.id = ?`, [annualId]);
    assert.deepEqual([activationRows[0].intake_status, Number(activationRows[0].transferee_review_revision_id),
      Number(activationRows[0].transferee_review_version)], ['enrolled', finalApproval.id, 10]);
  } finally {
    if (appPool) await appPool.end();
    await admin.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
    await admin.end();
  }
});
