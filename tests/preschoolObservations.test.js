const assert = require('node:assert/strict');
const { test } = require('node:test');
const Class = require('../models/Class');
const Term = require('../models/term');
const Student = require('../models/Student');
const SbaRecord = require('../models/SbaRecord');
const mongoose = require('mongoose');
const { saveObservations } = require('../services/preschoolObservations');

test('only the assigned teacher can save valid observations for an enrolled student', async t => {
  const school = '100000000000000000000001';
  const classId = '200000000000000000000001';
  const termId = '300000000000000000000001';
  const studentId = '400000000000000000000001';
  const observations = Array.from({ length: 9 }, () => ({ rating: 'excellent', remark: 'Good effort' }));
  const req = { user: { role: 'teacher', school, _id: 'other' }, body: { classId, termId, studentId, observations } };
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { return body; } };
  t.mock.method(Class, 'findOne', query => {
    assert.deepEqual(query, { _id: classId, school });
    return { select: () => ({ lean: async () => ({ name: 'KG 1', classTeacher: 'assigned' }) }) };
  });
  const query = rows => {
    const chain = {};
    for (const method of ['select', 'populate', 'sort']) chain[method] = () => chain;
    chain.lean = async () => rows;
    return chain;
  };
  t.mock.method(Term, 'findOne', () => query({}));
  t.mock.method(SbaRecord, 'find', () => query([]));
  t.mock.method(Student, 'find', () => query([{ _id: studentId }]));
  const update = t.mock.method(mongoose.model('PreschoolObservation'), 'updateOne', async (filter, update, options) => {
    assert.equal(filter._id, [school, classId, termId, studentId].join(':'));
    assert.deepEqual(update.$set.observations, observations);
    assert.equal(options.upsert, true);
  });

  await saveObservations(req, res);
  assert.equal(res.code, 403);
  req.user._id = 'assigned';
  observations[0].rating = 'unknown';
  await saveObservations(req, res);
  assert.equal(res.code, 400);
  assert.equal(update.mock.callCount(), 0);

  observations[0].rating = 'veryGood';
  assert.deepEqual(await saveObservations(req, res), { success: true });
  assert.equal(update.mock.callCount(), 1);
});
