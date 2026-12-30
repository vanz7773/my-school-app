const test = require('node:test');
const assert = require('node:assert/strict');
const School = require('../models/School');
const Settings = require('../models/SchoolSmsSettings');
const { creditSmsBalance } = require('../controllers/superAdminController');

test('school top-up sets a floor and preserves an existing 397-unit allowance', async t => {
    t.mock.method(School, 'findById', async () => ({ name: 'Test school' }));
    t.mock.method(Settings, 'findOneAndUpdate', async (filter, update, options) => {
        assert.deepEqual(filter, { school: 'school' });
        assert.equal(update.$max.smsBalance, 397);
        assert.equal(update.$inc, undefined);
        assert.equal(options.upsert, true);
        assert.equal(options.new, false);
        return { smsBalance: 397 };
    });
    const res = { json(data) { this.data = data; } };
    await creditSmsBalance({ params: { id: 'school' }, body: { targetBalance: 397 } }, res);
    assert.equal(res.data.newBalance, 397);
    assert.match(res.data.message, /No top-up needed/);
});
