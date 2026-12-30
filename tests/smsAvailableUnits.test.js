const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const service = require('../services/smsService');
const SmsLog = require('../models/SmsLog');

test('available school units follow provider depletion and top-up', async t => {
  let provider = '3';
  t.mock.method(service, 'checkBalance', async () => ({ balance: provider }));
  assert.equal(await service.getAvailableUnits(10), 3);
  provider = '0.00';
  assert.equal(await service.getAvailableUnits(10), 0);
  provider = 100;
  assert.equal(await service.getAvailableUnits(10), 10);
  assert.equal(await service.getAvailableUnits(0), 0);
});

test('unknown provider balance is reported as unavailable', async t => {
  t.mock.method(service, 'checkBalance', async () => ({ message: 'Account error' }));
  await assert.rejects(service.getAvailableUnits(10), /temporarily unavailable/);
});

test('depleted plan blocks a school send before submission or deduction', async t => {
  const originalKey = process.env.ARKESEL_API_KEY;
  process.env.ARKESEL_API_KEY = 'test';
  t.after(() => {
    if (originalKey === undefined) delete process.env.ARKESEL_API_KEY;
    else process.env.ARKESEL_API_KEY = originalKey;
  });
  const settings = { smsEnabled: true, smsBalance: 10, save: t.mock.fn() };
  t.mock.method(service, 'getSchoolSettings', async () => settings);
  t.mock.method(service, 'checkBalance', async () => ({ balance: 0 }));
  t.mock.method(SmsLog, 'insertMany', async () => []);
  const providerSend = t.mock.method(axios, 'get', async () => ({}));
  await assert.rejects(service.sendSms({
    schoolId: 'school', recipients: ['0241234567'], message: 'Reminder',
    messageType: 'custom', bypassDuplicateCheck: true
  }), /Only 0 SMS units/);
  assert.equal(providerSend.mock.callCount(), 0);
  assert.equal(settings.save.mock.callCount(), 0);
  assert.equal(settings.smsBalance, 10);
});
