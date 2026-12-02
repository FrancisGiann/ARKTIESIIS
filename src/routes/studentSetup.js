const express = require('express');
const multer = require('multer');
const path = require('node:path');
const crypto = require('node:crypto');
const { inflateRawSync } = require('node:zlib');
const { ensureCsrfToken, hasValidCsrfToken } = require('../middleware/auth');
const { StudentSetupError, MAX_BULK_ROWS, createStudentSetupService } = require('../services/studentSetupService');
const { AnnualEnrollmentError, createAnnualEnrollmentService } = require('../services/annualEnrollmentService');
const {
  TermClearanceError, TermClearanceSummaryUnavailableError, createTermClearanceService
} = require('../services/termClearanceService');
const { PreEnrollmentError, RECEIPT_REQUIREMENTS } = require('../services/preEnrollmentService');
const { AnnualFinanceError } = require('../services/annualFinanceService');
const { PhysicalChecklistError, createPhysicalChecklistService } = require('../services/physicalChecklistService');
const { latestBirthDate } = require('../services/studentRecordsService');
const { isDuplicateKeyError } = require('../config/database');
const { safeErrorDiagnostics } = require('../utils/safeErrorDiagnostics');
const { comparePreEnrollmentProfile } = require('../utils/studentProfileReview');
const { validStudentActivationIdentity } = require('../utils/temporaryPassword');

const MAX_BULK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_XLSX_ENTRIES = 80;
const MAX_XLSX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_XLSX_TOTAL_BYTES = 16 * 1024 * 1024;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const INTAKE_IDEMPOTENCY_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function buildSourceReviewRecovery(sourceReviewValues, sourceOptions = null, prerequisiteReview = null) {
  if (!sourceReviewValues) return null;
  const submittedSourceAnnualId = typeof sourceReviewValues.sourceAnnualId === 'string'
    ? sourceReviewValues.sourceAnnualId : '';
  const reason = typeof sourceReviewValues.reason === 'string' ? sourceReviewValues.reason : '';
  const selectedSourceIsAvailable = Boolean(submittedSourceAnnualId && sourceOptions?.candidates?.some((candidate) =>
    candidate.selectable && String(candidate.id) === submittedSourceAnnualId));
  return {
    reason,
    selectedSourceAnnualId: selectedSourceIsAvailable ? submittedSourceAnnualId : '',
    sourceUnavailable: Boolean(submittedSourceAnnualId && !selectedSourceIsAvailable),
    hasRetainedValues: selectedSourceIsAvailable || reason.length > 0,
    formUnavailable: !prerequisiteReview || ['exempt', 'already_confirmed'].includes(prerequisiteReview.kind)
      || !sourceOptions || sourceOptions.sourceLocked
  };
}
const CLEARANCE_SCHEMA_UNAVAILABLE_MESSAGE = 'Paper-clearance prerequisite data is unavailable in the installed schema. Registrar handoff and term activation remain blocked until a database administrator verifies the clearance migration.';
const readSheet = require('read-excel-file/node').readSheet;

class WorkbookError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkbookError';
  }
}

function inspectZip(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new WorkbookError('Upload a valid .xlsx workbook.');
  }
  const minimum = Math.max(0, buffer.length - 65_557);
  let endOffset = -1;
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { endOffset = offset; break; }
  }
  if (endOffset < 0 || endOffset + 22 > buffer.length) throw new WorkbookError('The workbook archive is invalid.');
  const diskNumber = buffer.readUInt16LE(endOffset + 4);
  const directoryDisk = buffer.readUInt16LE(endOffset + 6);
  const diskEntries = buffer.readUInt16LE(endOffset + 8);
  const totalEntries = buffer.readUInt16LE(endOffset + 10);
  const directoryBytes = buffer.readUInt32LE(endOffset + 12);
  const directoryOffset = buffer.readUInt32LE(endOffset + 16);
  if (diskNumber || directoryDisk || diskEntries !== totalEntries || totalEntries < 1 || totalEntries > MAX_XLSX_ENTRIES
    || totalEntries === 0xffff || directoryOffset === 0xffffffff || directoryBytes === 0xffffffff
    || directoryOffset + directoryBytes > endOffset) {
    throw new WorkbookError('The workbook contains an unsupported or oversized archive.');
  }

  let cursor = directoryOffset;
  let totalUncompressed = 0;
  let inspectedEntries = 0;
  let sheetRows = 0;
  while (cursor < directoryOffset + directoryBytes) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new WorkbookError('The workbook archive is invalid.');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > directoryOffset + directoryBytes || uncompressedSize === 0xffffffff
      || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new WorkbookError('The workbook contains an unsupported archive entry.');
    }
    const entryName = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor = entryEnd;
    inspectedEntries += 1;
    if (entryName.endsWith('/')) continue;
    if ((flags & 0x0001) !== 0 || (method !== 0 && method !== 8)) {
      throw new WorkbookError('The workbook uses an unsupported or encrypted archive entry.');
    }
    totalUncompressed += uncompressedSize;
    if (uncompressedSize > MAX_XLSX_ENTRY_BYTES || totalUncompressed > MAX_XLSX_TOTAL_BYTES) {
      throw new WorkbookError('The workbook expands beyond the allowed size.');
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new WorkbookError('The workbook archive is invalid.');
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > directoryOffset || dataEnd > buffer.length) throw new WorkbookError('The workbook archive is invalid.');
    let contents;
    try {
      const compressed = buffer.subarray(dataStart, dataEnd);
      contents = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: MAX_XLSX_ENTRY_BYTES });
    } catch {
      throw new WorkbookError('The workbook contains an invalid or oversized archive entry.');
    }
    if (contents.length !== uncompressedSize) throw new WorkbookError('The workbook archive is invalid.');
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(entryName)) {
      const xml = contents.toString('utf8');
      const rows = xml.match(/<row(?:\s|>)/gi)?.length || 0;
      sheetRows = Math.max(sheetRows, rows);
    }
  }
  if (inspectedEntries !== totalEntries || cursor !== directoryOffset + directoryBytes) {
    throw new WorkbookError('The workbook archive is invalid.');
  }
  if (sheetRows > MAX_BULK_ROWS + 1) {
    throw new WorkbookError(`The first worksheet may contain at most ${MAX_BULK_ROWS} student rows.`);
  }
}

function normalizeHeader(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() : '';
}

function cellText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return Number.isSafeInteger(value) ? String(value) : '';
  return '';
}

async function parseStudentRoster(buffer) {
  inspectZip(buffer);
  let sheet;
  try { sheet = await readSheet(buffer); }
  catch { throw new WorkbookError('The workbook could not be read. Upload a valid .xlsx workbook.'); }
  if (!Array.isArray(sheet) || sheet.length < 2) throw new WorkbookError('The first worksheet must contain a header and at least one student row.');
  if (sheet.length - 1 > MAX_BULK_ROWS) throw new WorkbookError(`The workbook cannot contain more than ${MAX_BULK_ROWS} student rows.`);
  const headers = sheet[0] || [];
  const studentNoIndex = headers.findIndex((header) => ['student number', 'student no', 'student no.'].includes(normalizeHeader(header)));
  const emailIndex = headers.findIndex((header) => normalizeHeader(header) === 'email');
  if (studentNoIndex < 0 || emailIndex < 0 || studentNoIndex === emailIndex) {
    throw new WorkbookError('The first worksheet must have “Student Number” and “Email” columns in its first row.');
  }
  const rows = [];
  for (let index = 1; index < sheet.length; index += 1) {
    const values = sheet[index] || [];
    const studentNo = cellText(values[studentNoIndex]);
    const email = cellText(values[emailIndex]);
    if (!studentNo && !email) continue;
    rows.push({ rowNumber: index + 1, studentNo, email });
  }
  if (!rows.length) throw new WorkbookError('No student rows were found in the first worksheet.');
  return rows;
}

function createUploadMiddleware() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_BULK_FILE_BYTES, files: 1, fields: 1, parts: 2 },
    fileFilter(req, file, callback) {
      const extension = path.extname(path.basename(file.originalname || '')).toLowerCase();
      if (extension !== '.xlsx' || file.mimetype !== XLSX_MIME) {
        return callback(new WorkbookError('Upload an .xlsx workbook with the Excel workbook file type.'));
      }
      return callback(null, true);
    }
  });
}

function setPrivateHeaders(res) {
  return res.set('Cache-Control', 'private, no-store, max-age=0')
    .set('Pragma', 'no-cache')
    .set('Expires', '0')
    .set('Referrer-Policy', 'no-referrer')
    .set('X-Content-Type-Options', 'nosniff');
}

function createStudentBulkAccountsRouter({ getPool, sql, studentSetupService, accountInvitationService } = {}) {
  const router = express.Router();
  const service = studentSetupService || createStudentSetupService({ getPool, sql });
  const upload = createUploadMiddleware();

  function renderBulkPage(req, res, { status = 200, error = null, rows = [], canConfirm = false, previewId = '', results = [], resultMessage = null } = {}) {
    return setPrivateHeaders(res).status(status).render('admin/student-account-bulk', {
      title: 'Student Login Setup', csrfToken: ensureCsrfToken(req), error, rows, canConfirm, previewId,
      results, resultMessage
    });
  }

  router.get('/template.csv', (req, res) => setPrivateHeaders(res)
    .set('Content-Type', 'text/csv; charset=utf-8')
    .set('Content-Disposition', 'attachment; filename="student-login-accounts-template.csv"')
    .send(`\uFEFFStudent Number,Email\r\nREPLACE-WITH-EXISTING-STUDENT-NUMBER,student@example.edu\r\n`));

  router.get('/', (req, res) => {
    const preview = req.session.studentBulkPreview;
    if (preview && preview.expiresAt <= Date.now()) delete req.session.studentBulkPreview;
    return renderBulkPage(req, res, {
      rows: req.session.studentBulkPreview?.rows || [],
      canConfirm: Boolean(req.session.studentBulkPreview?.valid),
      previewId: req.session.studentBulkPreview?.id || ''
    });
  });

  router.post('/preview', (req, res, next) => {
    return upload.single('workbook')(req, res, (error) => {
      if (!error) return next();
      const message = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE'
        ? `The workbook must be ${MAX_BULK_FILE_BYTES / (1024 * 1024)} MB or smaller.`
        : error instanceof WorkbookError ? error.message : 'The workbook upload could not be processed.';
      delete req.session.studentBulkPreview;
      return renderBulkPage(req, res, { status: error.code === 'LIMIT_FILE_SIZE' ? 413 : 400, error: message });
    });
  }, async (req, res) => {
    if (!hasValidCsrfToken(req)) {
      if (req.file) req.file.buffer = null;
      return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    }
    delete req.session.studentBulkPreview;
    if (!req.file) return renderBulkPage(req, res, { status: 400, error: 'Choose an .xlsx workbook to preview.' });
    try {
      const rows = await parseStudentRoster(req.file.buffer);
      req.file.buffer = null;
      const preview = await service.previewBulkStudentAccounts(req.authUser.id, rows);
      const previewId = require('node:crypto').randomUUID();
      req.session.studentBulkPreview = {
        id: previewId,
        createdAt: Date.now(),
        expiresAt: Date.now() + PREVIEW_TTL_MS,
        rows: preview.rows,
        valid: preview.valid,
        validRows: preview.validRows
      };
      return renderBulkPage(req, res, {
        rows: preview.rows,
        canConfirm: preview.valid,
        previewId
      });
    } catch (error) {
      req.file.buffer = null;
      if (error instanceof StudentSetupError || error instanceof WorkbookError) {
        return renderBulkPage(req, res, { status: error.status || 400, error: error.message, rows: error.details || [] });
      }
      return res.status(503).render('error', { title: 'Service Unavailable', message: 'The workbook preview could not be completed.' });
    }
  });

  router.post('/confirm', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    const preview = req.session.studentBulkPreview;
    if (!preview || preview.expiresAt <= Date.now() || preview.id !== req.body?.previewId) {
      delete req.session.studentBulkPreview;
      return renderBulkPage(req, res, { status: 410, error: 'This preview expired. Upload the workbook and review it again.' });
    }
    if (!preview.valid || preview.rows.some((row) => row.errors.length)) {
      return renderBulkPage(req, res, { status: 409, error: 'Correct every student row before confirming. No accounts were created.', rows: preview.rows, previewId: preview.id });
    }
    try {
      const accounts = await service.createBulkStudentAccounts(req.authUser.id, preview.validRows);
      delete req.session.studentBulkPreview;
      let results = accounts.map((account) => ({ ...account, status: 'delivery_status_unknown' }));
      let resultMessage = 'Accounts were created and linked to the existing student records. Check each invitation status below; no password is included or sent to the administrator.';
      if (accountInvitationService) {
        try {
          results = await accountInvitationService.issueBulkInvitations(req.authUser.id, accounts.map((account) => ({
            ...account, requiredRole: 'student'
          })));
          const pending = results.filter((entry) => entry.status === 'delivery_pending').length;
          const needsReview = results.filter((entry) => !['sent', 'delivery_pending'].includes(entry.status)).length;
          if (pending || needsReview) {
            const pendingSummary = pending
              ? `${pending} invitation${pending === 1 ? ' delivery is' : ' deliveries are'} still in progress or not confirmed`
              : '';
            const reviewSummary = needsReview
              ? `${needsReview} invitation${needsReview === 1 ? ' needs' : 's need'} status review`
              : '';
            const summary = [pendingSummary, reviewSummary].filter(Boolean).join('; ');
            resultMessage = `Accounts were created. ${summary}. Check each account status before resending; no passwords were included or sent to the administrator.`;
          }
        } catch (error) {
          resultMessage = error?.code === 'cooldown'
            ? 'Accounts were created, but a setup invitation was sent too recently. Wait 30 seconds before resending the affected invitations.'
            : error?.code === 'send_window'
              ? 'Accounts were created, but the administrator invitation limit was reached. Wait 15 minutes before sending more invitations.'
              : 'Accounts were created, but invitation delivery could not be confirmed. Open each account to review the setup status or resend its invitation. No passwords were included or sent to the administrator.';
        }
      } else {
        resultMessage = 'Accounts were created, but invitation delivery is unavailable. Ask a database administrator to check setup status. No passwords were included or sent to the administrator.';
      }
      return renderBulkPage(req, res, { results, resultMessage });
    } catch (error) {
      delete req.session.studentBulkPreview;
      if (error instanceof StudentSetupError) {
        return renderBulkPage(req, res, { status: error.status, error: error.message, rows: error.details || preview.rows });
      }
      if (isDuplicateKeyError(error)) {
        return renderBulkPage(req, res, { status: 409, error: 'A student login conflict occurred. No accounts were created; review the corrected student list again.' });
      }
      return res.status(503).render('error', { title: 'Service Unavailable', message: 'Student login setup could not be completed.' });
    }
  });

  return router;
}

function createStudentIntakeRouter({ getPool, sql, studentSetupService } = {}) {
  const router = express.Router();
  const service = studentSetupService || createStudentSetupService({ getPool, sql });
  const notices = { intakeCreated: 'Student intake saved. Finance must clear this specific enrollment before finalization.' };

  router.get('/', (req, res) => res.redirect(303, '/pre-enrollments'));
  router.get('/activation', (req, res) => res.redirect(303, '/registrar/intake'));
  router.post('/', (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    return res.status(409).render('error', { title: 'Annual enrollment required', message: 'Create new student intake through a front-desk paper source.' });
  });
  router.post('/:id/finalize', (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    return res.status(409).render('error', { title: 'Annual enrollment required', message: 'Finalize enrollment from its annual enrollment record.' });
  });
  router.post('/:id/confirm-first-activation', (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    return res.status(409).render('error', { title: 'Historic activation retired', message: 'Historic intake activation cannot authorize a student login.' });
  });

  async function renderIntakeList(req, res, { status = 200, error = null, notice = null } = {}) {
    try {
      const pendingIntakes = await service.listPendingIntakes(req.authUser.id);
      return setPrivateHeaders(res).status(status).render('records/student-intake-list', {
        title: 'Student Enrollment Intake', currentUser: req.authUser,
        csrfToken: ensureCsrfToken(req), pendingIntakes, error, basePath: req.baseUrl,
        notice: notice || notices[req.query.notice] || null
      });
    } catch (loadError) {
      if (loadError instanceof StudentSetupError) return res.status(loadError.status).render('error', { title: 'Intake Unavailable', message: loadError.message });
      return res.status(503).render('error', { title: 'Intake Unavailable', message: 'Pending student intake could not be loaded.' });
    }
  }

  router.get('/new', (req, res) => res.redirect(303, '/registrar/intake/new'));
  router.post('/', (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    return res.status(409).render('error', { title: 'Annual Enrollment Required', message: 'New and returning student intake must use the annual enrollment workflow.' });
  });

  router.get('/', (req, res) => renderIntakeList(req, res));

  router.get('/new', async (req, res) => {
    try {
      const options = await service.loadIntakeOptions(req.authUser.id);
      return setPrivateHeaders(res).render('records/student-intake-form', {
        title: 'New Student Intake', csrfToken: ensureCsrfToken(req), ...options, maxBirthDate: latestBirthDate(), values: {}, error: null
      });
    } catch {
      return res.status(503).render('error', { title: 'Intake Unavailable', message: 'Academic terms and sections could not be loaded.' });
    }
  });

  router.post('/', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    const values = {};
    for (const key of ['lrn', 'firstName', 'middleName', 'lastName', 'suffix', 'birthDate', 'sex', 'address', 'phone', 'email', 'academicTermId', 'sectionId']) {
      values[key] = typeof req.body?.[key] === 'string' ? req.body[key].slice(0, 500) : '';
    }
    try {
      await service.createEnrollmentIntake(req.authUser.id, req.body);
      return res.redirect(303, '/registrar/intake?notice=intakeCreated');
    } catch (error) {
      if (error instanceof StudentSetupError) {
        try {
          const options = await service.loadIntakeOptions(req.authUser.id);
          return setPrivateHeaders(res).status(error.status).render('records/student-intake-form', {
            title: 'New Student Intake', csrfToken: ensureCsrfToken(req), ...options, maxBirthDate: latestBirthDate(), values, error: error.message
          });
        } catch {
          return res.status(503).render('error', { title: 'Intake Unavailable', message: 'The student intake could not be saved.' });
        }
      }
      if (isDuplicateKeyError(error)) {
        const options = await service.loadIntakeOptions(req.authUser.id);
        return setPrivateHeaders(res).status(409).render('records/student-intake-form', {
          title: 'New Student Intake', csrfToken: ensureCsrfToken(req), ...options, maxBirthDate: latestBirthDate(), values,
          error: 'A record conflict occurred. Check the LRN and contact email, then retry the intake.'
        });
      }
      return res.status(503).render('error', { title: 'Intake Unavailable', message: 'The student intake could not be saved.' });
    }
  });

  router.post('/:id/finalize', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      const enrollment = await service.finalizeEnrollment(req.authUser.id, req.params.id);
      return setPrivateHeaders(res).render('records/enrollment-print', {
        title: 'Enrollment Form', enrollment, printedAt: new Date()
      });
    } catch (error) {
      if (error instanceof StudentSetupError) return renderIntakeList(req, res, { status: error.status, error: error.message });
      return res.status(503).render('error', { title: 'Enrollment Finalization Unavailable', message: 'The enrollment could not be finalized.' });
    }
  });

  router.get('/activation', async (req, res) => {
    try {
      const candidates = await service.listLegacyActivationCandidates(req.authUser.id);
      return setPrivateHeaders(res).render('records/legacy-activation-review', {
        title: 'Historic Login Activation Review', csrfToken: ensureCsrfToken(req), candidates, basePath: req.baseUrl, error: null,
        notice: req.query.notice === 'authorized' ? 'authorized' : null
      });
    } catch {
      return res.status(503).render('error', { title: 'Activation Review Unavailable', message: 'Historic activation candidates could not be loaded.' });
    }
  });

  router.post('/:id/confirm-first-activation', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.confirmLegacyInitialActivation(req.authUser.id, req.params.id, req.body?.confirmation);
      return res.redirect(303, `${req.baseUrl}/activation?notice=authorized`);
    } catch (error) {
      if (error instanceof StudentSetupError) {
        try {
          const candidates = await service.listLegacyActivationCandidates(req.authUser.id);
          return setPrivateHeaders(res).status(error.status).render('records/legacy-activation-review', {
            title: 'Historic Login Activation Review', csrfToken: ensureCsrfToken(req), candidates, basePath: req.baseUrl,
            error: error.message, notice: null
          });
        } catch { /* Fall through to the safe service-unavailable response. */ }
      }
      return res.status(503).render('error', { title: 'Activation Review Unavailable', message: 'The first-login activation could not be authorized.' });
    }
  });

  return router;
}

function annualIntakeErrorStep(error) {
  const message = String(error?.message || '').toLocaleLowerCase();
  if (/paper|requirement|applicable|checklist/.test(message)) return 3;
  if (/student number|existing student|lrn|email|first name|middle name|last name|suffix|birth date|gender|sex|phone|address|archived student|linked account|login/.test(message)) return 1;
  if (/school year|grade|voucher|term|section|schedule|assessment/.test(message)) return 2;
  return 4;
}

function schoolLocalDate() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function confirmationMoneyCents(value) {
  const match = /^(0|[1-9]\d{0,9})(?:\.(\d{1,2}))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  return BigInt(match[1]) * 100n + BigInt((match[2] || '').padEnd(2, '0') || '0');
}

async function loadAnnualConfirmation(actor, annualId, annualEnrollmentService, annualFinanceService) {
  const rawAnnualId = typeof annualId === 'number' ? String(annualId) : annualId;
  const normalizedAnnualId = typeof rawAnnualId === 'string' && /^\d{1,10}$/.test(rawAnnualId)
    ? Number(rawAnnualId) : NaN;
  if (!Number.isSafeInteger(normalizedAnnualId) || normalizedAnnualId < 1 || normalizedAnnualId > 2147483647) {
    throw new AnnualEnrollmentError('Choose a valid annual enrollment.', 400);
  }
  if (!['registrar', 'database_admin'].includes(actor?.role)) {
    throw new AnnualEnrollmentError('Registrar or database administrator access is required.', 403);
  }
  if (typeof annualEnrollmentService?.getAnnualManagementRecord !== 'function') {
    throw new AnnualEnrollmentError('The enrollment confirmation is unavailable.', 503);
  }
  const record = await annualEnrollmentService.getAnnualManagementRecord(actor.id, normalizedAnnualId);
  const parent = record?.parent;
  if (!parent) throw new AnnualEnrollmentError('Annual enrollment not found.', 404);
  if (!parent.registrar_confirmation_id) throw new AnnualEnrollmentError('This enrollment has not been confirmed.', 409);
  if (parent.entry_activation_id) throw new AnnualEnrollmentError('This enrollment uses the digital handoff flow; the Finance enrollment sheet is the private print record.', 409);

  const loadSnapshot = annualFinanceService?.annualConfirmationAssessmentSnapshotForStaff;
  if (typeof loadSnapshot !== 'function') throw new AnnualFinanceError('The saved fee assessment is unavailable.', 503);
  const preview = await loadSnapshot.call(annualFinanceService, actor.id, normalizedAnnualId);
  const matchesSavedConfirmation = preview?.existingAssessment
    && Number(preview.assessmentId) === Number(parent.registrar_assessment_id)
    && Number(preview.scheduleId) === Number(parent.registrar_schedule_id)
    && Number(preview.scheduleVersion) === Number(parent.registrar_schedule_version)
    && String(preview.voucherCode) === String(parent.registrar_voucher_code_snapshot)
    && confirmationMoneyCents(preview.total) !== null
    && confirmationMoneyCents(preview.total) === confirmationMoneyCents(parent.registrar_payable_total);
  if (!matchesSavedConfirmation) {
    throw new AnnualFinanceError('The saved fee assessment does not match this confirmation. Contact the registrar administrator.', 409);
  }

  const entryTermNumber = Number(parent.entry_term_number);
  const entryPlacement = (record.terms || []).find((term) => Number(term.annual_term_number) === entryTermNumber);
  return {
    record,
    preview,
    enrollment: {
      annualEnrollmentId: Number(parent.annual_enrollment_id),
      studentId: Number(parent.student_id),
      studentNo: parent.student_no,
      firstName: parent.first_name,
      middleName: parent.middle_name,
      lastName: parent.last_name,
      suffix: parent.suffix,
      schoolYear: parent.school_year,
      gradeLevel: parent.grade_level,
      voucherCode: parent.voucher_code,
      intakeKind: parent.intake_kind,
      entryTermNumber,
      term: entryPlacement?.term || `Term ${entryTermNumber}`,
      sectionName: entryPlacement?.section_name || null,
      total: String(parent.registrar_payable_total)
    }
  };
}

function registerAnnualConfirmationGet(router, { annualEnrollmentService, annualFinanceService, logger }) {
  router.get('/:annualId/confirmation', async (req, res) => {
    try {
      const summary = await loadAnnualConfirmation(req.authUser, req.params.annualId,
        annualEnrollmentService, annualFinanceService);
      return setPrivateHeaders(res).render('records/annual-intake-confirmed', {
        title: 'Enrollment confirmation', currentUser: req.authUser, ...summary,
        confirmationUrl: `${req.baseUrl}/${encodeURIComponent(req.params.annualId)}/confirmation`,
        printedAt: new Date(), summaryUnavailable: false
      });
    } catch (error) {
      if (error instanceof AnnualEnrollmentError || error instanceof AnnualFinanceError) {
        return setPrivateHeaders(res).status(error.status).render('error', {
          title: 'Enrollment confirmation unavailable', message: error.message
        });
      }
      const incidentId = crypto.randomUUID();
      try {
        logger.error('Annual confirmation summary load failed', {
          incidentId, operation: 'registrar.annual_confirmation.load', ...safeErrorDiagnostics(error)
        });
      } catch { /* The saved confirmation response remains available if logging fails. */ }
      return setPrivateHeaders(res).status(503).render('error', {
        title: 'Enrollment confirmation unavailable',
        message: `The confirmed fee details could not be loaded. Support reference: ${incidentId}.`
      });
    }
  });
}

function registerAnnualPendingFormGet(router, { annualEnrollmentService, logger }) {
  router.get('/:annualId/pending-form', async (req, res) => {
    try {
      if (!['registrar', 'database_admin'].includes(req.authUser?.role)) {
        throw new AnnualEnrollmentError('Registrar or database administrator access is required.', 403);
      }
      if (typeof annualEnrollmentService?.getAnnualManagementRecord !== 'function') {
        throw new AnnualEnrollmentError('The pending enrollment form is unavailable.', 503);
      }
      const record = await annualEnrollmentService.getAnnualManagementRecord(req.authUser.id, req.params.annualId);
      if (record.parent.intake_status !== 'pending') {
        throw new AnnualEnrollmentError('This pending intake form is available only before enrollment is confirmed.', 409);
      }
      return setPrivateHeaders(res).render('records/annual-intake-pending-form', {
        title: 'Pending enrollment e-form', currentUser: req.authUser, record
      });
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return setPrivateHeaders(res).status(error.status).render('error', {
        title: 'Pending enrollment form unavailable', message: error.message
      });
      const incidentId = crypto.randomUUID();
      try { logger.error('Pending annual form load failed', { incidentId, operation: 'registrar.annual_pending_form.load', ...safeErrorDiagnostics(error) }); }
      catch { /* Keep the private printable route response safe. */ }
      return setPrivateHeaders(res).status(503).render('error', {
        title: 'Pending enrollment form unavailable', message: `The saved intake form could not be loaded. Support reference: ${incidentId}.`
      });
    }
  });
}

function createAnnualConfirmationRouter({ annualEnrollmentService, annualFinanceService, logger = console } = {}) {
  const router = express.Router();
  registerAnnualConfirmationGet(router, { annualEnrollmentService, annualFinanceService, logger });
  registerAnnualPendingFormGet(router, { annualEnrollmentService, logger });
  return router;
}

function createAnnualStudentIntakeRouter({ getPool, sql, annualEnrollmentService, annualFinanceService, physicalChecklistService, preEnrollmentService, termClearanceService, logger = console } = {}) {
  const router = express.Router();
  const feeService = annualFinanceService || null;
  const checklistService = physicalChecklistService || (getPool ? createPhysicalChecklistService({ getPool, sql }) : null);
  const clearanceService = termClearanceService || (getPool ? createTermClearanceService({ getPool, sql }) : null);
  const service = annualEnrollmentService || createAnnualEnrollmentService({ getPool, sql, physicalChecklistService: checklistService,
    annualFinanceService: feeService, termClearanceService: clearanceService });
  registerAnnualConfirmationGet(router, { annualEnrollmentService: service, annualFinanceService: feeService, logger });

  async function renderList(req, res, { status = 200, error = null, notice = null } = {}) {
    try {
      const filters = {};
      for (const key of ['search', 'schoolYear', 'gradeLevel', 'voucherCode', 'termId', 'sectionId', 'cluster', 'strand', 'status', 'studentStatus', 'confirmationStatus', 'page']) {
        filters[key] = typeof req.query?.[key] === 'string' ? req.query[key].slice(0, 100) : '';
      }
      const rosterPromise = service.listAnnualEnrollmentsPage
        ? service.listAnnualEnrollmentsPage(req.authUser.id, filters)
        : service.listAnnualEnrollments(req.authUser.id, filters);
      const [roster, counts, options] = await Promise.all([
        rosterPromise,
        service.listAnnualEnrollmentCounts ? service.listAnnualEnrollmentCounts(req.authUser.id, filters) : Promise.resolve([]),
        service.loadIntakeOptions(req.authUser.id)
      ]);
      const rows = Array.isArray(roster) ? roster : roster.rows || [];
      const fallbackCount = new Set(rows.map((row) => row.annual_enrollment_id)).size;
      const pagination = Array.isArray(roster)
        ? { page: 1, pageSize: 20, totalRecords: fallbackCount, totalPages: 1, from: fallbackCount ? 1 : 0, to: fallbackCount }
        : roster.pagination;
      return setPrivateHeaders(res).status(status).render('records/annual-intake-list', {
        title: 'Enrollments', currentUser: req.authUser, csrfToken: ensureCsrfToken(req),
        rows, counts, filters, pagination, ...options, error, notice: notice || req.query.notice || null
      });
    } catch (loadError) {
      if (loadError instanceof AnnualEnrollmentError) return res.status(loadError.status).render('error', { title: 'Enrollments unavailable', message: loadError.message });
      return res.status(503).render('error', { title: 'Enrollments unavailable', message: 'Student enrollments could not be loaded.' });
    }
  }

  async function renderForm(req, res, { status = 200, error = null, values = {}, activeStep = 1, fallbackMessage = null, preEnrollmentSource = null, recovered = false } = {}) {
    try {
      const [options, paperRequirements] = await Promise.all([
        service.loadIntakeOptions(req.authUser.id),
        checklistService?.listIntakeRequirements ? checklistService.listIntakeRequirements(req.authUser.id) : Promise.resolve([])
      ]);
      const existingStudentId = Number(preEnrollmentSource?.existingStudent?.id);
      const existingPaperChecklist = Number.isSafeInteger(existingStudentId) && existingStudentId > 0
        && checklistService?.getStudentChecklist
        ? await checklistService.getStudentChecklist(req.authUser.id, existingStudentId) : null;
      return setPrivateHeaders(res).status(status).render('records/annual-intake-form', {
        title: 'New Annual Enrollment', csrfToken: ensureCsrfToken(req),
        idempotencyKey: values.idempotencyKey || values.preEnrollmentId || preEnrollmentSource?.id || crypto.randomUUID(),
        ...options, maxBirthDate: latestBirthDate(), values: { ...values, enrollmentStartDate: values.enrollmentStartDate || schoolLocalDate() }, error, activeStep,
        paperRequirements, existingPaperChecklist, preEnrollmentSource, preEnrollmentReceiptRequirements: RECEIPT_REQUIREMENTS, recovered,
        preEnrollmentNeedsFirstLoginIdentity: Boolean(preEnrollmentSource && preEnrollmentSource.applicant_kind !== 'readmission'
          && !validStudentActivationIdentity(preEnrollmentSource.last_name, preEnrollmentSource.birth_date)),
        profileReviewFields: preEnrollmentSource?.existingStudent?.profile
          ? comparePreEnrollmentProfile(preEnrollmentSource, preEnrollmentSource.existingStudent.profile).filter((item) => item.differs) : [],
        paperTokens: Object.fromEntries((paperRequirements || []).map((item) => [item.requirement_code,
          values[`paper_${item.requirement_code}_token`] || crypto.randomUUID()]))
      });
    } catch {
      return res.status(503).render('error', {
        title: 'Enrollments unavailable', message: fallbackMessage || 'Academic terms and sections could not be loaded.'
      });
    }
  }

  async function loadSourceForRerender(req, values) {
    if (!values.preEnrollmentId || !preEnrollmentService?.get) return null;
    try {
      if (preEnrollmentService.getForConversion) {
        try { return await preEnrollmentService.getForConversion(req.authUser.id, values.preEnrollmentId); }
        catch { /* Keep the source snapshot visible when a concurrent conversion has already started. */ }
      }
      return await preEnrollmentService.get(req.authUser.id, values.preEnrollmentId);
    }
    catch { return null; }
  }

  async function renderTermOrder(req, res, { status = 200, error = null } = {}) {
    try {
      const options = await service.listTermOrderOptions(req.authUser.id);
      return setPrivateHeaders(res).status(status).render('records/term-order-setup', {
        title: 'Configure school-year term order', currentUser: req.authUser, csrfToken: ensureCsrfToken(req),
        ...options, error, notice: req.query.notice === 'saved' ? 'Term order was saved and audited.' : null
      });
    } catch (loadError) {
      if (loadError instanceof AnnualEnrollmentError) return res.status(loadError.status).render('error', { title: 'Term setup unavailable', message: loadError.message });
      return res.status(503).render('error', { title: 'Term setup unavailable', message: 'School-year term order could not be loaded.' });
    }
  }

  async function renderManagement(req, res, annualId, { status = 200, error = null, preview = null, values = {}, recoveredForm = null } = {}) {
    try {
      const record = await service.getAnnualManagementRecord(req.authUser.id, annualId);
      const subjectTokens = Object.fromEntries(record.subjects.filter((item) => !item.special_subject_id)
        .map((item) => [item.student_subject_id, crypto.randomUUID()]));
      return setPrivateHeaders(res).status(status).render('records/annual-management', {
        title: 'Annual enrollment details', currentUser: req.authUser, csrfToken: ensureCsrfToken(req), record,
        preview, values, recoveredForm, todayManila: schoolLocalDate(), subjectTokens, tagToken: crypto.randomUUID(), departureToken: crypto.randomUUID(),
        error, notice: ['saved', 'administrationSaved', 'departureScheduled', 'departureRecorded', 'departureNeedsReview']
          .concat(['transfereeCorrected'])
          .includes(req.query.notice) ? req.query.notice : null
      });
    } catch (loadError) {
      if (loadError instanceof AnnualEnrollmentError) return res.status(loadError.status).render('error', { title: 'Annual enrollment details', message: loadError.message });
      return res.status(503).render('error', { title: 'Annual enrollment details', message: 'Annual enrollment details could not be loaded.' });
    }
  }

  async function renderFinalReview(req, res, annualId, { status = 200, error = null, values = {}, sourceReviewValues = null } = {}) {
    try {
      if (!feeService?.getAnnualEntryFinanceReadinessForRegistrar || !checklistService?.getStudentChecklist) {
        throw new AnnualEnrollmentError('The final review is unavailable until student and checklist records can be loaded.', 503);
      }
      if (!clearanceService?.getAnnualPrerequisiteReview) {
        throw new AnnualEnrollmentError('The paper-clearance prerequisite review is unavailable. Registrar handoff is blocked.', 503);
      }
      const record = await service.getAnnualManagementRecord(req.authUser.id, annualId);
      const [checklist, financeReadiness, prerequisiteReview, transfereeReviewBinding] = await Promise.all([
        checklistService.getStudentChecklist(req.authUser.id, record.parent.student_id),
        feeService.getAnnualEntryFinanceReadinessForRegistrar(req.authUser.id, annualId),
        record.parent.registrar_confirmation_id || record.parent.entry_activation_id
          ? Promise.resolve({ ready: true, kind: record.parent.entry_activation_id ? 'already_activated' : 'already_confirmed', terms: [], blockers: [], fingerprint: null })
          : clearanceService.getAnnualPrerequisiteReview(req.authUser.id, annualId),
        record.parent.intake_kind === 'transferee'
          ? (service.getTransfereeAcademicReviewBinding
            ? service.getTransfereeAcademicReviewBinding(req.authUser.id, annualId)
            : Promise.resolve({ required: true, approvedReview: null, latestReviewVersion: null }))
          : Promise.resolve({ required: false, approvedReview: null, latestReviewVersion: null })
      ]);
      const handoffStatus = prerequisiteReview?.fingerprint && service.getRegistrarHandoffStatus
        ? await service.getRegistrarHandoffStatus(req.authUser.id, annualId, prerequisiteReview.fingerprint) : null;
      const transfereeReviewReady = !transfereeReviewBinding?.required
        || Boolean(transfereeReviewBinding.approvedReview
          && Number(transfereeReviewBinding.latestReviewVersion) === Number(transfereeReviewBinding.approvedReview.version));
      const handoffMatchesPrerequisites = handoffStatus?.matchesPrerequisites === true && transfereeReviewReady;
      const sourceOptions = prerequisiteReview?.kind === 'continuing_source' && !prerequisiteReview.sourceAnnualId
        ? await clearanceService.getContinuitySourceOptions(req.authUser.id, annualId) : null;
      const submittedKey = values.idempotencyKey || req.query?.idempotencyKey;
      const idempotencyKey = typeof submittedKey === 'string' && INTAKE_IDEMPOTENCY_KEY.test(submittedKey)
        ? submittedKey : crypto.randomUUID();
      const submittedSourceKey = sourceReviewValues?.idempotencyKey;
      return setPrivateHeaders(res).status(status).render('records/annual-intake-review', {
        title: 'Review enrollment details', currentUser: req.authUser, csrfToken: ensureCsrfToken(req),
        annualId, record, checklist, financeReadiness, prerequisiteReview, sourceOptions, error,
        notice: req.query.notice === 'handoffSent' ? 'Registrar review was sent to Finance.' : null,
        values: { idempotencyKey, sourceBindingIdempotencyKey: typeof submittedSourceKey === 'string'
          && INTAKE_IDEMPOTENCY_KEY.test(submittedSourceKey) ? submittedSourceKey : crypto.randomUUID() },
        sourceReviewRecovery: buildSourceReviewRecovery(sourceReviewValues, sourceOptions, prerequisiteReview),
        confirmationComplete: Boolean(record.parent.registrar_confirmation_id),
        entryActivated: Boolean(record.parent.entry_activation_id), handoffMatchesPrerequisites, handoffStatus,
        transfereeReviewBinding, transfereeReviewReady,
        handoffReady: Boolean(prerequisiteReview?.ready && transfereeReviewReady)
      });
    } catch (loadError) {
      if (loadError instanceof TermClearanceSummaryUnavailableError) {
        return setPrivateHeaders(res).status(503).render('records/annual-intake-review', {
          title: 'Review enrollment details', currentUser: req.authUser, csrfToken: ensureCsrfToken(req),
          annualId, record: null, checklist: null, financeReadiness: null, error: CLEARANCE_SCHEMA_UNAVAILABLE_MESSAGE,
          notice: null,
          prerequisiteReview: null, sourceOptions: null,
          values: { idempotencyKey: crypto.randomUUID(), sourceBindingIdempotencyKey: crypto.randomUUID() },
          sourceReviewRecovery: buildSourceReviewRecovery(sourceReviewValues),
          confirmationComplete: false, entryActivated: false, handoffMatchesPrerequisites: false, handoffStatus: null,
          transfereeReviewBinding: null, transfereeReviewReady: false, handoffReady: false
        });
      }
      if (loadError instanceof AnnualEnrollmentError || loadError instanceof AnnualFinanceError || loadError instanceof PhysicalChecklistError || loadError instanceof TermClearanceError) {
        return setPrivateHeaders(res).status(loadError.status).render('records/annual-intake-review', {
          title: 'Review enrollment details', currentUser: req.authUser, csrfToken: ensureCsrfToken(req),
          annualId, record: null, checklist: null, financeReadiness: null, error: loadError.message,
          notice: null,
          prerequisiteReview: null, sourceOptions: null,
          values: { idempotencyKey: crypto.randomUUID(), sourceBindingIdempotencyKey: crypto.randomUUID() },
          sourceReviewRecovery: buildSourceReviewRecovery(sourceReviewValues),
          confirmationComplete: false, entryActivated: false, handoffMatchesPrerequisites: false, handoffStatus: null,
          transfereeReviewBinding: null, transfereeReviewReady: false, handoffReady: false
        });
      }
      const incidentId = crypto.randomUUID();
      try {
        logger.error('Annual final review load failed', {
          incidentId,
          operation: 'registrar.annual_final_review.load',
          ...safeErrorDiagnostics(loadError)
        });
      } catch { /* Logging must not replace the safe user response. */ }
      return setPrivateHeaders(res).status(503).render('error', {
        title: 'Final review unavailable', message: `Student, paper checklist, and fee details could not be loaded for final review. Support reference: ${incidentId}.`
      });
    }
  }

  async function renderActivationReview(req, res, enrollmentId, { status = 200, error = null } = {}) {
    try {
      if (!clearanceService?.getTermActivationReview) {
        throw new TermClearanceError('The paper-clearance prerequisite review is unavailable. Term activation is blocked.', 503);
      }
      const review = await clearanceService.getTermActivationReview(req.authUser.id, enrollmentId);
      return setPrivateHeaders(res).status(status).render('records/annual-term-activation-review', {
        title: 'Review term activation', currentUser: req.authUser, csrfToken: ensureCsrfToken(req),
        review, error, idempotencyKey: crypto.randomUUID()
      });
    } catch (loadError) {
      if (loadError instanceof TermClearanceSummaryUnavailableError) {
        return setPrivateHeaders(res).status(503).render('records/annual-term-activation-review', {
          title: 'Review term activation', currentUser: req.authUser, csrfToken: ensureCsrfToken(req),
          review: null, error: CLEARANCE_SCHEMA_UNAVAILABLE_MESSAGE, idempotencyKey: crypto.randomUUID()
        });
      }
      if (loadError instanceof TermClearanceError || loadError instanceof AnnualEnrollmentError) {
        return setPrivateHeaders(res).status(loadError.status).render('records/annual-term-activation-review', {
          title: 'Review term activation', currentUser: req.authUser, csrfToken: ensureCsrfToken(req),
          review: null, error: error || loadError.message, idempotencyKey: crypto.randomUUID()
        });
      }
      const incidentId = crypto.randomUUID();
      try { logger.error('Term activation review load failed', { incidentId, operation: 'registrar.term_activation_review.load', ...safeErrorDiagnostics(loadError) }); }
      catch { /* Logging must not replace the safe user response. */ }
      return setPrivateHeaders(res).status(503).render('error', {
        title: 'Term activation review unavailable', message: `Term prerequisites could not be loaded. Support reference: ${incidentId}.`
      });
    }
  }

  router.get('/', (req, res) => renderList(req, res));
  router.get('/new', async (req, res) => {
    const preEnrollmentId = typeof req.query?.preEnrollmentId === 'string' ? req.query.preEnrollmentId : '';
    if (!preEnrollmentId) return res.redirect(303, '/pre-enrollments');
    if (!preEnrollmentService?.openConversion) {
      return res.status(503).render('error', { title: 'Pre-enrollment unavailable', message: 'The paper record handoff is unavailable.' });
    }
    try {
      const opened = await preEnrollmentService.openConversion(req.authUser.id, preEnrollmentId);
      if (opened.alreadyStarted) {
        if (opened.annualEnrollmentId) return res.redirect(303, `/registrar/intake/${encodeURIComponent(opened.annualEnrollmentId)}/review`);
        throw new AnnualEnrollmentError('Annual enrollment was marked started but its linked record could not be found. Contact the database administrator.', 409);
      }
      const source = opened.record;
      const values = {
        preEnrollmentId: source.id, preEnrollmentVersion: source.version, idempotencyKey: source.id,
        firstName: source.first_name || '', middleName: source.middle_name || '', lastName: source.last_name || '', suffix: source.suffix || '',
        lrn: source.lrn || '', phone: source.student_contact_number || '',
        schoolYear: source.school_year, gradeLevel: source.target_grade_level || '',
        email: source.email || '', studentNo: source.existingStudent?.studentNo || '',
        voucherCode: ['PUB', 'ESC', 'NV'].includes(source.voucher_type_text) ? source.voucher_type_text : '',
        intakeKind: source.applicant_kind, studentReviewFingerprint: source.existingStudent?.profileReviewFingerprint || '',
        addressMode: 'replace', emergencyContactAddressMode: 'replace'
      };
      return renderForm(req, res, { values, preEnrollmentSource: source });
    } catch (error) {
      if (error instanceof PreEnrollmentError || error instanceof AnnualEnrollmentError) {
        return res.status(error.status).render('error', { title: 'Pre-enrollment handoff', message: error.message });
      }
      return res.status(503).render('error', { title: 'Pre-enrollment unavailable', message: 'The paper record could not be opened for enrollment.' });
    }
  });
  router.get('/setup/terms', (req, res) => renderTermOrder(req, res));
  router.post('/setup/terms', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.configureSchoolYearTermOrder(req.authUser.id, req.body || {});
      return res.redirect(303, '/registrar/intake/setup/terms?notice=saved');
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderTermOrder(req, res, { status: error.status, error: error.message });
      return res.status(503).render('error', { title: 'Term setup unavailable', message: 'School-year term order could not be saved.' });
    }
  });
  router.get('/:annualId/manage', (req, res) => renderManagement(req, res, req.params.annualId));
  router.post('/:annualId/transferee-classification', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', {
      title: 'Forbidden', message: 'The form session expired. Reload the page and try again.'
    });
    try {
      if (typeof service.correctAnnualNewIntakeToTransferee !== 'function') {
        throw new AnnualEnrollmentError('Transferee classification correction is unavailable.', 503);
      }
      await service.correctAnnualNewIntakeToTransferee(req.authUser.id, req.params.annualId, { reason: req.body?.reason });
      return res.redirect(303, `/registrar/intake/${encodeURIComponent(req.params.annualId)}/transferee-review?notice=classification_corrected`);
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderManagement(req, res, req.params.annualId, {
        status: error.status, error: error.message, values: req.body || {}
      });
      return res.status(503).render('error', { title: 'Transferee correction unavailable', message: 'The annual intake classification could not be corrected.' });
    }
  });
  router.post('/:annualId/administration-details', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.updateAnnualAdministrationDetails(req.authUser.id, req.params.annualId, req.body || {});
      return res.redirect(303, `/registrar/intake/${encodeURIComponent(req.params.annualId)}/manage?notice=administrationSaved`);
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderManagement(req, res, req.params.annualId, {
        status: error.status, error: error.message, values: req.body || {}, recoveredForm: 'administration-details'
      });
      return res.status(503).render('error', { title: 'Annual enrollment details', message: 'The annual administration details could not be saved.' });
    }
  });
  router.get('/:annualId/fees', (req, res) => res.redirect(303,
    `/registrar/intake/${encodeURIComponent(req.params.annualId)}/review`));
  router.get('/:annualId/review', (req, res) => renderFinalReview(req, res, req.params.annualId));
  router.get('/:enrollmentId/activation-review', (req, res) => renderActivationReview(req, res, req.params.enrollmentId));
  router.post('/:annualId/continuity-source', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    const sourceReviewValues = {
      sourceAnnualId: typeof req.body?.sourceAnnualId === 'string' ? req.body.sourceAnnualId : '',
      reason: typeof req.body?.reason === 'string' ? req.body.reason : '',
      idempotencyKey: typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : ''
    };
    try {
      if (!clearanceService?.bindContinuitySource) throw new TermClearanceError('Continuing source review is unavailable. Registrar handoff is blocked.', 503);
      await clearanceService.bindContinuitySource(req.authUser.id, req.params.annualId, req.body?.sourceAnnualId,
        { reason: req.body?.reason, idempotencyKey: req.body?.idempotencyKey });
      return res.redirect(303, `/registrar/intake/${encodeURIComponent(req.params.annualId)}/review`);
    } catch (error) {
      if (error instanceof TermClearanceError) return renderFinalReview(req, res, req.params.annualId, {
        status: error.status,
        error: error.message,
        sourceReviewValues
      });
      return renderFinalReview(req, res, req.params.annualId, {
        status: 503, error: 'The save did not return confirmation. Check the current enrollment state before retrying.',
        sourceReviewValues
      });
    }
  });
  router.post('/:annualId/handoff', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.submitRegistrarHandoff(req.authUser.id, req.params.annualId, req.body || {});
      return res.redirect(303, `/registrar/intake/${encodeURIComponent(req.params.annualId)}/review?notice=handoffSent`);
    } catch (error) {
      if (error instanceof TermClearanceSummaryUnavailableError) {
        return renderFinalReview(req, res, req.params.annualId, { status: 503, error: CLEARANCE_SCHEMA_UNAVAILABLE_MESSAGE, values: req.body || {} });
      }
      if (error instanceof AnnualEnrollmentError || error instanceof AnnualFinanceError || error instanceof TermClearanceError) {
        return renderFinalReview(req, res, req.params.annualId, { status: error.status, error: error.message, values: req.body || {} });
      }
      return res.status(503).render('error', { title: 'Finance handoff unavailable', message: 'The Registrar handoff was not saved. Review the academic prerequisites and try again.' });
    }
  });
  router.post('/:annualId/first-login-password', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      const credential = await service.issueFirstLoginPassword(req.authUser.id, req.params.annualId);
      return setPrivateHeaders(res).render('records/annual-first-login-credential', {
        title: 'Student first-login password', currentUser: req.authUser, credential
      });
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return setPrivateHeaders(res).status(error.status).render('error', {
        title: 'First-login password unavailable', message: error.message
      });
      return setPrivateHeaders(res).status(503).render('error', {
        title: 'First-login password unavailable', message: 'The one-time password could not be issued.'
      });
    }
  });
  router.post('/:annualId/tags', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.recordAnnualTag(req.authUser.id, req.params.annualId, req.body || {});
      return res.redirect(303, `/registrar/intake/${encodeURIComponent(req.params.annualId)}/manage?notice=saved`);
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderManagement(req, res, req.params.annualId, { status: error.status, error: error.message });
      return res.status(503).render('error', { title: 'Annual enrollment details', message: 'The enrollment tag could not be saved.' });
    }
  });
  router.post('/:annualId/special-subjects', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.addSpecialSubject(req.authUser.id, req.params.annualId, req.body || {});
      return res.redirect(303, `/registrar/intake/${encodeURIComponent(req.params.annualId)}/manage?notice=saved`);
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderManagement(req, res, req.params.annualId, { status: error.status, error: error.message });
      return res.status(503).render('error', { title: 'Annual enrollment details', message: 'The special-subject record could not be saved.' });
    }
  });
  router.post('/:annualId/departure-preview', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      const preview = await service.previewDeparture(req.authUser.id, req.params.annualId,
        req.body?.effectiveEnrollmentId, req.body || {});
      return renderManagement(req, res, req.params.annualId, { preview, values: req.body || {} });
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderManagement(req, res, req.params.annualId, { status: error.status, error: error.message, values: req.body || {}, recoveredForm: 'departure-editor' });
      return res.status(503).render('error', { title: 'Annual enrollment details', message: 'The departure preview could not be loaded.' });
    }
  });
  router.post('/:annualId/departure', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      const result = await service.createDepartureCase(req.authUser.id, req.params.annualId, req.body?.effectiveEnrollmentId, req.body || {});
      const notice = result.applicationStatus === 'scheduled' ? 'departureScheduled'
        : result.applicationStatus === 'needs_review' ? 'departureNeedsReview' : 'departureRecorded';
      return res.redirect(303, `/registrar/intake/${encodeURIComponent(req.params.annualId)}/manage?notice=${notice}`);
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderManagement(req, res, req.params.annualId, { status: error.status, error: error.message, values: req.body || {}, recoveredForm: 'departure-editor' });
      return res.status(503).render('error', { title: 'Annual enrollment details', message: 'The dated departure could not be saved.' });
    }
  });
  router.post('/', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    const values = {};
    for (const key of ['studentNo', 'intakeKind', 'enrollmentStartDate', 'entryTermNumber', 'schoolYear', 'gradeLevel', 'voucherCode', 'email', 'lrn', 'firstName', 'middleName', 'lastName', 'suffix', 'birthDate', 'sex', 'address', 'studentReviewFingerprint',
      'addressMode', 'addressBlockLotStreetPurok', 'addressBarangay', 'addressCity', 'addressProvince', 'addressZip',
      'emergencyContactPerson', 'emergencyContactRelationship', 'emergencyContactPhone', 'emergencyContactAddress', 'emergencyContactAddressMode',
      'emergencyContactAddressBlockLotStreetPurok', 'emergencyContactAddressBarangay', 'emergencyContactAddressCity', 'emergencyContactAddressProvince', 'emergencyContactAddressZip',
      'phone', 'sectionMode', 'annualSectionId', 'section1Id', 'section2Id', 'section3Id', 'section1Override', 'section2Override', 'section3Override', 'idempotencyKey', 'preEnrollmentId', 'preEnrollmentVersion']) {
      values[key] = typeof req.body?.[key] === 'string' ? req.body[key].slice(0, 500) : '';
    }
    values.approvedProfileFields = Array.isArray(req.body?.approvedProfileFields)
      ? req.body.approvedProfileFields.filter((value) => typeof value === 'string').slice(0, 40)
      : typeof req.body?.approvedProfileFields === 'string' ? [req.body.approvedProfileFields] : [];
    for (const [key, value] of Object.entries(req.body || {})) {
      if (/^paper_[a-z0-9_]+_(?:record|status|applicable|token|originals|copies|pieces|note)$/.test(key) && typeof value === 'string') {
        values[key] = value.slice(0, 1000);
      }
    }
    try {
      const result = await service.createAnnualIntake(req.authUser.id, req.body);
      const annualEnrollmentId = Number(result?.annualEnrollmentId);
      if (Number.isSafeInteger(annualEnrollmentId) && annualEnrollmentId > 0) {
        return res.redirect(303, `/registrar/intake/${encodeURIComponent(annualEnrollmentId)}/review`);
      }
      return res.redirect(303, '/registrar/intake?notice=annualCreated');
    } catch (error) {
      const preEnrollmentSource = await loadSourceForRerender(req, values);
      if (error instanceof PhysicalChecklistError) return renderForm(req, res, { status: error.status, error: error.message, values, activeStep: 3, preEnrollmentSource, recovered: true });
      if (error instanceof AnnualEnrollmentError) return renderForm(req, res, { status: error.status, error: error.message, values, activeStep: annualIntakeErrorStep(error), preEnrollmentSource, recovered: true });
      if (isDuplicateKeyError(error)) return renderForm(req, res, { status: 409, error: 'This student already has an annual enrollment for the selected school year.', values, activeStep: 2, preEnrollmentSource, recovered: true });
      const incidentId = crypto.randomUUID();
      try {
        logger.error('Annual intake save failed', {
          incidentId,
          operation: 'registrar.annual_intake.create',
          ...safeErrorDiagnostics(error)
        });
      } catch { /* Logging must not replace the safe user response. */ }
      return renderForm(req, res, {
        status: 503,
        error: `The save did not return a confirmation. Your entries are still on this form and can be retried. Support reference: ${incidentId}.`,
        fallbackMessage: `The save did not return a confirmation. Check the enrollments list before starting a new submission. Support reference: ${incidentId}.`,
        values,
        activeStep: 3,
        preEnrollmentSource,
        recovered: true
      });
    }
  });

  router.post('/:annualId/voucher', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.updateVoucher(req.authUser.id, req.params.annualId, req.body?.voucherCode, req.body?.reason);
      return res.redirect(303, '/registrar/intake?notice=voucherUpdated');
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderList(req, res, { status: error.status, error: error.message });
      return res.status(503).render('error', { title: 'Enrollments unavailable', message: 'The voucher update could not be saved.' });
    }
  });

  router.post('/:enrollmentId/status', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.changeTermStatus(req.authUser.id, req.params.enrollmentId, req.body?.status, req.body?.reason);
      return res.redirect(303, '/registrar/intake?notice=termStatusUpdated');
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderList(req, res, { status: error.status, error: error.message });
      return res.status(503).render('error', { title: 'Enrollments unavailable', message: 'The term status could not be saved.' });
    }
  });

  router.post('/:enrollmentId/section', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      await service.updateTermPlacement(req.authUser.id, req.params.enrollmentId, req.body?.sectionId, req.body?.reason);
      return res.redirect(303, '/registrar/intake?notice=placementUpdated');
    } catch (error) {
      if (error instanceof AnnualEnrollmentError) return renderList(req, res, { status: error.status, error: error.message });
      return res.status(503).render('error', { title: 'Enrollments unavailable', message: 'The term placement could not be saved.' });
    }
  });

  router.post('/:enrollmentId/finalize', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', { title: 'Forbidden', message: 'The form session expired. Reload the page and try again.' });
    try {
      const enrollment = await service.finalizeAnnualTerm(req.authUser.id, req.params.enrollmentId, req.body || {});
      return setPrivateHeaders(res).render('records/enrollment-print', { title: 'Enrollment Form', enrollment, printedAt: new Date() });
    } catch (error) {
      if (error instanceof TermClearanceSummaryUnavailableError) {
        return renderActivationReview(req, res, req.params.enrollmentId, { status: 503, error: CLEARANCE_SCHEMA_UNAVAILABLE_MESSAGE });
      }
      if (error instanceof AnnualEnrollmentError || error instanceof TermClearanceError) return renderActivationReview(req, res, req.params.enrollmentId, { status: error.status, error: error.message });
      return res.status(503).render('error', { title: 'Enrollments unavailable', message: 'The term placement could not be finalized.' });
    }
  });
  return router;
}

module.exports = {
  MAX_BULK_FILE_BYTES,
  MAX_BULK_ROWS,
  WorkbookError,
  inspectZip,
  parseStudentRoster,
  createStudentBulkAccountsRouter,
  createStudentIntakeRouter,
  createAnnualStudentIntakeRouter,
  createAnnualConfirmationRouter
};
