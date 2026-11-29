const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const ejs = require('ejs');
const { createFinanceRouter } = require('../src/routes/finance');
const { AnnualFinanceError, createAnnualFinanceService } = require('../src/services/annualFinanceService');
const { FinanceReportsError } = require('../src/services/annualFinanceReportsService');
const { FinanceMasterlistError } = require('../src/services/financeMasterlistService');
const { formatMoney } = require('../src/utils/formatMoney');
const { createStatementProjection } = require('../src/utils/financeStatementProjection');
const { paymentStatusPresentation } = require('../src/utils/financeStatusPresentation');

const viewsDirectory = path.join(__dirname, '../views/finance');

async function renderFinanceView(name, locals) {
  const accountProjection = name === 'annual-student' && locals.ledger
    ? createStatementProjection(locals.ledger, { includeStaffFeeApplications: true }) : null;
  return ejs.renderFile(path.join(viewsDirectory, name + '.ejs'), {
    title: 'Finance test', formatMoney, failedAction: null, recovered: false, preservedValues: [], paymentValues: null,
    clearanceValues: {}, transactionValues: {}, formValues: {}, paymentStatusPresentation, entryEnrollmentSheets: [],
    ...(accountProjection ? {
      feeBreakdownYears: accountProjection.feeBreakdownYears,
      feeApplicationsByCharge: accountProjection.staffFeeApplicationsByCharge
    } : {}), ...locals
  });
}

test('shared finance fee breakdown keeps its disclosure and layout elements properly nested', () => {
  const partial = readFileSync(path.join(__dirname, '../views/partials/finance-fee-breakdown.ejs'), 'utf8')
    .replace(/<%[\s\S]*?%>/g, '');
  const stack = [];
  const voidElements = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  for (const match of partial.matchAll(/<\/?([a-z][a-z0-9-]*)(?:\s[^<>]*?)?\s*\/?>/gi)) {
    const tag = match[1].toLowerCase();
    const closing = match[0].startsWith('</');
    const selfClosing = match[0].endsWith('/>');
    if (closing) assert.equal(stack.pop(), tag, `unexpected closing </${tag}> in shared fee breakdown`);
    else if (!selfClosing && !voidElements.has(tag)) stack.push(tag);
  }
  assert.deepEqual(stack, [], 'every shared fee breakdown element must close within its parent layout');
});

test('student ledger totals aggregate canonical signed due including prior balances once', async () => {
  const statements = [];
  const transaction = {
    request() {
      const values = {};
      return {
        input(name, _type, value) { values[name] = value; return this; },
        async query(statement) {
          statements.push(statement);
          if (statement.includes('SELECT id, role FROM users')) return { recordset: [{ id: 7, role: 'finance' }] };
          if (statement.includes('SELECT student.id, student.student_no')) return { recordset: [{
            id: 22, student_no: 'S-22', lrn: '001234567890', first_name: 'Alex', middle_name: '', last_name: 'Kim',
            suffix: '', status: 'active'
          }] };
          if (statement.includes('AS unattributed_legacy_balance')) return { recordset: [{
            unattributed_legacy_balance: '30.00', opening_liability_due: '5.00', assessed_charges: '170.00',
            adjustments: '-5.00', annual_payments: '75.00', legacy_reconciled_amount: '0.00', available_credit: '0.00'
          }] };
          if (statement.includes('SELECT charge.id AS charge_id')) return { recordset: [
            { charge_id: 1, school_year: '2025-2026', amount: '10.00', waived_amount: '0.00', adjustments: '0.00', allocated: '20.00', remaining_due: '-10.00' },
            { charge_id: 2, school_year: '2026-2027', amount: '120.00', waived_amount: '20.00', adjustments: '-5.00', allocated: '30.00', remaining_due: '65.00' },
            { charge_id: 3, school_year: '2026-2027', amount: '50.00', waived_amount: '0.00', adjustments: '0.00', allocated: '45.00', remaining_due: '5.00' }
          ] };
          return { recordset: [] };
        }
      };
    },
    async begin() {}, async commit() {}, async rollback() {}
  };
  const service = createAnnualFinanceService({
    getPool: async () => ({}),
    sql: { Int: 'INT', Bit: 'BIT', NVarChar: () => 'NVARCHAR', ISOLATION_LEVEL: { SERIALIZABLE: 'SERIALIZABLE' } },
    transactionFactory: () => transaction
  });

  const ledger = await service.getStudentLedger(7, 22, 'finance');
  assert.equal(ledger.summary.annualBalanceSchoolYear, '2026-2027');
  assert.equal(ledger.summary.annualBalance, '70.00');
  assert.equal(ledger.summary.allYearsAnnualBalance, '60.00', 'canonical due includes the earlier negative year balance');
  assert.equal(ledger.summary.totalBalance, '95.00', 'unattributed and confirmed previous balances are added once');
  assert.equal(ledger.charges[1].remaining_amount, '65.00', 'the 120 gross assessment uses its canonical book due after waiver and allocation');
  assert.ok(statements.some((statement) => statement.includes('v_finance_assessed_charge_due')),
    'the synthetic fixture follows the ledger query path backed by MariaDB canonical due');
});

function responseRecorder() {
  return {
    statusCode: 200,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    render(view, locals) { this.view = view; this.locals = locals; return this; }
  };
}

function readSnapshotFactory(events = []) {
  return (pool) => ({
    request() { return pool.request(); },
    async begin(isolation) { events.push({ action: 'begin', isolation }); },
    async commit() { events.push({ action: 'commit' }); },
    async rollback() { events.push({ action: 'rollback' }); }
  });
}

test('finance account and reports load failures return support references without logging raw errors or student identifiers', async () => {
  const diagnostics = [];
  const reportFailureCause = new Error('sensitive report SQL detail for payment 102');
  reportFailureCause.code = 'ER_INVALID_GROUP_FUNC_USE'; reportFailureCause.errno = 1111; reportFailureCause.sqlState = 'HY000';
  let reportFailure = new FinanceReportsError('Finance reports could not be loaded.', 503, {
    cause: reportFailureCause, queryPhase: 'allocation_contexts'
  });
  const router = createFinanceRouter({
    getPool: async () => { throw new Error('Unexpected database access in route test'); },
    annualFinanceService: {
      async listRosterPage() {
        const error = new Error('sensitive roster query detail');
        error.code = 'ER_INVALID_GROUP_FUNC_USE';
        error.errno = 1111;
        error.sqlState = 'HY000';
        error.financeRosterQueryPhase = 'count';
        throw error;
      },
      async getStudentLedger() { const error = new Error('sensitive student 102 SQL detail'); error.code = 'ER_QUERY_FAILURE'; throw error; },
      async listSchedules() { return []; }
    },
    financeCasesService: {
      async getStudentCases() { return { exemptions: [], specialSubjects: [], departures: [] }; }
    },
    financeReportsService: {
      async reports() { throw reportFailure; },
      async reportDetails() {
        const cause = new Error('sensitive report detail SQL');
        cause.code = 'ER_QUERY_FAILURE';
        throw new FinanceReportsError('Finance report details could not be loaded.', 503, { cause, queryPhase: 'details_data' });
      }
    },
    financeMasterlistService: {
      async list() {
        const cause = new Error('sensitive student account query detail');
        cause.code = 'ER_INVALID_GROUP_FUNC_USE'; cause.errno = 1111; cause.sqlState = 'HY000';
        throw new FinanceMasterlistError('Finance masterlist could not be loaded.', 503, { cause, queryPhase: 'annual_rows' });
      },
      async streamExport() { throw new Error('unused'); }
    },
    logger: { error(...args) { diagnostics.push(args); } }
  });
  const routeHandler = (routePath) => router.stack.find((layer) => layer.route?.path === routePath)?.route.stack[0].handle;

  const accountResponse = responseRecorder();
  await routeHandler('/students/:id/annual')({ params: { id: '102' }, query: { view: 'payments' }, authUser: { id: 7 } }, accountResponse);
  assert.equal(accountResponse.statusCode, 503);
  assert.match(accountResponse.locals.message, /student account could not be loaded\. Support reference: [a-f0-9-]+/i);
  assert.equal(diagnostics[0][1].operation, 'finance.annual_student.load');
  assert.equal(diagnostics[0][1].dependency, 'student_ledger');
  assert.equal(diagnostics[0][1].errorCode, 'ER_QUERY_FAILURE');

  const reportsResponse = responseRecorder();
  const reportsRoute = routeHandler('/reports');
  await reportsRoute({ query: { view: 'allocations', fromDate: '2026-10-04', toDate: '2026-10-04' }, authUser: { id: 7 } }, reportsResponse);
  assert.equal(reportsResponse.statusCode, 503);
  assert.equal(reportsResponse.view, 'finance/reports');
  assert.match(reportsResponse.locals.error, /Finance reports could not be loaded\. Support reference: [a-f0-9-]+/i);
  assert.equal(reportsResponse.locals.filters.view, 'allocations');
  assert.equal(reportsResponse.locals.filters.fromDate, '2026-10-04');
  assert.equal(reportsResponse.locals.filters.toDate, '2026-10-04');
  assert.equal(diagnostics[1][1].operation, 'finance.reports.load');
  assert.equal(diagnostics[1][1].queryPhase, 'allocation_contexts');
  assert.equal(diagnostics[1][1].errorCode, 'ER_INVALID_GROUP_FUNC_USE');
  assert.equal(diagnostics[1][1].errorNumber, 1111);

  reportFailure = new FinanceReportsError('Choose a valid start date.', 400);
  const invalidDateResponse = responseRecorder();
  await reportsRoute({ query: { view: 'allocations', fromDate: 'bad', toDate: '2026-10-04' }, authUser: { id: 7 } }, invalidDateResponse);
  assert.equal(invalidDateResponse.statusCode, 400);
  assert.equal(invalidDateResponse.locals.filters.view, 'allocations');
  assert.equal(diagnostics.length, 2, 'routine date validation does not create a support diagnostic');

  reportFailure = new FinanceReportsError('Your finance access is no longer active. Sign in again.', 403);
  const revokedResponse = responseRecorder();
  await reportsRoute({ query: { view: 'allocations', fromDate: '2026-10-04', toDate: '2026-10-04' }, authUser: { id: 7 } }, revokedResponse);
  assert.equal(revokedResponse.statusCode, 403);
  assert.equal(diagnostics.length, 2, 'expected active-role denials do not create a support diagnostic');

  const rosterResponse = responseRecorder();
  await routeHandler('/')({ query: {}, authUser: { id: 7 } }, rosterResponse);
  assert.equal(rosterResponse.statusCode, 503);
  assert.match(rosterResponse.locals.message, /Student accounts could not be loaded\. Support reference: [a-f0-9-]+/i);
  assert.equal(diagnostics[2][1].operation, 'finance.accounts.load');
  assert.equal(diagnostics[2][1].queryPhase, 'annual_rows');
  assert.equal(diagnostics[2][1].errorCode, 'ER_INVALID_GROUP_FUNC_USE');
  assert.equal(diagnostics[2][1].errorNumber, 1111);
  assert.equal(diagnostics[2][1].sqlState, 'HY000');

  const reportDetailsResponse = responseRecorder();
  await routeHandler('/reports/details')({ query: { kind: 'allocations' }, authUser: { id: 7 } }, reportDetailsResponse);
  assert.equal(reportDetailsResponse.statusCode, 503);
  assert.match(reportDetailsResponse.locals.message, /Finance report details could not be loaded\. Support reference: [a-f0-9-]+/i);
  assert.equal(diagnostics[3][1].operation, 'finance.reports.details');
  assert.equal(diagnostics[3][1].queryPhase, 'details_data');
  assert.equal(diagnostics[3][1].errorCode, 'ER_QUERY_FAILURE');

  const logged = JSON.stringify(diagnostics, (key, value) => key === 'supportReference' ? '[reference]' : value);
  assert.doesNotMatch(logged, /sensitive|\b102\b|studentId|raw sql|query detail/i);
  assert.doesNotMatch(logged, /finance-browse-layout\.test\.js|\/home\//i);
  assert.match(logged, /ER_QUERY_FAILURE/);
});

test('annual account route passes authoritative fee projection values to the finance view', async () => {
  const ledger = {
    student: { id: 22, first_name: 'Ari', middle_name: null, last_name: 'Kim', suffix: null, student_no: 'S-22', lrn: '001234567890' },
    summary: { unattributedLegacyBalance: '0.00', openingLiabilityDue: '0.00' },
    charges: [{ charge_id: 81, school_year: '2026-2027', annual_term_number: 1, term: 'Term 1',
      line_name: 'Tuition', fee_category: 'tuition', installment: 'Whole term', amount: '100.00',
      waived_amount: '10.00', allocated: '15.00', remaining_due: '75.00' }],
    terms: [], availablePayments: [], events: [], adjustments: [], legacyCredits: [],
    allocationHistory: [], legacyReconciliationHistory: [], payments: [], feeComments: []
  };
  const router = createFinanceRouter({
    annualFinanceService: {
      async getStudentLedger() { return ledger; }, async listSchedules() { return []; },
      async getAnnualPaymentConfirmation() { return { payment: { student_id: 22 }, allocations: [] }; }
    },
    financeCasesService: { async getStudentCases() { return { exemptions: [], specialSubjects: [], departures: [] }; } }
  });
  const handler = router.stack.find((layer) => layer.route?.path === '/students/:id/annual').route.stack[0].handle;
  const response = responseRecorder();
  await handler({ params: { id: '22' }, query: { view: 'overview' }, authUser: { id: 7 }, session: {} }, response);
  assert.equal(response.view, 'finance/annual-student');
  assert.equal(response.locals.annualFeeBalance, '75.00');
  assert.equal(response.locals.hasEarlierAccountBalance, false);
  assert.equal(response.locals.hasPreviouslyConfirmedBalance, false);
  assert.equal(response.locals.chargeBreakdown[0].assessed_amount, '100.00');
  assert.equal(response.locals.chargeBreakdown[0].coverage_amount, '10.00');
  assert.equal(response.locals.chargeBreakdown[0].other_adjustments, '0.00');
  assert.equal(response.locals.chargeBreakdown[0].applied_amount, '15.00');
  assert.equal(response.locals.chargeBreakdown[0].due_amount, '75.00');
  assert.deepEqual(response.locals.chargeGroups.map(({ school_year, term, due }) => ({ school_year, term, due })), [
    { school_year: '2026-2027', term: 'Term 1', due: '75.00' }
  ]);

  const confirmationHandler = router.stack.find((layer) => layer.route?.path === '/students/:id/annual/payments/:paymentId/confirmation').route.stack[0].handle;
  const confirmationResponse = responseRecorder();
  await confirmationHandler({ params: { id: '22', paymentId: '104' }, query: {
    backSearch: 'Ari Kim', backTermId: '41', backStatus: 'enrolled', returnTo: 'https://example.invalid/'
  }, authUser: { id: 7, role: 'finance' } }, confirmationResponse);
  assert.equal(confirmationResponse.locals.backHref, '/finance?search=Ari+Kim&termId=41&status=enrolled');
});

test('direct assessment confirmation keeps the pending student for the payment handoff', async () => {
  const confirmed = [];
  const router = createFinanceRouter({ annualFinanceService: {
    async annualAssessmentPreview() { return { parent: { student_id: 22, intake_status: 'pending' } }; },
    async confirmAnnualAssessment(_actorId, annualId) { confirmed.push(annualId); }
  } });
  const handler = router.stack.find((layer) => layer.route?.path === '/annual/:annualId/assessment').route.stack[0].handle;
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; },
    redirect(code, location) { this.redirectCode = code; this.location = location; return this; },
    render(view, locals) { this.view = view; this.locals = locals; return this; } };
  await handler({ params: { annualId: '21' }, body: { _csrf: 'test-token' },
    session: { csrfToken: 'test-token' }, authUser: { id: 7 } }, response);
  assert.deepEqual(confirmed, [21]);
  assert.equal(response.redirectCode, 303);
  assert.equal(response.location,
    '/finance/students/22/annual?view=payments&notice=assessmentReviewed&annualId=21#assessment-payment-handoff');
});

test('finance ledger returns authoritative student status for archived read-only account rendering', async () => {
  const statements = [];
  const studentIdentityQueries = [];
  const transaction = {
    request() {
      const values = {};
      return {
        input(name, _type, value) { values[name] = value; return this; },
        async query(statement) {
          statements.push(statement);
          if (statement.includes('SELECT id, role FROM users')) return { recordset: [{ id: 7, role: 'finance' }] };
          if (statement.includes('SELECT student.id FROM students AS student')) return { recordset: [{ id: 22 }] };
          if (statement.includes('CASE WHEN @isStudent = 1 THEN NULL ELSE student.lrn END AS lrn')) {
            studentIdentityQueries.push({ statement, isStudent: values.isStudent });
            return { recordset: [{ id: 22, student_no: 'S-22', lrn: values.isStudent ? null : '001234567890', first_name: 'Ari', middle_name: null, last_name: 'Kim', suffix: null, status: 'archived', account_email: 'learner@example.invalid', account_is_active: 1, account_email_verified_at: null, account_must_change_password: 0 }] };
          }
          if (statement.includes('AS available_credit')) return { recordset: [{
            unattributed_legacy_balance: '0.00', opening_liability_due: '0.00', assessed_charges: '0.00',
            adjustments: '0.00', annual_payments: '0.00', legacy_reconciled_amount: '0.00', available_credit: '0.00'
          }] };
          if (statement.includes('FROM FinanceTermClassification AS classification') && statement.includes('classification.student_id = @studentId')) {
            return { recordset: [{ enrollment_id: 99, assessment_id: 101, registrar_confirmation_id: null,
              assessed_charge_count: 3, tuition_line_count: 1, canonical_tuition_count: 0,
              dp_count: 0, prelim_count: 0, midterm_count: 0, finals_count: 0,
              whole_tracking_available: 0, installment_tracking_available: 0,
              whole_status: 'needs_review', dp_status: 'needs_review', prelim_status: 'needs_review',
              midterm_status: 'needs_review', finals_status: 'needs_review' }] };
          }
          if (statement.includes('SELECT enrollment.id AS enrollment_id')) return { recordset: [{
            enrollment_id: 99, annual_enrollment_id: 77, school_year: '2026-2027', grade_level: 'Grade 11',
            voucher_code: 'PUB', intake_status: 'active', entry_term_number: 1, assessment_id: 101,
            annual_term_number: 1, term_scope_status: 'applicable', enrollment_status: 'enrolled',
            term: 'Term 1', is_current: 1, outstanding: '100.00', registrar_confirmation_id: 555
          }] };
          return { recordset: [] };
        }
      };
    },
    async begin() {}, async commit() {}, async rollback() {}
  };
  const service = createAnnualFinanceService({
    getPool: async () => ({}),
    sql: { Int: 'INT', Bit: 'BIT', NVarChar: () => 'VARCHAR', ISOLATION_LEVEL: { SERIALIZABLE: 'SERIALIZABLE' } },
    transactionFactory: () => transaction
  });

  const ledger = await service.getStudentLedger(7, 22, 'finance');
  assert.equal(ledger.student.status, 'archived');
  assert.equal(ledger.student.lrn, '001234567890', 'the finance account identity preserves LRN leading zeroes');
  assert.equal(ledger.terms[0].paymentClassification.assessment_id, 101);
  assert.equal(ledger.terms[0].paymentClassification.registrar_confirmation_id, null,
    'account status evidence uses the assessment-matched confirmation, not a separate enrollment confirmation');
  assert.equal(ledger.terms[0].registrar_confirmation_id, 555,
    'the existing registrar enrollment field retains its separate historical meaning');
  assert.ok(statements.some((statement) => statement.includes('FinanceTermClassification AS classification')),
    'Finance account details read the authoritative status evidence');
  assert.ok(statements.some((statement) => /student\.student_no, CASE WHEN @isStudent = 1 THEN NULL ELSE student\.lrn END AS lrn,[\s\S]*student\.suffix, student\.status,[\s\S]*FROM students AS student LEFT JOIN users AS account/.test(statement)),
    'student identity and archive state come from the authoritative ledger query');

  const ownLedger = await service.getStudentLedger(7, 22, 'student');
  assert.equal(ownLedger.student.lrn, null, 'the shared student-safe ledger projection does not expose the Finance LRN field');
  assert.equal(ownLedger.student.account_email, undefined, 'the student-safe ledger projection does not expose Finance login details');
  assert.equal(studentIdentityQueries.at(-1).isStudent, true);
});

test('annual roster tags the default count query phase and omits an unused finance classification CTE', async () => {
  const queryFailure = Object.assign(new Error('private aggregate failure'), {
    code: 'ER_INVALID_GROUP_FUNC_USE', errno: 1111, sqlState: 'HY000'
  });
  const statements = [];
  const snapshotEvents = [];
  const getPool = async () => ({
    request() {
      return {
        input() { return this; },
        async query(statement) {
          statements.push(statement);
          if (statement.includes('SELECT id, role FROM users')) return { recordset: [{ id: 7, role: 'finance' }] };
          throw queryFailure;
        }
      };
    }
  });
  const service = createAnnualFinanceService({
    getPool,
    sql: { Int: 'INT', NVarChar: () => 'VARCHAR', ISOLATION_LEVEL: { REPEATABLE_READ: 'REPEATABLE READ' } },
    transactionFactory: readSnapshotFactory(snapshotEvents)
  });

  await assert.rejects(service.listRosterPage(7, {}), (error) => {
    assert.equal(error, queryFailure, 'the original database error remains intact');
    assert.equal(error.financeRosterQueryPhase, 'count');
    return true;
  });
  assert.equal(statements.length, 2);
  assert.match(statements[1], /SELECT COUNT\(DISTINCT annual\.id\) AS total_records/);
  assert.doesNotMatch(statements[1], /FinanceChargeTotals|FinanceTermClassification/);
  assert.doesNotMatch(statements[0], /FOR UPDATE/);
  assert.deepEqual(snapshotEvents, [
    { action: 'begin', isolation: 'REPEATABLE READ' },
    { action: 'rollback' }
  ]);
});

test('annual roster reuses a supplied read transaction and handles an empty page without detail queries', async () => {
  const statements = [];
  const transaction = {
    request() {
      return {
        input() { return this; },
        async query(statement) {
          statements.push(statement);
          if (statement.includes('SELECT id, role FROM users')) return { recordset: [{ id: 7, role: 'finance' }] };
          if (statement.includes('COUNT(DISTINCT annual.id)')) return { recordset: [{ total_records: 0 }] };
          if (statement.includes('SELECT DISTINCT annual.id AS annual_enrollment_id')) return { recordset: [] };
          if (statement.includes('SELECT DISTINCT school_year')) return { recordset: [] };
          if (statement.includes('SELECT DISTINCT term.id')) return { recordset: [] };
          if (statement.includes('SELECT DISTINCT section.id')) return { recordset: [] };
          throw new Error('Unexpected roster query for an empty page');
        }
      };
    }
  };
  const service = createAnnualFinanceService({
    getPool: async () => { throw new Error('a supplied transaction must not acquire a new pool connection'); },
    sql: { Int: 'INT', NVarChar: () => 'VARCHAR' },
    transaction,
    transactionFactory: () => { throw new Error('a supplied transaction must not be nested'); }
  });

  const result = await service.listRosterPage(7, {});
  assert.equal(result.pagination.totalRecords, 0);
  assert.deepEqual(result.rows, []);
  assert.equal(statements.some((statement) => statement.includes('SUM(') || statement.includes('FinanceTermClassification')), false);
  assert.doesNotMatch(statements[0], /FOR UPDATE/);
});

test('annual roster preserves signed legacy credit and sums opening liabilities without Number arithmetic', async () => {
  const getPool = async () => ({
    request() {
      return {
        input() { return this; },
        async query(statement) {
          if (statement.includes('SELECT id, role FROM users')) return { recordset: [{ id: 7, role: 'finance' }] };
          if (statement.includes('COUNT(DISTINCT annual.id)')) return { recordset: [{ total_records: 1 }] };
          if (statement.includes('SELECT DISTINCT annual.id AS annual_enrollment_id')) {
            return { recordset: [{ annual_enrollment_id: 55, school_year: '2026-2027', last_name: 'Sample', first_name: 'Zero' }] };
          }
          if (statement.includes('voucher_review_required') && statement.includes('FROM annual_enrollments AS annual')) {
            return { recordset: [{
              annual_enrollment_id: 55, student_id: 77, school_year: '2026-2027', grade_level: 'Grade 11',
              voucher_code: 'PUB', voucher_category: null, intake_status: 'active', student_no: 'S-77',
              first_name: 'Zero', middle_name: null, last_name: 'Sample', suffix: null,
              enrollment_id: 88, annual_term_number: 1, enrollment_status: 'enrolled', term_scope_status: 'applicable',
              term_id: 2, term: 'Term 1', section_id: null, section_name: null, cluster: null, strand: null,
              adviser: null, modality: null, modular_subtype: null, registrar_confirmation_id: null,
              assessed_voucher_code: null, assessed_schedule_version: null, voucher_review_required: 0,
              voucher_review_reason: null, signed_clearance_status: null
            }] };
          }
          if (statement.includes('FROM FinanceTermClassification AS classification')
              && statement.includes('classification.annual_enrollment_id IN')) {
            return { recordset: [{
              enrollment_id: 88, whole_status: 'needs_review', required_amount: '0.00', applied_amount: '0.00',
              amount_due: '0.00', whole_tracking_available: 0
            }] };
          }
          if (statement.includes('FROM v_finance_effective_assessed_charges AS charge')) return { recordset: [] };
          if (statement.includes('FROM v_finance_legacy_account_balance')) {
            return { recordset: [{ student_id: 77, remaining_legacy_balance: '-25.50' }] };
          }
          if (statement.includes('FROM v_finance_opening_liability_due')) {
            return { recordset: [
              { student_id: 77, amount_due: '3.25' },
              { student_id: 77, amount_due: '4.75' }
            ] };
          }
          if (statement.includes('SELECT DISTINCT school_year') || statement.includes('SELECT DISTINCT term.id')
              || statement.includes('SELECT DISTINCT section.id')) return { recordset: [] };
          throw new Error('Unexpected roster query for zero assessed charges');
        }
      };
    }
  });
  const service = createAnnualFinanceService({
    getPool,
    sql: { Int: 'INT', NVarChar: () => 'VARCHAR', ISOLATION_LEVEL: { REPEATABLE_READ: 'REPEATABLE READ' } },
    transactionFactory: readSnapshotFactory()
  });

  const result = await service.listRosterPage(7, {});
  assert.equal(result.rows[0].annual_balance, '0.00');
  assert.equal(result.rows[0].placements[0].current_term_due, '0.00');
  assert.equal(result.rows[0].unattributed_legacy_balance, '-25.50');
  assert.equal(result.rows[0].opening_liability_due, '8.00');
});

test('finance annual roster separates page data, classification, and balances inside one snapshot', async () => {
  const observed = [];
  const snapshotEvents = [];
  const annualRows = [
    {
      annual_enrollment_id: 10, student_id: 22, school_year: '2026-2027', grade_level: 'Grade 11',
      voucher_code: 'ESC', voucher_category: 'A', intake_status: 'active', student_no: 'S-22', lrn: '001234567890',
      first_name: 'Ari', middle_name: null, last_name: 'Kim', suffix: null,
      registrar_confirmation_id: 14, assessed_voucher_code: 'PUB', assessed_schedule_version: 2,
      voucher_review_required: true, voucher_review_reason: 'Assessment snapshot differs.',
      annual_balance: '12345.67', unattributed_legacy_balance: '0.00', opening_liability_due: '0.00',
      enrollment_id: 81, annual_term_number: 1, enrollment_status: 'pending_payment', term_scope_status: 'applicable',
      term_id: 1, term: 'Term 1', section_id: 3, section_name: 'Grade 11 ABM A', cluster: 'ABM',
      strand: 'ABM', modality: 'onsite', current_term_due: '2500.01', signed_clearance_status: null
    },
    {
      annual_enrollment_id: 10, student_id: 22, school_year: '2026-2027', grade_level: 'Grade 11',
      voucher_code: 'ESC', voucher_category: 'A', intake_status: 'active', student_no: 'S-22', lrn: '001234567890',
      first_name: 'Ari', middle_name: null, last_name: 'Kim', suffix: null,
      registrar_confirmation_id: 14, assessed_voucher_code: 'PUB', assessed_schedule_version: 2,
      voucher_review_required: true, voucher_review_reason: 'Assessment snapshot differs.',
      annual_balance: '12345.67', unattributed_legacy_balance: '0.00', opening_liability_due: '0.00',
      enrollment_id: 82, annual_term_number: 2, enrollment_status: 'enrolled', term_scope_status: 'applicable',
      term_id: 2, term: 'Term 2', section_id: 3, section_name: 'Grade 11 ABM A', cluster: 'ABM',
      strand: 'ABM', modality: 'onsite', current_term_due: '1250.00', signed_clearance_status: 'signed'
    }
  ];
  const getPool = async () => ({
      request() {
      const values = {};
      return {
        input(name, _type, value) { values[name] = value; return this; },
        async query(statement) {
          observed.push({ statement, values: { ...values } });
          if (statement.includes('SELECT id, role FROM users')) return { recordset: [{ id: 7, role: 'finance' }] };
          if (statement.includes('SELECT COUNT(*) AS total_records')) return { recordset: [{ total_records: 1 }] };
          if (statement.includes('COUNT(DISTINCT annual.id)')) return { recordset: [{ total_records: 41 }] };
          if (statement.includes('SELECT classification.annual_enrollment_id, classification.school_year')) {
            return { recordset: [{ annual_enrollment_id: 10, school_year: '2026-2027', last_name: 'Kim', first_name: 'Ari' }] };
          }
          if (statement.includes('SELECT DISTINCT annual.id AS annual_enrollment_id')) {
            return { recordset: [{ annual_enrollment_id: 10, school_year: '2026-2027', last_name: 'Kim', first_name: 'Ari' }] };
          }
          if (statement.includes('FROM FinanceTermClassification AS classification')
              && statement.includes('classification.annual_enrollment_id IN')) {
            return { recordset: [
              { enrollment_id: 81, assessment_id: 15, registrar_confirmation_id: null, assessed_charge_count: 4,
                whole_status: 'needs_review', required_amount: '3000.00', applied_amount: '499.99', amount_due: '2500.01', whole_tracking_available: 0 },
              { enrollment_id: 82, assessment_id: 15, registrar_confirmation_id: 14, assessed_charge_count: 4,
                whole_status: 'fully_paid', required_amount: '2000.00', applied_amount: '2000.00', amount_due: '0.00', whole_tracking_available: 1 }
            ] };
          }
          if (statement.includes('voucher_review_required') && statement.includes('FROM annual_enrollments AS annual')) return { recordset: annualRows };
          if (statement.includes('FROM v_finance_effective_assessed_charges AS charge')) {
            return { recordset: [
              { annual_enrollment_id: 10, enrollment_id: 81, amount_due: '2500.01' },
              { annual_enrollment_id: 10, enrollment_id: 82, amount_due: '1250.00' },
              { annual_enrollment_id: 10, enrollment_id: 83, amount_due: '8595.66' }
            ] };
          }
          if (statement.includes('FROM v_finance_legacy_account_balance')) return { recordset: [] };
          if (statement.includes('FROM v_finance_opening_liability_due')) return { recordset: [] };
          if (statement.includes('SELECT DISTINCT school_year')) return { recordset: [{ school_year: '2026-2027' }] };
          if (statement.includes('SELECT DISTINCT term.id')) return { recordset: [{ term_id: 1, term_label: '2026-2027 · Term 1' }] };
          if (statement.includes('SELECT DISTINCT section.id')) return { recordset: [{ section_id: 3, section_name: 'Grade 11 ABM A', cluster: 'ABM', strand: 'ABM' }] };
          throw new Error('Unexpected roster query in test fixture');
        }
      };
    }
  });
  const sql = { Int: 'Int', NVarChar: (length) => 'NVarChar(' + length + ')' };
  const service = createAnnualFinanceService({ getPool, sql: { ...sql, ISOLATION_LEVEL: { REPEATABLE_READ: 'REPEATABLE READ' } }, transactionFactory: readSnapshotFactory(snapshotEvents) });
  const result = await service.listRosterPage(7, {
    search: 'Ari', schoolYear: '2026-2027', page: '99'
  });

  assert.equal(result.pagination.page, 3);
  assert.equal(result.pagination.pageSize, 20);
  assert.equal(result.pagination.totalRecords, 41);
  assert.equal(result.pagination.from, 41);
  assert.equal(result.pagination.to, 41);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].student_no, 'S-22');
  assert.equal(result.rows[0].lrn, '001234567890');
  assert.equal(result.rows[0].placements.length, 2);
  assert.equal(result.rows[0].annual_balance, '12345.67');
  assert.equal(result.rows[0].placements[0].current_term_due, '2500.01');
  assert.equal(result.rows[0].placements[0].finance_status, 'needs_review');
  assert.equal(result.rows[0].placements[0].registrar_confirmation_id, 14, 'the separate enrollment display keeps its existing confirmation field');
  assert.equal(result.rows[0].placements[0].matching_assessment_confirmation_id, null, 'status reasons use the assessment-matched confirmation');
  assert.equal(result.rows[0].placements[1].finance_status, 'fully_paid');
  assert.equal(result.rows[0].unattributed_legacy_balance, '0.00');
  assert.equal(result.rows[0].opening_liability_due, '0.00');
  const dataQuery = observed.find(({ statement }) => statement.includes('voucher_review_required') && statement.includes('FROM annual_enrollments AS annual'));
  const countQuery = observed.find(({ statement }) => statement.includes('COUNT(DISTINCT annual.id) AS total_records'));
  const pageIdsQuery = observed.find(({ statement }) => statement.includes('SELECT DISTINCT annual.id AS annual_enrollment_id'));
  const classificationQuery = observed.find(({ statement }) => statement.includes('classification.annual_enrollment_id IN'));
  const balanceQuery = observed.find(({ statement }) => statement.includes('FROM v_finance_effective_assessed_charges AS charge'));
  assert.ok(countQuery, 'the default roster count query is preserved');
  assert.ok(pageIdsQuery, 'default pages select annual IDs before loading detail rows');
  assert.ok(classificationQuery, 'finance classification is hydrated separately');
  assert.ok(balanceQuery, 'assessed-charge due is hydrated separately');
  assert.match(balanceQuery.statement, /INNER JOIN v_finance_assessed_charge_due AS due ON due\.charge_id = charge\.id/);
  assert.doesNotMatch(countQuery.statement, /FinanceChargeTotals|FinanceTermClassification/);
  assert.match(pageIdsQuery.statement, /LIMIT @pageSize OFFSET @offset/);
  assert.match(pageIdsQuery.statement, /ORDER BY annual\.school_year DESC, student\.last_name, student\.first_name, annual\.id/);
  assert.match(dataQuery.statement, /ORDER BY annual\.school_year DESC,\s*student\.last_name,\s*student\.first_name,\s*annual\.id,\s*enrollment\.annual_term_number/);
  assert.doesNotMatch(dataQuery.statement, /FinanceTermClassification|SUM\(|GROUP BY|v_finance_/);
  assert.equal(pageIdsQuery.values.offset, 40);
  assert.equal(pageIdsQuery.values.pageSize, 20);
  assert.equal(dataQuery.values.pageAnnualId0, 10);
  assert.equal(dataQuery.values.searchPattern, '%Ari%');
  assert.equal(dataQuery.values.schoolYear, '2026-2027');
  assert.equal(dataQuery.values.termId, null);
  assert.equal(dataQuery.values.placementStatus, null);
  assert.equal(pageIdsQuery.values.searchPattern, '%Ari%');
  assert.equal(pageIdsQuery.values.schoolYear, '2026-2027');

  const filteredResult = await service.listRosterPage(7, {
    search: 'Ari', schoolYear: '2026-2027', termId: '1', financeStatus: 'needs_review'
  });
  assert.equal(filteredResult.pagination.totalRecords, 1, 'the status-filtered count remains authoritative');
  assert.equal(filteredResult.rows[0].annual_balance, '12345.67', 'the school-year balance includes authoritative due across all terms');
  assert.equal(filteredResult.rows[0].placements[0].current_term_due, '2500.01', 'the filtered placement keeps its own assessed due');
  assert.equal(filteredResult.rows[0].unattributed_legacy_balance, '0.00');
  assert.equal(filteredResult.rows[0].opening_liability_due, '0.00');
  const filteredCount = observed.find(({ statement }) => statement.includes('SELECT COUNT(*) AS total_records'));
  const filteredPage = observed.find(({ statement }) => statement.includes('SELECT classification.annual_enrollment_id, classification.school_year'));
  const filteredBalance = observed.filter(({ statement }) => statement.includes('FROM v_finance_effective_assessed_charges AS charge')).at(-1);
  assert.equal(filteredCount.values.financeStatus, 'needs_review');
  assert.equal(filteredCount.values.termId, 1);
  assert.equal(filteredPage.values.financeStatus, 'needs_review');
  assert.equal(filteredBalance.values.assessedAnnualId0, 10);
  assert.doesNotMatch(filteredBalance.statement, /termId|schoolYear/, 'annual due is projected over every charge in the selected annual record');
  assert.deepEqual(snapshotEvents, [
    { action: 'begin', isolation: 'REPEATABLE READ' },
    { action: 'commit' },
    { action: 'begin', isolation: 'REPEATABLE READ' },
    { action: 'commit' }
  ]);

  await service.listRosterPage(7, { page: 'not-a-page' });
  assert.equal(observed.filter(({ statement }) => statement.includes('SELECT DISTINCT annual.id AS annual_enrollment_id')).at(-1).values.offset, 0);
  await assert.rejects(service.listRosterPage(7, { voucherCode: 'INVALID' }), AnnualFinanceError);

  const html = await renderFinanceView('annual-roster', {
    rows: result.rows,
    filters: { search: '001234567890', schoolYear: '2026-2027', termId: '1' },
    schoolYears: result.options.schoolYears,
    terms: result.options.terms,
    sections: result.options.sections,
    pagination: result.pagination,
    notice: null,
    error: null
  });
  const record = html.match(/<article class="finance-roster-record[^\"]*">([\s\S]*?)<\/article>/)?.[1] || '';
  assert.match(record, /School-year balance[\s\S]*₱12,345\.67/);
  assert.match(record, /Voucher review[\s\S]*Required/);
  assert.match(record, /Voucher type ESC · 2 term placements/);
  assert.match(record, /<dt>Entire term due<\/dt><dd>Unavailable or not assessed<\/dd>/,
    'amounts stay unavailable when the matching registrar confirmation is missing');
  assert.match(record, /Open student account/);
  assert.match(record, /Student number: S-22/);
  assert.match(record, /LRN: 001234567890/);
  assert.doesNotMatch(record, /Category A|voucher category/i);
  assert.doesNotMatch(record, /Legacy balance|Opening liability/);
  assert.match(html, /Earlier account balance<\/dt><dd>₱0\.00/);
  assert.match(html, /Confirmed previous balance<\/dt><dd>₱0\.00/);
  assert.match(html, /account for a school year/);
  assert.match(html, /Student name, number, or LRN/);
  assert.match(html, /Use the full LRN for a more precise match\. Verify the student identifiers inside the account before recording a payment\./);
  assert.match(html, /name="search" maxlength="100" value="001234567890"/);
  assert.match(html, /search=001234567890/);
  assert.match(html, /backSearch=001234567890/);
  assert.doesNotMatch(record, /No review flag/);
  assert.match(html, /Pending activation/);
  assert.match(html, /value="needs_review"\s*>Payment status unavailable/);
  assert.match(html, /Assessment and confirmation mismatch/);
  assert.match(html, /<dt>Payment status<\/dt><dd>Assessment and confirmation mismatch<br><span class="muted-copy">Review the saved Finance assessment against the historical Registrar confirmation\.<\/span><\/dd>/);
  assert.match(html, /Earlier historical confirmation recorded/);
  assert.doesNotMatch(html, /Why unavailable/);
  assert.match(html, /Fully paid/);
  assert.doesNotMatch(html, /Term 1 · Term 1|pending payment/);
  assert.match(html, /schoolYear=2026-2027/);
  assert.match(html, /termId=1/);

  const legacyAnnualRecord = {
    annual_enrollment_id: 10, school_year: '2026-2027', grade_level: 'Grade 11', voucher_code: 'ESC',
    voucher_category: 'A', intake_status: 'active', assessment_id: null, schedule_version: 2,
    terms: [{
      annual_enrollment_id: 10, school_year: '2026-2027', grade_level: 'Grade 11', voucher_code: 'ESC',
      voucher_category: 'A', intake_status: 'active', assessment_id: null, schedule_version: 2,
      term: 'Term 2', annual_term_number: 2, enrollment_id: 81, enrollment_status: 'enrolled',
      term_scope_status: 'applicable', outstanding: '40.00', signed_clearance_status: null, is_current: '1',
      voucher_review_required: false, section_name: 'Grade 11 ABM A', paymentClassification: {
        whole_status: 'needs_review', assessment_id: null, registrar_confirmation_id: null, assessed_charge_count: 0
      }
    }]
  };
  const accountLocals = {
    ledger: {
      student: { id: 22, first_name: 'Ari', middle_name: null, last_name: 'Kim', suffix: null, student_no: 'S-22', lrn: '001234567890', status: 'active' },
      summary: {
        annualBalanceSchoolYear: '2026-2027', annualBalance: '40.00', allYearsAnnualBalance: '125.00',
        annualWaivedAmount: '10.00', unattributedLegacyBalance: '15.00', openingLiabilityDue: '20.00',
        totalBalance: '160.00', currentTermOutstanding: '40.00', priorTermYearDebt: '85.00', availableCredit: '50.00'
      },
      terms: legacyAnnualRecord.terms, openingLiabilities: [], charges: [
        { charge_id: 81, school_year: '2026-2027', annual_term_number: 2, term: 'Term 2', line_name: 'Tuition', fee_category: 'tuition', installment: 'Whole term', amount: '40.00', waived_amount: '10.00', allocated: '0.00', remaining_due: '30.00' },
        { charge_id: 82, school_year: '2026-2027', annual_term_number: 2, term: 'Term 2', line_name: 'Activity fee', fee_category: 'activity', installment: 'Whole term', amount: '10.00', waived_amount: '0.00', allocated: '0.00', remaining_due: '10.00' },
        { charge_id: 83, school_year: '2025-2026', annual_term_number: 1, term: 'Term 1', line_name: 'Earlier tuition', fee_category: 'tuition', installment: 'Whole term', amount: '100.00', waived_amount: '0.00', allocated: '15.00', remaining_due: '85.00' }
      ], availablePayments: [],
      legacyCredits: [], payments: [], adjustments: [], events: [], privateClearances: [],
      allocationHistory: [], legacyReconciliationHistory: [], feeComments: [], financeHandbookNumbers: [], financeHandbookHistory: []
    },
    financeCases: { exemptions: [], specialSubjects: [], departures: [] },
    accountView: 'overview',
    accountTabs: [
      { view: 'overview', label: 'Overview' }, { view: 'payments', label: 'Payments' },
      { view: 'charges', label: 'Fees' }, { view: 'clearance', label: 'Term account clearance' },
      { view: 'history', label: 'History' }
    ],
    backHref: '/finance?schoolYear=2026-2027&termId=1',
    financeReadiness: new Map(),
    schedules: [], tokens: { payment: 'test-payment-token', assessment: 'test-assessment-token', 'adjustment:81': 'test-adjustment-token', 'feeComment:81': 'test-comment-token' },
    csrfToken: 'test-csrf-token', notice: null, error: null, preview: null, openingPreview: null
  };
  const accountProjection = createStatementProjection(accountLocals.ledger, { includeStaffFeeApplications: true });
  accountLocals.annualFeeBalance = accountProjection.summary.annualFeeBalance;
  accountLocals.hasEarlierAccountBalance = accountProjection.summary.showPreviousAccountBalance;
  accountLocals.hasPreviouslyConfirmedBalance = accountProjection.summary.showPreviouslyConfirmedBalance;
  accountLocals.chargeBreakdown = accountProjection.charges;
  accountLocals.chargeGroups = accountProjection.chargeGroups;
  accountLocals.feeBreakdownYears = accountProjection.feeBreakdownYears;
  accountLocals.feeApplicationsByCharge = accountProjection.staffFeeApplicationsByCharge;
  const accountHtml = await renderFinanceView('annual-student', accountLocals);
  assert.match(accountHtml, /aria-current="page">Overview<\/a>/);
  assert.match(accountHtml, /Student number: S-22 · LRN: 001234567890/);
  assert.match(accountHtml, /href="\/finance\/students\/22\/annual\?view=charges&amp;backSchoolYear=2026-2027&amp;backTermId=1#assessment-10">Review assessment<\/a>/,
    'the account overview routes an unassessed pending intake to fee assessment first');
  assert.match(accountHtml, /class="button button--secondary finance-statement-action" href="\/finance\/students\/22\/statement">Statement of Account<\/a>/);
  const assessedAccountLocals = structuredClone(accountLocals);
  assessedAccountLocals.ledger.terms[0].assessment_id = 202;
  assessedAccountLocals.ledger.terms[0].paymentClassification.assessment_id = 202;
  const assessedAccountHtml = await renderFinanceView('annual-student', assessedAccountLocals);
  const placementLinks = assessedAccountHtml.match(/<p class="finance-placement-links">([\s\S]*?)<\/p>/)?.[1] || '';
  assert.match(placementLinks, /<a class="button button--secondary finance-placement-link" href="\/finance\/students\/22\/annual\?view=clearance&amp;backSchoolYear=2026-2027&amp;backTermId=1">Review Term account clearance<\/a>/);
  assert.match(placementLinks, /<a class="button button--secondary finance-placement-link" href="\/finance\/students\/22\/annual\?view=charges&amp;backSchoolYear=2026-2027&amp;backTermId=1">Review charges, coverage, or supplementary fees<\/a>/);
  assert.match(accountHtml, /aria-current="page">Overview<\/a>[\s\S]*?>Payments<\/a>[\s\S]*?>Fees<\/a>[\s\S]*?>Term account clearance<\/a>[\s\S]*?>History<\/a>/);
  assert.doesNotMatch(accountHtml, /aria-current=(?:&#34;|&quot;)page(?:&#34;|&quot;)/);
  assert.match(accountHtml, /Grade 11 · Voucher type ESC/);
  assert.match(accountHtml, /Payment status:<\/strong> Fees not assessed<br><span class="muted-copy">Record an annual assessment to add this school year’s fees\.<\/span>/);
  assert.doesNotMatch(accountHtml, /Why unavailable/);
  assert.doesNotMatch(accountHtml, /Category A|voucher category/i);
  const balancePanel = accountHtml.match(/<section class="finance-panel" aria-labelledby="annual-balance-heading"[\s\S]*?<\/section>/)?.[0] || '';
  const visibleBalance = balancePanel.split('<details class="finance-balance-summary-details"')[0];
  assert.match(visibleBalance, /Account balance[\s\S]*?₱<strong>160\.00<\/strong>/);
  assert.match(visibleBalance, /Fees due · all school years[\s\S]*?₱125\.00/);
  assert.match(visibleBalance, /Earlier account balance[\s\S]*?₱15\.00/);
  assert.match(visibleBalance, /Confirmed previous balance[\s\S]*?₱20\.00/);
  assert.match(visibleBalance, /Unused payment credit[\s\S]*?₱50\.00/);
  assert.match(balancePanel, /<summary>Term balance context<\/summary>[\s\S]*?already included[\s\S]*?Latest school-year balance · 2026-2027[\s\S]*?₱40\.00[\s\S]*?Current term · Term 2 · 2026-2027[\s\S]*?₱40\.00[\s\S]*?Earlier terms and school years[\s\S]*?₱85\.00/);

  const mismatchedConfirmationLocals = structuredClone(accountLocals);
  Object.assign(mismatchedConfirmationLocals.ledger.terms[0], {
    assessment_id: 202,
    registrar_confirmation_id: 9002,
    paymentClassification: {
      finance_status: 'needs_review', whole_status: 'needs_review', dp_status: 'needs_review',
      assessment_id: 202, registrar_confirmation_id: null, assessed_charge_count: 4,
      whole_tracking_available: 0, installment_tracking_available: 0
    }
  });
  const mismatchedConfirmationHtml = await renderFinanceView('annual-student', mismatchedConfirmationLocals);
  assert.match(mismatchedConfirmationHtml, /Payment status · Entire term:<\/strong> Assessment and confirmation mismatch/);
  assert.match(mismatchedConfirmationHtml, /Earlier historical confirmation recorded/);
  assert.doesNotMatch(mismatchedConfirmationHtml, /Confirmed by registrar/);

  const emptyAssessedAccountLocals = structuredClone(accountLocals);
  emptyAssessedAccountLocals.ledger.terms[0].assessment_id = 202;
  emptyAssessedAccountLocals.ledger.terms[0].paymentClassification = {
    finance_status: 'needs_review', whole_status: 'needs_review', assessment_id: 202,
    registrar_confirmation_id: 9202, assessed_charge_count: 0
  };
  emptyAssessedAccountLocals.ledger.charges = [];
  emptyAssessedAccountLocals.chargeBreakdown = [];
  emptyAssessedAccountLocals.chargeGroups = [];
  const emptyAssessedAccountHtml = await renderFinanceView('annual-student', emptyAssessedAccountLocals);
  const emptyAssessedBreakdown = emptyAssessedAccountHtml.match(/<section class="finance-panel" aria-labelledby="charge-history-title" data-finance-view="overview charges">[\s\S]*?<\/section>/)?.[0] || '';
  assert.match(emptyAssessedAccountHtml, /Payment status · Entire term:<\/strong> Fees not recorded/);
  assert.match(emptyAssessedBreakdown, /No fee details are available for this account/);
  assert.doesNotMatch(emptyAssessedBreakdown, /No school-year fees have been assessed/);

  const unassessedEmptyAccountLocals = structuredClone(accountLocals);
  unassessedEmptyAccountLocals.ledger.terms[0].assessment_id = null;
  unassessedEmptyAccountLocals.ledger.terms[0].paymentClassification.assessment_id = null;
  unassessedEmptyAccountLocals.ledger.charges = [];
  unassessedEmptyAccountLocals.chargeBreakdown = [];
  unassessedEmptyAccountLocals.chargeGroups = [];
  unassessedEmptyAccountLocals.feeBreakdownYears = [];
  unassessedEmptyAccountLocals.annualFeeBalance = '0.00';
  const unassessedEmptyAccountHtml = await renderFinanceView('annual-student', unassessedEmptyAccountLocals);
  const unassessedEmptyBreakdown = unassessedEmptyAccountHtml.match(/<section class="finance-panel" aria-labelledby="charge-history-title" data-finance-view="overview charges">[\s\S]*?<\/section>/)?.[0] || '';
  assert.match(unassessedEmptyAccountHtml, /No school-year fees have been assessed/);
  assert.doesNotMatch(unassessedEmptyBreakdown, /No fee details are available for this account/);
  assert.match(unassessedEmptyAccountHtml, /href="\/finance\/students\/22\/annual\?view=charges&amp;backSchoolYear=2026-2027&amp;backTermId=1#assessment-10">Review assessment<\/a>/,
    'an unassessed selected year links to its assessment section instead of a payment screen');

  const mixedYearAccountLocals = structuredClone(assessedAccountLocals);
  const olderUnassessedTerm = structuredClone(mixedYearAccountLocals.ledger.terms[0]);
  Object.assign(olderUnassessedTerm, {
    annual_enrollment_id: 9, school_year: '2025-2026', grade_level: 'Grade 10', assessment_id: null,
    voucher_review_required: false, term: 'Term 1', annual_term_number: 1,
    paymentClassification: { ...olderUnassessedTerm.paymentClassification, assessment_id: null, finance_status: 'needs_review' }
  });
  mixedYearAccountLocals.ledger.terms.push(olderUnassessedTerm);
  const currentYearHeaderHtml = await renderFinanceView('annual-student', mixedYearAccountLocals);
  assert.match(currentYearHeaderHtml, /href="\/finance\/students\/22\/annual\?view=payments&amp;backSchoolYear=2026-2027&amp;backTermId=1">Record a payment<\/a>/,
    'a missing assessment in an older year does not replace the action for the selected assessed year');
  mixedYearAccountLocals.backHref = '/finance?schoolYear=2025-2026&termId=1';
  const olderYearHeaderHtml = await renderFinanceView('annual-student', mixedYearAccountLocals);
  assert.match(olderYearHeaderHtml, /href="\/finance\/students\/22\/annual\?view=charges&amp;backSchoolYear=2025-2026&amp;backTermId=1#assessment-9">Review assessment<\/a>/,
    'changing the selected year changes the header action to that year’s unassessed annual record');

  const feeBreakdown = accountHtml.match(/<section class="finance-panel" aria-labelledby="charge-history-title" data-finance-view="overview charges">[\s\S]*?<\/section>/)?.[0] || '';
  assert.match(feeBreakdown, /Fee breakdown[\s\S]*?An approved waiver or exemption reduces the assessed fee[\s\S]*?Voucher rates are already reflected in the schedule and are not deducted again/);
  const firstYearStart = accountHtml.indexOf('<details class="finance-fee-school-year"');
  const secondYearStart = accountHtml.indexOf('<details class="finance-fee-school-year"', firstYearStart + 1);
  const latestYearFees = accountHtml.slice(firstYearStart, secondYearStart < 0 ? undefined : secondYearStart);
  const earlierYearFees = accountHtml.slice(secondYearStart < 0 ? accountHtml.length : secondYearStart);
  assert.match(latestYearFees, /2026-2027[\s\S]*?Term subtotal ₱40\.00 due[\s\S]*?Tuition · Whole term[\s\S]*?Assessed fee[\s\S]*?₱40\.00[\s\S]*?Discounts \/ exemptions[\s\S]*?−₱10\.00[\s\S]*?Adjustments[\s\S]*?₱0\.00[\s\S]*?Payments applied[\s\S]*?₱0\.00[\s\S]*?Balance[\s\S]*?₱30\.00 due[\s\S]*?Activity fee · Whole term[\s\S]*?₱10\.00/);
  assert.match(earlierYearFees, /2025-2026[\s\S]*?Earlier tuition · Whole term[\s\S]*?₱100\.00[\s\S]*?₱0\.00[\s\S]*?₱15\.00[\s\S]*?₱85\.00/);
  assert.match(feeBreakdown, /<table[\s\S]*?<th scope="col">Fee \/ installment/);
  assert.doesNotMatch(feeBreakdown, /<form\b|name="_csrf"/, 'overview shows the breakdown without edit forms');
  assert.equal((feeBreakdown.match(/class="finance-fee-term-group"/g) || []).length, 2);
  assert.doesNotMatch(feeBreakdown, /<details class="finance-fee-term-group" open/,
    'Finance term details are collapsed by default while their balance totals remain in each summary');

  const statementHtml = await renderFinanceView('statement', {
    currentUser: { id: 7, role: 'finance' }, ledger: { ...accountLocals.ledger, feeBreakdownYears: accountLocals.feeBreakdownYears },
    formatFinanceDateTime: () => 'Oct 20, 2026'
  });
  const statementBreakdown = statementHtml.match(/<section class="finance-panel" aria-labelledby="statement-charges-title">[\s\S]*?<\/section>/)?.[0] || '';
  assert.equal((statementBreakdown.match(/class="finance-fee-term-group" open/g) || []).length, 2,
    'the Statement of Account keeps every fee term expanded');
  assert.equal((statementBreakdown.match(/class="finance-fee-shared-headings"/g) || []).length, 2);
  assert.doesNotMatch(statementBreakdown, /<form\b|name="_csrf"/);
  const stylesheet = readFileSync(path.join(__dirname, '../public/css/app.css'), 'utf8');
  assert.match(stylesheet, /\.finance-statement details > :not\(summary\) \{ display: block !important; \}/,
    'printing forces all statement fee disclosures open, even if a user closed one on screen');
  assert.match(stylesheet, /\.finance-statement \.finance-fee-table-accessible-head \{ position: static/);

  const chargesLocals = structuredClone(accountLocals);
  chargesLocals.accountView = 'charges';
  const chargesHtml = await renderFinanceView('annual-student', chargesLocals);
  const chargesBreakdown = chargesHtml.match(/<section class="finance-panel" aria-labelledby="charge-history-title" data-finance-view="overview charges">[\s\S]*?<\/section>/)?.[0] || '';
  assert.match(chargesBreakdown, /<summary>Adjust<\/summary>/);
  assert.match(chargesBreakdown, /class="finance-fee-shared-headings" aria-hidden="true"/);
  assert.match(chargesBreakdown, /<colgroup><col class="finance-fee-breakdown-col--label"><col class="finance-fee-breakdown-col--amount">(?:<col class="finance-fee-breakdown-col--amount">){4}<\/colgroup>/,
    'the shared column header and every term table use the same explicit six-column widths');
  assert.equal((chargesBreakdown.match(/class="finance-fee-shared-headings"/g) || []).length, 2,
    'each school-year breakdown has one compact shared visible set of column headings');
  assert.match(chargesBreakdown, /<details class="finance-fee-term-group"[^>]*>\s*<summary><strong>Term 2<\/strong><span>Term subtotal/,
    'term totals remain visible while their fee detail rows are collapsed');
  assert.match(chargesBreakdown, /data-balance-state="due"><strong>₱30\.00 due/);
  assert.match(chargesBreakdown, /name="_csrf" value="test-csrf-token"/);
  assert.match(chargesBreakdown, /name="idempotencyKey" value="test-adjustment-token"/);
  assert.match(chargesBreakdown, /name="idempotencyKey" value="test-comment-token"/);
  assert.match(stylesheet, /\.finance-fee-breakdown-table \{ width: 100%; min-width: 58rem; table-layout: fixed; \}/);
  assert.match(stylesheet, /\.finance-fee-shared-headings \{[^}]*grid-template-columns: 29% repeat\(5, 14\.2%\)/);
  assert.match(stylesheet, /@media \(max-width: 1100px\) \{\s*\.finance-fee-shared-headings \{ display: none; \}/,
    'mobile card rows use their own labels without an overflowing duplicate shared header');
  assert.match(stylesheet, /@media \(max-width: 700px\) \{\s*\.table-scroll > \.finance-fee-breakdown-table \{ width: 100%; min-width: 0; \}/,
    'mobile fee rows reflow as cards instead of forcing a wide table');

  const pendingReviewLocals = structuredClone(chargesLocals);
  Object.assign(pendingReviewLocals.ledger.terms[0], {
    annual_enrollment_id: 21, intake_status: 'pending', assessment_id: 221, schedule_version: 4,
    paymentClassification: { finance_status: 'needs_review', whole_status: 'needs_review', assessment_id: 221 }
  });
  pendingReviewLocals.financeReadiness.set(21, { status: 'finance_review_required', reviewed: false });
  const pendingReviewHtml = await renderFinanceView('annual-student', pendingReviewLocals);
  assert.match(pendingReviewHtml, /Finance review for pending intake · 2026-2027/);
  assert.match(pendingReviewHtml, /Review assessment/);
  assert.match(pendingReviewHtml, /action="\/finance\/annual\/21\/assessment"/);
  assert.doesNotMatch(pendingReviewHtml, /action="\/finance\/annual\/21\/assessment-preview"/,
    'the normal assessment path opens one reviewed draft without an earlier preview confirmation');
  assert.match(pendingReviewHtml, /this review does not post charges or change payment history/i);
  const completedReviewLocals = structuredClone(pendingReviewLocals);
  completedReviewLocals.financeReadiness.set(21, { status: 'awaiting_down_payment', reviewed: true });
  const completedReviewHtml = await renderFinanceView('annual-student', completedReviewLocals);
  assert.match(completedReviewHtml, /Finance assessment review saved/);
  assert.match(completedReviewHtml, /Record down payment/);
  assert.doesNotMatch(completedReviewHtml, /Finance review for pending intake/);
  const paymentHandoffHtml = await renderFinanceView('annual-student', {
    ...completedReviewLocals, accountView: 'payments', notice: 'assessmentReviewed', paymentValues: null,
    assessmentPaymentHandoff: { annualId: 21, schoolYear: '2026-2027', entryTermNumber: 1,
      status: 'awaiting_down_payment', reviewed: true, downPaymentDue: '875.00', targetChargeId: 81 }
  });
  assert.match(paymentHandoffHtml, /id="assessment-payment-handoff"/);
  assert.match(paymentHandoffHtml, /tuition down payment still due: <strong>₱875\.00/);
  assert.match(paymentHandoffHtml, /<option value="charge:81"[^>]*selected/);
  assert.match(paymentHandoffHtml, /name="amount"[^>]*value=""/,
    'handoff must not invent a received payment amount');
  const readyHandoffLocals = structuredClone(completedReviewLocals);
  readyHandoffLocals.financeReadiness.set(21, { status: 'ready_for_registrar', reviewed: true });
  const readyHandoffHtml = await renderFinanceView('annual-student', {
    ...readyHandoffLocals, accountView: 'payments', paymentValues: null,
    assessmentPaymentHandoff: { annualId: 21, schoolYear: '2026-2027', entryTermNumber: 1,
      status: 'ready_for_registrar', reviewed: true, downPaymentDue: '0.00', targetChargeId: null }
  });
  assert.match(readyHandoffHtml, /The exact entry-term down payment is settled and the Registrar handoff is saved\. Enrollment activation will run on the Finance commit or explicit retry\./);
  assert.doesNotMatch(readyHandoffHtml, /Record down payment/);
  const existingAssessmentPreviewHtml = await renderFinanceView('annual-student', {
    ...pendingReviewLocals,
    preview: { parent: { id: 21, school_year: '2026-2027', grade_level: 'Grade 11', voucher_code: 'ESC' },
      scheduleVersion: 4, existingAssessment: true, scheduleId: 4, lines: [], total: '40.00' }
  });
  assert.match(existingAssessmentPreviewHtml, /Current assessment review/);
  assert.match(existingAssessmentPreviewHtml, /<dialog class="finance-assessment-dialog" open data-assessment-preview-dialog data-annual-id="21"/);
  assert.match(existingAssessmentPreviewHtml, /data-assessment-preview-close>Back to account without confirming/);
  assert.match(existingAssessmentPreviewHtml, /src="\/js\/finance-assessment-preview\.js" defer/);
  assert.match(existingAssessmentPreviewHtml, /already posted; Finance review will keep its charges and payment history unchanged/);
  assert.match(existingAssessmentPreviewHtml, /Confirm Finance review · keep existing charges/);
  assert.doesNotMatch(existingAssessmentPreviewHtml, /Confirm and post annual assessment/);

  const assessmentErrorHtml = await renderFinanceView('annual-student', {
    ...pendingReviewLocals, error: 'The assessment could not be prepared.',
    preview: { parent: { id: 21, school_year: '2026-2027', grade_level: 'Grade 11', voucher_code: 'ESC' },
      scheduleVersion: 4, existingAssessment: false, scheduleId: 4, lines: [], total: '40.00' }
  });
  const assessmentDialogHtml = assessmentErrorHtml.match(/<dialog class="finance-assessment-dialog"[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(assessmentDialogHtml, 'the assessment preview remains in its dialog during recoverable errors');
  assert.match(assessmentDialogHtml, /data-assessment-preview-error[^>]*>The assessment could not be prepared\./,
    'the recoverable server error is visible inside the open assessment dialog');
  assert.doesNotMatch(assessmentDialogHtml, /<script>/, 'the test message remains escaped by EJS');
  const previewScript = readFileSync(path.join(__dirname, '../public/js/finance-assessment-preview.js'), 'utf8');
  assert.match(previewScript, /if \(previewError\) previewError\.focus\(\); else closeLink\?\.focus\(\);/,
    'the dialog moves focus to a recoverable error when present');

  for (const action of ['adjustments', 'comments']) {
    const recoveryLocals = structuredClone(chargesLocals);
    recoveryLocals.failedAction = { path: `/students/22/annual/charges/83/${action}`, input: {} };
    const recoveryHtml = await renderFinanceView('annual-student', recoveryLocals);
    assert.match(recoveryHtml, /<details class="finance-fee-school-year" open>\s*<summary><strong>2025-2026<\/strong>/,
      `the older school-year section opens when a ${action} submission needs correction`);
    assert.match(recoveryHtml, /<details class="finance-fee-term-group" open>/,
      'the term containing a failed adjustment or comment opens for recovery');
    assert.match(recoveryHtml, action === 'adjustments'
      ? /<details class="finance-fee-adjustment-details" open><summary>Adjust<\/summary>/
      : /<details class="finance-fee-comment-details" open><summary>Add comment<\/summary>/,
      `the matching ${action} disclosure opens along with its school-year section`);
  }

  const reversalRecoveryLocals = structuredClone(chargesLocals);
  reversalRecoveryLocals.ledger.adjustments.push({ adjustment_id: 90, charge_id: 83, amount: '5.00', reason: 'Older adjustment',
    reverses_adjustment_id: null, created_at: new Date('2026-02-01T00:00:00Z'), already_reversed: false });
  reversalRecoveryLocals.tokens['adjustmentReversal:90'] = 'test-reversal-token';
  reversalRecoveryLocals.failedAction = { path: '/students/22/annual/adjustments/90/reverse', input: { reason: '' } };
  const reversalRecoveryHtml = await renderFinanceView('annual-student', reversalRecoveryLocals);
  assert.match(reversalRecoveryHtml, /<details class="finance-fee-school-year" open>\s*<summary><strong>2025-2026<\/strong>/,
    'an adjustment reversal failure opens the matching school-year details');
  assert.match(reversalRecoveryHtml, /<details class="finance-fee-term-group" open>[\s\S]*?<details class="finance-fee-staff-details" open>[\s\S]*?test-reversal-token[\s\S]*?Reversal reason/,
    'an adjustment reversal failure opens Finance fee details and preserves the reversal form');
  assert.match(reversalRecoveryHtml, /action="\/finance\/students\/22\/annual\/adjustments\/90\/reverse"[^>]*data-unsaved-initially-dirty="true"/);
  assert.doesNotMatch(reversalRecoveryHtml, /action="\/finance\/students\/22\/annual\/charges\/83\/adjustments"[^>]*data-unsaved-initially-dirty/,
    'a neighboring fee form with its own reason field stays clean');
  assert.equal((reversalRecoveryHtml.match(/data-unsaved-initially-dirty="true"/g) || []).length, 1,
    'only the exact failed reversal form is marked dirty');

  const archivedLocals = structuredClone(accountLocals);
  archivedLocals.ledger.student.status = 'archived';
  archivedLocals.ledger.payments = [{ payment_id: 501, payment_date: '2026-10-01', amount: '20.00', reference_no: 'OR-501',
    transmittal_reference: '', receipt_issued: true, is_reversed: false, private_remarks: '' }];
  archivedLocals.ledger.events = [{ event_type: 'payment', source_id: 501, event_date: new Date('2026-10-01T05:00:00Z'),
    amount: '20.00', reference_no: 'OR-501' }];
  archivedLocals.ledger.allocationHistory = [{ allocation_id: 701, payment_id: 501, charge_id: 81,
    payment_date: new Date('2026-10-01T05:00:00Z'), reference_no: 'OR-501', is_reversed: 0,
    original_amount: '5.00', remaining_amount: '5.00', released_amount: '0.00', school_year: '2026-2027',
    annual_term_number: 2, term: 'Term 2', line_name: 'Tuition', installment: 'Whole term' }];
  archivedLocals.ledger.adjustments = [{ adjustment_id: 702, charge_id: 81, amount: '-2.00', reason: 'Correction',
    reverses_adjustment_id: null, created_at: new Date('2026-10-02T05:00:00Z'), school_year: '2026-2027',
    annual_term_number: 2, line_name: 'Tuition', installment: 'Whole term' }];
  for (const accountView of ['overview', 'payments', 'charges', 'clearance', 'history']) {
    const archiveViewLocals = structuredClone(archivedLocals);
    archiveViewLocals.accountView = accountView;
    const archivedHtml = await renderFinanceView('annual-student', archiveViewLocals);
    assert.match(archivedHtml, /Archived student financial history is read-only/);
    assert.doesNotMatch(archivedHtml, /<form\b[^>]*method="post"/i, `${accountView} does not offer mutation controls for archived accounts`);
    assert.match(archivedHtml, /Statement of Account/, 'historical statement remains available');
    assert.doesNotMatch(archivedHtml, /Record an annual assessment to add this school year’s fees\.|Review the saved Finance assessment against the historical Registrar confirmation\.|Open the account to check the fees and enrollment confirmation\.|Check the fee assessment and enrollment confirmation\./,
      `${accountView} does not show action guidance for an archived account`);
    if (accountView === 'overview') assert.doesNotMatch(archivedHtml, />Record a payment<\/a>/);
    if (accountView === 'payments') assert.match(archivedHtml, /Payment records and applications are available in History/);
    if (accountView === 'history') assert.match(archivedHtml, /Payment #501/);
  }
  const archivedAssessmentLocals = structuredClone(archivedLocals);
  Object.assign(archivedAssessmentLocals.ledger.terms[0], {
    assessment_id: 202,
    registrar_confirmation_id: 9002,
    paymentClassification: {
      finance_status: 'needs_review', whole_status: 'needs_review', assessment_id: 202,
      registrar_confirmation_id: null, assessed_charge_count: 4,
      whole_tracking_available: 0, installment_tracking_available: 0
    }
  });
  const archivedAssessmentHtml = await renderFinanceView('annual-student', archivedAssessmentLocals);
  assert.match(archivedAssessmentHtml, /Payment status · Entire term:<\/strong> Assessment and confirmation mismatch/);
  assert.match(archivedAssessmentHtml, /Earlier historical confirmation recorded/);
  assert.doesNotMatch(archivedAssessmentHtml, /Review the saved Finance assessment against the historical Registrar confirmation\./);
  assert.match(archivedAssessmentHtml, /Archived student financial history is read-only/);
  const transferredLocals = structuredClone(accountLocals);
  transferredLocals.accountView = 'clearance';
  transferredLocals.ledger.terms[0].enrollment_status = 'transferred';
  transferredLocals.ledger.terms[0].assessment_id = 40;
  transferredLocals.ledger.terms[0].schedule_version = 2;
  transferredLocals.tokens.clearance = 'transferred-clearance-token';
  const transferredClearanceHtml = await renderFinanceView('annual-student', transferredLocals);
  assert.match(transferredClearanceHtml, /action="\/finance\/annual\/terms\/81\/clearance\?view=clearance"/,
    'stopped or transferred active students retain the existing term finance clearance action');

  const zeroLocals = structuredClone(accountLocals);
  zeroLocals.ledger.summary = {
    annualBalanceSchoolYear: '2026-2027', annualBalance: '0.00', allYearsAnnualBalance: '0.00',
    annualWaivedAmount: '0.00', unattributedLegacyBalance: '0.00', openingLiabilityDue: '0.00',
    totalBalance: '0.00', currentTermOutstanding: '0.00', priorTermYearDebt: '0.00', availableCredit: '0.00'
  };
  zeroLocals.annualFeeBalance = '0.00';
  zeroLocals.hasEarlierAccountBalance = false;
  zeroLocals.hasPreviouslyConfirmedBalance = false;
  zeroLocals.chargeBreakdown = [];
  zeroLocals.chargeGroups = [];
  const zeroAccountHtml = await renderFinanceView('annual-student', zeroLocals);
  const zeroPanel = zeroAccountHtml.match(/<section class="finance-panel" aria-labelledby="annual-balance-heading"[\s\S]*?<\/section>/)?.[0] || '';
  const visibleZeroBalance = zeroPanel.split('<details class="finance-balance-summary-details"')[0];
  assert.match(visibleZeroBalance, /Account balance[\s\S]*?₱<strong>0\.00<\/strong>/);
  assert.doesNotMatch(visibleZeroBalance, /<dt>Unused payment credit<\/dt>/);
  assert.doesNotMatch(zeroPanel, /<details class="finance-balance-summary-details" open/);
  const zeroBreakdown = zeroAccountHtml.match(/<section class="finance-panel" aria-labelledby="charge-history-title" data-finance-view="overview charges">[\s\S]*?<\/section>/)?.[0] || '';
  assert.match(zeroBreakdown, /No school-year fees have been assessed/);
  assert.doesNotMatch(zeroBreakdown, /Latest assessed school year ·/,
    'an account without assessed fees does not imply a settled latest-year balance');

  const settledLocals = structuredClone(accountLocals);
  settledLocals.ledger.charges = [{ ...accountLocals.ledger.charges[0], amount: '40.00', waived_amount: '0.00', allocated: '40.00', remaining_due: '0.00' }];
  const settledProjection = createStatementProjection(settledLocals.ledger);
  settledLocals.chargeBreakdown = settledProjection.charges;
  settledLocals.chargeGroups = settledProjection.chargeGroups;
  settledLocals.feeBreakdownYears = settledProjection.feeBreakdownYears;
  const settledHtml = await renderFinanceView('annual-student', settledLocals);
  const settledBreakdown = settledHtml.match(/<section class="finance-panel" aria-labelledby="charge-history-title" data-finance-view="overview charges">[\s\S]*?<\/section>/)?.[0] || '';
  assert.doesNotMatch(settledBreakdown, /No school-year fees have been assessed/);
  assert.match(settledBreakdown, /data-label="Balance"><strong>₱0\.00<\/strong>/, 'assessed fees remain visible when fully paid');
  assert.match(settledBreakdown, /<span class="finance-fee-status finance-fee-status--settled">Fully paid<\/span>/, 'the fee status distinguishes payment completion from a zero configured amount');

  const noCurrentTermLocals = structuredClone(zeroLocals);
  noCurrentTermLocals.ledger.terms[0].is_current = '0';
  const noCurrentTermHtml = await renderFinanceView('annual-student', noCurrentTermLocals);
  const noCurrentTermPanel = noCurrentTermHtml.match(/<section class="finance-panel" aria-labelledby="annual-balance-heading"[\s\S]*?<\/section>/)?.[0] || '';
  const visibleNoCurrentTermBalance = noCurrentTermPanel.split('<details class="finance-balance-summary-details"')[0];
  assert.doesNotMatch(noCurrentTermPanel, /Current term ·/);

  const paymentDetails = accountHtml.match(/<section class="finance-payment-wizard__panel" data-payment-step="details"[\s\S]*?<\/section>/)?.[0] || '';
  const paymentAllocations = accountHtml.match(/<section class="finance-payment-wizard__panel" data-payment-step="allocations"[\s\S]*?<\/section>/)?.[0] || '';
  assert.match(accountHtml, /data-payment-step="details"[\s\S]*?<\/section>\s*<section class="finance-payment-wizard__panel" data-payment-step="allocations"/);
  assert.match(paymentDetails, /name="amount"[^>]*required/);
  assert.match(paymentDetails, /name="referenceNo"[^>]*pattern="\.\*\\S\.\*"[^>]*required/,
    'the payment wizard blocks whitespace-only receipt/reference values before moving to the allocation step');
  assert.match(paymentDetails, /<details class="finance-payment-optional-details"\s*>[\s\S]*name="transmittalReference"[\s\S]*name="privateRemarks"/);
  assert.match(paymentDetails, /Optional transmittal reference and private note/);
  assert.match(paymentAllocations, /Suggest oldest balances/);
  const allocationSuggestionPosition = paymentAllocations.indexOf('class="finance-allocation-suggestion"');
  const allocationRowsPosition = paymentAllocations.indexOf('data-allocation-rows');
  const allocationEditorActionsPosition = paymentAllocations.indexOf('finance-allocation-editor-actions');
  const allocationCreditPosition = paymentAllocations.indexOf('finance-allocation-credit-option');
  const allocationReviewPosition = paymentAllocations.indexOf('finance-allocation-final-actions');
  assert.ok(allocationSuggestionPosition >= 0 && allocationSuggestionPosition < allocationRowsPosition,
    'the existing suggestion control appears before the manual allocation rows');
  assert.ok(allocationRowsPosition < allocationEditorActionsPosition && allocationEditorActionsPosition < allocationCreditPosition
    && allocationCreditPosition < allocationReviewPosition,
  'manual edits, the unused-credit alternative, and review controls remain visibly separate and ordered');
  assert.match(paymentAllocations, /This fills the allocation rows below in the existing oldest-balance order and replaces their current values/);
  assert.match(paymentAllocations, /name="allocationMode" value="credit">Leave full amount as unused credit/);
  assert.match(paymentAllocations, /Any amount not assigned stays as unused payment credit for later use/);
  assert.match(paymentAllocations, /Amount for this fee or balance \(PHP\)/);
  assert.match(paymentAllocations, /Choose a fee or confirmed previous balance[\s\S]*?fees, terms, or school years/);
  assert.match(paymentAllocations, /<details class="finance-allocation-extra-details"[^>]*data-allocation-extra-details[\s\S]*?<summary>More fees or balances<\/summary>/);
  assert.match(paymentAllocations, /name="allocationTarget"/);
  assert.doesNotMatch(paymentDetails + paymentAllocations, /\shidden(?:\s|>)/, 'both steps stay available without JavaScript');
  assert.match(accountHtml, /src="\/js\/finance-payment-wizard\.js"/);

  const paymentHistoryLocals = structuredClone(accountLocals);
  paymentHistoryLocals.accountView = 'history';
  paymentHistoryLocals.ledger.events = [{ event_type: 'payment', source_id: 501, event_date: new Date('2026-10-01T05:00:00Z'),
    amount: '5000.00', reference_no: 'PAY-501' }];
  paymentHistoryLocals.ledger.paymentPurposeHistory = {
    payments: [{ payment_id: 501, amount: '5000.00', reference_no: 'PAY-501', is_reversed: false,
      current_available_credit: '1000.00', allocations: [{ purpose: '2026-2027 · Grade 11 · Term 2 · Tuition · Prelim',
        original_amount: '4000.00', current_amount: '4000.00', released_amount: '0.00', current_fee_balance: '1250.00' }] }],
    earlier_payments: []
  };
  const paymentHistoryHtml = await renderFinanceView('annual-student', paymentHistoryLocals);
  const paymentHistoryPanel = paymentHistoryHtml.match(/<section class="finance-panel" aria-labelledby="payment-reversal-title"[\s\S]*?<\/section>/)?.[0] || '';
  assert.match(paymentHistoryPanel, /Payment history and purposes[\s\S]*?Payment #501 · total ₱5,000\.00/);
  assert.match(paymentHistoryPanel, /2026-2027 · Grade 11 · Term 2 · Tuition · Prelim/);
  assert.match(paymentHistoryPanel, /Current fee balance[\s\S]*?₱1,250\.00/);
  assert.match(paymentHistoryPanel, /Unused credit currently available:<\/strong> ₱1,000\.00/,
    'payment history accounts for the total even when part of it is applied');
  assert.match(paymentHistoryPanel, /href="\/finance\/students\/22\/annual\/payments\/501\/confirmation">Open printable payment confirmation/);

  const recoveredPaymentLocals = structuredClone(accountLocals);
  recoveredPaymentLocals.accountView = 'payments';
  recoveredPaymentLocals.error = 'Payment date is invalid.';
  recoveredPaymentLocals.paymentValues = { amount: '25.00', transmittalReference: 'TR-3', privateRemarks: 'Recovered note' };
  const recoveredPaymentHtml = await renderFinanceView('annual-student', recoveredPaymentLocals);
  assert.match(recoveredPaymentHtml, /<details class="finance-payment-optional-details" open\s*>/,
    'optional payment details reopen when recovery values need correction');
  assert.match(recoveredPaymentHtml, /value="TR-3"/);
  assert.match(recoveredPaymentHtml, /Recovered note/);

  const overviewHtml = await renderFinanceView('overview', {
    currentUser: null,
    overview: {
      schoolYears: ['2026-2027'], selectedSchoolYear: '2026-2027',
      availableTerms: [{ academicTermId: 41, term: 'Term 1' }], selectedTermId: 41,
      selectedTerm: { term: 'Term 1' }, selectedInstallment: 'whole',
      gradeLevels: ['Grade 11'], sections: [{ id: 9, name: 'STEM A' }], voucherCodes: ['ESC'],
      selectedGrade: '', selectedSectionId: '', selectedVoucher: '', totalEligible: 2,
      needsSchoolYearSelection: false, needsTermSelection: false,
      statusCounts: [
        { status: 'unpaid', label: 'Unpaid', count: 1 },
        { status: 'needs_review', label: 'Payment status unavailable', count: 2 }
      ],
      queueCounts: { departureReview: 0, documentClearance: 0, savedReviews: 0 }
    }
  });
  assert.match(overviewHtml, /Find a student account or review payment status for a term/);
  assert.match(overviewHtml, /<form class="finance-overview-search" method="get" action="\/finance" role="search"[\s\S]*?name="search" maxlength="100"[\s\S]*?<button class="button button--primary" type="submit">Find student<\/button>/);
  assert.match(overviewHtml, /Student name, number, or LRN/);
  assert.match(overviewHtml, /aria-describedby="finance-overview-search-help"/);
  assert.match(overviewHtml, /Use the full LRN for a more precise match/);
  assert.match(overviewHtml, /href="\/finance\?schoolYear=2026-2027&amp;termId=41&amp;installment=whole&amp;financeStatus=unpaid/,
    'term-status shortcuts continue into the filtered student-account list');
  assert.match(overviewHtml, /aria-label="Open 2 Payment status unavailable student accounts for Term 1, 2026-2027, Entire term"/);
  assert.match(overviewHtml, /href="\/finance\?schoolYear=2026-2027&amp;termId=41&amp;installment=whole&amp;financeStatus=needs_review"[^>]*aria-label="Open 2 Payment status unavailable student accounts/,
    'the plain-language overview card keeps its needs_review filtered-account link');
  const mobileOverviewCss = readFileSync(path.join(__dirname, '../public/css/app.css'), 'utf8');
  assert.match(mobileOverviewCss, /@media \(max-width: 380px\)[\s\S]*?\.finance-payment-status--needs_review \{ grid-column: 1 \/ -1; \}/,
    'the unavailable-status card gets enough width to keep its label intact on narrow phones');
});

test('finance disclosures keep report, schedule, and zero-charge departure details available', async () => {
  const reportHtml = await renderFinanceView('reports', {
    currentUser: null,
    error: null,
    filters: { view: 'term-balances', fromDate: '2026-10-01', toDate: '2026-10-31' },
    today: '2026-10-04', weekStart: '2026-09-28', monthStart: '2026-10-01',
    report: {
      fromDate: '2026-10-01', toDate: '2026-10-31',
      collectionSummary: { distinct_payers: 0, valid_collection_amount: '0.00', payment_count: 0 },
      dailyCollections: [], reversalSummary: { distinct_payers: 0, reversal_count: 0, corrected_record_amount: '0.00' },
      reversals: [], allocationSummary: { distinct_payers: 0, target_allocated_amount: '0.00' }, allocationContexts: [],
      termProgress: [
        { school_year: '2026-2027', annual_term_number: 1, term: 'Term 1', grade_level: 'Grade 11',
          section_name: 'ABM A', strand: 'ABM', voucher_code: 'ESC', applicable_enrollments: 4,
          enrolled_students: 4, paid_or_waived_students: 3, waived_students: 1, outstanding_amount: '0.01', waived_amount: '2500.00' },
        { school_year: '2026-2027', annual_term_number: 1, term: 'Term 1', grade_level: 'Grade 12',
          section_name: 'ABM B', strand: 'ABM', voucher_code: 'PUB', applicable_enrollments: 2,
          enrolled_students: 2, paid_or_waived_students: 1, waived_students: 0, outstanding_amount: '500.00', waived_amount: '0.00' }
      ]
    }
  });
  assert.match(reportHtml, /Current snapshot across all recorded annual placements/);
  assert.match(reportHtml, /not limited by the payment date range/);
  assert.match(reportHtml, /2026-2027 · Term 1/);
  assert.match(reportHtml, /2 grade, section, and voucher breakdowns/);
  assert.doesNotMatch(reportHtml, /Term 1 \(Term 1\)/);
  assert.match(reportHtml, /₱0\.01/);
  assert.match(reportHtml, /₱2,500\.00/);
  assert.doesNotMatch(reportHtml, /<details class="finance-term-progress-group" open/);
  assert.match(reportHtml, /aria-current="page">Term balances<\/a>/);
  const tabsIndex = reportHtml.indexOf('<nav class="finance-report-tabs"');
  const controlsIndex = reportHtml.indexOf('<section class="finance-panel finance-report-controls"');
  const formIndex = reportHtml.indexOf('<form class="finance-report-date-form"');
  const quickDateIndex = reportHtml.indexOf('<nav class="finance-report-quick-dates"');
  assert.ok(tabsIndex >= 0 && tabsIndex < controlsIndex, 'report tabs precede the grouped date controls');
  assert.ok(controlsIndex < formIndex && formIndex < quickDateIndex, 'date submission and shortcuts share one controls panel');
  assert.match(reportHtml, /name="view" value="term-balances"/);
  assert.match(reportHtml, /href="\/finance\/reports\?view=term-balances&amp;fromDate=2026-09-28&amp;toDate=2026-10-04">This week/);
  assert.match(reportHtml, /href="\/finance\/reports\?view=collections[^\"]*">Payments received<\/a>/);
  assert.match(reportHtml, /href="\/finance\/reports\?view=allocations[^\"]*">Payments applied<\/a>/);
  assert.doesNotMatch(reportHtml, />Collections<\/a>|>Allocations<\/a>/);
  const appCss = readFileSync(path.join(__dirname, '../public/css/app.css'), 'utf8');
  assert.match(appCss, /\.finance-reports-page \.finance-report-tabs\s*\{/);
  assert.match(appCss, /\.finance-report-date-form\s*\{/);
  assert.match(appCss, /\.finance-report-quick-dates\s*\{/);

  const scheduleTuitionLines = [1, 2, 3].flatMap((termNumber) => ['DP', 'Prelim', 'Midterm', 'Finals'].map((installment) => ({
    isRequiredTuition: true, termNumber: String(termNumber), feeCategory: 'tuition', lineName: 'Tuition', installment,
    amount: '0.00', isOptional: false
  })));
  const scheduleHtml = await renderFinanceView('schedules', {
    currentUser: null, csrfToken: 'csrf-token', idempotencyKey: '41111111-1111-4111-8111-111111111111',
    error: null, notice: null,
    scheduleForm: {
      schoolYear: '2026-2027', gradeLevel: 'Grade 11', voucherCode: 'ESC',
      lines: scheduleTuitionLines
    },
    scheduleContext: {
      schoolYear: '2026-2027', gradeLevel: 'Grade 11', voucherCode: 'ESC',
      voucherCodes: ['PUB', 'ESC', 'NV'], voucherCounts: { PUB: 1, ESC: 2, NV: 0 },
      schoolYears: ['2026-2027'], grades: ['Grade 11', 'Grade 12'],
      activeSchedule: { id: 2, version_no: 2, lines: [{ term_number: 2, line_name: 'Current fee', installment: 'Prelim', amount: '20.00', is_optional: 0 }] }
    },
    schedules: [
      { id: 1, school_year: '2026-2027', grade_level: 'Grade 11', voucher_code: 'ESC', version_no: 1, status: 'retired', line_id: 1, term_number: 1, line_name: 'Old fee', installment: 'Finals', fee_category: 'tuition', amount: '10.00' },
      { id: 2, school_year: '2026-2027', grade_level: 'Grade 11', voucher_code: 'ESC', version_no: 2, status: 'active', line_id: 2, term_number: 2, line_name: 'Current fee', installment: 'Prelim', fee_category: 'tuition', amount: '20.00' }
    ]
  });
  assert.match(scheduleHtml, /<dialog id="schedule-editor-dialog" class="finance-schedule-dialog" open/,
    'without JavaScript, the schedule editor remains visible as an inline form');
  assert.match(scheduleHtml, /aria-current="page">ESC<span>2 saved versions across all years and grades<\/span><\/a>/);
  assert.match(scheduleHtml, /Current approved amounts/);
  assert.match(scheduleHtml, /Active version 2/);
  assert.match(scheduleHtml, /Previous versions · 2026-2027 · Grade 11 · ESC/);
  assert.match(scheduleHtml, /<h2 id="schedule-create-title">Create or revise this schedule<\/h2>/);
  assert.match(scheduleHtml, /Fee lines for 2026-2027 Grade 11 ESC version 1/);
  assert.equal((scheduleHtml.match(/data-schedule-term="[123]"/g) || []).length, 3);
  assert.match(scheduleHtml, /data-schedule-term="1" open/);
  assert.match(scheduleHtml, /data-schedule-term="2"/);
  assert.match(scheduleHtml, /data-schedule-term="3"/);
  assert.doesNotMatch(scheduleHtml, /name="finance-schedule-term"/);
  assert.equal((scheduleHtml.match(/data-required-tuition-line/g) || []).length, 12);
  assert.equal((scheduleHtml.match(/name="lineAmount"/g) || []).length, 13); // 12 tuition inputs and one blank fee-row template input
  assert.match(scheduleHtml, /Term 1 tuition DP amount in PHP/);
  assert.match(scheduleHtml, /Term 3 tuition Finals amount in PHP/);
  const renderedTuitionOrder = [...scheduleHtml.matchAll(/aria-label="Term ([123]) tuition (DP|Prelim|Midterm|Finals) amount in PHP"/g)]
    .map(([, term, installment]) => `${term}:${installment}`);
  assert.deepEqual(renderedTuitionOrder, [1, 2, 3].flatMap((term) => ['DP', 'Prelim', 'Midterm', 'Finals'].map((installment) => `${term}:${installment}`)));
  assert.match(scheduleHtml, /<details class="finance-schedule-additional"\s*>/);
  assert.match(scheduleHtml, /<summary><strong>Additional fee lines<\/strong>/);
  assert.match(scheduleHtml, /data-label="Fee name"/);
  assert.match(scheduleHtml, /data-finance-line-template[\s\S]*?data-label="Fee name"/);

  const departureHtml = await renderFinanceView('departures', {
    currentUser: null, csrfToken: 'csrf-token', error: null, notice: null,
    departures: [{
      departure_case_id: 71, student_name: 'Ari Kim', student_no: 'S-22', school_year: '2026-2027',
      grade_level: 'Grade 11', departure_type: 'dropped', effective_date: '2026-10-01',
      reason: 'Registrar record reason.', idempotencyKey: '41111111-1111-4111-8111-111111111111',
      terms: [{ enrollment_id: 82, annual_term_number: 2, academic_activity_review_required: true, charges: [] }]
    }]
  });
  assert.match(departureHtml, /<h1>Departure fee reviews<\/h1>/);
  assert.match(departureHtml, /Finance reviews the recorded case, effective date, fees, and balances/);
  const departureSummary = departureHtml.match(/<details class="finance-departure-case"\s*>\s*<summary>([\s\S]*?)<\/summary>/)?.[1] || '';
  assert.match(departureSummary, /1 affected terms · 0 fees to review/);
  assert.doesNotMatch(departureSummary, /Registrar record reason/);
  assert.match(departureHtml, /No annual charges are linked to this placement/);
  assert.match(departureHtml, /Academic activity exists; verify grade and schedule history separately/);
  assert.match(departureHtml, /name="reason"[^>]*required/);
  assert.match(departureHtml, /name="_csrf" value="csrf-token"/);
  assert.match(departureHtml, /name="idempotencyKey" value="41111111-1111-4111-8111-111111111111"/);
  assert.match(departureHtml, /Review departure summary/);
  assert.doesNotMatch(departureHtml, /<fieldset/);

  const recoveredDepartureHtml = await renderFinanceView('departures', {
    currentUser: null, csrfToken: 'csrf-token', error: 'Review corrections need attention.', notice: null,
    failedAction: { path: '/departure-cases/71/review', input: {
      reason: 'Keep typed review reason.', adjustments: [{ chargeId: '301', amount: '-1.25', reason: 'Correct the saved fee.' }]
    } },
    departures: [{
      departure_case_id: 71, student_name: 'Ari Kim', student_no: 'S-22', school_year: '2026-2027',
      grade_level: 'Grade 11', departure_type: 'dropped', effective_date: '2026-10-01',
      reason: 'Registrar record reason.', idempotencyKey: '41111111-1111-4111-8111-111111111111',
      terms: [{ enrollment_id: 82, annual_term_number: 2, academic_activity_review_required: false, charges: [
        { charge_id: 301, line_name: 'Tuition', installment: 'DP', amount_due: '25.50' },
        { charge_id: 302, line_name: 'Activity fee', installment: 'Whole term', amount_due: '10.00' }
      ] }]
    }]
  });
  assert.match(recoveredDepartureHtml, /<details class="finance-departure-term"\s*>\s*<summary><strong>Term 2<\/strong><span>2 fees · ₱35\.50 due/);
  assert.doesNotMatch(recoveredDepartureHtml, /name="departureChargeId"|name="departureAdjustmentAmount"|name="departureAdjustmentReason"/,
    'the departure queue opens a reviewed Finance draft instead of exposing direct charge-adjustment controls');
  assert.match(recoveredDepartureHtml, /Review departure summary/);
});

test('schedule validation reopens the form with submitted fee lines and idempotency key', async () => {
  const calls = [];
  const annualFinanceService = {
    async listRoster() { return { rows: [], options: { schoolYears: [], terms: [], sections: [] } }; },
    async listSchedules() { return []; },
    async createSchedule(actorId, input) {
      calls.push({ actorId, input });
      throw new AnnualFinanceError('Schedule amount is invalid.');
    }
  };
  const idempotencyKey = '41111111-1111-4111-8111-111111111111';
  const tuitionInstallments = ['DP', 'Prelim', 'Midterm', 'Finals'];
  const requiredTuitionLines = [1, 2, 3].flatMap((termNumber) => tuitionInstallments.map((installment) => ({
    termNumber: String(termNumber), feeCategory: 'tuition', lineName: 'Tuition', installment,
    lineAmount: termNumber === 1 && installment === 'DP' ? '100.00' : '0.00'
  })));
  const router = createFinanceRouter({ annualFinanceService });
  const schedulePost = router.stack.find((layer) => layer.route?.path === '/schedules' && layer.route.methods.post)?.route.stack[0].handle;
  assert.equal(typeof schedulePost, 'function');
  const req = {
    authUser: { id: 7 },
    query: { schoolYear: '2026-2027', gradeLevel: 'Grade 11', voucherCode: 'ESC' },
    session: { csrfToken: 'csrf-for-schedule-test' },
    body: {
      _csrf: 'csrf-for-schedule-test', idempotencyKey,
      schoolYear: '2026-2027', gradeLevel: 'Grade 11', voucherCode: 'ESC',
      termNumber: [...requiredTuitionLines.map((line) => line.termNumber), '3'],
      feeCategory: [...requiredTuitionLines.map((line) => line.feeCategory), 'activity'],
      lineName: [...requiredTuitionLines.map((line) => line.lineName), 'Activity <fees>'],
      installment: [...requiredTuitionLines.map((line) => line.installment), 'Event'],
      lineAmount: [...requiredTuitionLines.map((line) => line.lineAmount), '30.00'], optionalIndex: ['12']
    }
  };
  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    render(view, locals) { this.view = view; this.locals = locals; return this; },
    redirect(code, location) { this.redirectCode = code; this.location = location; return this; }
  };
  await schedulePost(req, response);
  assert.equal(response.statusCode, 400);
  assert.equal(response.view, 'finance/schedules');
  const html = await renderFinanceView('schedules', response.locals);
  assert.match(html, /<dialog id="schedule-editor-dialog" class="finance-schedule-dialog" open/,
    'validation errors keep the form visible and preserve submitted values without JavaScript');
  assert.match(html, /name="schoolYear"[^>]*value="2026-2027"/);
  assert.match(html, /name="idempotencyKey" value="41111111-1111-4111-8111-111111111111"/);
  assert.match(html, /value="Activity &lt;fees&gt;"/);
  assert.match(html, /<details class="finance-schedule-additional" open>/);
  const submittedTuitionOrder = [...html.matchAll(/aria-label="Term ([123]) tuition (DP|Prelim|Midterm|Finals) amount in PHP"/g)]
    .map(([, term, installment]) => `${term}:${installment}`);
  assert.deepEqual(submittedTuitionOrder, [1, 2, 3].flatMap((term) => ['DP', 'Prelim', 'Midterm', 'Finals'].map((installment) => `${term}:${installment}`)));
  assert.match(html, /name="optionalIndex" value="12" checked/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].actorId, 7);
  assert.equal(calls[0].input.idempotencyKey, idempotencyKey);
  assert.equal(calls[0].input.lines.length, 13);
  assert.equal(calls[0].input.lines[12].isOptional, true);
});

test('pending school e-form prints labeled copies with saved subjects and no credentials or fabricated confirmation', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '../views/records/annual-intake-pending-form.ejs'), {
    title: 'Pending e-form',
    record: {
      parent: { annual_enrollment_id: 41, intake_kind: 'transferee', entry_term_number: 2,
        first_name: 'Ari <Learner>', middle_name: null, last_name: 'Santos', suffix: null,
        student_no: 'S-41', lrn: '012345678901', school_year: '2026-2027', grade_level: 'Grade 11', voucher_code: 'ESC' },
      terms: [{ annual_term_number: 2, term: 'Second Semester', section_name: '11 Mahogany', cluster: 'Tech-Pro',
        strand: 'ICT Support', adviser: 'A. Teacher', modality: 'distance' }],
      subjects: [{ annual_term_number: 2, subject_code: 'ENG-1', subject_name: 'English', schedules: [
        { day_of_week: 'Monday', schedule_start_time: '08:00', schedule_end_time: '09:00', room: 'Room 1' },
        { day_of_week: 'Wednesday', schedule_start_time: '10:00', schedule_end_time: '11:00', room: 'Room 2' }
      ] }]
    }
  });
  assert.equal((html.match(/Registrar Copy/g) || []).length, 3, 'copy title, section label, and receipt continuation context are explicit');
  assert.equal((html.match(/Finance Copy/g) || []).length, 3);
  assert.equal((html.match(/Student Copy/g) || []).length, 3);
  assert.equal((html.match(/Student number: S-41/g) || []).length, 3, 'receipt table identifies its student on each copy and continuation');
  assert.equal((html.match(/For Finance \/ enrollment not yet confirmed/g) || []).length, 3);
  assert.match(html, /Ari &lt;Learner&gt;/);
  assert.match(html, /012345678901/);
  assert.match(html, /S-41/);
  assert.match(html, /Second Semester/);
  assert.match(html, /11 Mahogany/);
  assert.match(html, /Tech-Pro/);
  assert.match(html, /ICT Support/);
  assert.match(html, /A\. Teacher/);
  assert.match(html, /distance/);
  assert.equal((html.match(/ENG-1/g) || []).length, 6, 'two saved schedule slots appear on each of the three copies');
  assert.match(html, /School uniform/);
  assert.match(html, /PE uniform/);
  assert.match(html, /School ID/);
  assert.match(html, /Modules/);
  assert.match(html, /payment does not confirm item issuance/i);
  assert.match(html, /Enrolled stamp \/ final Registrar action/);
  assert.doesNotMatch(html, /temporary password|credentials|password hash/i);
  assert.doesNotMatch(html, /data-fee-submit|assessmentId|optionalLineId/);
});
