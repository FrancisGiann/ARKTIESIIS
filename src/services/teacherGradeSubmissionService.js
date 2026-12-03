const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { getPool: defaultGetPool, sql: defaultSql, isDuplicateKeyError } = require('../config/database');
const defaultEnvironment = require('../config/environment');
const { StudentRecordsError, validateSection } = require('./studentRecordsService');

const ID_PATTERN = /^\d{1,10}$/;
const UUID_PATTERN = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_WORKBOOK_BYTES = 5 * 1024 * 1024;
const STAGING_TTL_MS = 30 * 60 * 1000;
const MAX_TERM_COPY_ASSIGNMENTS = 300;
const MAX_TERM_COPY_SECTIONS = 100;

class TeacherGradeSubmissionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'TeacherGradeSubmissionError';
    this.status = status;
  }
}

function normalizeId(value) {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !ID_PATTERN.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function normalizeUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value.toLowerCase() : null;
}

function comparableGradeLevel(value) {
  const text = typeof value === 'string' ? value.trim().toLocaleLowerCase() : '';
  const match = text.match(/^(?:grade\s*|g\s*)?(\d{1,2})(?:st|nd|rd|th)?$/);
  return match ? `grade ${Number(match[1])}` : text;
}

function cleanFilename(value) {
  if (typeof value !== 'string') return 'teacher-grade-record.xlsx';
  const filename = path.basename(value.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!filename || filename.length > 255 || path.extname(filename).toLowerCase() !== '.xlsx') {
    throw new TeacherGradeSubmissionError('The workbook filename must end in .xlsx and be 255 characters or fewer.');
  }
  return filename;
}

function validateWorkbook(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.length > MAX_WORKBOOK_BYTES
    || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new TeacherGradeSubmissionError('Choose one valid XLSX workbook no larger than 5 MB.');
  }
}

function printableReason(value, label, required) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!required && !reason) return null;
  if (reason.length < 5 || reason.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(reason)) {
    throw new TeacherGradeSubmissionError(`${label} must be 5–500 printable characters.`);
  }
  return reason;
}

function createTeacherGradeSubmissionService({
  getPool = defaultGetPool,
  sql = defaultSql,
  storageDirectory = path.resolve(__dirname, '../../storage/uploads'),
  secret = defaultEnvironment.sessionSecret,
  transactionFactory = (pool) => new sql.Transaction(pool)
} = {}) {
  const stagingDirectory = path.join(storageDirectory, 'teacher-grade-staging');
  const submissionDirectory = path.join(storageDirectory, 'teacher-grade-submissions');

  async function ensurePrivateDirectory(directory) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
  }

  async function runTransaction(callback) {
    const pool = await getPool();
    const transaction = transactionFactory(pool);
    let started = false;
    try {
      await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
      started = true;
      const value = await callback(transaction);
      await transaction.commit();
      started = false;
      return value;
    } catch (error) {
      if (started) await transaction.rollback().catch(() => {});
      throw error;
    }
  }

  async function requireActor(request, actorId, roles) {
    const actor = await request.input('actorId', sql.Int, actorId)
      .query('SELECT id, role FROM users WHERE id = @actorId AND is_active = 1 FOR UPDATE');
    if (!actor.recordset?.length || !roles.includes(actor.recordset[0].role)) {
      throw new TeacherGradeSubmissionError('Your grade-submission access is no longer active. Sign in again.', 403);
    }
    return actor.recordset[0];
  }

  async function writeAudit(transaction, { actorId, action, entityType = 'teacher_grade_submission', entityId, details }) {
    await transaction.request()
      .input('actorId', sql.Int, actorId)
      .input('action', sql.NVarChar(100), action)
      .input('entityType', sql.NVarChar(100), entityType)
      .input('entityId', sql.NVarChar(100), String(entityId))
      .input('detailsJson', sql.NVarChar(sql.MAX), JSON.stringify(details))
      .query(`INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details_json)
        VALUES (@actorId, @action, @entityType, @entityId, @detailsJson)`);
  }

  function sessionFingerprint(sessionId) {
    return crypto.createHmac('sha256', secret).update(`grade-import-session:${sessionId}`).digest('hex');
  }

  async function requireOwnedPreview(request, actorId, previewId, sessionId) {
    const result = await request
      .input('previewId', sql.UniqueIdentifier, previewId)
      .input('actorId', sql.Int, actorId)
      .input('sessionFingerprint', sql.Char(64), sessionFingerprint(sessionId))
      .query(`SELECT id FROM grade_import_previews
        WHERE id = @previewId AND uploaded_by = @actorId AND session_fingerprint = @sessionFingerprint
          AND status = 'ready' AND expires_at > UTC_TIMESTAMP(3) FOR UPDATE`);
    if (!result.recordset?.length) throw new TeacherGradeSubmissionError('This workbook preview expired. Upload the workbook again.', 404);
  }

  async function requireAssignedPreview(request, actorId, assignmentId, previewId, sessionId) {
    const result = await request
      .input('assignmentId', sql.Int, assignmentId)
      .input('previewId', sql.UniqueIdentifier, previewId)
      .input('actorId', sql.Int, actorId)
      .input('sessionFingerprint', sql.Char(64), sessionFingerprint(sessionId))
      .query(`SELECT p.id FROM grade_import_previews AS p
        INNER JOIN teacher_assignments AS a
          ON a.teacher_id = p.uploaded_by AND a.academic_term_id = p.academic_term_id AND a.subject_id = p.subject_id
        INNER JOIN academic_terms AS term ON term.id = a.academic_term_id
        INNER JOIN sections AS sec ON sec.id = a.section_id AND sec.academic_term_id = a.academic_term_id
        INNER JOIN subjects AS sub ON sub.id = a.subject_id
        WHERE p.id = @previewId AND p.uploaded_by = @actorId AND p.session_fingerprint = @sessionFingerprint
          AND p.status = 'ready' AND p.expires_at > UTC_TIMESTAMP(3)
          AND a.id = @assignmentId AND a.is_active = 1
          AND EXISTS (SELECT 1 FROM users AS teacher WHERE teacher.id = @actorId
            AND teacher.role = 'teacher' AND teacher.is_active = 1)
          AND p.school_year = term.school_year AND p.grade_level = sec.grade_level
          AND p.section_name = sec.name AND p.subject_name = sub.subject_name FOR UPDATE`);
    if (!result.recordset?.length) throw new TeacherGradeSubmissionError('This workbook preview or class assignment is no longer available.', 404);
  }

  async function pruneStagingDirectory() {
    const currentTime = Date.now();
    let filenames = [];
    try { filenames = await fs.readdir(stagingDirectory); } catch { return; }
    await Promise.all(filenames.filter((filename) => /^[\da-f-]{36}\.xlsx$/i.test(filename)).map(async (filename) => {
      const filePath = path.join(stagingDirectory, filename);
      try {
        const stat = await fs.stat(filePath);
        if (stat.isFile() && currentTime - stat.mtimeMs > STAGING_TTL_MS) await fs.unlink(filePath);
      } catch { /* Ignore files already removed by a concurrent request. */ }
    }));
  }

  async function listAssignmentOptions(actorId, filterInput = {}) {
    const pool = await getPool();
    await requireActor(pool.request(), actorId, ['database_admin', 'registrar']);
    const filters = typeof filterInput === 'string' ? { termId: filterInput } : filterInput || {};
    const termInput = filters.termId ?? '';
    const sectionInput = filters.sectionId ?? '';
    const requestedTermId = termInput === '' ? null : normalizeId(termInput);
    const requestedSectionId = sectionInput === '' ? null : normalizeId(sectionInput);
    if ((termInput !== '' && !requestedTermId) || (sectionInput !== '' && !requestedSectionId)) {
      throw new TeacherGradeSubmissionError('Choose a valid term and section filter.');
    }
    const termsResult = await pool.request().query(`SELECT id, school_year, term, is_current
      FROM academic_terms ORDER BY is_current DESC, id DESC`);
    const terms = termsResult.recordset || [];
    if (requestedTermId && !terms.some((term) => Number(term.id) === requestedTermId)) {
      throw new TeacherGradeSubmissionError('Choose a valid academic term.');
    }
    const selectedTermId = requestedTermId
      || terms.find((term) => term.is_current === true || term.is_current === 1)?.id
      || terms[0]?.id
      || null;
    const [sectionResult, subjects, teachers] = await Promise.all([
      selectedTermId
        ? pool.request().input('termId', sql.Int, selectedTermId).query(`SELECT sec.id, sec.academic_term_id,
            sec.name, sec.grade_level, term.school_year, term.term
          FROM sections AS sec INNER JOIN academic_terms AS term ON term.id = sec.academic_term_id
          WHERE sec.academic_term_id = @termId ORDER BY sec.grade_level, sec.name`)
        : Promise.resolve({ recordset: [] }),
      pool.request().query('SELECT id, subject_code, subject_name FROM subjects ORDER BY subject_code'),
      pool.request().query(`SELECT u.id, u.email, sp.first_name, sp.last_name
        FROM users AS u INNER JOIN staff_profiles AS sp ON sp.user_id = u.id
        WHERE u.role = 'teacher' AND u.is_active = 1 ORDER BY sp.last_name, sp.first_name`)
    ]);
    const sections = sectionResult.recordset || [];
    const selectedSection = requestedSectionId
      ? sections.find((section) => Number(section.id) === requestedSectionId)
      : null;
    const selectedSectionId = selectedSection?.id || null;
    const sectionFilterNotice = requestedSectionId && !selectedSection
      ? 'That section belongs to a different term. Choose a section from the selected term.'
      : null;
    const assignmentsResult = await pool.request()
      .input('termId', sql.Int, selectedTermId)
      .input('sectionId', sql.Int, selectedSectionId)
      .query(`SELECT a.id, a.teacher_id, a.academic_term_id, a.section_id, a.subject_id,
          a.is_active, a.created_at, a.revoked_at, t.school_year, t.term, sec.name AS section_name,
          sec.grade_level, sub.subject_code, sub.subject_name, sp.first_name, sp.last_name,
          (SELECT COUNT(*) FROM enrollments AS e
            INNER JOIN students AS st ON st.id = e.student_id AND st.status = 'active'
            INNER JOIN student_subjects AS ss ON ss.enrollment_id = e.id AND ss.subject_id = a.subject_id
            WHERE e.academic_term_id = a.academic_term_id AND e.section_id = a.section_id
              AND e.enrollment_status = 'enrolled') AS roster_count,
          (SELECT s.status FROM teacher_grade_submissions AS s
            WHERE s.assignment_id = a.id ORDER BY s.revision_number DESC LIMIT 1) AS latest_submission_status
        FROM teacher_assignments AS a
        INNER JOIN academic_terms AS t ON t.id = a.academic_term_id
        INNER JOIN sections AS sec ON sec.id = a.section_id AND sec.academic_term_id = a.academic_term_id
        INNER JOIN subjects AS sub ON sub.id = a.subject_id
        INNER JOIN staff_profiles AS sp ON sp.user_id = a.teacher_id
        WHERE a.academic_term_id = @termId AND (@sectionId IS NULL OR a.section_id = @sectionId)
        ORDER BY a.is_active DESC, t.school_year DESC, t.term, sec.grade_level, sec.name, sub.subject_code`);
    return {
      terms, sections, subjects: subjects.recordset || [], teachers: teachers.recordset || [],
      assignments: assignmentsResult.recordset || [], selectedTermId, selectedSectionId, sectionFilterNotice
    };
  }

  async function createAssignment(actorId, input = {}) {
    const teacherId = normalizeId(input.teacherId);
    const termId = normalizeId(input.academicTermId);
    const sectionId = normalizeId(input.sectionId);
    const subjectId = normalizeId(input.subjectId);
    if (!teacherId || !termId || !sectionId || !subjectId) {
      throw new TeacherGradeSubmissionError('Choose an active teacher, term, section, and subject.');
    }
    return runTransaction(async (transaction) => {
      const actor = await requireActor(transaction.request(), actorId, ['database_admin', 'registrar']);
      const teacher = await transaction.request().input('teacherId', sql.Int, teacherId)
        .query(`SELECT id FROM users
          WHERE id = @teacherId AND role = 'teacher' AND is_active = 1 FOR UPDATE`);
      if (!teacher.recordset?.length) throw new TeacherGradeSubmissionError('Choose an active teacher account.', 409);
      const context = await transaction.request()
        .input('termId', sql.Int, termId).input('sectionId', sql.Int, sectionId).input('subjectId', sql.Int, subjectId)
        .query(`SELECT term.school_year, term.term, sec.name, sec.grade_level, sub.subject_name
          FROM academic_terms AS term
          INNER JOIN sections AS sec
            ON sec.academic_term_id = term.id AND sec.id = @sectionId
          INNER JOIN subjects AS sub ON sub.id = @subjectId
          WHERE term.id = @termId FOR UPDATE`);
      if (!context.recordset?.length) throw new TeacherGradeSubmissionError('The selected term, section, or subject is unavailable.', 404);
      const approved = await transaction.request()
        .input('termId', sql.Int, termId).input('sectionId', sql.Int, sectionId).input('subjectId', sql.Int, subjectId)
        .query(`SELECT s.id
          FROM teacher_grade_submissions AS s
          INNER JOIN teacher_assignments AS a ON a.id = s.assignment_id
          WHERE a.academic_term_id = @termId AND a.section_id = @sectionId AND a.subject_id = @subjectId
            AND s.status = 'approved' LIMIT 1 FOR UPDATE`);
      if (approved.recordset?.length) {
        throw new TeacherGradeSubmissionError('This term, section, and subject already has an approved workbook.', 409);
      }
      const active = await transaction.request()
        .input('termId', sql.Int, termId).input('sectionId', sql.Int, sectionId).input('subjectId', sql.Int, subjectId)
        .query(`SELECT id FROM teacher_assignments
          WHERE academic_term_id = @termId AND section_id = @sectionId AND subject_id = @subjectId AND is_active = 1 FOR UPDATE`);
      if (active.recordset?.length) throw new TeacherGradeSubmissionError('This class context already has an active teacher assignment. Revoke it before reassigning.', 409);
      const inserted = await transaction.request()
        .input('teacherId', sql.Int, teacherId).input('termId', sql.Int, termId)
        .input('sectionId', sql.Int, sectionId).input('subjectId', sql.Int, subjectId).input('actorId', sql.Int, actor.id)
        .query(`INSERT INTO teacher_assignments
          (teacher_id, academic_term_id, section_id, subject_id, assigned_by)
          VALUES (@teacherId, @termId, @sectionId, @subjectId, @actorId)`);
      const assignmentId = inserted.insertId;
      if (!assignmentId) throw new Error('Teacher assignment insert returned no identifier.');
      await writeAudit(transaction, {
        actorId: actor.id, action: `${actor.role}.teacher_assignment_created`, entityId: assignmentId,
        details: { schoolYear: context.recordset[0].school_year, term: context.recordset[0].term, sectionId, subjectId, teacherId }
      });
      return assignmentId;
    });
  }

  async function revokeAssignment(actorId, assignmentIdValue) {
    const assignmentId = normalizeId(assignmentIdValue);
    if (!assignmentId) throw new TeacherGradeSubmissionError('Teacher assignment not found.', 404);
    return runTransaction(async (transaction) => {
      const actor = await requireActor(transaction.request(), actorId, ['database_admin', 'registrar']);
      const assignmentResult = await transaction.request().input('assignmentId', sql.Int, assignmentId)
        .query(`SELECT id, teacher_id, academic_term_id, section_id, subject_id
          FROM teacher_assignments WHERE id = @assignmentId AND is_active = 1 FOR UPDATE`);
      const assignment = assignmentResult.recordset?.[0];
      if (!assignment) throw new TeacherGradeSubmissionError('Active teacher assignment not found.', 404);
      const pending = await transaction.request().input('assignmentId', sql.Int, assignmentId)
        .query(`SELECT id FROM teacher_grade_submissions
          WHERE assignment_id = @assignmentId AND status IN ('pending', 'correction_requested') FOR UPDATE`);
      if (pending.recordset?.length) throw new TeacherGradeSubmissionError('Resolve the pending workbook or correction request before revoking this assignment.', 409);
      await transaction.request().input('assignmentId', sql.Int, assignmentId)
        .query('UPDATE teacher_assignments SET is_active = 0, revoked_at = UTC_TIMESTAMP(3) WHERE id = @assignmentId AND is_active = 1');
      await writeAudit(transaction, {
        actorId: actor.id, action: `${actor.role}.teacher_assignment_revoked`, entityId: assignmentId,
        details: { teacherId: assignment.teacher_id, schoolYearTermId: assignment.academic_term_id, sectionId: assignment.section_id, subjectId: assignment.subject_id }
      });
      return assignmentId;
    });
  }

  function normalizeTermCopyId(value, label) {
    const id = normalizeId(value);
    if (!id) throw new TeacherGradeSubmissionError(`Choose a valid ${label}.`);
    return id;
  }

  function normalizeCopyField(input, key) {
    const value = input?.[key];
    return typeof value === 'string' ? value : '';
  }

  function termCopySnapshotToken(actorId, state) {
    const payload = JSON.stringify({
      sourceTerm: [state.sourceTerm.id, state.sourceTerm.school_year, state.sourceTerm.term],
      destinationTerm: [state.destinationTerm.id, state.destinationTerm.school_year, state.destinationTerm.term],
      sourceAssignments: state.sourceAssignments.map((row) => [
        row.assignment_id, row.teacher_id, row.teacher_role, row.teacher_is_active,
        row.academic_term_id, row.source_section_id, row.source_section_name, row.source_grade_level,
        row.source_track, row.source_cluster, row.source_adviser, row.source_modality,
        row.source_modular_subtype, row.subject_id, row.subject_code, row.subject_name
      ]),
      destinationSections: state.destinationSections.map((row) => [
        row.id, row.name, row.grade_level, row.track, row.cluster, row.adviser, row.modality, row.modular_subtype
      ]),
      activeTeachers: state.teachers.map((row) => Number(row.id)).sort((left, right) => left - right),
      destinationAssignments: state.destinationAssignments.map((row) => [row.section_id, row.subject_id, row.teacher_id]),
      approvedContexts: state.approvedContexts.map((row) => [row.section_id, row.subject_id])
    });
    return crypto.createHmac('sha256', secret)
      .update(`teacher-assignment-term-copy:${actorId}:${payload}`)
      .digest('hex');
  }

  async function loadAssignmentCopyState(requestFactory, sourceTermId, destinationTermId, { lock = false } = {}) {
    const lockClause = lock ? ' FOR UPDATE' : '';
    const termsResult = await requestFactory().input('sourceTermId', sql.Int, sourceTermId)
      .input('destinationTermId', sql.Int, destinationTermId)
      .query(`SELECT id, school_year, term, is_current FROM academic_terms
        WHERE id IN (@sourceTermId, @destinationTermId) ORDER BY id${lockClause}`);
    const termsById = new Map((termsResult.recordset || []).map((term) => [Number(term.id), term]));
    const sourceTerm = termsById.get(sourceTermId);
    const destinationTerm = termsById.get(destinationTermId);
    if (!sourceTerm || !destinationTerm) throw new TeacherGradeSubmissionError('Choose two existing academic terms.', 404);

    const sourceResult = await requestFactory().input('sourceTermId', sql.Int, sourceTermId)
      .query(`SELECT a.id AS assignment_id, a.teacher_id, a.academic_term_id,
          sec.id AS source_section_id, sec.name AS source_section_name, sec.grade_level AS source_grade_level,
          sec.cluster AS source_track, sec.strand AS source_cluster, sec.adviser AS source_adviser,
          sec.modality AS source_modality, sec.modular_subtype AS source_modular_subtype,
          sub.id AS subject_id, sub.subject_code, sub.subject_name,
          teacher.role AS teacher_role, teacher.is_active AS teacher_is_active,
          profile.first_name AS teacher_first_name, profile.last_name AS teacher_last_name
        FROM teacher_assignments AS a
        INNER JOIN sections AS sec ON sec.id = a.section_id AND sec.academic_term_id = a.academic_term_id
        INNER JOIN subjects AS sub ON sub.id = a.subject_id
        LEFT JOIN users AS teacher ON teacher.id = a.teacher_id
        LEFT JOIN staff_profiles AS profile ON profile.user_id = a.teacher_id
        WHERE a.academic_term_id = @sourceTermId AND a.is_active = 1
        ORDER BY sec.grade_level, sec.name, sub.subject_code, a.id${lockClause}`);
    const sourceAssignments = sourceResult.recordset || [];
    if (sourceAssignments.length > MAX_TERM_COPY_ASSIGNMENTS) {
      throw new TeacherGradeSubmissionError(`This term has more than ${MAX_TERM_COPY_ASSIGNMENTS} active assignments. Copy a smaller source term or contact the database administrator.`, 409);
    }
    const destinationSectionResult = await requestFactory().input('destinationTermId', sql.Int, destinationTermId)
      .query(`SELECT id, name, grade_level, cluster AS track, strand AS cluster, adviser, modality, modular_subtype
        FROM sections WHERE academic_term_id = @destinationTermId ORDER BY grade_level, name, id${lockClause}`);
    const destinationSections = destinationSectionResult.recordset || [];
    if (destinationSections.length > MAX_TERM_COPY_SECTIONS) {
      throw new TeacherGradeSubmissionError(`The destination term has more than ${MAX_TERM_COPY_SECTIONS} sections. Narrow the destination term before copying assignments.`, 409);
    }
    const [teacherResult, destinationAssignmentResult, approvedResult] = await Promise.all([
      requestFactory().query(`SELECT u.id, u.email, sp.first_name, sp.last_name
        FROM users AS u INNER JOIN staff_profiles AS sp ON sp.user_id = u.id
        WHERE u.role = 'teacher' AND u.is_active = 1 ORDER BY sp.last_name, sp.first_name${lockClause}`),
      requestFactory().input('destinationTermId', sql.Int, destinationTermId).query(`SELECT section_id, subject_id, teacher_id
        FROM teacher_assignments WHERE academic_term_id = @destinationTermId AND is_active = 1
        ORDER BY section_id, subject_id, id${lockClause}`),
      requestFactory().input('destinationTermId', sql.Int, destinationTermId).query(`SELECT a.section_id, a.subject_id, submission.id AS submission_id
        FROM teacher_grade_submissions AS submission
        INNER JOIN teacher_assignments AS a ON a.id = submission.assignment_id
        WHERE a.academic_term_id = @destinationTermId AND submission.status = 'approved'
        ORDER BY a.section_id, a.subject_id, submission.id${lockClause}`)
    ]);
    const approvedByContext = new Map();
    for (const row of approvedResult.recordset || []) {
      const key = `${Number(row.section_id)}:${Number(row.subject_id)}`;
      if (!approvedByContext.has(key)) approvedByContext.set(key, { section_id: Number(row.section_id), subject_id: Number(row.subject_id) });
    }
    return {
      sourceTerm, destinationTerm, sourceAssignments, destinationSections,
      teachers: teacherResult.recordset || [],
      destinationAssignments: destinationAssignmentResult.recordset || [],
      approvedContexts: [...approvedByContext.values()]
    };
  }

  function destinationSectionMatch(source, destinationSections) {
    const normalize = (value) => String(value || '').trim().toLocaleLowerCase();
    const matches = destinationSections.filter((section) => normalize(section.name) === normalize(source.source_section_name)
      && comparableGradeLevel(section.grade_level) === comparableGradeLevel(source.source_grade_level));
    return matches.length === 1 ? matches[0] : null;
  }

  function groupAssignmentCopyPreview(state, snapshotToken) {
    const groups = new Map();
    const activeTeacherIds = new Set(state.teachers.map((teacher) => Number(teacher.id)));
    const activeDestinationKeys = new Set(state.destinationAssignments.map((row) => `${Number(row.section_id)}:${Number(row.subject_id)}`));
    const approvedDestinationKeys = new Set(state.approvedContexts.map((row) => `${Number(row.section_id)}:${Number(row.subject_id)}`));
    for (const assignment of state.sourceAssignments) {
      const key = Number(assignment.source_section_id);
      if (!groups.has(key)) {
        const matchedSection = destinationSectionMatch(assignment, state.destinationSections);
        groups.set(key, {
          sourceSectionId: key,
          sourceSection: {
            id: key, name: assignment.source_section_name, grade_level: assignment.source_grade_level,
            track: assignment.source_track, cluster: assignment.source_cluster, adviser: assignment.source_adviser,
            modality: assignment.source_modality, modular_subtype: assignment.source_modular_subtype
          },
          suggestedDestinationSectionId: matchedSection ? Number(matchedSection.id) : null,
          assignments: []
        });
      }
      groups.get(key).assignments.push({
        id: Number(assignment.assignment_id), teacherId: Number(assignment.teacher_id),
        teacherName: [assignment.teacher_last_name, assignment.teacher_first_name].filter(Boolean).join(', '),
        teacherAvailable: activeTeacherIds.has(Number(assignment.teacher_id)),
        subjectId: Number(assignment.subject_id), subjectCode: assignment.subject_code,
        subjectName: assignment.subject_name,
        destinationStatus: (() => {
          const targetSectionId = groups.get(key).suggestedDestinationSectionId;
          const contextKey = targetSectionId ? `${targetSectionId}:${Number(assignment.subject_id)}` : '';
          return activeDestinationKeys.has(contextKey) ? 'active'
            : approvedDestinationKeys.has(contextKey) ? 'approved' : '';
        })()
      });
    }
    return { sections: [...groups.values()], snapshotToken };
  }

  async function listAssignmentCopyOptions(actorId, filters = {}) {
    const pool = await getPool();
    await requireActor(pool.request(), actorId, ['registrar']);
    const termResult = await pool.request().query(`SELECT id, school_year, term, is_current
      FROM academic_terms ORDER BY is_current DESC, id DESC`);
    const terms = termResult.recordset || [];
    const sourceTermId = filters.sourceTermId ? normalizeTermCopyId(filters.sourceTermId, 'source term') : null;
    const destinationTermId = filters.destinationTermId ? normalizeTermCopyId(filters.destinationTermId, 'destination term') : null;
    if (sourceTermId && !terms.some((term) => Number(term.id) === sourceTermId)) throw new TeacherGradeSubmissionError('Choose an existing source academic term.', 404);
    if (destinationTermId && !terms.some((term) => Number(term.id) === destinationTermId)) throw new TeacherGradeSubmissionError('Choose an existing destination academic term.', 404);
    if (!sourceTermId || !destinationTermId) return { terms, sourceTermId, destinationTermId, preview: null };
    if (sourceTermId === destinationTermId) throw new TeacherGradeSubmissionError('Choose two different academic terms.');
    const state = await loadAssignmentCopyState(() => pool.request(), sourceTermId, destinationTermId);
    const snapshotToken = termCopySnapshotToken(actorId, state);
    return {
      terms, sourceTermId, destinationTermId,
      preview: {
        ...groupAssignmentCopyPreview(state, snapshotToken),
        sourceTerm: state.sourceTerm, destinationTerm: state.destinationTerm,
        destinationSections: state.destinationSections, teachers: state.teachers,
        assignmentCount: state.sourceAssignments.length
      }
    };
  }

  async function copyAssignmentsToTerm(actorId, input = {}) {
    const sourceTermId = normalizeTermCopyId(input.sourceTermId, 'source term');
    const destinationTermId = normalizeTermCopyId(input.destinationTermId, 'destination term');
    const previewToken = normalizeCopyField(input, 'previewToken');
    if (sourceTermId === destinationTermId) throw new TeacherGradeSubmissionError('Choose two different academic terms.');
    if (!/^[0-9a-f]{64}$/i.test(previewToken)) throw new TeacherGradeSubmissionError('Reload the assignment preview before confirming the copy.', 409);
    try {
      return await runTransaction(async (transaction) => {
        const actor = await requireActor(transaction.request(), actorId, ['registrar']);
        const state = await loadAssignmentCopyState(() => transaction.request(), sourceTermId, destinationTermId, { lock: true });
        const freshToken = termCopySnapshotToken(actor.id, state);
        if (!crypto.timingSafeEqual(Buffer.from(previewToken, 'hex'), Buffer.from(freshToken, 'hex'))) {
          throw new TeacherGradeSubmissionError('The source assignments or destination setup changed after preview. Review the updated term preview before confirming.', 409);
        }

        const sectionsById = new Map(state.destinationSections.map((section) => [Number(section.id), section]));
        const sectionChoices = new Map();
        for (const group of groupAssignmentCopyPreview(state, freshToken).sections) {
          const sourceId = group.sourceSectionId;
          const rawChoice = normalizeCopyField(input, `targetSection_${sourceId}`);
          if (rawChoice === 'skip') {
            sectionChoices.set(sourceId, { mode: 'skip' });
          } else if (rawChoice === 'create') {
            sectionChoices.set(sourceId, { mode: 'create', source: group.sourceSection });
          } else {
            const match = rawChoice.match(/^existing:(\d{1,10})$/);
            const targetId = match ? normalizeId(match[1]) : null;
            if (!targetId || !sectionsById.has(targetId)) throw new TeacherGradeSubmissionError('Choose a destination section from the selected term.');
            const targetSection = sectionsById.get(targetId);
            if (comparableGradeLevel(targetSection.grade_level) !== comparableGradeLevel(group.sourceSection.grade_level)) {
              throw new TeacherGradeSubmissionError('Choose a destination section with the same grade level as the source section.');
            }
            sectionChoices.set(sourceId, { mode: 'existing', sectionId: targetId });
          }
        }

        const activeTeachers = new Set(state.teachers.map((teacher) => Number(teacher.id)));
        const activeDestinations = new Set(state.destinationAssignments.map((row) => `${Number(row.section_id)}:${Number(row.subject_id)}`));
        const approvedDestinations = new Set(state.approvedContexts.map((row) => `${Number(row.section_id)}:${Number(row.subject_id)}`));
        const plans = [];
        const createSourceIds = new Set();
        let skippedAssignments = 0;
        for (const assignment of state.sourceAssignments) {
          const sourceSectionId = Number(assignment.source_section_id);
          const sectionChoice = sectionChoices.get(sourceSectionId);
          const teacherInput = normalizeCopyField(input, `teacher_${assignment.assignment_id}`);
          if (!sectionChoice) throw new TeacherGradeSubmissionError('Choose a destination action for each source section.');
          if (sectionChoice.mode === 'skip') { skippedAssignments += 1; continue; }
          const existingSectionId = sectionChoice.mode === 'existing' ? sectionChoice.sectionId : null;
          const destinationContext = existingSectionId ? `${existingSectionId}:${Number(assignment.subject_id)}` : '';
          if (activeDestinations.has(destinationContext)) {
            plans.push({ assignment, sourceSectionId, sectionChoice, preserveStatus: 'active' });
            continue;
          }
          if (approvedDestinations.has(destinationContext)) {
            plans.push({ assignment, sourceSectionId, sectionChoice, preserveStatus: 'approved' });
            continue;
          }
          if (teacherInput === 'skip') { skippedAssignments += 1; continue; }
          if (!teacherInput) throw new TeacherGradeSubmissionError(`Choose an active teacher for ${assignment.subject_code}, or explicitly skip that assignment.`);
          const teacherId = normalizeId(teacherInput);
          if (!teacherId || !activeTeachers.has(teacherId)) {
            throw new TeacherGradeSubmissionError(`Choose an active teacher for ${assignment.subject_code}, or skip that assignment.`, 409);
          }
          if (sectionChoice.mode === 'create') createSourceIds.add(sourceSectionId);
          plans.push({ assignment, sourceSectionId, sectionChoice, teacherId });
        }

        const createdSectionIds = new Map();
        for (const sourceSectionId of createSourceIds) {
          let validated;
          const program = normalizeCopyField(input, `createProgram_${sourceSectionId}`);
          const programParts = program.split('::');
          const track = programParts.length === 2 ? programParts[0] : '';
          const cluster = programParts.length === 2 ? programParts[1] : '';
          try {
            validated = validateSection({
              name: normalizeCopyField(input, `createName_${sourceSectionId}`),
              gradeLevel: normalizeCopyField(input, `createGrade_${sourceSectionId}`),
              academicTermId: String(destinationTermId),
              track,
              cluster,
              adviser: normalizeCopyField(input, `createAdviser_${sourceSectionId}`),
              modality: normalizeCopyField(input, `createModality_${sourceSectionId}`),
              modularSubtype: normalizeCopyField(input, `createModularSubtype_${sourceSectionId}`)
            });
          } catch (error) {
            if (error instanceof StudentRecordsError) throw new TeacherGradeSubmissionError(error.message, error.status);
            throw error;
          }
          const sourceSection = sectionChoices.get(sourceSectionId).source;
          if (comparableGradeLevel(validated.gradeLevel) !== comparableGradeLevel(sourceSection.grade_level)) {
            throw new TeacherGradeSubmissionError('A created destination section must keep the source section grade level.', 409);
          }
          const duplicate = await transaction.request()
            .input('termId', sql.Int, destinationTermId)
            .input('name', sql.NVarChar(100), validated.name)
            .query('SELECT id FROM sections WHERE academic_term_id = @termId AND name = @name FOR UPDATE');
          if (duplicate.recordset?.length) throw new TeacherGradeSubmissionError(`Section “${validated.name}” already exists in the destination term. Choose it in the preview instead of creating another.`, 409);
          const inserted = await transaction.request()
            .input('termId', sql.Int, destinationTermId).input('name', sql.NVarChar(100), validated.name)
            .input('gradeLevel', sql.NVarChar(50), validated.gradeLevel)
            .input('track', sql.NVarChar(80), validated.cluster).input('cluster', sql.NVarChar(80), validated.strand)
            .input('adviser', sql.NVarChar(160), validated.adviser).input('modality', sql.NVarChar(30), validated.modality)
            .input('modularSubtype', sql.NVarChar(80), validated.modularSubtype)
            .query(`INSERT INTO sections (name, grade_level, academic_term_id, cluster, strand, adviser, modality, modular_subtype)
              VALUES (@name, @gradeLevel, @termId, @track, @cluster, @adviser, @modality, @modularSubtype)`);
          const sectionId = Number(inserted.insertId);
          if (!Number.isSafeInteger(sectionId) || sectionId < 1) throw new Error('Copied section insert returned no identifier.');
          createdSectionIds.set(sourceSectionId, sectionId);
          await writeAudit(transaction, {
            actorId: actor.id, action: `${actor.role}.teacher_assignment_copy_section_created`,
            entityType: 'section', entityId: sectionId,
            details: { sourceTermId, destinationTermId, sourceSectionId, copiedAssignmentCount: plans.filter((plan) => plan.sourceSectionId === sourceSectionId).length }
          });
        }

        const plannedContexts = new Set();
        let copiedAssignments = 0;
        let preservedActiveAssignments = 0;
        let preservedApprovedContexts = 0;
        for (const plan of plans) {
          const targetSectionId = plan.sectionChoice.mode === 'create'
            ? createdSectionIds.get(plan.sourceSectionId) : plan.sectionChoice.sectionId;
          if (!targetSectionId) { skippedAssignments += 1; continue; }
          const contextKey = `${targetSectionId}:${Number(plan.assignment.subject_id)}`;
          if (plannedContexts.has(contextKey)) {
            throw new TeacherGradeSubmissionError('Two selected source classes would create the same destination subject assignment. Choose one mapping or skip a source section.', 409);
          }
          plannedContexts.add(contextKey);
          if (plan.preserveStatus === 'active' || activeDestinations.has(contextKey)) { preservedActiveAssignments += 1; continue; }
          if (plan.preserveStatus === 'approved' || approvedDestinations.has(contextKey)) { preservedApprovedContexts += 1; continue; }

          const inserted = await transaction.request()
            .input('teacherId', sql.Int, plan.teacherId).input('termId', sql.Int, destinationTermId)
            .input('sectionId', sql.Int, targetSectionId).input('subjectId', sql.Int, Number(plan.assignment.subject_id))
            .input('actorId', sql.Int, actor.id)
            .query(`INSERT INTO teacher_assignments
              (teacher_id, academic_term_id, section_id, subject_id, assigned_by)
              VALUES (@teacherId, @termId, @sectionId, @subjectId, @actorId)`);
          const assignmentId = Number(inserted.insertId);
          if (!Number.isSafeInteger(assignmentId) || assignmentId < 1) throw new Error('Copied teacher assignment insert returned no identifier.');
          copiedAssignments += 1;
          await writeAudit(transaction, {
            actorId: actor.id, action: `${actor.role}.teacher_assignment_copied`,
            entityType: 'teacher_assignment', entityId: assignmentId,
            details: {
              sourceTermId, destinationTermId, sourceAssignmentId: Number(plan.assignment.assignment_id),
              sourceSectionId: plan.sourceSectionId, destinationSectionId: targetSectionId,
              subjectId: Number(plan.assignment.subject_id), teacherId: plan.teacherId
            }
          });
        }

        const result = {
          sourceTermId, destinationTermId, copiedAssignments, preservedActiveAssignments,
          preservedApprovedContexts, skippedAssignments, createdSections: createdSectionIds.size
        };
        await writeAudit(transaction, {
          actorId: actor.id, action: `${actor.role}.teacher_assignment_term_copy_completed`,
          entityType: 'academic_term', entityId: destinationTermId, details: result
        });
        return result;
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new TeacherGradeSubmissionError('A matching teacher assignment already exists. Reload the preview and review the destination term.', 409);
      throw error;
    }
  }

  async function listTeacherAssignments(actorId) {
    const pool = await getPool();
    await requireActor(pool.request(), actorId, ['teacher']);
    const result = await pool.request().input('teacherId', sql.Int, actorId)
      .query(`SELECT a.id AS assignment_id, a.academic_term_id, a.section_id, a.subject_id,
          term.school_year, term.term, sec.name AS section_name, sec.grade_level,
          sub.subject_code, sub.subject_name,
          (SELECT COUNT(*) FROM enrollments AS e
            INNER JOIN students AS st ON st.id = e.student_id AND st.status = 'active'
            INNER JOIN student_subjects AS ss ON ss.enrollment_id = e.id AND ss.subject_id = a.subject_id
            WHERE e.academic_term_id = a.academic_term_id AND e.section_id = a.section_id
              AND e.enrollment_status = 'enrolled') AS roster_count,
          (SELECT s.id FROM teacher_grade_submissions AS s
            WHERE s.assignment_id = a.id ORDER BY s.revision_number DESC LIMIT 1) AS latest_submission_id,
          (SELECT s.status FROM teacher_grade_submissions AS s
            WHERE s.assignment_id = a.id ORDER BY s.revision_number DESC LIMIT 1) AS latest_submission_status
        FROM teacher_assignments AS a
        INNER JOIN academic_terms AS term ON term.id = a.academic_term_id
        INNER JOIN sections AS sec ON sec.id = a.section_id AND sec.academic_term_id = a.academic_term_id
        INNER JOIN subjects AS sub ON sub.id = a.subject_id
        WHERE a.teacher_id = @teacherId AND a.is_active = 1
          AND EXISTS (SELECT 1 FROM users AS teacher WHERE teacher.id = @teacherId
            AND teacher.role = 'teacher' AND teacher.is_active = 1)
        ORDER BY term.school_year DESC, term.term, sec.grade_level, sec.name, sub.subject_code`);
    return result.recordset || [];
  }

  async function getTeacherAssignment(actorId, assignmentIdValue, { includeLrnForWorkbook = false } = {}) {
    const assignmentId = normalizeId(assignmentIdValue);
    if (!assignmentId) throw new TeacherGradeSubmissionError('Assigned class not found.', 404);
    return runTransaction(async (transaction) => {
      const actor = await requireActor(transaction.request(), actorId, ['teacher']);
      const result = await transaction.request().input('teacherId', sql.Int, actor.id).input('assignmentId', sql.Int, assignmentId)
        .query(`SELECT a.id AS assignment_id, a.academic_term_id, a.section_id, a.subject_id,
          term.school_year, term.term, sec.name AS section_name, sec.grade_level,
          sub.subject_code, sub.subject_name,
          (SELECT s.id FROM teacher_grade_submissions AS s
            WHERE s.assignment_id = a.id ORDER BY s.revision_number DESC LIMIT 1) AS latest_submission_id,
          (SELECT s.status FROM teacher_grade_submissions AS s
            WHERE s.assignment_id = a.id ORDER BY s.revision_number DESC LIMIT 1) AS latest_submission_status,
          (SELECT s.decision_reason FROM teacher_grade_submissions AS s
            WHERE s.assignment_id = a.id ORDER BY s.revision_number DESC LIMIT 1) AS latest_decision_reason,
          (SELECT s.revision_number FROM teacher_grade_submissions AS s
            WHERE s.assignment_id = a.id ORDER BY s.revision_number DESC LIMIT 1) AS latest_revision_number
        FROM teacher_assignments AS a
        INNER JOIN academic_terms AS term ON term.id = a.academic_term_id
        INNER JOIN sections AS sec ON sec.id = a.section_id AND sec.academic_term_id = a.academic_term_id
        INNER JOIN subjects AS sub ON sub.id = a.subject_id
        WHERE a.id = @assignmentId AND a.teacher_id = @teacherId AND a.is_active = 1`);
      const assignment = result.recordset?.[0];
      if (!assignment) throw new TeacherGradeSubmissionError('Assigned class not found.', 404);
      const roster = await transaction.request().input('termId', sql.Int, assignment.academic_term_id)
        .input('sectionId', sql.Int, assignment.section_id).input('subjectId', sql.Int, assignment.subject_id)
        .query(`SELECT st.student_no, ${includeLrnForWorkbook ? 'st.lrn, ' : ''}st.first_name, st.middle_name, st.last_name, st.suffix
        FROM enrollments AS e
        INNER JOIN students AS st ON st.id = e.student_id AND st.status = 'active'
        INNER JOIN student_subjects AS ss ON ss.enrollment_id = e.id AND ss.subject_id = @subjectId
        WHERE e.academic_term_id = @termId AND e.section_id = @sectionId AND e.enrollment_status = 'enrolled'
        ORDER BY st.last_name, st.first_name, st.student_no`);
      const schedule = await transaction.request().input('assignmentId', sql.Int, assignment.assignment_id)
        .query(`SELECT day_of_week,
          TIME_FORMAT(start_time, '%H:%i') AS start_time,
          TIME_FORMAT(end_time, '%H:%i') AS end_time, room
          FROM class_schedules WHERE assignment_id = @assignmentId
          ORDER BY day_of_week, start_time, id`);
      return { ...assignment, roster: roster.recordset || [], schedule: schedule.recordset || [] };
    });
  }

  async function stageWorkbook(actorId, assignmentIdValue, previewIdValue, sessionId, buffer) {
    const assignmentId = normalizeId(assignmentIdValue);
    const previewId = normalizeUuid(previewIdValue);
    if (!assignmentId || !previewId) throw new TeacherGradeSubmissionError('Grade preview not found.', 404);
    validateWorkbook(buffer);
    const stagingPath = path.join(stagingDirectory, `${previewId}.xlsx`);
    try {
      await runTransaction(async (transaction) => {
        const actor = await requireActor(transaction.request(), actorId, ['teacher']);
        await requireAssignedPreview(transaction.request(), actor.id, assignmentId, previewId, sessionId);
        await ensurePrivateDirectory(stagingDirectory);
        await pruneStagingDirectory();
        await fs.writeFile(stagingPath, buffer, { flag: 'wx', mode: 0o600 });
      });
    } catch (error) {
      await fs.unlink(stagingPath).catch(() => {});
      throw error;
    }
    return stagingPath;
  }

  async function submitPreview({ actorId, assignmentId: assignmentIdValue, previousSubmissionId: previousValue,
    preview, sessionId, buffer }) {
    const assignmentId = normalizeId(assignmentIdValue);
    const previousSubmissionId = previousValue ? normalizeUuid(previousValue) : null;
    if (!assignmentId || (previousValue && !previousSubmissionId)) throw new TeacherGradeSubmissionError('Choose a valid assigned class and revision.');
    validateWorkbook(buffer);
    if (!preview || !Array.isArray(preview.rows) || !normalizeUuid(preview.id)) throw new TeacherGradeSubmissionError('Grade preview not found.', 404);
    const filename = cleanFilename(preview.originalFilename);

    const submissionId = crypto.randomUUID();
    const storageKey = crypto.randomUUID();
    await ensurePrivateDirectory(submissionDirectory);
    const finalPath = path.join(submissionDirectory, `${storageKey}.xlsx`);
    await fs.writeFile(finalPath, buffer, { flag: 'wx', mode: 0o600 });
    try {
      return await runTransaction(async (transaction) => {
        const actor = await requireActor(transaction.request(), actorId, ['teacher']);
        await requireOwnedPreview(transaction.request(), actor.id, preview.id, sessionId);
        const assignmentResult = await transaction.request()
          .input('teacherId', sql.Int, actor.id).input('assignmentId', sql.Int, assignmentId)
          .query(`SELECT a.id, a.academic_term_id, a.section_id, a.subject_id,
              term.school_year, sec.grade_level, sec.name AS section_name, sub.subject_name
            FROM teacher_assignments AS a
            INNER JOIN academic_terms AS term ON term.id = a.academic_term_id
            INNER JOIN sections AS sec ON sec.id = a.section_id AND sec.academic_term_id = a.academic_term_id
            INNER JOIN subjects AS sub ON sub.id = a.subject_id
            WHERE a.id = @assignmentId AND a.teacher_id = @teacherId AND a.is_active = 1 FOR UPDATE`);
        const assignment = assignmentResult.recordset?.[0];
        if (!assignment) throw new TeacherGradeSubmissionError('This class is no longer assigned to your account.', 403);
        if (Number(assignment.academic_term_id) !== Number(preview.academicTermId)
          || assignment.school_year !== preview.schoolYear || assignment.section_name !== preview.sectionName
          || assignment.grade_level !== preview.gradeLevel || assignment.subject_name !== preview.subjectName) {
          throw new TeacherGradeSubmissionError('The class assignment changed after preview. Upload the workbook again.', 409);
        }
        const priorResult = await transaction.request().input('assignmentId', sql.Int, assignmentId)
          .query(`SELECT id, revision_number, status, submitted_by
            FROM teacher_grade_submissions
            WHERE assignment_id = @assignmentId ORDER BY revision_number DESC FOR UPDATE`);
        const previous = priorResult.recordset?.[0] || null;
        let revisionNumber = 1;
        let eventType = 'submitted';
        if (previous) {
          if (!previousSubmissionId || previous.id.toLowerCase() !== previousSubmissionId.toLowerCase()
            || previous.status !== 'correction_requested' || previous.submitted_by !== actor.id) {
            throw new TeacherGradeSubmissionError('This class already has a grade workbook. A new upload is allowed only after the registrar requests a correction.', 409);
          }
          revisionNumber = previous.revision_number + 1;
          eventType = 'revision_submitted';
        } else if (previousSubmissionId) {
          throw new TeacherGradeSubmissionError('The selected correction request is no longer available.', 409);
        }
        const storedRowsResult = await transaction.request()
          .input('previewId', sql.UniqueIdentifier, preview.id)
          .query(`SELECT source_row, lrn_fingerprint
            FROM grade_import_preview_rows
            WHERE preview_id = @previewId FOR UPDATE`);
        const fingerprintBySourceRow = new Map((storedRowsResult.recordset || [])
          .map((row) => [row.source_row, row.lrn_fingerprint]));
        if (fingerprintBySourceRow.size !== preview.rows.length
          || preview.rows.some((row) => row.studentId && !fingerprintBySourceRow.get(row.sourceRow))) {
          throw new TeacherGradeSubmissionError('This workbook preview is incomplete. Upload the workbook again.', 409);
        }
        const workbookContext = {
          gradeLevel: preview.workbookGradeLevel,
          sectionName: preview.workbookSectionName,
          subjectName: preview.workbookSubjectName
        };
        const contextMismatch = Boolean(preview.contextMismatch);
        await transaction.request()
          .input('submissionId', sql.UniqueIdentifier, submissionId)
          .input('assignmentId', sql.Int, assignmentId)
          .input('previousSubmissionId', sql.UniqueIdentifier, previous?.id || null)
          .input('revisionNumber', sql.Int, revisionNumber)
          .input('actorId', sql.Int, actor.id)
          .input('schoolYear', sql.NVarChar(20), assignment.school_year)
          .input('gradeLevel', sql.NVarChar(50), assignment.grade_level)
          .input('sectionName', sql.NVarChar(100), assignment.section_name)
          .input('subjectId', sql.Int, assignment.subject_id)
          .input('subjectName', sql.NVarChar(200), assignment.subject_name)
          .input('workbookGradeLevel', sql.NVarChar(50), workbookContext.gradeLevel)
          .input('workbookSectionName', sql.NVarChar(100), workbookContext.sectionName)
          .input('workbookSubjectName', sql.NVarChar(200), workbookContext.subjectName)
          .input('contextMismatch', sql.Bit, contextMismatch)
          .input('filename', sql.NVarChar(255), filename)
          .input('storageKey', sql.UniqueIdentifier, storageKey)
          .input('fileSize', sql.BigInt, buffer.length)
          .query(`INSERT INTO teacher_grade_submissions
            (id, assignment_id, previous_submission_id, revision_number, submitted_by, school_year, grade_level,
              section_name, subject_id, subject_name, workbook_grade_level, workbook_section_name,
              workbook_subject_name, context_mismatch, original_filename, storage_key, file_size_bytes)
            VALUES (@submissionId, @assignmentId, @previousSubmissionId, @revisionNumber, @actorId, @schoolYear,
              @gradeLevel, @sectionName, @subjectId, @subjectName, @workbookGradeLevel, @workbookSectionName,
              @workbookSubjectName, @contextMismatch, @filename, @storageKey, @fileSize)`);
        for (const row of preview.rows) {
          const insertedRow = await transaction.request()
            .input('submissionId', sql.UniqueIdentifier, submissionId)
            .input('sourceRow', sql.Int, row.sourceRow)
            .input('studentId', sql.Int, row.studentId || null)
            .input('enrollmentId', sql.Int, row.enrollmentId || null)
            .input('studentSubjectId', sql.Int, row.studentSubjectId || null)
            .input('studentNo', sql.NVarChar(50), row.studentNo || null)
            .input('workbookName', sql.NVarChar(200), row.workbookName || null)
            .input('studentName', sql.NVarChar(200), row.studentName || null)
            .input('lrnFingerprint', sql.Char(64), fingerprintBySourceRow.get(row.sourceRow) || null)
            .input('nameMismatch', sql.Bit, Boolean(row.nameMismatch))
            .input('issue', sql.NVarChar(500), row.issue || null)
            .query(`INSERT INTO teacher_grade_submission_rows
              (submission_id, source_row, student_id, enrollment_id, student_subject_id, student_no,
                workbook_name, student_name, lrn_fingerprint, name_mismatch, issue)
              VALUES (@submissionId, @sourceRow, @studentId, @enrollmentId, @studentSubjectId, @studentNo,
                @workbookName, @studentName, @lrnFingerprint, @nameMismatch, @issue)`);
          const rowId = insertedRow.insertId;
          if (!rowId) throw new Error('Teacher grade submission row insert returned no identifier.');
          for (const grade of row.grades) {
            if (grade.gradeValue === null || grade.gradeValue === undefined) continue;
            await transaction.request()
              .input('rowId', sql.BigInt, rowId)
              .input('gradingPeriod', sql.NVarChar(50), grade.gradingPeriod)
              .input('gradeValue', sql.Decimal(6, 2), grade.gradeValue)
              .input('existingGradeId', sql.Int, grade.existingGradeId || null)
              .input('existingGradeValue', sql.Decimal(6, 2), grade.existingGradeValue ?? null)
              .query(`INSERT INTO teacher_grade_submission_grades
                (submission_row_id, grading_period, grade_value, existing_grade_id, existing_grade_value)
                VALUES (@rowId, @gradingPeriod, @gradeValue, @existingGradeId, @existingGradeValue)`);
          }
        }
        await transaction.request()
          .input('submissionId', sql.UniqueIdentifier, submissionId).input('actorId', sql.Int, actor.id)
          .input('eventType', sql.NVarChar(40), eventType)
          .query(`INSERT INTO teacher_grade_submission_events (submission_id, actor_id, event_type)
            VALUES (@submissionId, @actorId, @eventType)`);
        await writeAudit(transaction, {
          actorId: actor.id, action: `teacher.grade_workbook_${eventType}`, entityId: submissionId,
          details: { assignmentId, revisionNumber, schoolYear: assignment.school_year, sectionId: assignment.section_id, subjectId: assignment.subject_id, rows: preview.rows.length }
        });
        return submissionId;
      });
    } catch (error) {
      await fs.unlink(finalPath).catch(() => {});
      throw error;
    }
  }

  async function listReviewQueue(actorId) {
    const pool = await getPool();
    await requireActor(pool.request(), actorId, ['registrar']);
    const result = await pool.request().input('actorId', sql.Int, actorId).query(`SELECT s.id, s.revision_number, s.status, s.original_filename,
        s.submitted_at, s.school_year, s.grade_level, s.section_name, s.subject_name,
        sp.first_name, sp.last_name, sec.term
      FROM teacher_grade_submissions AS s
      INNER JOIN teacher_assignments AS a ON a.id = s.assignment_id
      INNER JOIN academic_terms AS sec ON sec.id = a.academic_term_id
      INNER JOIN users AS u ON u.id = s.submitted_by
      LEFT JOIN staff_profiles AS sp ON sp.user_id = u.id
      WHERE s.status = 'pending' AND EXISTS (
        SELECT 1 FROM users AS reviewer WHERE reviewer.id = @actorId
          AND reviewer.role = 'registrar' AND reviewer.is_active = 1)
      ORDER BY s.submitted_at, s.id`);
    return result.recordset || [];
  }

  async function readSubmission(actorId, submissionIdValue, access = 'registrar') {
    const submissionId = normalizeUuid(submissionIdValue);
    if (!submissionId) throw new TeacherGradeSubmissionError('Grade submission not found.', 404);
    const pool = await getPool();
    const roles = access === 'teacher' ? ['teacher'] : ['registrar'];
    await requireActor(pool.request(), actorId, roles);
    const condition = access === 'teacher'
      ? `s.submitted_by = @actorId AND a.teacher_id = @actorId AND a.is_active = 1
        AND EXISTS (SELECT 1 FROM users AS owner WHERE owner.id = @actorId
          AND owner.role = 'teacher' AND owner.is_active = 1)`
      : `EXISTS (SELECT 1 FROM users AS reviewer WHERE reviewer.id = @actorId
          AND reviewer.role = 'registrar' AND reviewer.is_active = 1)`;
    const result = await pool.request().input('submissionId', sql.UniqueIdentifier, submissionId)
      .input('actorId', sql.Int, actorId)
      .query(`SELECT s.id, s.assignment_id, s.previous_submission_id, s.revision_number, s.submitted_by,
          s.school_year, s.grade_level, s.section_name, s.subject_id, s.subject_name,
          s.workbook_grade_level, s.workbook_section_name, s.workbook_subject_name, s.context_mismatch,
          s.original_filename, s.storage_key, s.file_size_bytes, s.status, s.submitted_at,
          s.decision_reason, s.decided_at, term.term,
          teacher.first_name AS teacher_first_name, teacher.last_name AS teacher_last_name
        FROM teacher_grade_submissions AS s
        INNER JOIN teacher_assignments AS a ON a.id = s.assignment_id
        INNER JOIN academic_terms AS term ON term.id = a.academic_term_id
        LEFT JOIN staff_profiles AS teacher ON teacher.user_id = s.submitted_by
        WHERE s.id = @submissionId AND ${condition}`);
    const header = result.recordset?.[0];
    if (!header) throw new TeacherGradeSubmissionError('Grade submission not found.', 404);
    const rowsResult = await pool.request().input('submissionId', sql.UniqueIdentifier, submissionId)
      .query(`SELECT r.id AS row_id, r.source_row, r.student_id, r.enrollment_id, r.student_subject_id,
          r.student_no, r.workbook_name, r.student_name, r.name_mismatch, r.issue,
          g.grading_period, g.grade_value, g.existing_grade_id, g.existing_grade_value
        FROM teacher_grade_submission_rows AS r
        LEFT JOIN teacher_grade_submission_grades AS g ON g.submission_row_id = r.id
        WHERE r.submission_id = @submissionId ORDER BY r.source_row, g.id`);
    const rowMap = new Map();
    for (const row of rowsResult.recordset || []) {
      let mapped = rowMap.get(row.row_id);
      if (!mapped) {
        mapped = {
          id: row.row_id, sourceRow: row.source_row, studentId: row.student_id,
          enrollmentId: row.enrollment_id, studentSubjectId: row.student_subject_id,
          studentNo: row.student_no, workbookName: row.workbook_name, studentName: row.student_name,
          nameMismatch: Boolean(row.name_mismatch), issue: row.issue, grades: []
        };
        rowMap.set(row.row_id, mapped);
      }
      if (row.grading_period) mapped.grades.push({
        gradingPeriod: row.grading_period, gradeValue: row.grade_value,
        existingGradeId: row.existing_grade_id, existingGradeValue: row.existing_grade_value
      });
    }
    const rows = [...rowMap.values()].map((row) => {
      const byPeriod = new Map(row.grades.map((grade) => [grade.gradingPeriod, grade]));
      return { ...row, grades: ['Term 1', 'Term 2', 'Term 3', 'Final Grade'].map((label) => byPeriod.get(label) || {
        gradingPeriod: label, gradeValue: null, existingGradeId: null, existingGradeValue: null
      }) };
    });
    const historyResult = await pool.request().input('submissionId', sql.UniqueIdentifier, submissionId)
      .query(`SELECT e.event_type, e.reason, e.created_at, sp.first_name, sp.last_name
        FROM teacher_grade_submission_events AS e
        LEFT JOIN staff_profiles AS sp ON sp.user_id = e.actor_id
        WHERE e.submission_id = @submissionId ORDER BY e.created_at, e.id`);
    return {
      ...header,
      id: header.id.toLowerCase(),
      contextMismatch: Boolean(header.context_mismatch),
      rows,
      history: historyResult.recordset || [],
      counts: {
        rows: rows.length,
        eligible: rows.filter((row) => !row.issue && row.studentId && row.studentSubjectId).length,
        unresolved: rows.filter((row) => Boolean(row.issue)).length,
        conflicts: rows.reduce((count, row) => count + row.grades.filter((grade) => grade.existingGradeId
          && grade.gradeValue !== null && grade.gradeValue !== undefined
          && (grade.existingGradeValue === null || grade.existingGradeValue === undefined
            || Number(grade.existingGradeValue) !== Number(grade.gradeValue))).length, 0)
      }
    };
  }

  async function getWorkbook(actorId, submissionIdValue, access = 'registrar') {
    const submission = await readSubmission(actorId, submissionIdValue, access);
    const key = normalizeUuid(submission.storage_key);
    if (!key) throw new TeacherGradeSubmissionError('The private workbook is unavailable.', 404);
    const filePath = path.join(submissionDirectory, `${key}.xlsx`);
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size !== Number(submission.file_size_bytes)) throw new Error('Stored workbook size mismatch.');
    } catch {
      throw new TeacherGradeSubmissionError('The private workbook is unavailable.', 404);
    }
    return { filePath, filename: submission.original_filename, mimeType: XLSX_MIME };
  }

  async function decideSubmission(actorId, submissionIdValue, decision, reasonValue) {
    const submissionId = normalizeUuid(submissionIdValue);
    if (!submissionId) throw new TeacherGradeSubmissionError('Grade submission not found.', 404);
    if (!['correction_requested', 'rejected'].includes(decision)) throw new TeacherGradeSubmissionError('Choose a valid review decision.');
    const reason = printableReason(reasonValue, decision === 'rejected' ? 'Rejection reason' : 'Correction instructions', true);
    return runTransaction(async (transaction) => {
      const actor = await requireActor(transaction.request(), actorId, ['registrar']);
      const submissionResult = await transaction.request().input('submissionId', sql.UniqueIdentifier, submissionId)
        .query(`SELECT id, assignment_id, status, revision_number FROM teacher_grade_submissions
          WHERE id = @submissionId FOR UPDATE`);
      const submission = submissionResult.recordset?.[0];
      if (!submission) throw new TeacherGradeSubmissionError('Grade submission not found.', 404);
      if (submission.status !== 'pending') throw new TeacherGradeSubmissionError('This submission has already been reviewed.', 409);
      await transaction.request()
        .input('submissionId', sql.UniqueIdentifier, submissionId)
        .input('actorId', sql.Int, actor.id).input('decision', sql.NVarChar(30), decision)
        .input('reason', sql.NVarChar(500), reason)
        .query(`UPDATE teacher_grade_submissions SET status = @decision, decided_by = @actorId,
            decided_at = UTC_TIMESTAMP(3), decision_reason = @reason WHERE id = @submissionId AND status = 'pending'`);
      await transaction.request()
        .input('submissionId', sql.UniqueIdentifier, submissionId).input('actorId', sql.Int, actor.id)
        .input('eventType', sql.NVarChar(40), decision).input('reason', sql.NVarChar(500), reason)
        .query(`INSERT INTO teacher_grade_submission_events (submission_id, actor_id, event_type, reason)
          VALUES (@submissionId, @actorId, @eventType, @reason)`);
      await writeAudit(transaction, {
        actorId: actor.id, action: `registrar.grade_workbook_${decision}`, entityId: submissionId,
        details: { assignmentId: submission.assignment_id, revisionNumber: submission.revision_number }
      });
      return decision;
    });
  }

  async function getStagedWorkbook(actorId, assignmentIdValue, previewIdValue, sessionId) {
    const assignmentId = normalizeId(assignmentIdValue);
    const previewId = normalizeUuid(previewIdValue);
    if (!assignmentId || !previewId) throw new TeacherGradeSubmissionError('Grade preview not found.', 404);
    const pool = await getPool();
    const actor = await requireActor(pool.request(), actorId, ['teacher']);
    await requireAssignedPreview(pool.request(), actor.id, assignmentId, previewId, sessionId);
    const filePath = path.join(stagingDirectory, `${previewId}.xlsx`);
    let buffer;
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size < 4 || stat.size > MAX_WORKBOOK_BYTES) throw new Error('Invalid staged workbook.');
      buffer = await fs.readFile(filePath);
    } catch {
      throw new TeacherGradeSubmissionError('This workbook preview expired. Upload the workbook again.', 404);
    }
    validateWorkbook(buffer);
    return buffer;
  }

  async function clearStagedWorkbook(previewIdValue) {
    const previewId = normalizeUuid(previewIdValue);
    if (!previewId) return;
    await fs.unlink(path.join(stagingDirectory, `${previewId}.xlsx`)).catch(() => {});
  }

  return {
    listAssignmentOptions,
    listAssignmentCopyOptions,
    copyAssignmentsToTerm,
    createAssignment,
    revokeAssignment,
    listTeacherAssignments,
    getTeacherAssignment,
    stageWorkbook,
    getStagedWorkbook,
    clearStagedWorkbook,
    submitPreview,
    listReviewQueue,
    readSubmission,
    getWorkbook,
    decideSubmission
  };
}

module.exports = {
  MAX_WORKBOOK_BYTES,
  TeacherGradeSubmissionError,
  createTeacherGradeSubmissionService,
  normalizeId,
  normalizeUuid,
  cleanFilename,
  validateWorkbook
};
