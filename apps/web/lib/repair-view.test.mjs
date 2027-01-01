import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REPAIR_STATUSES } from '../../../packages/shared/src/repairs.ts';
import { repairSteps } from './repair-view.ts';

const SIDE = ['REJECTED', 'UNREPAIRABLE', 'CANCELLED'];

test('every main-path status is the single current step', () => {
  for (const s of REPAIR_STATUSES.filter((x) => !SIDE.includes(x)))
    assert.deepEqual(repairSteps(s).filter((x) => x.current).map((x) => x.status), [s]);
});

test('side statuses never show progress', () => {
  for (const s of SIDE) assert.ok(repairSteps(s).every((x) => !x.done && !x.current));
});

test('later stages are not marked done before approval (SRS 8.3)', () => {
  const done = repairSteps('AWAITING_APPROVAL').filter((x) => x.done).map((x) => x.status);
  assert.deepEqual(done, ['RECEIVED', 'DIAGNOSING']);
});
