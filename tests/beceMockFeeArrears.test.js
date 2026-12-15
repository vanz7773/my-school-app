const { test } = require('node:test');
const assert = require('node:assert/strict');
const { attachFeeArrears } = require('../services/beceMocks/feeArrears');
const Student = require('../models/Student');
const School = require('../models/School');
const { TermBill } = require('../models/allModels');

test('mock fee arrears sum paid-down historical and current bills for the authorized roster', async t => {
  t.mock.method(School, 'findById', id => {
    assert.equal(id, 'school-a');
    return { select: () => ({ lean: async () => ({ name: 'Mega Serene International School', schoolType: 'Private' }) }) };
  });
  t.mock.method(Student, 'find', filter => {
    assert.deepEqual(filter, { school: 'school-a', _id: { $in: ['student-a', 'student-b', 'student-c', 'student-d', 'student-e'] } });
    return { select: () => ({ lean: async () => [
      { _id: 'student-a' },
      { _id: 'student-b' },
      { _id: 'student-c', isExemptFromTermFees: true },
      { _id: 'student-d' },
      { _id: 'student-e' },
    ] }) };
  });
  const bill = (term, academicYear, totalAmount, paid = 0, student = 'student-a') => ({
    student, term, academicYear, totalAmount, payments: [{ amount: paid }],
  });
  t.mock.method(TermBill, 'find', filter => {
    assert.deepEqual(filter, { school: 'school-a', student: { $in: ['student-a', 'student-b', 'student-d', 'student-e'] } });
    return { select: () => ({ sort: () => ({ lean: async () => [
      bill('Term 3', '2026-2027', 999),
      bill('Term 2', '2026-2027', 200, 75.50),
      bill('Term 2', '2026-2027', 300),
      bill('Term 1', '2026-2027', 100, 100),
      bill('Term 2', '2025-2026', 40, 10),
      { ...bill('Term 1', '2025-2026', 99), billingMode: 'daily-variable' },
      bill('Term 2', '2026-2027', 450, 450, 'student-d'),
      { ...bill('Term 2', '2026-2027', 120, 120, 'student-e'), billingMode: 'daily-variable' },
    ] }) }) };
  });
  const students = [
    { studentId: 'student-a' },
    { studentId: 'student-b' },
    { studentId: 'student-c' },
    { studentId: 'student-d' },
    { studentId: 'student-e' },
  ];
  await attachFeeArrears({ school: 'school-a', role: 'teacher' }, { termName: 'Term 2', academicYear: '2026-2027' }, students);
  assert.deepEqual(students[0].schoolFeesArrears, [
    { term: 'Term 2', academicYear: '2025-2026', amountPesewas: 3000 },
    { term: 'Term 2', academicYear: '2026-2027', amountPesewas: 12450 },
  ]);
  assert.equal(students[2].schoolFeesExempt, true);
  assert.deepEqual(students[2].schoolFeesArrears, []);
  assert.deepEqual(students.map(student => student.schoolFeesArrearsPesewas), [15450, 0, 0, 0, 0]);
  assert.equal(students[0].nextTermFeePesewas, undefined);
  assert.equal(students[3].nextTermFeePesewas, undefined);
  await attachFeeArrears(
    { school: 'school-a', role: 'teacher' },
    { termName: 'Term 2', academicYear: '2026-2027' },
    students,
    { includeNextTerm: true }
  );
  assert.equal(students[0].nextTermFeePesewas, 99900);
  assert.equal(students[1].nextTermFeePesewas, undefined);
  assert.equal(students[2].nextTermFeePesewas, undefined);
  assert.equal(students[3].nextTermFeePesewas, 45000);
  assert.equal(students[4].nextTermFeePesewas, undefined);
  assert.equal(students[0].schoolFeesArrearsPesewas, 15450);
});
