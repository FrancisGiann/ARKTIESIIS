'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DemoSeedError, parseOptions } = require('../scripts/seed-demo-mariadb');

test('local MariaDB seed accepts the optional core-schedule mode only with one explicit mode', () => {
  assert.deepEqual(parseOptions(['--dry-run', '--with-core-schedules']), {
    mode: 'dry-run', withCoreSchedules: true
  });
  assert.deepEqual(parseOptions(['--apply']), { mode: 'apply' });
  assert.throws(() => parseOptions(['--apply', '--with-core-schedules', '--with-core-schedules']), DemoSeedError);
  assert.throws(() => parseOptions(['--dry-run', '--apply', '--with-core-schedules']), DemoSeedError);
  assert.throws(() => parseOptions(['--apply', '--with-core-schedules'], 'production'), DemoSeedError);
});
