const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const bcrypt = require('bcrypt');
const { createApp } = require('../src/app');
const { buildNavigation } = require('../src/middleware/navigation');

const passwordHash = bcrypt.hashSync('Correct-Horse-Battery-12', 4);
const environment = {
  nodeEnv: 'development',
  devPasswordOnlyLogin: true,
  sessionSecret: 'navigation-test-session-secret'
};

function createAuthPool(role) {
  const user = {
    id: 7,
    email: `${role}@example.edu`,
    password_hash: passwordHash,
    role,
    is_active: true,
    updated_at_fingerprint: ''
  };
  const getPool = async () => ({
    request() {
      const values = {};
      return {
        input(name, _type, value) { values[name] = value; return this; },
        async query(statement) {
          if (statement.includes('UPDATE users SET auth_session_version')) {
            user.auth_session_version = values.authSessionVersion;
            return { affectedRows: 1, rowsAffected: [1] };
          }
          if (statement.includes('WHERE email = @email')) return { recordset: [user] };
          if (statement.includes('WHERE id = @userId')) return { recordset: [{ ...user }] };
          throw new Error(`Unexpected auth query: ${statement}`);
        }
      };
    }
  });
  getPool.user = user;
  return getPool;
}

function emptyMasterlist() {
  return {
    filters: { schoolYear: '2026-2027', gradeLevel: '', voucherCode: '', search: '', section: '', placementTerm: 1, page: 1 },
    options: { schoolYears: ['2026-2027'], grades: [], sections: [], placementTerms: [1, 2, 3] },
    termColumns: { 1: [], 2: [], 3: [] },
    counts: Object.fromEntries([1, 2, 3].map((term) => [term, {
      fullyPaid: 0, partiallyPaid: 0, unpaid: 0, noPaymentRequired: 0, unavailable: 0, notApplicable: 0
    }])),
    totalRecords: 0, rows: [],
    pagination: { page: 1, pageSize: 20, totalRecords: 0, totalPages: 1, from: 0, to: 0 }
  };
}

function services({ ownStudentRecords = null, financeMasterlistService = null } = {}) {
  return {
    preEnrollmentService: {
      async list() {
        return { rows: [], filters: { search: '', schoolYear: '', status: '' },
          pagination: { page: 1, pageSize: 20, totalRecords: 0, totalPages: 1, from: 0, to: 0 } };
      }
    },
    teacherGradeSubmissionService: {
      async listTeacherAssignments() { return []; }
    },
    adminService: {
      async listAccounts(filters = {}) {
        return {
          users: [],
          filters: { category: filters.category || 'students', role: filters.role || '', status: filters.status || 'all', searchTerm: filters.search || '' },
          pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1, from: 0, to: 0 }
        };
      },
      async listAuditLogs(filters = {}) {
        return { events: [], filters: { category: filters.category || 'all', searchTerm: filters.search || '' }, pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1, from: 0, to: 0 } };
      },
      async getDashboardSummary() {
        return {
          active_user_count: 4,
          inactive_user_count: 1,
          active_student_count: 3,
          archived_student_count: 0,
          documents_awaiting_review_count: 2
        };
      }
    },
    studentRecordsService: {
      async listWorkspace() { return { students: [], terms: [], sections: [], searchTerm: '', academicTermId: null }; },
      async getRegistrarDashboardSummary() { return null; },
      async getStudent(id) {
        return { student: { id, student_no: 'S-22', first_name: 'Alex', last_name: 'Kim', status: 'active' }, terms: [], sections: [], enrollments: [] };
      },
      async getOwnStudentRecord() { return ownStudentRecords; }
    },
    registrarDashboardService: {
      async getDashboard() {
        return {
          configuredTerms: [], schoolYears: [], schoolYearTerms: [], selectedSchoolYear: '', selectedTerm: null,
          activeEnrolledCount: null, pendingActivationCount: 0, departedCount: 0, droppedCount: 0, transferredCount: 0,
          everFinalizedCount: 0, termCounts: [], needsTermSelection: true
        };
      }
    },
    academicRecordsService: {
      async listSubjects() { return []; },
      async getStudentAcademicRecord(id) {
        return { student: { id, student_no: 'S-22', first_name: 'Alex', last_name: 'Kim', status: 'active' }, enrollments: [], subjects: [] };
      },
      async getOwnGrades() { return []; }
    },
    financeService: {
      async searchStudents(searchTerm) { return { students: [], searchTerm }; },
      async getDashboardSummary() { return { account_count: 0, accounts_due_count: 0, accounts_settled_count: 0, accounts_credit_count: 0, charge_count: 0, payment_count: 0 }; },
      async getOwnStudentAccount() { return { account: null, transactions: [] }; },
      async getStudentAccount() {
        return {
          student: { student_id: 22, student_no: 'S-22', first_name: 'Alex', last_name: 'Kim' },
          account: null,
          transactions: []
        };
      }
    },
    annualFinanceService: {
      async listRoster() { return { rows: [], options: { schoolYears: [], terms: [], sections: [] } }; },
      async getStudentLedger() { return { terms: [] }; }
    },
    financeMasterlistService: financeMasterlistService || {
      async list() { return emptyMasterlist(); },
      async streamExport(_actorId, _filters, onBatch) { await onBatch({ masterlist: emptyMasterlist(), rows: [], first: true }); }
    },
    classScheduleService: { async getOwnStudentSchedule() { return []; } }
  };
}

async function withServer(app, run) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function sessionCookie(response) {
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie, 'expected a session cookie');
  return cookie.split(';', 1)[0];
}

function csrfFromHtml(html) {
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, 'expected a CSRF token');
  return match[1];
}

async function postForm(baseUrl, path, cookie, values) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values)
  });
}

async function signIn(baseUrl, role) {
  const loginPage = await fetch(`${baseUrl}/login`);
  const token = csrfFromHtml(await loginPage.text());
  const response = await postForm(baseUrl, '/login', sessionCookie(loginPage), {
    _csrf: token,
    email: `${role}@example.edu`,
    password: 'Correct-Horse-Battery-12'
  });
  assert.equal(response.status, 303);
  return sessionCookie(response);
}

function navigationLabels(html) {
  const nav = html.match(/<aside class="desktop-nav"[\s\S]*?<\/aside>/);
  assert.ok(nav, 'expected authenticated app navigation');
  return [...nav[0].matchAll(/class="app-nav__link[^\"]*"[^>]*>([\s\S]*?)<\/a>/g)]
    .map((match) => match[1].replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, '').trim());
}

test('student section navigation uses real server pages with path-specific current state', () => {
  const destinations = [
    ['/student', 'home', '/student'],
    ['/student/schedule', 'schedule', '/student/schedule'],
    ['/student/grades', 'grades', '/student/grades'],
    ['/student/finance', 'finance', '/student/finance'],
    ['/student/records', 'records', '/student/records'],
    ['/documents', 'documents', '/documents']
  ];
  for (const [path, expectedId, expectedHref] of destinations) {
    const navigation = buildNavigation('student', path);
    const current = navigation.items.filter((item) => item.current);
    assert.deepEqual(current.map((item) => item.id), [expectedId], `${path} marks only its destination`);
    assert.equal(navigation.currentPage, expectedId);
    assert.equal(navigation.items.find((item) => item.id === expectedId).href, expectedHref);
  }
  const links = buildNavigation('student').items.filter((item) => item.id !== 'account');
  assert.ok(links.every((item) => !item.href.includes('#')), 'student navigation destinations are not in-page anchors');
  const studentNavigation = buildNavigation('student', '/student/grades');
  assert.deepEqual(studentNavigation.items.filter((item) => item.headerMenu).map(({ id, label, current }) => ({ id, label, current })), [
    { id: 'grades', label: 'My grades', current: true },
    { id: 'finance', label: 'Fees & payments', current: false },
    { id: 'documents', label: 'My documents', current: false },
    { id: 'enrollment', label: 'Enrollment progress', current: false }
  ]);
  assert.deepEqual(studentNavigation.groups.flatMap((group) => group.items.map((item) => item.id)), ['home', 'schedule', 'records'],
    'moved student destinations do not remain in the sidebar or mobile workspace menu');
  assert.equal(buildNavigation('registrar', '//').currentPage, null, 'malformed network-path input does not make navigation throw');
});

test('return evaluations keep Student records selected for both staff roles', () => {
  const contexts = [
    '/registrar/records/return-evaluations/new',
    '/registrar/records/return-evaluations/123e4567-e89b-12d3-a456-426614174000',
    '/registrar/records/students/22/return-evaluations/new',
    '/registrar/records/students/22/return-evaluations/123e4567-e89b-12d3-a456-426614174000'
  ];
  for (const role of ['registrar', 'database_admin']) {
    for (const path of contexts) {
      const navigation = buildNavigation(role, path);
      assert.equal(navigation.currentPage, 'students', `${role} at ${path} remains in Student records`);
      assert.deepEqual(navigation.items.filter((item) => item.id === 'students').map((item) => item.current), [true]);
      assert.ok(!navigation.items.some((item) => item.id === 'readmissions'));
    }
  }
});

test('clearance workspace stays selected on its dashboard, setup, and existing student checklist routes', () => {
  const contexts = [
    '/registrar/records/clearance',
    '/registrar/records/clearance/templates',
    '/registrar/records/students/22/clearance',
    '/registrar/records/students/22/clearance?notice=saved'
  ];
  for (const role of ['registrar', 'database_admin']) {
    for (const path of contexts) {
      const navigation = buildNavigation(role, path);
      assert.equal(navigation.currentPage, 'clearance', `${role} at ${path} stays in Clearance`);
      assert.deepEqual(navigation.items.filter((item) => item.current).map((item) => item.id), ['clearance']);
      assert.equal(navigation.items.find((item) => item.id === 'students')?.current, false,
        'the checklist deep link does not also select Student records');
    }
  }
  for (const role of ['front_desk', 'teacher', 'finance', 'student']) {
    assert.equal(buildNavigation(role, '/registrar/records/clearance').items.some((item) => item.id === 'clearance'), false,
      `${role} does not receive a Clearance destination`);
  }
});

test('finance navigation keeps student accounts selected for annual accounts, statements, and historic confirmations', () => {
  const contexts = [
    ['/finance/overview', 'finance-overview', '/finance/overview'],
    ['/finance/assessments', 'finance-assessments', '/finance/assessments'],
    ['/finance', 'finance-roster', '/finance'],
    ['/finance/accounts.csv', 'finance-roster', '/finance'],
    ['/finance/schedules', 'finance-schedules', '/finance/schedules'],
    ['/finance/reports', 'finance-reports', '/finance/reports'],
    ['/finance/retake-referrals', 'finance-retake-referrals', '/finance/retake-referrals'],
    ['/finance/departures', 'finance-departures', '/finance/departures'],
    ['/finance/students/22', 'finance-roster', '/finance'],
    ['/finance/students/22/annual', 'finance-roster', '/finance'],
    ['/finance/students/22/statement', 'finance-roster', '/finance'],
    ['/finance/students/22/legacy/payments/105/confirmation', 'finance-roster', '/finance']
  ];

  for (const role of ['finance', 'database_admin']) {
    for (const [path, expectedId, expectedHref] of contexts) {
      const navigation = buildNavigation(role, path);
      const current = navigation.items.filter((item) => item.current);
      assert.deepEqual(current.map((item) => item.id), [expectedId], `${role} at ${path} marks only its destination`);
      assert.equal(navigation.currentPage, expectedId);
      assert.equal(navigation.items.find((item) => item.id === expectedId).href, expectedHref);
    }
    assert.equal(buildNavigation(role, '/finance/legacy').currentPage, null);
  }
});

test('authenticated navigation only exposes destinations available to each role', async () => {
  const cases = [
    { role: 'database_admin', path: '/admin', labels: ['Overview', 'User accounts', 'Student records', 'Paper clearance', 'Enrollment requirements', 'Pre-enrollment records', 'Activity log', 'Documents', 'Overview', 'Student accounts', 'Assessments', 'Fee schedules', 'Reports', 'Departure fee reviews', 'Retake review', 'Unfinished reviews'], hrefs: ['/admin', '/admin/users', '/registrar/records', '/registrar/records/clearance', '/admin/requirements', '/pre-enrollments', '/admin/audit', '/documents', '/finance/overview', '/finance', '/finance/assessments', '/finance/schedules', '/finance/reports', '/finance/departures', '/finance/retake-referrals', '/finance/review-drafts'], forbidden: [] },
    { role: 'registrar', path: '/registrar', labels: ['Overview', 'Student records', 'Paper clearance', 'Enrollments', 'Pre-enrollment records', 'Retake referrals', 'Document review', 'Grade review', 'Class schedules', 'Subjects', 'Teacher assignments', 'Academic setup'], forbidden: ['/finance', '/admin'] },
    { role: 'front_desk', path: '/pre-enrollments', labels: ['Pre-enrollment records'], hrefs: ['/pre-enrollments'], forbidden: ['/registrar/records', '/registrar/grade-submissions', '/finance', '/documents', '/admin'] },
    { role: 'teacher', path: '/teacher', labels: ['My classes', 'Submit grades'], forbidden: ['/registrar/records', '/registrar/grade-submissions', '/finance', '/admin'] },
    { role: 'finance', path: '/finance', labels: ['Overview', 'Student accounts', 'Assessments', 'Fee schedules', 'Reports', 'Departure fee reviews', 'Retake review', 'Unfinished reviews'], hrefs: ['/finance/overview', '/finance', '/finance/assessments', '/finance/schedules', '/finance/reports', '/finance/departures', '/finance/retake-referrals', '/finance/review-drafts'], forbidden: ['/registrar/records', '/documents', '/admin'] },
    { role: 'student', path: '/student', labels: ['Home', 'Class schedule', 'My records'], forbidden: ['/registrar/records', '/finance', '/admin'] }
  ];

  for (const scenario of cases) {
    const ownStudentRecords = scenario.role === 'student'
      ? { student: { id: 22, student_no: 'SHS-2026-0001', first_name: 'Alex', last_name: 'Student' }, enrollments: [] }
      : null;
    const app = createApp({ databasePool: createAuthPool(scenario.role), environment, ...services({ ownStudentRecords }) });
    await withServer(app, async (baseUrl) => {
      const cookie = await signIn(baseUrl, scenario.role);
      const response = await fetch(`${baseUrl}${scenario.path}`, { headers: { cookie } });
      const html = await response.text();
      assert.equal(response.status, 200);
      assert.deepEqual(navigationLabels(html), scenario.labels);
      const navigation = html.match(/<aside class="desktop-nav"[\s\S]*?<\/aside>/)[0];
      const desktopGroupLabels = [...navigation.matchAll(/<section class="nav-group">\s*<h2>([^<]+)<\/h2>/g)].map((match) => match[1]);
      assert.ok(desktopGroupLabels.every((label) => !scenario.labels.includes(label)), `${scenario.role} group labels do not repeat destination labels`);
      if (scenario.role === 'database_admin') assert.deepEqual(desktopGroupLabels, ['Workspace', 'People and records', 'Activity &amp; documents', 'Finance']);
      if (scenario.role === 'registrar') assert.deepEqual(desktopGroupLabels, ['Workspace', 'Records', 'Academic work', 'Setup']);
      const mobileNavigation = html.match(/<details class="mobile-nav">([\s\S]*?)<\/details>/)?.[1];
      assert.ok(mobileNavigation, 'expected the mobile role menu');
      if (scenario.role === 'registrar') {
        const mobileGroupLabels = [...mobileNavigation.matchAll(/<section class="nav-group">\s*<h2>([^<]+)<\/h2>/g)].map((match) => match[1]);
        assert.deepEqual(mobileGroupLabels, ['Workspace', 'Records', 'Academic work', 'Setup']);
      }
      if (scenario.role === 'database_admin') {
        const mobileGroupLabels = [...mobileNavigation.matchAll(/<section class="nav-group">\s*<h2>([^<]+)<\/h2>/g)].map((match) => match[1]);
        assert.deepEqual(mobileGroupLabels, ['Workspace', 'People and records', 'Activity &amp; documents', 'Finance']);
      }
      const mobileLabels = [...mobileNavigation.matchAll(/class="mobile-nav__link[^\"]*"[^>]*>([\s\S]*?)<\/a>/g)]
        .map((match) => match[1].replace(/<[^>]+>/g, '').trim());
      assert.deepEqual(mobileLabels, [...scenario.labels, 'Account settings'], `${scenario.role} mobile destinations match its server-filtered desktop menu`);
      const navigationLinks = [...navigation.matchAll(/<a class="app-nav__link[^\"]*"[^>]*>[\s\S]*?<\/a>/g)];
      assert.equal(navigationLinks.length, scenario.labels.length);
      if (scenario.hrefs) {
        assert.deepEqual(navigationLinks.map((match) => match[0].match(/href="([^"]+)"/)[1]), scenario.hrefs);
      }
      for (const [index, match] of navigationLinks.entries()) {
        assert.match(match[0], new RegExp(`>${scenario.labels[index]}</a>`));
      }
      const expectedHome = { database_admin: '/admin', registrar: '/registrar', front_desk: '/front-desk', teacher: '/teacher', finance: '/finance/overview', student: '/student' }[scenario.role];
      assert.match(html, new RegExp(`<a class="brand" href="${expectedHome}" aria-label="ARKTIESIIS, Ark Technological Institute Education System Inc\\., Main Branch">`));
      assert.match(navigation, /<a class="app-nav__link[^\"]*" href="[^\"]+" aria-current="page"/);
      assert.match(html, /<details class="mobile-nav">\s*<summary>/, 'mobile navigation uses a keyboard-operable native disclosure');
      assert.match(html, /<a class="account-shortcut[^\"]*" href="\/account"/);
      const logoutForms = [...html.matchAll(/<form method="post" action="\/logout"[^>]*>[\s\S]*?<\/form>/g)].map((match) => match[0]);
      assert.equal(logoutForms.length, 2, 'shared header supplies mutually exclusive mobile and desktop sign-out controls');
      for (const form of logoutForms) {
        assert.match(form, /data-confirm(?:\s|>)/, 'sign-out requires the shared accessible confirmation dialog');
        assert.match(form, /data-confirm-title="Sign out\?"/);
        assert.match(form, /data-confirm-message="Are you sure you want to sign out\?"/);
        assert.match(form, /data-confirm-accept-label="Sign out"/);
        assert.match(form, /name="_csrf" value="[^"]+"/, 'confirmed sign-out keeps its existing CSRF-protected POST');
      }
      assert.ok(csrfFromHtml(html).length >= 32);
      if (scenario.role === 'database_admin') {
        assert.match(html, /Student accounts/);
        assert.match(html, /Staff accounts/);
        assert.match(html, /href="\/registrar\/records"/);
        assert.doesNotMatch(html, /Recent audit activity/);
        assert.match(html, /href="\/admin\/audit"/);
        assert.doesNotMatch(html, /System summary|admin-dashboard-summary/);
      }
      if (scenario.role === 'registrar') {
        assert.ok(html.indexOf('class="registrar-overview"') < html.indexOf('class="registrar-lookup registrar-lookup--primary"'));
        assert.ok(html.indexOf('class="registrar-lookup registrar-lookup--primary"') < html.indexOf('class="registrar-needs-review"'));
        assert.ok(html.indexOf('class="registrar-needs-review"') < html.indexOf('class="registrar-other-work"'));
        assert.match(html, /<summary>Other workspaces and setup<\/summary>/);
        assert.match(html, /href="\/registrar\/records"/);
        assert.match(html, /href="\/documents"/);
        assert.match(html, /href="\/registrar\/records\/subjects"/);
        assert.match(html, /href="\/registrar\/schedules"/);
        assert.match(html, /href="\/registrar\/grade-submissions"/);
      }
      if (scenario.role === 'teacher') {
        assert.match(html, /id="assigned-classes-title"/);
        assert.match(html, /href="\/teacher\/grades"/);
      }
      if (scenario.role === 'finance') {
        assert.match(html, /class="finance-panel finance-masterlist-filters"/);
        assert.match(html, /id="finance-accounts-filter-title"/);
        assert.match(html, /<h2 id="finance-accounts-filter-title"[^>]*>Find student accounts<\/h2>/);
        const main = html.match(/<main class="page-shell dashboard-page finance-page(?: [^"]*)?"[\s\S]*?<\/main>/)?.[0];
        assert.ok(main, 'Student accounts should render');
        assert.doesNotMatch(main, /href="\/finance\/(?:schedules|reports|departures|legacy)"/, 'finance destinations appear once in the shared navigation');
        assert.doesNotMatch(html, /finance-dashboard-summary|Finance at a glance/);
      }
      if (scenario.role === 'student') {
        const main = html.match(/<main class="page-shell student-home"[\s\S]*?<\/main>/)?.[0];
        assert.ok(main, 'student home content should render');
        assert.match(main, /Your current school day at a glance/);
        assert.match(main, /href="\/student\/schedule">View full schedule/);
        assert.match(main, /href="\/student\/records">My profile/);
        assert.doesNotMatch(main, /href="\/(?:student\/grades|student\/finance|documents|student\/enrollment)"/,
          'moved student destinations are not duplicated in the dashboard content');
        for (const href of ['/student/grades', '/student/finance', '/documents', '/student/enrollment']) {
          assert.match(html, new RegExp(`href="${href.replaceAll('/', '\\/')}`), `${href} is available from the upper-right student dropdown`);
        }
      }
      for (const href of scenario.forbidden) assert.doesNotMatch(html, new RegExp(`href="${href.replace('/', '\\/')}`));
    });
  }
});

test('canonical Student accounts and CSV are Finance-only; legacy masterlist routes redirect safely', async () => {
  const calls = [];
  const financeMasterlistService = {
    async list(actorId, filters) { calls.push(['list', actorId, filters]); return emptyMasterlist(); },
    async streamExport(actorId, filters, onBatch) {
      calls.push(['export', actorId, filters]);
      await onBatch({ masterlist: emptyMasterlist(), rows: [], first: true });
    }
  };
  const app = createApp({ databasePool: createAuthPool('finance'), environment,
    ...services({ financeMasterlistService }) });
  await withServer(app, async (baseUrl) => {
    const financeCookie = await signIn(baseUrl, 'finance');
    const screen = await fetch(`${baseUrl}/finance?schoolYear=2026-2027`, { headers: { cookie: financeCookie } });
    const html = await screen.text();
    assert.equal(screen.status, 200);
    assert.equal(screen.headers.get('cache-control'), 'private, no-store');
    assert.match(html, /<h1>Student accounts<\/h1>/);
    assert.match(html, /No annual accounts match these filters/);
    assert.deepEqual(navigationLabels(html).filter((label) => label === 'Student accounts'), ['Student accounts']);

    const oldPage = await fetch(`${baseUrl}/finance/masterlist?schoolYear=2026-2027&placementTerm=2`, { headers: { cookie: financeCookie }, redirect: 'manual' });
    assert.equal(oldPage.status, 302);
    assert.equal(oldPage.headers.get('location'), '/finance?schoolYear=2026-2027&placementTerm=2');
    const oldCsv = await fetch(`${baseUrl}/finance/masterlist.csv?schoolYear=2026-2027&termId=41&installment=prelim`, { headers: { cookie: financeCookie }, redirect: 'manual' });
    assert.equal(oldCsv.status, 302);
    assert.equal(oldCsv.headers.get('location'), '/finance/accounts.csv?schoolYear=2026-2027&termId=41&installment=prelim');
    const malformedAlias = await fetch(`${baseUrl}/finance/masterlist?search=a&search=b`, { headers: { cookie: financeCookie }, redirect: 'manual' });
    assert.equal(malformedAlias.status, 400, 'legacy redirects reject repeated/non-scalar query values');

    const csv = await fetch(`${baseUrl}/finance/accounts.csv?schoolYear=2026-2027`, { headers: { cookie: financeCookie } });
    assert.equal(csv.status, 200);
    assert.equal(csv.headers.get('cache-control'), 'private, no-store');
    assert.equal(csv.headers.get('content-disposition'), 'attachment; filename="finance-accounts.csv"');
    assert.match(await csv.text(), /Student name.*School year.*Selected-year balance/);

    for (const role of ['registrar', 'front_desk', 'teacher', 'student']) {
      const roleApp = createApp({ databasePool: createAuthPool(role), environment, ...services({ financeMasterlistService }) });
      await withServer(roleApp, async (roleBaseUrl) => {
        const cookie = await signIn(roleBaseUrl, role);
        const denied = await fetch(`${roleBaseUrl}/finance/masterlist`, { headers: { cookie }, redirect: 'manual' });
        assert.equal(denied.status, 403, `${role} cannot use the legacy Finance path`);
        const deniedCanonical = await fetch(`${roleBaseUrl}/finance`, { headers: { cookie } });
        assert.equal(deniedCanonical.status, 403, `${role} cannot open Student accounts`);
      });
    }
  });
  assert.deepEqual(calls.map(([kind]) => kind), ['list', 'export'], 'denied roles never reach the masterlist service');
});

test('database administrator audit page has its own current navigation destination and empty state', async () => {
  const app = createApp({ databasePool: createAuthPool('database_admin'), environment, ...services() });
  await withServer(app, async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'database_admin');
    const response = await fetch(`${baseUrl}/admin/audit`, { headers: { cookie } });
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(html, /<h1>Activity log<\/h1>/);
    assert.match(html, /href="\/admin\/audit" aria-current="page"/);
    assert.match(html, /No recorded actions match these filters\./);
    const navigation = html.match(/<aside class="desktop-nav"[\s\S]*?<\/aside>/)[0];
    assert.equal((navigation.match(/aria-current="page"/g) || []).length, 1);
    assert.equal((navigation.match(/href="\/admin\/audit"/g) || []).length, 1);
  });
});

test('student overview keeps moved destinations in the upper-right dropdown and account actions in the mobile menu', async () => {
  const ownStudentRecords = {
    student: { student_no: 'S-22', first_name: 'Alex', last_name: 'Kim', status: 'active' },
    enrollments: []
  };
  const app = createApp({ databasePool: createAuthPool('student'), environment, ...services({ ownStudentRecords }) });
  await withServer(app, async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'student');
    const response = await fetch(`${baseUrl}/student`, { headers: { cookie } });
    const html = await response.text();

    assert.equal(response.status, 200);
    const main = html.match(/<main class="page-shell student-home"[\s\S]*?<\/main>/)?.[0];
    assert.ok(main);
    assert.match(main, /Today's classes/);
    assert.match(main, /student-schedule/);
    assert.match(main, /href="\/student\/schedule">View full schedule/);
    assert.match(main, /href="\/student\/records">My profile/);
    assert.match(main, /Your current school day at a glance/);
    assert.doesNotMatch(main, /student-shortcuts|Your school pages/);
    assert.doesNotMatch(main, /href="\/(?:student\/grades|student\/finance|documents|student\/enrollment)"/);
    assert.doesNotMatch(main, /₱|Approved grades|Enrollment history/);

    const destinations = ['Home', 'Class schedule', 'My records'];
    assert.deepEqual(navigationLabels(html), destinations);
    const mobileNavigation = html.match(/<details class="mobile-nav">([\s\S]*?)<\/details>/)?.[1];
    assert.ok(mobileNavigation);
    const mobileLabels = [...mobileNavigation.matchAll(/class="mobile-nav__link[^\"]*"[^>]*>([\s\S]*?)<\/a>/g)]
      .map((match) => match[1].replace(/<[^>]+>/g, '').trim());
    assert.deepEqual(mobileLabels, [...destinations, 'Account settings']);
    assert.match(mobileNavigation, /action="\/logout"/, 'sign out stays available in the mobile account actions');
    assert.match(html, /<details class="student-header-nav">[\s\S]*<summary>Student<\/summary>/);
    const headerNavigation = html.match(/<details class="student-header-nav">([\s\S]*?)<\/details>/)?.[1];
    assert.ok(headerNavigation);
    assert.match(headerNavigation, /href="\/student\/grades"[^>]*>My grades/);
    assert.match(headerNavigation, /href="\/documents"[^>]*>My documents/);
    assert.match(headerNavigation, /href="\/student\/finance"[^>]*>Fees &amp; payments/);
    assert.match(headerNavigation, /href="\/student\/enrollment"[^>]*>Enrollment progress/);
    for (const href of ['/student/schedule', '/student/records']) assert.ok(html.includes(`href="${href}"`));
  });
});

test('student records use the workspace rail and show a clear no-current-term state', async () => {
  const app = createApp({ databasePool: createAuthPool('registrar'), environment, ...services() });
  await withServer(app, async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'registrar');
    const response = await fetch(`${baseUrl}/registrar/records`, { headers: { cookie } });
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(html, /<main class="page-shell dashboard-page admin-page records-page"/);
    assert.match(html, /<h1>Student records<\/h1>/);
    assert.match(html, /No academic term is marked current\./);
    assert.match(html, /href="\/registrar\/records\/grades\/missing">Grade completion overview/);
    assert.doesNotMatch(html, /<div class="admin-heading-actions">[\s\S]*?Review paper forms/);
    assert.doesNotMatch(html, /Evaluate return without a saved record/);
    assert.match(html, /Find a student record/);
    assert.doesNotMatch(html, /<h2 id="terms-title">Academic terms/);
    assert.doesNotMatch(html, /<h2 id="sections-title">Sections/);
    assert.match(html, /name="search"/);
    assert.match(html, /name="termId"/);
    assert.ok(html.indexOf('records-context-strip') < html.indexOf('records-list-panel'));
    assert.ok(html.indexOf('No student records match these filters.') > html.indexOf('name="search"'));
    assert.doesNotMatch(html, /records-management-grid/);
    const setup = await fetch(`${baseUrl}/registrar/records?view=setup`, { headers: { cookie } });
    const setupHtml = await setup.text();
    assert.equal(setup.status, 200);
    assert.match(setupHtml, /<h1>Academic setup<\/h1>/);
    assert.match(setupHtml, /href="\/registrar\/records">Back to student records/);
    assert.match(setupHtml, /href="\/registrar\/records\?view=setup" aria-current="page">Academic setup<\/a>/);
  });
});

test('nested workspace pages mark the current destination and provide fixed parent links', async () => {
  const registrarApp = createApp({ databasePool: createAuthPool('registrar'), environment, ...services() });
  await withServer(registrarApp, async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'registrar');
    const subjects = await fetch(`${baseUrl}/registrar/records/subjects`, { headers: { cookie } });
    const subjectsHtml = await subjects.text();
    assert.match(subjectsHtml, /href="\/registrar\/records\/subjects" aria-current="page"/);
    assert.match(subjectsHtml, /class="context-back" href="\/registrar\/records"/);

    const profile = await fetch(`${baseUrl}/registrar/records/students/22/edit`, { headers: { cookie } });
    const profileHtml = await profile.text();
    assert.match(profileHtml, /class="context-back" href="\/registrar\/records"/);
    assert.match(profileHtml, /href="\/registrar\/records\/students\/22\/academic"/);

    const academic = await fetch(`${baseUrl}/registrar/records/students/22/academic`, { headers: { cookie } });
    const academicHtml = await academic.text();
    assert.match(academicHtml, /class="context-back" href="\/registrar\/records\/students\/22\/edit"/);
  });

  const adminApp = createApp({ databasePool: createAuthPool('database_admin'), environment, ...services() });
  await withServer(adminApp, async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'database_admin');
    const accountForm = await fetch(`${baseUrl}/admin/users/new`, { headers: { cookie } });
    const html = await accountForm.text();
    assert.match(html, /class="app-nav__link is-current" href="\/admin\/users" aria-current="page"/);
    assert.match(html, /class="context-back" href="\/admin\/users\?category=staff"/);
  });

  const financeApp = createApp({ databasePool: createAuthPool('finance'), environment, ...services() });
  await withServer(financeApp, async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'finance');
    const account = await fetch(`${baseUrl}/finance/students/22`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(account.status, 303);
    assert.equal(account.headers.get('location'), '/finance/students/22/annual');
  });
});

test('shared sign-out rejects invalid CSRF and destroys the session with a valid token', async () => {
  const app = createApp({ databasePool: createAuthPool('student'), environment, ...services() });
  await withServer(app, async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'student');
    const page = await fetch(`${baseUrl}/student`, { headers: { cookie } });
    const html = await page.text();
    const token = csrfFromHtml(html);

    const missing = await postForm(baseUrl, '/logout', cookie, {});
    const invalid = await postForm(baseUrl, '/logout', cookie, { _csrf: 'invalid' });
    assert.equal(missing.status, 403);
    assert.equal(invalid.status, 403);

    const logout = await postForm(baseUrl, '/logout', cookie, { _csrf: token });
    assert.equal(logout.status, 303);
    assert.equal(logout.headers.get('location'), '/login');
    assert.match(logout.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
  });
});

test('using another account clears the pending verification session through a CSRF-protected post', async () => {
  const getPool = createAuthPool('registrar');
  const twoFactorService = {
    OTP_TTL_MINUTES: 5,
    async issueOtpChallenge() { return { allowed: true, codeId: 9 }; },
    async sendOtpEmail() {},
    async getActiveUser() { return { ...getPool.user }; }
  };
  const twoFactorEnvironment = {
    ...environment,
    devPasswordOnlyLogin: false,
    smtp: { host: 'mail.example.edu', from: 'noreply@example.edu' }
  };
  const app = createApp({ databasePool: getPool, environment: twoFactorEnvironment, twoFactorService, ...services() });
  await withServer(app, async (baseUrl) => {
    const loginPage = await fetch(`${baseUrl}/login`);
    const token = csrfFromHtml(await loginPage.text());
    const pending = await postForm(baseUrl, '/login', sessionCookie(loginPage), {
      _csrf: token,
      email: 'registrar@example.edu',
      password: 'Correct-Horse-Battery-12'
    });
    assert.equal(pending.headers.get('location'), '/login/verify');
    const pendingCookie = sessionCookie(pending);
    const verification = await fetch(`${baseUrl}/login/verify`, { headers: { cookie: pendingCookie } });
    const verificationHtml = await verification.text();
    assert.match(verificationHtml, /Use another account/);
    const cancelToken = csrfFromHtml(verificationHtml);

    const canceled = await postForm(baseUrl, '/login/verify/cancel', pendingCookie, { _csrf: cancelToken });
    assert.equal(canceled.status, 303);
    assert.equal(canceled.headers.get('location'), '/login');
    assert.match(canceled.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);

    const staleVerification = await fetch(`${baseUrl}/login/verify`, { headers: { cookie: pendingCookie }, redirect: 'manual' });
    assert.equal(staleVerification.status, 302);
    assert.equal(staleVerification.headers.get('location'), '/login');
  });
});
