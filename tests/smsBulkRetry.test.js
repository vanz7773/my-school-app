const test = require('node:test');
const assert = require('node:assert/strict');
const SmsLog = require('../models/SmsLog');
const service = require('../services/smsService');
const { retryBulkSms } = require('../controllers/smsController');

test('retry uses only failed recipients claimed in the school batch and skips subsequent sends', async t => {
  const id = '0123456789abcdef01234567';
  const log = { _id: id, school: 'school', bulkBatchId: 'batch', status: 'failed',
    message: 'Term update', messageType: 'announcements', sentAt: new Date() };
  t.mock.method(SmsLog, 'findOne', async query => {
    assert.deepEqual(query, { school: 'school', _id: id });
    return log;
  });
  const updates = t.mock.method(SmsLog, 'updateMany', async () => ({}));
  t.mock.method(SmsLog, 'distinct', async (field, query) => {
    assert.equal(query.school, 'school');
    if (query.status === 'sent') return ['233241234568'];
    assert.equal(query.status, 'pending');
    assert.equal(query.bulkBatchId, 'batch');
    assert.ok(query.retryAttemptId);
    return ['233241234567', '233241234568'];
  });
  const send = t.mock.method(service, 'sendSms', async () => ({}));
  const res = { json(data) { this.data = data; } };
  await retryBulkSms({ user: { school: 'school' }, params: { id } }, res);
  assert.deepEqual(updates.mock.calls[0].arguments[0], { school: 'school', bulkBatchId: 'batch', status: 'failed' });
  assert.deepEqual(send.mock.calls[0].arguments[0].recipients, ['233241234567']);
  assert.equal(send.mock.calls[0].arguments[0].message, log.message);
  assert.deepEqual(res.data, { success: true, sent: 1, skipped: 1 });
});

test('legacy retries require known pre-send failures and unresolved sends stay locked', () => {
  assert.equal(service.canRetryLog({ status: 'failed', apiResponse: 'Insufficient SMS Balance. You need 3 units' }), true);
  assert.equal(service.canRetryLog({ status: 'failed', apiResponse: 'socket disconnected' }), false);
  for (const status of ['pending', 'sent', 'skipped']) {
    assert.equal(service.canRetryLog({ status, bulkBatchId: 'batch' }), false);
  }
});
