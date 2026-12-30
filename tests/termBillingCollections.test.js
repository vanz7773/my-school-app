const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { TermBill, Payment } = require('../models/allModels');
const controllers = require('../controllers/allControllers');

const school = new mongoose.Types.ObjectId();
const req = { user: { school }, query: { term: 'Term 1', academicYear: '2026/2027' } };
const response = () => ({
  status(code) { this.code = code; return this; },
  json(data) { this.data = data; }
});

test('collected comes from recorded payments independently of current bills', async t => {
  t.mock.method(TermBill, 'find', () => ({
    populate() { return this; },
    lean() { return [{ student: { _id: 'student' }, totalPaid: 10, totalAmount: 50 }]; }
  }));
  t.mock.method(Payment, 'aggregate', pipeline => {
    assert.deepEqual(pipeline[0].$match, { school, ...req.query });
    assert.equal(pipeline[1].$group.collected.$sum, '$amount');
    return [{ collected: 30 }];
  });
  const res = response();
  await controllers.getSchoolWideTermBillingSummary(req, res);
  assert.equal(res.data.summary.totalCollected, 30);
  assert.equal(res.data.summary.totalPaid, 10);
  assert.equal(res.data.summary.totalBalance, 40);
});

test('audit keeps the full term total across report dates and includes payments with missing student links', async t => {
  const selected = { _id: 'p1', amount: 20, paymentDate: new Date('2026-12-01T23:59:59Z') };
  const payments = [
    { amount: 10, paymentDate: new Date('2026-11-30T14:00:00Z') },
    selected,
    { amount: 40, paymentDate: new Date('2026-12-02T00:00:00Z') }
  ];
  t.mock.method(Payment, 'find', query => ({
    populate() { return this; }, select() { return this; }, sort() { return this; },
    lean() {
      assert.deepEqual(query.school, school);
      if (!query.paymentDate) return payments;
      assert.equal(query.paymentDate.$lt.toISOString(), '2026-12-02T00:00:00.000Z');
      return payments.filter(p => p.paymentDate < query.paymentDate.$lt &&
        (!query.paymentDate.$gte || p.paymentDate >= query.paymentDate.$gte));
    }
  }));
  const res = response();
  await controllers.getTermBillingAuditReport({
    ...req, query: { ...req.query, date: '2026-12-01' }
  }, res);
  assert.equal(res.data.grandTotal, 20);
  assert.equal(res.data.termGrandTotal, 70);
  assert.equal(res.data.report[0].students[0].paymentId, 'p1');
});
