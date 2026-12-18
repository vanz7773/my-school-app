const { test } = require('node:test');
const assert = require('node:assert/strict');
const Assignment = require('../models/ExamFeeCollectorAssignment');
const Campaign = require('../models/ExamFeeCampaign');
const Class = require('../models/Class');
const { collectorAssignments } = require('../services/examFees/core');

test('class teacher access follows current primary/co-class roles and campaign-specific overrides', async t => {
  const user = { role: 'teacher', school: 'school', _id: 'user' };
  const teacher = { _id: 'teacher' };
  const explicit = [
    { campaign: 'exam', class: 'first', status: 'revoked' },
    { campaign: 'exam', class: 'manual', status: 'active' }
  ];
  const roles = ['first', 'second'];
  t.mock.method(Assignment, 'find', filter => {
    assert.equal(filter.school, user.school);
    assert.equal(filter.teacher, teacher._id);
    return { session: () => ({ lean: async () => explicit.filter(row => !filter.class || row.class === filter.class) }) };
  });
  t.mock.method(Class, 'distinct', (field, filter) => {
    assert.equal(field, '_id');
    assert.equal(filter.school, user.school);
    assert.deepEqual(filter.$or, [{ classTeacher: user._id }, { coClassTeacher: user._id }]);
    return { session: async () => roles.filter(id => !filter._id || id === filter._id) };
  });
  t.mock.method(Campaign, 'find', filter => {
    assert.equal(filter.status, 'active');
    assert.equal(filter.school, user.school);
    return { select: () => ({ session: () => ({ lean: async () => [
      { _id: 'exam', classFees: ['first', 'second', 'other'].map(id => ({ class: id })) }
    ] }) }) };
  });
  const list = () => collectorAssignments(user, teacher, 'exam');
  assert.deepEqual((await list()).map(row => row.class), ['manual', 'second']);
  assert.deepEqual(await collectorAssignments(user, teacher, 'exam', 'first'), []);
  assert.deepEqual(await collectorAssignments(user, teacher, 'exam', 'other'), []);
  roles.pop();
  assert.deepEqual((await list()).map(row => row.class), ['manual']);
});
