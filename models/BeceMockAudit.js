const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  school: { type: mongoose.Schema.Types.ObjectId, ref: 'School', required: true },
  exam: { type: mongoose.Schema.Types.ObjectId, ref: 'BeceMock', required: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  action: { type: String, required: true }, details: mongoose.Schema.Types.Mixed
}, { timestamps: true });
schema.index({ school: 1, exam: 1, createdAt: -1 });
module.exports = mongoose.model('BeceMockAudit', schema);
