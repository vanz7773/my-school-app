const { test } = require('node:test');
const assert = require('node:assert/strict');
const { academicYearPattern } = require('../services/examFees/roster');
test('equivalent academic year formats match without admitting another year', () => {
 const pattern = academicYearPattern('2026-2027');
 for (const year of ['2026-2027', '2026 to 2027', '2026/2027', ' 2026 / 2027 ', '2026 - 2027', '2026 TO 2027']) assert.ok(pattern.test(year), year);
 for (const year of ['2025-2026', '2027-2028', '2026-20270', '', '2026-2027 extra']) assert.equal(pattern.test(year), false, year);
 assert.throws(() => academicYearPattern('2026.*'), error => error.status === 400);
});

test('current term sync uses enrolment membership for the selected class and only inserts missing charges', async t => {
  const Student = require('../models/Student');
  const Charge = require('../models/ExamFeeCharge');
  const Term = require('../models/term');
  const { ensureCharges } = require('../services/examFees/roster');
  const campaign = { _id: 'exam', term: 'term', academicYear: '2026-2027', classFees: [
    { class: 'basic4', className: 'Basic 4', amountPesewas: 2500 },
    { class: 'basic5', className: 'Basic 5', amountPesewas: 3000 },
  ] };
  let current = true;
  t.mock.method(Term, 'exists', () => ({ session: async () => current }));
  t.mock.method(Student, 'find', filter => {
    assert.equal(filter.class, 'basic4');
    assert.equal(filter.school, 'school');
    assert.deepEqual(filter.status, { $nin: ['graduated', 'withdrawn'] });
    if (current) assert.equal(filter.academicYear, undefined);
    else assert.ok(filter.academicYear.test('2026-2027'));
    return { populate: () => ({ session: () => ({
      cursor: () => current ? [{ _id: 'student', academicYear: '2025-2026' }] : [],
    }) }) };
  });
  t.mock.method(Charge, 'bulkWrite', async operations => {
    assert.deepEqual(operations[0].updateOne.filter, { school: 'school', campaign: 'exam', student: 'student' });
    assert.deepEqual(Object.keys(operations[0].updateOne.update), ['$setOnInsert']);
    return { upsertedCount: 1 };
  });
  const sync = () => ensureCharges({ school: 'school', role: 'admin' }, campaign, null, undefined, { syncEnrollment: true, classId: 'basic4' });
  assert.equal((await sync()).chargesGenerated, 1);
  current = false;
  assert.equal((await sync()).chargesGenerated, 0);
});
