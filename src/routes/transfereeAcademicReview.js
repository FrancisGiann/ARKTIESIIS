'use strict';

const express = require('express');
const crypto = require('node:crypto');
const { ensureCsrfToken, hasValidCsrfToken } = require('../middleware/auth');
const { TransfereeAcademicReviewError } = require('../services/transfereeAcademicReviewService');
const { RetakeReferralError } = require('../services/retakeReferralService');

function privateResponse(res) {
  return res.set('Cache-Control', 'private, no-store');
}

function valuesFromBody(body = {}) {
  const fields = ['sourceItemKey', 'subjectName', 'finalGrade', 'result', 'nextAction', 'targetTermNumber', 'noActionReason'];
  const arrays = Object.fromEntries(fields.map((field) => [field, Array.isArray(body[field]) ? body[field] : body[field] == null ? [] : [body[field]]]));
  const count = Math.max(1, ...Object.values(arrays).map((values) => values.length));
  const items = Array.from({ length: count }, (_, index) => Object.fromEntries(fields.map((field) => [field, arrays[field][index] ?? ''])));
  return {
    sourceSchool: typeof body.sourceSchool === 'string' ? body.sourceSchool : '',
    sourceSchoolYear: typeof body.sourceSchoolYear === 'string' ? body.sourceSchoolYear : '',
    sourceGradeLevel: typeof body.sourceGradeLevel === 'string' ? body.sourceGradeLevel : '',
    sourceTerm: typeof body.sourceTerm === 'string' ? body.sourceTerm : '',
    sourceRecordReference: typeof body.sourceRecordReference === 'string' ? body.sourceRecordReference : '',
    officialRecordComplete: body.officialRecordComplete === '1' || body.officialRecordComplete === 'on',
    items
  };
}

function cleanValues(values) {
  const clean = (value, max) => typeof value === 'string'
    ? value.slice(0, max).replace(/[\u0000-\u001f\u007f]/g, '') : '';
  return {
    ...values,
    sourceSchool: clean(values.sourceSchool, 200), sourceSchoolYear: clean(values.sourceSchoolYear, 20),
    sourceGradeLevel: clean(values.sourceGradeLevel, 80), sourceTerm: clean(values.sourceTerm, 80),
    sourceRecordReference: clean(values.sourceRecordReference, 160),
    items: (values.items || []).slice(0, 60).map((item) => ({
      sourceItemKey: typeof item.sourceItemKey === 'string' && /^[0-9a-f-]{36}$/i.test(item.sourceItemKey) ? item.sourceItemKey : crypto.randomUUID(),
      subjectName: clean(item.subjectName, 120), finalGrade: clean(item.finalGrade, 40), result: clean(item.result, 40),
      nextAction: clean(item.nextAction, 24), targetTermNumber: clean(item.targetTermNumber, 2),
      noActionReason: clean(item.noActionReason, 300)
    }))
  };
}

function createTransfereeAcademicReviewRouter({ transfereeAcademicReviewService } = {}) {
  if (!transfereeAcademicReviewService) throw new TypeError('A transferee academic review service is required.');
  const router = express.Router();

  async function render(req, res, annualId, { status = 200, error = null, submittedValues = null,
    submittedExpectedVersion = null, addRow = false } = {}) {
    try {
      const data = await transfereeAcademicReviewService.load(req.authUser.id, annualId);
      if (submittedValues && submittedExpectedVersion !== null
        && Number(submittedExpectedVersion) !== Number(data.latest?.version || 0)) {
        status = 409;
        error = 'This review changed. The latest saved version is shown; reload it before adding a subject.';
        submittedValues = null;
      }
      const values = cleanValues(submittedValues || data.latest || {
        sourceSchool: data.annual.prior_school || '', sourceSchoolYear: '', sourceGradeLevel: data.annual.prior_grade_level || '',
        sourceTerm: '', sourceRecordReference: '', officialRecordComplete: false, items: []
      });
      if (addRow || !values.items.length) values.items.push({ sourceItemKey: crypto.randomUUID(), subjectName: '', finalGrade: '',
        result: '', nextAction: '', targetTermNumber: '', noActionReason: '' });
      return privateResponse(res).status(status).render('records/transferee-academic-review', {
        title: `Previous-school review · ${data.annual.student_name}`, currentUser: req.authUser,
        csrfToken: ensureCsrfToken(req), annualId: String(annualId), data, values, error,
        expectedVersion: Number(data.latest?.version || 0),
        termOptions: [1, 2, 3].filter((term) => term >= Number(data.annual.entry_term_number || 1)),
        notice: req.query.notice === 'saved' ? 'Draft saved.'
          : req.query.notice === 'approved' ? 'Academic review approved.'
            : req.query.notice === 'classification_corrected' ? 'Paper classification was corrected. Continue with the previous-school academic review.' : null
      });
    } catch (loadError) {
      if (loadError instanceof TransfereeAcademicReviewError) {
        return privateResponse(res).status(loadError.status).render('error', { title: 'Previous-school review', message: loadError.message });
      }
      return privateResponse(res).status(503).render('error', {
        title: 'Previous-school review unavailable', message: 'The previous-school academic review could not be loaded.'
      });
    }
  }

  router.get('/:annualId/transferee-review', (req, res) => render(req, res, req.params.annualId));

  async function submit(req, res, action) {
    if (!hasValidCsrfToken(req)) return res.status(403).render('error', {
      title: 'Forbidden', message: 'The form session expired. Reload the page and try again.'
    });
    const values = valuesFromBody(req.body || {});
    if (req.body?.action === 'add_subject' && action === 'draft') {
      return render(req, res, req.params.annualId, { submittedExpectedVersion: req.body?.expectedVersion,
        submittedValues: { ...values, items: [...values.items, {
        sourceItemKey: crypto.randomUUID(), subjectName: '', finalGrade: '', result: '', nextAction: '', targetTermNumber: '', noActionReason: ''
      }] } });
    }
    try {
      const result = action === 'approve'
        ? await transfereeAcademicReviewService.approve(req.authUser.id, req.params.annualId, req.body?.expectedVersion, values)
        : await transfereeAcademicReviewService.saveDraft(req.authUser.id, req.params.annualId, req.body?.expectedVersion, values);
      return privateResponse(res).redirect(303, `/registrar/intake/${encodeURIComponent(req.params.annualId)}/transferee-review?notice=${action === 'approve' ? 'approved' : 'saved'}&version=${result.version}`);
    } catch (error) {
      if (error instanceof TransfereeAcademicReviewError) return render(req, res, req.params.annualId, {
        status: error.status, error: error.message,
        submittedValues: error.status === 409 ? null : cleanValues(values)
      });
      if (error instanceof RetakeReferralError && error.status < 500) return render(req, res, req.params.annualId, {
        status: error.status, error: error.message, submittedValues: cleanValues(values),
        submittedExpectedVersion: req.body?.expectedVersion
      });
      return privateResponse(res).status(503).render('error', {
        title: 'Previous-school review unavailable', message: 'The academic review could not be saved.'
      });
    }
  }

  router.post('/:annualId/transferee-review/draft', (req, res) => submit(req, res, 'draft'));
  router.post('/:annualId/transferee-review/approve', (req, res) => submit(req, res, 'approve'));
  return router;
}

module.exports = { createTransfereeAcademicReviewRouter, valuesFromBody };
