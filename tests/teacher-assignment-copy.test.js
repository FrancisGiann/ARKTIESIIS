'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const bcrypt = require('bcrypt');
const { createApp } = require('../src/app');
const { TeacherGradeSubmissionError } = require('../src/services/teacherGradeSubmissionService');

const environment = {
  nodeEnv: 'development', devPasswordOnlyLogin: true,
  sessionSecret: 'term-copy-route-test-session-secret'
};

function authPool(role) {
  const user = {
    id: 7, email: `${role}@example.edu`, password_hash: bcrypt.hashSync('Correct-Horse-Battery-12', 4),
    role, is_active: true, updated_at_fingerprint: ''
  };
  return async () => ({ request() {
    return {
      values: {},
      input(name, _type, value) { this.values[name] = value; return this; },
      async query(statement) {
        if (statement.includes('WHERE email = @email')) return { recordset: [user] };
        if (statement.includes('UPDATE users SET auth_session_version')) {
          user.auth_session_version = this.values.authSessionVersion;
          return { affectedRows: 1, rowsAffected: [1] };
        }
        if (statement.includes('WHERE id = @userId')) return { recordset: [{ ...user }] };
        throw new Error(`Unexpected auth query: ${statement}`);
      }
    };
  } });
}

function cookieFrom(response) {
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';', 1)[0];
}

function csrfFrom(html) {
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match);
  return match[1];
}

async function postForm(url, path, cookie, values) {
  return fetch(`${url}${path}`, {
    method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values)
  });
}

async function signIn(url, role) {
  const login = await fetch(`${url}/login`);
  const cookie = cookieFrom(login);
  const html = await login.text();
  const response = await postForm(url, '/login', cookie, {
    _csrf: csrfFrom(html), email: `${role}@example.edu`, password: 'Correct-Horse-Battery-12'
  });
  assert.equal(response.status, 303, await response.text());
  return cookieFrom(response);
}

async function withServer(app, run) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test('registrar sees a grouped copy preview and confirms an actor-scoped copy', async () => {
  let copiedInput;
  const teacherGradeSubmissionService = {
    async listAssignmentCopyOptions(actorId, filters) {
      assert.equal(Number(actorId), 7);
      assert.deepEqual(filters, { sourceTermId: '1', destinationTermId: '2' });
      return {
        terms: [
          { id: 1, school_year: '2025-2026', term: 'First' },
          { id: 2, school_year: '2026-2027', term: 'First', is_current: true }
        ],
        sourceTermId: 1, destinationTermId: 2,
        preview: {
          sourceTerm: { id: 1, school_year: '2025-2026', term: 'First' },
          destinationTerm: { id: 2, school_year: '2026-2027', term: 'First' },
          snapshotToken: 'a'.repeat(64), assignmentCount: 1,
          destinationSections: [{ id: 4, name: 'Section A', grade_level: 'Grade 11' }],
          teachers: [{ id: 8, first_name: 'Jamie', last_name: 'Lee', email: 'jamie@example.edu' }],
          sections: [{
            sourceSectionId: 3,
            sourceSection: { id: 3, name: 'Section A', grade_level: 'Grade 11', track: 'Academic Track', cluster: 'ASSH (Arts, Social Science, and Humanities)' },
            suggestedDestinationSectionId: 4,
            assignments: [{
              id: 20, teacherId: 9, teacherName: 'Former, Pat', teacherAvailable: false,
              subjectId: 5, subjectCode: 'ENG1', subjectName: 'English', destinationStatus: 'active'
            }]
          }]
        }
      };
    },
    async copyAssignmentsToTerm(actorId, input) {
      assert.equal(Number(actorId), 7);
      copiedInput = input;
      return {
        sourceTermId: 1, destinationTermId: 2, copiedAssignments: 2,
        preservedActiveAssignments: 1, preservedApprovedContexts: 1, skippedAssignments: 1, createdSections: 1
      };
    }
  };
  await withServer(createApp({
    databasePool: authPool('registrar'), environment, teacherGradeSubmissionService,
    studentRecordsService: { async listWorkspace() { return {}; } }
  }), async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'registrar');
    const page = await fetch(`${baseUrl}/registrar/records/teacher-assignments/copy?sourceTermId=1&destinationTermId=2`, { headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Copy teacher assignments/);
    assert.match(html, /Existing active assignment will be kept/);
    assert.match(html, /name="targetSection_3"/);
    assert.match(html, /name="teacher_20"/);
    assert.match(html, /value="skip" selected>Skip this assignment/);
    assert.match(html, /Only teacher assignments are included/);
    const copyForm = {
      _csrf: csrfFrom(html), sourceTermId: '1', destinationTermId: '2', previewToken: 'a'.repeat(64),
      targetSection_3: 'existing:4', teacher_20: 'skip'
    };
    for (let index = 1; index <= 300; index += 1) {
      copyForm[`targetSection_${index}`] = 'skip';
      copyForm[`createName_${index}`] = `Section ${index}`;
      copyForm[`createGrade_${index}`] = 'Grade 11';
      copyForm[`createProgram_${index}`] = 'Academic Track::ASSH';
      copyForm[`createAdviser_${index}`] = 'Example Adviser';
      copyForm[`createModality_${index}`] = 'face-to-face';
      copyForm[`createModularSubtype_${index}`] = '';
      copyForm[`teacher_${index}`] = 'skip';
    }
    copyForm.targetSection_3 = 'existing:4';
    copyForm.teacher_20 = 'skip';
    const parameterCount = Object.keys(copyForm).length;
    assert.equal(parameterCount, 2404, '300 sections × 7 controls, 300 assignments, and 4 hidden controls');
    const response = await postForm(baseUrl, '/registrar/records/teacher-assignments/copy', cookie, copyForm);
    assert.equal(response.status, 303);
    assert.match(response.headers.get('location'), /notice=copyCompleted/);
    assert.equal(copiedInput.targetSection_3, 'existing:4');
    assert.equal(copiedInput.teacher_20, 'skip');
    assert.equal(copiedInput.createModularSubtype_300, '');
    assert.equal(copiedInput.teacher_300, 'skip');
    assert.equal(Object.keys(copiedInput).length, parameterCount);
  });
});

test('database administrators cannot access the registrar-only whole-term copy page', async () => {
  let called = false;
  const teacherGradeSubmissionService = {
    async listAssignmentCopyOptions() { called = true; throw new TeacherGradeSubmissionError('Should not be called.'); }
  };
  await withServer(createApp({
    databasePool: authPool('database_admin'), environment, teacherGradeSubmissionService,
    studentRecordsService: { async listWorkspace() { return {}; } }
  }), async (baseUrl) => {
    const cookie = await signIn(baseUrl, 'database_admin');
    const page = await fetch(`${baseUrl}/registrar/records/teacher-assignments/copy`, { headers: { cookie } });
    assert.equal(page.status, 403);
    assert.equal(called, false);
  });
});
