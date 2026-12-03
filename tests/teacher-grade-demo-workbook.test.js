const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const express = require('express');
const ExcelJS = require('exceljs');
const readExcelFile = require('read-excel-file/node').default;
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');
const {
  createTeacherGradeDemoWorkbook,
  MAX_ROSTER_SIZE,
  SCHOOL_YEAR,
  XLSX_MIME,
  getTeacherGradeDemoWorkbookUnavailableMessage
} = require('../src/services/teacherGradeDemoWorkbookService');
const { createTeacherGradeSubmissionRouter } = require('../src/routes/teacherGradeSubmissions');
const { TeacherGradeSubmissionError } = require('../src/services/teacherGradeSubmissionService');
const { parseWorkbookRows, validateWorkbookContext } = require('../src/services/gradeImportService');

const VIEWS_DIRECTORY = path.resolve(__dirname, '../views');
const importerSheets = ['INSTRUCTIONS', 'INPUT DATA', 'Term 1', 'Term 2', 'Term 3', 'FINAL GRADES', 'HELPER'];
const hasLibreOffice = spawnSync('libreoffice', ['--version'], { stdio: 'ignore' }).status === 0;

function syntheticRoster(count) {
  return Array.from({ length: count }, (_, index) => ({
    student_no: `SYN-2026-${String(index + 1).padStart(4, '0')}`,
    lrn: String(index + 1).padStart(12, '0'),
    first_name: `Fictional${index + 1}`,
    middle_name: null,
    last_name: 'Learner',
    suffix: null
  }));
}

function syntheticAssignment(roster = syntheticRoster(1)) {
  return {
    school_year: SCHOOL_YEAR,
    term: 'Term 1',
    grade_level: 'Grade 11',
    section_name: 'Demo STEM A',
    subject_name: 'Demo Oral Communication',
    roster
  };
}

test('demo workbook pre-fills one locked roster tab and maps blank grade inputs across both importer blocks', async () => {
  const assignment = syntheticAssignment(syntheticRoster(51));
  const { buffer, mimeType } = await createTeacherGradeDemoWorkbook(assignment);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);

  assert.equal(mimeType, XLSX_MIME);
  assert.equal(workbook.worksheets.filter((sheet) => sheet.state === 'visible').length, 1);
  assert.deepEqual(workbook.worksheets.slice(1).map((sheet) => sheet.name), importerSheets);
  assert.ok(workbook.worksheets.slice(1).every((sheet) => sheet.state === 'veryHidden'));
  const entry = workbook.getWorksheet('Grade Entry');
  const input = workbook.getWorksheet('INPUT DATA');
  const finalGrades = workbook.getWorksheet('FINAL GRADES');

  assert.match(entry.getCell('A1').value, /ARKTIESIIS DEMO GRADE WORKBOOK/);
  assert.match(entry.getCell('A2').value, /not an official DepEd E-Class Record/);
  assert.match(entry.getCell('A4').value, /2026-2027 · Term 1 · Grade 11 · Demo STEM A/);
  assert.equal(entry.getCell('A5').value, 'Demo Oral Communication');
  assert.equal(entry.getCell('B8').value, 'SYN-2026-0001');
  assert.equal(entry.getCell('C8').value, 'Fictional1 Learner');
  assert.equal(entry.getCell('D8').value, '000000000001', 'the leading-zero LRN remains text');
  assert.equal(entry.getCell('E8').value, null, 'grade fields start blank');
  assert.equal(entry.autoFilter, undefined, 'no row sorting/filter controls can break identity-to-grade alignment');
  assert.equal(entry.sheetProtection.sheet, true);
  assert.notEqual(entry.getCell('A7').protection?.locked, false, 'the locked worksheet keeps the header locked by default');
  assert.notEqual(entry.getCell('D8').protection?.locked, false, 'the locked worksheet keeps roster cells locked by default');
  assert.equal(entry.getCell('E8').protection.locked, false);
  for (const column of ['E', 'F', 'G', 'H']) {
    assert.equal(entry.getCell(`${column}8`).fill.fgColor.argb, 'FFFFF2CC');
    assert.equal(entry.getCell(`${column}8`).dataValidation.type, 'custom');
    assert.equal(entry.getCell(`${column}8`).protection.locked, false);
  }

  assert.equal(input.getCell('N11').value, '000000000001');
  assert.equal(input.getCell('O11').value, 'Fictional1 Learner');
  assert.equal(input.getCell('R11').value, '000000000051', 'roster row 51 crosses to the second importer block');
  assert.equal(input.getCell('S11').value, 'Fictional51 Learner');
  assert.equal(finalGrades.getCell('E17').value.formula, `IF('Grade Entry'!E8="","",'Grade Entry'!E8)`);
  assert.equal(finalGrades.getCell('E68').value.formula, `IF('Grade Entry'!E58="","",'Grade Entry'!E58)`);
});

test('class pages share the demo workbook availability rules', () => {
  assert.equal(getTeacherGradeDemoWorkbookUnavailableMessage(syntheticAssignment()), null);
  assert.match(getTeacherGradeDemoWorkbookUnavailableMessage({ ...syntheticAssignment(), school_year: '2025-2026' }), /only for active SY 2026–2027/);
  assert.match(getTeacherGradeDemoWorkbookUnavailableMessage(syntheticAssignment([])), /no active enrolled students/);
  assert.match(getTeacherGradeDemoWorkbookUnavailableMessage(syntheticAssignment(syntheticRoster(101))), /supports up to 100/);
});

test('demo workbook rejects empty, oversized, unsupported, and unusable rosters without truncating', async () => {
  await assert.rejects(createTeacherGradeDemoWorkbook(syntheticAssignment([])), /no active enrolled students/);
  await assert.rejects(createTeacherGradeDemoWorkbook(syntheticAssignment(syntheticRoster(MAX_ROSTER_SIZE + 1))), /supports up to 100/);
  await assert.rejects(createTeacherGradeDemoWorkbook({ ...syntheticAssignment(), school_year: '2025-2026' }), /only for active SY 2026–2027/);
  await assert.rejects(createTeacherGradeDemoWorkbook(syntheticAssignment([{ ...syntheticRoster(1)[0], lrn: '123' }])), /missing, invalid, or duplicate/);
  await assert.rejects(createTeacherGradeDemoWorkbook(syntheticAssignment([
    ...syntheticRoster(1), { ...syntheticRoster(1)[0], student_no: 'SYN-DUPLICATE' }
  ])), /missing, invalid, or duplicate/);
});

test('teacher demo workbook download is private, owned, and has a stable non-personal filename', async () => {
  const calls = [];
  const assignment = { ...syntheticAssignment(), assignment_id: 12 };
  const service = {
    async getTeacherAssignment(actorId, assignmentId, options) {
      calls.push({ actorId, assignmentId, options });
      if (actorId !== 7 || assignmentId !== '12') throw new TeacherGradeSubmissionError('Assigned class not found.', 404);
      return assignment;
    }
  };
  const app = express();
  app.set('views', VIEWS_DIRECTORY);
  app.set('view engine', 'ejs');
  app.use((req, _res, next) => { req.authUser = { id: 7 }; next(); });
  app.use('/teacher/grades', createTeacherGradeSubmissionRouter({ teacherGradeSubmissionService: service }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/teacher/grades/12/demo-workbook`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('content-type'), XLSX_MIME);
    assert.match(response.headers.get('content-disposition'), /ARKTIESIIS-Demo-Grade-Workbook-SY-2026-2027\.xlsx/);
    assert.doesNotMatch(response.headers.get('content-disposition'), /Fictional|Learner|SYN/);
    assert.equal(response.headers.get('set-cookie'), null);
    const bytes = Buffer.from(await response.arrayBuffer());
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes);
    assert.equal(workbook.getWorksheet('Grade Entry').getCell('C8').value, 'Fictional1 Learner');
    assert.deepEqual(calls, [{ actorId: 7, assignmentId: '12', options: { includeLrnForWorkbook: true } }]);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  const deniedApp = express();
  deniedApp.set('views', VIEWS_DIRECTORY);
  deniedApp.set('view engine', 'ejs');
  deniedApp.use((req, _res, next) => { req.authUser = { id: 8 }; next(); });
  deniedApp.use('/teacher/grades', createTeacherGradeSubmissionRouter({ teacherGradeSubmissionService: service }));
  const deniedServer = deniedApp.listen(0, '127.0.0.1');
  await once(deniedServer, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${deniedServer.address().port}/teacher/grades/12/demo-workbook`);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(calls.at(-1), { actorId: 8, assignmentId: '12', options: { includeLrnForWorkbook: true } });
  } finally {
    await new Promise((resolve, reject) => deniedServer.close((error) => error ? reject(error) : resolve()));
  }
});

test('LibreOffice recalculation round trip keeps the generated workbook compatible with the existing importer', {
  skip: !hasLibreOffice && 'LibreOffice is unavailable; the cached-formula round-trip check cannot run.'
}, async () => {
  const roster = syntheticRoster(51);
  const { buffer } = await createTeacherGradeDemoWorkbook(syntheticAssignment(roster));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'arktiesiis-grade-demo-'));
  const inputDirectory = path.join(directory, 'input');
  const outputDirectory = path.join(directory, 'output');
  const profileDirectory = path.join(directory, 'profile');
  await Promise.all([inputDirectory, outputDirectory, profileDirectory].map((item) => fs.mkdir(item)));
  try {
    const inputPath = path.join(inputDirectory, 'Demo-Grade-Workbook.xlsx');
    const savedPath = path.join(outputDirectory, 'Demo-Grade-Workbook.xlsx');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const entry = workbook.getWorksheet('Grade Entry');
    roster.forEach((_, index) => {
      const row = index + 8;
      entry.getCell(row, 5).value = index === 0 ? 0 : 80 + (index % 10);
      entry.getCell(row, 6).value = 90.25;
      entry.getCell(row, 7).value = 91.5;
      entry.getCell(row, 8).value = 92;
    });
    await workbook.xlsx.writeFile(inputPath);

    execFileSync('libreoffice', [
      '--headless', `-env:UserInstallation=${pathToFileURL(profileDirectory).href}`,
      '--convert-to', 'xlsx', '--outdir', outputDirectory, inputPath
    ], { timeout: 60_000, stdio: 'pipe' });

    const savedWorkbook = await readExcelFile(await fs.readFile(savedPath));
    assert.deepEqual(savedWorkbook.map(({ sheet }) => sheet), ['Grade Entry', ...importerSheets]);
    const input = savedWorkbook.find(({ sheet }) => sheet === 'INPUT DATA').data;
    const finalGrades = savedWorkbook.find(({ sheet }) => sheet === 'FINAL GRADES').data;
    assert.deepEqual(validateWorkbookContext(input, finalGrades), {
      schoolYear: '2026-2027', gradeLevel: 'Grade 11', sectionName: 'Demo STEM A', subjectName: 'Demo Oral Communication'
    });
    const rows = parseWorkbookRows(input, finalGrades);
    assert.equal(rows.length, 51);
    assert.equal(rows[0].lrn, '000000000001');
    assert.deepEqual(rows[0].grades.map(({ gradeValue }) => gradeValue), [0, 90.25, 91.5, 92]);
    assert.equal(rows[0].issue, '');
    assert.equal(rows[50].sourceRow, 68, 'the 51st student maps to the first row of the importer’s second block');
    assert.equal(rows[50].lrn, '000000000051');
    assert.deepEqual(rows[50].grades.map(({ gradeValue }) => gradeValue), [80, 90.25, 91.5, 92]);
    assert.equal(rows[50].issue, '');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
