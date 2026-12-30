const mongoose = require('mongoose');

const smsLogSchema = new mongoose.Schema({
  school: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'School',
    required: true
  },
  bulkBatchId: mongoose.Schema.Types.ObjectId,
  retryAttemptId: mongoose.Schema.Types.ObjectId,
  recipientPhone: {
    type: String,
    required: true
  },
  message: {
    type: String,
    required: true
  },
  status: {
    type: String,
    enum: ['sent', 'failed', 'pending', 'skipped'],
    default: 'pending'
  },
  messageType: {
    type: String,
    enum: ['attendance', 'fees', 'reports', 'announcements', 'bulk', 'custom', 'system'],
    required: true
  },
  apiResponse: {
    type: mongoose.Schema.Types.Mixed
  },
  sentAt: {
    type: Date,
    default: Date.now
  }
}, { timestamps: true });

smsLogSchema.index({ school: 1, bulkBatchId: 1, status: 1 }, { partialFilterExpression: { bulkBatchId: { $exists: true } } });

// Prevent exact duplicate SMS within 24 hours
smsLogSchema.index({ school: 1, recipientPhone: 1, message: 1, sentAt: -1 });

module.exports = mongoose.model('SmsLog', smsLogSchema);
