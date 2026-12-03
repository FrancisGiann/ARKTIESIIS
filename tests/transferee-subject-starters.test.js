'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { subjectSets, gradeNumberFrom, missingSubjects } = require('../public/js/transferee-subject-starters');

test('starter subjects are selected only from a clearly entered previous Grade 10, 11, or 12', () => {
  assert.equal(gradeNumberFrom('Grade 10'), '10');
  assert.equal(gradeNumberFrom('g11'), '11');
  assert.equal(gradeNumberFrom('12th'), '12');
  assert.equal(gradeNumberFrom('2024-2025'), null);
  assert.equal(gradeNumberFrom('Grade 9'), null);
  assert.equal(gradeNumberFrom(''), null);
});

test('demo Grade 10 starter aliases avoid duplicate PE and TLE rows', () => {
  const additions = missingSubjects('10', [' english ', 'PE', 'Health Education', 'TLE']);
  assert.ok(!additions.includes('English'));
  assert.ok(!additions.includes('Physical Education (PE)'));
  assert.ok(!additions.includes('Health'));
  assert.ok(!additions.includes('Technology and Livelihood Education (TLE)'));
});

test('repeated and cross-grade loads add only new common-title demo examples', () => {
  const grade11 = missingSubjects('11', []);
  assert.equal(missingSubjects('11', grade11).length, 0);
  const grade12Additions = missingSubjects('12', grade11);
  assert.ok(grade12Additions.length > 0);
  assert.ok(!grade12Additions.includes('Oral Communication'));
  assert.ok(!grade12Additions.includes('Statistics and Probability'));
  assert.ok(!grade12Additions.some((title) => /\b(STEM|ABM|HUMSS|TVL|track|strand)\b/i.test(title)));
  assert.ok(Object.keys(subjectSets).every((grade) => ['10', '11', '12'].includes(grade)));
});
