import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addUpByProject } from '../src/modules/timesheets/timesheets.service';

const entry = (
  projectId: number | null,
  hoursDecimal: string | null,
  taskDescription: string | null,
) => ({ projectId, hoursDecimal, taskDescription });

test('two entries for one project are added up, so a save that replaces them loses nothing', () => {
  const day = addUpByProject([
    entry(1, '3.00', 'Built the form'),
    entry(2, '1.50', 'Team call'),
    entry(1, '2.00', 'Tested the form'),
    entry(null, '0.50', null),
  ]);

  assert.deepEqual(day.get(1), {
    hours: 5,
    description: 'Built the form, Tested the form',
  });
  assert.deepEqual(day.get(2), { hours: 1.5, description: 'Team call' });
  assert.deepEqual(day.get(null), { hours: 0.5, description: '' });
  assert.equal(day.get(3), undefined);
});
