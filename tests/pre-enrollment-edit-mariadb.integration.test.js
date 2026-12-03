'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2/promise');
const express = require('express');
const { PoolFacade, Transaction, sql } = require('../src/config/database');
const { PreEnrollmentError, createPreEnrollmentService } = require('../src/services/preEnrollmentService');
const { readSqlFile, readForwardMigrations } = require('../scripts/db-setup-v2');

const socketPath = process.env.PRE_ENROLLMENT_EDIT_TEST_SOCKET;
const databaseUser = process.env.PRE_ENROLLMENT_EDIT_TEST_USER || os.userInfo().username;
const databasePassword = process.env.PRE_ENROLLMENT_EDIT_TEST_PASSWORD ?? '';
const repoRoot = path.resolve(__dirname, '..');

function uuid() { return crypto.randomUUID(); }

function disposableSocket(socket) {
  return typeof socket === 'string' && path.isAbsolute(socket)
    && path.resolve(socket).startsWith(`${path.resolve(os.tmpdir())}${path.sep}`);
}

async function applyStatements(connection, statements) {
  for (const statement of statements) await connection.query(statement);
}

function paperRecord(lrn, overrides = {}) {
  return {
    idempotencyKey: uuid(), schoolYear: '2027-2028', status: 'ready_for_registrar', applicantKind: 'new',
    firstName: 'Fixture', middleName: 'Test', lastName: 'Learner', suffix: '', lrn,
    email: `fixture-${lrn}@integration.invalid`, birthDate: '2008-04-21', sex: 'Female',
    studentContactNumber: '09171234567', profilePhone: '09171234567', birthplace: 'Lucena City', facebookName: 'Fixture Learner',
    voucherTypeText: 'ESC', preferredTrack: 'Academic Track',
    preferredCluster: 'ASSH (Arts, Social Science, and Humanities)', targetGradeLevel: 'Grade 11',
    priorGradeLevel: 'Grade 10', priorSchool: 'Fixture School',
    addressMode: 'replace', addressBlockLotStreetPurok: 'Block 1, Unit 2', addressBarangay: 'Ibabang Iyam',
    addressCity: 'Lucena', addressProvince: 'Quezon', addressZip: '0123',
    emergencyContactPerson: 'Fixture Guardian', emergencyContactRelationship: 'Mother', emergencyContactPhone: '09181234567',
    emergencyContactAddressMode: 'replace', emergencyContactAddressBlockLotStreetPurok: 'Block 1, Unit 2',
    emergencyContactAddressBarangay: 'Ibabang Iyam', emergencyContactAddressCity: 'Lucena',
    emergencyContactAddressProvince: 'Quezon', emergencyContactAddressZip: '0123',
    motherName: 'Fixture Mother', motherPhone: '09170000001', fatherName: 'Fixture Father', fatherPhone: '09170000002',
    studentSignaturePresent: '1', studentSignedDate: '2026-10-01',
    ...overrides
  };
}

test('Front Desk edit saves through HTTP and reports unique LRN conflicts, including concurrent edits', {
  skip: !socketPath && 'Set PRE_ENROLLMENT_EDIT_TEST_SOCKET to a disposable MariaDB socket under /tmp.',
  timeout: 120000
}, async () => {
  assert.equal(disposableSocket(socketPath), true, 'only a disposable /tmp MariaDB socket is accepted');
  const databaseName = `arktiesiis_pre_edit_${process.pid}_${crypto.randomBytes(5).toString('hex')}`;
  const admin = await mysql.createConnection({ socketPath, user: databaseUser, password: databasePassword, multipleStatements: false });
  let rawPool;
  let server;
  try {
    await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await admin.query(`USE \`${databaseName}\``);
    await applyStatements(admin, readSqlFile(path.resolve(repoRoot, 'database/mariadb/schema.sql')));
    for (const migration of readForwardMigrations()) {
      await applyStatements(admin, migration.statements);
      await admin.query('INSERT INTO schema_migrations (version) VALUES (?)', [migration.version]);
    }
    rawPool = mysql.createPool({ socketPath, user: databaseUser, password: databasePassword, database: databaseName,
      waitForConnections: true, connectionLimit: 6, supportBigNumbers: true, bigNumberStrings: true,
      dateStrings: ['DATE', 'DATETIME', 'TIMESTAMP'], multipleStatements: false });
    const [actorResult] = await rawPool.execute(`INSERT INTO users (email, password_hash, role, is_active)
      VALUES (?, 'integration-only-not-a-login-hash', 'front_desk', 1)`, [`front-desk-${uuid()}@integration.invalid`]);
    const actorId = Number(actorResult.insertId);
    await rawPool.execute('INSERT INTO staff_profiles (user_id, first_name, last_name) VALUES (?, ?, ?)',
      [actorId, 'Fixture', 'Operator']);

    const pool = new PoolFacade(rawPool);
    const service = createPreEnrollmentService({ getPool: async () => pool, sql,
      transactionFactory: (currentPool) => new Transaction(currentPool) });
    await service.create(actorId, paperRecord('900000000001'));
    const challenger = await service.create(actorId, paperRecord('900000000002'));
    let duplicateError = null;
    try {
      await service.update(actorId, challenger.id, 1, paperRecord('900000000001', { version: '1' }));
    } catch (error) {
      duplicateError = error;
    }
    assert.ok(duplicateError instanceof PreEnrollmentError);
    assert.equal(duplicateError.status, 409, 'editing the year/LRN into a conflict is a recoverable validation error');
    assert.deepEqual(duplicateError.fields, ['schoolYear', 'lrn']);

    const csrfToken = 'integration-csrf-token';
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.resolve(repoRoot, 'views'));
    app.use(express.urlencoded({ extended: false }));
    app.use((req, res, next) => {
      req.authUser = { id: actorId, role: 'front_desk', email: 'front-desk@integration.invalid' };
      req.session = { csrfToken };
      const navigation = require('../src/middleware/navigation').buildNavigation('front_desk', req.path);
      res.locals.currentUser = req.authUser;
      res.locals.csrfToken = csrfToken;
      res.locals.navigationItems = navigation.items;
      res.locals.navigationGroups = navigation.groups;
      res.locals.currentPage = navigation.currentPage;
      next();
    });
    app.use('/pre-enrollments', require('../src/middleware/roles').requireRole('front_desk'),
      require('../src/routes/preEnrollments').createPreEnrollmentRouter({ preEnrollmentService: service }));
    app.use((error, req, res, next) => { void error; void req; void next; res.status(500).send('route test failed'); });
    server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    async function postEdit(recordId, input) {
      return fetch(`${origin}/pre-enrollments/${encodeURIComponent(recordId)}`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        redirect: 'manual',
        body: new URLSearchParams({ ...input, version: '1', _csrf: csrfToken })
      });
    }

    const successful = await service.create(actorId, paperRecord('900000000003'));
    const successfulResponse = await postEdit(successful.id, paperRecord('900000000004', { firstName: 'Saved edit' }));
    assert.equal(successfulResponse.status, 303, 'the real Front Desk edit route redirects after a committed update');
    const saved = await service.get(actorId, successful.id);
    assert.equal(saved.first_name, 'Saved edit');
    assert.equal(Number(saved.version), 2);

    const conflictResponse = await postEdit(challenger.id, paperRecord('900000000001'));
    assert.equal(conflictResponse.status, 409, 'a duplicate year/LRN edit is a recoverable field conflict, not 503');
    const conflictHtml = await conflictResponse.text();
    assert.match(conflictHtml, /already exists/);
    assert.match(conflictHtml, /href="#pre-school-year"/);
    assert.match(conflictHtml, /href="#pre-lrn"/);
    const unchangedChallenger = await service.get(actorId, challenger.id);
    assert.equal(unchangedChallenger.lrn, '900000000002', 'the failed edit leaves the source paper record unchanged');
    assert.equal(Number(unchangedChallenger.version), 1);

    const racers = await Promise.all([
      service.create(actorId, paperRecord('900000000005')),
      service.create(actorId, paperRecord('900000000006'))
    ]);
    const raceResults = await Promise.all(racers.map((record) => postEdit(record.id, paperRecord('900000000007'))));
    const statuses = raceResults.map((response) => response.status).sort((left, right) => left - right);
    assert.deepEqual(statuses, [303, 409], 'one concurrent update wins and the other receives the unique-key conflict');
    const finalRacers = await Promise.all(racers.map((record) => service.get(actorId, record.id)));
    assert.equal(finalRacers.filter((record) => record.lrn === '900000000007').length, 1);
    assert.equal(finalRacers.filter((record) => record.lrn === '900000000005' || record.lrn === '900000000006').length, 1);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (rawPool) await rawPool.end();
    await admin.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
    await admin.end();
  }
});
