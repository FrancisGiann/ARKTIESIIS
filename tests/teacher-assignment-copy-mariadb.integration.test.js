'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { readSqlFile, readForwardMigrations } = require('../scripts/db-setup-v2');
const { PoolFacade, sql } = require('../src/config/database');
const { createTeacherGradeSubmissionService, TeacherGradeSubmissionError } = require('../src/services/teacherGradeSubmissionService');

const socketPath = process.env.TEACHER_ASSIGNMENT_COPY_TEST_SOCKET;
const user = process.env.TEACHER_ASSIGNMENT_COPY_TEST_USER || 'root';
const password = process.env.TEACHER_ASSIGNMENT_COPY_TEST_PASSWORD ?? '';

function uuid() { return crypto.randomUUID(); }

function disposableSocket(socket) {
  const resolved = path.resolve(socket || '');
  return path.isAbsolute(socket) && (resolved.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`)
    || resolved === path.resolve(os.homedir(), '.local/share/arktiesiis/local-mariadb/mariadb.sock'));
}

async function applyStatements(connection, statements) {
  for (const statement of statements) await connection.query(statement);
}

function selectedCopyInput(preview, choices) {
  const input = {
    sourceTermId: String(preview.sourceTerm.id), destinationTermId: String(preview.destinationTerm.id),
    previewToken: preview.snapshotToken
  };
  for (const section of preview.sections) {
    input[`targetSection_${section.sourceSectionId}`] = choices.sections[section.sourceSection.name] || 'skip';
    if (choices.create?.[section.sourceSection.name]) {
      const details = choices.create[section.sourceSection.name];
      for (const [key, value] of Object.entries(details)) input[`${key}_${section.sourceSectionId}`] = String(value);
    }
    for (const assignment of section.assignments) {
      input[`teacher_${assignment.id}`] = choices.teachers[assignment.subjectCode] || 'skip';
    }
  }
  return input;
}

test('whole-term assignment copy previews, preserves protected contexts, creates reviewed sections, deduplicates, and rejects stale state', {
  skip: !socketPath && 'Set TEACHER_ASSIGNMENT_COPY_TEST_SOCKET to a disposable MariaDB socket under /tmp.'
}, async () => {
  assert.equal(disposableSocket(socketPath), true, 'only a disposable MariaDB socket is accepted');
  const databaseName = `arktiesiis_term_copy_${process.pid}_${crypto.randomBytes(5).toString('hex')}`;
  const admin = mysql.createPool({ socketPath, user, password, connectionLimit: 2 });
  let appPool;
  try {
    await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    appPool = mysql.createPool({ socketPath, user, password, database: databaseName, connectionLimit: 8,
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

    async function addUser(role, emailName, { active = true, firstName = role, lastName = emailName } = {}) {
      const [result] = await appPool.execute(`INSERT INTO users (email, password_hash, role, is_active)
        VALUES (?, 'integration-only-not-a-login-hash', ?, ?)`, [`${emailName}-${uuid()}@integration.invalid`, role, active ? 1 : 0]);
      const id = Number(result.insertId);
      if (role === 'teacher') {
        await appPool.execute('INSERT INTO staff_profiles (user_id, first_name, last_name) VALUES (?, ?, ?)', [id, firstName, lastName]);
      }
      return id;
    }

    const registrarId = await addUser('registrar', 'registrar');
    const activeTeacherId = await addUser('teacher', 'active-teacher', { firstName: 'Active', lastName: 'Teacher' });
    const replacementTeacherId = await addUser('teacher', 'replacement-teacher', { firstName: 'Replacement', lastName: 'Teacher' });
    const inactiveTeacherId = await addUser('teacher', 'inactive-teacher', { active: false, firstName: 'Inactive', lastName: 'Teacher' });
    const [sourceTerm] = await appPool.execute('INSERT INTO academic_terms (school_year, term) VALUES (?, ?)', ['2025-2026', 'First']);
    const [destinationTerm] = await appPool.execute('INSERT INTO academic_terms (school_year, term) VALUES (?, ?)', ['2026-2027', 'First']);
    const sourceTermId = Number(sourceTerm.insertId);
    const destinationTermId = Number(destinationTerm.insertId);

    async function addSection(termId, name, gradeLevel, { track = 'Academic Track', cluster = 'ASSH (Arts, Social Science, and Humanities)' } = {}) {
      const [result] = await appPool.execute(`INSERT INTO sections
        (name, grade_level, academic_term_id, cluster, strand, adviser, modality, modular_subtype)
        VALUES (?, ?, ?, ?, ?, 'Adviser Example', 'face-to-face', NULL)`, [name, gradeLevel, termId, track, cluster]);
      return Number(result.insertId);
    }

    const sourceA = await addSection(sourceTermId, 'Section A', 'Grade 11');
    const sourceB = await addSection(sourceTermId, 'Section B', '11');
    const sourceC = await addSection(sourceTermId, 'Section C', 'G11');
    const destinationA = await addSection(destinationTermId, 'Section A', 'G11');
    const destinationOverride = await addSection(destinationTermId, 'Manual Override', 'Grade 11');
    const destinationWrongGrade = await addSection(destinationTermId, 'Wrong Grade', 'Grade 12');

    const subjectIds = {};
    for (const [code, name] of [['MATH1', 'Mathematics'], ['SCI1', 'Science'], ['ART1', 'Arts'], ['ENG1', 'English']]) {
      const [result] = await appPool.execute('INSERT INTO subjects (subject_code, subject_name) VALUES (?, ?)', [code, name]);
      subjectIds[code] = Number(result.insertId);
    }

    async function addAssignment(teacherId, termId, sectionId, subjectId, { active = true } = {}) {
      const [result] = await appPool.execute(`INSERT INTO teacher_assignments
        (teacher_id, academic_term_id, section_id, subject_id, assigned_by, is_active, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, ${active ? 'NULL' : 'UTC_TIMESTAMP(3)'})`,
      [teacherId, termId, sectionId, subjectId, registrarId, active ? 1 : 0]);
      return Number(result.insertId);
    }

    const sourceAssignments = {
      MATH1: await addAssignment(inactiveTeacherId, sourceTermId, sourceA, subjectIds.MATH1),
      SCI1: await addAssignment(activeTeacherId, sourceTermId, sourceA, subjectIds.SCI1),
      ART1: await addAssignment(inactiveTeacherId, sourceTermId, sourceA, subjectIds.ART1),
      ENG1: await addAssignment(inactiveTeacherId, sourceTermId, sourceB, subjectIds.ENG1)
    };
    await addAssignment(activeTeacherId, sourceTermId, sourceC, subjectIds.SCI1);

    const activeMathAssignment = await addAssignment(replacementTeacherId, destinationTermId, destinationA, subjectIds.MATH1);
    const approvedArtsAssignment = await addAssignment(replacementTeacherId, destinationTermId, destinationA, subjectIds.ART1, { active: false });
    await addAssignment(replacementTeacherId, destinationTermId, destinationWrongGrade, subjectIds.MATH1);
    const approvedSubmissionId = uuid();
    const [submissionResult] = await appPool.execute(`INSERT INTO teacher_grade_submissions
      (id, assignment_id, revision_number, submitted_by, school_year, grade_level, section_name, subject_id,
        subject_name, workbook_grade_level, workbook_section_name, workbook_subject_name, context_mismatch,
        original_filename, storage_key, file_size_bytes, status, decided_by, decided_at)
      VALUES (?, ?, 1, ?, '2026-2027', 'Grade 11', 'Section A', ?, 'Arts', 'Grade 11', 'Section A',
        'Arts', 0, 'approved.xlsx', ?, 100, 'approved', ?, UTC_TIMESTAMP(3))`,
    [approvedSubmissionId, approvedArtsAssignment, activeTeacherId, subjectIds.ART1, uuid(), registrarId]);
    assert.equal(Number(submissionResult.affectedRows), 1);

    const service = createTeacherGradeSubmissionService({ getPool: async () => new PoolFacade(appPool), sql, secret: 'term-copy-integration-session-secret' });
    const previewOptions = await service.listAssignmentCopyOptions(registrarId, { sourceTermId: String(sourceTermId), destinationTermId: String(destinationTermId) });
    const preview = previewOptions.preview;
    const groupA = preview.sections.find((group) => group.sourceSectionId === sourceA);
    const groupB = preview.sections.find((group) => group.sourceSectionId === sourceB);
    const groupC = preview.sections.find((group) => group.sourceSectionId === sourceC);
    assert.equal(groupA.suggestedDestinationSectionId, destinationA, 'Grade 11 and G11 normalize to a clear same-grade match');
    assert.equal(groupA.assignments.find((assignment) => assignment.subjectCode === 'MATH1').destinationStatus, 'active');
    assert.equal(groupA.assignments.find((assignment) => assignment.subjectCode === 'ART1').destinationStatus, 'approved');
    assert.equal(groupB.suggestedDestinationSectionId, null, 'a differently named section requires an explicit override or creation');
    assert.equal(groupC.suggestedDestinationSectionId, null);

    const choices = {
      sections: { 'Section A': `existing:${destinationA}`, 'Section B': `existing:${destinationOverride}`, 'Section C': 'create' },
      teachers: { MATH1: 'skip', SCI1: String(activeTeacherId), ART1: 'skip', ENG1: String(replacementTeacherId) },
      create: { 'Section C': {
        createName: 'Section C', createGrade: 'Grade 11',
        createProgram: 'Academic Track::ASSH (Arts, Social Science, and Humanities)',
        createAdviser: 'Adviser Example', createModality: 'face-to-face', createModularSubtype: ''
      } }
    };
    const firstInput = selectedCopyInput(preview, choices);
    const wrongGradeInput = { ...firstInput, [`targetSection_${sourceA}`]: `existing:${destinationWrongGrade}` };
    await assert.rejects(service.copyAssignmentsToTerm(registrarId, wrongGradeInput), /same grade level/);

    const firstCopy = await service.copyAssignmentsToTerm(registrarId, firstInput);
    assert.deepEqual(firstCopy, {
      sourceTermId, destinationTermId, copiedAssignments: 3,
      preservedActiveAssignments: 1, preservedApprovedContexts: 1, skippedAssignments: 0, createdSections: 1
    });
    assert.ok(sourceAssignments.MATH1 > 0 && sourceAssignments.ART1 > 0);
    assert.equal(Number(activeMathAssignment) > 0, true);

    const [createdSectionRows] = await appPool.execute('SELECT id FROM sections WHERE academic_term_id = ? AND name = ?', [destinationTermId, 'Section C']);
    assert.equal(createdSectionRows.length, 1);
    const createdSectionId = Number(createdSectionRows[0].id);
    const [newAssignments] = await appPool.execute(`SELECT section_id, subject_id, teacher_id FROM teacher_assignments
      WHERE academic_term_id = ? AND is_active = 1 ORDER BY section_id, subject_id`, [destinationTermId]);
    assert.equal(newAssignments.length, 5, 'three copied assignments are added alongside two protected active contexts');
    assert.ok(newAssignments.some((row) => Number(row.section_id) === destinationOverride && Number(row.subject_id) === subjectIds.ENG1 && Number(row.teacher_id) === replacementTeacherId));
    assert.ok(newAssignments.some((row) => Number(row.section_id) === createdSectionId && Number(row.subject_id) === subjectIds.SCI1 && Number(row.teacher_id) === activeTeacherId));
    const [approvedRows] = await appPool.execute('SELECT status FROM teacher_grade_submissions WHERE id = ?', [approvedSubmissionId]);
    assert.equal(approvedRows[0].status, 'approved');
    const [audits] = await appPool.execute(`SELECT action, entity_type FROM audit_logs
      WHERE entity_id = ? OR action = 'registrar.teacher_assignment_term_copy_completed'`, [String(createdSectionId)]);
    assert.ok(audits.some((row) => row.action === 'registrar.teacher_assignment_copy_section_created' && row.entity_type === 'section'));
    assert.ok(audits.some((row) => row.action === 'registrar.teacher_assignment_term_copy_completed'));
    const [scheduleRows] = await appPool.execute('SELECT COUNT(*) AS total FROM class_schedules');
    assert.equal(Number(scheduleRows[0].total), 0);

    const secondPreview = (await service.listAssignmentCopyOptions(registrarId, { sourceTermId: String(sourceTermId), destinationTermId: String(destinationTermId) })).preview;
    const secondChoices = {
      sections: { 'Section A': `existing:${destinationA}`, 'Section B': `existing:${destinationOverride}`, 'Section C': `existing:${createdSectionId}` },
      teachers: { MATH1: 'skip', SCI1: String(activeTeacherId), ART1: 'skip', ENG1: 'skip' }
    };
    const secondCopy = await service.copyAssignmentsToTerm(registrarId, selectedCopyInput(secondPreview, secondChoices));
    assert.deepEqual(secondCopy, {
      sourceTermId, destinationTermId, copiedAssignments: 0,
      preservedActiveAssignments: 4, preservedApprovedContexts: 1, skippedAssignments: 0, createdSections: 0
    });

    const stalePreview = (await service.listAssignmentCopyOptions(registrarId, { sourceTermId: String(sourceTermId), destinationTermId: String(destinationTermId) })).preview;
    await addUser('teacher', 'new-active-teacher', { firstName: 'New', lastName: 'Teacher' });
    await assert.rejects(service.copyAssignmentsToTerm(registrarId, {
      sourceTermId: String(sourceTermId), destinationTermId: String(destinationTermId), previewToken: stalePreview.snapshotToken
    }), (error) => error instanceof TeacherGradeSubmissionError && error.status === 409 && /changed after preview/.test(error.message));

    const [finalCounts] = await appPool.execute(`SELECT
      (SELECT COUNT(*) FROM teacher_assignments WHERE academic_term_id = ? AND is_active = 1) AS active_assignments,
      (SELECT COUNT(*) FROM sections WHERE academic_term_id = ? AND name = 'Section C') AS created_sections`, [destinationTermId, destinationTermId]);
    assert.equal(Number(finalCounts[0].active_assignments), 5);
    assert.equal(Number(finalCounts[0].created_sections), 1);
  } finally {
    if (appPool) await appPool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS \`${databaseName}\``).catch(() => {});
    await admin.end();
  }
});
