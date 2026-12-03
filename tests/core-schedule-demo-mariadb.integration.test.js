'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { readSqlFile, readForwardMigrations } = require('../scripts/db-setup-v2');
const { PoolFacade, sql } = require('../src/config/database');
const { DEMO_USERS, runDemoSeed } = require('../scripts/seed-demo-mariadb');
const { createClassScheduleService } = require('../src/services/classScheduleService');

const socketPath = process.env.ARKTIESIIS_CORE_SCHEDULE_TEST_SOCKET;
const temporaryRoot = `${path.resolve(os.tmpdir())}${path.sep}`;

function safeDatabaseName() {
  return `arktiesiis_core_schedule_${process.pid}_${crypto.randomBytes(5).toString('hex')}`;
}

async function executeStatements(connection, statements) {
  for (const statement of statements) await connection.query(statement);
}

async function buildDisposableSchema(connection) {
  await executeStatements(connection, readSqlFile(path.join(__dirname, '../database/mariadb/schema.sql')));
  for (const migration of readForwardMigrations()) {
    await executeStatements(connection, migration.statements);
    await connection.execute('INSERT INTO schema_migrations (version) VALUES (?)', [migration.version]);
  }
}

test('local section timetable appears for newly enrolled learners without subject links and stays within their placement', {
  skip: !socketPath && 'Set ARKTIESIIS_CORE_SCHEDULE_TEST_SOCKET to an isolated MariaDB socket under /tmp.'
}, async (t) => {
  assert.equal(path.isAbsolute(socketPath), true, 'the test socket must be absolute');
  assert.equal(path.resolve(socketPath).startsWith(temporaryRoot), true, 'the test socket must be under /tmp');

  const databaseName = safeDatabaseName();
  const admin = await mysql.createConnection({ socketPath, user: 'root', password: '' });
  let rawPool;
  let disposableDatabaseCreated = false;
  t.after(async () => {
    if (rawPool) await rawPool.end().catch(() => {});
    if (disposableDatabaseCreated) await admin.query(`DROP DATABASE \`${databaseName}\``).catch(() => {});
    await admin.end().catch(() => {});
  });

  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  disposableDatabaseCreated = true;
  const setupConnection = await mysql.createConnection({ socketPath, user: 'root', password: '', database: databaseName });
  try {
    await buildDisposableSchema(setupConnection);
  } finally {
    await setupConnection.end();
  }

  rawPool = mysql.createPool({ socketPath, user: 'root', password: '', database: databaseName,
    waitForConnections: true, connectionLimit: 4, queueLimit: 0, supportBigNumbers: true,
    bigNumberStrings: true, dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP'], multipleStatements: false });
  const pool = new PoolFacade(rawPool);
  const password = 'local-core-schedule-test-password';
  const passwords = Object.fromEntries([...DEMO_USERS, { key: 'studentGrade12' }].map(({ key }) => [key, password]));
  const seedOptions = {
    withCoreSchedules: true,
    passwords,
    validate() {},
    getDatabasePool: async () => pool,
    closeDatabasePool: async () => {},
    logger: { log() {}, error() {} }
  };

  const first = await runDemoSeed(seedOptions);
  assert.equal(first.coreScheduleCount, 6);
  const [terms] = await rawPool.execute('SELECT school_year, term, is_current FROM academic_terms');
  assert.deepEqual(terms, [{ school_year: '2026-2027', term: 'Term 1', is_current: 1 }]);

  const scheduleService = createClassScheduleService({ getPool: async () => pool, sql });
  async function assertOwnSchedule(userId, grade, expectedSubjects) {
    const rows = await scheduleService.getOwnStudentSchedule(userId);
    assert.equal(rows.length, 3, `Grade ${grade} student should see three schedules in the current term`);
    assert.deepEqual(rows.map((row) => row.subject_name).sort(), expectedSubjects.slice().sort());
    assert.ok(rows.every((row) => row.grade_level === `Grade ${grade}` && row.school_year === '2026-2027' && row.term === 'Term 1'));
  }
  await assertOwnSchedule(first.userIds.student, 11, ['Oral Communication', 'General Mathematics', 'Physical Education and Health']);
  await assertOwnSchedule(first.userIds.studentGrade12, 12, [
    'Statistics and Probability', 'Media and Information Literacy', 'Introduction to Philosophy of the Human Person'
  ]);

  const [[termRow]] = await rawPool.execute("SELECT id FROM academic_terms WHERE school_year = '2026-2027' AND term = 'Term 1'");
  const [[grade11Section]] = await rawPool.execute(`SELECT id FROM sections WHERE academic_term_id = ?
    AND grade_level = 'Grade 11' AND name = 'Demo Section A'`, [Number(termRow.id)]);
  const [emptySectionResult] = await rawPool.execute(`INSERT INTO sections (name, grade_level, academic_term_id)
    VALUES ('Demo Section C', 'Grade 11', ?)`, [Number(termRow.id)]);
  async function createFixtureLearner(number, sectionId, enrollmentStatus = 'enrolled') {
    const [userResult] = await rawPool.execute(`INSERT INTO users (email, password_hash, role, is_active)
      VALUES (?, 'integration-only-password-hash', 'student', 1)`, [`section-schedule-${number}@example.test`]);
    const [studentResult] = await rawPool.execute(`INSERT INTO students
      (user_id, student_no, lrn, first_name, last_name, status)
      VALUES (?, ?, ?, ?, ?, 'active')`, [Number(userResult.insertId), `SCHEDULE-${number}`,
      `999000000${String(number).padStart(3, '0')}`, 'Section', `Learner ${number}`]);
    await rawPool.execute(`INSERT INTO enrollments
      (student_id, academic_term_id, section_id, enrollment_status, finalized_at)
      VALUES (?, ?, ?, ?, IF(? = 'enrolled', UTC_TIMESTAMP(6), NULL))`, [Number(studentResult.insertId),
      Number(termRow.id), sectionId, enrollmentStatus, enrollmentStatus]);
    return Number(userResult.insertId);
  }
  const newlyEnrolledUserId = await createFixtureLearner(101, Number(grade11Section.id));
  const [[newEnrollment]] = await rawPool.execute(`SELECT enrollment.id FROM enrollments AS enrollment
    INNER JOIN students AS student ON student.id = enrollment.student_id WHERE student.user_id = ?`, [newlyEnrolledUserId]);
  const [[subjectLinkCount]] = await rawPool.execute('SELECT COUNT(*) AS count FROM student_subjects WHERE enrollment_id = ?', [Number(newEnrollment.id)]);
  assert.equal(Number(subjectLinkCount.count), 0, 'the just-enrolled fixture intentionally has no student-subject rows');
  await assertOwnSchedule(newlyEnrolledUserId, 11, ['Oral Communication', 'General Mathematics', 'Physical Education and Health']);

  const pendingLearnerUserId = await createFixtureLearner(102, Number(grade11Section.id), 'pending_payment');
  assert.deepEqual(await scheduleService.getOwnStudentSchedule(pendingLearnerUserId), [], 'pending placement does not show the published section timetable');
  const unassignedSectionUserId = await createFixtureLearner(103, Number(emptySectionResult.insertId));
  assert.deepEqual(await scheduleService.getOwnStudentSchedule(unassignedSectionUserId), [], 'a different section without published times sees no other section schedule');

  const second = await runDemoSeed(seedOptions);
  assert.equal(second.coreScheduleCount, 6);
  await assertOwnSchedule(second.userIds.student, 11, ['Oral Communication', 'General Mathematics', 'Physical Education and Health']);
  await assertOwnSchedule(second.userIds.studentGrade12, 12, [
    'Statistics and Probability', 'Media and Information Literacy', 'Introduction to Philosophy of the Human Person'
  ]);
  const [scheduleCounts] = await rawPool.execute(`SELECT COUNT(*) AS count FROM class_schedules`);
  assert.equal(Number(scheduleCounts[0].count), 6, 'repeat seed must not duplicate any schedule rows');

  await rawPool.execute('UPDATE academic_terms SET is_current = 0 WHERE school_year = ? AND term = ?', ['2026-2027', 'Term 1']);
  await rawPool.execute('INSERT INTO academic_terms (school_year, term, is_current) VALUES (?, ?, 1)', ['2025-2026', 'Term 3']);
  await assert.rejects(runDemoSeed(seedOptions), /A different academic term is current/);
  const [unchangedCounts] = await rawPool.execute('SELECT COUNT(*) AS count FROM class_schedules');
  assert.equal(Number(unchangedCounts[0].count), 6, 'a conflicting current term must leave existing example schedules untouched');
});
