'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ejs = require('ejs');
const express = require('express');
const { normalizeDate, manilaDate, normalizeRecord, RECEIPT_REQUIREMENTS, PRIOR_GRADE_LEVELS, SEX_VALUES, EMERGENCY_RELATIONSHIPS, PreEnrollmentError, createPreEnrollmentService } = require('../src/services/preEnrollmentService');
const { createPreEnrollmentRouter } = require('../src/routes/preEnrollments');
const { requireRole } = require('../src/middleware/roles');
const { applyAddressInput, latestBirthDate, validateStudent } = require('../src/services/studentRecordsService');
const { normalizeStructuredAddress, StudentAddressError } = require('../src/utils/studentAddress');
const { comparePreEnrollmentProfile, PROFILE_REVIEW_GROUPS } = require('../src/utils/studentProfileReview');
const { PROGRAM_CATALOG } = require('../src/utils/paperProgramCatalog');
const { initialize: initializeAddressCopy } = require('../public/js/pre-enrollment-address-copy');
const { initialize: initializeReadmissionEvaluation } = require('../public/js/pre-enrollment-readmission');
const { initialize: initializeDateValidation } = require('../public/js/pre-enrollment-date-validation');

function readyInput(overrides = {}) {
  return {
    schoolYear: '2027-2028', firstName: 'Ari', middleName: 'Mae', lastName: 'Santos', suffix: '', lrn: '012345678901',
    email: 'ari.santos@example.test', birthDate: '2010-05-14',
    studentContactNumber: '09171234567', voucherTypeText: 'ESC', voucherCategoryText: 'CATEGORY A',
    sex: 'Female', profilePhone: '09171234567', birthplace: 'Lucena City', facebookName: 'Ari Santos',
    addressMode: 'replace', addressBlockLotStreetPurok: 'Block 2, Purok 1', addressBarangay: 'Ibabang Iyam',
    addressCity: 'Lucena', addressProvince: 'Quezon', addressZip: '0123',
    emergencyContactPerson: 'Mae Santos', emergencyContactRelationship: 'Mother', emergencyContactPhone: '09181234567',
    emergencyContactAddressMode: 'replace', emergencyContactAddressBlockLotStreetPurok: 'Purok 3',
    emergencyContactAddressBarangay: 'Gulang-gulang', emergencyContactAddressCity: 'Lucena',
    emergencyContactAddressProvince: 'Quezon', emergencyContactAddressZip: '4301',
    motherName: 'Ana Santos', motherPhone: '09170000001', fatherName: 'Ben Santos', fatherPhone: '09170000002',
    preferredTrack: 'Academic Track', preferredCluster: 'ASSH (Arts, Social Science, and Humanities)',
    targetGradeLevel: 'Grade 11', priorGradeLevel: 'Grade 10', priorSchool: 'Lucena High School',
    studentSignaturePresent: '1', studentSignedDate: '2026-10-01', status: 'ready_for_registrar', ...overrides
  };
}

test('pre-enrollment validates supplied paper data, ready requirements, school year, phone, and status', () => {
  const ready = normalizeRecord(readyInput());
  assert.equal(ready.status, 'ready_for_registrar');
  assert.equal(ready.lrn, '012345678901');
  assert.equal(ready.missingRequired.length, 0);
  assert.throws(() => normalizeRecord(readyInput({ birthDate: '' })), (error) =>
    /valid past birth date for first student login/.test(error.message) && error.fields.includes('birthDate'));
  assert.equal(normalizeRecord(readyInput({ status: 'draft', birthDate: '' })).status, 'draft');
  assert.equal(ready.receipts.length, 9);
  assert.deepEqual(RECEIPT_REQUIREMENTS.map(([code]) => code), [
    'report_card', 'birth_certificate', 'good_moral', 'junior_high_certificate', 'certificate_of_rating',
    'esc_certificate', 'national_id', 'two_by_two_photos'
  ]);

  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft' }), /at least one applicant detail or mark a paper item received/);
  assert.throws(() => normalizeRecord(readyInput({ schoolYear: '2027-2029' })), /consecutive years/);
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'unknown' }), /Choose Draft or Ready/);
  assert.throws(() => normalizeRecord(readyInput({ studentContactNumber: '+63 (917' })), /valid phone format/);
  const unicodeAndInternationalContact = normalizeRecord(readyInput({
    firstName: 'Jose\u0301', middleName: '', lastName: 'O’Neill de la Cruz', lrn: '000000000001',
    studentContactNumber: '+63 (917) 123-4567', profilePhone: '+44 20 7946 0958'
  }));
  assert.equal(unicodeAndInternationalContact.firstName, 'Jose\u0301');
  assert.equal(unicodeAndInternationalContact.middleName, null, 'optional middle names remain blank');
  assert.equal(unicodeAndInternationalContact.lastName, 'O’Neill de la Cruz');
  assert.equal(unicodeAndInternationalContact.lrn, '000000000001');
  assert.equal(unicodeAndInternationalContact.profilePhone, '+44 20 7946 0958');
  assert.throws(() => normalizeRecord(readyInput({ studentContactNumber: 'Call 09171234567' })), /digits and may include/);
  assert.throws(() => normalizeRecord(readyInput({ middleName: 'Mae2' })), /Middle name.*letters/);
  assert.throws(() => normalizeRecord(readyInput({ lastName: 'Lee@#' })), /Last name.*letters/);
  assert.throws(() => normalizeRecord(readyInput({ lrn: '000000000001X' })), /lrn/i);
  assert.throws(() => normalizeRecord(readyInput({ lrn: '1234' })), /12-digit LRN/);
  assert.throws(() => normalizeRecord(readyInput({ studentSignedDate: '' })), /signature date/);
  assert.throws(() => normalizeRecord(readyInput({ status: 'enrollment_started' })), /Choose Draft or Ready/);
});

test('front-desk receipt defaults use configured Registrar requirement counts, including zero-count sides', async () => {
  const sql = { Int: 'int' };
  const pool = { request() { return {
    input() { return this; },
    async query(query) {
      if (query.includes('FROM users AS account')) return { recordset: [{ id: 7, role: 'front_desk' }] };
      assert.match(query, /FROM physical_requirement_definitions/);
      return { recordset: [
        { requirement_code: 'jhs_report_card', originals_required: 2, copies_required: 1 },
        { requirement_code: 'birth_certificate', originals_required: 0, copies_required: 3 },
        { requirement_code: 'two_by_two_photo', originals_required: 0, copies_required: 0, pieces_required: 3 }
      ] };
    }
  }; } };
  const service = createPreEnrollmentService({ getPool: async () => pool, sql });
  const defaults = await service.listReceiptCountDefaults(7);
  assert.deepEqual(defaults.report_card, { original: 2, photocopy: 1 });
  assert.deepEqual(defaults.birth_certificate, { original: 0, photocopy: 3 });
  assert.deepEqual(defaults.two_by_two_photos, { original: 3, photocopy: 0 });
  assert.deepEqual(defaults.good_moral, { original: 0, photocopy: 0 }, 'missing configuration never invents a count');
});

test('drafts defer completion but validate every supplied field and Ready errors identify missing controls', () => {
  const draft = normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: '', lrn: '1234',
    email: '', studentContactNumber: '' });
  assert.equal(draft.firstName, null);
  assert.equal(draft.lrn, '1234', 'a syntactically valid partial LRN may be saved for a Draft');
  assert.ok(draft.missingRequired.includes('12-digit LRN'));
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', email: 'not-an-email' }), (error) => {
    assert.equal(error.field, 'email');
    return /valid email address/.test(error.message);
  });
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', lrn: '12x4' }), (error) => {
    assert.equal(error.field, 'lrn');
    return /digits only/.test(error.message);
  });
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: 'Alex123' }), (error) => {
    assert.equal(error.field, 'firstName');
    return /First name.*letters/.test(error.message);
  }, 'Drafts may be incomplete but supplied names still use strict validation');
  assert.throws(() => normalizeRecord(readyInput({ lrn: '01234567890' })), /12-digit LRN/);
  assert.throws(() => normalizeRecord(readyInput({ firstName: '', email: '' })), (error) => {
    assert.deepEqual(error.fields, ['firstName', 'email']);
    return /Complete the paper form/.test(error.message);
  });
});

test('Ready requires every applicant profile and address component while Drafts retain legacy omissions', () => {
  const requiredProfileFields = [
    'sex', 'profilePhone', 'birthplace', 'facebookName',
    'addressBlockLotStreetPurok', 'addressBarangay', 'addressCity', 'addressProvince', 'addressZip',
    'emergencyContactPerson', 'emergencyContactRelationship', 'emergencyContactPhone',
    'motherName', 'motherPhone', 'fatherName', 'fatherPhone',
    'emergencyContactAddressBlockLotStreetPurok', 'emergencyContactAddressBarangay',
    'emergencyContactAddressCity', 'emergencyContactAddressProvince', 'emergencyContactAddressZip'
  ];
  for (const field of requiredProfileFields) {
    assert.throws(() => normalizeRecord(readyInput({ [field]: '' })), (error) => {
      assert.ok(error.fields.includes(field), `${field} appears in the Ready error field list`);
      return /Complete the paper form/.test(error.message);
    }, `Ready rejects a blank ${field}`);
  }
  const copiedAddress = normalizeRecord(readyInput({ emergencyContactSameAsStudent: '1' }));
  assert.equal(copiedAddress.emergencyContactAddress, copiedAddress.address);
  assert.equal(copiedAddress.emergencyContactAddressZip, copiedAddress.addressZip);
  assert.throws(() => normalizeRecord(readyInput({ addressZip: '', emergencyContactSameAsStudent: '1' })), (error) => {
    assert.ok(error.fields.includes('addressZip'));
    assert.ok(!error.fields.some((field) => field.startsWith('emergencyContactAddress')),
      'copied-address errors link only to the visible student-address controls');
    return /Complete the paper form/.test(error.message);
  });

  const legacyDraft = normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: 'Ari',
    addressMode: 'preserve', address: 'Legacy free-text address', sex: 'Other', emergencyContactRelationship: 'Guardian 2' }, {
    current: { address: 'Legacy free-text address', sex: 'Other', emergency_contact_relationship: 'Guardian 2' }
  });
  assert.equal(legacyDraft.address, 'Legacy free-text address');
  assert.equal(legacyDraft.sex, 'Other');
  assert.equal(legacyDraft.emergencyContactRelationship, 'Guardian 2');

  const current = {
    address: 'Saved structured student address', address_block_lot_street_purok: 'Block 2',
    address_barangay: 'Ibabang Iyam', address_city: 'Lucena', address_province: 'Quezon', address_zip: '0123',
    emergency_contact_address: 'Saved structured emergency address', emergency_contact_address_block_lot_street_purok: 'Purok 3',
    emergency_contact_address_barangay: 'Gulang-gulang', emergency_contact_address_city: 'Lucena',
    emergency_contact_address_province: 'Quezon', emergency_contact_address_zip: '4301'
  };
  const kept = normalizeRecord(readyInput({ addressMode: 'preserve', emergencyContactAddressMode: 'preserve' }), { current });
  assert.equal(kept.address, current.address, 'complete saved structured addresses satisfy Ready in keep mode');
  assert.equal(kept.emergencyContactAddress, current.emergency_contact_address);
  assert.throws(() => normalizeRecord(readyInput({ addressMode: 'replace', emergencyContactAddressMode: 'preserve' }), {
    current: { ...current, emergency_contact_address_city: '123', emergency_contact_address_zip: '12' }
  }), (error) => {
    assert.equal(error.field, 'emergencyContactAddressCity');
    return /must include at least one letter/.test(error.message);
  }, 'a kept emergency address validates its resolved components and reports its actual field');
  assert.throws(() => normalizeRecord(readyInput({ addressMode: 'replace', emergencyContactAddressMode: 'preserve' }), {
    current: { ...current, emergency_contact_address_zip: '12' }
  }), (error) => {
    assert.equal(error.field, 'emergencyContactAddressZip');
    return /exactly four digits/.test(error.message);
  }, 'the generic ZIP error maps to the emergency ZIP control');
});

test('an empty or whitespace-only Draft is rejected while applicant details and explicit paper receipts qualify', () => {
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', applicantKind: 'new',
    receivedBy: 'Front Desk', receivedDate: '2026-10-21', studentSignaturePresent: '1', studentSignedDate: '2026-10-21' }),
  /at least one applicant detail or mark a paper item received/,
  'default school year, actor/date metadata, applicant kind, and signature flags alone are not saved applicant content');
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', applicantKind: 'continuing',
    preferredTrack: '', preferredCluster: '', targetGradeLevel: '' }),
  /at least one applicant detail or mark a paper item received/,
  'placeholder selections and applicant classification alone are not applicant details');
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: '   ', lastName: '   ',
    lrn: '   ', studentContactNumber: '   ', receivedBy: 'Front Desk', receivedDate: '2026-10-21' }),
  /at least one applicant detail or mark a paper item received/,
  'whitespace-only applicant values normalize away before the content check');
  assert.equal(normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: 'Ari' }).firstName, 'Ari');
  const receiptOnly = normalizeRecord({ schoolYear: '2027-2028', status: 'draft',
    receipt_report_card_original: '1', receipt_report_card_original_pieces: '1' });
  assert.equal(receiptOnly.firstName, null);
  assert.equal(receiptOnly.receipts.find(({ requirementCode }) => requirementCode === 'report_card').originalReceived, true,
    'explicit receipt of a paper item is sufficient content for a partial Draft');
});

test('readmission Drafts may await a reference, while supplied bindings validate and Ready requires one', () => {
  const id = 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261';
  const partial = normalizeRecord({ schoolYear: '2027-2028', status: 'draft', applicantKind: 'readmission',
    lrn: '012345', targetGradeLevel: 'Grade 11' });
  assert.equal(partial.readmissionEvaluationId, null);
  assert.equal(partial.lrn, '012345');
  const supplied = normalizeRecord({ schoolYear: '2027-2028', status: 'draft', applicantKind: 'readmission',
    lrn: '012345', readmissionEvaluationBinding: `${id}@4` });
  assert.equal(supplied.readmissionEvaluationId, id);
  assert.equal(supplied.readmissionEvaluationVersion, 4);
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', applicantKind: 'readmission',
    lrn: '012345', readmissionEvaluationId: id }), /Reload the return evaluation/);
  assert.throws(() => normalizeRecord(readyInput({ applicantKind: 'readmission' })), (error) => {
    assert.ok(error.fields.includes('readmissionEvaluationBinding'));
    return /accepted, current return evaluation/.test(error.message);
  });
});

test('voucher type accepts only canonical new values and preserves unchanged historical values and category history', () => {
  for (const value of ['', 'PUB', 'ESC', 'NV']) {
    assert.equal(normalizeRecord(readyInput({ voucherTypeText: value })).voucherTypeText, value || null);
  }
  assert.throws(() => normalizeRecord(readyInput({ voucherTypeText: 'PUBLIC' })), /Choose PUB, ESC, NV/);

  const current = { voucher_type_text: 'ESC as written on the original form', voucher_category_text: 'Legacy category' };
  const preserved = normalizeRecord(readyInput({ voucherTypeText: current.voucher_type_text,
    voucherCategoryText: ['malformed hidden legacy field'] }), { current });
  assert.equal(preserved.voucherTypeText, current.voucher_type_text);
  assert.equal(preserved.voucherCategoryText, current.voucher_category_text);
  assert.throws(() => normalizeRecord(readyInput({ voucherTypeText: 'different arbitrary text' }), { current }), /Choose PUB, ESC, NV/);
  assert.equal(normalizeRecord(readyInput({ voucherCategoryText: 'new category input' })).voucherCategoryText, null,
    'removed category inputs never create or overwrite category history');
});

test('pre-enrollment and sections share an exact safe paper program catalog', () => {
  assert.deepEqual(PROGRAM_CATALOG['Academic Track'], [
    'ASSH (Arts, Social Science, and Humanities)',
    'BE (Business & Entrepreneurship)',
    'BE-TECH-PRO HM (Hospitality Management)'
  ]);
  for (const inheritedKey of ['__proto__', 'constructor', 'toString']) {
    assert.throws(() => normalizeRecord(readyInput({ preferredTrack: inheritedKey, preferredCluster: '' })), /listed preferred track/);
    assert.throws(() => normalizeRecord(readyInput({ preferredTrack: 'Academic Track', preferredCluster: inheritedKey })), /belongs to the selected preferred track/);
  }
});

test('shared paper program controls filter every cluster by selected track on both forms', () => {
  const controls = new Map();
  const makePair = (prefix, initialTrack, initialCluster) => {
    const trackListeners = {};
    const track = { value: initialTrack, addEventListener(type, callback) { trackListeners[type] = callback; }, change() { trackListeners.change?.(); } };
    const options = [{ value: '', dataset: {}, hidden: false, disabled: false },
      ...Object.entries(PROGRAM_CATALOG).flatMap(([trackName, clusters]) => clusters.map((clusterName) => ({
        value: clusterName, dataset: { track: trackName }, hidden: false, disabled: false
      })))];
    let selectedValue = initialCluster;
    const cluster = { options, get value() { return selectedValue; }, set value(value) { selectedValue = value; },
      get selectedOptions() { return options.filter((option) => option.value === selectedValue); } };
    controls.set(`${prefix}-track`, track);
    controls.set(`${prefix}-cluster`, cluster);
    return { track, cluster };
  };
  const pre = makePair('pre', 'Academic Track', PROGRAM_CATALOG['Academic Track'][0]);
  const section = makePair('section', 'Tech-Pro Track', PROGRAM_CATALOG['Tech-Pro Track'][1]);
  const source = fs.readFileSync(path.resolve(__dirname, '../public/js/paper-program-fields.js'), 'utf8');
  vm.runInNewContext(source, { document: { getElementById(id) { return controls.get(id) || null; } } });

  const preAcademic = pre.cluster.options.find((option) => option.value === PROGRAM_CATALOG['Academic Track'][0]);
  const preTech = pre.cluster.options.find((option) => option.value === PROGRAM_CATALOG['Tech-Pro Track'][0]);
  assert.equal(preAcademic.hidden, false);
  assert.equal(preTech.hidden, true);
  pre.track.value = 'Tech-Pro Track';
  pre.track.change();
  assert.equal(pre.cluster.value, '', 'changing tracks clears an incompatible saved cluster');
  assert.equal(preAcademic.disabled, true);
  assert.equal(preTech.disabled, false);
  const sectionIct = section.cluster.options.find((option) => option.value === PROGRAM_CATALOG['Tech-Pro Track'][1]);
  assert.equal(section.cluster.value, PROGRAM_CATALOG['Tech-Pro Track'][1]);
  assert.equal(sectionIct.disabled, false, 'section creation uses the same exact catalog filtering');
});

test('long brown envelope checkbox maps only an explicit replacement and preserves legacy receipt rows', () => {
  const received = normalizeRecord(readyInput({ envelopeReceiptMode: 'replace', receipt_long_brown_envelopes_received: '1' }));
  assert.deepEqual(received.receipts.at(-1), {
    requirementCode: 'long_brown_envelopes', originalReceived: true, originalPieces: 3,
    photocopyReceived: false, photocopyPieces: null
  });
  const unchecked = normalizeRecord(readyInput({ envelopeReceiptMode: 'replace' }));
  assert.deepEqual(unchecked.receipts.at(-1), {
    requirementCode: 'long_brown_envelopes', originalReceived: false, originalPieces: null,
    photocopyReceived: false, photocopyPieces: null
  });

  const legacy = { requirement_code: 'long_brown_envelopes', original_received: 1,
    original_pieces: 2, photocopy_received: 1, photocopy_pieces: 1 };
  const preserved = normalizeRecord(readyInput({ envelopeReceiptMode: 'preserve' }), {
    current: { voucher_category_text: 'Legacy category' }, currentReceipts: [legacy]
  });
  assert.deepEqual(preserved.receipts.at(-1), {
    requirementCode: 'long_brown_envelopes', originalReceived: true, originalPieces: 2,
    photocopyReceived: true, photocopyPieces: 1
  });
  assert.throws(() => normalizeRecord(readyInput({ envelopeReceiptMode: 'replace',
    receipt_long_brown_envelopes_original_pieces: '3' })), /one received checkbox/);
});

test('pre-enrollment optional birth date is blank or before the current Manila day', () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
  const priorDay = new Date(`${today}T00:00:00.000Z`);
  priorDay.setUTCDate(priorDay.getUTCDate() - 1);
  const priorDate = priorDay.toISOString().slice(0, 10);
  const nextDay = new Date(`${today}T00:00:00.000Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const nextDate = nextDay.toISOString().slice(0, 10);

  assert.equal(normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: 'Ari', birthDate: '' }).birthDate, null);
  assert.equal(normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: 'Ari', birthDate: priorDate }).birthDate, priorDate);
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: 'Ari', birthDate: today }), /Birth date must be before today/);
  assert.throws(() => normalizeRecord({ schoolYear: '2027-2028', status: 'draft', firstName: 'Ari', birthDate: nextDate }), /Birth date must be before today/);
});

test('optional pre-enrollment dates reject letters and impossible days while allowing blanks and real calendar dates', () => {
  const base = { schoolYear: '2027-2028', status: 'draft', firstName: 'Ari' };
  for (const field of ['studentSignedDate', 'receivedDate', 'birthDate']) {
    for (const value of ['letters', '2026-02-30', '2023-02-29']) {
      assert.throws(() => normalizeRecord({ ...base, [field]: value }), /valid calendar date/,
        `${field} rejects ${value}`);
    }
  }
  assert.equal(normalizeRecord({ ...base, studentSignedDate: '', receivedDate: '', birthDate: '' }).status, 'draft');
  assert.equal(normalizeDate('2024-02-29', 'Date received'), '2024-02-29');
  assert.equal(normalizeDate('2024-01-01', 'Date received'), '2024-01-01');
  assert.equal(normalizeDate('2024-12-31', 'Date received'), '2024-12-31');
  assert.throws(() => normalizeDate('2026-02-30', 'Date received'), /valid calendar date/);
});

test('pre-enrollment validates prior grades, preserves unchanged legacy values, and limits review dates to today in Manila', () => {
  assert.deepEqual(PRIOR_GRADE_LEVELS, ['Grade 10', 'Grade 11', 'Grade 12', 'ALS']);
  for (const grade of PRIOR_GRADE_LEVELS) assert.equal(normalizeRecord(readyInput({ priorGradeLevel: grade })).priorGradeLevel, grade);
  assert.throws(() => normalizeRecord(readyInput({ priorGradeLevel: 'Grade 9' })), /Choose Grade 10, Grade 11, Grade 12, or ALS/);
  assert.throws(() => normalizeRecord(readyInput({ priorGradeLevel: 'Kindergarten' })), /Choose Grade 10, Grade 11, Grade 12, or ALS/);

  const current = { prior_grade_level: 'Grade 13 (legacy)' };
  assert.equal(normalizeRecord(readyInput({ priorGradeLevel: 'Grade 13 (legacy)' }), { current }).priorGradeLevel, current.prior_grade_level);
  assert.equal(normalizeRecord(readyInput({ priorGradeLevel: undefined }), { current }).priorGradeLevel, current.prior_grade_level,
    'an omitted legacy field is preserved during an unrelated edit');
  const earlierSavedGrade = { prior_grade_level: 'Grade 9' };
  assert.equal(normalizeRecord(readyInput({ priorGradeLevel: 'Grade 9' }), { current: earlierSavedGrade }).priorGradeLevel, 'Grade 9',
    'an unchanged value outside the narrowed choices remains saveable on edit');
  assert.throws(() => normalizeRecord(readyInput({ priorGradeLevel: 'Grade 14 (changed)' }), { current }), /Choose Grade 10, Grade 11, Grade 12, or ALS/);

  const today = '2026-11-20';
  assert.equal(normalizeDate(today, 'Student signature date', false, today), today);
  assert.equal(normalizeDate(today, 'Date received', false, today), today);
  assert.throws(() => normalizeDate('2026-11-21', 'Student signature date', false, today), /cannot be in the future/);
  assert.throws(() => normalizeDate('2026-11-21', 'Date received', false, today), /cannot be in the future/);
});

test('pre-enrollment date UI blocks native bad input and range overflow while preserving optional blanks', () => {
  function makeForm({ badInput = false, rangeOverflow = false, disabled = false, value = '' } = {}) {
    const listeners = new Map();
    const dateControl = {
      validity: { badInput, rangeOverflow }, value, disabled, customValidity: '', focused: false, reported: false,
      addEventListener(type, callback) { listeners.set(`date:${type}`, callback); },
      setCustomValidity(message) { this.customValidity = message; },
      checkValidity() {
        return this.disabled || (!this.validity.badInput && !this.validity.rangeOverflow && !this.customValidity);
      },
      focus() { this.focused = true; }, reportValidity() { this.reported = true; }
    };
    const form = {
      noValidate: true,
      querySelectorAll(selector) { assert.equal(selector, 'input[type="date"]'); return [dateControl]; },
      addEventListener(type, callback) { listeners.set(`form:${type}`, callback); }
    };
    initializeDateValidation(form);
    return { form, dateControl, listeners };
  }

  const partialDate = makeForm({ badInput: true });
  partialDate.listeners.get('date:input')();
  assert.match(partialDate.dateControl.customValidity, /complete, valid date/);
  const invalidSubmit = { prevented: false, preventDefault() { this.prevented = true; } };
  partialDate.listeners.get('form:submit')(invalidSubmit);
  assert.equal(invalidSubmit.prevented, true);
  assert.equal(partialDate.dateControl.focused, true);
  assert.equal(partialDate.dateControl.reported, true);
  assert.equal(partialDate.form.noValidate, true, 'draft form keeps its custom completion flow');

  partialDate.dateControl.validity.badInput = false;
  partialDate.dateControl.value = '2024-02-29';
  partialDate.listeners.get('date:input')();
  assert.equal(partialDate.dateControl.customValidity, '', 'correcting a partial value clears the error');
  const correctedSubmit = { prevented: false, preventDefault() { this.prevented = true; } };
  partialDate.listeners.get('form:submit')(correctedSubmit);
  assert.equal(correctedSubmit.prevented, false, 'a corrected leap-day value can submit');

  const clearedPartialDate = makeForm({ badInput: true });
  clearedPartialDate.listeners.get('date:input')();
  clearedPartialDate.dateControl.validity.badInput = false;
  clearedPartialDate.dateControl.value = '';
  clearedPartialDate.listeners.get('date:change')();
  assert.equal(clearedPartialDate.dateControl.customValidity, '', 'clearing the control removes the partial-entry error');
  const clearedSubmit = { prevented: false, preventDefault() { this.prevented = true; } };
  clearedPartialDate.listeners.get('form:submit')(clearedSubmit);
  assert.equal(clearedSubmit.prevented, false, 'a truly blank optional date remains allowed on a Draft');

  const maxDate = makeForm({ rangeOverflow: true, value: '2026-11-06' });
  const overflowSubmit = { prevented: false, preventDefault() { this.prevented = true; } };
  maxDate.listeners.get('form:submit')(overflowSubmit);
  assert.equal(overflowSubmit.prevented, true, 'native max range remains enforced despite novalidate');
  assert.equal(maxDate.dateControl.reported, true);

  const disabledDate = makeForm({ badInput: true, disabled: true });
  const disabledSubmit = { prevented: false, preventDefault() { this.prevented = true; } };
  disabledDate.listeners.get('form:submit')(disabledSubmit);
  assert.equal(disabledSubmit.prevented, false, 'disabled native controls remain barred from validation');

  for (const value of ['', '2024-02-29', '1000-01-01']) {
    const validDate = makeForm({ value });
    const submit = { prevented: false, preventDefault() { this.prevented = true; } };
    validDate.listeners.get('form:submit')(submit);
    assert.equal(submit.prevented, false, `${JSON.stringify(value)} remains valid or intentionally blank`);
    assert.equal(validDate.dateControl.customValidity, '');
  }
});

test('return evaluation is required only for readmission and its selection survives status changes', () => {
  const listeners = {};
  const applicantKind = { value: 'new', addEventListener(type, callback) { listeners[type] = callback; } };
  const evaluation = { value: '', disabled: false, required: false };
  const field = { hidden: false };
  const form = { querySelector(selector) {
    return selector === '#pre-applicant-kind' ? applicantKind
      : selector === '#pre-readmission-evaluation' ? evaluation
        : selector === '[data-readmission-evaluation-field]' ? field : null;
  } };

  initializeReadmissionEvaluation(form);
  assert.equal(field.hidden, true);
  assert.equal(evaluation.disabled, true);
  assert.equal(evaluation.required, false);

  applicantKind.value = 'readmission';
  listeners.change();
  assert.equal(field.hidden, false);
  assert.equal(evaluation.disabled, false);
  assert.equal(evaluation.required, false, 'the server validates the accepted reference only when submitting as Ready');
  evaluation.value = 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261@4';

  applicantKind.value = 'continuing';
  listeners.change();
  assert.equal(field.hidden, true);
  assert.equal(evaluation.disabled, true);
  assert.equal(evaluation.required, false);
  assert.equal(evaluation.value, 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261@4');

  applicantKind.value = 'readmission';
  listeners.change();
  assert.equal(field.hidden, false);
  assert.equal(evaluation.disabled, false);
  assert.equal(evaluation.required, false);
  assert.equal(evaluation.value, 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261@4');
});

test('birth-date validation and input max use the Manila day when UTC is still on the previous date', () => {
  const justAfterManilaMidnight = new Date('2026-10-01T16:00:00.000Z');
  const manilaToday = manilaDate(justAfterManilaMidnight);
  assert.equal(manilaToday, '2026-10-02');
  assert.equal(normalizeDate('2026-10-01', 'Birth date', false, manilaToday), '2026-10-01');
  assert.throws(() => normalizeDate(manilaToday, 'Birth date', false, manilaToday), /Birth date must be before today/);
  assert.equal(latestBirthDate(justAfterManilaMidnight), '2026-10-01');
});

test('pre-enrollment rejects a future birth date submitted directly to the server before database access', async () => {
  const csrfToken = 'c'.repeat(64);
  let poolCalls = 0;
  const service = createPreEnrollmentService({ getPool: async () => { poolCalls += 1; throw new Error('unexpected database access'); } });
  service.listAcceptedReadmissionChoices = async () => [];
  const app = express();
  app.set('views', path.resolve(__dirname, '../views'));
  app.set('view engine', 'ejs');
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    req.authUser = { id: 2, email: 'front-desk@test.invalid', role: 'front_desk' };
    req.session = { csrfToken };
    next();
  });
  app.use('/pre-enrollments', createPreEnrollmentRouter({ preEnrollmentService: service }));
  const server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/pre-enrollments`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, schoolYear: '2027-2028', status: 'draft', birthDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date()) })
    });
    const html = await response.text();
    assert.equal(response.status, 400);
    assert.match(html, /Birth date must be before today/);
    assert.match(html, /name="birthDate" type="date" max="\d{4}-\d{2}-\d{2}"/);
    assert.equal(poolCalls, 0, 'invalid direct requests fail before the service opens a transaction or persists a row');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('unexpected edit errors return an unconfirmed-save reference and log only safe database diagnostics', async () => {
  const csrfToken = 'c'.repeat(64);
  const savedLogs = [];
  const secretMessage = 'synthetic raw query and student data must not leak';
  const logger = { error(...args) { savedLogs.push(args); } };
  const service = {
    async update() {
      const error = new Error(secretMessage);
      error.code = 'ER_PARSE_ERROR';
      error.errno = 1064;
      error.sqlState = '42000';
      error.sqlMessage = secretMessage;
      throw error;
    }
  };
  const app = express();
  app.set('views', path.resolve(__dirname, '../views'));
  app.set('view engine', 'ejs');
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.authUser = { id: 2, email: 'front-desk@test.invalid', role: 'front_desk' };
    req.session = { csrfToken };
    res.locals.currentUser = req.authUser;
    res.locals.csrfToken = csrfToken;
    res.locals.navigationItems = [];
    res.locals.navigationGroups = [];
    next();
  });
  app.use('/pre-enrollments', requireRole('front_desk'), createPreEnrollmentRouter({ preEnrollmentService: service, logger }));
  const server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83260`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, version: '1' })
    });
    const html = await response.text();
    assert.equal(response.status, 503);
    assert.match(html, /could not confirm whether this update was saved/i);
    assert.match(html, /Support reference: [0-9a-f-]{36}/i);
    assert.match(response.headers.get('cache-control') || '', /private, no-store/i);
    assert.doesNotMatch(html, new RegExp(secretMessage));
    assert.equal(savedLogs.length, 1);
    const details = savedLogs[0][1];
    assert.match(details.incidentId, /^[0-9a-f-]{36}$/i);
    const { sourceLocation, ...diagnostics } = details;
    if (sourceLocation) assert.match(sourceLocation, /^src\/routes\/preEnrollments\.js:\d+:\d+$/);
    assert.deepEqual({ ...diagnostics, incidentId: '<support-reference>' }, {
      incidentId: '<support-reference>',
      operation: 'pre_enrollment.update', errorName: 'Error', errorCode: 'ER_PARSE_ERROR',
      errorNumber: 1064, sqlState: '42000'
    });
    assert.equal(details.sqlMessage, undefined);
    assert.equal(details.message, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('pre-enrollment person fields reject numeric garbage and accept legitimate Unicode names', () => {
  const valid = normalizeRecord(readyInput({
    facebookName: 'J. Ari 204', emergencyContactPerson: 'José O’Neill', emergencyContactRelationship: 'Legal guardian',
    motherName: 'María-José', fatherName: 'Jean-Luc D’Arcy', motherPhone: '09171234567', fatherPhone: '09171234567'
  }));
  assert.equal(valid.facebookName, 'J. Ari 204');
  assert.equal(valid.emergencyContactPerson, 'José O’Neill');
  assert.equal(valid.emergencyContactRelationship, 'Legal guardian');
  assert.equal(valid.motherPhone, valid.fatherPhone, 'shared household numbers remain valid');
  for (const [field, value] of [
    ['motherName', '12345'], ['fatherName', '0000'], ['emergencyContactPerson', '9876'],
    ['facebookName', '009988']
  ]) assert.throws(() => normalizeRecord(readyInput({ [field]: value })), /letter/);
  assert.throws(() => normalizeRecord(readyInput({ emergencyContactRelationship: 'Guardian 2' })), /listed emergency contact relationship/);
  const incompleteDraft = normalizeRecord(readyInput({ status: 'draft', motherName: '', fatherName: '', facebookName: '',
    emergencyContactPerson: '', emergencyContactRelationship: '' }));
  assert.equal(incompleteDraft.motherName, null, 'Drafts may leave applicant profile fields blank');
  assert.throws(() => normalizeRecord(readyInput({ motherName: '', fatherName: '', facebookName: '',
    emergencyContactPerson: '', emergencyContactRelationship: '' })), (error) => {
    for (const field of ['motherName', 'fatherName', 'facebookName', 'emergencyContactPerson', 'emergencyContactRelationship']) {
      assert.ok(error.fields.includes(field), `${field} is linked as a missing Ready field`);
    }
    return /Complete the paper form/.test(error.message);
  });
});

test('pre-enrollment sex and relationship choices validate new input and preserve unchanged legacy values', () => {
  assert.deepEqual(SEX_VALUES, ['Male', 'Female']);
  assert.deepEqual(EMERGENCY_RELATIONSHIPS, ['Mother', 'Father', 'Legal guardian', 'Grandparent', 'Sibling', 'Aunt', 'Uncle', 'Other']);
  assert.equal(normalizeRecord(readyInput({ sex: 'female', emergencyContactRelationship: 'mother' })).sex, 'Female');
  assert.equal(normalizeRecord(readyInput({ status: 'draft', sex: '', emergencyContactRelationship: '' })).emergencyContactRelationship, null);
  assert.throws(() => normalizeRecord(readyInput({ sex: 'Other' })), /Choose Male or Female for sex/);

  const current = { sex: 'Other', emergency_contact_relationship: 'Guardian 2' };
  const unchanged = normalizeRecord(readyInput({ status: 'draft', sex: 'Other', emergencyContactRelationship: 'Guardian 2' }), { current });
  assert.equal(unchanged.sex, 'Other');
  assert.equal(unchanged.emergencyContactRelationship, 'Guardian 2');
  assert.throws(() => normalizeRecord(readyInput({ sex: 'Other', emergencyContactRelationship: 'Guardian 2' }), { current }), (error) => {
    assert.ok(['sex', 'emergencyContactRelationship'].includes(error.field));
    return /Choose Male or Female|listed emergency contact relationship/.test(error.message);
  }, 'Ready corrections require legal current values even when an older value is unchanged');
  const edited = normalizeRecord(readyInput({ sex: 'Male', emergencyContactRelationship: 'Other' }), { current });
  assert.equal(edited.sex, 'Male');
  assert.equal(edited.emergencyContactRelationship, 'Other');
});

test('all pre-enrollment lists exclude linked enrolled sources before count and pagination', async () => {
  for (const role of ['front_desk', 'registrar', 'database_admin']) {
    const statements = [];
    const pool = { request() {
      return {
        input() { return this; },
        async query(statement) {
          statements.push(statement);
          if (statement.includes('FROM users AS account')) return { recordset: [{ id: 7, role }] };
          if (statement.includes('SELECT COUNT(*) AS total')) return { recordset: [{ total: 0 }] };
          return { recordset: [] };
        }
      };
    } };
    const service = createPreEnrollmentService({ getPool: async () => pool, sql: {
      Int: 'int', NVarChar: () => 'nvarchar', VarChar: () => 'varchar'
    } });
    const result = await service.list('7', { search: 'Santos', schoolYear: '2027-2028', status: 'ready_for_registrar', page: '2' });
    assert.equal(result.filters.search, 'Santos');
    assert.equal(result.filters.schoolYear, '2027-2028');
    assert.equal(result.filters.status, 'ready_for_registrar');
    const queries = statements.filter((statement) => statement.includes('FROM pre_enrollments AS entry'));
    assert.equal(queries.length, 2, 'the filtered count and paginated rows share the same list predicate');
    for (const query of queries) {
      assert.match(query, /entry\.first_name/);
      assert.match(query, /NOT EXISTS \(SELECT 1 FROM annual_enrollments AS linked[\s\S]*linked\.intake_status = 'enrolled'/);
      assert.match(query, /entry\.status <> 'discarded'/);
      assert.match(query, /@status = '' OR entry\.status = @status/);
    }
  }
});

test('receipt counts require a received original or photocopy and stay independent', () => {
  const value = normalizeRecord(readyInput({ receipt_report_card_original: '1', receipt_report_card_original_pieces: '1' }));
  assert.equal(value.receipts[0].originalReceived, true);
  assert.equal(value.receipts[0].originalPieces, 1);
  assert.equal(value.receipts[0].photocopyReceived, false);
  assert.equal(value.receipts[0].photocopyPieces, null);
  assert.throws(() => normalizeRecord(readyInput({ receipt_report_card_original_pieces: '1' })), /only when those papers were received/);
});

test('structured student and emergency addresses preserve legacy text unless explicitly replaced', () => {
  const legacy = 'Lot 4, Old Street, Lucena';
  const emergency = { emergencyContactAddress: 'Emergency legacy location' };
  applyAddressInput(emergency, { emergencyContactAddress: 'Emergency legacy location' }, 'emergencyContactAddress');
  assert.equal(emergency.emergencyContactAddress, 'Emergency legacy location', 'old API emergency address field remains intact on creation');

  const existing = { address: legacy, address_zip: null };
  const profile = { address: 'client-controlled hidden legacy text' };
  applyAddressInput(profile, { addressMode: 'preserve', address: 'spoofed value' }, 'address', existing);
  assert.equal(profile.address, legacy, 'preserve reads the authoritative stored value');
  assert.equal(profile.addressZip, null);

  const replacement = {};
  applyAddressInput(replacement, {
    addressMode: 'replace', addressBlockLotStreetPurok: 'Block 2, Street 1',
    addressBarangay: 'Ibabang Iyam', addressCity: 'Lucena', addressProvince: 'Quezon', addressZip: '0123'
  }, 'address');
  assert.equal(replacement.addressZip, '0123');
  assert.equal(replacement.address, 'Block 2, Street 1, Ibabang Iyam, Lucena, Quezon, 0123');
  assert.throws(() => applyAddressInput({}, {
    addressMode: 'replace', addressBarangay: 'Barangay 4', addressCity: '123', addressProvince: 'Quezon'
  }, 'address'), /City must include at least one letter/);
  assert.throws(() => normalizeStructuredAddress({ addressProvince: '17' }, 'address'), /Province must include at least one letter/);
  const numberedAddress = normalizeStructuredAddress({
    addressBlockLotStreetPurok: 'Block 3, Lot 4', addressBarangay: 'Barangay 7',
    addressCity: 'Lucena 2', addressProvince: 'Quezon', addressZip: '0123'
  }, 'address');
  assert.equal(numberedAddress.address_barangay, 'Barangay 7');
  assert.equal(numberedAddress.address_zip, '0123');
  const digitOnlyComponents = normalizeStructuredAddress({
    addressBlockLotStreetPurok: '1234', addressBarangay: '7',
    addressCity: 'Lucena 2', addressProvince: 'Quezon', addressZip: '4301'
  }, 'address');
  assert.equal(digitOnlyComponents.address_block_lot_street_purok, '1234');
  assert.equal(digitOnlyComponents.address_barangay, '7');
  const masterProfile = validateStudent({ studentNo: 'S-1', lrn: '012345678901', firstName: 'Ari', lastName: 'Santos' });
  applyAddressInput(masterProfile, {
    addressMode: 'replace', addressBlockLotStreetPurok: '1234', addressBarangay: '7', addressZip: '4301'
  }, 'address');
  assert.equal(masterProfile.address, '1234, 7, 4301');
  assert.equal(masterProfile.addressCity, null);

  const emergencyReplacement = {};
  applyAddressInput(emergencyReplacement, {
    emergencyContactAddressMode: 'replace', emergencyContactAddressBlockLotStreetPurok: 'Purok 1',
    emergencyContactAddressBarangay: 'Gulang-gulang', emergencyContactAddressCity: 'Lucena',
    emergencyContactAddressProvince: 'Quezon', emergencyContactAddressZip: '4301'
  }, 'emergencyContactAddress');
  assert.equal(emergencyReplacement.emergencyContactAddress, 'Purok 1, Gulang-gulang, Lucena, Quezon, 4301');
});

test('same-address flag copies normalized student address and ignores malformed emergency address fields', () => {
  const copied = normalizeRecord(readyInput({
    addressMode: 'replace', addressBlockLotStreetPurok: ' Block 2, Lot 4 ', addressBarangay: 'Ibabang Iyam',
    addressCity: 'Lucena', addressProvince: 'Quezon', addressZip: '0123',
    emergencyContactSameAsStudent: '1', emergencyContactAddressMode: ['invalid'],
    emergencyContactAddress: ['forged legacy text'], emergencyContactAddressBlockLotStreetPurok: ['bad'],
    emergencyContactAddressBarangay: 'E'.repeat(101), emergencyContactAddressCity: 'Lucena',
    emergencyContactAddressProvince: 'Quezon', emergencyContactAddressZip: '12',
    emergencyContactPerson: 'Mae Santos', emergencyContactRelationship: 'Mother', emergencyContactPhone: '09181234567'
  }));
  assert.equal(copied.address, 'Block 2, Lot 4, Ibabang Iyam, Lucena, Quezon, 0123');
  assert.equal(copied.addressZip, '0123');
  assert.equal(copied.emergencyContactAddress, copied.address);
  assert.equal(copied.emergencyContactAddressBlockLotStreetPurok, copied.addressBlockLotStreetPurok);
  assert.equal(copied.emergencyContactAddressBarangay, copied.addressBarangay);
  assert.equal(copied.emergencyContactAddressCity, copied.addressCity);
  assert.equal(copied.emergencyContactAddressProvince, copied.addressProvince);
  assert.equal(copied.emergencyContactAddressZip, '0123');
  assert.equal(copied.emergencyContactPerson, 'Mae Santos');
  assert.equal(copied.emergencyContactRelationship, 'Mother');
  assert.equal(copied.emergencyContactPhone, '09181234567');
  assert.equal(Object.hasOwn(copied, 'emergencyContactSameAsStudent'), false,
    'the transient form control is absent from the canonical record');
  const manualCopy = normalizeRecord(readyInput({
    addressMode: 'replace', addressBlockLotStreetPurok: 'Block 2, Lot 4', addressBarangay: 'Ibabang Iyam',
    addressCity: 'Lucena', addressProvince: 'Quezon', addressZip: '0123', emergencyContactSameAsStudent: '0',
    emergencyContactAddressMode: 'replace', emergencyContactAddressBlockLotStreetPurok: 'Block 2, Lot 4',
    emergencyContactAddressBarangay: 'Ibabang Iyam', emergencyContactAddressCity: 'Lucena',
    emergencyContactAddressProvince: 'Quezon', emergencyContactAddressZip: '0123',
    emergencyContactPerson: 'Mae Santos', emergencyContactRelationship: 'Mother', emergencyContactPhone: '09181234567'
  }));
  assert.deepEqual(copied, manualCopy, 'equivalent copy and manual submissions normalize to one canonical record');

  const copiedFromStudent = normalizeRecord(readyInput({ emergencyContactSameAsStudent: 'on' }));
  assert.equal(copiedFromStudent.emergencyContactAddress, copiedFromStudent.address);
  assert.equal(copiedFromStudent.emergencyContactAddressZip, copiedFromStudent.addressZip);
  const separateDraft = normalizeRecord(readyInput({ status: 'draft', emergencyContactSameAsStudent: '0',
    emergencyContactAddressMode: 'replace', emergencyContactAddressBlockLotStreetPurok: 'Separate location',
    emergencyContactAddressBarangay: '', emergencyContactAddressCity: '', emergencyContactAddressProvince: '',
    emergencyContactAddressZip: '' }));
  assert.equal(separateDraft.emergencyContactAddress, 'Separate location', 'a Draft keeps its independent partial emergency address');
  for (const malformed of [['1'], 'yes', 2]) {
    assert.throws(() => normalizeRecord(readyInput({ emergencyContactSameAsStudent: malformed })), /same address as the student/);
  }
});

test('same-address flag resolves saved keep and submitted replace student addresses before copying', () => {
  const legacyCurrent = {
    address: '  Legacy address, exactly as saved  ', address_block_lot_street_purok: null,
    address_barangay: null, address_city: null, address_province: null, address_zip: null,
    emergency_contact_address: 'Separate emergency legacy', emergency_contact_address_zip: '4301'
  };
  const preserved = normalizeRecord(readyInput({ status: 'draft',
    addressMode: 'preserve', address: 'spoofed posted legacy', addressBlockLotStreetPurok: 'ignored component',
    emergencyContactSameAsStudent: 'true', emergencyContactAddressMode: 'replace', emergencyContactAddressZip: 'bad'
  }), { current: legacyCurrent });
  assert.equal(preserved.address, '  Legacy address, exactly as saved  ');
  assert.equal(preserved.emergencyContactAddress, '  Legacy address, exactly as saved  ');
  assert.equal(preserved.emergencyContactAddressBlockLotStreetPurok, null);
  assert.equal(preserved.emergencyContactAddressZip, null);
  assert.throws(() => normalizeRecord(readyInput({
    addressMode: 'preserve', address: 'spoofed posted legacy', emergencyContactSameAsStudent: 'true'
  }), { current: legacyCurrent }), (error) => {
    assert.ok(error.fields.includes('addressBlockLotStreetPurok'));
    assert.ok(error.fields.includes('addressZip'));
    assert.ok(!error.fields.includes('emergencyContactAddressZip'), 'copied-address failures point to visible student controls');
    return /Complete the paper form/.test(error.message);
  });
  assert.throws(() => normalizeRecord(readyInput({ addressMode: 'preserve', address: 'forged text' })), (error) => {
    assert.equal(error.field, 'addressMode');
    return /There is no saved address to keep/.test(error.message);
  }, 'a Ready create cannot treat client-supplied legacy text as a saved address');

  const replaced = normalizeRecord(readyInput({
    addressMode: 'replace', addressBlockLotStreetPurok: 'Block 9', addressBarangay: 'Gulang-gulang',
    addressCity: 'Lucena', addressProvince: 'Quezon', addressZip: '0123', emergencyContactSameAsStudent: true
  }), { current: { ...legacyCurrent, address: 'Old saved address' } });
  assert.equal(replaced.address, 'Block 9, Gulang-gulang, Lucena, Quezon, 0123');
  assert.equal(replaced.emergencyContactAddress, replaced.address);
  assert.equal(replaced.emergencyContactAddressZip, '0123');
});

test('address-copy browser behavior tracks student modes and restores the separate emergency draft', () => {
  function input(value) {
    const listeners = {};
    return { value, readOnly: false, listeners, addEventListener(type, listener) { listeners[type] = listener; },
      dispatch(type) { listeners[type]?.(); } };
  }
  function form({ savedStudentAddress = '', checked = false, studentMode = 'replace', studentValues = [], emergencyValues = [] } = {}) {
    const checkbox = input('1'); checkbox.checked = checked;
    const mode = input(studentMode);
    const manualFields = { hidden: false };
    const preview = { hidden: true };
    const previewValue = { textContent: '' };
    const studentComponents = studentValues.map(input);
    const emergencyComponents = emergencyValues.map(input);
    const selectors = new Map([
      ['[data-copy-student-address-checkbox]', checkbox], ['[data-emergency-address-manual-fields]', manualFields],
      ['[data-student-address-copy-preview]', preview], ['[data-student-address-copy-value]', previewValue],
      ['[data-student-address-mode]', mode]
    ]);
    return { dataset: { savedStudentAddress }, selectors, studentComponents, emergencyComponents,
      querySelector(selector) { return selectors.get(selector) || null; },
      querySelectorAll(selector) { return selector === '[data-student-address-component]' ? studentComponents : emergencyComponents; } };
  }

  const view = form({ savedStudentAddress: 'Legacy student text stays exact', studentValues: ['Block 2', 'Barangay', 'Lucena', 'Quezon', '0123'],
    emergencyValues: ['Emergency draft', '', '', '', '4301'] });
  initializeAddressCopy(view);
  const checkbox = view.selectors.get('[data-copy-student-address-checkbox]');
  const preview = view.selectors.get('[data-student-address-copy-preview]');
  const previewValue = view.selectors.get('[data-student-address-copy-value]');
  const manual = view.selectors.get('[data-emergency-address-manual-fields]');
  assert.equal(preview.hidden, true);
  assert.equal(manual.hidden, false);
  checkbox.checked = true; checkbox.dispatch('change');
  assert.equal(manual.hidden, true);
  assert.equal(preview.hidden, false);
  assert.equal(previewValue.textContent, 'Block 2, Barangay, Lucena, Quezon, 0123');
  assert.ok(view.emergencyComponents.every((field) => field.readOnly));
  view.studentComponents[0].value = 'Block 8'; view.studentComponents[0].dispatch('input');
  assert.match(previewValue.textContent, /^Block 8,/);
  const mode = view.selectors.get('[data-student-address-mode]');
  mode.value = 'preserve'; mode.dispatch('change');
  assert.equal(previewValue.textContent, 'Legacy student text stays exact');
  view.studentComponents[0].value = 'Ignored while preserving'; view.studentComponents[0].dispatch('input');
  assert.equal(previewValue.textContent, 'Legacy student text stays exact');
  checkbox.checked = false; checkbox.dispatch('change');
  assert.equal(manual.hidden, false);
  assert.equal(preview.hidden, true);
  assert.ok(view.emergencyComponents.every((field) => !field.readOnly));
  assert.deepEqual(view.emergencyComponents.map((field) => field.value), ['Emergency draft', '', '', '', '4301']);
  assert.equal(mode.value, 'preserve');

  const rerenderedError = form({ savedStudentAddress: 'Saved address', checked: true, studentMode: 'preserve',
    studentValues: ['draft student component'], emergencyValues: ['separate emergency draft', '', '', '', 'bad'] });
  initializeAddressCopy(rerenderedError);
  assert.equal(rerenderedError.selectors.get('[data-student-address-copy-preview]').hidden, false);
  assert.equal(rerenderedError.selectors.get('[data-student-address-copy-value]').textContent, 'Saved address');
  assert.deepEqual(rerenderedError.emergencyComponents.map((field) => field.value), ['separate emergency draft', '', '', '', 'bad']);
});

test('returning address comparison presents one atomic approval per address with components visible', () => {
  const source = {
    address: 'Block 2, Ibabang Iyam, Lucena, Quezon, 0123',
    address_block_lot_street_purok: 'Block 2', address_barangay: 'Ibabang Iyam', address_city: 'Lucena',
    address_province: 'Quezon', address_zip: '0123',
    emergency_contact_address: 'Purok 3, Gulang-gulang, Lucena, Quezon, 4301',
    emergency_contact_address_block_lot_street_purok: 'Purok 3', emergency_contact_address_barangay: 'Gulang-gulang',
    emergency_contact_address_city: 'Lucena', emergency_contact_address_province: 'Quezon', emergency_contact_address_zip: '4301'
  };
  const current = { address: 'Legacy student address', emergency_contact_address: 'Legacy emergency address' };
  const differences = comparePreEnrollmentProfile(source, current).filter((item) => item.differs);
  const address = differences.find((item) => item.key === 'address');
  const emergency = differences.find((item) => item.key === 'emergencyContactAddress');
  assert.match(address.sourceValue, /Barangay: Ibabang Iyam/);
  assert.match(address.sourceValue, /ZIP code: 0123/);
  assert.match(address.studentValue, /Legacy free-text address/);
  assert.match(emergency.sourceValue, /Block and lot, street\/purok: Purok 3/);
  assert.ok(PROFILE_REVIEW_GROUPS.some(({ key }) => key === 'address'));
  assert.ok(!PROFILE_REVIEW_GROUPS.some(({ key }) => ['addressZip', 'addressCity', 'emergencyContactAddressZip'].includes(key)),
    'address columns cannot be approved separately');
});

test('address field component strings stay at five visible fields and enforce compatibility length and ZIP markup', async () => {
  const base = {
    addressBlockLotStreetPurok: 'B'.repeat(200), addressBarangay: 'B'.repeat(100),
    addressCity: 'C'.repeat(100), addressProvince: 'P'.repeat(88), addressZip: '0123'
  };
  const exactLimit = normalizeStructuredAddress(base, 'address');
  assert.equal(exactLimit.formatted.length, 500);
  assert.equal(exactLimit.address_zip, '0123');
  assert.throws(() => normalizeStructuredAddress({ ...base, addressProvince: 'P'.repeat(90) }, 'address'), StudentAddressError);
  assert.throws(() => normalizeStructuredAddress({ ...base, addressZip: '123' }, 'address'), /exactly four digits/);

  const partial = path.resolve(__dirname, '../views/records/partials/address-fields.ejs');
  const html = await ejs.renderFile(partial, {
    prefix: 'address', values: { addressZip: '0123', addressMode: 'preserve' }, student: { address: 'Old free text address' }
  });
  assert.equal((html.match(/<label for="student-address-(?:addressBlockLotStreetPurok|addressBarangay|addressCity|addressProvince|addressZip)">/g) || []).length, 5);
  assert.match(html, /name="addressZip" maxlength="4" inputmode="numeric" pattern="\[0-9\]\{4\}"[^>]*value="0123"/);
  assert.match(html, /Old free text address/);
  assert.match(html, /name="addressMode"/);
  assert.doesNotMatch(html, /data-student-address-source|data-student-address-component|emergencyContactSameAsStudent/,
    'shared profile callers keep the original markup without explicit opt-in');

  const emergencyPartial = path.resolve(__dirname, '../views/records/partials/address-fields.ejs');
  const optedIn = await ejs.renderFile(emergencyPartial, {
    prefix: 'emergencyContactAddress', allowEmergencyAddressCopy: true,
    values: { emergencyContactAddressMode: 'replace', emergencyContactSameAsStudent: '1' }, student: null
  });
  assert.match(optedIn, /name="emergencyContactSameAsStudent" value="1"[^>]*checked/);
  assert.match(optedIn, /data-emergency-address-manual-fields/);
  assert.match(optedIn, /data-emergency-address-component/);
});

function detailRecord(id, status = 'ready_for_registrar') {
  return {
    id,
    school_year: '2027-2028',
    first_name: 'Ari',
    middle_name: 'Mae',
    last_name: 'Santos',
    suffix: '',
    lrn: '012345678901',
    student_contact_number: '09171234567',
    applicant_kind: 'readmission',
    email: 'ari.santos@example.test', birth_date: '2008-04-21', sex: 'Female', profile_phone: '09171234567',
    address: 'Block 2, Lucena', address_block_lot_street_purok: 'Block 2', address_barangay: 'Ibabang Iyam',
    address_city: 'Lucena', address_province: 'Quezon', address_zip: '4301',
    emergency_contact_person: 'Mae Santos', emergency_contact_relationship: 'Mother',
    emergency_contact_phone: '09181234567', emergency_contact_address: 'Purok 3, Lucena',
    emergency_contact_address_block_lot_street_purok: 'Purok 3', emergency_contact_address_barangay: 'Gulang-gulang',
    emergency_contact_address_city: 'Lucena', emergency_contact_address_province: 'Quezon', emergency_contact_address_zip: '0123',
    mother_name: 'Ana Santos', mother_phone: '09170000001', father_name: 'Ben Santos', father_phone: '09170000002',
    birthplace: 'Lucena City', facebook_name: 'Ari Santos',
    readmission_evaluation_id: 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261', readmission_evaluation_version: 4,
    readmission_evaluation: { applicant_lrn: '012345678901', school_year: '2027-2028', target_grade_level: 'Grade 11', status: 'accepted', version: 4 },
    voucher_type_text: 'ESC as written on original school form',
    voucher_category_text: 'CATEGORY A',
    preferred_track: 'Academic Track',
    preferred_cluster: 'ASSH (Arts, Social Science, and Humanities) — long fixture cluster text to verify wrapping',
    target_grade_level: 'Grade 11',
    prior_grade_level: 'Grade 10',
    prior_school: 'Lucena High School',
    student_signature_present: 1,
    student_signed_date: '2026-10-01',
    received_by: 'Pat Fixture',
    received_date: '2026-10-03',
    creator_first_name: 'Pat',
    creator_last_name: 'Fixture',
    updater_first_name: 'Rae',
    updater_last_name: 'Registrar',
    status,
    version: status === 'enrollment_started' ? 3 : 2,
    receipts: RECEIPT_REQUIREMENTS.map(([requirement_code], index) => ({
      requirement_code,
      original_received: index === 0 || index === 7,
      original_pieces: index === 0 ? 1 : index === 7 ? 3 : null,
      photocopy_received: index === 1,
      photocopy_pieces: index === 1 ? 1 : null
    })).concat([{ requirement_code: 'long_brown_envelopes', original_received: 1, original_pieces: 3,
      photocopy_received: 0, photocopy_pieces: null }]),
    events: [
      { event_type: 'created', version: 1, first_name: 'Pat', last_name: 'Fixture', created_at: '2026-10-02 09:10:00.000', from_status: null, to_status: 'draft' },
      { event_type: 'submitted_ready', version: 2, first_name: 'Rae', last_name: 'Registrar', created_at: '2026-10-03 10:30:00.000', from_status: 'draft', to_status: 'ready_for_registrar' },
      ...(status === 'enrollment_started'
        ? [{ event_type: 'enrollment_started', version: 3, first_name: 'Rae', last_name: 'Registrar', created_at: '2026-10-04 11:45:00.000', from_status: 'ready_for_registrar', to_status: 'enrollment_started' }]
        : [])
    ],
    revisions: [{
      field_name: 'preferred_cluster',
      before_value: 'ASSH (Arts, Social Science, and Humanities)',
      after_value: 'ASSH (Arts, Social Science, and Humanities) — confirmed from a longer handwritten paper note to test wrapping',
      first_name: 'Rae',
      last_name: 'Registrar',
      created_at: '2026-10-03 10:30:00.000'
    }]
  };
}

function createPreEnrollmentTransactionHarness({ evaluation = null, students = [], duplicateAnnual = [], history = [], current = null } = {}) {
  const queries = [];
  const createdSubmissions = new Map();
  let poolCalls = 0;
  const sql = {
    ISOLATION_LEVEL: { SERIALIZABLE: 'serializable' }, MAX: 'MAX', Int: 'INT', Date: 'DATE', Bit: 'BIT', SmallInt: 'SMALLINT',
    Char: () => 'CHAR', VarChar: () => 'VARCHAR', NVarChar: () => 'NVARCHAR'
  };
  class Request {
    constructor() { this.inputs = {}; }
    input(name, _type, value) { this.inputs[name] = value; return this; }
    async query(statement) {
      const normalized = statement.replace(/\s+/g, ' ').trim();
      const call = { statement: normalized, inputs: { ...this.inputs } };
      queries.push(call);
      if (normalized.startsWith('SELECT account.id, account.role')) {
        return { recordset: [{ id: 1, role: 'front_desk', first_name: 'Synthetic', last_name: 'Desk' }] };
      }
      if (normalized.startsWith('SELECT id, request_fingerprint, status FROM pre_enrollments WHERE idempotency_key')) {
        const prior = createdSubmissions.get(call.inputs.idempotencyKey);
        return { recordset: prior ? [{ ...prior }] : [] };
      }
      if (normalized.includes('FROM readmission_evaluations WHERE id = @evaluationId FOR UPDATE')) {
        return { recordset: evaluation ? [evaluation] : [] };
      }
      if (normalized === 'SELECT id FROM students WHERE lrn = @lrn FOR UPDATE') {
        return { recordset: students.filter((student) => student.lrn === call.inputs.lrn).map(({ id }) => ({ id })) };
      }
      if (normalized === 'SELECT id, lrn FROM students WHERE id = @evaluationStudentId FOR UPDATE') {
        return { recordset: students.filter((student) => Number(student.id) === call.inputs.evaluationStudentId) };
      }
      if (normalized.startsWith('SELECT id FROM annual_enrollments WHERE student_id = @studentId')) {
        return { recordset: duplicateAnnual };
      }
      if (normalized.startsWith('SELECT annual.school_year, annual.intake_status')) return { recordset: history };
      if (normalized.startsWith('SELECT entry.*')) return { recordset: current ? [{ ...current }] : [] };
      if (normalized.startsWith('SELECT * FROM pre_enrollment_receipts')) return { recordset: [] };
      if (normalized.startsWith('INSERT INTO pre_enrollments')) {
        createdSubmissions.set(call.inputs.idempotencyKey, { id: call.inputs.recordId, request_fingerprint: call.inputs.fingerprint, status: call.inputs.status });
      }
      if (normalized.startsWith('UPDATE pre_enrollments SET')) return { rowsAffected: [1] };
      return { recordset: [], rowsAffected: [1] };
    }
  }
  class Transaction {
    constructor() { this.started = false; }
    async begin() { this.started = true; }
    request() { return new Request(); }
    async commit() { this.started = false; }
    async rollback() { this.started = false; }
  }
  const pool = { request: () => new Request() };
  const service = createPreEnrollmentService({ getPool: async () => { poolCalls += 1; return pool; }, sql, transactionFactory: () => new Transaction() });
  return { service, queries, getPoolCalls: () => poolCalls };
}

test('empty direct Draft submissions stop before database access and valid Draft retries remain idempotent', async () => {
  const empty = createPreEnrollmentTransactionHarness();
  await assert.rejects(empty.service.create(1, { schoolYear: '2027-2028', status: 'draft', applicantKind: 'new',
    receivedBy: 'Front Desk', receivedDate: '2026-10-21', studentSignaturePresent: '1', studentSignedDate: '2026-10-21',
    idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83260' }), /at least one applicant detail or mark a paper item received/);
  assert.equal(empty.getPoolCalls(), 0, 'normalization rejects a default-only direct request before opening a database connection');
  assert.equal(empty.queries.length, 0, 'an invalid empty Draft cannot write a row or audit event');

  const serviceHarness = createPreEnrollmentTransactionHarness();
  const partial = { schoolYear: '2027-2028', status: 'draft', firstName: 'Ari',
    idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83261' };
  const saved = await serviceHarness.service.create(1, partial);
  const repeated = await serviceHarness.service.create(1, partial);
  assert.equal(saved.alreadyCreated, false);
  assert.equal(repeated.id, saved.id);
  assert.equal(repeated.alreadyCreated, true, 'a repeated valid Draft submission returns its existing row');
  assert.equal(serviceHarness.queries.filter(({ statement }) => statement.startsWith('INSERT INTO pre_enrollments')).length, 1,
    'an idempotent retry does not insert a duplicate record');
});

test('pre-enrollment Draft transaction defers missing readmission evaluation without creating student or annual rows', async () => {
  const learner = { id: 44, lrn: '012345678901' };
  const noEvaluation = createPreEnrollmentTransactionHarness({ students: [learner], history: [
    { school_year: '2025-2026', intake_status: 'enrolled', has_departure: 0 }
  ] });
  const saved = await noEvaluation.service.create(1, { schoolYear: '2027-2028', status: 'draft', applicantKind: 'readmission',
    lrn: learner.lrn, idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83263' });
  assert.equal(saved.alreadyCreated, false);
  assert.ok(noEvaluation.queries.some(({ statement }) => statement.startsWith('INSERT INTO pre_enrollments')));
  assert.ok(noEvaluation.queries.some(({ statement }) => statement.startsWith('SELECT annual.school_year')),
    'existing enrollment history still informs readmission eligibility');
  assert.equal(noEvaluation.queries.some(({ statement }) => /INSERT INTO (students|annual_enrollments)/.test(statement)), false,
    'saving a Draft creates only the paper intake row and its audit/receipt history');

  const currentReference = { id: 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261', applicant_lrn: learner.lrn, student_id: learner.id,
    school_year: '2027-2028', target_grade_level: 'Grade 11', status: 'accepted', version: 4, curriculum_review_status: 'resolved' };
  const partialBinding = createPreEnrollmentTransactionHarness({ evaluation: currentReference, students: [learner] });
  await partialBinding.service.create(1, { schoolYear: '2027-2028', status: 'draft', applicantKind: 'readmission',
    lrn: '012345', readmissionEvaluationBinding: `${currentReference.id}@4`,
    idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83264' });
  assert.ok(partialBinding.queries.some(({ statement }) => statement === 'SELECT id, lrn FROM students WHERE id = @evaluationStudentId FOR UPDATE'),
    'a supplied reference still verifies ownership when the Draft LRN is incomplete');
  assert.ok(partialBinding.queries.some(({ statement }) => statement.startsWith('INSERT INTO pre_enrollments')));

  const staleBinding = createPreEnrollmentTransactionHarness({ evaluation: { ...currentReference, version: 3 } });
  await assert.rejects(staleBinding.service.create(1, { schoolYear: '2027-2028', status: 'draft', applicantKind: 'readmission',
    lrn: '012345', readmissionEvaluationBinding: `${currentReference.id}@4`,
    idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83265' }), /no longer accepted and current/);
  assert.equal(staleBinding.queries.some(({ statement }) => statement.startsWith('INSERT INTO pre_enrollments')), false,
    'stale supplied evaluation references cannot be stored in a Draft');

  const duplicate = createPreEnrollmentTransactionHarness({ students: [learner], duplicateAnnual: [{ id: 92 }] });
  await assert.rejects(duplicate.service.create(1, { schoolYear: '2027-2028', status: 'draft', applicantKind: 'readmission',
    lrn: learner.lrn, idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83266' }), /already has an annual record/);
  assert.equal(duplicate.queries.some(({ statement }) => statement.startsWith('INSERT INTO pre_enrollments')), false,
    'same-year duplicate guards remain active for Drafts');
});

test('continuous-history alert names the matched prior school year and only asks to remove an attached evaluation', async () => {
  const learner = { id: 44, lrn: '012345678901' };
  const history = [{ school_year: '2026-2027', intake_status: 'enrolled', has_departure: 0 }];
  const newApplicant = createPreEnrollmentTransactionHarness({ students: [learner], history });
  await assert.rejects(newApplicant.service.create(1, { schoolYear: '2027-2028', status: 'draft', applicantKind: 'new',
    lrn: learner.lrn, idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83268' }), (error) => {
    assert.equal(error.field, 'applicantKind');
    assert.equal(error.message,
      'This LRN already has an Ark enrollment for 2026–2027. Select Continuing student under Applicant status.');
    return true;
  });

  const evaluation = { id: 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261', applicant_lrn: learner.lrn, student_id: learner.id,
    school_year: '2027-2028', target_grade_level: 'Grade 11', status: 'accepted', version: 4, curriculum_review_status: 'resolved' };
  const returnApplicant = createPreEnrollmentTransactionHarness({ evaluation, students: [learner], history });
  await assert.rejects(returnApplicant.service.create(1, { schoolYear: '2027-2028', status: 'draft', applicantKind: 'readmission',
    lrn: learner.lrn, readmissionEvaluationBinding: `${evaluation.id}@4`,
    idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83269' }), (error) => {
    assert.equal(error.field, 'readmissionEvaluationBinding');
    assert.equal(error.message,
      'This LRN already has an Ark enrollment for 2026–2027. Select Continuing student under Applicant status and remove the attached return evaluation.');
    return true;
  });
});

test('Ready record updates preserve their status without an action and allow only an explicit Draft action to downgrade', async () => {
  const current = Object.fromEntries([
    ['id', 'a342bc01-2a68-4f19-a7fd-4d5bb1d83267'], ['status', 'ready_for_registrar'], ['version', 3],
    ['school_year', '2027-2028'], ['applicant_kind', 'new'], ['student_signature_present', 0]
  ]);
  current.school_year = '2027-2028';
  current.applicant_kind = 'new';
  const noAction = createPreEnrollmentTransactionHarness({ current });
  const input = readyInput({ status: undefined });
  const updated = await noAction.service.update(1, current.id, 3, input);
  assert.equal(updated.status, 'ready_for_registrar');
  assert.equal(noAction.queries.find(({ statement }) => statement.startsWith('UPDATE pre_enrollments SET'))?.inputs.status,
    'ready_for_registrar');

  const explicitDraft = createPreEnrollmentTransactionHarness({ current });
  const downgraded = await explicitDraft.service.update(1, current.id, 3, readyInput({ status: 'draft' }));
  assert.equal(downgraded.status, 'draft');
  assert.equal(explicitDraft.queries.find(({ statement }) => statement.startsWith('UPDATE pre_enrollments SET'))?.inputs.status,
    'draft', 'a downgrade is possible only when the user explicitly chooses Save draft');
});

test('pre-enrollment routes keep database administrators read-only and deny unrelated staff roles', async () => {
  const app = express();
  const csrfToken = 'c'.repeat(64);
  const calls = [];
  const successfulCreates = [];
  const choicesCalls = [];
  const updateInputs = [];
  const roleIds = { registrar: 1, front_desk: 2, database_admin: 3, teacher: 4, finance: 5, student: 6 };
  const acceptedChoice = { id: 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261', version: 4, applicant_lrn: '012345678901', first_name: 'Ari', last_name: 'Santos', school_year: '2027-2028', target_grade_level: 'Grade 11' };
  app.set('views', path.resolve(__dirname, '../views'));
  app.set('view engine', 'ejs');
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    const role = req.headers['x-test-role'] || 'front_desk';
    req.authUser = { id: roleIds[role], email: `${role}@test.invalid`, role };
    req.session = { csrfToken };
    next();
  });
  app.get('/front-desk', requireRole('front_desk'), (_req, res) => res.redirect(303, '/pre-enrollments'));
  app.use('/pre-enrollments', requireRole('registrar', 'front_desk', 'database_admin'), createPreEnrollmentRouter({
    preEnrollmentService: {
      async list(actorId) { calls.push(['list', actorId]); return { rows: [{ id: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83261', first_name: 'Ari', middle_name: '', last_name: 'Santos', suffix: '', lrn: '012345678901', school_year: '2027-2028', status: 'ready_for_registrar', recorder_first_name: 'Front', recorder_last_name: 'Desk', updated_at: '2026-10-03' }], filters: { search: '', schoolYear: '', status: '' }, pagination: { page: 1, pageSize: 20, totalRecords: 1, totalPages: 1, from: 1, to: 1 } }; },
      async getActorDisplayName(actorId) { calls.push(['display', actorId]); return 'Front Desk'; },
      async create(actorId, input) {
        calls.push(['create', actorId]);
        const record = normalizeRecord(input);
        successfulCreates.push({ actorId, record });
        return { id: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83261' };
      },
      async update(actorId, id, version, input) {
        calls.push(['update', actorId]); updateInputs.push(input);
        if (input.lastName === 'stale-version') throw new PreEnrollmentError('This record changed after the form was opened. Reload and review the latest version.', 409);
        throw new PreEnrollmentError('The correction needs a current accepted evaluation.', 409, 'readmissionEvaluationBinding');
      },
      async discardDraft(actorId, id, version) {
        calls.push(['discardDraft', actorId, id, version]);
        return { id, version: Number(version) + 1, status: 'discarded' };
      },
      async listAcceptedReadmissionChoices(actorId, schoolYear) { choicesCalls.push([actorId, schoolYear]); return [acceptedChoice]; },
      async get(actorId, id) {
        calls.push(['get', actorId]);
        const record = detailRecord(id, id === '7342bc01-2a68-4f19-a7fd-4d5bb1d83261' ? 'draft'
          : ['b342bc01-2a68-4f19-a7fd-4d5bb1d83261', 'd342bc01-2a68-4f19-a7fd-4d5bb1d83261', 'e342bc01-2a68-4f19-a7fd-4d5bb1d83261'].includes(id)
            ? 'enrollment_started' : 'ready_for_registrar');
        if (id === '7342bc01-2a68-4f19-a7fd-4d5bb1d83261') {
          record.version = 2;
          record.events = record.events.slice(0, 1);
        }
        if (id === 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261') {
          record.applicant_kind = 'new';
          record.birth_date = null;
        }
        if (id === 'f342bc01-2a68-4f19-a7fd-4d5bb1d83261') {
          record.events = [{
            ...record.events[0],
            details_json: JSON.stringify({ demoFixture: { fixtureType: 'hostinger-demo-legacy-intake-v2' } })
          }];
        }
        if (id === '9342bc01-2a68-4f19-a7fd-4d5bb1d83261') {
          record.sex = 'Other';
          record.emergency_contact_relationship = 'Guardian 2';
        }
        if (['b342bc01-2a68-4f19-a7fd-4d5bb1d83261', 'd342bc01-2a68-4f19-a7fd-4d5bb1d83261'].includes(id)) {
          record.linkedAnnualEnrollment = {
            id: id === 'd342bc01-2a68-4f19-a7fd-4d5bb1d83261' ? 72 : 71,
            intake_status: id === 'd342bc01-2a68-4f19-a7fd-4d5bb1d83261' ? 'enrolled' : 'pending',
            school_year: '2026-2027', grade_level: 'Grade 11'
          };
        }
        return record;
      }
    }
  }));
  app.post('/registrar/intake', requireRole('registrar'), (_req, res) => res.status(204).end());
  const server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const frontDeskHome = await fetch(`${origin}/front-desk`, { redirect: 'manual' });
    assert.equal(frontDeskHome.status, 303);
    assert.equal(frontDeskHome.headers.get('location'), '/pre-enrollments');
    const frontDeskList = await fetch(`${origin}/pre-enrollments`);
    assert.equal(frontDeskList.status, 200);
    const frontDeskListHtml = await frontDeskList.text();
    assert.match(frontDeskListHtml, /Copy the details from the student’s paper form/);
    assert.match(frontDeskListHtml, /Record paper form/);
    assert.match(frontDeskListHtml, /class="records-student-list pre-enrollment-record-list"/);
    assert.match(frontDeskListHtml, /LRN 012345678901/);
    assert.match(frontDeskListHtml, /2027-2028/);
    assert.match(frontDeskListHtml, /href="\/pre-enrollments\/a342bc01-2a68-4f19-a7fd-4d5bb1d83261">Open record/);
    assert.match(frontDeskListHtml, /aria-label="Open pre-enrollment record for Ari Santos"/);
    assert.match(frontDeskListHtml, /Last updated[\s\S]*?2026-10-03[\s\S]*?By Front Desk/);
    assert.doesNotMatch(frontDeskListHtml, /<table[^>]*pre-enrollment-list-table/,
      'front-desk records use stacked identity rows rather than a wide table');
    const draftDetail = await fetch(`${origin}/pre-enrollments/7342bc01-2a68-4f19-a7fd-4d5bb1d83261`);
    const draftDetailHtml = await draftDetail.text();
    assert.equal(draftDetail.status, 200);
    assert.match(draftDetailHtml, /action="\/pre-enrollments\/7342bc01-2a68-4f19-a7fd-4d5bb1d83261\/discard"[\s\S]*?data-confirm-title="Discard this Draft\?"/);
    assert.match(draftDetailHtml, /name="version" value="2"/);
    assert.match(draftDetailHtml, /data-enable-confirmed-delete disabled>Discard Draft/,
      'the destructive submit stays disabled until confirmation support loads');
    assert.match(draftDetailHtml, /<noscript><span[^>]*>Enable JavaScript to confirm discarding this Draft/);
    assert.match(draftDetailHtml, /src="\/js\/pre-enrollment-delete\.js" defer/);
    const registrarDraft = await fetch(`${origin}/pre-enrollments/7342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      headers: { 'x-test-role': 'registrar' }
    });
    assert.match(await registrarDraft.text(), /Discard Draft/);
    const adminDraft = await fetch(`${origin}/pre-enrollments/7342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      headers: { 'x-test-role': 'database_admin' }
    });
    const adminDraftHtml = await adminDraft.text();
    assert.equal(adminDraft.status, 200);
    assert.doesNotMatch(adminDraftHtml, /Discard Draft|\/discard/,
      'database administrators keep read-only access to Draft records');
    for (const token of [undefined, 'invalid-csrf-token']) {
      const fields = { version: '2' };
      if (token !== undefined) fields._csrf = token;
      const rejected = await fetch(`${origin}/pre-enrollments/7342bc01-2a68-4f19-a7fd-4d5bb1d83261/discard`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields)
      });
      assert.equal(rejected.status, 403, 'Draft discard requires a valid CSRF token');
    }
    const adminDiscard = await fetch(`${origin}/pre-enrollments/7342bc01-2a68-4f19-a7fd-4d5bb1d83261/discard`, {
      method: 'POST', headers: { 'x-test-role': 'database_admin', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, version: '2' })
    });
    assert.equal(adminDiscard.status, 403, 'the server rejects direct discard requests by database administrators');
    const confirmedDiscard = await fetch(`${origin}/pre-enrollments/7342bc01-2a68-4f19-a7fd-4d5bb1d83261/discard`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, version: '2' }), redirect: 'manual'
    });
    assert.equal(confirmedDiscard.status, 303);
    assert.equal(confirmedDiscard.headers.get('location'), '/pre-enrollments?notice=draftDiscarded');
    assert.deepEqual(calls.find((call) => call[0] === 'discardDraft'), ['discardDraft', roleIds.front_desk,
      '7342bc01-2a68-4f19-a7fd-4d5bb1d83261', '2']);
    for (const role of ['teacher', 'finance', 'student']) {
      assert.equal((await fetch(`${origin}/pre-enrollments/7342bc01-2a68-4f19-a7fd-4d5bb1d83261/discard`, {
        method: 'POST', headers: { 'x-test-role': role, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ _csrf: csrfToken, version: '2' })
      })).status, 403);
    }
    const newFormResponse = await fetch(`${origin}/pre-enrollments/new`);
    assert.equal(newFormResponse.status, 200);
    assert.match(newFormResponse.headers.get('cache-control'), /no-store/);
    const newFormHtml = await newFormResponse.text();
    assert.match(newFormHtml, /<label for="pre-voucher-type">Voucher type as written<\/label>/);
    assert.match(newFormHtml, /name="voucherTypeText"/);
    assert.doesNotMatch(newFormHtml, /voucher category|voucherCategoryText/i,
      'removed voucher category is absent from active paper forms');
    assert.doesNotMatch(newFormHtml, /Historical value \(preserve\)/,
      'new forms never relabel rejected POST text as a saved historical value');
    assert.match(newFormHtml, /<select id="pre-prior-grade" name="priorGradeLevel">/);
    for (const grade of PRIOR_GRADE_LEVELS) assert.match(newFormHtml, new RegExp(`<option value="${grade}"`));
    assert.doesNotMatch(newFormHtml, /<option value="Grade [1-9]"/,
      'new prior-grade choices are limited to Grade 10 through Grade 12 and ALS');
    assert.doesNotMatch(newFormHtml, /<input id="pre-prior-grade"/);
    assert.match(newFormHtml, new RegExp(`id="pre-signed-date"[^>]*max="${manilaDate()}"`));
    assert.match(newFormHtml, new RegExp(`id="pre-received-date"[^>]*max="${manilaDate()}"`));
    for (const cluster of Object.values(PROGRAM_CATALOG).flat()) assert.ok(newFormHtml.includes(cluster.replaceAll('&', '&amp;')),
      `paper cluster option ${cluster} is present for dynamic track selection`);
    assert.match(newFormHtml, /src="\/js\/paper-program-fields\.js" defer/);
    assert.match(newFormHtml, /Three long brown envelopes received/);
    assert.match(newFormHtml, /<label for="pre-email">Email<\/label>/);
    assert.match(newFormHtml, /<label for="pre-sex">Sex<\/label>/);
    for (const value of SEX_VALUES) assert.match(newFormHtml, new RegExp(`<option value="${value}"`));
    assert.doesNotMatch(newFormHtml, /<option value="Other">/,
      'new pre-enrollment forms offer only Male, Female, and blank sex values');
    assert.match(newFormHtml, /<select id="pre-emergency-relationship" name="emergencyContactRelationship">/);
    for (const value of EMERGENCY_RELATIONSHIPS) assert.ok(newFormHtml.includes(`value="${value}"`), `${value} relationship option is present`);
    assert.match(newFormHtml, /<summary>Student profile, address, family, and emergency details<\/summary>[\s\S]*?Every field in this section is required for Ready/);
    assert.doesNotMatch(newFormHtml, /These details are not required to submit the paper record as Ready/);
    assert.match(newFormHtml, /aria-describedby="pre-email-help"/);
    assert.match(newFormHtml, /id="pre-email-help">This email will be used for the student’s account\./);
    assert.ok(newFormHtml.indexOf('<label for="pre-email">Email</label>') < newFormHtml.indexOf('data-pre-enrollment-optional-profile'),
      'required Email stays visible before the collapsed Ready-required profile details');
    assert.match(newFormHtml, /<details class="pre-enrollment-optional-details" data-pre-enrollment-optional-profile>/,
      'Ready-required profile, address, family, and emergency details are collapsed on a clean form');
    assert.match(newFormHtml, /<details class="pre-enrollment-optional-details" data-pre-enrollment-receipts><summary>Receipt checklist · eight paper requirements and envelopes<\/summary>/,
      'the receipt checklist has a separate collapsed disclosure without an optional marker');
    assert.match(newFormHtml, /<legend>National ID<\/legend>/,
      'the National ID legend does not use an optional marker');
    assert.doesNotMatch(newFormHtml, /\((?:optional|required for Ready[^)]*)\)/i,
      'field labels do not use optional or Ready requirement suffixes');
    assert.match(newFormHtml, /required for a return after a break/,
      'the return evaluation keeps its conditional requirement label');
    assert.match(newFormHtml, /For a return after a break, choose the accepted evaluation for this applicant, school year, and grade/,
      'the return evaluation keeps its conditional help text');
    assert.match(newFormHtml, /New and continuing enrollments require it\./,
      'the birth-date requirement remains in field help rather than its label');
    for (const [id, name] of [['pre-lrn', 'lrn'], ['pre-track', 'preferredTrack'], ['pre-grade', 'targetGradeLevel'],
      ['pre-prior-grade', 'priorGradeLevel'], ['pre-prior-school', 'priorSchool'], ['pre-signature-check', 'studentSignaturePresent'],
      ['pre-received-date', 'receivedDate']]) {
      assert.match(newFormHtml, new RegExp(`id="${id}"[^>]*name="${name}"`), `${name} remains in the visible paper form`);
    }
    const optionalProfileBlock = newFormHtml.match(/<details class="pre-enrollment-optional-details" data-pre-enrollment-optional-profile>([\s\S]*?)<\/details>/)?.[1];
    assert.ok(optionalProfileBlock);
    assert.doesNotMatch(optionalProfileBlock, /name="birthDate"/);
    assert.match(newFormHtml, /name="birthDate"[^>]*aria-describedby="pre-birth-date-help"/);
    assert.match(optionalProfileBlock, /name="addressBlockLotStreetPurok"/);
    assert.match(optionalProfileBlock, /name="motherName"/);
    assert.match(optionalProfileBlock, /name="emergencyContactPerson"/);
    assert.match(newFormHtml, /name="receipt_report_card_original"/);
    assert.match(newFormHtml, /name="emergencyContactSameAsStudent" value="1"[^>]*><span>Same address as student<\/span>/);
    assert.match(newFormHtml, /src="\/js\/pre-enrollment-address-copy\.js" defer/);
    assert.match(newFormHtml, /data-readmission-evaluation-field/);
    assert.match(newFormHtml, /data-pre-enrollment-form/);
    assert.match(newFormHtml, /data-pre-enrollment-date-validation/);
    assert.match(newFormHtml, /src="\/js\/pre-enrollment-date-validation\.js" defer/);
    assert.match(newFormHtml, /novalidate/);
    assert.match(newFormHtml, /Save an incomplete Draft after entering at least one applicant detail or marking a paper item received; an empty form cannot be saved/);
    assert.match(newFormHtml, /name="status" value="draft">Save draft/);
    assert.match(newFormHtml, /name="status" value="ready_for_registrar">Submit as Ready/);
    assert.doesNotMatch(newFormHtml, /<select[^>]+name="status"/);
    assert.match(newFormHtml, /src="\/js\/form-unsaved-changes\.js" defer/);
    assert.match(newFormHtml, /src="\/js\/pre-enrollment-readmission\.js" defer/);
    assert.match(fs.readFileSync(path.resolve(__dirname, '../public/css/app.css'), 'utf8'),
      /\.pre-enrollment-form \[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
    assert.match(newFormHtml, /accepted evaluation for this applicant, school year, and grade/);
    assert.doesNotMatch(newFormHtml, /profile source|saved binding is stale|explicit current selection/i);
    assert.match(newFormHtml, /A saved surname and past birth date are also required before a new or continuing student can start enrollment/);
    assert.doesNotMatch(newFormHtml, /name="emergencyContactSameAsStudent" value="1"[^>]*checked/,
      'fresh pre-enrollment forms start unchecked');
    const idempotencyKey = newFormHtml.match(/name="idempotencyKey" value="([0-9a-f-]{36})"/)?.[1];
    assert.ok(idempotencyKey);
    const writesBeforeCsrfFailures = calls.filter(([method]) => ['create', 'update'].includes(method)).length;
    for (const token of [undefined, 'invalid-csrf-token']) {
      const headers = { 'x-test-role': 'front_desk', 'content-type': 'application/x-www-form-urlencoded' };
      const fields = { idempotencyKey, schoolYear: '2027-2028', status: 'draft' };
      if (token !== undefined) fields._csrf = token;
      const rejected = await fetch(`${origin}/pre-enrollments`, { method: 'POST', headers,
        body: new URLSearchParams(fields) });
      assert.equal(rejected.status, 403, 'authorized front desk still needs a valid CSRF token to create a paper draft');
    }
    for (const token of [undefined, 'invalid-csrf-token']) {
      const headers = { 'x-test-role': 'registrar', 'content-type': 'application/x-www-form-urlencoded' };
      const fields = { version: '2', schoolYear: '2027-2028', status: 'draft' };
      if (token !== undefined) fields._csrf = token;
      const rejected = await fetch(`${origin}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
        method: 'POST', headers, body: new URLSearchParams(fields)
      });
      assert.equal(rejected.status, 403, 'authorized registrar still needs a valid CSRF token to edit a paper record');
    }
    assert.equal(calls.filter(([method]) => ['create', 'update'].includes(method)).length, writesBeforeCsrfFailures,
      'missing or invalid CSRF requests are rejected before create/update service writes');
    const blankDraft = await fetch(`${origin}/pre-enrollments`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, idempotencyKey, schoolYear: '2027-2028', status: 'draft' }), redirect: 'manual'
    });
    const blankDraftHtml = await blankDraft.text();
    assert.equal(blankDraft.status, 400, 'a default-only Draft is rejected by the HTTP route');
    assert.match(blankDraftHtml, /Add at least one applicant detail or mark a paper item received before saving a Draft/);
    assert.match(blankDraftHtml, /id="pre-enrollment-error-summary" role="alert" tabindex="-1"/,
      'the validation response exposes the focusable error summary even when no individual field is invalid');
    assert.doesNotMatch(blankDraftHtml, /notice=saved|enrollment_started/i,
      'an empty submission does not show a saved or enrolled outcome');
    assert.equal(successfulCreates.length, 0, 'the route service does not persist an empty Draft');
    const whitespaceDraft = await fetch(`${origin}/pre-enrollments`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, idempotencyKey, schoolYear: '2027-2028', status: 'draft',
        firstName: '   ', lrn: '  ', receivedBy: 'Front Desk', receivedDate: '2026-10-21' })
    });
    assert.equal(whitespaceDraft.status, 400, 'whitespace-only direct requests are not meaningful Drafts');
    assert.equal(successfulCreates.length, 0, 'auto-filled receipt metadata does not cause an empty request to persist');
    const partialDraft = await fetch(`${origin}/pre-enrollments`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, idempotencyKey, schoolYear: '2027-2028', status: 'draft', firstName: 'Draft learner' }),
      redirect: 'manual'
    });
    assert.equal(partialDraft.status, 303, 'a partial Draft with applicant content still saves through the HTTP route');
    assert.match(partialDraft.headers.get('location'), /\?notice=saved$/);
    assert.equal(successfulCreates.length, 1);
    assert.equal(successfulCreates[0].record.status, 'draft');
    const validReady = await fetch(`${origin}/pre-enrollments`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83270',
        ...readyInput({ emergencyContactSameAsStudent: '1' }) }),
      redirect: 'manual'
    });
    assert.equal(validReady.status, 303, 'the new Draft content guard leaves a complete Ready submission valid');
    assert.equal(successfulCreates.length, 2);
    assert.equal(successfulCreates[1].record.status, 'ready_for_registrar');
    assert.equal(successfulCreates[1].record.emergencyContactAddress, successfulCreates[1].record.address,
      'a complete Ready request can use the same-address copy behavior');
    const readyFailure = await fetch(`${origin}/pre-enrollments`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83262',
        schoolYear: '2027-2028', firstName: 'Recovered first name', status: 'ready_for_registrar' })
    });
    const readyFailureHtml = await readyFailure.text();
    assert.equal(readyFailure.status, 400);
    assert.match(readyFailureHtml, /Complete the required fields before submitting as Ready/);
    const compactReadyError = readyFailureHtml.match(/<div class="form-alert pre-enrollment-error-summary"[\s\S]*?<\/div>/)?.[0] || '';
    const readyErrorCount = Number(compactReadyError.match(/(\d+) fields need attention/)?.[1]);
    assert.ok(readyErrorCount > 1, 'many missing Ready fields show an optional field count');
    assert.match(compactReadyError, /Go to first field: Last name/,
      'the compact validation summary gives an immediate action for the first invalid control');
    assert.match(compactReadyError, new RegExp(`<summary>Show all ${readyErrorCount} fields<\/summary>`));
    assert.equal(compactReadyError.match(/<li>/g)?.length, readyErrorCount,
      'the expandable list preserves an individual link for each invalid field');
    assert.doesNotMatch(compactReadyError, /first name, middle name|student address block|emergency contact address/,
      'the alert does not repeat the long prose list of required fields');
    assert.match(readyFailureHtml, /href="#pre-last" data-error-target="lastName">Last name/);
    assert.match(readyFailureHtml, /href="#pre-lrn" data-error-target="lrn">LRN/);
    for (const [field, id] of [
      ['sex', 'pre-sex'], ['profilePhone', 'pre-profile-phone'], ['birthplace', 'pre-birthplace'], ['facebookName', 'pre-facebook-name'],
      ['addressBlockLotStreetPurok', 'student-address-addressBlockLotStreetPurok'], ['addressBarangay', 'student-address-addressBarangay'],
      ['addressCity', 'student-address-addressCity'], ['addressProvince', 'student-address-addressProvince'], ['addressZip', 'student-address-addressZip'],
      ['emergencyContactPerson', 'pre-emergency-person'], ['emergencyContactRelationship', 'pre-emergency-relationship'],
      ['emergencyContactPhone', 'pre-emergency-phone'], ['motherName', 'pre-mother-name'], ['motherPhone', 'pre-mother-phone'],
      ['fatherName', 'pre-father-name'], ['fatherPhone', 'pre-father-phone'],
      ['emergencyContactAddressBlockLotStreetPurok', 'emergency-address-emergencyContactAddressBlockLotStreetPurok'],
      ['emergencyContactAddressBarangay', 'emergency-address-emergencyContactAddressBarangay'],
      ['emergencyContactAddressCity', 'emergency-address-emergencyContactAddressCity'],
      ['emergencyContactAddressProvince', 'emergency-address-emergencyContactAddressProvince'],
      ['emergencyContactAddressZip', 'emergency-address-emergencyContactAddressZip']
    ]) {
      assert.match(readyFailureHtml, new RegExp(`href="#${id}" data-error-target="${field}"`),
        `${field} Ready error links to its visible control`);
    }
    assert.match(readyFailureHtml, /data-unsaved-initially-dirty="true"/);
    const recoveredFirstName = readyFailureHtml.match(/<input id="pre-first"[^>]*>/)?.[0] || '';
    assert.match(recoveredFirstName, /value="Recovered first name"/);
    assert.doesNotMatch(recoveredFirstName, /\bmaxlength=/, 'invalid name text is shown intact instead of being truncated');
    assert.match(readyFailureHtml, /<details class="pre-enrollment-optional-details" data-pre-enrollment-optional-profile open>/,
      'Ready-required profile errors open the details disclosure');
    assert.match(readyFailureHtml, /<details class="pre-enrollment-optional-details" data-pre-enrollment-receipts>/,
      'required-field Ready errors leave the optional receipt checklist collapsed');
    const invalidOptionalProfile = await fetch(`${origin}/pre-enrollments`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83263',
        schoolYear: '2027-2028', status: 'draft', profilePhone: 'not a phone' })
    });
    const invalidOptionalProfileHtml = await invalidOptionalProfile.text();
    assert.equal(invalidOptionalProfile.status, 400);
    assert.match(invalidOptionalProfileHtml, /href="#pre-profile-phone" data-error-target="profilePhone">Phone/);
    assert.match(invalidOptionalProfileHtml, /data-pre-enrollment-optional-profile open/,
      'a format error in optional profile data expands the section containing the error');
    const recoveredProfilePhone = invalidOptionalProfileHtml.match(/<input id="pre-profile-phone"[^>]*>/)?.[0] || '';
    assert.match(recoveredProfilePhone, /value="not a phone"/, 'failed optional profile input remains available for correction');
    assert.doesNotMatch(recoveredProfilePhone, /\bmaxlength=/, 'invalid phone text remains intact instead of being truncated');
    assert.match(invalidOptionalProfileHtml, /<details class="pre-enrollment-optional-details" data-pre-enrollment-receipts>/,
      'a profile error does not expand the neighboring receipt checklist');
    const invalidOptionalReceipt = await fetch(`${origin}/pre-enrollments`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83264',
        schoolYear: '2027-2028', status: 'draft', receipt_report_card_original: '1', receipt_report_card_original_pieces: '0' })
    });
    const invalidOptionalReceiptHtml = await invalidOptionalReceipt.text();
    assert.equal(invalidOptionalReceipt.status, 400);
    assert.match(invalidOptionalReceiptHtml, /href="#receipt-report_card-original" data-error-target="receipt_report_card_original_pieces/);
    assert.match(invalidOptionalReceiptHtml, /data-pre-enrollment-receipts open/,
      'a receipt error expands the receipt disclosure so the linked control is reachable');
    assert.match(invalidOptionalReceiptHtml, /id="receipt-report_card-original" name="receipt_report_card_original_pieces" type="number" min="1" max="99"[^>]*value="0"/,
      'failed receipt quantity remains visible for correction');
    assert.match(invalidOptionalReceiptHtml, /<details class="pre-enrollment-optional-details" data-pre-enrollment-optional-profile>/,
      'a receipt error does not expand the neighboring optional profile details');
    const detail = await fetch(`${origin}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83261`);
    assert.equal(detail.status, 200);
    const detailHtml = await detail.text();
    assert.match(detailHtml, /Voucher type as written/);
    assert.match(detailHtml, /ESC as written on original school form/);
    assert.doesNotMatch(detailHtml, /voucher category|CATEGORY A/i,
      'record detail hides category while retaining it in persisted history');
    for (const [, label] of RECEIPT_REQUIREMENTS) assert.ok(detailHtml.includes(label), `detail renders receipt row ${label}`);
    for (const label of ['Student identity', 'Student contact', 'Student address', 'Parents and guardians',
      'Emergency contact', 'Program and previous school', 'Signature and office record', 'Entered by']) {
      assert.ok(detailHtml.includes(label), `detail presents the grouped ${label} information`);
    }
    for (const label of ['Email', 'Sex', 'Birthplace', 'Facebook name', 'Student address',
      'Block 2', 'ZIP code', 'Emergency contact', 'Mother’s name', 'Father’s phone', '012345678901, 2027-2028, Grade 11']) {
      assert.ok(detailHtml.includes(label), `detail shows saved profile or evaluation binding ${label}`);
    }
    assert.match(detailHtml, /Submitted as ready/);
    assert.match(detailHtml, /Status changed/);
    assert.match(detailHtml, /datetime="2026-10-03T10:30:00.000Z"/);
    assert.match(detailHtml, /Field revision details · 1 change/);
    assert.match(detailHtml, /confirmed from a longer handwritten paper note/);
    assert.doesNotMatch(detailHtml, /ready_for_registrar|submitted_ready/);
    assert.doesNotMatch(detailHtml, /Start enrollment/, 'front desk can correct a ready record but cannot start enrollment');
    assert.match(detailHtml, /Edit paper record/);
    assert.match(detailHtml, /aria-hidden="true">✓ /, 'signature review uses a decorative check while retaining the accessible Yes text');
    assert.match(detailHtml, /pre-enrollment-status--ready/);
    const incompleteReadyHtml = await (await fetch(`${origin}/pre-enrollments/c342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      headers: { 'x-test-role': 'registrar' }
    })).text();
    assert.match(incompleteReadyHtml, /Edit this paper record before starting enrollment/);
    assert.match(incompleteReadyHtml, /valid past birth date/);
    assert.match(incompleteReadyHtml, /href="\/pre-enrollments\/c342bc01-2a68-4f19-a7fd-4d5bb1d83261\/edit">Edit paper record/);
    assert.doesNotMatch(incompleteReadyHtml, /Start enrollment/);
    assert.doesNotMatch(detailHtml, /Synthetic demo intake record/);

    const syntheticDetail = await fetch(`${origin}/pre-enrollments/f342bc01-2a68-4f19-a7fd-4d5bb1d83261`);
    assert.equal(syntheticDetail.status, 200);
    const syntheticDetailHtml = await syntheticDetail.text();
    assert.match(syntheticDetailHtml, /Synthetic demo intake record/);
    assert.match(syntheticDetailHtml, /No paper form, actual signature, received receipt, or paper clearance was inspected or recorded/);

    const registrarDetail = await fetch(`${origin}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      headers: { 'x-test-role': 'registrar' }
    });
    assert.match(await registrarDetail.text(), /Start enrollment/);
    const registrarList = await fetch(`${origin}/pre-enrollments`, { headers: { 'x-test-role': 'registrar' } });
    assert.doesNotMatch(await registrarList.text(), /Record paper form/, 'only front desk can create paper records');
    const registrarEdit = await fetch(`${origin}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83261/edit`, { headers: { 'x-test-role': 'registrar' } });
    const registrarEditHtml = await registrarEdit.text();
    assert.equal(registrarEdit.status, 200);
    assert.match(registrarEditHtml, /Historical value \(preserve\): ESC as written on original school form/,
      'an existing record alone receives a selected option for its unchanged historical voucher text');
    assert.ok(registrarEditHtml.indexOf('name="status" value="ready_for_registrar">Save corrections as Ready')
      < registrarEditHtml.indexOf('name="status" value="draft">Save draft'),
    'the Ready action is the default keyboard submit on a Ready edit, while an explicit Save draft remains available');
    assert.match(registrarEditHtml, /name="receipt_long_brown_envelopes_received" value="1" data-envelope-receipt-checkbox checked/,
      'saved exact envelope receipt is shown checked before an edit');
    const savedOptionalProfile = registrarEditHtml.match(/<details class="pre-enrollment-optional-details" data-pre-enrollment-optional-profile>([\s\S]*?)<\/details>/)?.[1];
    assert.match(registrarEditHtml, /name="birthDate"[^>]*value="2008-04-21"/,
      'saved birth date remains visible outside the optional editor');
    assert.ok(savedOptionalProfile?.includes('name="sex"'),
      'other saved profile values remain in the collapsed editor');
    assert.doesNotMatch(registrarEditHtml, /name="voucherCategoryText"/);
    assert.doesNotMatch(registrarEditHtml, /name="emergencyContactSameAsStudent" value="1"[^>]*checked/,
      'reopened corrections start unchecked because the control is not stored');
    assert.ok(registrarEditHtml.includes('value="c342bc01-2a68-4f19-a7fd-4d5bb1d83261@4" selected'),
      'registrar correction shows the current saved accepted evaluation as an explicit selection');
    assert.ok(choicesCalls.some(([actorId]) => actorId === roleIds.registrar), 'the correction route asks the service for registrar-authorized identity choices');
    assert.doesNotMatch(registrarEditHtml, /Prior progress|Evidence reviewed|Decision reason/,
      'paper correction gets no private academic evaluation notes');
    assert.match(registrarEditHtml, /<label for="pre-sex">Sex/);
    const legacyProfileEdit = await fetch(`${origin}/pre-enrollments/9342bc01-2a68-4f19-a7fd-4d5bb1d83261/edit`, {
      headers: { 'x-test-role': 'registrar' }
    });
    const legacyProfileEditHtml = await legacyProfileEdit.text();
    assert.match(legacyProfileEditHtml, /<option value="Other" selected>Historical value \(preserve\): Other<\/option>/);
    assert.match(legacyProfileEditHtml, /<option value="Guardian 2" selected>Historical value \(preserve\): Guardian 2<\/option>/);
    const csrfCorrection = await fetch(`${origin}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      method: 'POST', headers: { 'x-test-role': 'registrar', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, version: '2', schoolYear: '2027-2028', applicantKind: 'readmission',
        readmissionEvaluationBinding: 'c342bc01-2a68-4f19-a7fd-4d5bb1d83261@4', emergencyContactSameAsStudent: '1',
        envelopeReceiptMode: 'replace',
        emergencyContactPerson: 'Mae Santos', emergencyContactRelationship: 'Mother', emergencyContactPhone: '09181234567',
        emergencyContactAddressMode: 'replace', emergencyContactAddressBlockLotStreetPurok: 'Separate emergency draft',
        emergencyContactAddressZip: 'bad' })
    });
    const correctionHtml = await csrfCorrection.text();
    assert.equal(csrfCorrection.status, 409);
    assert.ok(correctionHtml.includes('value="c342bc01-2a68-4f19-a7fd-4d5bb1d83261@4" selected'),
      'a failed correction rerender retains the explicit evaluation binding and version');
    assert.match(correctionHtml, /href="#pre-readmission-evaluation" data-error-target="readmissionEvaluationBinding">Accepted return evaluation/);
    assert.match(correctionHtml, /data-unsaved-initially-dirty="true"/,
      'a failed update rerender starts with recovered values still marked unsaved');
    assert.match(correctionHtml, /name="emergencyContactSameAsStudent" value="1"[^>]*checked/,
      'validation-error rerenders retain the transient checkbox');
    assert.match(correctionHtml, /value="Separate emergency draft"/);
    assert.match(correctionHtml, /value="bad"/);
    assert.match(correctionHtml, /name="envelopeReceiptMode" value="replace"/);
    assert.match(correctionHtml, /name="receipt_long_brown_envelopes_received" value="1" data-envelope-receipt-checkbox(?![^>]*checked)/,
      'an explicitly unchecked replacement remains unchecked after an unrelated validation error');
    assert.doesNotMatch(correctionHtml, /name="voucherCategoryText"/,
      'unrelated edits do not submit a removed hidden category field');
    assert.equal(updateInputs[0].emergencyContactSameAsStudent, '1',
      'the checked value reaches the service in the ordinary URL-encoded request');
    assert.equal(updateInputs[0].emergencyContactPerson, 'Mae Santos');
    assert.equal(updateInputs[0].emergencyContactRelationship, 'Mother');
    assert.equal(updateInputs[0].emergencyContactPhone, '09181234567');
    const staleCorrection = await fetch(`${origin}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      method: 'POST', headers: { 'x-test-role': 'registrar', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, version: '1', schoolYear: '2027-2028', lastName: 'stale-version' })
    });
    const staleCorrectionHtml = await staleCorrection.text();
    assert.equal(staleCorrection.status, 409);
    assert.match(staleCorrectionHtml, /Another staff member saved a newer version/);
    assert.match(staleCorrectionHtml, /href="\/pre-enrollments\/a342bc01-2a68-4f19-a7fd-4d5bb1d83261\/edit">Reload latest record/);
    assert.match(staleCorrectionHtml, /name="version" value="1"/,
      'stale recovery retains the version that was submitted instead of silently rebasing to the latest record');
    const staleLastName = staleCorrectionHtml.match(/<input id="pre-last"[^>]*>/)?.[0] || '';
    assert.match(staleLastName, /value="stale-version"/, 'stale recovery retains the unsaved correction for staff review');
    assert.doesNotMatch(staleLastName, /\bmaxlength=/);
    assert.match(staleCorrectionHtml, /data-unsaved-initially-dirty="true"/);
    assert.match(staleCorrectionHtml, /data-pre-enrollment-optional-profile open/,
      'a stale conflict without field links opens optional-profile details so recovered inputs are visible');
    assert.match(staleCorrectionHtml, /data-pre-enrollment-receipts open/,
      'a stale conflict without field links opens the receipt checklist so recovered inputs are visible');
    const startedDetail = await fetch(`${origin}/pre-enrollments/b342bc01-2a68-4f19-a7fd-4d5bb1d83261`);
    const startedHtml = await startedDetail.text();
    assert.match(startedHtml, /Student details can no longer be changed here after enrollment is prepared/);
    assert.match(startedHtml, /<h2 id="enrollment-state-heading">Enrollment status<\/h2>/);
    assert.match(startedHtml, /Awaiting registrar confirmation/);
    assert.match(startedHtml, /The registrar still needs to review and confirm this enrollment/);
    assert.doesNotMatch(startedHtml, /Correct paper record|Start enrollment/);
    assert.doesNotMatch(startedHtml, /\/registrar\/intake\/71\/review|\/registrar\/intake\/71\/manage/,
      'front desk does not receive a registrar workflow link');
    const unknownDetail = await fetch(`${origin}/pre-enrollments/e342bc01-2a68-4f19-a7fd-4d5bb1d83261`);
    const unknownHtml = await unknownDetail.text();
    assert.match(unknownHtml, /Enrollment status unavailable/);
    assert.match(unknownHtml, /No confirmation is inferred; ask the registrar to check this record/);
    assert.doesNotMatch(unknownHtml, /\/registrar\/intake\//);
    const registrarStartedDetail = await fetch(`${origin}/pre-enrollments/b342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      headers: { 'x-test-role': 'registrar' }
    });
    const registrarStartedHtml = await registrarStartedDetail.text();
    assert.equal(registrarStartedDetail.status, 200);
    assert.match(registrarStartedHtml, /Awaiting registrar confirmation/);
    assert.match(registrarStartedHtml, /The registrar still needs to review and confirm this enrollment/);
    assert.match(registrarStartedHtml, /href="\/registrar\/intake\/71\/review">Review for confirmation/);
    assert.doesNotMatch(registrarStartedHtml, /Enrollment confirmed/);
    const registrarConfirmedDetail = await fetch(`${origin}/pre-enrollments/d342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      headers: { 'x-test-role': 'registrar' }
    });
    const registrarConfirmedHtml = await registrarConfirmedDetail.text();
    assert.equal(registrarConfirmedDetail.status, 200);
    assert.match(registrarConfirmedHtml, /class="status-chip pre-enrollment-status pre-enrollment-status--confirmed">Enrollment confirmed/);
    assert.match(registrarConfirmedHtml, /Enrollment is confirmed for this school year\. Each term is activated separately/);
    assert.match(registrarConfirmedHtml, /href="\/registrar\/intake\/72\/manage">Open enrollment/);
    assert.doesNotMatch(registrarConfirmedHtml, /href="\/registrar\/intake\/72\/review/);
    const frontDeskConfirmed = await fetch(`${origin}/pre-enrollments/d342bc01-2a68-4f19-a7fd-4d5bb1d83261`);
    const frontDeskConfirmedHtml = await frontDeskConfirmed.text();
    assert.match(frontDeskConfirmedHtml, /class="status-chip pre-enrollment-status pre-enrollment-status--confirmed">Enrollment confirmed/);
    assert.match(frontDeskConfirmedHtml, /Enrollment is confirmed for this school year\. Each term is activated separately/);
    assert.doesNotMatch(frontDeskConfirmedHtml, /\/registrar\/intake\//);
    const startedEditHtml = await (await fetch(`${origin}/pre-enrollments/b342bc01-2a68-4f19-a7fd-4d5bb1d83261/edit`)).text();
    assert.match(startedEditHtml, /Annual enrollment has started\. This paper record is read-only\./);
    assert.doesNotMatch(startedEditHtml, /emergencyContactSameAsStudent/);

    const adminHeaders = { 'x-test-role': 'database_admin' };
    const adminList = await fetch(`${origin}/pre-enrollments`, { headers: adminHeaders });
    assert.equal(adminList.status, 200);
    assert.doesNotMatch(await adminList.text(), /Record paper form/);
    const adminDetail = await fetch(`${origin}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83261`, { headers: adminHeaders });
    assert.equal(adminDetail.status, 200);
    assert.doesNotMatch(await adminDetail.text(), /Correct paper record|Start enrollment/);
    const adminConfirmed = await fetch(`${origin}/pre-enrollments/d342bc01-2a68-4f19-a7fd-4d5bb1d83261`, { headers: adminHeaders });
    const adminConfirmedHtml = await adminConfirmed.text();
    assert.match(adminConfirmedHtml, /class="status-chip pre-enrollment-status pre-enrollment-status--confirmed">Enrollment confirmed/);
    assert.doesNotMatch(adminConfirmedHtml, /\/registrar\/intake\//);
    const adminPending = await fetch(`${origin}/pre-enrollments/b342bc01-2a68-4f19-a7fd-4d5bb1d83261`, { headers: adminHeaders });
    assert.match(await adminPending.text(), /Awaiting registrar confirmation/);
    assert.equal((await fetch(`${origin}/pre-enrollments/new`, { headers: adminHeaders })).status, 403);
    const adminCreate = await fetch(`${origin}/pre-enrollments`, {
      method: 'POST', headers: { ...adminHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, idempotencyKey: 'a342bc01-2a68-4f19-a7fd-4d5bb1d83261' })
    });
    assert.equal(adminCreate.status, 403);
    const adminUpdate = await fetch(`${origin}/pre-enrollments/a342bc01-2a68-4f19-a7fd-4d5bb1d83261`, {
      method: 'POST', headers: { ...adminHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrfToken, version: '1', schoolYear: '2027-2028' })
    });
    assert.equal(adminUpdate.status, 403);

    for (const role of ['teacher', 'finance', 'student']) {
      assert.equal((await fetch(`${origin}/pre-enrollments`, { headers: { 'x-test-role': role } })).status, 403);
      assert.equal((await fetch(`${origin}/registrar/intake`, { method: 'POST', headers: {
        'x-test-role': role, 'content-type': 'application/x-www-form-urlencoded'
      }, body: new URLSearchParams({ _csrf: csrfToken }) })).status, 403);
    }
    assert.deepEqual(calls.filter(([method]) => ['create', 'update'].includes(method)), [
      ['create', roleIds.front_desk], ['create', roleIds.front_desk], ['create', roleIds.front_desk], ['create', roleIds.front_desk],
      ['create', roleIds.front_desk], ['create', roleIds.front_desk], ['create', roleIds.front_desk],
      ['update', roleIds.registrar], ['update', roleIds.registrar]
    ], 'authorized front-desk attempts reach the validation service, while admin and unrelated roles stop before writes; only registrar can submit corrections');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
