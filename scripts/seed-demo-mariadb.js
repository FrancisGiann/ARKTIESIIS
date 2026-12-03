'use strict';

const bcrypt = require('bcrypt');
const environment = require('../src/config/environment');
const { getPool, closePool, sql, acquireTransactionLock } = require('../src/config/database');
const { createClassScheduleService } = require('../src/services/classScheduleService');

const PASSWORD_ROUNDS = 12;
const SEED_PASSWORD_ENV = 'DEMO_SEED_PASSWORD';
const DEMO_USERS = [
  { key: 'admin', email: 'demo.admin@example.test', role: 'database_admin', name: 'Demo Administrator', employeeNo: 'DEMO-ADMIN-001' },
  { key: 'registrar', email: 'demo.registrar@example.test', role: 'registrar', name: 'Demo Registrar', employeeNo: 'DEMO-REG-001' },
  { key: 'teacher', email: 'demo.teacher@example.test', role: 'teacher', name: 'Demo Teacher', employeeNo: 'DEMO-TEACH-001' },
  { key: 'finance', email: 'demo.finance@example.test', role: 'finance', name: 'Demo Finance', employeeNo: 'DEMO-FIN-001' },
  { key: 'student', email: 'demo.student@example.test', role: 'student' }
];
const LOCAL_DEMO_PROFILE = {
  auditKey: 'mariadb-demo-v1',
  schoolYear: '2026-2027', term: 'Term 1', sectionName: 'Demo Section A', gradeLevel: 'Grade 11',
  subjectCode: 'DEMO-ENG-001', subjectName: 'Demo Communication Skills', subjectUnits: '3.00',
  studentNo: 'DEMO-0001', lrn: '999000000001', firstName: 'Demo', lastName: 'Learner',
  birthDate: '2008-01-15', address: 'Demo address'
};
const CORE_SCHEDULE_DEMO_ACCOUNT = {
  key: 'studentGrade12', email: 'demo.student.grade12@example.test', role: 'student'
};
const CORE_SCHEDULE_SUBJECTS = [
  { studentKey: 'student', sectionName: 'Demo Section A', gradeLevel: 'Grade 11', subjectCode: 'DEMO-G11-ORAL-001', subjectName: 'Oral Communication', dayOfWeek: 1, startTime: '08:00', endTime: '08:50', room: 'Demo Room 101' },
  { studentKey: 'student', sectionName: 'Demo Section A', gradeLevel: 'Grade 11', subjectCode: 'DEMO-G11-GMATH-001', subjectName: 'General Mathematics', dayOfWeek: 2, startTime: '08:00', endTime: '08:50', room: 'Demo Room 101' },
  { studentKey: 'student', sectionName: 'Demo Section A', gradeLevel: 'Grade 11', subjectCode: 'DEMO-G11-PEH-001', subjectName: 'Physical Education and Health', dayOfWeek: 3, startTime: '08:00', endTime: '08:50', room: 'Demo Gym' },
  { studentKey: 'studentGrade12', sectionName: 'Demo Section B', gradeLevel: 'Grade 12', subjectCode: 'DEMO-G12-STAT-001', subjectName: 'Statistics and Probability', dayOfWeek: 1, startTime: '09:00', endTime: '09:50', room: 'Demo Room 102' },
  { studentKey: 'studentGrade12', sectionName: 'Demo Section B', gradeLevel: 'Grade 12', subjectCode: 'DEMO-G12-MIL-001', subjectName: 'Media and Information Literacy', dayOfWeek: 2, startTime: '09:00', endTime: '09:50', room: 'Demo Room 102' },
  { studentKey: 'studentGrade12', sectionName: 'Demo Section B', gradeLevel: 'Grade 12', subjectCode: 'DEMO-G12-PHILO-001', subjectName: 'Introduction to Philosophy of the Human Person', dayOfWeek: 4, startTime: '08:00', endTime: '08:50', room: 'Demo Room 102' }
];

class DemoSeedError extends Error {}

function seedPassword(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') < 12 || Buffer.byteLength(value, 'utf8') > 72) {
    throw new DemoSeedError(`${SEED_PASSWORD_ENV} must contain 12 to 72 UTF-8 bytes.`);
  }
  return value;
}

function validateTarget(configuration = environment) {
  if (configuration.nodeEnv !== 'development') throw new DemoSeedError('Demo data can only be seeded when NODE_ENV=development.');
  if (!configuration.devPasswordOnlyLogin) throw new DemoSeedError('Set DEV_PASSWORD_ONLY_LOGIN=true in development to use the seeded demo accounts.');
  const database = configuration.database || {};
  if (!new Set(['localhost', '127.0.0.1', '::1']).has(String(database.host || '').toLowerCase())) {
    throw new DemoSeedError('Demo data can only be seeded into a local MariaDB database.');
  }
  if (!database.database || !/(?:^|[_-])(demo|dev|test)(?:[_-]|$)/i.test(database.database)) {
    throw new DemoSeedError('Use a separate local database whose name includes demo, dev, or test.');
  }
}

function parseOptions(args, nodeEnv = process.env.NODE_ENV || 'development') {
  if (nodeEnv !== 'development') throw new DemoSeedError('Demo data can only be seeded when NODE_ENV=development.');
  const values = Array.isArray(args) ? args : [];
  const modes = values.filter((argument) => ['--dry-run', '--apply'].includes(argument));
  const withCoreSchedules = values.includes('--with-core-schedules');
  if (values.some((argument) => !['--dry-run', '--apply', '--with-core-schedules'].includes(argument))
    || modes.length !== 1 || values.filter((argument) => argument === '--with-core-schedules').length > 1) {
    throw new DemoSeedError('Choose exactly one option: --dry-run or --apply.');
  }
  const mode = modes[0] === '--apply' ? 'apply' : 'dry-run';
  return { mode, ...(withCoreSchedules ? { withCoreSchedules: true } : {}) };
}

async function firstRow(queryPromise) {
  const result = await queryPromise;
  return result.recordset?.[0] || null;
}

async function getOrCreateUser(transaction, account, passwordHash) {
  const existing = await firstRow(transaction.request()
    .input('email', sql.NVarChar(255), account.email)
    .query('SELECT id, role FROM users WHERE email = @email LIMIT 1 FOR UPDATE'));
  if (existing) {
    if (existing.role !== account.role) throw new DemoSeedError(`The reserved demo email ${account.email} is already used by a different role.`);
    return Number(existing.id);
  }
  const inserted = await transaction.request()
    .input('email', sql.NVarChar(255), account.email)
    .input('passwordHash', sql.NVarChar(255), passwordHash)
    .input('role', sql.NVarChar(30), account.role)
    .query(`INSERT INTO users (email, password_hash, role, is_active, must_change_password)
      VALUES (@email, @passwordHash, @role, 1, 0)`);
  return inserted.insertId;
}

async function ensureStaffProfile(transaction, userId, account) {
  const existing = await firstRow(transaction.request()
    .input('userId', sql.Int, userId)
    .query('SELECT id, employee_no FROM staff_profiles WHERE user_id = @userId LIMIT 1 FOR UPDATE'));
  if (existing) return Number(existing.id);
  const profile = await transaction.request()
    .input('userId', sql.Int, userId)
    .input('employeeNo', sql.NVarChar(50), account.employeeNo)
    .input('firstName', sql.NVarChar(100), 'Demo')
    .input('lastName', sql.NVarChar(100), account.name.replace(/^Demo\s+/, ''))
    .input('department', sql.NVarChar(100), 'Prototype')
    .query(`INSERT INTO staff_profiles (user_id, employee_no, first_name, last_name, department)
      VALUES (@userId, @employeeNo, @firstName, @lastName, @department)`);
  return profile.insertId;
}

async function getOrCreateTerm(transaction, profile) {
  const existing = await firstRow(transaction.request()
    .input('schoolYear', sql.NVarChar(20), profile.schoolYear)
    .input('term', sql.NVarChar(30), profile.term)
    .query('SELECT id FROM academic_terms WHERE school_year = @schoolYear AND term = @term LIMIT 1 FOR UPDATE'));
  if (existing) return Number(existing.id);
  const current = await firstRow(transaction.request()
    .query('SELECT id FROM academic_terms WHERE is_current = 1 LIMIT 1 FOR UPDATE'));
  const created = await transaction.request()
    .input('schoolYear', sql.NVarChar(20), profile.schoolYear)
    .input('term', sql.NVarChar(30), profile.term)
    .input('isCurrent', sql.Bit, current ? 0 : 1)
    .query('INSERT INTO academic_terms (school_year, term, is_current) VALUES (@schoolYear, @term, @isCurrent)');
  return created.insertId;
}

async function getOrCreateSection(transaction, termId, profile) {
  const existing = await firstRow(transaction.request()
    .input('termId', sql.Int, termId)
    .input('sectionName', sql.NVarChar(100), profile.sectionName)
    .query('SELECT id FROM sections WHERE academic_term_id = @termId AND name = @sectionName LIMIT 1 FOR UPDATE'));
  if (existing) return Number(existing.id);
  const created = await transaction.request()
    .input('termId', sql.Int, termId)
    .input('sectionName', sql.NVarChar(100), profile.sectionName)
    .input('gradeLevel', sql.NVarChar(50), profile.gradeLevel)
    .query('INSERT INTO sections (name, grade_level, academic_term_id) VALUES (@sectionName, @gradeLevel, @termId)');
  return created.insertId;
}

async function getOrCreateSubject(transaction, profile) {
  const existing = await firstRow(transaction.request()
    .input('subjectCode', sql.NVarChar(50), profile.subjectCode)
    .query('SELECT id FROM subjects WHERE subject_code = @subjectCode LIMIT 1 FOR UPDATE'));
  if (existing) return Number(existing.id);
  const created = await transaction.request()
    .input('subjectCode', sql.NVarChar(50), profile.subjectCode)
    .input('subjectName', sql.NVarChar(200), profile.subjectName)
    .input('subjectUnits', sql.Decimal(5, 2), profile.subjectUnits)
    .query('INSERT INTO subjects (subject_code, subject_name, units) VALUES (@subjectCode, @subjectName, @subjectUnits)');
  return created.insertId;
}

async function getOrCreateStudent(transaction, userId, profile) {
  const byNumber = await firstRow(transaction.request()
    .input('studentNo', sql.NVarChar(50), profile.studentNo)
    .query('SELECT id, user_id, lrn FROM students WHERE student_no = @studentNo LIMIT 1 FOR UPDATE'));
  const byLrn = await firstRow(transaction.request()
    .input('lrn', sql.NVarChar(12), profile.lrn)
    .query('SELECT id, user_id, student_no FROM students WHERE lrn = @lrn LIMIT 1 FOR UPDATE'));
  if (byNumber || byLrn) {
    if (!byNumber || !byLrn || Number(byNumber.id) !== Number(byLrn.id)
      || Number(byNumber.user_id) !== userId || Number(byNumber.user_id) !== Number(byLrn.user_id)) {
      throw new DemoSeedError('A reserved demo student number or LRN is already used by another record.');
    }
    return Number(byNumber.id);
  }
  const created = await transaction.request()
    .input('userId', sql.Int, userId)
    .input('studentNo', sql.NVarChar(50), profile.studentNo)
    .input('lrn', sql.NVarChar(12), profile.lrn)
    .input('firstName', sql.NVarChar(100), profile.firstName)
    .input('lastName', sql.NVarChar(100), profile.lastName)
    .input('birthDate', sql.Date, profile.birthDate)
    .input('address', sql.NVarChar(500), profile.address)
    .query(`INSERT INTO students (user_id, student_no, lrn, first_name, last_name, birth_date, sex, address, status)
      VALUES (@userId, @studentNo, @lrn, @firstName, @lastName, @birthDate, 'unspecified', @address, 'active')`);
  return created.insertId;
}

async function ensureEnrollment(transaction, studentId, termId, sectionId, { requireEnrolled = false } = {}) {
  const existing = await firstRow(transaction.request()
    .input('studentId', sql.Int, studentId)
    .input('termId', sql.Int, termId)
    .query('SELECT id, section_id, enrollment_status FROM enrollments WHERE student_id = @studentId AND academic_term_id = @termId LIMIT 1 FOR UPDATE'));
  if (existing) {
    if (Number(existing.section_id) !== sectionId) throw new DemoSeedError('The reserved demo enrollment uses a different section.');
    if (requireEnrolled && existing.enrollment_status !== 'enrolled') throw new DemoSeedError('A reserved demo learner is not actively enrolled for the current schedule.');
    return Number(existing.id);
  }
  const created = await transaction.request()
    .input('studentId', sql.Int, studentId)
    .input('termId', sql.Int, termId)
    .input('sectionId', sql.Int, sectionId)
    .query(`INSERT INTO enrollments (student_id, academic_term_id, section_id, enrollment_status, finalized_at)
      VALUES (@studentId, @termId, @sectionId, 'enrolled', UTC_TIMESTAMP(6))`);
  return created.insertId;
}

async function ensureStudentSubject(transaction, enrollmentId, subjectId) {
  const existing = await firstRow(transaction.request()
    .input('enrollmentId', sql.Int, enrollmentId)
    .input('subjectId', sql.Int, subjectId)
    .query('SELECT id FROM student_subjects WHERE enrollment_id = @enrollmentId AND subject_id = @subjectId LIMIT 1 FOR UPDATE'));
  if (existing) return Number(existing.id);
  const created = await transaction.request()
    .input('enrollmentId', sql.Int, enrollmentId)
    .input('subjectId', sql.Int, subjectId)
    .query('INSERT INTO student_subjects (enrollment_id, subject_id) VALUES (@enrollmentId, @subjectId)');
  return created.insertId;
}

async function ensureAssignment(transaction, teacherId, termId, sectionId, subjectId, assignedBy) {
  const existing = await firstRow(transaction.request()
    .input('teacherId', sql.Int, teacherId)
    .input('termId', sql.Int, termId)
    .input('sectionId', sql.Int, sectionId)
    .input('subjectId', sql.Int, subjectId)
    .query(`SELECT id, teacher_id FROM teacher_assignments WHERE academic_term_id = @termId
      AND section_id = @sectionId AND subject_id = @subjectId AND is_active = 1 LIMIT 1 FOR UPDATE`));
  if (existing) {
    if (Number(existing.teacher_id) !== teacherId) throw new DemoSeedError('The reserved demo class is actively assigned to a different teacher.');
    return Number(existing.id);
  }
  const created = await transaction.request()
    .input('teacherId', sql.Int, teacherId)
    .input('termId', sql.Int, termId)
    .input('sectionId', sql.Int, sectionId)
    .input('subjectId', sql.Int, subjectId)
    .input('assignedBy', sql.Int, assignedBy)
    .query(`INSERT INTO teacher_assignments (teacher_id, academic_term_id, section_id, subject_id, assigned_by)
      VALUES (@teacherId, @termId, @sectionId, @subjectId, @assignedBy)`);
  return created.insertId;
}

async function requireCurrentDemoTerm(transaction, profile) {
  if (profile.schoolYear !== '2026-2027' || profile.term !== 'Term 1') {
    throw new DemoSeedError('Core schedule examples require the local 2026-2027 Term 1 demo profile.');
  }
  const target = await firstRow(transaction.request()
    .input('schoolYear', sql.NVarChar(20), profile.schoolYear)
    .input('term', sql.NVarChar(30), profile.term)
    .query('SELECT id FROM academic_terms WHERE school_year = @schoolYear AND term = @term LIMIT 1 FOR UPDATE'));
  if (!target) throw new DemoSeedError('The local seed did not create 2026-2027 Term 1 before adding core schedule examples.');
  const currentTerms = await transaction.request()
    .query('SELECT id FROM academic_terms WHERE is_current = 1 ORDER BY id FOR UPDATE');
  const current = currentTerms.recordset || [];
  if (current.length !== 1 || Number(current[0].id) !== Number(target.id)) {
    throw new DemoSeedError('Set 2026-2027 Term 1 as the only current academic term before adding core schedule examples.');
  }
  return Number(target.id);
}

async function assertNoConflictingCurrentDemoTerm(transaction, profile) {
  if (profile.schoolYear !== '2026-2027' || profile.term !== 'Term 1') {
    throw new DemoSeedError('Core schedule examples require the local 2026-2027 Term 1 demo profile.');
  }
  const currentTerms = await transaction.request()
    .query(`SELECT id, school_year, term FROM academic_terms WHERE is_current = 1 ORDER BY id FOR UPDATE`);
  const current = currentTerms.recordset || [];
  if (current.length > 1) throw new DemoSeedError('More than one academic term is marked current; resolve the term selection before adding core schedule examples.');
  if (current.length === 1 && (current[0].school_year !== profile.schoolYear || current[0].term !== profile.term)) {
    throw new DemoSeedError('A different academic term is current. Select the local 2026-2027 Term 1 fixture before adding core schedule examples.');
  }
}

async function ensureCurrentDemoTerm(transaction, termId, profile) {
  const currentTerms = await transaction.request()
    .query('SELECT id FROM academic_terms WHERE is_current = 1 ORDER BY id FOR UPDATE');
  const current = currentTerms.recordset || [];
  if (current.length > 1 || (current.length === 1 && Number(current[0].id) !== Number(termId))) {
    throw new DemoSeedError('A different or ambiguous academic term became current. Core schedule examples were not added.');
  }
  if (current.length === 0) {
    await transaction.request()
      .input('termId', sql.Int, termId)
      .query('UPDATE academic_terms SET is_current = 1 WHERE id = @termId AND is_current = 0');
  }
  return requireCurrentDemoTerm(transaction, profile);
}

async function requireCoreScheduleStudent(transaction, userId, studentId) {
  const student = await firstRow(transaction.request()
    .input('userId', sql.Int, userId)
    .input('studentId', sql.Int, studentId)
    .query(`SELECT user_account.role, user_account.is_active AS user_active, student.status AS student_status
      FROM users AS user_account INNER JOIN students AS student ON student.user_id = user_account.id
      WHERE user_account.id = @userId AND student.id = @studentId LIMIT 1 FOR UPDATE`));
  if (!student || student.role !== 'student' || Number(student.user_active) !== 1 || student.student_status !== 'active') {
    throw new DemoSeedError('A reserved demo learner account is not active for student schedule access.');
  }
}

async function getOrCreateCoreSection(transaction, termId, name, gradeLevel) {
  const existing = await firstRow(transaction.request()
    .input('termId', sql.Int, termId)
    .input('sectionName', sql.NVarChar(100), name)
    .query('SELECT id, grade_level FROM sections WHERE academic_term_id = @termId AND name = @sectionName LIMIT 1 FOR UPDATE'));
  if (existing) {
    if (existing.grade_level !== gradeLevel) throw new DemoSeedError(`The demo section ${name} is already set to a different grade level.`);
    return Number(existing.id);
  }
  const created = await transaction.request()
    .input('termId', sql.Int, termId)
    .input('sectionName', sql.NVarChar(100), name)
    .input('gradeLevel', sql.NVarChar(50), gradeLevel)
    .query('INSERT INTO sections (name, grade_level, academic_term_id) VALUES (@sectionName, @gradeLevel, @termId)');
  return created.insertId;
}

async function getOrCreateCoreSubject(transaction, item) {
  const existing = await firstRow(transaction.request()
    .input('subjectCode', sql.NVarChar(50), item.subjectCode)
    .query('SELECT id, subject_name, units FROM subjects WHERE subject_code = @subjectCode LIMIT 1 FOR UPDATE'));
  if (existing) {
    if (existing.subject_name !== item.subjectName || Number(existing.units) !== 3) {
      throw new DemoSeedError(`The reserved demo subject ${item.subjectCode} already has different details.`);
    }
    return Number(existing.id);
  }
  const created = await transaction.request()
    .input('subjectCode', sql.NVarChar(50), item.subjectCode)
    .input('subjectName', sql.NVarChar(200), item.subjectName)
    .input('subjectUnits', sql.Decimal(5, 2), '3.00')
    .query('INSERT INTO subjects (subject_code, subject_name, units) VALUES (@subjectCode, @subjectName, @subjectUnits)');
  return created.insertId;
}

async function ensureCoreSchedule(transaction, scheduleService, registrarId, assignmentId, item) {
  const existing = await firstRow(transaction.request()
    .input('assignmentId', sql.Int, assignmentId)
    .input('dayOfWeek', sql.TinyInt, item.dayOfWeek)
    .input('startTime', sql.VarChar(5), item.startTime)
    .query(`SELECT id, TIME_FORMAT(start_time, '%H:%i') AS start_time,
        TIME_FORMAT(end_time, '%H:%i') AS end_time, room
      FROM class_schedules WHERE assignment_id = @assignmentId
        AND day_of_week = @dayOfWeek AND start_time = @startTime LIMIT 1 FOR UPDATE`));
  if (existing) {
    if (existing.end_time !== item.endTime || existing.room !== item.room) {
      throw new DemoSeedError(`The reserved demo schedule for ${item.subjectName} already has different details.`);
    }
    return Number(existing.id);
  }
  return scheduleService.saveScheduleInTransaction(transaction, registrarId, null, {
    assignmentId, dayOfWeek: item.dayOfWeek, startTime: item.startTime,
    endTime: item.endTime, room: item.room
  });
}

async function seedCoreScheduleExamples({ transaction, scheduleService, userIds, studentIds, termId, adminId }) {
  let saved = 0;
  for (const item of CORE_SCHEDULE_SUBJECTS) {
    const studentId = studentIds[item.studentKey];
    await requireCoreScheduleStudent(transaction, userIds[item.studentKey], studentId);
    const sectionId = await getOrCreateCoreSection(transaction, termId, item.sectionName, item.gradeLevel);
    const enrollmentId = await ensureEnrollment(transaction, studentId, termId, sectionId, { requireEnrolled: true });
    const subjectId = await getOrCreateCoreSubject(transaction, item);
    await ensureStudentSubject(transaction, enrollmentId, subjectId);
    const assignmentId = await ensureAssignment(transaction, userIds.teacher, termId, sectionId, subjectId, adminId);
    await ensureCoreSchedule(transaction, scheduleService, userIds.registrar, assignmentId, item);
    saved += 1;
  }
  return saved;
}

async function ensureGrade(transaction, studentSubjectId, actorId) {
  for (const [period, value] of [['Term 1', '88.00'], ['Term 2', '91.00'], ['Term 3', '90.00'], ['Final Grade', '90.00']]) {
    const existing = await firstRow(transaction.request()
      .input('studentSubjectId', sql.Int, studentSubjectId)
      .input('period', sql.NVarChar(50), period)
      .query('SELECT id FROM grades WHERE student_subject_id = @studentSubjectId AND grading_period = @period LIMIT 1 FOR UPDATE'));
    if (existing) continue;
    await transaction.request()
      .input('studentSubjectId', sql.Int, studentSubjectId)
      .input('period', sql.NVarChar(50), period)
      .input('value', sql.Decimal(6, 2), value)
      .input('actorId', sql.Int, actorId)
      .query('INSERT INTO grades (student_subject_id, grading_period, grade_value, recorded_by) VALUES (@studentSubjectId, @period, @value, @actorId)');
  }
}

async function ensureFinanceAccount(transaction, studentId) {
  const existing = await firstRow(transaction.request()
    .input('studentId', sql.Int, studentId)
    .query('SELECT id FROM financial_accounts WHERE student_id = @studentId LIMIT 1 FOR UPDATE'));
  if (existing) return Number(existing.id);
  const created = await transaction.request()
    .input('studentId', sql.Int, studentId)
    .query('INSERT INTO financial_accounts (student_id, balance) VALUES (@studentId, 0.00)');
  return created.insertId;
}

async function runDemoSeed({ password = process.env[SEED_PASSWORD_ENV], passwords = null, accounts = DEMO_USERS,
  profile = LOCAL_DEMO_PROFILE, oneTime = false, withCoreSchedules = false, validate = validateTarget, beforeSeed = async () => {},
  includeEmails = true, getDatabasePool = getPool, sqlTypes = sql,
  closeDatabasePool = closePool, logger = console } = {}) {
  if (withCoreSchedules && (oneTime || profile.auditKey !== LOCAL_DEMO_PROFILE.auditKey
    || profile.schoolYear !== '2026-2027' || profile.term !== 'Term 1')) {
    throw new DemoSeedError('Core schedule examples are only available for the local 2026-2027 Term 1 demo seed.');
  }
  validate();
  const seedAccounts = withCoreSchedules && !accounts.some((account) => account.key === CORE_SCHEDULE_DEMO_ACCOUNT.key)
    ? [...accounts, CORE_SCHEDULE_DEMO_ACCOUNT] : accounts;
  const passwordHashes = new Map();
  if (passwords) {
    for (const account of seedAccounts) {
      passwordHashes.set(account.key, await bcrypt.hash(seedPassword(passwords[account.key]), PASSWORD_ROUNDS));
    }
  } else {
    const passwordHash = await bcrypt.hash(seedPassword(password), PASSWORD_ROUNDS);
    for (const account of seedAccounts) passwordHashes.set(account.key, passwordHash);
  }
  const pool = await getDatabasePool();
  const transaction = new sqlTypes.Transaction(pool);
  let started = false;
  try {
    await transaction.begin(sqlTypes.ISOLATION_LEVEL.SERIALIZABLE);
    started = true;
    await acquireTransactionLock(transaction, 'demo-school-minimal-v1');

    if (oneTime) {
      const priorSeed = await firstRow(transaction.request()
        .input('seedKey', sql.NVarChar(100), profile.auditKey)
        .query("SELECT id FROM audit_logs WHERE entity_type = 'school_demo_seed' AND entity_id = @seedKey LIMIT 1 FOR UPDATE"));
      if (priorSeed) throw new DemoSeedError('The one-time demo seed was already applied to this database.');
    }
    if (withCoreSchedules) await assertNoConflictingCurrentDemoTerm(transaction, profile);
    await beforeSeed(transaction);

    const userIds = {};
    for (const account of seedAccounts) {
      userIds[account.key] = await getOrCreateUser(transaction, account, passwordHashes.get(account.key));
      if (account.employeeNo) await ensureStaffProfile(transaction, userIds[account.key], account);
    }
    const termId = await getOrCreateTerm(transaction, profile);
    const sectionId = await getOrCreateSection(transaction, termId, profile);
    const subjectId = await getOrCreateSubject(transaction, profile);
    const studentId = await getOrCreateStudent(transaction, userIds.student, profile);
    const enrollmentId = await ensureEnrollment(transaction, studentId, termId, sectionId);
    const studentSubjectId = await ensureStudentSubject(transaction, enrollmentId, subjectId);
    await ensureAssignment(transaction, userIds.teacher, termId, sectionId, subjectId, userIds.admin);
    await ensureGrade(transaction, studentSubjectId, userIds.teacher);
    const financialAccountId = await ensureFinanceAccount(transaction, studentId);
    let coreScheduleCount = 0;
    let coreScheduleStudentIds = null;
    if (withCoreSchedules) {
      await ensureCurrentDemoTerm(transaction, termId, profile);
      const grade12Profile = {
        ...profile, studentNo: 'DEMO-0012', lrn: '999000000012',
        firstName: 'Demo', lastName: 'Grade 12 Learner', address: 'Demo address'
      };
      const grade12StudentId = await getOrCreateStudent(transaction, userIds.studentGrade12, grade12Profile);
      const scheduleService = createClassScheduleService({ getPool: async () => pool, sql: sqlTypes });
      coreScheduleCount = await seedCoreScheduleExamples({
        transaction, scheduleService, userIds,
        studentIds: { student: studentId, studentGrade12: grade12StudentId }, termId, adminId: userIds.admin
      });
      coreScheduleStudentIds = { grade11: studentId, grade12: grade12StudentId };
    }

    const seedAudit = await firstRow(transaction.request()
      .input('seedKey', sql.NVarChar(100), profile.auditKey)
      .query("SELECT id FROM audit_logs WHERE entity_type = 'school_demo_seed' AND entity_id = @seedKey LIMIT 1 FOR UPDATE"));
    if (!seedAudit) {
      await transaction.request()
        .input('actorId', sql.Int, userIds.admin)
        .input('seedKey', sql.NVarChar(100), profile.auditKey)
        .query(`INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json)
          VALUES (@actorId, 'admin.demo_seeded', 'school_demo_seed', @seedKey, '{"version":1}')`);
    }

    await transaction.commit();
    started = false;
    logger.log(`MariaDB demo seed is ready in ${environment.database.database}.`);
    logger.log(includeEmails
      ? `Demo accounts: ${seedAccounts.map(({ key, email }) => `${key}=${email}`).join(', ')}`
      : `Demo accounts are ready for roles: ${seedAccounts.map(({ key }) => key).join(', ')}.`);
    logger.log(passwords ? 'Each account uses its separately configured password; none are printed.' : `${SEED_PASSWORD_ENV} supplies the shared password; the seed never prints it.`);
    if (withCoreSchedules) logger.log(`Available: ${coreScheduleCount} fictional Grade 11 and Grade 12 core-subject schedule examples.`);
    return {
      userIds, termId, sectionId, subjectId, studentId, enrollmentId, studentSubjectId, financialAccountId,
      ...(withCoreSchedules ? { coreScheduleCount, coreScheduleStudentIds } : {})
    };
  } catch (error) {
    if (started) await transaction.rollback().catch(() => {});
    if (error instanceof DemoSeedError) throw error;
    const safeError = new DemoSeedError('The demo seed did not complete. No database details were printed; verify the selected MariaDB schema and reserved fixture identifiers.');
    safeError.code = typeof error?.code === 'string' ? error.code : null;
    safeError.cause = error;
    throw safeError;
  } finally {
    await closeDatabasePool().catch(() => {});
  }
}

async function main() {
  try {
    const { mode, withCoreSchedules = false } = parseOptions(process.argv.slice(2));
    if (mode === 'dry-run') {
      logger.log('Demo seed dry run passed. It will add five local demo accounts, one term, one section, one subject, one student enrollment, four grades, and a zero-balance finance account.');
      if (withCoreSchedules) logger.log('Optional core-schedule mode also seeds one Grade 12 demo student and six fictional Grade 11/12 schedules in the local 2026-2027 Term 1. It uses that term only when it is the sole current term, or creates it as current when no term is current.');
      return;
    }
    validateTarget();
    await runDemoSeed({ withCoreSchedules });
  } catch (error) {
    console.error(error instanceof DemoSeedError ? error.message : 'Demo seed failed. Check environment and MariaDB setup.');
    process.exitCode = 1;
  }
}

const logger = console;
if (require.main === module) main();

module.exports = { DemoSeedError, DEMO_USERS, parseOptions, seedPassword, validateTarget, runDemoSeed };
