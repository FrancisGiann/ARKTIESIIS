'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const ejs = require('ejs');
const express = require('express');
const mysql = require('mysql2/promise');
const os = require('node:os');
const path = require('node:path');
const { readSqlFile, readForwardMigrations } = require('../scripts/db-setup-v2');
const { PoolFacade, sql } = require('../src/config/database');
const { STUDENT_LEDGER_SUMMARY_SQL, createAnnualFinanceService } = require('../src/services/annualFinanceService');
const { createStatementProjection } = require('../src/utils/financeStatementProjection');
const { createAnnualFinanceCasesService } = require('../src/services/annualFinanceCasesService');
const { createAnnualFinanceReportsService } = require('../src/services/annualFinanceReportsService');
const { createFinanceDashboardService } = require('../src/services/financeDashboardService');
const { createFinanceReviewActionService } = require('../src/services/financeReviewActionService');
const { createFinanceRouter } = require('../src/routes/finance');
const { formatMoney } = require('../src/utils/formatMoney');

const socketPath = process.env.FINANCE_REDESIGN_TEST_SOCKET;
const databaseUser = process.env.FINANCE_REDESIGN_TEST_USER || 'root';
const temporaryRoot = `${path.resolve(os.tmpdir())}${path.sep}`;
const repoRoot = path.resolve(__dirname, '..');

function safeDatabaseName() {
  return `arktiesiis_finance_redesign_${process.pid}_${crypto.randomBytes(5).toString('hex')}`;
}

function moneyCents(value) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  assert.ok(match, `MariaDB monetary result is not a decimal string (type=${typeof value}, null=${value === null}, undefined=${value === undefined})`);
  const cents = BigInt(match[2]) * 100n + BigInt((match[3] || '').padEnd(2, '0'));
  return match[1] === '-' ? -cents : cents;
}

function moneyText(cents) {
  const sign = cents < 0n ? '-' : '';
  const absolute = cents < 0n ? -cents : cents;
  return `${sign}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
}

function assertLedgerBreakdownReconciles(ledger, scenario) {
  const projection = createStatementProjection(ledger);
  const annualDue = ledger.charges.reduce((sum, charge) => sum + moneyCents(charge.remaining_due), 0n);
  const latestYearDue = ledger.charges
    .filter((charge) => charge.school_year === ledger.summary.annualBalanceSchoolYear)
    .reduce((sum, charge) => sum + moneyCents(charge.remaining_due), 0n);
  const groupedDue = projection.chargeGroups.reduce((sum, group) => sum + moneyCents(group.due), 0n);
  assert.equal(projection.summary.annualFeeBalance, moneyText(annualDue), `${scenario}: displayed fees equal canonical charge due`);
  assert.equal(projection.summary.allYearsAnnualBalance, moneyText(annualDue), `${scenario}: annual summary reconciles with charge rows`);
  assert.equal(ledger.summary.annualBalance, moneyText(latestYearDue), `${scenario}: latest-year summary reconciles with charge rows`);
  assert.equal(moneyText(groupedDue), moneyText(annualDue), `${scenario}: term groups reconcile with charge rows`);
  assert.equal(ledger.summary.totalBalance,
    moneyText(annualDue + moneyCents(ledger.summary.unattributedLegacyBalance) + moneyCents(ledger.summary.openingLiabilityDue)),
    `${scenario}: combined total includes annual, prior account, and opening balances once`);
  assert.equal(projection.summary.availableCredit, ledger.summary.availableCredit, `${scenario}: unapplied credit remains separate`);
  for (const charge of projection.charges) {
    assert.equal(moneyText(moneyCents(charge.assessed_amount)
      - moneyCents(charge.coverage_amount)
      + moneyCents(charge.other_adjustments)
      - moneyCents(charge.applied_amount)), charge.due_amount,
    `${scenario}: displayed charge components reconcile for ${charge.line_name}/${charge.installment}`);
  }
  return projection;
}

async function executeStatements(connection, statements) {
  for (const statement of statements) await connection.query(statement);
}

function responseCapture() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    set() { return this; },
    async render(view, locals) {
      this.view = view;
      this.locals = locals;
      try {
        this.html = await ejs.renderFile(path.join(repoRoot, 'views', `${view}.ejs`), { formatMoney, ...locals });
      } catch (error) {
        this.renderError = error;
        throw error;
      }
      return this;
    }
  };
}

function directGetHandler(router, routePath) {
  const layer = router.stack.find((item) => item.route?.path === routePath && item.route.methods.get);
  assert.ok(layer, `GET ${routePath} must be registered`);
  return layer.route.stack.at(-1).handle;
}

function requestFor(query = {}, params = {}) {
  return {
    method: 'GET', query, params,
    authUser: { id: 1, role: 'finance' },
    sessionID: 'finance-redesign-integration-session',
    session: {}
  };
}

test('Finance status links open real paginated MariaDB rosters and annual account tabs', {
  skip: !socketPath && 'Set FINANCE_REDESIGN_TEST_SOCKET to an isolated MariaDB socket under /tmp.'
}, async () => {
  assert.equal(path.isAbsolute(socketPath), true, 'the test socket must be absolute');
  assert.equal(path.resolve(socketPath).startsWith(temporaryRoot), true, 'the test socket must be under /tmp');

  const databaseName = safeDatabaseName();
  assert.match(databaseName, /^arktiesiis_finance_redesign_\d+_[a-f0-9]{10}$/);
  const adminPool = mysql.createPool({ socketPath, user: databaseUser, password: '', waitForConnections: true, connectionLimit: 2, queueLimit: 0 });
  let appPool;
  let reportReadPool;
  let normalReportPool;
  try {
    await adminPool.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    appPool = mysql.createPool({
      socketPath, user: databaseUser, password: '', database: databaseName,
      waitForConnections: true, connectionLimit: 6, queueLimit: 0,
      supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
      dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP'], multipleStatements: false
    });
    const setupConnection = await appPool.getConnection();
    try {
      const baseline = readSqlFile(path.join(repoRoot, 'database/mariadb/schema.sql'));
      await executeStatements(setupConnection, baseline);
      const forwardMigrations = readForwardMigrations();
      for (const migration of forwardMigrations.filter(({ version }) => !['v2.013', 'v2.014'].includes(version))) {
        await executeStatements(setupConnection, migration.statements);
        await setupConnection.execute('INSERT INTO schema_migrations (version) VALUES (?)', [migration.version]);
      }
    } finally {
      setupConnection.release();
    }

    const [migrationRows] = await appPool.execute('SELECT version FROM schema_migrations ORDER BY version');
    assert.ok(migrationRows.some(({ version }) => version === 'v2.012'),
      'the test database includes the review-draft migration before applying compatible later migrations');

    const [actorResult] = await appPool.execute(
      "INSERT INTO users (email, password_hash, role, is_active) VALUES (?, 'integration-only', 'finance', 1)",
      [`finance-${crypto.randomUUID()}@example.test`]
    );
    const actorId = Number(actorResult.insertId);
    const [termResult] = await appPool.execute(
      "INSERT INTO academic_terms (school_year, term, is_current) VALUES ('2026-2027', 'Term 1', 1)"
    );
    const termId = Number(termResult.insertId);
    const [secondTermResult] = await appPool.execute(
      "INSERT INTO academic_terms (school_year, term, is_current) VALUES ('2026-2027', 'Term 2', 0)"
    );
    const secondTermId = Number(secondTermResult.insertId);
    await appPool.execute(
      'INSERT INTO school_year_term_order (school_year, term_number, academic_term_id, configured_by) VALUES (?, 1, ?, ?)',
      ['2026-2027', termId, actorId]
    );
    await appPool.execute(
      'INSERT INTO school_year_term_order (school_year, term_number, academic_term_id, configured_by) VALUES (?, 2, ?, ?)',
      ['2026-2027', secondTermId, actorId]
    );
    const scheduleKey = crypto.randomUUID();
    const [scheduleResult] = await appPool.execute(
      "INSERT INTO finance_schedules (school_year, grade_level, voucher_code, version_no, status, idempotency_key, request_fingerprint, created_by) VALUES ('2026-2027', 'Grade 11', 'PUB', 1, 'active', ?, ?, ?)",
      [scheduleKey, 'a'.repeat(64), actorId]
    );
    const scheduleId = Number(scheduleResult.insertId);
    const scheduleLineIds = new Map();
    for (const installment of ['DP', 'Prelim', 'Midterm', 'Finals']) {
      const [lineResult] = await appPool.execute(
        "INSERT INTO finance_schedule_lines (schedule_id, term_number, fee_category, line_name, installment, amount, is_optional) VALUES (?, 1, 'tuition', 'Tuition', ?, 100.00, 0)",
        [scheduleId, installment]
      );
      scheduleLineIds.set(installment, Number(lineResult.insertId));
    }
    const [studentResult] = await appPool.execute(
      "INSERT INTO students (student_no, lrn, first_name, last_name, status) VALUES ('FIN-REDESIGN-01', '123456789012', 'Ari', 'Sample', 'active')"
    );
    const studentId = Number(studentResult.insertId);
    const [annualResult] = await appPool.execute(
      "INSERT INTO annual_enrollments (student_id, school_year, grade_level, voucher_code, intake_status, created_by, entry_term_number) VALUES (?, '2026-2027', 'Grade 11', 'PUB', 'enrolled', ?, 1)",
      [studentId, actorId]
    );
    const annualId = Number(annualResult.insertId);
    await appPool.execute(
      "INSERT INTO enrollments (student_id, academic_term_id, enrollment_status, annual_enrollment_id, annual_term_number, term_scope_status) VALUES (?, ?, 'enrolled', ?, 1, 'applicable')",
      [studentId, termId, annualId]
    );

    let lrnSequence = 123456789013;
    async function createAssessedStudent(studentNo, firstName, options = {}) {
      const [createdStudent] = await appPool.execute(
        "INSERT INTO students (student_no, lrn, first_name, last_name, status) VALUES (?, ?, ?, 'Sample', 'active')",
        [studentNo, String(lrnSequence++), firstName]
      );
      const createdStudentId = Number(createdStudent.insertId);
      const [createdAnnual] = await appPool.execute(
        "INSERT INTO annual_enrollments (student_id, school_year, grade_level, voucher_code, intake_status, created_by, entry_term_number) VALUES (?, '2026-2027', 'Grade 11', 'PUB', 'enrolled', ?, 1)",
        [createdStudentId, actorId]
      );
      const createdAnnualId = Number(createdAnnual.insertId);
      const [createdEnrollment] = await appPool.execute(
        "INSERT INTO enrollments (student_id, academic_term_id, enrollment_status, annual_enrollment_id, annual_term_number, term_scope_status) VALUES (?, ?, 'enrolled', ?, 1, 'applicable')",
        [createdStudentId, termId, createdAnnualId]
      );
      const enrollmentId = Number(createdEnrollment.insertId);
      const [createdAssessment] = await appPool.execute(
        'INSERT INTO annual_assessments (annual_enrollment_id, schedule_id, schedule_version, voucher_code_snapshot, assessed_by, selection_json, idempotency_key, request_fingerprint) VALUES (?, ?, 1, \'PUB\', ?, \'{\\"optionalLineIds\\":[]}\', ?, ?)',
        [createdAnnualId, scheduleId, actorId, crypto.randomUUID(), 'b'.repeat(64)]
      );
      const assessmentId = Number(createdAssessment.insertId);
      const installments = options.wholeTerm ? ['Term 1'] : ['DP', 'Prelim', 'Midterm', 'Finals'];
      const amount = options.bookAmount || '100.00';
      const grossPerLine = options.grossAmount || '100.00';
      const waivedAmount = options.waivedAmount || (options.waived ? '100.00' : '0.00');
      const payableTotal = options.waived ? '0.00' : String(installments.length * Number(amount)) + '.00';
      const [createdConfirmation] = await appPool.execute(
        `INSERT INTO annual_registrar_confirmations
          (annual_enrollment_id, student_id, school_year, grade_level, entry_enrollment_id, assessment_id, schedule_id, schedule_version,
           voucher_code_snapshot, payable_total, selection_json, assessment_snapshot_fingerprint, confirmed_by, idempotency_key, request_fingerprint)
          VALUES (?, ?, '2026-2027', 'Grade 11', ?, ?, ?, 1, 'PUB', ?, '{\\"optionalLineIds\\":[]}', ?, ?, ?, ?)`,
        [createdAnnualId, createdStudentId, enrollmentId, assessmentId, scheduleId, payableTotal, 'c'.repeat(64), actorId, crypto.randomUUID(), 'd'.repeat(64)]
      );
      assert.ok(createdConfirmation.insertId);
      const chargeIds = new Map();
      for (const installment of installments) {
        const scheduleLineId = options.wholeTerm ? null : scheduleLineIds.get(installment);
        const [charge] = await appPool.execute(
          `INSERT INTO assessed_charges
            (assessment_id, annual_enrollment_id, enrollment_id, schedule_line_id, fee_category, line_name, installment,
             amount, gross_amount, waived_amount)
           VALUES (?, ?, ?, ?, 'tuition', 'Tuition', ?, ?, ?, ?)`,
          [assessmentId, createdAnnualId, enrollmentId, scheduleLineId, installment, amount, grossPerLine, waivedAmount]
        );
        chargeIds.set(installment, Number(charge.insertId));
      }
      if (options.waived) {
        for (const installment of installments) {
          await appPool.execute(
            `INSERT INTO finance_charge_adjustments (charge_id, amount, reason, idempotency_key, request_fingerprint, recorded_by)
             VALUES (?, -100.00, 'Approved full coverage test exemption', ?, ?, ?)`,
            [chargeIds.get(installment), crypto.randomUUID(), 'e'.repeat(64), actorId]
          );
        }
      }
      if (options.adjusted) {
        await appPool.execute(
          `INSERT INTO finance_charge_adjustments (charge_id, amount, reason, idempotency_key, request_fingerprint, recorded_by)
           VALUES (?, -100.00, 'Approved full installment correction', ?, ?, ?)`,
          [chargeIds.get('DP'), crypto.randomUUID(), 'e'.repeat(64), actorId]
        );
      }
      return { studentId: createdStudentId, annualId: createdAnnualId, enrollmentId, assessmentId, chargeIds };
    }

    async function addAnnualPaymentAllocation(student, installment, amount, { reversed = false, released = false } = {}) {
      const [payment] = await appPool.execute(
        `INSERT INTO finance_payments (student_id, amount, payment_date, reference_no, receipt_issued, idempotency_key,
           request_fingerprint, recorded_by, is_reversed)
         VALUES (?, ?, '2026-10-01', ?, 0, ?, ?, ?, ?)`,
        [student.studentId, amount, `TEST-${student.studentId}`, crypto.randomUUID(), 'f'.repeat(64), actorId, reversed ? 1 : 0]
      );
      const paymentId = Number(payment.insertId);
      const [batch] = await appPool.execute(
        `INSERT INTO finance_allocation_batches (payment_id, student_id, idempotency_key, request_fingerprint, allocated_by)
         VALUES (?, ?, ?, ?, ?)`,
        [paymentId, student.studentId, crypto.randomUUID(), 'a'.repeat(64), actorId]
      );
      const [allocation] = await appPool.execute(
        `INSERT INTO finance_payment_allocations (payment_id, charge_id, amount, allocation_batch_id, allocated_by)
         VALUES (?, ?, ?, ?, ?)`,
        [paymentId, student.chargeIds.get(installment), amount, Number(batch.insertId), actorId]
      );
      if (released) {
        await appPool.execute(
          `INSERT INTO finance_payment_allocation_releases (allocation_id, amount, reason, idempotency_key, request_fingerprint, recorded_by)
           VALUES (?, ?, 'Test release to account credit', ?, ?, ?)`,
          [Number(allocation.insertId), amount, crypto.randomUUID(), 'b'.repeat(64), actorId]
        );
      }
      return { paymentId, allocationId: Number(allocation.insertId) };
    }

    const assessedScenarios = {
      oldWholeTerm: await createAssessedStudent('FIN-REDESIGN-OLD', 'WholeTerm', { wholeTerm: true }),
      unpaid: await createAssessedStudent('FIN-REDESIGN-UNPAID', 'Unpaid'),
      partial: await createAssessedStudent('FIN-REDESIGN-PARTIAL', 'Partial'),
      full: await createAssessedStudent('FIN-REDESIGN-FULL', 'Full'),
      settled: await createAssessedStudent('FIN-REDESIGN-SETTLED', 'Settled'),
      waived: await createAssessedStudent('FIN-REDESIGN-WAIVED', 'Waived', { waived: true }),
      reversed: await createAssessedStudent('FIN-REDESIGN-REVERSED', 'Reversed'),
      released: await createAssessedStudent('FIN-REDESIGN-RELEASED', 'Released'),
      adjusted: await createAssessedStudent('FIN-REDESIGN-ADJUSTED', 'Adjusted', { adjusted: true }),
      grossBookMismatch: await createAssessedStudent('FIN-REDESIGN-GROSS-BOOK', 'GrossBook', {
        bookAmount: '100.00', grossAmount: '120.00', waivedAmount: '20.00'
      }),
      legacyReconciled: await createAssessedStudent('FIN-REDESIGN-LEGACY', 'Legacy')
    };
    await addAnnualPaymentAllocation(assessedScenarios.partial, 'DP', '25.00');
    await addAnnualPaymentAllocation(assessedScenarios.full, 'DP', '100.00');
    // The roster status filter will show only Term 1, while its school-year balance must include Term 2.
    const [secondTermPlacement] = await appPool.execute(
      "INSERT INTO enrollments (student_id, academic_term_id, enrollment_status, annual_enrollment_id, annual_term_number, term_scope_status) VALUES (?, ?, 'enrolled', ?, 2, 'applicable')",
      [assessedScenarios.full.studentId, secondTermId, assessedScenarios.full.annualId]
    );
    await appPool.execute(
      `INSERT INTO assessed_charges
        (assessment_id, annual_enrollment_id, enrollment_id, schedule_line_id, fee_category, line_name, installment,
         amount, gross_amount, waived_amount)
       VALUES (?, ?, ?, NULL, 'tuition', 'Term 2 tuition', 'Whole term', 200.00, 200.00, 0.00)`,
      [assessedScenarios.full.assessmentId, assessedScenarios.full.annualId, Number(secondTermPlacement.insertId)]
    );
    for (const installment of ['DP', 'Prelim', 'Midterm', 'Finals']) {
      await addAnnualPaymentAllocation(assessedScenarios.settled, installment, '100.00');
    }
    const reversedPayment = await addAnnualPaymentAllocation(assessedScenarios.reversed, 'DP', '100.00', { reversed: true });
    await addAnnualPaymentAllocation(assessedScenarios.released, 'DP', '100.00', { released: true });
    const legacyScenario = assessedScenarios.legacyReconciled;
    const [legacyAccount] = await appPool.execute('INSERT INTO financial_accounts (student_id, balance) VALUES (?, 0.00)', [legacyScenario.studentId]);
    const [legacyTransaction] = await appPool.execute(
      `INSERT INTO financial_transactions (financial_account_id, transaction_type, amount, reference_no, recorded_by, is_legacy_unattributed)
       VALUES (?, 'payment', 50.00, 'LEGACY-TEST', ?, 1)`,
      [Number(legacyAccount.insertId), actorId]
    );
    const [legacyBatch] = await appPool.execute(
      'INSERT INTO finance_legacy_reconciliation_batches (transaction_id, idempotency_key, request_fingerprint, recorded_by) VALUES (?, ?, ?, ?)',
      [Number(legacyTransaction.insertId), crypto.randomUUID(), 'c'.repeat(64), actorId]
    );
    const [legacyReconciliationInsert] = await appPool.execute(
      `INSERT INTO finance_legacy_reconciliations (transaction_id, charge_id, amount, reason, batch_id, recorded_by)
       VALUES (?, ?, 50.00, 'Matched existing legacy payment', ?, ?)`,
      [Number(legacyTransaction.insertId), legacyScenario.chargeIds.get('DP'), Number(legacyBatch.insertId), actorId]
    );
    await appPool.execute(
      `INSERT INTO finance_charge_adjustments (charge_id, amount, reason, idempotency_key, request_fingerprint, recorded_by)
       VALUES (?, -25.00, 'Approved additional credit for due-view verification', ?, ?, ?)`,
      [assessedScenarios.adjusted.chargeIds.get('DP'), crypto.randomUUID(), '9'.repeat(64), actorId]
    );

    const pool = new PoolFacade(appPool);
    const getPool = async () => pool;
    const annual = createAnnualFinanceService({ getPool, sql });
    const cases = createAnnualFinanceCasesService({ getPool, sql });
    const dashboard = createFinanceDashboardService({ getPool, sql });
    reportReadPool = mysql.createPool({
      socketPath, user: databaseUser, password: '', database: databaseName,
      waitForConnections: true, connectionLimit: 1, queueLimit: 0,
      supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
      dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP'], multipleStatements: false
    });
    const strictReportSource = {
      async getConnection() {
        const connection = await reportReadPool.getConnection();
        await connection.query("SET SESSION sql_mode = CONCAT(@@sql_mode, ',ONLY_FULL_GROUP_BY')");
        return connection;
      }
    };
    const reportPool = new PoolFacade(strictReportSource);
    const financeReports = createAnnualFinanceReportsService({ getPool: async () => reportPool, sql });
    const strictAnnual = createAnnualFinanceService({ getPool: async () => reportPool, sql });
    normalReportPool = mysql.createPool({
      socketPath, user: databaseUser, password: '', database: databaseName,
      waitForConnections: true, connectionLimit: 1, queueLimit: 0,
      supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
      dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP'], multipleStatements: false
    });
    const normalFinanceReports = createAnnualFinanceReportsService({
      getPool: async () => new PoolFacade(normalReportPool), sql
    });

    const [baselineDueRows] = await appPool.execute(`SELECT charge.id AS charge_id, charge.annual_enrollment_id,
        charge.enrollment_id, CAST(due.amount_due AS CHAR(40)) AS amount_due,
        CAST(due.annual_allocated AS CHAR(40)) AS annual_allocated,
        CAST(due.legacy_allocated AS CHAR(40)) AS legacy_allocated
      FROM assessed_charges AS charge INNER JOIN v_finance_assessed_charge_due AS due ON due.charge_id = charge.id
      ORDER BY charge.id`);
    const negativeDue = baselineDueRows.find(({ charge_id }) => Number(charge_id) === assessedScenarios.adjusted.chargeIds.get('DP'));
    assert.equal(negativeDue?.amount_due, '-25.00', 'the authoritative view retains signed net-credit dues');
    assert.equal(negativeDue?.annual_allocated, '0.00');
    assert.equal(negativeDue?.legacy_allocated, '0.00');
    const summaryProbe = await reportReadPool.getConnection();
    try {
      const positionalSummarySql = STUDENT_LEDGER_SUMMARY_SQL.replaceAll('@studentId', '?');
      const summaryBindings = Array((positionalSummarySql.match(/\?/g) || []).length).fill(assessedScenarios.partial.studentId);
      try {
        const [firstPreparedSummary] = await summaryProbe.execute(positionalSummarySql, summaryBindings);
        const [secondPreparedSummary] = await summaryProbe.execute(positionalSummarySql, summaryBindings);
        const [textSummary] = await summaryProbe.query(positionalSummarySql, summaryBindings);
        assert.deepEqual(secondPreparedSummary, firstPreparedSummary, 'complete summary prepared execution is stable');
        assert.deepEqual(secondPreparedSummary, textSummary, 'complete summary prepared/text protocols match');
      } catch (error) {
        throw new Error(`MariaDB complete summary changed on repeated prepared execution (${String(error?.code || 'unknown')}).`, { cause: error });
      }
    } finally {
      summaryProbe.release();
    }
    const baselineLedger = await strictAnnual.getStudentLedger(actorId, assessedScenarios.partial.studentId);
    const dueViewMigration = readForwardMigrations().find(({ version }) => version === 'v2.013');
    assert.ok(dueViewMigration, 'the forward due-view migration is available');
    const migrationConnection = await appPool.getConnection();
    try {
      await executeStatements(migrationConnection, dueViewMigration.statements);
      await migrationConnection.execute('INSERT INTO schema_migrations (version) VALUES (?)', [dueViewMigration.version]);
    } finally {
      migrationConnection.release();
    }
    const [migratedVersions] = await appPool.execute('SELECT version FROM schema_migrations ORDER BY version');
    assert.ok(migratedVersions.some(({ version }) => version === 'v2.013'));
    const [migratedDueRows] = await appPool.execute(`SELECT charge.id AS charge_id, charge.annual_enrollment_id,
        charge.enrollment_id, CAST(due.amount_due AS CHAR(40)) AS amount_due,
        CAST(due.annual_allocated AS CHAR(40)) AS annual_allocated,
        CAST(due.legacy_allocated AS CHAR(40)) AS legacy_allocated
      FROM assessed_charges AS charge INNER JOIN v_finance_assessed_charge_due AS due ON due.charge_id = charge.id
      ORDER BY charge.id`);
    assert.deepEqual(migratedDueRows, baselineDueRows,
      'migration 013 preserves each charge, annual allocation, and legacy reconciliation balance');
    const reportRange = { fromDate: '2026-10-01', toDate: '2026-10-01' };
    const collectionsReport = await financeReports.reports(actorId, { ...reportRange, view: 'collections' });
    const [expectedCollections] = await appPool.execute(`SELECT COUNT(DISTINCT payment.student_id) AS distinct_payers,
      COUNT(*) AS payment_count, CAST(COALESCE(SUM(payment.amount), 0) AS CHAR(40)) AS amount
      FROM finance_payments AS payment WHERE payment.is_reversed = 0
        AND payment.payment_date >= ? AND payment.payment_date < DATE_ADD(?, INTERVAL 1 DAY)`, [reportRange.fromDate, reportRange.toDate]);
    assert.equal(String(collectionsReport.collectionSummary.distinct_payers), String(expectedCollections[0].distinct_payers));
    assert.equal(String(collectionsReport.collectionSummary.payment_count), String(expectedCollections[0].payment_count));
    assert.equal(collectionsReport.collectionSummary.valid_collection_amount, String(expectedCollections[0].amount));

    const allocationsReport = await financeReports.reports(actorId, { ...reportRange, view: 'allocations' });
    const [expectedAllocations] = await appPool.execute(`SELECT COUNT(DISTINCT payment.student_id) AS distinct_payers,
      CAST(COALESCE(SUM(allocation.net_amount), 0) AS CHAR(40)) AS amount
      FROM v_finance_net_payment_allocations AS allocation
      INNER JOIN finance_payments AS payment ON payment.id = allocation.payment_id AND payment.is_reversed = 0
      WHERE payment.payment_date >= ? AND payment.payment_date < DATE_ADD(?, INTERVAL 1 DAY)`, [reportRange.fromDate, reportRange.toDate]);
    assert.equal(String(allocationsReport.allocationSummary.distinct_payers), String(expectedAllocations[0].distinct_payers));
    assert.equal(allocationsReport.allocationSummary.target_allocated_amount, String(expectedAllocations[0].amount));
    const emptyOpeningContext = allocationsReport.allocationContexts.filter((row) => row.allocated_amount === null);
    assert.equal(emptyOpeningContext.length, 1, 'the ungrouped opening-liability aggregate returns one empty zero-count row');
    assert.ok(emptyOpeningContext.every((row) => row.target_type === 'opening liability' && Number(row.distinct_payers) === 0),
      'the union’s empty opening-liability aggregate represents zero context and contributes no amount');
    const assessedContexts = allocationsReport.allocationContexts.filter((row) => row.target_type === 'assessed charge');
    assert.equal(assessedContexts.length, 1);
    assert.equal(Number(assessedContexts[0].distinct_payers), 4,
      'four students with non-reversed charge allocations are counted once despite seven payment rows');
    assert.equal(moneyCents(assessedContexts[0].allocated_amount), 52500n,
      'released allocations contribute zero net amount while reversed payments stay excluded');
    const contextAllocationCents = allocationsReport.allocationContexts
      .reduce((sum, row) => sum + (row.allocated_amount === null ? 0n : moneyCents(row.allocated_amount)), 0n);
    assert.equal(contextAllocationCents, moneyCents(expectedAllocations[0].amount),
      'academic-context groups reconcile exactly to the range total without floating-point money arithmetic');

    const correctionsReport = await financeReports.reports(actorId, { ...reportRange, view: 'corrections' });
    assert.ok(Array.isArray(correctionsReport.reversals));
    const termProgressReport = await financeReports.reports(actorId, { ...reportRange, view: 'term-balances' });
    assert.ok(termProgressReport.termProgress.length > 0);
    assert.ok(termProgressReport.termProgress.every((row) => Object.hasOwn(row, 'section_id')));
    const termProgressGroup = termProgressReport.termProgress.find((row) => row.school_year === '2026-2027');
    assert.ok(termProgressGroup);
    assert.equal(Number(termProgressGroup.applicable_enrollments), 11);
    assert.equal(Number(termProgressGroup.enrolled_students), 11);
    assert.equal(Number(termProgressGroup.paid_or_waived_students), 3);
    assert.equal(Number(termProgressGroup.waived_students), 1);
    assert.equal(moneyCents(termProgressGroup.outstanding_amount), 260000n,
      'term progress retains due totals across whole-term, per-installment, reversed, released, adjusted, and reconciled charges');
    assert.equal(moneyCents(termProgressGroup.waived_amount), 40000n);
    const legacyCombinedReport = await financeReports.reports(actorId, reportRange);
    assert.equal(legacyCombinedReport.collectionSummary.valid_collection_amount, collectionsReport.collectionSummary.valid_collection_amount);
    assert.equal(legacyCombinedReport.allocationSummary.target_allocated_amount, allocationsReport.allocationSummary.target_allocated_amount);
    assert.equal(legacyCombinedReport.termProgress.length, termProgressReport.termProgress.length);
    const repeatedCombinedReport = await financeReports.reports(actorId, reportRange);
    assert.deepEqual(repeatedCombinedReport.termProgress, legacyCombinedReport.termProgress,
      'repeated mixed-view reads on the same strict pooled connection retain term totals');
    const normalCombinedReport = await normalFinanceReports.reports(actorId, reportRange);
    assert.deepEqual(normalCombinedReport.termProgress, legacyCombinedReport.termProgress,
      'normal-mode and strict-mode default-all reports retain identical term totals');
    for (const kind of ['collections', 'allocations', 'corrections']) {
      const detail = await financeReports.reportDetails(actorId, { ...reportRange, kind, page: '1' });
      assert.equal(detail.pagination.page, 1);
    }

    const [openingStudentInsert] = await appPool.execute(
      "INSERT INTO students (student_no, lrn, first_name, last_name, status) VALUES ('FIN-REDESIGN-OPENING', ?, 'Opening', 'Account', 'active')",
      [String(lrnSequence++)]
    );
    const openingStudentId = Number(openingStudentInsert.insertId);
    await appPool.execute('INSERT INTO financial_accounts (student_id, balance) VALUES (?, 30.00)', [openingStudentId]);
    const openingTransfer = await annual.transferLegacyOpeningLiability(actorId, openingStudentId, {
      expectedAmount: '30.00', sourceLabel: 'Integration fixture', reason: 'Read-only report coverage.',
      idempotencyKey: crypto.randomUUID()
    });
    const [openingPaymentInsert] = await appPool.execute(`INSERT INTO finance_payments
        (student_id, amount, payment_date, reference_no, receipt_issued, idempotency_key, request_fingerprint, recorded_by, is_reversed)
      VALUES (?, 12.00, '2026-10-01', 'OPENING-REPORT-TEST', 0, ?, ?, ?, 0)`,
    [openingStudentId, crypto.randomUUID(), '1'.repeat(64), actorId]);
    const openingPaymentId = Number(openingPaymentInsert.insertId);
    const [openingBatchInsert] = await appPool.execute(`INSERT INTO finance_allocation_batches
        (payment_id, student_id, idempotency_key, request_fingerprint, allocated_by)
      VALUES (?, ?, ?, ?, ?)`, [openingPaymentId, openingStudentId, crypto.randomUUID(), '2'.repeat(64), actorId]);
    await appPool.execute(`INSERT INTO finance_payment_allocations
        (payment_id, charge_id, legacy_opening_charge_id, amount, allocation_batch_id, allocated_by)
      VALUES (?, NULL, ?, 12.00, ?, ?)`, [openingPaymentId, openingTransfer.openingLiabilityId, Number(openingBatchInsert.insertId), actorId]);
    const [openingAllocationIdRows] = await appPool.execute(
      'SELECT id FROM finance_payment_allocations WHERE payment_id = ? AND legacy_opening_charge_id = ?',
      [openingPaymentId, openingTransfer.openingLiabilityId]
    );
    const openingAllocationId = Number(openingAllocationIdRows[0].id);
    await appPool.execute(`INSERT INTO finance_payment_allocation_releases
        (allocation_id, amount, reason, idempotency_key, request_fingerprint, recorded_by)
      VALUES (?, 2.00, 'Test partial opening allocation release', ?, ?, ?)`,
    [openingAllocationId, crypto.randomUUID(), '3'.repeat(64), actorId]);
    const [reversedOpeningPaymentInsert] = await appPool.execute(`INSERT INTO finance_payments
        (student_id, amount, payment_date, reference_no, receipt_issued, idempotency_key, request_fingerprint, recorded_by, is_reversed)
      VALUES (?, 5.00, '2026-10-01', 'OPENING-REVERSED-TEST', 0, ?, ?, ?, 1)`,
    [openingStudentId, crypto.randomUUID(), '4'.repeat(64), actorId]);
    const reversedOpeningPaymentId = Number(reversedOpeningPaymentInsert.insertId);
    const [reversedOpeningBatchInsert] = await appPool.execute(`INSERT INTO finance_allocation_batches
        (payment_id, student_id, idempotency_key, request_fingerprint, allocated_by)
      VALUES (?, ?, ?, ?, ?)`, [reversedOpeningPaymentId, openingStudentId, crypto.randomUUID(), '5'.repeat(64), actorId]);
    await appPool.execute(`INSERT INTO finance_payment_allocations
        (payment_id, charge_id, legacy_opening_charge_id, amount, allocation_batch_id, allocated_by)
      VALUES (?, NULL, ?, 5.00, ?, ?)`, [reversedOpeningPaymentId, openingTransfer.openingLiabilityId, Number(reversedOpeningBatchInsert.insertId), actorId]);
    const [openingFinalPaymentInsert] = await appPool.execute(`INSERT INTO finance_payments
        (student_id, amount, payment_date, reference_no, receipt_issued, idempotency_key, request_fingerprint, recorded_by, is_reversed)
      VALUES (?, 20.00, '2026-10-01', 'OPENING-FINAL-TEST', 0, ?, ?, ?, 0)`,
    [openingStudentId, crypto.randomUUID(), '6'.repeat(64), actorId]);
    const openingFinalPaymentId = Number(openingFinalPaymentInsert.insertId);
    const [openingFinalBatchInsert] = await appPool.execute(`INSERT INTO finance_allocation_batches
        (payment_id, student_id, idempotency_key, request_fingerprint, allocated_by)
      VALUES (?, ?, ?, ?, ?)`, [openingFinalPaymentId, openingStudentId, crypto.randomUUID(), '7'.repeat(64), actorId]);
    await appPool.execute(`INSERT INTO finance_payment_allocations
        (payment_id, charge_id, legacy_opening_charge_id, amount, allocation_batch_id, allocated_by)
      VALUES (?, NULL, ?, 20.00, ?, ?)`, [openingFinalPaymentId, openingTransfer.openingLiabilityId, Number(openingFinalBatchInsert.insertId), actorId]);
    const [openingBefore014] = await appPool.execute(`SELECT CAST(amount_due AS CHAR(40)) AS amount_due,
        CAST(allocated AS CHAR(40)) AS allocated FROM v_finance_opening_liability_due WHERE opening_charge_id = ?`,
    [openingTransfer.openingLiabilityId]);
    assert.deepEqual(openingBefore014[0], { amount_due: '0.00', allocated: '30.00' },
      'opening balances net partial releases, ignore reversed payments, and preserve a zero residual');
    const populatedOpeningReport = await financeReports.reports(actorId, { ...reportRange, view: 'allocations' });
    const openingContext = populatedOpeningReport.allocationContexts.find((row) => row.target_type === 'opening liability');
    assert.equal(Number(openingContext?.distinct_payers), 1);
    assert.equal(moneyCents(openingContext?.allocated_amount), 3000n);
    assert.equal(moneyCents(populatedOpeningReport.allocationSummary.target_allocated_amount), 55500n);
    const populatedCombinedReport = await financeReports.reports(actorId, reportRange);
    assert.equal(populatedCombinedReport.allocationSummary.target_allocated_amount, populatedOpeningReport.allocationSummary.target_allocated_amount);

    const [secondLegacyTransaction] = await appPool.execute(
      `INSERT INTO financial_transactions (financial_account_id, transaction_type, amount, reference_no, recorded_by, is_legacy_unattributed)
       VALUES (?, 'payment', 30.00, 'LEGACY-TEST-SECOND', ?, 1)`,
      [Number(legacyAccount.insertId), actorId]
    );
    const [secondLegacyBatch] = await appPool.execute(
      'INSERT INTO finance_legacy_reconciliation_batches (transaction_id, idempotency_key, request_fingerprint, recorded_by) VALUES (?, ?, ?, ?)',
      [Number(secondLegacyTransaction.insertId), crypto.randomUUID(), '8'.repeat(64), actorId]
    );
    const [secondLegacyReconciliation] = await appPool.execute(
      `INSERT INTO finance_legacy_reconciliations (transaction_id, charge_id, amount, reason, batch_id, recorded_by)
       VALUES (?, ?, 30.00, 'Second legacy reconciliation regression fixture', ?, ?)`,
      [Number(secondLegacyTransaction.insertId), legacyScenario.chargeIds.get('DP'), Number(secondLegacyBatch.insertId), actorId]
    );
    await appPool.execute(
      `INSERT INTO finance_legacy_reconciliation_releases
         (reconciliation_id, amount, reason, idempotency_key, request_fingerprint, recorded_by)
       VALUES (?, 10.00, 'Test partial reconciliation release', ?, ?, ?)`,
      [Number(secondLegacyReconciliation.insertId), crypto.randomUUID(), '9'.repeat(64), actorId]
    );
    await appPool.execute(
      `INSERT INTO finance_legacy_opening_charges
         (financial_account_id, student_id, amount, source_label, reason, idempotency_key, request_fingerprint, recorded_by)
       VALUES (?, ?, 80.00, 'Integration fixture', 'Signed legacy-balance regression fixture.', ?, ?, ?)`,
      [Number(legacyAccount.insertId), legacyScenario.studentId, crypto.randomUUID(), 'a'.repeat(64), actorId]
    );
    const legacyBalanceStudentId = legacyScenario.studentId;

    const legacyBalanceViewSql = `SELECT balance.financial_account_id, balance.student_id,
        CAST(balance.remaining_legacy_balance AS CHAR(40)) AS remaining_legacy_balance
      FROM v_finance_legacy_account_balance AS balance ORDER BY balance.financial_account_id`;
    const openingDueViewSql = `SELECT due.opening_charge_id, due.student_id,
        CAST(due.amount_due AS CHAR(40)) AS amount_due, CAST(due.allocated AS CHAR(40)) AS allocated
      FROM v_finance_opening_liability_due AS due ORDER BY due.opening_charge_id`;
    const [legacyBalancesBefore014] = await appPool.query(legacyBalanceViewSql);
    const [openingDuesBefore014] = await appPool.query(openingDueViewSql);
    let unchangedLedgerBefore014 = null;
    let ledgerBefore014ErrorCode = null;
    try {
      unchangedLedgerBefore014 = await strictAnnual.getStudentLedger(actorId, legacyScenario.studentId);
    } catch (error) {
      ledgerBefore014ErrorCode = String(error?.code || '');
      assert.ok(['ER_INVALID_GROUP_FUNC_USE', 'ER_MIX_OF_GROUP_FUNC_AND_FIELDS'].includes(ledgerBefore014ErrorCode),
        'a pre-migration grouped-view failure is limited to MariaDB aggregate errors 1111 or 1140');
    }
    const legacyBalanceMigration = readForwardMigrations().find(({ version }) => version === 'v2.014');
    assert.ok(legacyBalanceMigration, 'the forward legacy-balance migration is available');
    const migration014Connection = await appPool.getConnection();
    try {
      await executeStatements(migration014Connection, legacyBalanceMigration.statements);
      await migration014Connection.execute('INSERT INTO schema_migrations (version) VALUES (?)', [legacyBalanceMigration.version]);
    } finally {
      migration014Connection.release();
    }
    const [migratedVersions014] = await appPool.execute('SELECT version FROM schema_migrations ORDER BY version');
    assert.ok(migratedVersions014.some(({ version }) => version === 'v2.014'));
    await reportReadPool.end();
    reportReadPool = mysql.createPool({
      socketPath, user: databaseUser, password: '', database: databaseName,
      waitForConnections: true, connectionLimit: 1, queueLimit: 0,
      supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: false,
      dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP'], multipleStatements: false
    });
    const [legacyBalancesAfter014] = await appPool.query(legacyBalanceViewSql);
    const [openingDuesAfter014] = await appPool.query(openingDueViewSql);
    const [balanceViewMetadata] = await appPool.execute(`SELECT table_name, algorithm FROM information_schema.views
      WHERE table_schema = DATABASE() AND table_name IN ('v_finance_legacy_account_balance', 'v_finance_opening_liability_due')
      ORDER BY table_name`);
    assert.deepEqual(balanceViewMetadata.map(({ algorithm }) => String(algorithm)), ['TEMPTABLE', 'TEMPTABLE']);
    assert.deepEqual(legacyBalancesAfter014, legacyBalancesBefore014,
      'migration 014 preserves every signed legacy-account balance after grouping reconciliations and opening charges');
    assert.deepEqual(openingDuesAfter014, openingDuesBefore014,
      'migration 014 preserves every opening-liability due and allocation total after grouping net allocations');
    assert.equal(legacyBalancesAfter014.find(({ student_id: id }) => Number(id) === legacyBalanceStudentId)?.remaining_legacy_balance, '-10.00');
    assert.equal(legacyBalancesAfter014.find(({ student_id: id }) => Number(id) === openingStudentId)?.remaining_legacy_balance, '0.00');
    const summaryComponentQueries = [
      ['legacy balance', `SELECT CAST(COALESCE(SUM(remaining_legacy_balance), 0) AS CHAR(40)) AS value
        FROM v_finance_legacy_account_balance WHERE student_id = ?`],
      ['opening liability', `SELECT SUM(amount_due) AS value FROM v_finance_opening_liability_due WHERE student_id = ?`],
      ['annual payments', `SELECT SUM(allocation.net_amount) AS value FROM v_finance_net_payment_allocations AS allocation
        INNER JOIN finance_payments AS payment ON payment.id = allocation.payment_id
        WHERE payment.student_id = ? AND payment.is_reversed = 0 AND allocation.charge_id IS NOT NULL`],
      ['legacy reconciliations', `SELECT SUM(reconciliation.net_amount) AS value FROM v_finance_net_legacy_reconciliations AS reconciliation
        INNER JOIN financial_transactions AS legacy ON legacy.id = reconciliation.transaction_id
        INNER JOIN financial_accounts AS legacy_account ON legacy_account.id = legacy.financial_account_id
        WHERE legacy_account.student_id = ?`],
      ['payment credit', `SELECT SUM(available_credit) AS value FROM v_finance_payment_credit WHERE student_id = ? AND is_reversed = 0`]
    ];
    for (let repeat = 0; repeat < 3; repeat += 1) {
      for (const [componentName, componentSql] of summaryComponentQueries) {
        try {
          const [preparedRows] = await reportReadPool.execute(componentSql, [legacyBalanceStudentId]);
          const [textRows] = await reportReadPool.query(componentSql, [legacyBalanceStudentId]);
          assert.deepEqual(preparedRows, textRows, `prepared and text ${componentName} reads match`);
          if (componentName === 'legacy balance') assert.equal(preparedRows[0]?.value, '-10.00');
        } catch (error) {
          if (error?.code) assert.fail(`Post-migration ${componentName} summary read failed with ${String(error.code)}.`);
          throw error;
        }
      }
    }
    const positionalSummarySql = STUDENT_LEDGER_SUMMARY_SQL.replaceAll('@studentId', '?');
    const summaryBindingsFor = (studentId) => Array((positionalSummarySql.match(/\?/g) || []).length).fill(studentId);
    for (const studentIdForProtocol of [legacyBalanceStudentId, openingStudentId, legacyBalanceStudentId, openingStudentId,
      legacyBalanceStudentId, openingStudentId]) {
      const summaryBindings = summaryBindingsFor(studentIdForProtocol);
      const [preparedSummary] = await reportReadPool.execute(positionalSummarySql, summaryBindings);
      const [textSummary] = await reportReadPool.query(positionalSummarySql, summaryBindings);
      assert.deepEqual(preparedSummary, textSummary,
        'the exact grouped ledger-summary statement returns the same totals through prepared and text protocols');
    }
    const unchangedLedgerAfter014 = await strictAnnual.getStudentLedger(actorId, legacyScenario.studentId);
    if (unchangedLedgerBefore014) {
      assert.deepEqual(unchangedLedgerAfter014, unchangedLedgerBefore014,
        'migration 014 preserves the complete annual ledger for unchanged student and finance rows');
    }
    const migratedLedger = await strictAnnual.getStudentLedger(actorId, assessedScenarios.partial.studentId);
    assert.deepEqual(migratedLedger, baselineLedger,
      'migrations 013-014 preserve the complete annual ledger under strict grouping');
    assert.equal(migratedLedger.charges.length, 4);
    assert.equal(migratedLedger.charges[0].allocated, '25.00');
    assert.equal(migratedLedger.charges[0].remaining_due, '75.00');

    for (const [scenario, label] of [
      [assessedScenarios.partial, 'partially allocated payment'],
      [assessedScenarios.waived, 'approved full coverage'],
      [assessedScenarios.reversed, 'reversed payment'],
      [assessedScenarios.released, 'released allocation'],
      [assessedScenarios.adjusted, 'negative adjustment'],
      [assessedScenarios.grossBookMismatch, 'gross amount, book amount, and waiver reconciliation'],
      [assessedScenarios.settled, 'fully paid charges plus unused credit']
    ]) {
      const ledger = await strictAnnual.getStudentLedger(actorId, scenario.studentId);
      assertLedgerBreakdownReconciles(ledger, label);
      if (scenario === assessedScenarios.grossBookMismatch) {
        assert.equal(ledger.summary.allYearsAnnualBalance, '400.00', 'canonical fee due uses four net book amounts of 100.00');
        assert.equal(ledger.summary.totalBalance, '400.00', 'total balance reconciles fees due with zero prior balances');
      }
    }
    const [creditPayment] = await appPool.execute(`INSERT INTO finance_payments
        (student_id, amount, payment_date, reference_no, receipt_issued, idempotency_key, request_fingerprint, recorded_by, is_reversed)
      VALUES (?, 25.00, '2026-10-02', 'TEST-UNAPPLIED-CREDIT', 0, ?, ?, ?, 0)`,
    [assessedScenarios.settled.studentId, crypto.randomUUID(), '8'.repeat(64), actorId]);
    assert.ok(creditPayment.insertId);
    const creditLedger = await strictAnnual.getStudentLedger(actorId, assessedScenarios.settled.studentId);
    assert.equal(creditLedger.summary.availableCredit, '25.00', 'unapplied payments remain separate from assessed fee balances');
    assert.equal(creditLedger.summary.totalBalance, '0.00', 'unapplied credit does not reduce the combined balance a second time');
    assertLedgerBreakdownReconciles(creditLedger, 'unapplied payment credit');

    const alternatingStudentIds = [legacyBalanceStudentId, assessedScenarios.partial.studentId, openingStudentId,
      assessedScenarios.partial.studentId, legacyBalanceStudentId, assessedScenarios.partial.studentId,
      openingStudentId, assessedScenarios.partial.studentId];
    for (const studentIdForLedger of alternatingStudentIds) {
      const ledger = await strictAnnual.getStudentLedger(actorId, studentIdForLedger);
      if (studentIdForLedger === legacyBalanceStudentId) {
        assert.equal(ledger.summary.unattributedLegacyBalance, '-10.00');
        assert.equal(ledger.summary.openingLiabilityDue, '80.00');
      } else if (studentIdForLedger === assessedScenarios.partial.studentId) {
        assert.deepEqual(ledger, baselineLedger,
          'alternating prepared full-ledger reads preserve the populated annual ledger exactly');
      } else {
        assert.equal(ledger.summary.unattributedLegacyBalance, '0.00');
        assert.equal(ledger.summary.openingLiabilityDue, '0.00');
      }
    }

    const reversedConfirmation = await annual.getAnnualPaymentConfirmation(actorId, assessedScenarios.reversed.studentId, reversedPayment.paymentId);
    assert.equal(String(reversedConfirmation.allocations[0]?.original_amount), '100.00');
    assert.equal(String(reversedConfirmation.allocations[0]?.current_net_amount), '0.00', 'reversed payments retain original allocations and show zero currently applied');
    const legacyConfirmation = await annual.getLegacyPaymentConfirmation(actorId, legacyScenario.studentId, Number(legacyTransaction.insertId));
    assert.equal(Object.hasOwn(legacyConfirmation.payment, 'description'), false, 'legacy confirmation projection excludes private staff descriptions');
    const router = createFinanceRouter({
      getPool, sql, annualFinanceService: annual, financeCasesService: cases,
      financeDashboardService: dashboard, sessionSecret: 'finance-redesign-integration-secret-32-bytes'
    });

    const expectedStatuses = {
      'FIN-REDESIGN-OLD': { whole: 'unpaid', dp: 'needs_review' },
      'FIN-REDESIGN-UNPAID': { whole: 'unpaid', dp: 'unpaid' },
      'FIN-REDESIGN-PARTIAL': { whole: 'partially_paid', dp: 'partially_paid' },
      'FIN-REDESIGN-FULL': { whole: 'partially_paid', dp: 'fully_paid' },
      'FIN-REDESIGN-SETTLED': { whole: 'fully_paid', dp: 'fully_paid', prelim: 'fully_paid', midterm: 'fully_paid', finals: 'fully_paid' },
      'FIN-REDESIGN-WAIVED': { whole: 'no_payment_required', dp: 'no_payment_required', prelim: 'no_payment_required', midterm: 'no_payment_required', finals: 'no_payment_required' },
      'FIN-REDESIGN-REVERSED': { whole: 'unpaid', dp: 'unpaid' },
      'FIN-REDESIGN-RELEASED': { whole: 'unpaid', dp: 'unpaid' },
      'FIN-REDESIGN-ADJUSTED': { whole: 'unpaid', dp: 'no_payment_required' },
      'FIN-REDESIGN-LEGACY': { whole: 'partially_paid', dp: 'partially_paid' },
      'FIN-REDESIGN-01': { whole: 'needs_review', dp: 'needs_review' }
    };
    for (const installment of ['whole', 'dp', 'prelim', 'midterm', 'finals']) {
      const filters = { schoolYear: '2026-2027', termId: String(termId), installment };
      const overview = await dashboard.getOverview(actorId, filters);
      const roster = await annual.listRosterPage(actorId, filters);
      assert.equal(roster.pagination.totalRecords, overview.totalEligible,
        `${installment} dashboard and unfiltered roster use the same eligible student set`);
      for (const item of overview.statusCounts) {
        const filtered = await annual.listRosterPage(actorId, { ...filters, financeStatus: item.status });
        assert.equal(filtered.pagination.totalRecords, item.count,
          `${installment} ${item.status} dashboard count matches paginated drilldown`);
      }
      for (const [studentNo, modes] of Object.entries(expectedStatuses)) {
        const row = roster.rows.find((candidate) => candidate.student_no === studentNo);
        assert.ok(row, `${studentNo} appears in ${installment} tracking`);
        const expected = modes[installment] || (studentNo === 'FIN-REDESIGN-01' || studentNo === 'FIN-REDESIGN-OLD' ? 'needs_review' : 'unpaid');
        assert.equal(row.placements[0]?.finance_status, expected, `${studentNo} ${installment} classification`);
      }
    }

    const expectedRosterBalances = [
      ['FIN-REDESIGN-PARTIAL', '375.00', 'partially_paid'],
      ['FIN-REDESIGN-FULL', '500.00', 'partially_paid', '300.00'],
      ['FIN-REDESIGN-SETTLED', '0.00', 'fully_paid'],
      ['FIN-REDESIGN-WAIVED', '0.00', 'no_payment_required'],
      ['FIN-REDESIGN-REVERSED', '400.00', 'unpaid'],
      ['FIN-REDESIGN-RELEASED', '400.00', 'unpaid'],
      ['FIN-REDESIGN-ADJUSTED', '275.00', 'unpaid'],
      ['FIN-REDESIGN-LEGACY', '330.00', 'partially_paid'],
      ['FIN-REDESIGN-01', '0.00', 'needs_review']
    ];
    for (const [studentNo, expectedBalance, expectedStatus, expectedTermDue = expectedBalance] of expectedRosterBalances) {
      const roster = await annual.listRosterPage(actorId, { schoolYear: '2026-2027', search: studentNo });
      const row = roster.rows.find((candidate) => candidate.student_no === studentNo);
      assert.ok(row, `${studentNo} appears in the default roster page`);
      assert.equal(row.annual_balance, expectedBalance, `${studentNo} assessed charges retain authoritative due semantics`);
      assert.equal(row.placements[0]?.current_term_due, expectedTermDue, `${studentNo} term due remains scoped to its displayed placement`);
      assert.equal(row.placements[0]?.finance_status, expectedStatus, `${studentNo} classification remains shared with the dashboard`);
    }
    const legacyRoster = await annual.listRosterPage(actorId, { schoolYear: '2026-2027', search: 'FIN-REDESIGN-LEGACY' });
    assert.equal(legacyRoster.rows[0]?.unattributed_legacy_balance, '-10.00', 'legacy account view retains signed account balance after opening-liability subtraction');
    const statusFilteredRoster = await annual.listRosterPage(actorId, {
      schoolYear: '2026-2027', termId: String(termId), search: 'FIN-REDESIGN-FULL', financeStatus: 'partially_paid'
    });
    const statusFilteredRow = statusFilteredRoster.rows[0];
    assert.ok(statusFilteredRow, 'the status-filtered roster keeps the matching assessed annual');
    const filteredLedger = await annual.getStudentLedger(actorId, Number(statusFilteredRow.student_id), 'finance');
    assert.equal(statusFilteredRow.annual_balance, filteredLedger.summary.annualBalance,
      'status-filtered roster shows the authoritative full school-year balance across all terms');
    assert.equal(statusFilteredRow.annual_balance, '500.00',
      'the school-year balance includes the $200.00 Term 2 charge even though only Term 1 matched the filters');
    assert.equal(statusFilteredRow.placements.length, 1, 'the selected term filter still limits displayed placement rows');
    assert.equal(statusFilteredRow.placements[0]?.term, 'Term 1');
    assert.equal(statusFilteredRow.placements[0]?.current_term_due, '300.00',
      'the displayed term due stays limited to the matching placement');
    assert.equal(statusFilteredRow.unattributed_legacy_balance, filteredLedger.summary.unattributedLegacyBalance,
      'status-filtered roster retains the linked earlier-account balance');
    assert.equal(statusFilteredRow.opening_liability_due, filteredLedger.summary.openingLiabilityDue,
      'status-filtered roster retains the confirmed previous balance');
    assert.notEqual(statusFilteredRow.placements[0]?.current_term_due, null,
      'status-filtered roster retains authoritative due for its matching placement');

    const defaultOverview = await dashboard.getOverview(actorId, {});
    assert.equal(defaultOverview.selectedTermId, String(termId));
    const overviewResponse = responseCapture();
    await directGetHandler(router, '/overview')(requestFor(), overviewResponse);
    assert.equal(overviewResponse.statusCode, 200, overviewResponse.renderError?.stack || overviewResponse.html);
    assert.equal(overviewResponse.view, 'finance/overview');
    assert.match(overviewResponse.html, /Ari|Payment status unavailable/);
    const reviewLink = [...overviewResponse.html.matchAll(/href="(\/finance\?[^\"]*financeStatus=needs_review[^\"]*)"/g)]
      .map((match) => match[1].replaceAll('&amp;', '&'))[0];
    assert.ok(reviewLink, 'the needs-review card links to a roster with current term filters');
    const statusQuery = Object.fromEntries(new URLSearchParams(reviewLink.split('?')[1]));
    assert.equal(statusQuery.schoolYear, '2026-2027');
    assert.equal(statusQuery.termId, String(termId));
    assert.equal(statusQuery.financeStatus, 'needs_review');

    let accountUrlForWhole = '';
    for (const installment of ['whole', 'dp', 'prelim', 'midterm', 'finals']) {
      const rosterResponse = responseCapture();
      const query = { ...statusQuery, installment };
      await directGetHandler(router, '/')(requestFor(query), rosterResponse);
      assert.equal(rosterResponse.statusCode, 200, `${installment} roster status link renders`);
      assert.equal(rosterResponse.view, 'finance/masterlist');
      assert.match(rosterResponse.html, /Ari Sample/);
      assert.match(rosterResponse.html, /Needs registrar confirmation/);
      const accountUrl = [...rosterResponse.html.matchAll(/href="(\/finance\/students\/\d+\/annual\?[^\"]*)"/g)]
        .map((match) => match[1].replaceAll('&amp;', '&'))[0];
      assert.ok(accountUrl, `${installment} roster renders a contextual annual-account link`);
      if (installment === 'whole') accountUrlForWhole = accountUrl;
    }
    const accountResponse = responseCapture();
    const [accountPath, accountQuery] = accountUrlForWhole.split('?');
    const accountId = /\/students\/(\d+)\/annual$/.exec(accountPath)?.[1];
    assert.equal(accountId, String(studentId));
    await directGetHandler(router, '/students/:id/annual')(
      requestFor(Object.fromEntries(new URLSearchParams(accountQuery)), { id: accountId }), accountResponse
    );
    assert.equal(accountResponse.statusCode, 200, `annual account destination renders (${accountResponse.view || 'no view'}): ${String(accountResponse.html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 260)}`);
    assert.equal(accountResponse.view, 'finance/annual-student');
    assert.match(accountResponse.html, /Student account/);
    assert.match(accountResponse.html, /backInstallment=whole/);
    for (const view of ['overview', 'payments', 'charges', 'clearance', 'history']) {
      const tabResponse = responseCapture();
      await directGetHandler(router, '/students/:id/annual')(
        requestFor({ view }, { id: String(legacyScenario.studentId) }), tabResponse
      );
      assert.equal(tabResponse.statusCode, 200, `${view} tab reload renders from the grouped Finance views`);
      assert.equal(tabResponse.view, 'finance/annual-student');
      assert.equal(tabResponse.locals.accountView, view);
    }

    const reviewActions = createFinanceReviewActionService({ getPool, sql });
    const sessionBinding = crypto.createHash('sha256').update('finance-redesign-draft-test-session').digest('hex');
    const paymentStudentId = assessedScenarios.unpaid.studentId;
    async function startPaymentDraft(studentId, amount = '25.00') {
      const draft = await reviewActions.startDraft(actorId, sessionBinding,
        `/students/${studentId}/annual/payments`, { _csrf: 'transport-only', amount, paymentDate: '2026-10-04' });
      return reviewActions.freshReview(actorId, sessionBinding, draft.id);
    }
    async function startChargeAdjustmentDraft(studentId, chargeId, amount, reason = 'Integration fee adjustment review.') {
      const draft = await reviewActions.startDraft(actorId, sessionBinding,
        `/students/${studentId}/annual/charges/${chargeId}/adjustments`, { _csrf: 'transport-only', amount, reason });
      return reviewActions.freshReview(actorId, sessionBinding, draft.id);
    }
    async function startAdjustmentReversalDraft(studentId, adjustmentId, reason = 'Integration adjustment reversal review.') {
      const draft = await reviewActions.startDraft(actorId, sessionBinding,
        `/students/${studentId}/annual/adjustments/${adjustmentId}/reverse`, { _csrf: 'transport-only', reason });
      return reviewActions.freshReview(actorId, sessionBinding, draft.id);
    }
    async function commitReviewedDraft(draft) {
      return reviewActions.commit(actorId, sessionBinding, draft.id, draft.revision, draft.dependencyFingerprint);
    }
    async function feeAdjustmentRows(chargeId) {
      const [rows] = await appPool.execute(`SELECT id, CAST(amount AS CHAR(40)) AS amount, reverses_adjustment_id
        FROM finance_charge_adjustments WHERE charge_id = ? ORDER BY id`, [chargeId]);
      return rows;
    }
    async function writerCounts(studentId) {
      const [payments] = await appPool.execute('SELECT COUNT(*) AS count FROM finance_payments WHERE student_id = ?', [studentId]);
      const [allocations] = await appPool.execute(`SELECT COUNT(*) AS count FROM finance_payment_allocations AS allocation
        INNER JOIN finance_payments AS payment ON payment.id = allocation.payment_id WHERE payment.student_id = ?`, [studentId]);
      const [audits] = await appPool.execute("SELECT COUNT(*) AS count FROM audit_logs WHERE user_id = ? AND action = 'payment_recorded'", [actorId]);
      return { payments: Number(payments[0].count), allocations: Number(allocations[0].count), audits: Number(audits[0].count) };
    }
    async function withDraftCommitFailure(draftId, callback) {
      await appPool.query(`CREATE TRIGGER finance_review_rollback_test BEFORE UPDATE ON finance_review_drafts
        FOR EACH ROW BEGIN IF NEW.id = '${draftId}' AND NEW.status = 'committed' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'isolated rollback verification';
        END IF; END`);
      try { await callback(); }
      finally { await appPool.query('DROP TRIGGER finance_review_rollback_test'); }
    }

    const rollbackPaymentDraft = await startPaymentDraft(paymentStudentId, '25.00');
    const [expiryWindow] = await appPool.execute('SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(3), review_expires_at) AS seconds_remaining FROM finance_review_drafts WHERE id = ?', [rollbackPaymentDraft.id]);
    assert.ok(Number(expiryWindow[0].seconds_remaining) >= 1190 && Number(expiryWindow[0].seconds_remaining) <= 1200,
      'review expiry uses a database-clock twenty-minute window');
    const paymentStateBeforeRollback = await writerCounts(paymentStudentId);
    await withDraftCommitFailure(rollbackPaymentDraft.id, async () => {
      await assert.rejects(reviewActions.commit(actorId, sessionBinding, rollbackPaymentDraft.id,
        rollbackPaymentDraft.revision, rollbackPaymentDraft.dependencyFingerprint));
    });
    assert.deepEqual(await writerCounts(paymentStudentId), paymentStateBeforeRollback,
      'payment, allocations, and audit roll back with the review completion update');
    assert.equal((await reviewActions.getDraft(actorId, rollbackPaymentDraft.id)).status, 'pending');
    const savedPayment = await reviewActions.commit(actorId, sessionBinding, rollbackPaymentDraft.id,
      rollbackPaymentDraft.revision, rollbackPaymentDraft.dependencyFingerprint);
    assert.equal(savedPayment.committed, true);
    const committedPaymentState = await writerCounts(paymentStudentId);
    const replayedPayment = await Promise.all([
      reviewActions.commit(actorId, sessionBinding, rollbackPaymentDraft.id, rollbackPaymentDraft.revision, rollbackPaymentDraft.dependencyFingerprint),
      reviewActions.commit(actorId, sessionBinding, rollbackPaymentDraft.id, rollbackPaymentDraft.revision, rollbackPaymentDraft.dependencyFingerprint)
    ]);
    assert.deepEqual(replayedPayment.map((result) => result.result.paymentId), [savedPayment.result.paymentId, savedPayment.result.paymentId]);
    assert.deepEqual(await writerCounts(paymentStudentId), committedPaymentState,
      'concurrent completed-draft submissions replay one payment and allocation set');

    const simultaneousDraft = await startPaymentDraft(paymentStudentId, '5.00');
    const simultaneousBefore = await writerCounts(paymentStudentId);
    const simultaneousResults = await Promise.all([
      reviewActions.commit(actorId, sessionBinding, simultaneousDraft.id, simultaneousDraft.revision, simultaneousDraft.dependencyFingerprint),
      reviewActions.commit(actorId, sessionBinding, simultaneousDraft.id, simultaneousDraft.revision, simultaneousDraft.dependencyFingerprint)
    ]);
    assert.ok(simultaneousResults.every((result) => result.committed));
    assert.equal(simultaneousResults[0].result.paymentId, simultaneousResults[1].result.paymentId,
      'simultaneous first submissions return the same payment result');
    const simultaneousAfter = await writerCounts(paymentStudentId);
    assert.equal(simultaneousAfter.payments, simultaneousBefore.payments + 1,
      'simultaneous first submissions create exactly one payment');
    assert.equal(simultaneousAfter.allocations - simultaneousBefore.allocations, 1,
      'simultaneous first submissions create exactly one allocation');

    const stalePaymentDraft = await startPaymentDraft(assessedScenarios.partial.studentId, '10.00');
    await addAnnualPaymentAllocation(assessedScenarios.partial, 'DP', '50.00');
    const stalePayment = await reviewActions.commit(actorId, sessionBinding, stalePaymentDraft.id,
      stalePaymentDraft.revision, stalePaymentDraft.dependencyFingerprint);
    assert.equal(stalePayment.stale, true, 'a changed balance invalidates the reviewed allocation target');
    const retainedStaleDraft = await reviewActions.getDraft(actorId, stalePaymentDraft.id);
    assert.equal(retainedStaleDraft.status, 'pending');
    const editedStaleDraft = await reviewActions.updateDraft(actorId, sessionBinding, stalePaymentDraft.id,
      { amount: '15.00', paymentDate: '2026-10-04' });
    assert.equal(editedStaleDraft.input.amount, '15.00', 'stale allocation drafts remain editable with current balances');
    await reviewActions.discard(actorId, stalePaymentDraft.id);

    const exactCapStudent = await createAssessedStudent('FIN-ADJUSTMENT-CAP', 'AdjustmentCap');
    const exactCapCharge = exactCapStudent.chargeIds.get('DP');
    const exactZeroDraft = await startChargeAdjustmentDraft(exactCapStudent.studentId, exactCapCharge, '-100.00');
    assert.equal(exactZeroDraft.preview.feeAdjustment.feeBasisBefore, '100.00');
    assert.equal(exactZeroDraft.preview.feeAdjustment.feeBasisAfter, '0.00', 'a fee basis reduced exactly to zero is valid');
    const exactZeroCommit = await commitReviewedDraft(exactZeroDraft);
    assert.equal(exactZeroCommit.committed, true);
    const exactZeroReplays = await Promise.all([
      commitReviewedDraft(exactZeroDraft),
      commitReviewedDraft(exactZeroDraft)
    ]);
    assert.ok(exactZeroReplays.every((result) => result.committed && result.replayed),
      'completed adjustment retries return their saved outcome before reapplying current-state caps');
    assert.equal((await feeAdjustmentRows(exactCapCharge)).length, 1, 'idempotent replay does not duplicate a zero-basis adjustment');
    await assert.rejects(startChargeAdjustmentDraft(exactCapStudent.studentId, exactCapCharge, '-0.01'), /below zero/i,
      'a new adjustment cannot make the aggregate fee basis negative');

    const staleAdjustmentStudent = await createAssessedStudent('FIN-ADJUSTMENT-STALE', 'AdjustmentStale');
    const staleAdjustmentCharge = staleAdjustmentStudent.chargeIds.get('DP');
    const staleAdjustmentDraft = await startChargeAdjustmentDraft(staleAdjustmentStudent.studentId, staleAdjustmentCharge, '-10.00');
    await addAnnualPaymentAllocation(staleAdjustmentStudent, 'DP', '20.00');
    const staleAdjustmentCommit = await commitReviewedDraft(staleAdjustmentDraft);
    assert.equal(staleAdjustmentCommit.stale, true, 'a changed applied balance invalidates a reviewed fee correction');
    assert.equal((await feeAdjustmentRows(staleAdjustmentCharge)).length, 0, 'a stale fee correction writes no adjustment');
    await reviewActions.discard(actorId, staleAdjustmentDraft.id);

    const concurrentAdjustmentStudent = await createAssessedStudent('FIN-ADJUSTMENT-CONCURRENT', 'AdjustmentConcurrent');
    const concurrentAdjustmentCharge = concurrentAdjustmentStudent.chargeIds.get('DP');
    const concurrentAdjustmentDraft = await startChargeAdjustmentDraft(concurrentAdjustmentStudent.studentId, concurrentAdjustmentCharge, '-10.00');
    const concurrentAdjustmentResults = await Promise.all([
      commitReviewedDraft(concurrentAdjustmentDraft),
      commitReviewedDraft(concurrentAdjustmentDraft)
    ]);
    assert.ok(concurrentAdjustmentResults.every((result) => result.committed),
      'simultaneous reviewed adjustment commits both resolve to a committed result');
    assert.equal(new Set(concurrentAdjustmentResults.map((result) => result.result.adjustmentId)).size, 1,
      'simultaneous submissions return one saved adjustment');
    assert.equal((await feeAdjustmentRows(concurrentAdjustmentCharge)).length, 1,
      'concurrent adjustment commits create exactly one adjustment');

    const changedBasisStudent = await createAssessedStudent('FIN-ADJUSTMENT-RECHECK', 'AdjustmentRecheck');
    const changedBasisCharge = changedBasisStudent.chargeIds.get('DP');
    const changedBasisDraft = await startChargeAdjustmentDraft(changedBasisStudent.studentId, changedBasisCharge, '-50.00');
    await appPool.execute(`INSERT INTO finance_charge_adjustments
        (charge_id, amount, reason, idempotency_key, request_fingerprint, recorded_by)
      VALUES (?, -60.00, 'Concurrent earlier correction', ?, ?, ?)`,
    [changedBasisCharge, crypto.randomUUID(), 'e'.repeat(64), actorId]);
    await assert.rejects(commitReviewedDraft(changedBasisDraft), /below zero/i,
      'commit rechecks the authoritative fee basis and rejects a correction made invalid after preview');
    assert.equal((await feeAdjustmentRows(changedBasisCharge)).length, 1,
      'the invalid reviewed correction rolls back without adding its adjustment');
    assert.equal((await reviewActions.getDraft(actorId, changedBasisDraft.id)).status, 'pending',
      'the rejected cap correction remains recoverable for staff');
    await reviewActions.discard(actorId, changedBasisDraft.id);

    const grandfatheredStudent = await createAssessedStudent('FIN-ADJUSTMENT-RECOVERY', 'AdjustmentRecovery');
    const grandfatheredCharge = grandfatheredStudent.chargeIds.get('DP');
    for (const [amount, reason] of [['-125.00', 'Historical reduction A'], ['-50.00', 'Historical reduction B']]) {
      await appPool.execute(`INSERT INTO finance_charge_adjustments
          (charge_id, amount, reason, idempotency_key, request_fingerprint, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?)`,
      [grandfatheredCharge, amount, reason, crypto.randomUUID(), 'f'.repeat(64), actorId]);
    }
    const [grandfatheredRows] = await appPool.execute(
      'SELECT id FROM finance_charge_adjustments WHERE charge_id = ? ORDER BY id', [grandfatheredCharge]
    );
    const firstRecoveryDraft = await startAdjustmentReversalDraft(grandfatheredStudent.studentId, Number(grandfatheredRows[1].id));
    assert.equal(firstRecoveryDraft.preview.feeAdjustment.feeBasisBefore, '-75.00');
    assert.equal(firstRecoveryDraft.preview.feeAdjustment.feeBasisAfter, '-25.00',
      'a negative historical adjustment can be reversed to improve a still-negative fee basis');
    assert.match(firstRecoveryDraft.preview.feeAdjustment.warning, /excessive reduction/i,
      'the review keeps a warning while multiple historical reductions remain');
    const firstRecoveryCommit = await commitReviewedDraft(firstRecoveryDraft);
    assert.equal(firstRecoveryCommit.committed, true);
    const secondRecoveryDraft = await startAdjustmentReversalDraft(grandfatheredStudent.studentId, Number(grandfatheredRows[0].id));
    assert.equal(secondRecoveryDraft.preview.feeAdjustment.feeBasisAfter, '100.00',
      'a second reviewed reversal may finish gradual recovery of a grandfathered negative basis');
    assert.equal(secondRecoveryDraft.preview.feeAdjustment.warning, 'This reviewed correction clears the excessive fee reduction.');
    const secondRecoveryCommit = await commitReviewedDraft(secondRecoveryDraft);
    assert.equal(secondRecoveryCommit.committed, true);
    const recoveredRows = await feeAdjustmentRows(grandfatheredCharge);
    assert.deepEqual(recoveredRows.slice(-2).map((row) => row.amount), ['50.00', '125.00'],
      'reviewed reversal of signed negative originals records positive correcting adjustments');
    await assert.rejects(startAdjustmentReversalDraft(grandfatheredStudent.studentId, Number(grandfatheredRows[0].id)), /already been reversed/i,
      'a previously reversed adjustment cannot receive a second reversal');

    const releaseStudent = await createAssessedStudent('FIN-ADJUSTMENT-RELEASE', 'AdjustmentRelease');
    const releaseCharge = releaseStudent.chargeIds.get('DP');
    const releasePayment = await addAnnualPaymentAllocation(releaseStudent, 'DP', '20.00');
    const [releaseAccount] = await appPool.execute(
      'INSERT INTO financial_accounts (student_id, balance) VALUES (?, 0.00)', [releaseStudent.studentId]
    );
    const [releaseTransaction] = await appPool.execute(`INSERT INTO financial_transactions
        (financial_account_id, transaction_type, amount, reference_no, recorded_by, is_legacy_unattributed)
      VALUES (?, 'payment', 80.00, 'ADJUSTMENT-RELEASE-TEST', ?, 1)`, [Number(releaseAccount.insertId), actorId]);
    const [releaseBatch] = await appPool.execute(`INSERT INTO finance_legacy_reconciliation_batches
        (transaction_id, idempotency_key, request_fingerprint, recorded_by) VALUES (?, ?, ?, ?)`,
    [Number(releaseTransaction.insertId), crypto.randomUUID(), 'a'.repeat(64), actorId]);
    await appPool.execute(`INSERT INTO finance_legacy_reconciliations
        (transaction_id, charge_id, amount, reason, batch_id, recorded_by)
      VALUES (?, ?, 80.00, 'Matched legacy payment for reviewed fee release.', ?, ?)`,
    [Number(releaseTransaction.insertId), releaseCharge, Number(releaseBatch.insertId), actorId]);
    const [legacyBalanceBeforeRelease] = await appPool.execute(`SELECT CAST(remaining_legacy_balance AS CHAR(40)) AS remaining_balance
      FROM v_finance_legacy_account_balance WHERE financial_account_id = ?`, [Number(releaseAccount.insertId)]);
    assert.equal(legacyBalanceBeforeRelease[0].remaining_balance, '80.00');
    const releaseDraft = await startChargeAdjustmentDraft(releaseStudent.studentId, releaseCharge, '-50.00', 'Reviewed fee reduction with excess payment release.');
    assert.deepEqual({
      before: releaseDraft.preview.feeAdjustment.feeBasisBefore,
      after: releaseDraft.preview.feeAdjustment.feeBasisAfter,
      planned: releaseDraft.preview.feeAdjustment.plannedRelease,
      annual: releaseDraft.preview.feeAdjustment.annualRelease,
      legacy: releaseDraft.preview.feeAdjustment.legacyRelease
    }, { before: '100.00', after: '50.00', planned: '50.00', annual: '20.00', legacy: '30.00' },
    'review preview plans annual releases first and then eligible legacy releases using the same fee basis');
    const releaseCommit = await commitReviewedDraft(releaseDraft);
    assert.equal(releaseCommit.committed, true);
    const [releaseTotals] = await appPool.execute(`SELECT
        CAST(COALESCE((SELECT SUM(release_row.amount) FROM finance_payment_allocation_releases AS release_row
          INNER JOIN finance_payment_allocations AS allocation ON allocation.id = release_row.allocation_id
          WHERE allocation.charge_id = ?), 0) AS CHAR(40)) AS annual_release,
        CAST(COALESCE((SELECT SUM(release_row.amount) FROM finance_legacy_reconciliation_releases AS release_row
          INNER JOIN finance_legacy_reconciliations AS reconciliation ON reconciliation.id = release_row.reconciliation_id
          WHERE reconciliation.charge_id = ?), 0) AS CHAR(40)) AS legacy_release`, [releaseCharge, releaseCharge]);
    assert.deepEqual(releaseTotals[0], { annual_release: '20.00', legacy_release: '30.00' },
      'commit appends the planned annual and eligible legacy credit releases');
    const [annualCredit] = await appPool.execute(`SELECT CAST(available_credit AS CHAR(40)) AS available_credit
      FROM v_finance_payment_credit WHERE payment_id = ?`, [releasePayment.paymentId]);
    assert.equal(annualCredit[0].available_credit, '20.00', 'the annual source payment receives its released amount as available credit');
    const [legacyBalanceAfterRelease] = await appPool.execute(`SELECT CAST(remaining_legacy_balance AS CHAR(40)) AS remaining_balance
      FROM v_finance_legacy_account_balance WHERE financial_account_id = ?`, [Number(releaseAccount.insertId)]);
    assert.equal(moneyCents(legacyBalanceBeforeRelease[0].remaining_balance)
      - moneyCents(legacyBalanceAfterRelease[0].remaining_balance), 3000n,
    'the released legacy source balance changes by the planned ₱30.00 amount');
    const [releasedDue] = await appPool.execute(`SELECT CAST(annual_allocated AS CHAR(40)) AS annual_allocated,
        CAST(legacy_allocated AS CHAR(40)) AS legacy_allocated, CAST(amount_due AS CHAR(40)) AS amount_due
      FROM v_finance_assessed_charge_due WHERE charge_id = ?`, [releaseCharge]);
    assert.deepEqual(releasedDue[0], { annual_allocated: '0.00', legacy_allocated: '50.00', amount_due: '0.00' },
      'the release leaves a fully paid fee with its remaining eligible legacy application intact');

    const transferredStudent = await createAssessedStudent('FIN-ADJUSTMENT-TRANSFER-GUARD', 'AdjustmentTransferGuard');
    const transferredCharge = transferredStudent.chargeIds.get('DP');
    await addAnnualPaymentAllocation(transferredStudent, 'DP', '20.00');
    const [transferredAccount] = await appPool.execute(
      'INSERT INTO financial_accounts (student_id, balance) VALUES (?, 80.00)', [transferredStudent.studentId]
    );
    await annual.transferLegacyOpeningLiability(actorId, transferredStudent.studentId, {
      expectedAmount: '80.00', sourceLabel: 'Integration transfer guard', reason: 'Create a transferred source-account guard.',
      idempotencyKey: crypto.randomUUID()
    });
    const [transferredPayment] = await appPool.execute(`INSERT INTO financial_transactions
        (financial_account_id, transaction_type, amount, reference_no, recorded_by, is_legacy_unattributed)
      VALUES (?, 'payment', 80.00, 'ADJUSTMENT-TRANSFER-GUARD', ?, 1)`, [Number(transferredAccount.insertId), actorId]);
    const [transferredBatch] = await appPool.execute(`INSERT INTO finance_legacy_reconciliation_batches
        (transaction_id, idempotency_key, request_fingerprint, recorded_by) VALUES (?, ?, ?, ?)`,
    [Number(transferredPayment.insertId), crypto.randomUUID(), 'b'.repeat(64), actorId]);
    await appPool.execute(`INSERT INTO finance_legacy_reconciliations
        (transaction_id, charge_id, amount, reason, batch_id, recorded_by)
      VALUES (?, ?, 80.00, 'Transferred account guard regression fixture.', ?, ?)`,
    [Number(transferredPayment.insertId), transferredStudent.chargeIds.get('DP'), Number(transferredBatch.insertId), actorId]);
    const transferredRowsBefore = await feeAdjustmentRows(transferredStudent.chargeIds.get('DP'));
    const [transferredReleaseCountsBefore] = await appPool.execute(`SELECT
        (SELECT COUNT(*) FROM finance_payment_allocation_releases AS release_row
          INNER JOIN finance_payment_allocations AS allocation ON allocation.id = release_row.allocation_id
          WHERE allocation.charge_id = ?) AS annual_releases,
        (SELECT COUNT(*) FROM finance_legacy_reconciliation_releases AS release_row
          INNER JOIN finance_legacy_reconciliations AS reconciliation ON reconciliation.id = release_row.reconciliation_id
          WHERE reconciliation.charge_id = ?) AS legacy_releases`, [transferredCharge, transferredCharge]);
    await assert.rejects(annual.recordChargeAdjustment(actorId, transferredStudent.studentId, transferredStudent.chargeIds.get('DP'), {
      amount: '-50.00', reason: 'This release must respect the transferred account guard.', idempotencyKey: crypto.randomUUID()
    }), /cannot be released after its account was transferred/i,
    'the writer rejects release from a legacy reconciliation whose account was already transferred');
    assert.deepEqual(await feeAdjustmentRows(transferredStudent.chargeIds.get('DP')), transferredRowsBefore,
      'the adjustment and attempted release roll back together when the transfer guard rejects');
    const [transferredReleaseCountsAfter] = await appPool.execute(`SELECT
        (SELECT COUNT(*) FROM finance_payment_allocation_releases AS release_row
          INNER JOIN finance_payment_allocations AS allocation ON allocation.id = release_row.allocation_id
          WHERE allocation.charge_id = ?) AS annual_releases,
        (SELECT COUNT(*) FROM finance_legacy_reconciliation_releases AS release_row
          INNER JOIN finance_legacy_reconciliations AS reconciliation ON reconciliation.id = release_row.reconciliation_id
          WHERE reconciliation.charge_id = ?) AS legacy_releases`, [transferredCharge, transferredCharge]);
    assert.deepEqual(transferredReleaseCountsAfter[0], transferredReleaseCountsBefore[0],
      'the mixed annual/legacy transfer-guard failure appends neither source release');

    const retiredDraftId = crypto.randomUUID();
    const retiredIdempotencyKey = crypto.randomUUID();
    const retiredStudentId = legacyScenario.studentId;
    const legacyDraftData = {
      entityContext: JSON.stringify({ studentId: retiredStudentId }),
      input: JSON.stringify({ transactionType: 'charge', amount: '12.34', description: 'Historical pending draft' }),
      preview: JSON.stringify({ actionLabel: 'Record legacy account transaction' })
    };
    await appPool.execute(`INSERT INTO finance_review_drafts
      (id, owner_user_id, action_type, entity_context_json, input_json, preview_json,
        dependency_fingerprint, idempotency_key, session_binding_hmac, review_expires_at)
      VALUES (?, ?, 'legacy_transaction', ?, ?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 20 MINUTE))`,
    [retiredDraftId, actorId, legacyDraftData.entityContext, legacyDraftData.input, legacyDraftData.preview,
      'a'.repeat(64), retiredIdempotencyKey, sessionBinding]);
    assert.equal(reviewActions.matchesMutation(`/students/${retiredStudentId}/transactions`), false,
      'retired transaction paths cannot prepare new reviewed drafts');
    async function legacyWriterCounts() {
      const [accounts] = await appPool.execute(`SELECT COUNT(*) AS count, CAST(COALESCE(SUM(balance), 0) AS CHAR(40)) AS balance
        FROM financial_accounts WHERE student_id = ?`, [retiredStudentId]);
      const [transactions] = await appPool.execute(`SELECT COUNT(*) AS count FROM financial_transactions AS transaction_record
        INNER JOIN financial_accounts AS account ON account.id = transaction_record.financial_account_id WHERE account.student_id = ?`, [retiredStudentId]);
      const [audits] = await appPool.execute("SELECT COUNT(*) AS count FROM audit_logs WHERE user_id = ? AND action = 'transaction_recorded'", [actorId]);
      return { accounts: Number(accounts[0].count), balance: String(accounts[0].balance), transactions: Number(transactions[0].count), audits: Number(audits[0].count) };
    }
    const legacyBeforeRetiredCommit = await legacyWriterCounts();
    await assert.rejects(reviewActions.freshReview(actorId, sessionBinding, retiredDraftId), (error) => error.status === 410);
    await assert.rejects(reviewActions.updateDraft(actorId, sessionBinding, retiredDraftId, { amount: '99.99' }),
      (error) => error.status === 410);
    await assert.rejects(reviewActions.commit(actorId, sessionBinding, retiredDraftId, 1, 'a'.repeat(64)),
      (error) => error.status === 410);
    assert.deepEqual(await legacyWriterCounts(), legacyBeforeRetiredCommit,
      'retired pending drafts cannot reach the legacy transaction writer');
    await reviewActions.discard(actorId, retiredDraftId);
    assert.equal((await reviewActions.getDraft(actorId, retiredDraftId)).status, 'discarded',
      'owners may still discard their retired pending draft');

    const ownerDraft = await startPaymentDraft(paymentStudentId, '1.00');
    const [secondActor] = await appPool.execute(
      "INSERT INTO users (email, password_hash, role, is_active) VALUES (?, 'integration-only', 'finance', 1)",
      [`finance-owner-check-${crypto.randomUUID()}@example.test`]
    );
    await assert.rejects(reviewActions.getDraft(Number(secondActor.insertId), ownerDraft.id), /not found/i);
    await assert.rejects(reviewActions.commit(Number(secondActor.insertId), sessionBinding, ownerDraft.id,
      ownerDraft.revision, ownerDraft.dependencyFingerprint), /not found/i);
    const changedSessionBinding = 'b'.repeat(64);
    const reboundDraft = await reviewActions.freshReview(actorId, changedSessionBinding, ownerDraft.id);
    assert.equal(reboundDraft.requiresReview, true, 'a new authenticated session requires a fresh review');
    assert.equal(reboundDraft.revision, ownerDraft.revision + 1);
    const oldSessionCommit = await reviewActions.commit(actorId, sessionBinding, ownerDraft.id,
      ownerDraft.revision, ownerDraft.dependencyFingerprint);
    assert.equal(oldSessionCommit.stale, true);
    const currentSessionDraft = await reviewActions.freshReview(actorId, changedSessionBinding, ownerDraft.id);
    const currentSessionSave = await reviewActions.commit(actorId, changedSessionBinding, ownerDraft.id,
      currentSessionDraft.revision, currentSessionDraft.dependencyFingerprint);
    assert.equal(currentSessionSave.committed, true);

    const expiredDraft = await startPaymentDraft(paymentStudentId, '1.00');
    await appPool.execute('UPDATE finance_review_drafts SET review_expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 SECOND) WHERE id = ?', [expiredDraft.id]);
    const expiredCommit = await reviewActions.commit(actorId, sessionBinding, expiredDraft.id,
      expiredDraft.revision, expiredDraft.dependencyFingerprint);
    assert.equal(expiredCommit.stale, true, 'the database clock prevents a stale expired review from posting');
    await reviewActions.discard(actorId, expiredDraft.id);
    const [ownerCapacity] = await appPool.execute(
      "SELECT COUNT(*) AS count FROM finance_review_drafts WHERE owner_user_id = ? AND status = 'pending'", [actorId]
    );
    const pendingDrafts = [];
    while (Number(ownerCapacity[0].count) + pendingDrafts.length < 5) {
      pendingDrafts.push(await startPaymentDraft(paymentStudentId, '1.00'));
    }
    await assert.rejects(startPaymentDraft(paymentStudentId, '1.00'), /five unfinished/i);
    const revokedCandidate = pendingDrafts[0];
    const stateBeforeRevokedCommit = await writerCounts(paymentStudentId);
    await appPool.execute('UPDATE users SET is_active = 0 WHERE id = ?', [actorId]);
    await assert.rejects(reviewActions.listPending(actorId), /no longer active/i);
    await assert.rejects(reviewActions.commit(actorId, sessionBinding, revokedCandidate.id,
      revokedCandidate.revision, revokedCandidate.dependencyFingerprint), /no longer active/i);
    assert.deepEqual(await writerCounts(paymentStudentId), stateBeforeRevokedCommit,
      'revoked Finance access cannot commit saved work or create financial rows');
    const [revokedDraftRow] = await appPool.execute('SELECT status FROM finance_review_drafts WHERE id = ?', [revokedCandidate.id]);
    assert.equal(revokedDraftRow[0].status, 'pending', 'revoked access leaves its saved draft uncommitted');
    await appPool.execute('UPDATE users SET is_active = 1 WHERE id = ?', [actorId]);
    for (const draft of pendingDrafts) await reviewActions.discard(actorId, draft.id);
  } finally {
    if (normalReportPool) await normalReportPool.end();
    if (reportReadPool) await reportReadPool.end();
    if (appPool) await appPool.end();
    await adminPool.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
    await adminPool.end();
  }
});
