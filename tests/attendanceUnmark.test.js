const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const mongoose = require('mongoose');
const FeedingFeeRecord = require('../models/FeedingFeeRecord');

const source = fs.readFileSync(require.resolve('../controllers/studentAttendanceController'), 'utf8');
const worker = source.slice(source.indexOf('const processAttendanceJob ='), source.indexOf('// -------------------- Mark Attendance - FAST'));
const id = () => new mongoose.Types.ObjectId();
const blank = { M: 'notmarked', T: 'notmarked', W: 'notmarked', TH: 'notmarked', F: 'notmarked' };

for (const [attendance, feeding] of [['present', 'present'], ['present', 'unpaid'], ['absent', 'absent']]) {
  test(`unmarking ${attendance} with feeding ${feeding} clears only that day`, async () => {
    const student = id(), teacher = id();
    const record = new FeedingFeeRecord({
      school: id(), classId: id(), termId: id(), week: 1,
      breakdown: [{ student, classFeeAmount: 5, days: { ...blank, M: feeding, T: 'present', W: 'unpaid' },
        paidAt: { M: new Date(), T: new Date() } }]
    });
    let attendanceWrite;
    const session = { startTransaction() {}, commitTransaction() {}, abortTransaction() {}, endSession() {} };
    // Run the production fee-calculation hook, with database I/O replaced by local fixtures.
    record.save = () => new Promise((resolve, reject) => FeedingFeeRecord.schema.s.hooks.execPre('save', record, err => err ? reject(err) : resolve()));
    const processJob = vm.runInNewContext(worker + '\nprocessAttendanceJob', {
      fetchCriticalData: async () => ({ classDoc: { classTeacher: teacher, category: 'basic' }, term: {}, feeConfig: {},
        classStudents: [{ _id: student }] }),
      normalizeWeek: Number, getWeekStartDate: () => new Date(), DEFAULT_DAYS: blank,
      getAmountPerDay: () => 10, mongoose: { startSession: async () => session },
      FeedingFeeRecord: { findOne: () => ({ session: async () => record }) },
      StudentAttendance: {
        find: () => ({ session: () => ({ lean: async () => [{ student, days: { ...blank, M: attendance, T: 'present', W: 'present' } }] }) }),
        bulkWrite: async operations => { attendanceWrite = operations[0].updateOne.update.$set; }
      }, sendNotificationsInBackground() {}, console
    });
    await processJob({ attendanceUpdates: [{ studentId: student, days: { M: 'notmarked' } }], weekNumber: 1,
      termId: record.termId, classId: record.classId, schoolId: record.school, userId: teacher, userRole: 'teacher' });
    assert.equal(attendanceWrite.days.M, 'notmarked');
    assert.equal(attendanceWrite.totalPresent, 2);
    const entry = record.breakdown[0];
    assert.equal(entry.days.M, 'notmarked');
    assert.equal(entry.perDayFee.M, 0);
    assert.equal(entry.paidAt.M, null);
    assert.ok(entry.paidAt.T);
    assert.equal(entry.days.W, 'unpaid');
    assert.equal(entry.daysPaid, 1);
    assert.equal(record.totalCollected, 5);
  });
}
