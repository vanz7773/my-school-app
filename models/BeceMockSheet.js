const mongoose = require('mongoose');
const ref = model => ({ type: mongoose.Schema.Types.ObjectId, ref: model, required: true });
const schema = new mongoose.Schema({
  school: ref('School'), exam: ref('BeceMock'), class: ref('Class'), subject: ref('Subject'),
  records: [{ _id: false, student: ref('Student'), scoreHundredths: { type: Number, default: null, min: 0, max: 10000, validate: value => value === null || Number.isSafeInteger(value) } }],
  revision: { type: Number, default: 0 }, updatedBy: ref('User')
}, { timestamps: true });
schema.index({ school: 1, exam: 1, class: 1, subject: 1 }, { unique: true });
module.exports = mongoose.model('BeceMockSheet', schema);
