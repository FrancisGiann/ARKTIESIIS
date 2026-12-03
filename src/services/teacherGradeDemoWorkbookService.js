const ExcelJS = require('exceljs');
const { TeacherGradeSubmissionError } = require('./teacherGradeSubmissionService');

const SCHOOL_YEAR = '2026-2027';
const MAX_ROSTER_SIZE = 100;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const REQUIRED_SHEETS = ['INSTRUCTIONS', 'INPUT DATA', 'Term 1', 'Term 2', 'Term 3', 'FINAL GRADES', 'HELPER'];
const GRADE_COLUMNS = [
  { label: 'Term 1', inputColumn: 5 },
  { label: 'Term 2', inputColumn: 6 },
  { label: 'Term 3', inputColumn: 7 },
  { label: 'Final Grade', inputColumn: 8 }
];
const PROTECTION_OPTIONS = {
  selectLockedCells: true,
  selectUnlockedCells: true,
  formatCells: false,
  formatColumns: false,
  formatRows: false,
  insertColumns: false,
  insertRows: false,
  insertHyperlinks: false,
  deleteColumns: false,
  deleteRows: false,
  sort: false,
  autoFilter: false,
  pivotTables: false
};

function getTeacherGradeDemoWorkbookUnavailableMessage(assignment) {
  if (!assignment || assignment.school_year !== SCHOOL_YEAR) {
    return 'A demo workbook is available only for active SY 2026–2027 assignments.';
  }
  if (!Array.isArray(assignment.roster) || assignment.roster.length === 0) {
    return 'A demo workbook is unavailable because this assignment has no active enrolled students.';
  }
  if (assignment.roster.length > MAX_ROSTER_SIZE) {
    return `This class has more than ${MAX_ROSTER_SIZE} students. The configured workbook importer supports up to ${MAX_ROSTER_SIZE}; ask the registrar about the supported workflow.`;
  }
  return null;
}

function cleanText(value) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
    : '';
}

function studentName(student) {
  return [student.first_name, student.middle_name, student.last_name, student.suffix]
    .map(cleanText).filter(Boolean).join(' ');
}

function validateAssignment(assignment) {
  if (!assignment || assignment.school_year !== SCHOOL_YEAR) {
    throw new TeacherGradeSubmissionError('The demo workbook is available only for active SY 2026–2027 assignments.', 409);
  }
  const gradeLevel = cleanText(assignment.grade_level);
  const term = cleanText(assignment.term);
  const sectionName = cleanText(assignment.section_name);
  const subjectName = cleanText(assignment.subject_name);
  if (!gradeLevel || gradeLevel.length > 50 || !term || term.length > 50 || !sectionName || sectionName.length > 100
    || !subjectName || subjectName.length > 200) {
    throw new TeacherGradeSubmissionError('This class context cannot be placed in the demo workbook. Ask the registrar to review the assignment.', 409);
  }
  if (!Array.isArray(assignment.roster) || assignment.roster.length === 0) {
    throw new TeacherGradeSubmissionError('A demo workbook is unavailable because this assignment has no active enrolled students.', 409);
  }
  if (assignment.roster.length > MAX_ROSTER_SIZE) {
    throw new TeacherGradeSubmissionError(`This class has more than ${MAX_ROSTER_SIZE} students. The configured workbook importer supports up to ${MAX_ROSTER_SIZE}; ask the registrar about the supported workflow.`, 409);
  }

  const seenLrns = new Set();
  const roster = assignment.roster.map((student) => {
    const lrn = cleanText(student?.lrn);
    const name = studentName(student || {});
    const studentNo = cleanText(student?.student_no);
    if (!/^\d{12}$/.test(lrn) || seenLrns.has(lrn)) {
      throw new TeacherGradeSubmissionError('This class roster contains a missing, invalid, or duplicate 12-digit LRN. Ask the registrar to review the roster before downloading a workbook.', 409);
    }
    if (!name || name.length > 200 || studentNo.length > 50) {
      throw new TeacherGradeSubmissionError('This class roster has a missing or unsupported student name or number. Ask the registrar to review the roster before downloading a workbook.', 409);
    }
    seenLrns.add(lrn);
    return { lrn, name, studentNo };
  });
  return { term, gradeLevel, sectionName, subjectName, roster };
}

function setText(cell, value) {
  cell.value = String(value);
  cell.numFmt = '@';
}

async function styleSheetIdentity(workbook, assignment, roster) {
  const sheet = workbook.addWorksheet('Grade Entry');
  sheet.properties.defaultRowHeight = 21;
  sheet.views = [{ state: 'frozen', ySplit: 7, xSplit: 4, topLeftCell: 'E8', activeCell: 'E8' }];
  sheet.mergeCells('A1:H1');
  sheet.getCell('A1').value = 'ARKTIESIIS DEMO GRADE WORKBOOK';
  sheet.getCell('A1').font = { bold: true, size: 16, color: { argb: 'FFFFFFFF' } };
  sheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF163B52' } };
  sheet.getCell('A1').alignment = { vertical: 'middle' };
  sheet.getRow(1).height = 30;

  sheet.mergeCells('A2:H2');
  sheet.getCell('A2').value = 'DEMO WORKBOOK — not an official DepEd E-Class Record';
  sheet.getCell('A2').font = { bold: true, color: { argb: 'FF7A2E00' } };
  sheet.getCell('A2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE7CF' } };

  sheet.mergeCells('A4:H4');
  sheet.getCell('A4').value = `School year ${SCHOOL_YEAR} · ${assignment.term} · ${assignment.gradeLevel} · ${assignment.sectionName}`;
  sheet.getCell('A4').font = { bold: true, size: 12 };
  sheet.mergeCells('A5:H5');
  sheet.getCell('A5').value = assignment.subjectName;
  sheet.getCell('A5').font = { bold: true, size: 12 };
  sheet.mergeCells('A6:H6');
  sheet.getCell('A6').value = 'Enter all four grade fields yourself (0–100, up to 2 decimal places). Final Grade is manual; no average is calculated. Recalculate and save in Excel before uploading.';
  sheet.getCell('A6').alignment = { wrapText: true, vertical: 'middle' };
  sheet.getRow(6).height = 34;

  const headers = ['#', 'Student number', 'Student name', 'LRN', ...GRADE_COLUMNS.map(({ label }) => label)];
  const headerRow = sheet.getRow(7);
  headerRow.values = headers;
  headerRow.height = 28;
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF24586F' } };
  headerRow.alignment = { vertical: 'middle', wrapText: true };
  for (let column = 1; column <= 8; column += 1) headerRow.getCell(column).protection = { locked: true };

  sheet.columns = [
    { key: 'rowNumber', width: 6 }, { key: 'studentNo', width: 20 },
    { key: 'studentName', width: 30 }, { key: 'lrn', width: 18 },
    ...GRADE_COLUMNS.map(({ label }) => ({ key: label, width: 15 }))
  ];
  for (const [index, row] of roster.entries()) {
    const entryRow = 8 + index;
    const cells = sheet.getRow(entryRow);
    cells.values = [entryRow - 7, row.studentNo || '—', row.name, row.lrn, null, null, null, null];
    cells.getCell(2).numFmt = '@';
    cells.getCell(3).numFmt = '@';
    cells.getCell(4).numFmt = '@';
    cells.getCell(4).font = { color: { argb: 'FF455A64' } };
    for (let column = 1; column <= 8; column += 1) {
      const cell = cells.getCell(column);
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFD8E0E4' } } };
      cell.protection = { locked: column < 5 };
      if (column >= 5) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
        cell.numFmt = '0.##';
        cell.protection = { locked: false };
        cell.dataValidation = {
          type: 'custom',
          formulae: [`OR(${cell.address}="",AND(ISNUMBER(${cell.address}),${cell.address}>=0,${cell.address}<=100,ROUND(${cell.address},2)=${cell.address}))`],
          allowBlank: true,
          showErrorMessage: true,
          errorTitle: 'Enter a valid grade',
          error: 'Use a number from 0 to 100 with no more than two decimal places.'
        };
      }
    }
  }
  for (const column of ['E', 'F', 'G', 'H']) sheet.getColumn(column).alignment = { horizontal: 'center' };
  await sheet.protect(undefined, PROTECTION_OPTIONS);
  return sheet;
}

async function createTeacherGradeDemoWorkbook(assignment) {
  const context = validateAssignment(assignment);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ARKTIESIIS';
  workbook.lastModifiedBy = 'ARKTIESIIS';
  workbook.subject = 'Synthetic demo workbook for the existing teacher grade submission workflow';
  workbook.title = 'ARKTIESIIS Demo Grade Workbook — SY 2026–2027';
  workbook.calcProperties = { calcMode: 'auto', fullCalcOnLoad: true, forceFullCalc: true };
  await styleSheetIdentity(workbook, context, context.roster);

  for (const name of REQUIRED_SHEETS) {
    const sheet = workbook.addWorksheet(name);
    sheet.state = 'veryHidden';
    await sheet.protect(undefined, PROTECTION_OPTIONS);
  }
  const input = workbook.getWorksheet('INPUT DATA');
  const finalGrades = workbook.getWorksheet('FINAL GRADES');
  setText(input.getCell(3, 4), 'Input Data Sheet for Electronic-Class Record (ECR)');
  setText(input.getCell(10, 14), 'LRN');
  setText(input.getCell(10, 18), 'LRN');
  setText(input.getCell(16, 6), '2026');
  setText(input.getCell(64, 20), '2026_v1.0');

  setText(finalGrades.getCell(2, 2), 'FINAL GRADES');
  setText(finalGrades.getCell(3, 2), 'Strengthened Senior High School Class Record');
  setText(finalGrades.getCell(6, 9), '2026–2027');
  setText(finalGrades.getCell(9, 4), context.gradeLevel);
  setText(finalGrades.getCell(10, 4), context.sectionName);
  setText(finalGrades.getCell(9, 7), context.subjectName);
  setText(finalGrades.getCell(15, 5), 'FIRST TERM');
  setText(finalGrades.getCell(15, 6), 'SECOND TERM');
  setText(finalGrades.getCell(15, 7), 'THIRD TERM');

  context.roster.forEach((student, index) => {
    const entryRow = 8 + index;
    const offset = index % 50;
    const secondBlock = index >= 50;
    const inputRow = 11 + offset;
    const inputLrnColumn = secondBlock ? 18 : 14;
    const inputNameColumn = secondBlock ? 19 : 15;
    const finalRow = (secondBlock ? 68 : 17) + offset;

    setText(input.getCell(inputRow, inputLrnColumn), student.lrn);
    setText(input.getCell(inputRow, inputNameColumn), student.name);
    setText(finalGrades.getCell(finalRow, 3), student.lrn);
    setText(finalGrades.getCell(finalRow, 4), student.name);
    for (const grade of GRADE_COLUMNS) {
      const formula = `IF('Grade Entry'!${String.fromCharCode(64 + grade.inputColumn)}${entryRow}="","",'Grade Entry'!${String.fromCharCode(64 + grade.inputColumn)}${entryRow})`;
      finalGrades.getCell(finalRow, grade.inputColumn).value = { formula, result: null };
      finalGrades.getCell(finalRow, grade.inputColumn).numFmt = '0.##';
    }
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return { buffer: Buffer.from(buffer), mimeType: XLSX_MIME };
}

module.exports = {
  MAX_ROSTER_SIZE,
  SCHOOL_YEAR,
  XLSX_MIME,
  createTeacherGradeDemoWorkbook,
  getTeacherGradeDemoWorkbookUnavailableMessage
};
